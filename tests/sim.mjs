/* Simulated rides against the real nav engine and the real route file. */
import fs from 'node:fs';
import { buildRoute, Navigator, pointAt, bearing, haversine, segIndexAt, distanceLabel }
  from '../nav-engine.js';

const raw = JSON.parse(fs.readFileSync(new URL('../routes/sugarloaf-twisty.json', import.meta.url)));
export const route = buildRoute(raw);

/* deterministic PRNG so a failure is reproducible */
export function rng(seed = 42) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}
export function gauss(r) {
  const u = Math.max(1e-9, r()), v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

const RAD = Math.PI / 180;
function offsetMeters(p, dx, dy) {
  return [p[0] + dy / 110540, p[1] + dx / (111320 * Math.cos(p[0] * RAD))];
}

/* Speed at distance d: cruise, but slow down near maneuvers (and crawl at a U-turn). */
function speedAt(d, cruise) {
  let v = cruise;
  for (const m of route.maneuvers) {
    const gap = Math.abs(m.d - d);
    if (gap > 220) continue;
    const f = 1 - (1 - (m.kind === 'uturn' ? 0.06 : m.kind === 'bend' ? 0.55 : 0.3)) * (1 - gap / 220);
    v = Math.min(v, cruise * f);
  }
  return Math.max(1.2, v);
}

/**
 * Ride the route from startD to endD, 1 Hz fixes.
 * opts: {cruise, noise, seed, detour, headingNoise, dropFixes}
 * detour: {at, lengthM, offsetM} — leave the route, run parallel, come back.
 */
export function ride(nav, { startD = 0, endD = route.total, cruise = 24, noise = 5,
                            seed = 7, detour = null, headingNoise = 6, dropFixes = 0 } = {}) {
  const r = rng(seed);
  const states = [];
  let d = startD, t = 0, guard = 0;
  let didDetour = false;

  const emit = (pos, brg, v) => {
    const fix = {
      lat: pos[0] + gauss(r) * noise / 110540,
      lon: pos[1] + gauss(r) * noise / (111320 * Math.cos(pos[0] * RAD)),
      accuracy: Math.abs(noise) + 3,
      speed: Math.max(0, v + gauss(r) * 0.6),
      heading: (brg + gauss(r) * headingNoise + 360) % 360,
      t: t * 1000,
    };
    if (!(dropFixes && r() < dropFixes)) states.push(nav.update(fix));
    t += 1;
  };

  while (d < endD && guard++ < 60000) {
    const v = speedAt(d, cruise);
    const truth = pointAt(route, d);
    const i = Math.min(segIndexAt(route, d), route.segBrg.length - 1);
    const brg = route.segBrg[i];

    // Missing a turn: carry straight on past it, realise, turn round, come back.
    if (detour && !didDetour && d >= detour.at) {
      didDetour = true;
      const half = detour.lengthM / 2;
      const th = brg * RAD;
      const legs = [];
      for (let s = 0; s < half; s += 18) legs.push([s, brg]);
      for (let s = half; s > 0; s -= 18) legs.push([s, (brg + 180) % 360]);
      for (const [s, hb] of legs) {
        emit(offsetMeters(truth, Math.sin(th) * s, Math.cos(th) * s), hb, 18);
      }
      continue;
    }

    emit(truth, brg, v);
    d += v;
  }
  return states;
}

export function collect(states) {
  const out = [];
  for (const s of states) for (const e of s.events) out.push({ ...e, d: s.d, t: s.t });
  return out;
}

export function fmt(m) { return (m / 1609.344).toFixed(2) + 'mi'; }
export { pointAt, bearing, haversine };
