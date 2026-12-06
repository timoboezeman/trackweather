// De 3D-scene: wereldbol, circuit met hoogte, lenzen op de baan, regenveld, zon, wind- en regendeeltjes.
import { dest, dist, windComponents, angDiff, clamp, ramp, mix } from './physics.js?v=34';

const TRACK_HALF_WIDTH = 9; // meter, iets breder dan echt voor de zichtbaarheid
const EMPTY = { type: 'FeatureCollection', features: [] };

export const LENS_COLORS = {
  head: '#ff5a1f', tail: '#4fd6a2', cross: '#f0c541',
  glare: '#ffb000', lit: '#e8e2d0', night: '#3a3f4a',
};
const RAIN_RAMP = [[0, '#5b667a'], [0.2, '#7cc4ff'], [1, '#3b8dff'], [4, '#2a55f0'], [8, '#8a3df0']];
export const TEMP_RAMP = [[10, '#4aa8ff'], [23, '#39d0c8'], [35, '#4fe08a'], [46, '#ffb020'], [55, '#ff5a4d']];

// Luchtkleuren per zonnestand: [hoogte, lucht, horizon, mist]
const SKY = [
  [-12, '#04060d', '#0b1220', '#080c16'],
  [-4, '#131b3a', '#7a4660', '#2c2740'],
  [3, '#34508a', '#ff9d5c', '#e0a17a'],
  [14, '#4f8fd8', '#cfe0f2', '#c9d9ea'],
  [90, '#3f86dc', '#b9d6f5', '#cfe0f0'],
];

export class Scene {
  constructor(mapEl, fxCanvas) {
    this.mapEl = mapEl;
    this.fx = fxCanvas;
    this.ctx = fxCanvas.getContext('2d');
    this.track = null;
    this.quads = [];
    this.orbit = true;
    this.pauseUntil = 0;
    this.flying = false;
    this.wind = { speed: 0, dir: 0, gust: 0 };
    this.rainRate = 0;
    this.lens = 'geen';
    this.particles = [];
    this.raceMarkers = [];
    this.radarFrames = [];
    this.radarShown = -1;
    this.satellite = true;
    this.view = 'orbit';
    this.fitPad = 0;
  }

  async init() {
    const map = (this.map = new maplibregl.Map({
      container: this.mapEl,
      style: 'https://tiles.openfreemap.org/styles/dark',
      center: [20, 25], zoom: 1.5, pitch: 0, maxPitch: 78,
      attributionControl: { compact: true },
      cooperativeGestures: window.innerWidth < 1000,
      pixelRatio: Math.min(window.devicePixelRatio || 1, 2), // telefoons met 3x scherm worden anders te zwaar
    }));
    await new Promise((res, rej) => {
      if (map.isStyleLoaded()) return res();
      map.once('style.load', res);
      setTimeout(() => rej(new Error('de kaart laadt niet. Vernieuw de pagina.')), 20000);
    });
    const collapse = () => {
      const attrib = this.mapEl.querySelector('.maplibregl-ctrl-attrib');
      if (attrib) { attrib.classList.remove('maplibregl-compact-show'); attrib.removeAttribute('open'); }
    };
    collapse();
    map.once('load', collapse);
    map.once('idle', collapse);
    setTimeout(collapse, 2500);
    try { map.setProjection({ type: 'globe' }); } catch { /* oudere browser: platte kaart */ }

    map.addSource('sat', {
      type: 'raster', tileSize: 256, maxzoom: 14,
      tiles: ['https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2020_3857/default/g/{z}/{y}/{x}.jpg'],
      attribution: 'Sentinel-2 cloudless by <a href="https://s2maps.eu" target="_blank">EOX</a> (Copernicus Sentinel data 2020)',
    });
    const dem = {
      type: 'raster-dem', encoding: 'terrarium', tileSize: 256, maxzoom: 13,
      tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
      attribution: 'Hoogtedata: Mapzen / AWS Terrain Tiles',
    };
    map.addSource('dem', dem);
    map.addSource('dem-shade', dem);

    map.addLayer({ id: 'sat', type: 'raster', source: 'sat', paint: { 'raster-fade-duration': 300 } });
    map.addLayer({ id: 'shade', type: 'hillshade', source: 'dem-shade', paint: { 'hillshade-exaggeration': 0.45, 'hillshade-shadow-color': '#05070d', 'hillshade-illumination-anchor': 'map' } });
    map.addLayer({
      id: 'buildings3d', type: 'fill-extrusion', source: 'openmaptiles', 'source-layer': 'building', minzoom: 12.5,
      paint: {
        'fill-extrusion-color': '#3b3d42',
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 8],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': 0.8,
      },
    });

    for (const id of ['rainfield', 'sunray', 'track', 'walls']) map.addSource(id, { type: 'geojson', data: EMPTY });
    map.addLayer({
      id: 'rainfield', type: 'fill-extrusion', source: 'rainfield',
      paint: { 'fill-extrusion-color': ['get', 'c'], 'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-opacity': 0.42 },
    });
    map.addLayer({ id: 'sunray', type: 'line', source: 'sunray', paint: { 'line-color': '#fff6d8', 'line-width': 1.5, 'line-dasharray': [2, 2], 'line-opacity': 0.9 } });
    map.addLayer({ id: 'track-glow', type: 'line', source: 'track', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0b0b0c', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 3.5, 15, 9], 'line-opacity': 0.85 } });
    map.addLayer({ id: 'track-core', type: 'line', source: 'track', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#f2f0eb', 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1.2, 15, 4] } });
    map.addLayer({
      id: 'walls', type: 'fill-extrusion', source: 'walls', minzoom: 10,
      paint: { 'fill-extrusion-color': ['get', 'c'], 'fill-extrusion-height': ['get', 'h'], 'fill-extrusion-opacity': 0.88 },
    });
    // plaatsnamen bovenop alles
    for (const l of map.getStyle().layers) {
      if (l.type !== 'symbol') continue;
      if (l.id.startsWith('highway_name') || l.id.startsWith('road_oneway')) map.setLayoutProperty(l.id, 'visibility', 'none');
      else map.moveLayer(l.id);
    }

    try { map.setTerrain({ source: 'dem', exaggeration: 1.4 }); } catch (e) { console.warn('Geen 3D-terrein', e); }

    const sunEl = document.createElement('div');
    sunEl.className = 'sun-marker';
    this.sunMarker = new maplibregl.Marker({ element: sunEl });
    const startEl = document.createElement('div');
    startEl.className = 'start-marker';
    startEl.title = 'Beginpunt van de baanlijn';
    this.startMarker = new maplibregl.Marker({ element: startEl });

    const pause = () => { this.pauseUntil = performance.now() + 9000; };
    for (const ev of ['mousedown', 'touchstart', 'wheel']) map.getCanvasContainer().addEventListener(ev, pause, { passive: true });
    map.on('zoom', () => { const z = map.getZoom(); this.mapEl.classList.toggle('far', z < 6); this.mapEl.classList.toggle('mid', z < 11); });
    this.mapEl.classList.add('far', 'mid');
    map.on('resize', () => this._resize());
    this._resize();
    this._last = performance.now();
    requestAnimationFrame((t) => this._loop(t));
  }

  setPadding(p) { this.padding = p; this.map.setPadding(p); }

  setRaceMarkers(races, onPick) {
    this.raceMarkers.forEach((m) => m.remove());
    this.raceMarkers = races.map((r) => {
      const el = document.createElement('button');
      el.className = 'race-marker';
      el.textContent = r.round;
      el.title = `${r.name} (${r.locality})`;
      el.dataset.round = r.round;
      el.addEventListener('click', (e) => { e.stopPropagation(); onPick(r); });
      return new maplibregl.Marker({ element: el }).setLngLat([r.lon, r.lat]).addTo(this.map);
    });
  }
  markRace(race, now) {
    for (const m of this.raceMarkers) {
      const el = m.getElement();
      el.classList.toggle('sel', +el.dataset.round === race.round);
    }
  }

  setTrack(track, race) {
    this.track = track;
    this.focus = track ? track.center : [race.lon, race.lat];
    const map = this.map;
    if (!track) {
      this.quads = [];
      map.getSource('track').setData(EMPTY);
      map.getSource('walls').setData(EMPTY);
      this.startMarker.remove();
      return;
    }
    map.getSource('track').setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: track.pts }, properties: {} });
    this.quads = track.segs.map((s) => {
      const l = s.heading - 90, r = s.heading + 90, w = TRACK_HALF_WIDTH;
      const a1 = dest(s.a, l, w), a2 = dest(s.a, r, w), b1 = dest(s.b, l, w), b2 = dest(s.b, r, w);
      return [[a1, b1, b2, a2, a1]];
    });
    this.startMarker.setLngLat(track.pts[0]).addTo(map);
  }

  /** Koppelt elk stuk baan aan het dichtstbijzijnde weerpunt. */
  setSamplePoints(points) {
    if (!this.track) return;
    for (const s of this.track.segs) {
      let best = 0, bd = Infinity;
      for (let i = points.length > 1 ? 1 : 0; i < points.length; i++) {
        const d = dist(s.mid, points[i].pos);
        if (d < bd) { bd = d; best = i; }
      }
      s.pt = best;
    }
  }

  /** Camerastand per hoofdstuk. fitPad = pixels die boven en onder buiten beeld vallen (mobiel, compact). */
  fly(view, race, opts = {}) {
    const map = this.map;
    this.view = view;
    const go = (o) => {
      if (opts.jump) { this.flying = false; return map.jumpTo(o); }
      this.flying = true;
      map.once('moveend', () => { this.flying = false; });
      return map.flyTo(o);
    };
    const c = this.focus || [race.lon, race.lat];
    const tr = this.track, dur = opts.duration ?? 2200, pad = this.fitPad || 0;
    const cam = tr && map.cameraForBounds(tr.bbox, { padding: { top: pad + 26, bottom: pad + 40, left: 26, right: 26 } });
    const fit = tr ? Math.min(cam?.zoom ?? 14, 15.8) : 13.4;
    if (view === 'wereld') return go({ center: c, zoom: 1.6, pitch: 0, bearing: 0, duration: 3000 });
    if (view === 'regen') return go({ center: c, zoom: Math.min(fit - 2.4, 10.9), pitch: 58, bearing: map.getBearing(), duration: dur });
    if (view === 'banden') return go({ center: c, zoom: fit, pitch: 0, bearing: 0, duration: dur });
    if (view === 'zon') return go({ center: c, zoom: fit - 0.25, pitch: 70, bearing: opts.sunAz ?? map.getBearing(), duration: dur });
    if (view === 'wind' && tr?.straights[0]) {
      const s = tr.straights[0];
      return go({ center: s.mid, zoom: fit + 0.8, pitch: 74, bearing: s.heading, duration: dur });
    }
    return go({ center: c, zoom: fit - 0.15 + (opts.dz || 0), pitch: 62, bearing: opts.keepBearing ? map.getBearing() : -25, duration: opts.duration ?? 2800, essential: true });
  }

  /** Klaar zodra de kaart alles getekend heeft, of na de wachttijd. */
  whenIdle(timeout = 7000) {
    return new Promise((res) => {
      let done = false;
      const finish = () => { if (!done) { done = true; res(); } };
      this.map.once('idle', finish);
      setTimeout(finish, timeout);
    });
  }

  setSatellite(on) {
    this.satellite = on;
    this.map.setLayoutProperty('sat', 'visibility', on ? 'visible' : 'none');
  }

  /** Werkt de hele scene bij voor één moment in de tijd. */
  update(s) {
    const map = this.map;
    this.lens = s.lens;
    this.wind = s.wind || { speed: 0, dir: 0, gust: 0 };
    this.rainRate = s.rainRate || 0;

    // Zon, lucht en licht
    if (s.sun) {
      const { az, alt } = s.sun;
      const day = clamp((alt + 6) / 18, 0, 1);
      const cloud = clamp((s.cloud ?? 0) / 100, 0, 1);
      let i = 1;
      while (i < SKY.length - 1 && alt > SKY[i][0]) i++;
      const f = clamp((alt - SKY[i - 1][0]) / (SKY[i][0] - SKY[i - 1][0]), 0, 1);
      const grey = (c) => mix(c, day > 0.5 ? '#9aa3ad' : '#2a2f38', cloud * 0.7);
      const col = (k) => grey(mix(SKY[i - 1][k], SKY[i][k], f));
      try {
        map.setSky({ 'sky-color': col(1), 'horizon-color': col(2), 'fog-color': col(3), 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.25, 'atmosphere-blend': ['interpolate', ['linear'], ['zoom'], 0, 1, 5, 1, 7, 0] });
        map.setLight({ anchor: 'map', position: [1.4, az, clamp(90 - alt, 5, 88)], color: alt < 8 && alt > -2 ? '#ffd2a0' : '#ffffff', intensity: 0.25 + 0.35 * day });
      } catch { /* niet elke versie kent sky */ }
      map.setPaintProperty('shade', 'hillshade-illumination-direction', Math.round(az));
      map.setPaintProperty('sat', 'raster-brightness-max', 0.3 + 0.52 * day * (1 - cloud * 0.25));
      map.setPaintProperty('sat', 'raster-saturation', -0.4 - 0.35 * cloud - 0.2 * (1 - day));
      map.setPaintProperty('sat', 'raster-contrast', 0.12);
      const el = this.sunMarker.getElement();
      if (this.track && alt > -4) {
        const p = dest(this.track.center, az, this.track.radius * 1.55);
        this.sunMarker.setLngLat(p).addTo(map);
        el.classList.toggle('low', alt < 15);
        el.style.setProperty('--s', (0.7 + clamp(alt, 0, 60) / 100).toFixed(2));
        map.getSource('sunray').setData(s.lens === 'zon' ? { type: 'Feature', geometry: { type: 'LineString', coordinates: [this.track.center, p] }, properties: {} } : EMPTY);
      } else {
        this.sunMarker.remove();
        map.getSource('sunray').setData(EMPTY);
      }
    }

    // Wanden op de baan (alleen in een hoofdstuk dat de kleuren uitlegt)
    if (this.track && s.lens === 'geen') {
      // neutraal: een wit lint, zonder betekenis in kleur of hoogte
      map.getSource('walls').setData({ type: 'FeatureCollection', features: this.quads.map((q) => ({ type: 'Feature', geometry: { type: 'Polygon', coordinates: q }, properties: { h: 7, c: '#f2f0eb' } })) });
    } else if (this.track) {
      const feats = this.track.segs.map((seg, i) => {
        let h = 5, c = '#8c8a85';
        if (s.lens === 'wind' && this.wind.speed < 0.5) {
          // geen winddata of windstil: neutrale baan
        } else if (s.lens === 'wind') {
          const w = windComponents(this.wind.speed, this.wind.dir, seg.heading);
          const ah = Math.abs(w.head), ac = Math.abs(w.cross);
          c = ac > ah * 1.2 ? LENS_COLORS.cross : w.head > 0 ? LENS_COLORS.head : LENS_COLORS.tail;
          h = 5 + Math.max(ah, ac) * 3;
        } else if (s.lens === 'regen') {
          const r = s.pointRates ? s.pointRates[seg.pt ?? 0] ?? 0 : 0;
          c = ramp(RAIN_RAMP, r);
          h = 5 + Math.min(r, 10) * 14;
        } else if (s.lens === 'zon') {
          const alt = s.sun?.alt ?? -90;
          const glare = alt > 0 && alt < 20 && (s.cloud ?? 0) < 70 && Math.abs(angDiff(seg.heading, s.sun.az)) < 28;
          c = glare ? LENS_COLORS.glare : alt > 0 ? LENS_COLORS.lit : LENS_COLORS.night;
          h = glare ? 70 : 5;
        } else if (s.lens === 'banden') {
          c = ramp(TEMP_RAMP, s.tt ?? 25);
          h = 5 + clamp(s.tt ?? 25, 0, 60) * 0.7;
        }
        return { type: 'Feature', geometry: { type: 'Polygon', coordinates: this.quads[i] }, properties: { h, c } };
      });
      map.getSource('walls').setData({ type: 'FeatureCollection', features: feats });
    }

    // Regenveld (modelverwachting) als kolommen in het landschap
    const cells = [];
    if (s.field && this.focus) {
      const half = s.field.step * 0.46;
      for (const cell of s.field.cells) {
        if (cell.rate < 0.1 || dist(cell.pos, this.focus) < s.field.step * 0.5) continue;
        const n = dest(cell.pos, 0, half), so = dest(cell.pos, 180, half);
        const w = dest(cell.pos, 270, half)[0], e = dest(cell.pos, 90, half)[0];
        cells.push({ type: 'Feature', geometry: { type: 'Polygon', coordinates: [[[w, so[1]], [e, so[1]], [e, n[1]], [w, n[1]], [w, so[1]]]] }, properties: { h: Math.min(cell.rate * 900, 7000) + 300, c: ramp(RAIN_RAMP, cell.rate) } });
      }
    }
    map.getSource('rainfield').setData({ type: 'FeatureCollection', features: cells });
  }

  // ---------- Radar ----------
  setRadarFrames(frames) {
    this.radarFrames = frames;
  }
  showRadar(index) {
    const map = this.map;
    if (index === this.radarShown) return;
    if (this.radarShown >= 0 && map.getLayer(`radar-${this.radarShown}`)) map.setPaintProperty(`radar-${this.radarShown}`, 'raster-opacity', 0);
    this.radarShown = index;
    if (index < 0) return;
    const id = `radar-${index}`;
    if (!map.getLayer(id)) {
      map.addSource(id, { type: 'raster', tiles: [this.radarFrames[index].url], tileSize: 256, maxzoom: 7, attribution: 'Radar: <a href="https://www.rainviewer.com" target="_blank">RainViewer</a>' });
      map.addLayer({ id, type: 'raster', source: id, paint: { 'raster-opacity': 0, 'raster-fade-duration': 0 } }, 'rainfield');
    }
    map.setPaintProperty(id, 'raster-opacity', 0.7);
  }

  // ---------- Animatie ----------
  _resize() {
    const r = this.mapEl.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = r.width; this.h = r.height;
    this.fx.width = r.width * dpr; this.fx.height = r.height * dpr;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const n = Math.round(clamp((r.width * r.height) / 9000, 50, 170));
    this.particles = Array.from({ length: n }, () => ({ x: Math.random() * r.width, y: Math.random() * r.height, life: Math.random() * 3 }));
  }

  _loop(ts) {
    requestAnimationFrame((t) => this._loop(t));
    const dt = Math.min((ts - this._last) / 1000, 0.05);
    this._last = ts;
    const map = this.map, zoom = map.getZoom();

    if (this.orbit && this.view === 'orbit' && !this.flying && zoom > 10 && ts > this.pauseUntil && !document.hidden) {
      map.setBearing(map.getBearing() + 1.6 * dt);
    }

    const ctx = this.ctx;
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = 'rgba(0,0,0,0.14)';
    ctx.fillRect(0, 0, this.w, this.h);
    ctx.globalCompositeOperation = 'source-over';
    if (zoom < 8 || !this.focus) return;

    // windrichting op het scherm
    const p0 = map.project(this.focus), p1 = map.project(dest(this.focus, this.wind.dir + 180, 400));
    let vx = p1.x - p0.x, vy = p1.y - p0.y;
    const vl = Math.hypot(vx, vy) || 1;
    vx /= vl; vy /= vl;
    const ws = this.wind.speed, gustF = clamp((this.wind.gust - ws) / 25, 0, 1);

    if (ws > 0.5) {
      const speed = 18 + ws * 6.5;
      ctx.lineWidth = this.lens === 'wind' ? 1.5 : 1;
      ctx.strokeStyle = this.lens === 'wind' ? 'rgba(225,245,255,0.8)' : 'rgba(225,245,255,0.32)';
      ctx.beginPath();
      for (const p of this.particles) {
        const k = speed * dt * (0.75 + Math.random() * (0.5 + gustF * 1.2));
        const nx = p.x + vx * k + (Math.random() - 0.5) * gustF * 3, ny = p.y + vy * k + (Math.random() - 0.5) * gustF * 3;
        ctx.moveTo(p.x, p.y); ctx.lineTo(nx, ny);
        p.x = nx; p.y = ny; p.life -= dt;
        if (p.life <= 0 || nx < -20 || ny < -20 || nx > this.w + 20 || ny > this.h + 20) {
          p.x = Math.random() * this.w; p.y = Math.random() * this.h; p.life = 1.5 + Math.random() * 3;
        }
      }
      ctx.stroke();
    }

    if (this.rainRate >= 0.1) {
      const n = Math.round(clamp(this.rainRate * 5, 2, 70));
      const slant = vx * clamp(ws / 40, 0, 1) * 0.9;
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = 'rgba(150,200,255,0.6)';
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const x = Math.random() * this.w, y = Math.random() * this.h, len = 14 + Math.random() * 16;
        ctx.moveTo(x, y); ctx.lineTo(x + slant * len, y + len);
      }
      ctx.stroke();
    }
  }
}
