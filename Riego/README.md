# Riego: sensor de humedad con ESP32-C3, Supabase y dashboard

Firmware para regar una planta según la humedad del suelo, guardar las lecturas en
Supabase y visualizarlas en un dashboard estático. El equipo mide cada 5 minutos,
envía lotes de 4 lecturas por HTTPS y duerme en deep sleep entre mediciones.

## Camino rápido

1. Copiar `src/secrets.example.h` a `src/secrets.h` y completar WiFi y Supabase.
2. Compilar y flashear: `pio run -t upload` y abrir el monitor a 115200 baudios.
3. Ejecutar `src/insert.sql` completo en el SQL Editor de Supabase.
4. Completar `web/config.js` con la URL del proyecto y la anon key, y publicar `web/`.
5. Verificar que el dashboard muestre la última lectura y que el relé quede apagado
   fuera del riego.

## Conexionado

| Elemento | Conexión |
|---|---|
| Sensor de humedad AO | GPIO 0 (ADC) |
| Sensor VCC / GND | 3.3 V / GND común |
| Relé IN | GPIO 3 |
| Relé VCC / GND | 5 V (módulo con optoacoplador) / GND común |
| Bomba | Contacto del relé, con fuente y fusible propios |

El firmware asume un relé **activo en HIGH**. Si el módulo es activo en LOW, hay que
invertir la lógica de `RELAY_PIN`; es una decisión de hardware que no se cambió en
esta revisión. No alimentes la bomba desde el ESP32: usa el relé y una fuente
separada con masa común.

## Calibración

En `src/main.cpp`:

- `VAL_AIR_DRY = 2300`: lectura ADC con el sensor al aire (0 %).
- `VAL_WATER_WET = 1200`: lectura ADC con el sensor en agua (100 %).
- `DRY_THRESHOLD_PCT = 55`: humedad por debajo de la cual se riega.

Medí los dos extremos con tu sensor y tu tierra antes de confiar en los valores.
El firmware descarta lecturas con ADC pegado a los rieles o con demasiado ruido, y
envía el umbral usado en cada fila: el dashboard dibuja la línea con ese valor, no
con una copia fija.

## Seguridad del riego

- Si el sensor falla, la lectura se marca `fault`, no se riega y se conserva la
  última humedad válida.
- Después de 6 riegos consecutivos sin recuperación, se bloquea el riego 24 h y se
  registra una falla. Una lectura válida sobre el umbral limpia el bloqueo.
- El lote pendiente, los contadores y el estado se guardan en NVS: un corte de
  energía no pierde las lecturas. El lote tiene 4 posiciones; si se llena sin
  conexión, se descarta la más vieja y se informa `dropped`.
- El timestamp real depende de NTP. Sin hora válida no se envía, para no desactivar
  la validación TLS.

## Supabase

`src/insert.sql` es idempotente. Crea/actualiza:

- Columnas `effective_at`, `fault`, `dropped`, `dry_threshold`, `reading_key`,
  `device_id` y `firmware`.
- `effective_at = COALESCE(recorded_at, created_at)`, calculado por un trigger.
- Grants por columna: `anon` solo puede insertar los campos del firmware; no puede
  tocar `id`, `created_at` ni `effective_at`.
- `reading_key` único para que un reintento no duplique filas.
- La vista `waterings` con `security_invoker` y la política de lectura pública.

Si el dashboard muestra "0 filas" sin error, revisá que el bloque de migración se
haya ejecutado completo (RLS devuelve 0 filas cuando bloquea).

## Dashboard

- `web/config.js`: URL del proyecto (`https://<proyecto>.supabase.co`, sin
  `/rest/v1/...`) y la anon key pública.
- `web/` es estático: se puede publicar en GitHub Pages, Netlify o cualquier host.
- Chart.js y Supabase están fijados a versiones exactas con SRI. Si el navegador
  rechaza el script, verificá que la versión del CDN siga existiendo.
- El dashboard usa `effective_at` para ordenar y filtrar, muestra fallas y descartes,
  y calcula el conteo de riegos en el servidor.

## TLS y rotación de CA

`src/supabase_ca.h` incluye las raíces necesarias para la cadena actual de
`<proyecto>.supabase.co`: GlobalSign Root CA y GTS Root R4. Si Supabase rota la CA,
el envío falla con error de red y el lote se conserva. Para actualizarla:

```bash
openssl s_client -connect <proyecto>.supabase.co:443 -servername <proyecto>.supabase.co -showcerts
```

Extraé la cadena, identificá la raíz de confianza y pegá los PEM en
`src/supabase_ca.h`. Verificá con `openssl verify` antes de flashear. El equipo
necesita NTP; sin hora válida no hay validación de vigencia del certificado.

## Compilar y verificar

```bash
pio run
pio run -t upload
pio device monitor -b 115200
node --check web/app.js
```

En Windows, si `pio` no está en el PATH, usá
`~/.platformio/penv/Scripts/pio.exe`.

## Estado y límites

- OTA no está implementado: requiere tabla de particiones, rollback y una estrategia
  de firma/seguridad. Es una feature aparte, no un ajuste de este firmware.
- La memoria NVS y el buffer RTC están pensados para un solo equipo. Para varios
  dispositivos, cada uno debe tener su propio `DEVICE_ID` (compilación o `build_flags`).
- La anon key es pública por diseño; la protección real son las políticas RLS y los
  grants por columna. Nunca subas `src/secrets.h` al repositorio.

## Checklist

- [ ] `pio run` termina sin errores.
- [ ] `src/insert.sql` se ejecutó completo en Supabase.
- [ ] El firmware obtiene hora por NTP y el POST devuelve 2xx.
- [ ] El dashboard muestra humedad, umbral y última medición.
- [ ] El relé queda apagado fuera del riego.
- [ ] Una lectura con sensor desconectado se marca como falla y no riega.
