// Rekenregels voor Trackweather. Alles hier is een vuistregel of standaard natuurkunde,
// geen teamdata. Pure functies, geen browser nodig.

export const RAD = Math.PI / 180;
export const DEG = 180 / Math.PI;
const R_EARTH = 6371000;

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, f) => a + (b - a) * f;
export const norm360 = (d) => ((d % 360) + 360) % 360;
/** Kleinste hoekverschil a-b in graden, tussen -180 en 180 */
export const angDiff = (a, b) => ((a - b + 540) % 360) - 180;

// ---------- Geo ----------
export function dist(a, b) {
  const dLat = (b[1] - a[1]) * RAD, dLon = (b[0] - a[0]) * RAD;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.sqrt(s));
}
export function bearing(a, b) {
  const y = Math.sin((b[0] - a[0]) * RAD) * Math.cos(b[1] * RAD);
  const x = Math.cos(a[1] * RAD) * Math.sin(b[1] * RAD) - Math.sin(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.cos((b[0] - a[0]) * RAD);
  return norm360(Math.atan2(y, x) * DEG);
}
export function dest(p, brg, meters) {
  const d = meters / R_EARTH, th = brg * RAD, la1 = p[1] * RAD, lo1 = p[0] * RAD;
  const la2 = Math.asin(Math.sin(la1) * Math.cos(d) + Math.cos(la1) * Math.sin(d) * Math.cos(th));
  const lo2 = lo1 + Math.atan2(Math.sin(th) * Math.sin(d) * Math.cos(la1), Math.cos(d) - Math.sin(la1) * Math.sin(la2));
  return [lo2 * DEG, la2 * DEG];
}
const COMPASS = ['N', 'NO', 'O', 'ZO', 'Z', 'ZW', 'W', 'NW'];
export const compass = (d) => COMPASS[Math.round(norm360(d) / 45) % 8];
const COMPASS_LONG = ['noord', 'noordoost', 'oost', 'zuidoost', 'zuid', 'zuidwest', 'west', 'noordwest'];
export const compassLong = (d) => COMPASS_LONG[Math.round(norm360(d) / 45) % 8];

// ---------- Zon ----------
/** Zonnestand. az = graden vanaf noord met de klok mee, alt = graden boven de horizon. */
export function sunPosition(ms, lat, lon) {
  const d = ms / 86400000 + 2440587.5 - 2451545.0;
  const g = (357.529 + 0.98560028 * d) * RAD;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * RAD;
  const e = (23.439 - 0.00000036 * d) * RAD;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = norm360((18.697374558 + 24.06570982441908 * d) * 15);
  const ha = (gmst + lon) * RAD - ra;
  const la = lat * RAD;
  const alt = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(ha));
  const az = Math.atan2(Math.sin(ha), Math.cos(ha) * Math.sin(la) - Math.tan(dec) * Math.cos(la));
  return { az: norm360(az * DEG + 180), alt: alt * DEG };
}

// ---------- Circuit ----------
/**
 * Maakt van een lijst coördinaten een baan in rijrichting.
 * anticlockwise = true als er tegen de klok in gereden wordt.
 */
export function buildTrack(coords, anticlockwise) {
  let pts = coords.map((c) => [c[0], c[1]]);
  if (dist(pts[0], pts[pts.length - 1]) > 1) pts.push(pts[0]);
  let area = 0;
  for (let i = 0; i < pts.length - 1; i++) area += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
  const isCcw = area > 0;
  if (isCcw !== !!anticlockwise) pts.reverse();

  const segs = [];
  let cum = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1], len = dist(a, b);
    if (len < 0.5) continue;
    segs.push({ a, b, len, cum, heading: bearing(a, b), mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] });
    cum += len;
  }
  let minX = 180, maxX = -180, minY = 90, maxY = -90;
  for (const p of pts) { minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }
  const center = [(minX + maxX) / 2, (minY + maxY) / 2];
  const radius = Math.max(...pts.map((p) => dist(center, p)));
  return { pts, segs, length: cum, center, radius, bbox: [[minX, minY], [maxX, maxY]], straights: findStraights(segs) };
}

export function pointAt(track, meters) {
  const m = ((meters % track.length) + track.length) % track.length;
  for (const s of track.segs) {
    if (m <= s.cum + s.len) {
      const f = (m - s.cum) / s.len;
      return [lerp(s.a[0], s.b[0], f), lerp(s.a[1], s.b[1], f)];
    }
  }
  return track.segs[0].a;
}

/** Rechte stukken: aaneengesloten segmenten die samen nauwelijks van richting veranderen. */
export function findStraights(segs, minLen = 350) {
  const n = segs.length;
  if (!n) return [];
  // begin bij de scherpste knik, zodat een recht stuk niet over het startpunt van de lijst valt
  let start = 0, worst = -1;
  for (let i = 0; i < n; i++) {
    const turn = Math.abs(angDiff(segs[i].heading, segs[(i + n - 1) % n].heading));
    if (turn > worst) { worst = turn; start = i; }
  }
  const out = [];
  let group = null;
  const close = () => { if (group && group.len >= minLen) out.push(group); group = null; };
  for (let k = 0; k < n; k++) {
    const i = (start + k) % n, s = segs[i];
    if (group && Math.abs(angDiff(s.heading, group.h0)) < 7 && Math.abs(angDiff(s.heading, group.last)) < 5) {
      group.len += s.len; group.last = s.heading; group.idx.push(i);
    } else {
      close();
      group = { h0: s.heading, last: s.heading, len: s.len, idx: [i] };
    }
  }
  close();
  return out
    .map((g) => {
      const first = segs[g.idx[0]], lastS = segs[g.idx[g.idx.length - 1]];
      return { len: g.len, heading: bearing(first.a, lastS.b), idx: g.idx, mid: [(first.a[0] + lastS.b[0]) / 2, (first.a[1] + lastS.b[1]) / 2] };
    })
    .sort((a, b) => b.len - a.len)
    .slice(0, 3);
}

// ---------- Wind ----------
/** head > 0 is tegenwind, head < 0 is meewind. cross is zijwind (absolute waarde telt). */
export function windComponents(speed, fromDeg, heading) {
  const rel = (fromDeg - heading) * RAD;
  return { head: speed * Math.cos(rel), cross: speed * Math.sin(rel) };
}

// ---------- Baan en banden (vuistregels) ----------
/** Geschatte baantemperatuur uit luchttemperatuur, zonkracht (W/m2), wind (km/u) en regen (mm/u). */
export function trackTemp(air, sun, wind, rainRate) {
  if (rainRate >= 0.2) return air + 1;
  const cooling = 1 - clamp(wind, 0, 40) / 100;
  return air + 0.028 * Math.max(0, sun) * cooling + (sun < 20 ? 1.5 : 0);
}

export const TYRE_ZONES = [
  { max: 18, key: 'koud', label: 'Koud', color: '#4aa8ff', text: 'Banden komen moeilijk op temperatuur. Weinig grip in de eerste ronden en kans op korrelvorming (graining).' },
  { max: 28, key: 'koel', label: 'Koel', color: '#39d0c8', text: 'Opwarmen kost tijd, vooral de harde band. Weinig slijtage door hitte.' },
  { max: 42, key: 'venster', label: 'In het venster', color: '#4fe08a', text: 'Banden werken zoals bedoeld. Slijtage is normaal.' },
  { max: 50, key: 'heet', label: 'Heet', color: '#ffb020', text: 'Achterbanden raken snel oververhit. Meer slijtage, zachte band houdt het korter vol.' },
  { max: 999, key: 'zeerheet', label: 'Zeer heet', color: '#ff5a4d', text: 'Banden oververhitten. Rijders moeten sparen, extra pitstop wordt aantrekkelijker.' },
];
export const tyreZone = (tt) => TYRE_ZONES.find((z) => tt < z.max);

export const RAIN_STATES = [
  { max: 0.2, key: 'droog', label: 'Droog', tyre: 'Slicks', color: '#8b97ad' },
  { max: 1, key: 'vochtig', label: 'Vochtig', tyre: 'Slicks op het randje, intermediates in beeld', color: '#7cc4ff' },
  { max: 4, key: 'nat', label: 'Nat', tyre: 'Intermediates', color: '#3b8dff' },
  { max: 8, key: 'zeernat', label: 'Zeer nat', tyre: 'Volle regenbanden', color: '#2a55f0' },
  { max: 9999, key: 'extreem', label: 'Extreem nat', tyre: 'Kans op safety car of rode vlag', color: '#8a3df0' },
];
export const rainState = (mmh) => RAIN_STATES.find((z) => mmh < z.max);

/** Luchtdichtheid in kg/m3 uit temperatuur (C), luchtdruk op de grond (hPa) en luchtvochtigheid (%). */
export function airDensity(tC, pHpa, rh) {
  const T = tC + 273.15;
  const pv = (rh / 100) * 6.1078 * 10 ** ((7.5 * tC) / (tC + 237.3)) * 100;
  const pd = pHpa * 100 - pv;
  return pd / (287.058 * T) + pv / (461.495 * T);
}
export const RHO_STD = 1.225;

/** Eigen index 0-100: hoeveel kan het weer deze sessie door elkaar gooien. */
export function chaosIndex({ probMax = 0, rateMax = 0, gustMax = 0, ttMin = 30, ttMax = 30, windShift = 0 }) {
  let s = probMax * 0.45 + Math.min(rateMax * 8, 25);
  if (gustMax > 30) s += Math.min((gustMax - 30) * 0.8, 15);
  if (ttMax > 48) s += Math.min((ttMax - 48) * 1.5, 10);
  if (ttMin < 18) s += Math.min((18 - ttMin) * 1.2, 10);
  if (ttMax - ttMin > 8) s += 5;
  s += Math.min(windShift / 18, 5);
  return Math.round(clamp(s, 0, 100));
}

// ---------- Kleur ----------
export function mix(c1, c2, f) {
  const p = (c) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const a = p(c1), b = p(c2);
  return '#' + a.map((v, i) => Math.round(lerp(v, b[i], clamp(f, 0, 1))).toString(16).padStart(2, '0')).join('');
}
/** Kleur uit een reeks [waarde, kleur] stops. */
export function ramp(stops, v) {
  if (v <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    if (v <= stops[i][0]) return mix(stops[i - 1][1], stops[i][1], (v - stops[i - 1][0]) / (stops[i][0] - stops[i - 1][0]));
  }
  return stops[stops.length - 1][1];
}
