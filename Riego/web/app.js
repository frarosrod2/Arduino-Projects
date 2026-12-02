'use strict';

// ─── Parámetros ───────────────────────────────────────────────────────────────

// Supabase limita PostgREST a 1000 filas por request, así que para rangos largos
// hay que paginar con range(from, to). MAX_ROWS es el techo de filas por carga:
// con una lectura cada 5 min son ~17 días, suficiente para un dashboard.
const PAGE_SIZE = 1000;
const MAX_ROWS = 5000;
const REFRESH_MS = 60000;
const EVENTS_LIMIT = 20;

// El ESP32 manda un lote cada ~20 min: si la última lectura es más vieja que esto,
// algo pasó con el equipo (batería, WiFi, etc.).
const STALE_MS = 45 * 60000;

// Fallback para filas viejas sin dry_threshold. El firmware es la fuente de
// verdad y manda el umbral en cada lectura.
const DRY_THRESHOLD_FALLBACK = 50;

const RANGES = {
  '24h': { ms: 24 * 3600e3 },
  '7d': { ms: 7 * 24 * 3600e3 },
  '30d': { ms: 30 * 24 * 3600e3 },
  'all': { ms: null },
};

// Ticks en horas o días redondos. Con un eje linear el paso por defecto es un múltiplo
// decimal de milisegundos (10.000.000 ms = 2 h 47 min), así que las etiquetas caían en
// minutos arbitrarios (16:13, 21:46) y el eje se estiraba más allá de los datos.
const MIN_MS = 60000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

function tickStep(spanMs) {
  const steps = [
    5 * MIN_MS, 15 * MIN_MS, 30 * MIN_MS,
    HOUR_MS, 2 * HOUR_MS, 3 * HOUR_MS, 6 * HOUR_MS, 12 * HOUR_MS,
    DAY_MS, 2 * DAY_MS, 7 * DAY_MS, 14 * DAY_MS,
  ];
  return steps.find((step) => spanMs / step <= 10) ?? 28 * DAY_MS;
}

// ─── Formato (UTC guardado → hora local del navegador) ────────────────────────

const fmtFull = new Intl.DateTimeFormat('es-ES', { dateStyle: 'medium', timeStyle: 'short' });
const fmtShort = new Intl.DateTimeFormat('es-ES', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtTime = new Intl.DateTimeFormat('es-ES', { hour: '2-digit', minute: '2-digit' });

function timestampOf(row) {
  return row.effective_at || row.recorded_at || row.created_at;
}

function relative(ms) {
  const min = Math.round((Date.now() - ms) / 60000);
  if (min < 1) return 'ahora';
  if (min < 60) return `hace ${min} min`;
  const hours = Math.round(min / 60);
  if (hours < 48) return `hace ${hours} h`;
  return `hace ${Math.round(hours / 24)} días`;
}

// ─── DOM ──────────────────────────────────────────────────────────────────────

const el = {
  updated: document.getElementById('updated'),
  refresh: document.getElementById('refresh'),
  notice: document.getElementById('notice'),
  humidity: document.getElementById('stat-humidity'),
  humidityNote: document.getElementById('stat-humidity-note'),
  state: document.getElementById('stat-state'),
  last: document.getElementById('stat-last'),
  waterings: document.getElementById('stat-waterings'),
  ranges: document.getElementById('ranges'),
  chartNote: document.getElementById('chart-note'),
  eventsBody: document.getElementById('events-body'),
  tz: document.getElementById('footer-tz'),
  deviceInfo: document.getElementById('device-info'),
};

let db = null;
let chart = null;
let currentRange = '24h';
let loading = false;

// ─── Cliente Supabase ─────────────────────────────────────────────────────────

function describeError(error) {
  return [error.message || String(error), error.details, error.hint, error.code && `(code ${error.code})`]
    .filter(Boolean)
    .join(' · ');
}

function initClient() {
  const { supabaseUrl, supabaseAnonKey } = window.RIEGO_CONFIG || {};

  if (typeof window.supabase === 'undefined' || typeof window.Chart === 'undefined') {
    throw new Error('No se pudieron cargar las librerías desde el CDN. Revisá tu conexión y recargá la página.');
  }
  if (!supabaseUrl || !supabaseAnonKey || supabaseUrl.includes('TU_') || supabaseAnonKey.includes('TU_')) {
    throw new Error('Falta completar web/config.js con la URL del proyecto y la anon key.');
  }
  if (/\/rest\/v1\//.test(supabaseUrl)) {
    throw new Error('En config.js va solo la URL del proyecto, sin la parte /rest/v1/...\nEjemplo: https://tuproyecto.supabase.co');
  }

  return window.supabase.createClient(supabaseUrl, supabaseAnonKey);
}

// ─── Consultas ────────────────────────────────────────────────────────────────

const SELECT_COLUMNS =
  'id,humidity,watered,effective_at,recorded_at,created_at,fault,dropped,dry_threshold,device_id,firmware';

// Consulta una fila más allá del techo para saber si el rango quedó truncado.
async function hasMoreReadings(since) {
  let query = db
    .from('readings')
    .select('id')
    .order('effective_at', { ascending: false })
    .order('id', { ascending: false })
    .range(MAX_ROWS, MAX_ROWS);
  if (since) query = query.gte('effective_at', since);

  const { data, error } = await query;
  if (error) throw new Error(describeError(error));
  return data.length > 0;
}

async function fetchReadings(range) {
  const rows = [];
  const since = range.ms ? new Date(Date.now() - range.ms).toISOString() : null;

  // Orden descendente: si se llega al techo de MAX_ROWS, lo que se descarta es la
  // historia vieja, no las lecturas recientes.
  //
  // El desempate por id NO es decorativo: el firmware manda 4 lecturas en un solo
  // INSERT, así que comparten el mismo effective_at y el orden queda empatado. Con
  // empates Postgres no garantiza el mismo orden entre dos queries, y al paginar
  // con .range() eso duplica y omite filas. id es único: orden total, paginado sano.
  for (let from = 0; from < MAX_ROWS; from += PAGE_SIZE) {
    let query = db
      .from('readings')
      .select(SELECT_COLUMNS)
      .order('effective_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, from + PAGE_SIZE - 1);
    if (since) query = query.gte('effective_at', since);

    const { data, error } = await query;
    if (error) throw new Error(describeError(error));

    rows.push(...data);
    if (data.length < PAGE_SIZE) {
      rows.reverse();
      return { rows, truncated: false };
    }
  }

  rows.reverse();
  let truncated = true;
  try {
    truncated = await hasMoreReadings(since);
  } catch {
    // Si falla la consulta extra, mostramos el aviso conservador y no perdemos
    // las filas que sí llegaron.
  }
  return { rows, truncated };
}

async function fetchLatest() {
  const { data, error } = await db
    .from('readings')
    .select(SELECT_COLUMNS)
    .order('effective_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(describeError(error));
  return data; // null si la tabla está vacía
}

async function fetchWaterings() {
  const { data, error } = await db
    .from('readings')
    .select('id,humidity,effective_at')
    .eq('watered', true)
    .order('effective_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(EVENTS_LIMIT);

  if (error) throw new Error(describeError(error));
  return data;
}

// Conteo exacto del rango: no depende de MAX_ROWS ni de las filas traídas.
async function fetchWateringsCount(range) {
  const since = range.ms ? new Date(Date.now() - range.ms).toISOString() : null;
  let query = db
    .from('readings')
    .select('id', { count: 'exact', head: true })
    .eq('watered', true);
  if (since) query = query.gte('effective_at', since);

  const { count, error } = await query;
  if (error) throw new Error(describeError(error));
  return count ?? 0;
}

// ─── Render ───────────────────────────────────────────────────────────────────

function showNotice(text, kind) {
  if (!text) {
    el.notice.hidden = true;
    return;
  }
  el.notice.hidden = false;
  el.notice.className = `notice ${kind}`;
  el.notice.textContent = text;
}

// Devuelve si la última lectura está vieja. El aviso lo decide load(), que es el
// único que ve el panorama completo (consultas falladas, rango vacío, etc.).
function renderStats(latest) {
  if (!latest) {
    el.humidity.textContent = '—';
    el.humidity.className = 'value';
    el.humidityNote.textContent = 'sin datos';
    el.state.textContent = '—';
    el.last.textContent = '—';
    el.last.className = 'value small';
    el.last.title = '';
    el.waterings.textContent = '—';
    if (el.deviceInfo) {
      el.deviceInfo.textContent = '';
      el.deviceInfo.hidden = true;
    }
    return { stale: false, when: null };
  }

  const when = new Date(timestampOf(latest)).getTime();
  const stale = Date.now() - when > STALE_MS;
  const threshold = Number.isFinite(latest.dry_threshold) ? latest.dry_threshold : DRY_THRESHOLD_FALLBACK;
  const fault = Boolean(latest.fault);

  el.humidity.textContent = `${latest.humidity}%`;
  el.humidity.className = `value ${fault ? 'fault' : latest.humidity < threshold ? 'dry' : 'wet'}`;
  el.humidityNote.textContent = fault
    ? 'última lectura con falla de sensor'
    : latest.humidity < threshold
      ? `por debajo del umbral (${threshold}%)`
      : `sobre el umbral (${threshold}%)`;

  el.state.textContent = fault ? 'Falla de sensor' : latest.watered ? 'Regó en la última medición' : 'Sin riego';
  el.last.textContent = `${relative(when)}${stale ? ' ⚠' : ''}`;
  el.last.title = fmtFull.format(when);
  el.last.className = `value small${stale ? ' stale' : ''}`;

  if (el.deviceInfo) {
    el.deviceInfo.textContent = latest.device_id
      ? `${latest.device_id}${latest.firmware ? ` · firmware ${latest.firmware}` : ''}`
      : '';
    el.deviceInfo.hidden = !latest.device_id;
  }

  return { stale, when };
}

function renderChart(rows, thresholdPct) {
  // Un punto por lectura real. El promedio de un bucket fabrica valores que ninguna
  // medición tuvo: un riego a 0 % terminaba dibujado en 68 % porque el promedio de
  // esos 30 minutos incluía las lecturas mojadas posteriores al riego.
  // Las filas con falla no son mediciones válidas: se excluyen de la serie.
  const validRows = rows.filter((row) => !row.fault);
  const faultCount = rows.length - validRows.length;
  const points = validRows
    .map((row) => ({ x: new Date(timestampOf(row)).getTime(), y: row.humidity, watered: row.watered }))
    .sort((a, b) => a.x - b.x);

  if (!chart) {
    chart = new Chart(document.getElementById('chart'), {
      type: 'line',
      data: { datasets: [] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        // Requisito del plugin de decimation: sin parseo interno y con los datos ya
        // ordenados por x.
        parsing: false,
        // nearest + axis x es el modo que la doc de Chart.js recomienda con decimation.
        interaction: { mode: 'nearest', axis: 'x', intersect: false },
        scales: {
          x: {
            type: 'linear',
            ticks: {
              maxRotation: 0,
              autoSkip: true,
              color: '#93a1b0',
              callback: (value) => fmtShort.format(new Date(value)),
            },
            grid: { color: '#2e3945' },
            // Posiciones de tick en horas/días redondos dentro del rango visible.
            afterBuildTicks: (axis) => {
              if (!Number.isFinite(axis.min) || !Number.isFinite(axis.max)) {
                axis.ticks = [];
                return;
              }
              const step = tickStep(axis.max - axis.min);
              const start = Math.ceil(axis.min / step) * step;
              const ticks = [];
              for (let value = start; value <= axis.max; value += step) ticks.push({ value });
              // Con un solo punto el rango es mínimo y el paso puede no dejar ticks.
              if (ticks.length === 0) ticks.push({ value: axis.min });
              if (ticks.length === 1 && axis.max !== ticks[0].value) ticks.push({ value: axis.max });
              axis.ticks = ticks;
            },
          },
          y: { min: 0, max: 100, ticks: { color: '#93a1b0', callback: (v) => `${v}%` }, grid: { color: '#2e3945' } },
        },
        plugins: {
          legend: { labels: { color: '#e6edf3', boxWidth: 12 } },
          tooltip: {
            callbacks: {
              title: (items) => (items.length ? fmtFull.format(new Date(items[0].parsed.x)) : ''),
              label: (ctx) => `${ctx.dataset.label}: ${ctx.parsed.y}%`,
            },
          },
          // min-max descarta puntos reales pero nunca inventa valores. Solo aplica a
          // datasets de tipo line: por eso los riegos van como scatter y quedan
          // fuera del alcance del plugin (ningún evento se pierde).
          decimation: { enabled: true, algorithm: 'min-max' },
        },
      },
    });
  }

  const humidity = points.map(({ x, y }) => ({ x, y }));
  const waterings = points.filter((point) => point.watered).map(({ x, y }) => ({ x, y }));
  const first = points.length ? points[0].x : null;
  const last = points.length ? points[points.length - 1].x : null;
  const thresholdY = Number.isFinite(thresholdPct) ? thresholdPct : DRY_THRESHOLD_FALLBACK;
  const thresholdLine = first === null ? [] : [{ x: first, y: thresholdY }, { x: last, y: thresholdY }];

  chart.data.datasets = points.length
    ? [
        {
          label: 'Humedad',
          type: 'line',
          data: humidity,
          borderColor: '#3fb950',
          backgroundColor: 'rgba(63, 185, 80, 0.15)',
          fill: true,
          borderWidth: 2,
          pointRadius: 0,
          tension: 0.25,
        },
        {
          label: 'Umbral de riego',
          type: 'line',
          data: thresholdLine,
          borderColor: '#d29922',
          borderDash: [5, 5],
          borderWidth: 1,
          pointRadius: 0,
        },
        {
          label: 'Riego',
          type: 'scatter',
          data: waterings,
          borderColor: '#f85149',
          backgroundColor: '#f85149',
          pointRadius: 5,
          pointHoverRadius: 7,
        },
      ]
    : [];
  if (first === null) {
    chart.options.scales.x.min = undefined;
    chart.options.scales.x.max = undefined;
  } else {
    // Eje pegado a los datos reales: sin esto el ajuste "nice" del eje linear deja
    // horas muertas a los costados.
    chart.options.scales.x.min = first;
    chart.options.scales.x.max = last === first ? first + MIN_MS : last;
  }
  chart.update();

  const suffix = faultCount ? ` · ${faultCount} con falla (excluidas)` : '';
  el.chartNote.textContent = points.length
    ? `${rows.length} lecturas${suffix} · sin promediar`
    : faultCount
      ? `Sin lecturas válidas: ${faultCount} con falla de sensor.`
      : 'Sin lecturas en este rango.';
}

function renderEvents(waterings, message) {
  el.eventsBody.replaceChildren();

  if (!waterings.length) {
    const row = document.createElement('tr');
    const cell = document.createElement('td');
    cell.colSpan = 2;
    cell.className = 'muted';
    cell.textContent = message || 'Sin riegos registrados.';
    row.append(cell);
    el.eventsBody.append(row);
    return;
  }

  for (const watering of waterings) {
    const when = new Date(timestampOf(watering)).getTime();
    const row = document.createElement('tr');
    const time = document.createElement('td');
    time.textContent = fmtFull.format(when);
    time.title = relative(when);
    const humidity = document.createElement('td');
    humidity.textContent = `${watering.humidity}%`;
    row.append(time, humidity);
    el.eventsBody.append(row);
  }
}

// ─── Orquestación ─────────────────────────────────────────────────────────────

const RLS_HINT =
  'La tabla `readings` está vacía o RLS no deja leerla con la anon key.\n' +
  'Ojo: cuando RLS bloquea, Supabase devuelve 0 filas, no un error. Revisá que hayas ' +
  'corrido el bloque de migración de insert.sql (policy de SELECT para anon).';

async function load() {
  if (loading) return;
  loading = true;
  el.refresh.disabled = true;

  try {
    const range = RANGES[currentRange];
    const problems = [];

    // allSettled y no all: cada panel se dibuja con lo que haya llegado. Una consulta
    // que falla no tiene que dejar el dashboard entero en blanco.
    const [latestResult, readingsResult, wateringsResult, countResult] = await Promise.allSettled([
      fetchLatest(),
      fetchReadings(range),
      fetchWaterings(),
      fetchWateringsCount(range),
    ]);

    const unwrap = (result, label) => {
      if (result.status === 'fulfilled') return result.value;
      problems.push(`${label}: ${result.reason.message}`);
      return null;
    };

    const readings = unwrap(readingsResult, 'lecturas');
    const waterings = unwrap(wateringsResult, 'riegos');
    const wateringCount = unwrap(countResult, 'conteo de riegos');
    const latest = unwrap(latestResult, 'última lectura') || (readings?.rows.at(-1) ?? null);
    const threshold = Number.isFinite(latest?.dry_threshold) ? latest.dry_threshold : DRY_THRESHOLD_FALLBACK;

    const stats = renderStats(latest);
    if (readings) {
      renderChart(readings.rows, threshold);
    } else {
      el.chartNote.textContent = 'No se pudieron cargar las lecturas.';
    }
    renderEvents(waterings || [], waterings ? null : 'No se pudieron cargar los riegos.');
    el.waterings.textContent = wateringCount == null ? '—' : `${wateringCount} en el rango`;

    const dropped = Boolean(readings && readings.rows.some((row) => Number(row.dropped) > 0));
    const fault = Boolean(latest && latest.fault);

    if (problems.length) {
      showNotice(problems.join('\n'), 'error');
    } else if (!latest && !(readings && readings.rows.length)) {
      showNotice(RLS_HINT, 'error');
    } else if (readings && !readings.rows.length) {
      showNotice('No hay lecturas en este rango. Probá con uno más amplio.', 'warn');
    } else if (readings && readings.truncated) {
      showNotice(`Se muestran solo las ${MAX_ROWS} lecturas más recientes del rango.`, 'warn');
    } else if (fault) {
      showNotice('La última lectura reporta una falla de sensor. Revisá el sensor y el cableado.', 'warn');
    } else if (dropped) {
      showNotice('El equipo descartó lecturas por falta de conexión. Revisá WiFi y cobertura.', 'warn');
    } else if (stats.stale) {
      showNotice(
        `La última lectura llegó ${relative(stats.when)}. El equipo manda un lote cada ~20 min, ` +
          'así que probablemente esté sin batería, sin WiFi o dormido.',
        'warn'
      );
    } else {
      showNotice('');
    }

    el.updated.textContent = `actualizado ${fmtTime.format(Date.now())}`;
  } catch (error) {
    showNotice(error.message || String(error), 'error');
  } finally {
    loading = false;
    el.refresh.disabled = false;
  }
}

function buildRangeButtons() {
  for (const key of Object.keys(RANGES)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = key === 'all' ? 'Todo' : key;
    button.setAttribute('aria-pressed', String(key === currentRange));
    button.addEventListener('click', () => {
      currentRange = key;
      for (const child of el.ranges.children) {
        child.setAttribute('aria-pressed', String(child === button));
      }
      load();
    });
    el.ranges.append(button);
  }
}

function boot() {
  el.tz.textContent = Intl.DateTimeFormat().resolvedOptions().timeZone;
  buildRangeButtons();
  el.refresh.addEventListener('click', load);

  let lastLoad = Date.now();
  const reload = () => {
    lastLoad = Date.now();
    load();
  };

  try {
    db = initClient();
  } catch (error) {
    showNotice(error.message, 'error');
    return;
  }

  setInterval(reload, REFRESH_MS);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - lastLoad > REFRESH_MS) reload();
  });

  load();
}

boot();
