import { Navigator } from '../sugarloaf-nav/nav-engine.js';
import { route } from './sim.mjs';
import { pointAt, segIndexAt } from '../sugarloaf-nav/nav-engine.js';

const MPH = 0.44704;
function rng(s=5){let x=s>>>0;return()=>{x=(x*1664525+1013904223)>>>0;return x/4294967296}}
function gauss(r){return Math.sqrt(-2*Math.log(Math.max(1e-9,r())))*Math.cos(2*Math.PI*r())}

// Ride the whole loop at a fixed speed with a fixed GPS update interval.
function run(mph, hz, noise=5) {
  const r = rng(11);
  const nav = new Navigator(route);
  const v = mph * MPH, dt = 1 / hz;
  const lead = new Map();           // maneuver index -> {far,near,now} seconds of warning
  let d = 0, t = 0, guard = 0;
  while (d < route.total && guard++ < 200000) {
    const p = pointAt(route, d);
    const i = Math.min(segIndexAt(route, d), route.segBrg.length - 1);
    const st = nav.update({
      lat: p[0] + gauss(r)*noise/110540,
      lon: p[1] + gauss(r)*noise/97800,
      accuracy: noise + 3, speed: v, heading: route.segBrg[i], t: t*1000,
    });
    for (const e of st.events) {
      if (!['far','near','now'].includes(e.id)) continue;
      const m = route.maneuvers[st.nextIndex];
      if (!m) continue;
      const secs = (m.d - st.d) / v;
      if (!lead.has(st.nextIndex)) lead.set(st.nextIndex, {});
      lead.get(st.nextIndex)[e.id] = secs;
    }
    d += v * dt; t += dt;
  }
  return lead;
}

const kinds = route.maneuvers.map(m => m.kind);
const turnIdx = route.maneuvers.map((m,i)=>[m,i]).filter(([m])=>m.kind==='turn'||m.kind==='uturn').map(([,i])=>i);
const bendIdx = route.maneuvers.map((m,i)=>[m,i]).filter(([m])=>m.kind==='bend').map(([,i])=>i);

console.log('Warning time before each maneuver, in seconds\n');
console.log('speed   fixes/s   turns announced   last call (s)   mid call (s)   bends: last call (s)');
for (const mph of [55, 70, 80, 90, 100]) {
  for (const hz of [1, 0.5]) {
    const lead = run(mph, hz);
    const missed = turnIdx.filter(i => !lead.has(i) || lead.get(i).now == null);
    const nows  = turnIdx.filter(i => lead.get(i)?.now != null).map(i => lead.get(i).now);
    const nears = turnIdx.filter(i => lead.get(i)?.near != null).map(i => lead.get(i).near);
    const bend  = bendIdx.filter(i => lead.get(i)?.near != null).map(i => lead.get(i).near);
    const mn = a => a.length ? Math.min(...a).toFixed(1) : '—';
    const md = a => a.length ? (a.reduce((x,y)=>x+y,0)/a.length).toFixed(1) : '—';
    console.log(
      String(mph).padStart(4) + 'mph' +
      String(hz).padStart(9) +
      (`   ${turnIdx.length - missed.length}/${turnIdx.length}`).padEnd(20) +
      (`min ${mn(nows)}  avg ${md(nows)}`).padEnd(16) +
      (`avg ${md(nears)}`).padEnd(15) +
      `min ${mn(bend)}  avg ${md(bend)}` +
      (missed.length ? '   MISSED ' + missed.length : ''));
  }
}
