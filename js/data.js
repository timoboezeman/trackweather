// Ophalen van kalender, circuits, weer en radar. Alleen open bronnen, geen officiële timingdata.
import { buildTrack, pointAt, dist, dest } from './physics.js?v=34';

const SESSION_DEFS = [
  ['FirstPractice', 'Vrije training 1', 'VT1', 60],
  ['SecondPractice', 'Vrije training 2', 'VT2', 60],
  ['ThirdPractice', 'Vrije training 3', 'VT3', 60],
  ['SprintQualifying', 'Sprintkwalificatie', 'SK', 44],
  ['SprintShootout', 'Sprintkwalificatie', 'SK', 44],
  ['Sprint', 'Sprint', 'Sprint', 45],
  ['Qualifying', 'Kwalificatie', 'Kwali', 60],
];

// Circuits waar tegen de klok in wordt gereden (eigen kennis, niet per baan geverifieerd).
const ANTICLOCKWISE = new Set(['yas_marina', 'interlagos', 'americas', 'marina_bay', 'baku', 'miami', 'jeddah', 'vegas', 'imola', 'istanbul']);
// Rijrichting onzeker: achtvorm of nieuw circuit.
export const DIRECTION_UNSURE = new Set(['suzuka', 'madring']);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** Haalt JSON op. Bij een tijdelijke storing (429 of 5xx) nog twee keer proberen. */
const getJson = async (url) => {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await wait(900 * attempt);
    try {
      const r = await fetch(url);
      const j = await r.json().catch(() => null);
      if (r.ok && j) return j;
      lastErr = new Error((j && j.reason) || `storing bij de bron (${r.status})`);
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { lastErr = e; }
  }
  throw lastErr;
};

export async function fetchSeason(year) {
  const j = await getJson(`https://api.jolpi.ca/ergast/f1/${year}/races/?limit=100`);
  return j.MRData.RaceTable.Races.map((r) => {
    const sessions = [];
    for (const [key, label, short, mins] of SESSION_DEFS) {
      const s = r[key];
      if (!s || !s.date) continue;
      const start = Date.parse(`${s.date}T${s.time || '12:00:00Z'}`);
      sessions.push({ key, label, short, start, end: start + mins * 60000 });
    }
    const raceStart = Date.parse(`${r.date}T${r.time || '13:00:00Z'}`);
    sessions.push({ key: 'Race', label: 'Race', short: 'Race', start: raceStart, end: raceStart + 120 * 60000 });
    sessions.sort((a, b) => a.start - b.start);
    return {
      season: +r.season, round: +r.round, name: r.raceName,
      circuitId: r.Circuit.circuitId, circuitName: r.Circuit.circuitName,
      locality: r.Circuit.Location.locality, country: r.Circuit.Location.country,
      lat: +r.Circuit.Location.lat, lon: +r.Circuit.Location.long,
      sessions, start: sessions[0].start, end: sessions[sessions.length - 1].end,
    };
  });
}

let circuitsCache = null;
export async function loadTrack(race) {
  circuitsCache ||= await getJson('data/f1-circuits.geojson');
  let best = null, bestD = 15000;
  for (const f of circuitsCache.features) {
    const d = dist(f.geometry.coordinates[0], [race.lon, race.lat]);
    if (d < bestD) { bestD = d; best = f; }
  }
  if (!best) return null;
  const track = buildTrack(best.geometry.coordinates, ANTICLOCKWISE.has(race.circuitId));
  track.altitude = best.properties.altitude;
  track.directionUnsure = DIRECTION_UNSURE.has(race.circuitId);
  return track;
}

const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);
const DAY = 86400000;
const GRID_N = 7, GRID_STEP = 12000;

/**
 * Weer voor een raceweekend: per kwartier op 5 punten rond de baan, plus een raster van 7x7
 * punten (12 km uit elkaar) voor het regenveld. Geeft {ok:false, reason} als het weekend
 * buiten het bereik van de verwachting valt.
 */
export async function fetchWeather(race, track) {
  const now = Date.now();
  let from = race.start - DAY, to = race.end + DAY;
  if (to < now - 88 * DAY) return { ok: false, reason: 'past' };
  if (from > now + 14 * DAY) return { ok: false, reason: 'future', available: from - 14 * DAY };
  from = Math.max(from, now - 88 * DAY);
  to = Math.min(to, now + 14 * DAY);

  const center = track ? track.center : [race.lon, race.lat];
  const points = [center];
  if (track) for (let q = 0; q < 4; q++) points.push(pointAt(track, (track.length * (q + 0.5)) / 4));
  const range = `&start_date=${isoDate(from)}&end_date=${isoDate(to)}&timeformat=unixtime&timezone=auto`;
  const ll = (pts) => `latitude=${pts.map((p) => p[1].toFixed(4)).join(',')}&longitude=${pts.map((p) => p[0].toFixed(4)).join(',')}`;

  const grid = [];
  const half = (GRID_N - 1) / 2;
  for (let iy = -half; iy <= half; iy++) for (let ix = -half; ix <= half; ix++) {
    grid.push(dest(dest(center, 0, iy * GRID_STEP), 90, ix * GRID_STEP));
  }

  const base = 'https://api.open-meteo.com/v1/forecast?';
  const [main, field] = await Promise.all([
    getJson(`${base}${ll(points)}&minutely_15=temperature_2m,precipitation,wind_speed_10m,wind_direction_10m,wind_gusts_10m,shortwave_radiation&hourly=relative_humidity_2m,surface_pressure,cloud_cover,precipitation_probability${range}`),
    getJson(`${base}${ll(grid)}&hourly=precipitation${range}`).catch(() => null),
  ]);
  const arr = Array.isArray(main) ? main : [main];
  const c = arr[0];
  const m = c.minutely_15, h = c.hourly;
  return {
    ok: true,
    offset: c.utc_offset_seconds, tz: c.timezone_abbreviation, elevation: c.elevation,
    t0: m.time[0] * 1000, t1: m.time[m.time.length - 1] * 1000,
    m15: {
      time: m.time, temp: m.temperature_2m, precip: m.precipitation, wind: m.wind_speed_10m,
      dir: m.wind_direction_10m, gust: m.wind_gusts_10m, sun: m.shortwave_radiation,
    },
    hourly: { time: h.time, rh: h.relative_humidity_2m, pressure: h.surface_pressure, cloud: h.cloud_cover, prob: h.precipitation_probability },
    points: arr.map((a, i) => ({ pos: points[i], precip: a.minutely_15.precipitation })),
    field: field && Array.isArray(field)
      ? { step: GRID_STEP, time: field[0].hourly.time, cells: field.map((f, i) => ({ pos: grid[i], precip: f.hourly.precipitation })) }
      : null,
  };
}

/** Waarde uit een tijdreeks met vaste stap, lineair tussen twee meetpunten. */
export function sample(times, vals, ms, nearest = false) {
  const t = ms / 1000, n = times.length;
  if (!n) return null;
  const step = n > 1 ? times[1] - times[0] : 1;
  const x = clampN((t - times[0]) / step, 0, n - 1);
  const i = Math.floor(x), f = x - i;
  const a = vals[i], b = vals[Math.min(i + 1, n - 1)];
  if (a == null) return b ?? null;
  if (nearest || b == null) return f < 0.5 || b == null ? a : b;
  return a + (b - a) * f;
}
const clampN = (v, a, b) => Math.min(b, Math.max(a, v));

export async function fetchRadar() {
  const j = await getJson('https://api.rainviewer.com/public/weather-maps.json');
  return j.radar.past.map((f) => ({ time: f.time * 1000, url: `${j.host}${f.path}/256/{z}/{x}/{y}/2/1_1.png` }));
}
