#include <Arduino.h>
#include <Preferences.h>
#include <esp_random.h>
#include <esp_sleep.h>
#include "driver/gpio.h" // gpio_hold_en / gpio_deep_sleep_hold_en
#include <WiFi.h>
#include <HTTPClient.h>
#include <time.h>
#include "secrets.h"
#include "supabase_ca.h"

// ─── Configuración ────────────────────────────────────────────────────────────

#define SENSOR_PIN 0
#define RELAY_PIN 3
#define DEBUG_MODE false

#ifndef DEVICE_ID
#define DEVICE_ID "riego-c3-01"
#endif
#ifndef FIRMWARE_VERSION
#define FIRMWARE_VERSION "1.1.0"
#endif

// Calibración basada en mediciones reales
const int VAL_AIR_DRY = 2300;     // Tierra seca (0%)
const int VAL_WATER_WET = 1200;   // Tierra muy regada (100%)
const int DRY_THRESHOLD_PCT = 55; // Umbral de riego al 55% de humedad

const int NUM_SAMPLES = 5;
const int WATERING_TIME_MS = 5000;
const int MEASURE_INTERVAL = 300;  // segundos entre mediciones
const int FILTER_WAIT = 300;       // segundos de espera tras regar
const int BATCH_SIZE = 4;          // lecturas antes de enviar
const int WIFI_TIMEOUT_MS = 15000; // tiempo máximo esperando WiFi

// Plausibilidad del sensor: un ADC pegado a 0 o a 4095, o con demasiado ruido
// entre muestras, no es una medición confiable. En ese caso no se riega.
const int ADC_RAW_MIN_VALID = 50;
const int ADC_RAW_MAX_VALID = 4045;
const int ADC_MAX_NOISE = 250;

// Seguridad del riego: si el suelo sigue seco después de varios riegos, algo
// está mal (sensor, bomba, manguera). Bloqueamos el riego 24 h y registramos falla.
const int MAX_CONSECUTIVE_WATERINGS = 6;
const uint32_t FAULT_COOLDOWN_S = 24UL * 3600UL;

const char *NTP_SERVER = "pool.ntp.org";
const unsigned long NTP_TIMEOUT_MS = 5000; // espera máxima de sincronización NTP

// Todo el firmware trabaja en UTC y así se guarda en Supabase. Convertir a hora
// local es trabajo del dashboard, no del sensor: si el firmware manda hora local
// sin offset, Postgres la interpreta con el TimeZone del servidor y la fecha
// queda corrida 1 o 2 horas sin que nadie se entere.
const time_t TIME_VALID_EPOCH = 1700000000UL; // 2023-11-14: umbral de "hora real"

// Estado persistente en NVS: sobrevive a un corte de energía, no solo a deep sleep.
const uint32_t STATE_MAGIC = 0x52494547UL; // "RIEG"
const uint16_t STATE_VERSION = 1;

// Marca la memoria RTC como válida para este firmware. Sin esto, tras flashear una
// versión con otro layout de struct, `initialized` podría venir de la versión
// anterior y usarse memoria RTC con offsets equivocados.
const uint32_t RTC_MAGIC = 0x52494547UL; // "RIEG"

// ─── Buffer en RTC memory (sobrevive deep sleep) ──────────────────────────────

struct Reading
{
  int humidity;
  bool watered;
  bool fault;
  uint32_t offset_s; // segundos acumulados de operación desde el primer arranque
  uint32_t boot_id;  // identifica esta instalación para la clave idempotente
};

struct PersistentState
{
  uint32_t magic;
  uint16_t version;
  uint16_t bufferCount;
  uint32_t totalSeconds;
  uint32_t bootId;
  uint32_t droppedSinceSend;
  int32_t lastValidHumidity;
  int32_t consecutiveWaterings;
  uint32_t faultUntilOffset;
  Reading buffer[BATCH_SIZE];
};

RTC_DATA_ATTR Reading buffer[BATCH_SIZE];
RTC_DATA_ATTR int bufferCount = 0;
RTC_DATA_ATTR uint32_t totalSeconds = 0;
RTC_DATA_ATTR bool initialized = false;
RTC_DATA_ATTR uint32_t rtcMagic = 0;
RTC_DATA_ATTR uint32_t bootId = 0;
RTC_DATA_ATTR uint32_t droppedSinceSend = 0;
RTC_DATA_ATTR int lastValidHumidity = 50;
RTC_DATA_ATTR int consecutiveWaterings = 0;
RTC_DATA_ATTR uint32_t faultUntilOffset = 0;

Preferences prefs;
bool prefsReady = false;

// ─── Persistencia en NVS ──────────────────────────────────────────────────────

bool initStorage()
{
  prefsReady = prefs.begin("riego", false);
  if (!prefsReady)
  {
    Serial.println("NVS no disponible — el buffer no sobrevivirá a un corte de energía");
  }
  return prefsReady;
}

bool loadState()
{
  if (!prefsReady)
    return false;

  PersistentState state;
  if (prefs.getBytesLength("state") != sizeof(state))
    return false;
  if (prefs.getBytes("state", &state, sizeof(state)) != sizeof(state))
    return false;
  if (state.magic != STATE_MAGIC || state.version != STATE_VERSION)
    return false;
  if (state.bufferCount > BATCH_SIZE)
    return false;

  // Validar el lote restaurado antes de confiar en él.
  for (uint16_t i = 0; i < state.bufferCount; i++)
  {
    if (state.buffer[i].humidity < 0 || state.buffer[i].humidity > 100)
      return false;
    if (i > 0 && state.buffer[i].offset_s < state.buffer[i - 1].offset_s)
      return false;
  }

  memcpy(buffer, state.buffer, sizeof(buffer));
  bufferCount = state.bufferCount;
  totalSeconds = state.totalSeconds;
  bootId = state.bootId;
  droppedSinceSend = state.droppedSinceSend;
  lastValidHumidity = constrain((int)state.lastValidHumidity, 0, 100);
  consecutiveWaterings = max(0, (int)state.consecutiveWaterings);
  faultUntilOffset = state.faultUntilOffset;
  return true;
}

void saveState()
{
  if (!prefsReady)
    return;

  PersistentState state;
  memset(&state, 0, sizeof(state));
  state.magic = STATE_MAGIC;
  state.version = STATE_VERSION;
  state.bufferCount = (uint16_t)bufferCount;
  state.totalSeconds = totalSeconds;
  state.bootId = bootId;
  state.droppedSinceSend = droppedSinceSend;
  state.lastValidHumidity = lastValidHumidity;
  state.consecutiveWaterings = consecutiveWaterings;
  state.faultUntilOffset = faultUntilOffset;
  memcpy(state.buffer, buffer, sizeof(buffer));
  prefs.putBytes("state", &state, sizeof(state));
}

// ─── Sensor ───────────────────────────────────────────────────────────────────

struct SensorSample
{
  bool valid;
  int raw;
  int humidity;
};

SensorSample readSoilMoisture()
{
  for (int i = 0; i < 5; i++)
  {
    analogRead(SENSOR_PIN);
    delay(10);
  }

  long sum = 0;
  int rawMin = 4095;
  int rawMax = 0;
  for (int i = 0; i < NUM_SAMPLES; i++)
  {
    int raw = analogRead(SENSOR_PIN);
    sum += raw;
    if (raw < rawMin)
      rawMin = raw;
    if (raw > rawMax)
      rawMax = raw;
    delay(20);
  }

  int raw = (int)(sum / NUM_SAMPLES);
  int spread = rawMax - rawMin;
  bool valid = raw > ADC_RAW_MIN_VALID && raw < ADC_RAW_MAX_VALID && spread <= ADC_MAX_NOISE;

  // Mapeo corregido: 2300 es seco (0%) y 1200 es mojado (100%)
  int pct = map(raw, VAL_AIR_DRY, VAL_WATER_WET, 0, 100);
  pct = constrain(pct, 0, 100);

  Serial.printf("Raw: %d (rango %d) | Humedad: %d%% | %s\n",
                raw, spread, pct, valid ? "ok" : "FALLA");
  return {valid, raw, pct};
}

// ─── Sleep ────────────────────────────────────────────────────────────────────

// Deja el relé en LOW y "congela" el pin durante el deep sleep. Sin esto, al
// apagarse el dominio digital el GPIO queda flotante y el driver del relé puede
// activarse solo. gpio_hold_en() por sí solo no alcanza en deep sleep: hay que
// habilitar además el hold de todos los pads (gpio_deep_sleep_hold_en()).
// setup() libera ambos al despertar, si no, el relé no volvería a responder.
void holdRelayOff()
{
  digitalWrite(RELAY_PIN, LOW);
  gpio_hold_en((gpio_num_t)RELAY_PIN);
  gpio_deep_sleep_hold_en();
}

void sleepSeconds(int seconds)
{
  saveState(); // el estado ya incluye la lectura y los contadores actualizados

  if (DEBUG_MODE)
  {
    delay((uint64_t)seconds * 1000);
    return;
  }
  Serial.flush();
  holdRelayOff();
  esp_sleep_enable_timer_wakeup((uint64_t)seconds * 1000000ULL);
  esp_deep_sleep_start();
  // El programa reinicia desde setup() tras despertar
}

// ─── WiFi + envío batch ───────────────────────────────────────────────────────

bool connectWifi()
{
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  unsigned long start = millis();

  while (WiFi.status() != WL_CONNECTED)
  {
    if (millis() - start > WIFI_TIMEOUT_MS)
    {
      Serial.println("WiFi timeout — se reintentará en el próximo batch");
      WiFi.mode(WIFI_OFF);
      return false;
    }
    delay(200);
  }
  Serial.printf("WiFi conectado (%dms)\n", (int)(millis() - start));
  return true;
}

// Convierte un time_t a string ISO 8601 en UTC ("2025-04-20T14:32:00Z").
// El sufijo Z no es decorativo: sin offset, Postgres interpreta el valor con el
// TimeZone de la sesión (UTC en Supabase) y cualquier conversión previa a hora
// local desplazaría la fecha.
String toISOUTC(time_t t)
{
  struct tm *ti = gmtime(&t);
  char buf[25];
  strftime(buf, sizeof(buf), "%Y-%m-%dT%H:%M:%SZ", ti);
  return String(buf);
}

// Clave estable por lectura: dos reintentos del mismo lote no duplican filas.
void buildReadingKey(const Reading &r, char *out, size_t len)
{
  snprintf(out, len, "%s:%08lx:%lu", DEVICE_ID,
           (unsigned long)r.boot_id, (unsigned long)r.offset_s);
}

void sendBatch()
{
  if (bufferCount <= 0)
    return;

  Serial.printf("Enviando batch de %d lecturas...\n", bufferCount);

  if (!connectWifi())
    return;

  // Sincronizar la hora por NTP. No configuramos TZ: la ISO se arma con gmtime()
  // y el resultado es UTC, independiente de la zona del sistema.
  configTime(0, 0, NTP_SERVER);

  // time() devuelve casi 0 hasta que SNTP responde, así que esperamos a que
  // cruce un umbral conocido para dar la hora por válida.
  unsigned long ntpStart = millis();
  time_t now = time(nullptr);
  while (now < TIME_VALID_EPOCH && millis() - ntpStart < NTP_TIMEOUT_MS)
  {
    delay(100);
    now = time(nullptr);
  }

  if (now < TIME_VALID_EPOCH)
  {
    // Sin hora válida, mbedTLS no puede validar la vigencia del certificado.
    // Se conserva el lote y se reintenta en el próximo ciclo; nunca se cae a
    // una conexión sin verificación.
    Serial.println("NTP no disponible — no se envía para conservar la validación TLS");
    WiFi.disconnect(true);
    WiFi.mode(WIFI_OFF);
    return;
  }

  Serial.printf("Hora NTP (UTC): %s\n", toISOUTC(now).c_str());

  // Calcular el tiempo real de cada lectura usando offset_s relativo.
  // La última lectura del buffer es la más reciente (acaba de medirse).
  uint32_t lastOffset = buffer[bufferCount - 1].offset_s;

  // Construir JSON array
  String body = "[";
  for (int i = 0; i < bufferCount; i++)
  {
    // Tiempo de esta lectura = ahora - (offset de la última - offset de esta)
    time_t readingTime = now - (lastOffset - buffer[i].offset_s);
    char key[48];
    buildReadingKey(buffer[i], key, sizeof(key));

    if (i > 0)
      body += ",";
    body += "{\"humidity\":" + String(buffer[i].humidity);
    body += ",\"watered\":" + String(buffer[i].watered ? "true" : "false");
    body += ",\"fault\":" + String(buffer[i].fault ? "true" : "false");
    body += ",\"reading_key\":\"" + String(key) + "\"";
    body += ",\"device_id\":\"" + String(DEVICE_ID) + "\"";
    body += ",\"firmware\":\"" + String(FIRMWARE_VERSION) + "\"";
    body += ",\"dry_threshold\":" + String(DRY_THRESHOLD_PCT);
    if (i == 0 && droppedSinceSend > 0)
      body += ",\"dropped\":" + String((unsigned long)droppedSinceSend);
    body += ",\"recorded_at\":\"" + toISOUTC(readingTime) + "\"";
    body += "}";
  }
  body += "]";

  HTTPClient http;
  if (!http.begin(SUPABASE_URL, SUPABASE_CA_CERT))
  {
    Serial.println("No se pudo inicializar HTTPS con la CA — se reintentará");
    http.end();
    WiFi.disconnect(true);
    WiFi.mode(WIFI_OFF);
    return;
  }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("apikey", SUPABASE_KEY);
  http.addHeader("Authorization", String("Bearer ") + SUPABASE_KEY);
  http.addHeader("Prefer", "return=minimal,resolution=ignore-duplicates");
  http.setTimeout(8000);

  int code = http.POST(body);
  // OJO: HTTPClient devuelve el status HTTP como positivo (400, 401, 403...) y
  // solo los errores de red como negativos. Con "code > 0" un 401 daba por
  // exitoso el envío y borraba el buffer: pérdida de datos silenciosa.
  if (code >= 200 && code < 300)
  {
    Serial.printf("Batch enviado: %d\n", code);
    bufferCount = 0; // limpiar buffer solo si el envío fue exitoso
    droppedSinceSend = 0;
  }
  else if (code > 0)
  {
    Serial.printf("Error HTTP %d: %s — se reintentará\n", code, http.getString().c_str());
  }
  else
  {
    Serial.printf("Error de red: %s — se reintentará\n", http.errorToString(code).c_str());
  }

  http.end();
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
}

// ─── Setup + loop (deep sleep reinicia desde setup cada vez) ──────────────────

void setup()
{
  Serial.begin(115200);

  // Configuramos el relé en LOW ANTES de liberar el hold del deep sleep anterior
  // (ver holdRelayOff): liberarlo con el pin en input lo dejaría flotante un
  // instante, y con el hold activo el pin no respondería a los digitalWrite().
  pinMode(RELAY_PIN, OUTPUT);
  digitalWrite(RELAY_PIN, LOW);
  gpio_hold_dis((gpio_num_t)RELAY_PIN);
  gpio_deep_sleep_hold_dis();

  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);
  btStop();

  initStorage();

  // Si la marca RTC no coincide, la memoria no es de este firmware (primer
  // arranque tras flashear o memoria corrupta): no confiar en ella.
  // Incrementar RTC_MAGIC si cambia el layout de los structs.
  if (rtcMagic != RTC_MAGIC)
  {
    initialized = false;
    rtcMagic = RTC_MAGIC;
  }

  const bool restoring = !initialized;
  if (restoring)
  {
    if (loadState())
    {
      Serial.println("Estado restaurado desde NVS");
    }
    else
    {
      Serial.println("Primera ejecución — inicializando estado");
      memset(buffer, 0, sizeof(buffer));
      bufferCount = 0;
      totalSeconds = 0;
      droppedSinceSend = 0;
      lastValidHumidity = 50;
      consecutiveWaterings = 0;
      faultUntilOffset = 0;
    }
    initialized = true;
  }

  if (bootId == 0)
    bootId = esp_random();
  if (bootId == 0)
    bootId = 1;

  // En deep sleep el estado RTC ya es el vigente y NVS se guarda antes de dormir;
  // en un arranque por energía hay que persistir el estado inicial/restaurado.
  if (restoring)
    saveState();
}

void loop()
{
  SensorSample sample = readSoilMoisture();
  int humidity = sample.valid ? sample.humidity : lastValidHumidity;
  if (sample.valid)
    lastValidHumidity = sample.humidity;

  // Si venció el bloqueo temporal, se libera antes de evaluar esta lectura.
  if (faultUntilOffset != 0 && totalSeconds >= faultUntilOffset)
    faultUntilOffset = 0;

  bool fault = !sample.valid || faultUntilOffset != 0;
  bool watered = false;

  // Una lectura válida y húmeda demuestra que el sistema se recuperó: se
  // limpian el bloqueo y el contador de riegos consecutivos.
  if (sample.valid && humidity >= DRY_THRESHOLD_PCT)
  {
    consecutiveWaterings = 0;
    faultUntilOffset = 0;
    fault = false;
  }

  if (sample.valid && !fault && humidity < DRY_THRESHOLD_PCT)
  {
    if (consecutiveWaterings >= MAX_CONSECUTIVE_WATERINGS)
    {
      faultUntilOffset = totalSeconds + FAULT_COOLDOWN_S;
      consecutiveWaterings = MAX_CONSECUTIVE_WATERINGS - 1;
      fault = true;
      Serial.println("Limite de riegos consecutivos — bloqueo temporal de 24 h");
    }
    else
    {
      Serial.println("Suelo seco — regando...");
      digitalWrite(RELAY_PIN, HIGH); // Activa el riego
      delay(WATERING_TIME_MS);
      digitalWrite(RELAY_PIN, LOW); // Corta el riego
      watered = true;
      consecutiveWaterings++;
      Serial.println("Riego completado. Esperando absorción...");
    }
  }

  Serial.printf("Lectura %d: humedad=%d%%%s\n", bufferCount + 1, humidity,
                fault ? " (FALLA)" : "");

  // Guardar lectura en buffer RTC
  if (bufferCount >= BATCH_SIZE)
  {
    Serial.println("Buffer lleno — se descarta la lectura más antigua");
    memmove(&buffer[0], &buffer[1], sizeof(Reading) * (BATCH_SIZE - 1));
    bufferCount = BATCH_SIZE - 1;
    droppedSinceSend++;
  }
  buffer[bufferCount++] = {humidity, watered, fault, totalSeconds, bootId};

  if (watered)
  {
    // Enviar inmediatamente al regar (evento importante)
    sendBatch();

    totalSeconds += WATERING_TIME_MS / 1000 + FILTER_WAIT;
    sleepSeconds(FILTER_WAIT);
  }
  else
  {
    if (bufferCount >= BATCH_SIZE)
    {
      sendBatch();
    }
    totalSeconds += MEASURE_INTERVAL;
    sleepSeconds(MEASURE_INTERVAL);
  }
}
