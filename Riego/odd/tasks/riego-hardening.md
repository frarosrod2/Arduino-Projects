# Endurecimiento de Riego (correcciones de la revisión)

Objetivo: aplicar las correcciones de la revisión de código salvo el nivel activo del relé (#3).
Rama: `fix/riego-hardening`. Entrega: commits locales por unidad, sin push.
Runner: `pio run` (esp32-c3-devkitm-1) y `node --check` para el dashboard.

## Specs

- **S1 (TLS)**: el envío a Supabase valida el certificado con las raíces de `src/supabase_ca.h`. Si no hay hora NTP válida no se envía y el buffer se conserva; no se cae a `setInsecure()`.
- **S2 (RLS)**: `anon` solo puede insertar `humidity`, `watered`, `recorded_at`, `reading_key`, `device_id`, `firmware`, `fault`, `dropped`, `dry_threshold`. No puede insertar `id` ni `created_at`. Un trigger fuerza `created_at` del servidor, valida `recorded_at` y mantiene `effective_at = COALESCE(recorded_at, created_at)`. Migración idempotente.
- **S3 (sensor)**: una lectura fuera de rango físico o con ruido excesivo se marca `fault`; no se riega. La fila de falla conserva la última humedad válida y el dashboard la muestra como falla, sin graficarla como humedad real.
- **S4 (lockout)**: después de `MAX_CONSECUTIVE_WATERINGS` riegos sin recuperación, se bloquea el riego 24 h y se registra `fault`. Una lectura válida sobre el umbral limpia el bloqueo y el contador. Estado persistido en NVS.
- **S5 (idempotencia)**: cada lectura lleva una `reading_key` estable (`device_id:boot_id:offset_s`); el POST usa `Prefer: resolution=ignore-duplicates` y la base tiene un índice único. Un reintento no duplica filas.
- **S6 (persistencia)**: el buffer, los contadores, `bootId` y el estado de falla se guardan en NVS en cada ciclo. Un corte de energía no pierde el lote pendiente. Se cuenta y se envía `dropped` cuando el buffer rota.
- **S7 (dashboard)**: usa `effective_at` para filtrar, ordenar y graficar; el truncado y el conteo de riegos son exactos; `load()` tiene `try/finally`; el intervalo se registra después de validar la config; el eje X funciona con un solo punto; muestra falla, descartes, device id y firmware.
- **S8 (umbral)**: el firmware es la fuente de verdad; envía `dry_threshold` en cada fila y el dashboard usa el valor de la última lectura (fallback 50 para filas viejas).
- **S9 (CDN)**: Chart.js y Supabase quedan fijados a versiones exactas con SRI.
- **S10 (docs)**: README con cableado, calibración, Supabase y despliegue del dashboard.

Fuera de alcance: nivel activo del relé (#3, decisión de hardware del usuario) y OTA (feature separada: particiones, rollback y seguridad).

## Tasks

- [x] T1 Firmware: TLS + CA, sensor, lockout, idempotencia, NVS, telemetría (`src/main.cpp`, `src/supabase_ca.h`). Compila (`pio run`, 13.83 s; flash 69.7%, RAM 12.3%). Commit `9e030e3`.
- [x] T2 SQL: columnas nuevas, grants por columna, trigger, `effective_at`, índice único (`src/insert.sql`). Probado en PostgreSQL 15: base nueva, re-ejecución, migración desde el esquema viejo, grants, trigger, unique y `security_invoker`. Commit `fcd3e60`.
- [x] T3 Dashboard: `effective_at`, conteo/truncado, fallas, descartes, umbral, robustez, CDN (`web/app.js`, `web/index.html`). `node --check` OK; SRI verificado contra los archivos del CDN. Commit `d810bb2`.
- [x] T4 Docs: README (en este commit).
- [x] T5 Verificación: firmware compilado, `node --check`, SQL probado en contenedor, diff revisado.

## Log

- L1 (2026-12-02): "si, corrige todo, menos la 3".
- L2: el árbol tenía un cambio sin commitear del usuario: `DRY_THRESHOLD_PCT` de 50 a 55. Se preserva; el dashboard pasa a usar el umbral que envía el dispositivo.
- L3: cadena TLS del host real (`uxxikacucnyrzbokgvap.supabase.co`): leaf <- GTS WE1 <- GTS Root R4 <- GlobalSign Root CA. Se embeben GlobalSign Root CA y GTS Root R4 autofirmada; `openssl verify` OK con ambas y con cada una por separado.
- L4: SQL probado con `postgres:15` en Docker. Casos OK: INSERT de `anon` con columnas permitidas; denegación de `id`/`created_at`/`effective_at`/UPDATE/DELETE; `created_at` del servidor; `effective_at` con y sin `recorded_at`; rechazo de `recorded_at` futuro/pasado; unique de `reading_key` + `ON CONFLICT DO NOTHING`; checks de rango; vista `waterings` con `security_invoker` (0 filas para anon sin policy, 1 para service_role, 1 al restaurar); migración de una tabla vieja con filas de 120 días y `created_at` nulo; re-ejecución idempotente. Se detuvo y eliminó el contenedor al terminar.
- L5: SRI de Chart.js 4.6.2 y Supabase 2.120.0 recalculado con `openssl dgst -sha384`; coincide con el HTML.
- L6: se agregó `RTC_MAGIC` para no confiar en memoria RTC de otro layout tras flashear. `saveState()` en setup queda solo en arranque por energía; en deep sleep el estado RTC ya es el vigente.
- L7: pendiente de hardware: confirmar nivel activo del relé (#3) y probar el envío TLS real contra Supabase desde el ESP32. No se hizo OTA.
