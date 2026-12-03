/* Turns a calimoto share link into a route file this app can navigate.
   Pure functions here; route-fetch.mjs does the network. Kept apart so the
   geometry and wording can be tested without touching the internet. */

const R = 6371008.8, RAD = Math.PI / 180;

export const hav = (a, b) => {
  const p = a[0] * RAD, q = b[0] * RAD;
  return 2 * R * Math.asin(Math.sqrt(
    Math.sin((b[0] - a[0]) * RAD / 2) ** 2 +
    Math.cos(p) * Math.cos(q) * Math.sin((b[1] - a[1]) * RAD / 2) ** 2));
};

export const brg = (a, b) => {
  const l1 = a[0] * RAD, l2 = b[0] * RAD, dl = (b[1] - a[1]) * RAD;
  return (Math.atan2(Math.sin(dl) * Math.cos(l2),
    Math.cos(l1) * Math.sin(l2) - Math.sin(l1) * Math.cos(l2) * Math.cos(dl)) / RAD + 360) % 360;
};

/** Douglas–Peucker. 6 m is well inside GPS error and cuts ~1800 points to ~540. */
export function simplify(pts, tol = 6, lat0 = null) {
  if (pts.length < 3) return pts.slice();
  const la = lat0 == null ? pts[0][0] : lat0;
  const xy = pts.map(p => [p[1] * 111320 * Math.cos(la * RAD), p[0] * 110540]);
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    let md = 0, mi = -1;
    const [x1, y1] = xy[a], [x2, y2] = xy[b];
    const dx = x2 - x1, dy = y2 - y1, L = Math.hypot(dx, dy) || 1;
    for (let i = a + 1; i < b; i++) {
      const d = Math.abs(dy * xy[i][0] - dx * xy[i][1] + x2 * y1 - y2 * x1) / L;
      if (d > md) { md = d; mi = i; }
    }
    if (md > tol) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
  }
  return pts.filter((_, i) => keep[i]).map(p => [+p[0].toFixed(5), +p[1].toFixed(5)]);
}

export function cumulative(pts) {
  const cum = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + hav(pts[i - 1], pts[i]));
  return cum;
}

export function resample(pts, cum, step) {
  const total = cum[cum.length - 1], out = [];
  let j = 0;
  for (let d = 0; d <= total; d += step) {
    while (j < cum.length - 2 && cum[j + 1] < d) j++;
    const t = (d - cum[j]) / ((cum[j + 1] - cum[j]) || 1);
    out.push([pts[j][0] + (pts[j + 1][0] - pts[j][0]) * t,
              pts[j][1] + (pts[j + 1][1] - pts[j][1]) * t]);
  }
  return out;
}

export function pointAtDist(pts, cum, d) {
  const total = cum[cum.length - 1];
  d = Math.max(0, Math.min(total, d));
  let lo = 0, hi = cum.length - 1;
  while (lo < hi - 1) { const m = (lo + hi) >> 1; if (cum[m] <= d) lo = m; else hi = m; }
  const t = (d - cum[lo]) / ((cum[lo + 1] - cum[lo]) || 1);
  return [+(pts[lo][0] + (pts[lo + 1][0] - pts[lo][0]) * t).toFixed(6),
          +(pts[lo][1] + (pts[lo + 1][1] - pts[lo][1]) * t).toFixed(6)];
}

/** Heading change over a +/- window, sampled every `step` metres. */
export function headingChange(dense, win = 8) {
  const dH = new Array(dense.length).fill(0);
  for (let i = win; i < dense.length - win; i++) {
    let d = brg(dense[i], dense[i + win]) - brg(dense[i - win], dense[i]);
    dH[i] = ((d + 540) % 360) - 180;
  }
  return dH;
}

/* --- road names from OpenStreetMap ------------------------------------- */

const SKIP = new Set(['path', 'footway', 'cycleway', 'bridleway', 'steps',
                      'construction', 'proposed', 'platform']);

/* Sample the route by distance, not by vertex. Simplification leaves very few
   vertices along a straight, so asking around those alone misses every road that
   joins in the middle of one — which is how a real junction gets mistaken for a
   bend and announced as "sharp left" instead of "turn left onto CR 561". */
export function overpassQuery(pts, radius = 50, spacing = 100) {
  const cum = cumulative(pts);
  const coords = resample(pts, cum, spacing)
    .map(p => p[0].toFixed(5) + ',' + p[1].toFixed(5)).join(',');
  return `[out:json][timeout:300];way(around:${radius},${coords})` +
    `["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|` +
    `living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"];out tags geom;`;
}

function wayLabel(w) { return w.tags.ref || w.tags.name || '~'; }

/** Nearest named road to each dense sample, smoothed, as [{d, name}] runs. */
export function roadNames(dense, step, elements, lat0) {
  const ways = (elements || []).filter(e => e.geometry && e.geometry.length > 1 && !SKIP.has(e.tags.highway));
  const kx = 111320 * Math.cos(lat0 * RAD), ky = 110540;
  const cell = 0.005, grid = new Map();
  ways.forEach((w, wi) => {
    for (const g of w.geometry) {
      const k = Math.floor(g.lat / cell) + '_' + Math.floor(g.lon / cell);
      if (!grid.has(k)) grid.set(k, new Set());
      grid.get(k).add(wi);
    }
  });
  const segd = (p, a, b) => {
    const px = (p[1] - a.lon) * kx, py = (p[0] - a.lat) * ky;
    const bx = (b.lon - a.lon) * kx, by = (b.lat - a.lat) * ky;
    const L = bx * bx + by * by || 1;
    let t = (px * bx + py * by) / L; t = t < 0 ? 0 : t > 1 ? 1 : t;
    return Math.hypot(px - t * bx, py - t * by);
  };
  const nameAt = (p, maxD = 30) => {
    const cand = new Set();
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const s = grid.get((Math.floor(p[0] / cell) + dy) + '_' + (Math.floor(p[1] / cell) + dx));
      if (s) s.forEach(v => cand.add(v));
    }
    let best = null, bd = Infinity;
    for (const wi of cand) {
      const g = ways[wi].geometry;
      let d = Infinity;
      for (let i = 0; i < g.length - 1; i++) { const x = segd(p, g[i], g[i + 1]); if (x < d) d = x; }
      if (d < bd) { bd = d; best = ways[wi]; }
    }
    return bd < maxD ? wayLabel(best) : '?';
  };
  const raw = dense.map(nameAt);
  const sm = raw.map((n, i) => {
    const c = {};
    for (let k = -2; k <= 2; k++) { const v = raw[i + k]; if (v && v !== '?') c[v] = (c[v] || 0) + 1; }
    let b = n, bc = 0;
    for (const k in c) if (c[k] > bc) { bc = c[k]; b = k; }
    return bc ? b : '?';
  });
  return { perSample: sm, nearby: (p) => {
    const cand = new Set();
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const s = grid.get((Math.floor(p[0] / cell) + dy) + '_' + (Math.floor(p[1] / cell) + dx));
      if (s) s.forEach(v => cand.add(v));
    }
    const out = new Map();
    for (const wi of cand) {
      const g = ways[wi].geometry;
      let d = Infinity;
      for (let i = 0; i < g.length - 1; i++) { const x = segd(p, g[i], g[i + 1]); if (x < d) d = x; }
      if (d < 28) { const l = wayLabel(ways[wi]); if (!out.has(l) || out.get(l) > d) out.set(l, d); }
    }
    return [...out.keys()];
  } };
}

/* --- wording ------------------------------------------------------------ */

export function speakRoad(n) {
  if (!n) return '';
  if (n.startsWith('SR ')) return 'State Road ' + n.slice(3);
  if (n.startsWith('CR Old ')) return 'County Road Old ' + n.slice(7);
  if (n.startsWith('CR ')) return 'County Road ' + n.slice(3);
  if (n.startsWith('US ')) return 'U S ' + n.slice(3);
  if (/^I ?\d/.test(n)) return 'Interstate ' + n.replace(/^I ?/, '');
  return n;
}

/**
 * Classify every candidate point into a maneuver, or nothing.
 *   turn     - a junction you must steer at
 *   uturn    - a dead end or doubling back
 *   continue - the road goes straight on but changes name
 *   bend     - a sharp curve with no junction: a heads-up, not an instruction
 */
export function buildManeuvers(pts, cum, dense, step, dH, names, nearby) {
  const total = cum[cum.length - 1];
  const peaks = [];
  for (let i = 9; i < dH.length - 9; i++) {
    const a = Math.abs(dH[i]);
    if (a <= 40) continue;
    let isMax = true;
    for (let k = -7; k <= 7; k++) if (Math.abs(dH[i + k]) > a) { isMax = false; break; }
    if (isMax && (!peaks.length || i - peaks[peaks.length - 1] > 12)) peaks.push(i);
  }
  const trans = [];
  for (let i = 1; i < names.length; i++) if (names[i] !== names[i - 1]) trans.push(i);
  const merged = [];
  for (const i of [...new Set([...peaks, ...trans])].sort((a, b) => a - b)) {
    const last = merged[merged.length - 1];
    if (last != null && i - last < 12) {
      if (Math.abs(dH[i]) > Math.abs(dH[last])) merged[merged.length - 1] = i;
    } else merged.push(i);
  }

  const namedAfter = (i) => {
    for (let k = i; k < names.length; k++) if (names[k] && names[k] !== '~' && names[k] !== '?') return names[k];
    return '';
  };

  const mans = [];
  for (const i of merged) {
    const d = i * step;
    const ang = Math.round(dH[i]);
    const from = names[Math.max(0, i - 9)] || '?';
    const to = names[Math.min(names.length - 1, i + 9)] || '?';
    const roads = nearby(dense[i]);
    const junction = roads.length > 1;
    const a = Math.abs(ang);
    const side = ang > 0 ? 'right' : 'left';

    let kind, dir;
    if (a >= 150) { kind = 'uturn'; dir = 'uturn'; }
    else if (junction && a >= 20) { kind = 'turn'; dir = side; }
    else if (junction && from !== to) { kind = 'continue'; dir = 'straight'; }
    else if (!junction && a >= 60) { kind = 'bend'; dir = side; }
    else continue;

    const unnamed = (to === '~' || to === '?');
    const target = unnamed ? namedAfter(i + 9) : to;
    let text, voice;
    if (kind === 'uturn') { text = voice = 'Turn around'; }
    else if (kind === 'bend') { text = voice = `Sharp ${side} bend`; }
    else if (kind === 'continue') { text = `Continue onto ${target}`; voice = `Continue onto ${speakRoad(target)}`; }
    else {
      const lead = a < 45 ? `Bear ${side}` : a > 120 ? `Sharp ${side}` : `Turn ${side}`;
      const leadV = lead;
      if (unnamed && target) { text = `${lead} toward ${target}`; voice = `${leadV} toward ${speakRoad(target)}`; }
      else if (from === to) { text = `${lead} to stay on ${target}`; voice = `${leadV} to stay on ${speakRoad(target)}`; }
      else if (target) { text = `${lead} onto ${target}`; voice = `${leadV} onto ${speakRoad(target)}`; }
      else { text = voice = lead; }
    }
    const p = pointAtDist(pts, cum, d);
    mans.push({ d: +d.toFixed(1), lat: p[0], lon: p[1], kind, dir, angle: ang,
                road: target || (from === '~' ? '' : from), text, voice });
  }
  const end = pts[pts.length - 1];
  mans.push({ d: +total.toFixed(1), lat: end[0], lon: end[1], kind: 'finish', dir: 'finish',
              angle: 0, road: names[names.length - 1] || '', text: 'You have arrived',
              voice: 'You have arrived. Ride complete.' });
  return mans;
}

/** Everything above, wired together. `elements` may be null for no road names. */
export function buildRouteFile({ name, slug, source, points, elements }) {
  const pts = simplify(points);
  const cum = cumulative(pts);
  const total = cum[cum.length - 1];
  const STEP = 10;
  const dense = resample(pts, cum, STEP);
  const dH = headingChange(dense, 8);
  const lat0 = pts[0][0];
  const { perSample, nearby } = elements
    ? roadNames(dense, STEP, elements, lat0)
    : { perSample: dense.map(() => '?'), nearby: () => [] };
  const maneuvers = buildManeuvers(pts, cum, dense, STEP, dH, perSample, nearby);
  return { name, slug, source, totalM: +total.toFixed(1), points: pts, maneuvers };
}

export function slugify(s) {
  return (s || 'route').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || 'route';
}
