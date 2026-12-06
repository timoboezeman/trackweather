import * as P from './physics.js';
import { fetchSeason, loadTrack, fetchWeather, sample, fetchRadar } from './data.js';
import { Scene, LENS_COLORS } from './scene.js';

const $ = (s) => document.querySelector(s);
const H = 3600000, MIN = 60000;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const f0 = (v) => Math.round(v).toString();
const f1 = (v) => v.toFixed(1).replace('.', ',');
const f2 = (v) => v.toFixed(2).replace('.', ',');
const range = (a, b, unit = '') => (Math.round(a) === Math.round(b) ? `${f0(a)}${unit}` : `${f0(Math.min(a, b))} tot ${f0(Math.max(a, b))}${unit}`);

const state = {
  races: [], race: null, track: null, wx: null, session: null, stats: new Map(),
  win: { t0: 0, t1: 1 }, t: Date.now(), lens: 'wind', playing: null, view: 'circuit',
  radarOn: false, radar: [],
};
const scene = new Scene($('#map'), $('#fx'));

// ---------- Tijd ----------
const DAYS = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
const MONTHS = ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
const offsetMs = () => (state.wx?.ok ? state.wx.offset * 1000 : Math.round((state.race?.lon ?? 0) / 15) * H);
const trackClock = (ms) => new Date(ms + offsetMs()).toISOString().slice(11, 16);
const trackDay = (ms) => { const d = new Date(ms + offsetMs()); return `${DAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const myClock = (ms) => new Date(ms).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit' });
const myDay = (ms) => new Date(ms).toLocaleDateString('nl-NL', { weekday: 'short', day: 'numeric', month: 'short' });

// ---------- Weer op één moment ----------
const geo = () => (state.track ? { lon: state.track.center[0], lat: state.track.center[1] } : { lon: state.race.lon, lat: state.race.lat });

function wxAt(t) {
  const g = geo();
  const sun = P.sunPosition(t, g.lat, g.lon);
  const wx = state.wx;
  if (!wx?.ok || t < wx.t0 - 15 * MIN || t > wx.t1 + 15 * MIN) return { has: false, sun };
  const m = wx.m15, h = wx.hourly;
  const temp = sample(m.time, m.temp, t);
  const rate = (sample(m.time, m.precip, t, true) || 0) * 4;
  const wind = sample(m.time, m.wind, t) || 0;
  const sunW = sample(m.time, m.sun, t) || 0;
  const rh = sample(h.time, h.rh, t) ?? 50;
  const pressure = sample(h.time, h.pressure, t) ?? 1013;
  const cloud = sample(h.time, h.cloud, t) ?? 0;
  return {
    has: true, sun, temp, rate, wind,
    dir: sample(m.time, m.dir, t, true) || 0,
    gust: Math.max(sample(m.time, m.gust, t) || 0, wind),
    sunW, rh, pressure, cloud,
    prob: sample(h.time, h.prob, t, true) ?? 0,
    tt: P.trackTemp(temp, sunW, wind, rate),
    rho: P.airDensity(temp, pressure, rh),
    pointRates: wx.points.map((p) => (sample(m.time, p.precip, t, true) || 0) * 4),
  };
}

function glarePct(sun, cloud) {
  const tr = state.track;
  if (!tr || sun.alt <= 0 || sun.alt >= 20 || cloud >= 70) return 0;
  let len = 0;
  for (const s of tr.segs) if (Math.abs(P.angDiff(s.heading, sun.az)) < 28) len += s.len;
  return (len / tr.length) * 100;
}

/** Eerstvolgende zonsopkomst of -ondergang na t (binnen 14 uur). */
function nextSunEvent(t) {
  const g = geo();
  let prev = P.sunPosition(t, g.lat, g.lon).alt;
  for (let x = t + 4 * MIN; x < t + 14 * H; x += 4 * MIN) {
    const alt = P.sunPosition(x, g.lat, g.lon).alt;
    if (prev > -0.8 !== alt > -0.8) return { t: x, type: alt > -0.8 ? 'op' : 'onder' };
    prev = alt;
  }
  return null;
}

// ---------- Samenvatting per sessie ----------
function sessionStats(sess) {
  if (state.stats.has(sess.key)) return state.stats.get(sess.key);
  const wx = state.wx;
  let st = null;
  if (wx?.ok && sess.start >= wx.t0 && sess.end <= wx.t1 + 15 * MIN) {
    const a = { temp: [], tt: [], rate: [], gust: [], prob: [], glare: [], vx: 0, vy: 0, ws: 0, n: 0 };
    for (let t = sess.start; t <= sess.end; t += 5 * MIN) {
      const w = wxAt(t);
      if (!w.has) continue;
      a.temp.push(w.temp); a.tt.push(w.tt); a.rate.push(w.rate); a.gust.push(w.gust); a.prob.push(w.prob);
      a.glare.push(glarePct(w.sun, w.cloud));
      a.vx += Math.sin(w.dir * P.RAD) * w.wind; a.vy += Math.cos(w.dir * P.RAD) * w.wind; a.ws += w.wind; a.n++;
    }
    if (a.n) {
      const mid = wxAt((sess.start + sess.end) / 2), first = wxAt(sess.start), last = wxAt(sess.end);
      const idx = state.race.sessions.indexOf(sess), prev = idx > 0 ? state.race.sessions[idx - 1] : null;
      let rainSincePrev = 0;
      if (prev) for (let t = prev.end; t < sess.start; t += 15 * MIN) rainSincePrev += sample(wx.m15.time, wx.m15.precip, t, true) || 0;
      const sunEv = nextSunEvent(sess.start);
      st = {
        tempMin: Math.min(...a.temp), tempMax: Math.max(...a.temp), ttMin: Math.min(...a.tt), ttMax: Math.max(...a.tt),
        ttStart: first.tt, ttEnd: last.tt, ttMid: mid.tt,
        rateMax: Math.max(...a.rate), total: a.rate.reduce((s, r) => s + r / 12, 0), probMax: Math.max(...a.prob),
        gustMax: Math.max(...a.gust), windAvg: a.ws / a.n, dirAvg: P.norm360(Math.atan2(a.vx, a.vy) * P.DEG),
        windShift: Math.abs(P.angDiff(first.dir, last.dir)), glareMax: Math.max(...a.glare),
        rho: mid.rho, cloud: mid.cloud, sunAlt: mid.sun.alt, prev, rainSincePrev,
        sunEvent: sunEv && sunEv.t < sess.end ? sunEv : null,
      };
      st.chaos = P.chaosIndex(st);
    }
  }
  state.stats.set(sess.key, st);
  return st;
}

const ICON = {
  rain: '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z" fill="none" stroke="currentColor" stroke-width="1.8"/>',
  tyre: '<circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/>',
  wind: '<path d="M3 9h11a3 3 0 1 0-3-3M3 14h15a3 3 0 1 1-3 3M3 19h7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  sun: '<circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M5 5l2 2M17 17l2 2M19 5l-2 2M7 17l-2 2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  air: '<path d="M4 18l5-10 4 7 3-5 4 8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
  track: '<path d="M6 19c0-8 3-13 8-13 3 0 5 2 5 5s-2 4-4 4h-2c-2 0-3 1-3 4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
};

function straightEffect(w) {
  const ah = Math.abs(w.head), ac = Math.abs(w.cross);
  if (Math.max(ah, ac) < 5) return { kind: 'Nauwelijks wind', v: Math.max(ah, ac), c: '#c9d2e3', text: 'Geen merkbaar effect.' };
  if (ac > ah * 1.2) return { kind: 'Zijwind', v: ac, c: LENS_COLORS.cross, text: 'Auto wordt onrustig bij het insturen aan het eind van het rechte stuk.' };
  if (w.head > 0) return { kind: 'Tegenwind', v: ah, c: LENS_COLORS.head, text: 'Lagere topsnelheid, maar meer grip bij het aanremmen.' };
  return { kind: 'Meewind', v: ah, c: LENS_COLORS.tail, text: 'Hogere topsnelheid, maar langere remweg en minder grip in de bocht erna.' };
}

function impacts(sess, st) {
  const out = [];
  if (st.rateMax >= 0.2) {
    out.push({ l: 2, i: 'rain', b: 'Regen tijdens de sessie', t: `Tot ${f1(st.rateMax)} mm per uur, samen ongeveer ${f1(st.total)} mm. Bandenkeuze: ${P.rainState(st.rateMax).tyre.toLowerCase()}.` });
  } else if (st.probMax >= 40) {
    out.push({ l: 1, i: 'rain', b: `Regenkans ${f0(st.probMax)}%`, t: 'Teams houden intermediates klaar. Eén bui op het verkeerde moment gooit de volgorde om.' });
  } else if (st.probMax >= 15) {
    out.push({ l: 0, i: 'rain', b: `Kleine regenkans (${f0(st.probMax)}%)`, t: 'Waarschijnlijk droog. Slicks zijn de logische keuze.' });
  } else {
    out.push({ l: 0, i: 'rain', b: 'Droog', t: `Regenkans ${f0(st.probMax)}%. De hele sessie op slicks.` });
  }
  if (st.prev && st.rainSincePrev >= 0.5) {
    out.push({ l: 1, i: 'track', b: 'Baan schoongespoeld', t: `Sinds ${st.prev.label.toLowerCase()} viel ${f1(st.rainSincePrev)} mm regen. Het rubber is van de baan, dus minder grip in het begin.` });
  }
  const zone = P.tyreZone(st.ttMid);
  let tyreText = zone.text;
  const cool = st.ttStart - st.ttEnd;
  if (cool >= 5) tyreText += ` De baan koelt ongeveer ${f0(cool)}° af tijdens de sessie, waardoor de balans van de auto verschuift.`;
  else if (cool <= -5) tyreText += ` De baan warmt ongeveer ${f0(-cool)}° op tijdens de sessie.`;
  out.push({ l: zone.key === 'venster' ? 0 : zone.key === 'zeerheet' || zone.key === 'koud' ? 2 : 1, i: 'tyre', b: `Baan ${range(st.ttMin, st.ttMax, '°')} (geschat): ${zone.label.toLowerCase()}`, t: tyreText });

  const main = state.track?.straights[0];
  if (main && st.windAvg >= 5) {
    const e = straightEffect(P.windComponents(st.windAvg, st.dirAvg, main.heading));
    out.push({ l: e.v >= 20 ? 2 : e.v >= 10 ? 1 : 0, i: 'wind', b: `${e.kind} op het langste rechte stuk`, t: `${f0(e.v)} km/u over ${f1(main.len / 1000)} km. ${e.text}` });
  }
  if (st.gustMax >= 35) out.push({ l: 2, i: 'wind', b: `Windstoten tot ${f0(st.gustMax)} km/u`, t: 'De auto reageert onvoorspelbaar in snelle bochten. Meer kans op fouten en spins.' });
  else if (st.gustMax >= 22) out.push({ l: 1, i: 'wind', b: `Windstoten tot ${f0(st.gustMax)} km/u`, t: 'Merkbaar in snelle bochten: de ene ronde meer grip dan de andere.' });
  else if (!main || st.windAvg < 5) out.push({ l: 0, i: 'wind', b: 'Weinig wind', t: `Gemiddeld ${f0(st.windAvg)} km/u. Geen merkbaar effect op de auto.` });
  if (st.windShift >= 60 && st.windAvg >= 8) out.push({ l: 1, i: 'wind', b: 'Wind draait tijdens de sessie', t: `De windrichting schuift ongeveer ${f0(st.windShift)}° op. Rempunten veranderen onderweg.` });

  if (st.glareMax >= 3) out.push({ l: st.glareMax >= 12 ? 2 : 1, i: 'sun', b: `Laagstaande zon op ${f0(st.glareMax)}% van de ronde`, t: 'Rijders kijken daar recht tegen de zon in. Rempunten en bochtingangen zijn lastiger te zien.' });
  if (st.sunEvent?.type === 'onder') out.push({ l: 1, i: 'sun', b: `Zon gaat onder om ${trackClock(st.sunEvent.t)}`, t: 'Daarna koelt de baan snel af. Wie laat rijdt, heeft andere omstandigheden dan wie vroeg rijdt.' });

  const d = (st.rho / P.RHO_STD - 1) * 100;
  if (d <= -3) out.push({ l: d <= -10 ? 2 : 1, i: 'air', b: `Lucht ${f0(-d)}% dunner dan standaard`, t: 'Minder downforce en minder luchtweerstand: hogere topsnelheid, minder grip in bochten. Koelen van motor en remmen is zwaarder.' });
  else if (d >= 3) out.push({ l: 0, i: 'air', b: `Lucht ${f0(d)}% dichter dan standaard`, t: 'Iets meer downforce en luchtweerstand. Koelen gaat makkelijker.' });
  return out;
}

// ---------- Renderen: kop en sessies ----------
function renderHeader() {
  const r = state.race;
  $('#race-kicker').textContent = `Ronde ${r.round}/${state.races.filter((x) => x.season === r.season).length}`;
  $('#race-title').textContent = r.name;
  document.title = `${r.name}: Trackweather`;
}

function renderSessions() {
  const now = Date.now();
  $('#session-chips').innerHTML = state.race.sessions.map((s) => {
    const cls = [s === state.session ? 'on' : '', s.end < now ? 'done' : '', s.start <= now && s.end >= now ? 'live' : ''].join(' ');
    return `<button role="tab" data-key="${s.key}" class="${cls}">${esc(s.short)}<small>${trackDay(s.start).slice(0, 2)} ${trackClock(s.start)}</small></button>`;
  }).join('');
}

function confidence(sess) {
  const lead = sess.start - Date.now();
  if (sess.end < Date.now()) return ['Terugblik', ''];
  if (lead < 24 * H) return ['Zekerheid hoog', 'c-good'];
  if (lead < 72 * H) return ['Zekerheid redelijk', 'c-good'];
  if (lead < 7 * 24 * H) return ['Zekerheid matig', 'c-warn'];
  return ['Zekerheid laag', 'c-bad'];
}

function renderSummary() {
  const s = state.session, st = sessionStats(s), wx = state.wx;
  $('#session-when').innerHTML = `<b>${esc(s.label)}</b> · ${trackDay(s.start)}, ${trackClock(s.start)} tot ${trackClock(s.end)} op het circuit · bij jou ${myDay(s.start)} ${myClock(s.start)}`;
  const [cl, cc] = confidence(s);
  const chip = $('#confidence');
  chip.textContent = st ? cl : '';
  chip.className = `chip ${cc}`;
  const note = $('#wx-note');
  note.hidden = !!st;
  if (!st) {
    note.textContent = !wx?.ok && wx?.reason === 'future'
      ? `Voor dit weekend is er nog geen verwachting. Die komt rond ${myDay(wx.available)} beschikbaar (16 dagen vooruit).`
      : !wx?.ok && wx?.reason === 'past'
        ? 'Dit weekend is te lang geleden: de weerdata gaat ongeveer drie maanden terug.'
        : !wx?.ok ? `Weerdata ophalen lukte niet${wx?.message ? ` (${wx.message})` : ''}. Probeer het later opnieuw.`
          : 'Deze sessie valt buiten het bereik van de weerdata.';
  }
  for (const id of ['#impact-card', '#chaos-card']) $(id).hidden = !st;
  if (!st) { $('#tiles').innerHTML = ''; $('#qvr-card').hidden = true; return; }

  const zone = P.tyreZone(st.ttMid);
  const d = (st.rho / P.RHO_STD - 1) * 100;
  const sunLine = st.sunEvent ? `Zon ${st.sunEvent.type} om ${trackClock(st.sunEvent.t)}` : st.sunAlt > 0 ? `Zon op ${f0(st.sunAlt)}° hoogte` : 'In het donker';
  const tile = (k, v, sub, pct, c) => `<div class="tile"><div class="k">${k}</div><div class="v">${v}</div><div class="s">${sub}</div>${pct == null ? '' : `<div class="bar" style="--c:${c}"><i style="width:${P.clamp(pct, 2, 100)}%"></i></div>`}</div>`;
  $('#tiles').innerHTML = [
    tile('Lucht', `${range(st.tempMin, st.tempMax)}<small>°C</small>`, sunLine, (st.tempMax / 45) * 100, '#ff9d5c'),
    tile('Baan, geschat', `${range(st.ttMin, st.ttMax)}<small>°C</small>`, zone.label, (st.ttMax / 60) * 100, zone.color),
    tile('Wind', `${f0(st.windAvg)}<small>km/u ${P.compass(st.dirAvg)}</small>`, `Windstoten tot ${f0(st.gustMax)} km/u`, (st.gustMax / 60) * 100, '#35e0ff'),
    tile('Regenkans', `${f0(st.probMax)}<small>%</small>`, st.total >= 0.1 ? `Ongeveer ${f1(st.total)} mm` : 'Geen neerslag verwacht', st.probMax, '#3b8dff'),
    tile('Luchtdichtheid', `${f2(st.rho)}<small>kg/m³</small>`, Math.abs(d) < 1 ? 'Gelijk aan standaard' : `${f0(Math.abs(d))}% ${d < 0 ? 'dunner' : 'dichter'} dan standaard`, (st.rho / 1.3) * 100, '#b18cff'),
    tile('Bewolking', `${f0(st.cloud)}<small>%</small>`, st.glareMax >= 3 ? `Tegenzon op ${f0(st.glareMax)}% van de ronde` : 'Geen hinder van lage zon', st.cloud, '#9fb0c8'),
  ].join('');

  $('#impacts').innerHTML = impacts(s, st).sort((a, b) => b.l - a.l).map((x) => `<li class="l${x.l}"><div class="ico"><svg viewBox="0 0 24 24">${ICON[x.i]}</svg></div><div><b>${esc(x.b)}</b><span>${esc(x.t)}</span></div></li>`).join('');

  const lab = st.chaos < 25 ? ['Rustig', 'c-good'] : st.chaos < 55 ? ['Alert', 'c-warn'] : ['Chaos', 'c-bad'];
  $('#chaos-label').textContent = `${st.chaos}/100 · ${lab[0]}`;
  $('#chaos-label').className = `chip ${lab[1]}`;
  $('#chaos-fill').style.width = `${100 - st.chaos}%`;
  $('#chaos-knob').style.left = `${st.chaos}%`;
  const why = [];
  if (st.probMax >= 15) why.push(`regenkans ${f0(st.probMax)}%`);
  if (st.gustMax > 30) why.push(`windstoten tot ${f0(st.gustMax)} km/u`);
  if (st.ttMax > 48) why.push('zeer hete baan');
  if (st.ttMin < 18) why.push('koude baan');
  if (st.ttMax - st.ttMin > 8) why.push('baantemperatuur verandert sterk');
  $('#chaos-text').textContent = `Eigen index: hoe groot is de kans dat het weer deze sessie door elkaar gooit? ${why.length ? `Telt nu mee: ${why.join(', ')}.` : 'Nu telt er weinig mee: stabiel weer.'}`;

  renderQvR();
}

function renderQvR() {
  const q = state.race.sessions.find((x) => x.key === 'Qualifying'), r = state.race.sessions.find((x) => x.key === 'Race');
  const a = q && sessionStats(q), b = r && sessionStats(r);
  $('#qvr-card').hidden = !(a && b);
  if (!(a && b)) return;
  const row = (label, va, vb, unit, big) => {
    const dl = vb - va;
    return `<div>${label}</div><div class="n">${f0(va)}${unit}</div><div class="n">${f0(vb)}${unit}</div><div class="d ${Math.abs(dl) >= big ? 'big' : ''}">${dl >= 0 ? '+' : '−'}${f0(Math.abs(dl))}${unit}</div>`;
  };
  const shift = Math.abs(P.angDiff(a.dirAvg, b.dirAvg));
  const notes = [];
  const dtt = b.ttMid - a.ttMid;
  if (Math.abs(dtt) >= 5) notes.push(`De baan is in de race ongeveer ${f0(Math.abs(dtt))}° ${dtt < 0 ? 'koeler' : 'warmer'} dan in de kwalificatie. ${dtt > 0 ? 'Een afstelling die zaterdag de banden spaarde, kan zondag te zacht zijn voor de achterbanden.' : 'Banden opwarmen wordt lastiger dan op zaterdag.'}`);
  if (shift >= 60 && Math.max(a.windAvg, b.windAvg) >= 8) notes.push(`De wind draait ongeveer ${f0(shift)}°: bochten met meewind krijgen tegenwind en andersom.`);
  if (b.probMax - a.probMax >= 30) notes.push('De race heeft een duidelijk hogere regenkans: een afstelling met meer downforce kan zich dan uitbetalen.');
  if (a.probMax - b.probMax >= 30) notes.push('De kwalificatie heeft een hogere regenkans dan de race: de startopstelling kan verrassen.');
  if (!notes.length) notes.push('Vergelijkbare omstandigheden. De afstelling uit de kwalificatie past ook bij de race.');
  $('#qvr').innerHTML = `<div></div><div class="h">Kwali</div><div class="h">Race</div><div class="h">Verschil</div>
    ${row('Baan', a.ttMid, b.ttMid, '°', 5)}${row('Lucht', (a.tempMin + a.tempMax) / 2, (b.tempMin + b.tempMax) / 2, '°', 4)}
    ${row('Wind', a.windAvg, b.windAvg, '', 8)}${row('Regenkans', a.probMax, b.probMax, '%', 30)}
    <div>Windrichting</div><div class="n">${P.compass(a.dirAvg)}</div><div class="n">${P.compass(b.dirAvg)}</div><div class="d ${shift >= 60 ? 'big' : ''}">${f0(shift)}°</div>
    <div class="qvr-text">${esc(notes.join(' '))}</div>`;
}

// ---------- Tijdmachine ----------
function renderTimeline() {
  const { t0, t1 } = state.win, span = t1 - t0, pct = (t) => ((t - t0) / span) * 100;
  $('#tl-sessions').innerHTML = state.race.sessions.filter((s) => s.end > t0 && s.start < t1)
    .map((s) => `<div class="${s === state.session ? 'sel' : ''}" style="left:${pct(s.start)}%;width:${pct(s.end) - pct(s.start)}%">${esc(s.short)}</div>`).join('');
  const stepH = span > 10 * H ? 2 : 1;
  let ticks = '';
  const off = offsetMs();
  for (let t = Math.ceil((t0 + off) / H) * H - off; t < t1; t += H) {
    const hour = new Date(t + off).getUTCHours();
    if (hour % stepH === 0 && pct(t) > 2 && pct(t) < 98) ticks += `<span style="left:${pct(t)}%">${String(hour).padStart(2, '0')}:00</span>`;
  }
  $('#tl-ticks').innerHTML = ticks;

  let rain = '', path = '';
  if (state.wx?.ok) {
    const n = Math.round(span / (15 * MIN)), tts = [];
    for (let i = 0; i < n; i++) {
      const w = wxAt(t0 + (i + 0.5) * 15 * MIN);
      rain += `<i style="height:${w.has && w.rate >= 0.1 ? P.clamp((w.rate / 6) * 100, 8, 100) : 0}%"></i>`;
      tts.push(w.has ? w.tt : null);
    }
    const vals = tts.filter((v) => v != null);
    if (vals.length > 1) {
      const lo = Math.min(...vals) - 1, hi = Math.max(...vals) + 1;
      path = tts.map((v, i) => (v == null ? '' : `${path === '' && !tts.slice(0, i).some((x) => x != null) ? 'M' : 'L'}${((i + 0.5) / n) * 1000},${88 - ((v - lo) / (hi - lo)) * 62}`)).join(' ');
    }
  }
  $('#tl-rain').innerHTML = rain;
  $('#tl-temp').innerHTML = path ? `<path d="${path}" fill="none" stroke="#ffb020" stroke-width="2" stroke-opacity="0.75" vector-effect="non-scaling-stroke"/>` : '';
  const now = Date.now(), nowEl = $('#tl-now');
  nowEl.hidden = !(now > t0 && now < t1);
  nowEl.style.left = `${pct(now)}%`;
  $('#now-btn').hidden = !(state.wx?.ok && now > state.wx.t0 && now < state.wx.t1);
}

function setTime(t) {
  const { t0, t1 } = state.win;
  state.t = P.clamp(t, t0, t1);
  const f = (state.t - t0) / (t1 - t0);
  $('#scrub').value = Math.round(f * 1000);
  $('#tl-cursor').style.left = `${f * 100}%`;
  requestTick();
}

let tickQueued = false;
function requestTick() {
  if (tickQueued) return;
  tickQueued = true;
  requestAnimationFrame(() => { tickQueued = false; tick(); });
}

function tick() {
  if (!state.race) return;
  const t = state.t, w = wxAt(t), wx = state.wx;
  $('#tl-time').textContent = trackClock(t);
  const live = Math.abs(t - Date.now()) < 6 * MIN;
  $('#tl-sub').textContent = `${trackDay(t)} op het circuit${live ? ' · nu' : ` · bij jou ${myClock(t)}`}`;

  const field = w.has && wx.field
    ? { step: wx.field.step, cells: wx.field.cells.map((c) => ({ pos: c.pos, rate: sample(wx.field.time, c.precip, t + 30 * MIN, true) || 0 })) }
    : null;
  scene.update({ lens: state.lens, sun: w.sun, cloud: w.cloud, wind: w.has ? { speed: w.wind, dir: w.dir, gust: w.gust } : null, rainRate: w.rate, pointRates: w.pointRates, tt: w.tt, field });

  const ro = (k, v, c) => `<div class="ro"${c ? ` style="--c:${c}"` : ''}><div class="k">${k}</div><div class="v">${v}</div></div>`;
  $('#readout').innerHTML = w.has
    ? [
      ro('Lucht', `${f0(w.temp)}°`), ro('Baan', `${f0(w.tt)}°`, P.tyreZone(w.tt).color),
      ro('Wind', `${f0(w.wind)} km/u ${P.compass(w.dir)}`), ro('Regen', w.rate >= 0.1 ? `${f1(w.rate)} mm/u` : 'Droog', P.rainState(w.rate).color),
      ro('Regenkans', `${f0(w.prob)}%`), ro('Bewolking', `${f0(w.cloud)}%`), ro('Zon', w.sun.alt > 0 ? `${f0(w.sun.alt)}° hoog` : 'Onder'),
    ].join('')
    : ro('Zon', w.sun.alt > 0 ? `${f0(w.sun.alt)}° hoog` : 'Onder') + ro('Weer', 'Geen data voor dit moment');
  renderLens(w);

  if (state.radarOn) {
    let idx = -1, best = 7 * MIN;
    state.radar.forEach((fr, i) => { const d = Math.abs(fr.time - t); if (d < best) { best = d; idx = i; } });
    const lastFr = state.radar[state.radar.length - 1];
    if (idx < 0 && lastFr && t > lastFr.time && t - lastFr.time < 20 * MIN) idx = state.radar.length - 1;
    scene.showRadar(idx);
    const note = $('#radar-note');
    note.hidden = false;
    note.textContent = idx >= 0 ? `Radarbeeld van ${myClock(state.radar[idx].time)} (jouw tijd). Kijk in beeld "Regio" voor het overzicht.` : 'Radar bestaat alleen voor de laatste twee uur. Schuif naar "Nu" om hem te zien. Voor de toekomst zie je de blauwe kolommen.';
  }
}

// ---------- Lenzen ----------
function renderLens(w) {
  const body = $('#lens-body'), legend = $('#legend'), tr = state.track;
  const lg = (items) => items.map(([c, l]) => `<span><i style="--c:${c}"></i>${l}</span>`).join('');
  const noData = '<p class="fine">Geen weerdata voor dit moment. De zonnestand werkt wel.</p>';
  const unsure = tr?.directionUnsure ? '<p class="fine">Let op: de rijrichting van dit circuit is niet geverifieerd. Mee- en tegenwind kunnen omgedraaid zijn.</p>' : '';

  if (state.lens === 'wind') {
    legend.innerHTML = lg([[LENS_COLORS.head, 'Tegenwind'], [LENS_COLORS.tail, 'Meewind'], [LENS_COLORS.cross, 'Zijwind'], ['#fff', 'Hoogte = kracht']]);
    if (!w.has) { body.innerHTML = noData; return; }
    const rows = (tr?.straights || []).map((s, i) => {
      const e = straightEffect(P.windComponents(w.wind, w.dir, s.heading));
      return `<div class="row" style="--c:${e.c}"><div class="t">${i === 0 ? 'Langste rechte stuk' : `Rechte stuk ${i + 1}`} · ${f1(s.len / 1000)} km richting ${P.compass(s.heading)}</div><div class="x">${e.kind} ${f0(e.v)}</div><div class="e">${e.text}</div></div>`;
    }).join('');
    body.innerHTML = `<div class="lens-hero">
        <svg class="dial" viewBox="0 0 72 72"><circle cx="36" cy="36" r="32" fill="none" stroke="rgba(255,255,255,.14)" stroke-width="1.5"/><text x="36" y="13" text-anchor="middle" font-size="9" fill="#8f9bb3" font-family="Saira Condensed">N</text>
        <g transform="rotate(${f0(w.dir + 180)} 36 36)"><path d="M36 54V20M36 18l-7 11h14z" stroke="#35e0ff" stroke-width="3" fill="#35e0ff" stroke-linejoin="round"/></g></svg>
        <div><div class="big">${f0(w.wind)} <small>km/u</small></div><div class="sub">uit het ${P.compassLong(w.dir)} · windstoten ${f0(w.gust)} km/u</div></div>
      </div><div class="rows">${rows || '<p class="fine">Geen baanlijn beschikbaar voor dit circuit.</p>'}</div>${unsure}`;
    return;
  }

  if (state.lens === 'regen') {
    legend.innerHTML = lg(P.RAIN_STATES.slice(0, 4).map((s) => [s.color, s.label])) + lg([['#3b8dff', 'Kolommen = verwachte buien']]);
    if (!w.has) { body.innerHTML = noData; return; }
    const m = state.wx.m15, t = state.t;
    const slot = (arr, x) => (sample(m.time, arr, x, true) || 0);
    const eta = (arr) => { for (let x = t + 15 * MIN; x <= t + 3 * H; x += 15 * MIN) if (slot(arr, x) >= 0.1) return Math.max(0, x - 15 * MIN - t); return null; };
    const wet = (arr) => slot(arr, t) * 4 >= 0.2;
    let big, sub;
    if (w.rate >= 0.2) {
      let dry = null;
      for (let x = t + 15 * MIN; x <= t + 3 * H; x += 15 * MIN) if (slot(m.precip, x) < 0.03) { dry = x - t; break; }
      big = 'Het regent'; sub = `${f1(w.rate)} mm per uur · ${P.rainState(w.rate).tyre}${dry ? ` · droog over ongeveer ${f0(dry / MIN)} min` : ' · blijft voorlopig nat'}`;
    } else {
      const e = eta(m.precip);
      if (e != null) { big = `Regen over ±${f0(Math.max(e / MIN, 1))} min`; sub = `Rond ${trackClock(t + e)} op het circuit. Regenkans dit uur ${f0(w.prob)}%.`; }
      else { big = 'Droog'; sub = `Minstens tot ${trackClock(Math.min(t + 3 * H, state.wx.t1))}. Regenkans dit uur ${f0(w.prob)}%.`; }
    }
    const pts = state.wx.points.slice(1);
    const anyRain = pts.some((p) => wet(p.precip) || eta(p.precip) != null);
    const sides = anyRain && tr ? pts.map((p) => {
      const side = P.compassLong(P.bearing(tr.center, p.pos));
      const e = eta(p.precip);
      const val = wet(p.precip) ? ['Nu nat', '#3b8dff'] : e != null ? [`over ±${f0(Math.max(e / MIN, 1))} min`, '#7cc4ff'] : ['droog', '#c9d2e3'];
      return `<div class="row" style="--c:${val[1]}"><div class="t">Kant ${side}</div><div class="x">${val[0]}</div></div>`;
    }).join('') : `<p class="fine">${tr ? 'Alle kanten van de baan blijven de komende drie uur droog.' : ''}</p>`;
    let bars = '';
    for (let i = 1; i <= 12; i++) {
      const r = slot(m.precip, t + i * 15 * MIN) * 4;
      bars += `<i style="height:${r >= 0.1 ? P.clamp((r / 8) * 100, 10, 100) : 0}%;background:${r >= 0.1 ? P.rainState(r).color : ''}" title="${f1(r)} mm/u"></i>`;
    }
    body.innerHTML = `<div class="lens-hero"><div><div class="big" style="font-size:28px">${big}</div><div class="sub">${sub}</div></div></div>
      <div class="bars">${bars}</div><div class="bars-axis"><span>${trackClock(t)}</span><span>komende 3 uur, per kwartier</span><span>${trackClock(t + 3 * H)}</span></div>
      <div class="rows" style="margin-top:10px">${sides}</div>`;
    return;
  }

  if (state.lens === 'zon') {
    legend.innerHTML = lg([[LENS_COLORS.glare, 'Recht tegen de zon in'], [LENS_COLORS.lit, 'Daglicht'], [LENS_COLORS.night, 'Donker']]);
    const ev = nextSunEvent(state.t), g = glarePct(w.sun, w.cloud ?? 0), up = w.sun.alt > 0;
    body.innerHTML = `<div class="lens-hero"><div><div class="big">${up ? `${f0(w.sun.alt)}°` : 'Onder'} <small>${up ? 'boven de horizon' : ''}</small></div><div class="sub">${up ? `Zon staat in het ${P.compassLong(w.sun.az)}` : 'De zon is onder: kunstlicht of donker'}</div></div></div>
      <div class="rows">
        ${ev ? `<div class="row"><div class="t">Zon ${ev.type}</div><div class="x">${trackClock(ev.t)}</div><div class="e">${ev.type === 'onder' ? 'Daarna koelt de baan snel af.' : 'Daarna warmt de baan op.'}</div></div>` : ''}
        <div class="row" style="--c:${g >= 3 ? LENS_COLORS.glare : '#c9d2e3'}"><div class="t">Tegenzon</div><div class="x">${f0(g)}% van de ronde</div><div class="e">${g >= 3 ? 'Op de gele stukken kijken rijders recht in de lage zon.' : up && w.sun.alt >= 20 ? 'De zon staat te hoog om te hinderen.' : up ? 'Geen stuk baan loopt nu recht op de zon af, of het is te bewolkt.' : 'Geen zon, geen hinder.'}</div></div>
        ${w.has ? `<div class="row"><div class="t">Bewolking</div><div class="x">${f0(w.cloud)}%</div><div class="e">Zonkracht ${f0(w.sunW)} W/m². Meer zon betekent een warmere baan.</div></div>` : ''}
      </div>${unsure}`;
    return;
  }

  legend.innerHTML = lg([['#4aa8ff', 'Koud'], ['#4fe08a', 'In het venster'], ['#ffb020', 'Heet'], ['#ff5a4d', 'Zeer heet']]);
  if (!w.has) { body.innerHTML = noData; return; }
  const zone = P.tyreZone(w.tt), rs = P.rainState(w.rate), d = (w.rho / P.RHO_STD - 1) * 100;
  body.innerHTML = `<div class="lens-hero"><div><div class="big" style="color:${zone.color}">${f0(w.tt)}° <small>baan, geschat</small></div><div class="sub">Lucht ${f0(w.temp)}° · zonkracht ${f0(w.sunW)} W/m² · ${zone.label.toLowerCase()}</div></div></div>
    <div class="gauge"><i style="left:${P.clamp((w.tt / 60) * 100, 0, 100)}%"></i><span style="left:0;transform:none">0°</span><span style="left:30%">18</span><span style="left:46.7%">28</span><span style="left:70%">42</span><span style="left:83.3%">50</span></div>
    <div class="rows">
      <div class="row" style="--c:${zone.color}"><div class="t">Banden</div><div class="x">${zone.label}</div><div class="e">${zone.text}</div></div>
      <div class="row" style="--c:${rs.color}"><div class="t">Baan is ${rs.label.toLowerCase()}</div><div class="x">${f1(w.rate)} mm/u</div><div class="e">${rs.tyre}.</div></div>
      <div class="row"><div class="t">Luchtdichtheid</div><div class="x">${f2(w.rho)} kg/m³</div><div class="e">${Math.abs(d) < 1 ? 'Gelijk aan standaard op zeeniveau.' : `${f0(Math.abs(d))}% ${d < 0 ? 'dunner' : 'dichter'} dan standaard op zeeniveau. ${d < 0 ? 'Minder downforce, zwaarder koelen.' : 'Iets meer downforce en luchtweerstand.'}`}</div></div>
    </div>`;
}

// ---------- Selectie ----------
function selectSession(sess, keepTime = false) {
  state.session = sess;
  const now = Date.now();
  let t0 = sess.start - 3 * H, t1 = sess.end + 3 * H;
  if (state.wx?.ok) { t0 = Math.max(t0, state.wx.t0); t1 = Math.min(t1, state.wx.t1); if (t1 <= t0) { t0 = sess.start - 3 * H; t1 = sess.end + 3 * H; } }
  if (now < t0 && now > t0 - 6 * H && (!state.wx?.ok || now > state.wx.t0)) t0 = now - H; // sessie is vandaag: laat ook 'nu' zien
  state.win = { t0, t1 };
  renderSessions(); renderSummary(); renderTimeline();
  setTime(keepTime ? state.t : now > t0 && now < t1 ? now : sess.start);
}

async function selectRace(race, fly = true) {
  stopPlay();
  state.race = race; state.stats = new Map(); state.wx = null; state.track = null;
  renderHeader();
  scene.markRace(race);
  loading('Circuit laden');
  try {
    state.track = await loadTrack(race);
  } catch (e) { console.warn(e); }
  scene.setTrack(state.track, race);
  if (fly) { setView('circuit'); }
  loading('Weer ophalen');
  state.wx = await fetchWeather(race, state.track).catch((e) => ({ ok: false, reason: 'error', message: e.message }));
  if (state.race !== race) return;
  if (state.wx.ok) scene.setSamplePoints(state.wx.points);
  const now = Date.now();
  selectSession(race.sessions.find((s) => s.end > now) || race.sessions[race.sessions.length - 1]);
  loading(null);
}

function setView(v) {
  state.view = v;
  document.querySelectorAll('#view-seg button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  scene.fly(v, state.race);
}

function loading(text) {
  $('#loading').classList.toggle('hide', !text);
  if (text) $('#loading-text').textContent = text;
}

function stopPlay() {
  if (state.playing) clearInterval(state.playing);
  state.playing = null;
  $('#play-icon').setAttribute('d', 'M4 2.5v11l9-5.5z');
}
function togglePlay() {
  if (state.playing) return stopPlay();
  if (state.t >= state.win.t1 - MIN) setTime(state.win.t0);
  $('#play-icon').setAttribute('d', 'M4 2.5h3v11H4zM9 2.5h3v11H9z');
  state.playing = setInterval(() => {
    if (state.t >= state.win.t1 - MIN) return stopPlay();
    setTime(state.t + 4 * MIN);
  }, 90);
}

function renderSeason() {
  const now = Date.now();
  $('#season-title').textContent = `Kalender ${[...new Set(state.races.map((r) => r.season))].join(' en ')}`;
  $('#season-list').innerHTML = state.races.map((r, i) => {
    const d0 = new Date(r.start), d1 = new Date(r.end);
    return `<li><button data-i="${i}" class="${r === state.race ? 'sel' : ''} ${r.end < now ? 'past' : ''}"><span class="rd">${r.round}</span><span><span class="nm">${esc(r.name)}</span><br><span class="lc">${esc(r.circuitName)}, ${esc(r.locality)}</span></span><span class="dt">${d0.getDate()} tot ${d1.getDate()} ${MONTHS[d1.getMonth()]}${r.start <= now && r.end >= now ? '<br><b style="color:var(--bad)">nu bezig</b>' : ''}</span></button></li>`;
  }).join('');
}

function updateCountdown() {
  const now = Date.now(), el = $('#countdown');
  let next = null;
  for (const r of state.races) for (const s of r.sessions) if (s.end > now && (!next || s.start < next.s.start)) next = { r, s };
  if (!next) { el.innerHTML = '<div class="cd-label">Seizoen</div><div class="cd-time">Afgelopen</div>'; return; }
  const label = `${next.s.label} · ${next.r.locality}`;
  if (next.s.start <= now) { el.innerHTML = `<div class="cd-label">${esc(label)}</div><div class="cd-time live">Nu bezig</div>`; return; }
  let d = Math.floor((next.s.start - now) / 1000);
  const days = Math.floor(d / 86400); d %= 86400;
  const p = (n) => String(n).padStart(2, '0');
  el.innerHTML = `<div class="cd-label">${esc(label)} over</div><div class="cd-time">${days ? `${days}d ` : ''}${p(Math.floor(d / 3600))}:${p(Math.floor((d % 3600) / 60))}:${p(d % 60)}</div>`;
}

function applyPadding() {
  const mobile = window.innerWidth <= 900;
  scene.setPadding(mobile ? { top: 50, bottom: 24, left: 0, right: 0 } : { top: 70, bottom: 160, left: 380, right: 340 });
}

// ---------- Start ----------
function bind() {
  $('#session-chips').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    stopPlay();
    selectSession(state.race.sessions.find((s) => s.key === b.dataset.key));
  });
  $('#lens-tabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    state.lens = b.dataset.lens;
    document.querySelectorAll('#lens-tabs button').forEach((x) => x.classList.toggle('on', x === b));
    requestTick();
  });
  $('#view-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setView(b.dataset.view); });
  $('#tg-orbit').addEventListener('change', (e) => { scene.orbit = e.target.checked; scene.pauseUntil = 0; });
  $('#tg-sat').addEventListener('change', (e) => scene.setSatellite(e.target.checked));
  $('#tg-radar').addEventListener('change', async (e) => {
    state.radarOn = e.target.checked;
    if (!state.radarOn) { scene.showRadar(-1); $('#radar-note').hidden = true; return; }
    try {
      state.radar = await fetchRadar();
      scene.setRadarFrames(state.radar);
    } catch { state.radar = []; }
    requestTick();
  });
  $('#scrub').addEventListener('input', (e) => { stopPlay(); setTime(state.win.t0 + (e.target.value / 1000) * (state.win.t1 - state.win.t0)); });
  $('#play').addEventListener('click', togglePlay);
  $('#now-btn').addEventListener('click', () => {
    stopPlay();
    const now = Date.now();
    if (!(now > state.win.t0 && now < state.win.t1)) {
      state.win = { t0: Math.max(now - 2 * H, state.wx.t0), t1: Math.min(now + 6 * H, state.wx.t1) };
      renderTimeline();
    }
    setTime(now);
  });
  $('#race-btn').addEventListener('click', () => { renderSeason(); $('#season-dlg').showModal(); });
  $('#about-btn').addEventListener('click', () => $('#about-dlg').showModal());
  $('#season-list').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    $('#season-dlg').close();
    selectRace(state.races[+b.dataset.i]);
  });
  document.querySelectorAll('dialog').forEach((d) => {
    d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });
  });
  window.addEventListener('resize', applyPadding);
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('dialog') || e.target.tagName === 'BUTTON') return;
    if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
    if (e.code === 'ArrowRight') { stopPlay(); setTime(state.t + 5 * MIN); }
    if (e.code === 'ArrowLeft') { stopPlay(); setTime(state.t - 5 * MIN); }
  });
}

async function main() {
  bind();
  try {
    await scene.init();
    applyPadding();
    loading('Kalender laden');
    const now = Date.now(), year = new Date().getUTCFullYear();
    let races = await fetchSeason(year);
    if (!races.some((r) => r.end > now)) {
      const next = await fetchSeason(year + 1).catch(() => []);
      races = races.concat(next);
    }
    if (!races.length) throw new Error('Geen kalender gevonden');
    state.races = races;
    scene.setRaceMarkers(races, (r) => selectRace(r));
    updateCountdown();
    setInterval(updateCountdown, 1000);
    setInterval(() => { if (state.race) { renderSessions(); renderTimeline(); } }, 60000);
    const current = races.find((r) => r.end > now - 3 * H) || races[races.length - 1];
    await new Promise((r) => setTimeout(r, 900)); // even de wereldbol laten zien
    await selectRace(current);
  } catch (e) {
    console.error(e);
    loading(`Er ging iets mis: ${e.message}`);
    $('.spinner').style.display = 'none';
  }
}
window.__tw = { state, scene };
main();
