-- Ejecutar en Supabase → SQL Editor.
-- Es idempotente: podés correrlo entero las veces que quieras, tanto en una base
-- nueva como en una ya creada. Ojo con crear la vista sin OR REPLACE o las policies
-- sin DROP previo: el editor corre todo en una transacción, así que un error a
-- mitad de camino revierte también lo de abajo.
CREATE TABLE IF NOT EXISTS readings (
    id BIGSERIAL PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), -- cuando llegó al servidor
    recorded_at TIMESTAMPTZ,                       -- cuando se midió realmente (NTP)
    effective_at TIMESTAMPTZ,                      -- recorded_at o created_at, ya resuelto
    humidity INTEGER NOT NULL,
    watered BOOLEAN NOT NULL DEFAULT FALSE,
    fault BOOLEAN NOT NULL DEFAULT FALSE,
    dropped INTEGER NOT NULL DEFAULT 0,
    dry_threshold INTEGER NOT NULL DEFAULT 50,
    reading_key TEXT,
    device_id TEXT,
    firmware TEXT
);

-- Columnas nuevas sobre una base ya creada (idempotente).
ALTER TABLE readings ADD COLUMN IF NOT EXISTS effective_at TIMESTAMPTZ;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS fault BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS dropped INTEGER NOT NULL DEFAULT 0;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS dry_threshold INTEGER NOT NULL DEFAULT 50;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS reading_key TEXT;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS device_id TEXT;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS firmware TEXT;

-- Backfill antes de crear el trigger: las filas viejas pueden tener recorded_at
-- de hace meses y no queremos que la validación del trigger rechace la migración.
UPDATE readings SET created_at = NOW() WHERE created_at IS NULL;
UPDATE readings SET effective_at = COALESCE(recorded_at, created_at) WHERE effective_at IS NULL;

ALTER TABLE readings ALTER COLUMN created_at SET NOT NULL;
ALTER TABLE readings ALTER COLUMN effective_at SET NOT NULL;

-- Trigger: el servidor decide created_at; el cliente no puede falsificarlo ni
-- mandar effective_at. recorded_at se valida contra relojes absurdos.
CREATE OR REPLACE FUNCTION readings_set_timestamps()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.created_at := NOW();
    END IF;

    IF NEW.recorded_at IS NOT NULL THEN
        IF NEW.recorded_at > NOW() + INTERVAL '10 minutes' THEN
            RAISE EXCEPTION 'recorded_at is too far in the future';
        END IF;
        IF NEW.recorded_at < NOW() - INTERVAL '30 days' THEN
            RAISE EXCEPTION 'recorded_at is too far in the past';
        END IF;
    END IF;

    NEW.effective_at := COALESCE(NEW.recorded_at, NEW.created_at);
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS readings_set_timestamps ON readings;
CREATE TRIGGER readings_set_timestamps
    BEFORE INSERT OR UPDATE ON readings
    FOR EACH ROW EXECUTE FUNCTION readings_set_timestamps();

-- Índices. El dashboard ordena y filtra por effective_at.
CREATE INDEX IF NOT EXISTS readings_effective_at_idx ON readings (effective_at DESC);
CREATE INDEX IF NOT EXISTS readings_recorded_at_idx ON readings (recorded_at DESC);
CREATE INDEX IF NOT EXISTS readings_created_at_idx ON readings (created_at DESC);

-- Idempotencia: la clave estable del firmware evita duplicados en reintentos.
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'readings'::regclass
          AND conname = 'readings_reading_key_key'
    ) THEN
        ALTER TABLE readings ADD CONSTRAINT readings_reading_key_key UNIQUE (reading_key);
    END IF;
END $$;

-- Validaciones de columnas nuevas.
ALTER TABLE readings DROP CONSTRAINT IF EXISTS readings_humidity_range;
ALTER TABLE readings ADD CONSTRAINT readings_humidity_range CHECK (humidity BETWEEN 0 AND 100);

ALTER TABLE readings DROP CONSTRAINT IF EXISTS readings_dry_threshold_range;
ALTER TABLE readings ADD CONSTRAINT readings_dry_threshold_range CHECK (dry_threshold BETWEEN 0 AND 100);

ALTER TABLE readings DROP CONSTRAINT IF EXISTS readings_dropped_nonnegative;
ALTER TABLE readings ADD CONSTRAINT readings_dropped_nonnegative CHECK (dropped >= 0);

ALTER TABLE readings DROP CONSTRAINT IF EXISTS readings_reading_key_len;
ALTER TABLE readings ADD CONSTRAINT readings_reading_key_len CHECK (reading_key IS NULL OR length(reading_key) BETWEEN 1 AND 128);

ALTER TABLE readings DROP CONSTRAINT IF EXISTS readings_device_id_len;
ALTER TABLE readings ADD CONSTRAINT readings_device_id_len CHECK (device_id IS NULL OR length(device_id) BETWEEN 1 AND 64);

ALTER TABLE readings DROP CONSTRAINT IF EXISTS readings_firmware_len;
ALTER TABLE readings ADD CONSTRAINT readings_firmware_len CHECK (firmware IS NULL OR length(firmware) BETWEEN 1 AND 32);

-- Vista útil: solo los eventos de riego, con la fecha efectiva.
CREATE OR REPLACE VIEW waterings WITH (security_invoker = true) AS
SELECT
    id,
    effective_at AS time,
    humidity
FROM
    readings
WHERE
    watered = TRUE
ORDER BY
    effective_at DESC;

-- RLS no protege a través de una vista. security_invoker hace que la vista
-- respete el RLS de quien consulta (el dashboard usa la anon key pública).
ALTER VIEW waterings SET (security_invoker = true);

-- Políticas. El ESP32 escribe DIRECTO a /rest/v1/readings con la anon key, así
-- que necesita INSERT; el detalle de qué columnas puede tocar va en los grants.
ALTER TABLE readings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Solo service role puede leer" ON readings;
CREATE POLICY "Solo service role puede leer" ON readings FOR
SELECT
    TO service_role USING (true);

DROP POLICY IF EXISTS "ESP32 puede insertar" ON readings;
CREATE POLICY "ESP32 puede insertar" ON readings FOR
INSERT
    TO anon WITH CHECK (true);

DROP POLICY IF EXISTS "Dashboard publico puede leer" ON readings;
CREATE POLICY "Dashboard publico puede leer" ON readings FOR
SELECT
    TO anon USING (true);

-- Grants por columna: anon puede insertar solo lo que manda el firmware.
-- No puede insertar id, created_at ni effective_at; el trigger los completa.
REVOKE ALL PRIVILEGES ON readings FROM anon;
GRANT SELECT ON readings TO anon;
GRANT INSERT (humidity, watered, recorded_at, reading_key, device_id, firmware, fault, dropped, dry_threshold)
    ON readings TO anon;

-- El id usa la secuencia del BIGSERIAL; sin USAGE el INSERT del firmware falla.
REVOKE ALL PRIVILEGES ON SEQUENCE readings_id_seq FROM anon;
GRANT USAGE ON SEQUENCE readings_id_seq TO anon;

-- La vista es de solo lectura para anon.
REVOKE ALL PRIVILEGES ON waterings FROM anon;
GRANT SELECT ON waterings TO anon;

GRANT USAGE ON SCHEMA public TO anon;

-- PostgREST cachea el esquema; avisale para que vea las columnas nuevas.
NOTIFY pgrst, 'reload schema';
