import { buildRoute, Navigator, distanceLabel, pointAt, haversine, segIndexAt }
  from './nav-engine.js';

const $ = (id) => document.getElementById(id);
const MPS_MPH = 2.236936;

let route = null, nav = null, map = null, meMarker = null, watchId = null;
let wakeLock = null, demoTimer = null, demoD = 0, demoMode = false;
let muted = false, following = true, lastState = null, lastSpoken = '';
let resumeFrom = null, lastSave = 0;
let routeIndex = [], routeSlug = null, mapSlug = null;
const PROGRESS_KEY = () => 'sugarloaf-progress-v1:' + (routeSlug || 'default');
const ROUTE_KEY = 'sugarloaf-route';
let speeds = [], startWarnDone = false;

/* ------------------------------------------------------------------ icons */
const SVG = (inner, color = '#ff7a1a') =>
  `<svg viewBox="0 0 100 100" fill="none" stroke="${color}" stroke-width="11"
        stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
const HEAD = (pts, color = '#ff7a1a') => `<polygon points="${pts}" fill="${color}" stroke="none"/>`;

const ARROWS = {
  right:  () => SVG(`<path d="M32 88 V52 Q32 38 46 38 H68"/>` + HEAD('62,20 92,38 62,56')),
  left:   () => SVG(`<path d="M68 88 V52 Q68 38 54 38 H32"/>` + HEAD('38,20 8,38 38,56')),
  straight:() => SVG(`<path d="M50 90 V34"/>` + HEAD('50,6 78,40 22,40')),
  uturn:  () => SVG(`<path d="M30 90 V48 Q30 26 51 26 Q72 26 72 48 V60"/>` + HEAD('72,92 50,58 94,58')),
  bendr:  () => SVG(`<path d="M34 90 Q34 46 70 34"/>` + HEAD('60,8 92,28 66,54')),
  bendl:  () => SVG(`<path d="M66 90 Q66 46 30 34"/>` + HEAD('40,8 8,28 34,54')),
  finish: () => SVG(`<path d="M28 90 V16"/><path d="M28 22 H78 V52 H28"/>`, '#28c76f'),
  wait:   () => SVG(`<circle cx="50" cy="50" r="30"/>`, '#8da1bb'),
};

function arrowFor(man) {
  if (!man) return ARROWS.wait();
  if (man.kind === 'finish') return ARROWS.finish();
  if (man.kind === 'uturn') return ARROWS.uturn();
  if (man.kind === 'continue') return ARROWS.straight();
  if (man.kind === 'bend') return man.dir === 'right' ? ARROWS.bendr() : ARROWS.bendl();
  return man.dir === 'right' ? ARROWS.right() : ARROWS.left();
}

/* ------------------------------------------------------------------ voice */
let voiceReady = false;
function unlockVoice() {
  if (!('speechSynthesis' in window)) return false;
  try {
    const u = new SpeechSynthesisUtterance(' ');
    u.volume = 0; speechSynthesis.speak(u);
    voiceReady = true;
  } catch { voiceReady = false; }
  return voiceReady;
}
function say(text, priority = 1) {
  if (muted || !text || !('speechSynthesis' in window)) return;
  try {
    if (priority >= 2 || speechSynthesis.speaking) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.0; u.pitch = 1.0; u.volume = 1.0; u.lang = 'en-US';
    speechSynthesis.speak(u);
    lastSpoken = text;
  } catch {}
}

/* ------------------------------------------------- remembering where you got to */
/* Stopping for fuel and closing the app should not restart the ride. The saved
   mile-marker also tells the engine which leg you are on where the route rides the
   same road twice — standing still, nothing else can distinguish them. */
function loadProgress() {
  try {
    const p = JSON.parse(localStorage.getItem(PROGRESS_KEY()) || 'null');
    if (!p || typeof p.d !== 'number' || !Number.isFinite(p.d)) return null;
    if (Date.now() - p.t > 12 * 3600 * 1000) return null;         // yesterday's ride
    if (p.d < 500 || p.d > route.total - 300) return null;        // near either end: just start
    return p;
  } catch { return null; }
}
function saveProgress(d) {
  if (demoMode || d == null || !Number.isFinite(d)) return;
  const now = Date.now();
  if (now - lastSave < 5000) return;
  lastSave = now;
  try { localStorage.setItem(PROGRESS_KEY(), JSON.stringify({ d, t: now })); } catch {}
}
function clearProgress() { try { localStorage.removeItem(PROGRESS_KEY()); } catch {} }

/* ------------------------------------------------------------------ misc UI */
let toastT = null;
function toast(msg, ms = 2600) {
  const el = $('toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('show'), ms);
}
function mark(key, ok) {
  const li = document.querySelector(`#checklist li[data-k="${key}"]`);
  if (li) li.classList.add(ok ? 'ok' : 'no');
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
      return true;
    }
  } catch {}
  return false;
}
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && !wakeLock && watchId != null) keepAwake();
});

/* ------------------------------------------------------------------ map */
function initMap() {
  map = L.map('map', { zoomControl: false, attributionControl: true, tap: false })
         .setView(route.points[0], 13);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 18, minZoom: 9, attribution: '© OpenStreetMap', crossOrigin: true,
  }).addTo(map);

  L.polyline(route.points, { color: '#000', weight: 10, opacity: .45 }).addTo(map);
  L.polyline(route.points, { color: '#ff7a1a', weight: 5, opacity: .95 }).addTo(map);

  for (const m of route.maneuvers) {
    const turn = m.kind === 'turn' || m.kind === 'uturn';
    L.circleMarker([m.lat, m.lon], {
      radius: turn ? 6 : 4, color: '#0b0f14', weight: 2,
      fillColor: m.kind === 'uturn' ? '#ffd166' : turn ? '#fff' : '#8da1bb',
      fillOpacity: 1,
    }).addTo(map).bindPopup(`<b>${m.text}</b><br>mile ${(m.d / 1609.344).toFixed(1)}`);
  }
  L.circleMarker(route.points[0], { radius: 8, color: '#0b0f14', weight: 2,
    fillColor: '#28c76f', fillOpacity: 1 }).addTo(map).bindPopup('Start');

  const icon = L.divIcon({ className: 'me', html:
    `<svg viewBox="0 0 24 24" width="26" height="26"><path d="M12 2 L20 21 L12 16.6 L4 21 Z"
      fill="#38bdf8" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>` });
  meMarker = L.marker(route.points[0], { icon, interactive: false, zIndexOffset: 1000 }).addTo(map);

  map.on('dragstart', () => { following = false; });
}

let backLine = null, departDot = null, zoomedIn = false;
let trail = [], departPoint = null, recent = [];

/* The breadcrumb trail back to the route.

   Not a straight line to the nearest tarmac — that can cross a lake. This is the
   road you actually just rode, so turning round and following it is guaranteed to
   work. It ends at the exact spot you left the route, which is where the engine has
   been holding your position, so rejoining there carries straight on. */
function trailLength() {
  let m = 0;
  for (let i = 1; i < trail.length; i++) m += haversine(trail[i - 1], trail[i]);
  return m;
}

function updateTrail(st) {
  if (!st.offRoute) {
    if (trail.length) {
      trail = []; departPoint = null;
      if (backLine) { map.removeLayer(backLine); backLine = null; }
      if (departDot) { map.removeLayer(departDot); departDot = null; }
    }
    if (st.pos) { recent.push(st.pos); if (recent.length > 10) recent.shift(); }
    return;
  }
  if (!st.pos) return;

  if (!departPoint) {
    // st.snapped is frozen at the last spot we were genuinely on the route: the
    // departure point. Seed with the recent fixes, since the warning comes a few
    // seconds after actually leaving.
    departPoint = st.snapped || st.pos;
    // Only seed with recent fixes that are actually near the departure point. After a
    // long gap in fixes the buffer can hold somewhere miles away, and stitching that
    // in would draw a line across country.
    const seed = recent.slice(-6).filter(p => haversine(p, departPoint) < 400);
    trail = [departPoint, ...seed, st.pos];
  } else {
    // Retracing? Cut the trail back to the point we have returned to, so the line
    // always reads "from here back to where you left".
    let rejoinIdx = -1;
    for (let i = 0; i < trail.length - 4; i++) {
      if (haversine(st.pos, trail[i]) < 30) { rejoinIdx = i; break; }
    }
    if (rejoinIdx >= 0) trail = trail.slice(0, rejoinIdx + 1);
    else if (haversine(st.pos, trail[trail.length - 1]) > 12) trail.push(st.pos);
  }

  const pts = [st.pos, ...[...trail].reverse()];
  if (!backLine) {
    backLine = L.polyline(pts, { color: '#ff4d4f', weight: 5, dashArray: '12 9', opacity: .95 }).addTo(map);
    departDot = L.circleMarker(departPoint, { radius: 8, color: '#fff', weight: 3,
      fillColor: '#ff4d4f', fillOpacity: 1 }).addTo(map).bindPopup('You left the route here');
  } else {
    backLine.setLatLngs(pts);
    departDot.setLatLng(departPoint);
  }
}

function placeMe(pt, heading) {
  if (!meMarker) return;
  meMarker.setLatLng(pt);
  if (!zoomedIn) { zoomedIn = true; map.setView(pt, 16); }
  const svg = meMarker.getElement()?.querySelector('svg');
  if (svg && heading != null) svg.style.transform = `rotate(${heading}deg)`;
  if (following) map.panTo(pt, { animate: true, duration: .5 });
}

/* ------------------------------------------------------------------ render */
function render(st) {
  lastState = st;
  window.__dbg = { d: st.d, idx: st.nextIndex, to: st.distToNext, off: st.offRoute,
                   ct: st.crossTrack, trailPts: trail.length, trailM: Math.round(trailLength()),
                   depart: departPoint ? [+departPoint[0].toFixed(5), +departPoint[1].toFixed(5)] : null };
  const man = st.next;

  $('arrow').innerHTML = arrowFor(man);
  if (man) {
    $('dist').textContent = st.distToNext == null ? '—' : distanceLabel(st.distToNext);
    $('instr').textContent = man.text;
    const f = st.following;
    $('then').textContent = f ? 'then ' + f.text.charAt(0).toLowerCase() + f.text.slice(1) : '';
  } else {
    $('dist').textContent = '—';
    $('instr').textContent = st.arrived ? 'Ride complete' : 'Finding the route…';
    $('then').textContent = '';
  }

  $('bar-fill').style.width = (st.progress * 100).toFixed(1) + '%';
  $('s-left').textContent = (st.remainingM / 1609.344).toFixed(1);

  speeds.push(st.speed || 0); if (speeds.length > 120) speeds.shift();
  const recent = speeds.slice(-4);
  const mph = Math.min(199, Math.max(0,
    Math.round((recent.reduce((a, b) => a + b, 0) / recent.length) * MPS_MPH)));
  $('s-speed').textContent = mph;

  const avg = Math.max(8, speeds.reduce((a, b) => a + b, 0) / speeds.length);
  const eta = new Date(Date.now() + (st.remainingM / avg) * 1000);
  $('s-eta').textContent = st.remainingM < 50 ? '—'
    : eta.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  const banner = $('banner');
  if (st.offRoute) {
    banner.className = 'banner';
    const back = trailLength();
    banner.textContent = back > 40
      ? `Off route — follow the dashed line back, ${distanceLabel(back)}`
      : `Off route — ${distanceLabel(st.crossTrack)} from the route`;
  } else if (st.arrived) {
    banner.className = 'banner warn';
    banner.textContent = 'You made it — 94 miles done';
  } else {
    banner.className = 'banner hidden';
  }

  // On the route, show the tidied position on the line. Off it, show where you
  // actually are — a marker glued to the route is worse than useless out here.
  const me = (st.offRoute && st.pos) ? st.pos : st.snapped;
  if (me) placeMe(me, st.heading);
  updateTrail(st);
  for (const e of st.events) say(e.text, e.priority);

  if (st.arrived) clearProgress(); else saveProgress(st.d);
}

/* ------------------------------------------------------------------ fixes */
/* Some phones report speed and heading as null. Work them out from successive
   fixes so the engine still gets what it needs to resolve out-and-back roads. */
let prevFix = null;
function derive(coords, ts) {
  let { speed, heading } = coords;
  if (prevFix) {
    const dt = (ts - prevFix.t) / 1000;
    if (dt > 0.05 && dt < 15) {
      const d = haversine([prevFix.lat, prevFix.lon], [coords.latitude, coords.longitude]);
      if (speed == null || Number.isNaN(speed)) {
        const v = d / dt;
        speed = v < 65 ? v : null;        // > 145 mph is a bad fix, not a motorcycle
      }
      if ((heading == null || Number.isNaN(heading)) && d > 4) {
        const y = Math.sin((coords.longitude - prevFix.lon) * Math.PI / 180)
                * Math.cos(coords.latitude * Math.PI / 180);
        const x = Math.cos(prevFix.lat * Math.PI / 180) * Math.sin(coords.latitude * Math.PI / 180)
                - Math.sin(prevFix.lat * Math.PI / 180) * Math.cos(coords.latitude * Math.PI / 180)
                * Math.cos((coords.longitude - prevFix.lon) * Math.PI / 180);
        heading = (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
      }
    }
  }
  prevFix = { lat: coords.latitude, lon: coords.longitude, t: ts };
  return { speed, heading };
}

function onFix(coords, ts) {
  const { speed, heading } = derive(coords, ts);
  const st = nav.update({
    lat: coords.latitude, lon: coords.longitude,
    accuracy: coords.accuracy, speed, heading, t: ts,
  });
  st.heading = heading;
  st.speed = speed || 0;
  st.pos = [coords.latitude, coords.longitude];

  const acc = coords.accuracy || 99;
  const g = $('s-gps');
  g.className = 'stat gps' + (acc > 40 ? ' lost' : acc > 18 ? ' weak' : '');
  g.querySelector('b').textContent = Math.round(acc) + 'm';

  if (!startWarnDone && !demoMode) {
    startWarnDone = true;
    const fromStart = haversine([coords.latitude, coords.longitude], route.points[0]);
    if (fromStart > 400 && st.d > 400) {
      toast(`Picking up at mile ${(st.d / 1609.344).toFixed(1)} of the route`, 4200);
    }
  }
  render(st);
}

function startGPS() {
  if (!('geolocation' in navigator)) { toast('This browser has no location access'); return; }
  watchId = navigator.geolocation.watchPosition(
    (p) => onFix(p.coords, p.timestamp),
    (err) => {
      const msg = err.code === 1 ? 'Location permission denied — allow it in site settings'
                : err.code === 2 ? 'No GPS signal yet' : 'Location timed out';
      toast(msg, 5000);
      $('s-gps').className = 'stat gps lost';
      $('s-gps').querySelector('b').textContent = '—';
    },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 }
  );
}

/* ------------------------------------------------------------------ practice */
function startDemo() {
  demoMode = true; demoD = 0;
  const skip = document.createElement('button');
  skip.className = 'tool'; skip.textContent = 'Skip ahead'; skip.id = 'btn-skip';
  skip.onclick = () => {
    const nxt = route.maneuvers.find(m => m.d > demoD + 120);
    demoD = nxt ? Math.max(demoD, nxt.d - 900) : route.total - 100;
  };
  $('btn-center').after(skip);

  let t = 0;
  demoTimer = setInterval(() => {
    if (demoD >= route.total) { toast('Practice run finished'); stopAll(); return; }
    const step = 24 * 6;                       // 6× real time
    demoD = Math.min(route.total, demoD + step);
    const p = pointAt(route, demoD);
    const i = Math.min(segIndexAt(route, demoD), route.segBrg.length - 1);
    const jitter = () => (Math.random() - .5) * 8e-5;
    t += 1000;
    onFix({ latitude: p[0] + jitter(), longitude: p[1] + jitter(),
            accuracy: 6, speed: 24, heading: route.segBrg[i] }, Date.now());
  }, 1000);
  toast('Practice run — 6× speed, no GPS used', 4000);
}

/* ------------------------------------------------------------------ control */
async function begin(mode) {
  $('splash').classList.add('hidden');
  $('nav').classList.remove('hidden');
  if (map && mapSlug !== routeSlug) { map.remove(); map = null; meMarker = null; backLine = null; departDot = null; }
  if (!map) { initMap(); mapSlug = routeSlug; }
  setTimeout(() => map.invalidateSize(), 60);

  nav = new Navigator(route, (mode === 'live' && resumeFrom != null) ? { resumeFrom } : {});
  unlockVoice();
  if (mode === 'demo') say('Practice run. Starting the Sugarloaf Twisty.', 2);
  else if (resumeFrom != null) {
    const mi = (resumeFrom / 1609.344).toFixed(1);
    say(`Picking up where you left off, mile ${mi}. Ride safe.`, 2);
    toast(`Resuming at mile ${mi}`, 4000);
  } else say('Navigation started. Ride safe.', 2);
  await keepAwake();

  if (mode === 'demo') startDemo(); else startGPS();
}

function stopAll() {
  if (watchId != null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
  if (demoTimer) { clearInterval(demoTimer); demoTimer = null; }
  $('btn-skip')?.remove();
  demoMode = false; startWarnDone = false; speeds = []; prevFix = null; zoomedIn = false;
  trail = []; departPoint = null; recent = [];
  if (backLine) { map.removeLayer(backLine); backLine = null; }
  if (departDot) { map.removeLayer(departDot); departDot = null; }
  try { speechSynthesis.cancel(); } catch {}
  wakeLock?.release?.().catch(() => {});
  wakeLock = null;
  $('nav').classList.add('hidden');
  $('splash').classList.remove('hidden');
  refreshStartButtons();
}

/* ------------------------------------------------------------------ offline tiles */
function tilesFor(zooms, bufferPx = 1) {
  const set = new Set();
  for (const z of zooms) {
    const n = 2 ** z;
    for (const [lat, lon] of route.points) {
      const x = Math.floor((lon + 180) / 360 * n);
      const la = lat * Math.PI / 180;
      const y = Math.floor((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2 * n);
      for (let dx = -bufferPx; dx <= bufferPx; dx++)
        for (let dy = -bufferPx; dy <= bufferPx; dy++)
          set.add(`${z}/${x + dx}/${y + dy}`);
    }
  }
  return [...set];
}

async function downloadTiles() {
  const out = $('tile-progress');
  if (!('caches' in window)) { out.textContent = 'Offline storage not available here.'; return; }
  const list = tilesFor([11, 12, 13, 14, 15]);
  const cache = await caches.open('tiles-v1');
  out.textContent = `Saving ${list.length} map tiles…`;
  let done = 0, failed = 0;
  const queue = list.slice();
  const worker = async () => {
    while (queue.length) {
      const t = queue.shift();
      const url = `https://tile.openstreetmap.org/${t}.png`;
      try {
        const hit = await cache.match(url);
        if (!hit) { const r = await fetch(url, { mode: 'cors' }); if (r.ok) await cache.put(url, r.clone()); else failed++; }
      } catch { failed++; }
      if (++done % 15 === 0 || !queue.length)
        out.textContent = `Saving map… ${done} of ${list.length}`;
      await new Promise(r => setTimeout(r, 12));
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  out.textContent = `Map saved — ${done - failed} tiles ready offline${failed ? ` (${failed} skipped)` : ''}.`;
  mark('offline', true);
}

/* --------------------------------------------------------- routes on offer */
async function selectRoute(slug) {
  const entry = routeIndex.find(r => r.slug === slug) || routeIndex[0];
  const raw = await (await fetch('routes/' + entry.file)).json();
  route = buildRoute(raw);
  routeSlug = entry.slug;
  try { localStorage.setItem(ROUTE_KEY, routeSlug); } catch {}

  const turns = route.maneuvers.filter(m => m.kind === 'turn' || m.kind === 'uturn').length;
  document.querySelector('.badge').textContent =
    `${(route.total / 1609.344).toFixed(0)} mi · ${turns} turns`;
  document.querySelector('h1').textContent = route.name || entry.name;
  const sub = document.querySelector('.sub');
  if (sub && route.source) sub.textContent = route.source;
  resumeFrom = null;
  refreshStartButtons();
  renderPicker();
}

function renderPicker() {
  const box = $('picker');
  if (routeIndex.length < 2) { box.classList.add('hidden'); box.innerHTML = ''; return; }
  box.classList.remove('hidden');
  box.innerHTML = '<h2>Route</h2>' + routeIndex.map(r => `
    <button class="route" data-slug="${r.slug}" aria-pressed="${r.slug === routeSlug}">
      <span class="tick">${r.slug === routeSlug ? '\u2713' : ''}</span>
      <span class="nm">${r.name}</span>
      <span class="mt">${r.miles} mi &middot; ${r.turns} turns</span>
    </button>`).join('');
  box.querySelectorAll('.route').forEach(b =>
    b.onclick = () => selectRoute(b.dataset.slug));
}

function refreshStartButtons() {
  const saved = loadProgress();
  if (saved) {
    resumeFrom = saved.d;
    $('btn-start').textContent = `Resume at mile ${(saved.d / 1609.344).toFixed(1)}`;
    $('btn-resume').textContent = 'Start over';
    $('btn-start').onclick = () => { startWarnDone = true; begin('live'); };
    $('btn-resume').onclick = () => { clearProgress(); resumeFrom = null; refreshStartButtons(); begin('live'); };
  } else {
    resumeFrom = null;
    $('btn-start').textContent = 'Start ride';
    $('btn-resume').textContent = 'Join mid-route';
    $('btn-start').onclick = () => begin('live');
    $('btn-resume').onclick = () => { startWarnDone = true; begin('live'); };
  }
}

/* ------------------------------------------------------------------ boot */
(async function boot() {
  mark('https', location.protocol === 'https:' ||
    ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname));
  mark('geo', 'geolocation' in navigator);
  mark('voice', 'speechSynthesis' in window);
  mark('wake', 'wakeLock' in navigator);

  try {
    routeIndex = await (await fetch('routes/index.json')).json();
    if (!Array.isArray(routeIndex) || !routeIndex.length) throw new Error('empty index');
  } catch (e) {
    document.body.innerHTML = '<p style="padding:40px;font:16px system-ui;color:#fff">' +
      'Could not load routes/index.json. Serve this folder over http(s), not from a file:// path.</p>';
    return;
  }
  const wanted = localStorage.getItem(ROUTE_KEY);
  await selectRoute(routeIndex.some(r => r.slug === wanted) ? wanted : routeIndex[0].slug);
  renderPicker();

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  if ('caches' in window) {
    caches.open('tiles-v1').then(c => c.keys()).then(k => { if (k.length > 200) mark('offline', true); });
  }

  refreshStartButtons();
  $('btn-demo').onclick = () => begin('demo');
  $('btn-tiles').onclick = downloadTiles;
  $('btn-stop').onclick = stopAll;
  $('btn-center').onclick = () => {
    following = true;
    if (lastState?.snapped) map.setView(lastState.snapped, Math.max(map.getZoom(), 15));
  };
  $('btn-repeat').onclick = () => {
    const st = lastState;
    if (st?.next) say(st.next.voice + (st.distToNext ? ', in ' + distanceLabel(st.distToNext) : ''), 2);
    else say(lastSpoken || 'Nothing to repeat yet', 2);
  };
  $('btn-mute').onclick = (e) => {
    muted = !muted;
    e.target.textContent = muted ? 'Voice off' : 'Voice on';
    e.target.setAttribute('aria-pressed', String(muted));
    if (muted) { try { speechSynthesis.cancel(); } catch {} } else say('Voice on', 2);
  };
})();
