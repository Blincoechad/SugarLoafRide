import { Navigator } from '../nav-engine.js';
import { route, ride, collect, fmt } from './sim.mjs';
import { pointAt } from '../nav-engine.js';

let pass = 0, fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (detail ? '\n        ' + detail : '')); }
};
const head = (s) => console.log('\n=== ' + s + ' ===');

const turnKinds = new Set(['turn', 'uturn']);
const realTurns = route.maneuvers.filter(m => turnKinds.has(m.kind));

/* ---------------------------------------------------------------- 1 */
head('1. Full route, clean GPS (sigma 5 m, 1 Hz)');
{
  const nav = new Navigator(route);
  const states = ride(nav, { cruise: 24, noise: 5, seed: 7 });
  const ev = collect(states);

  const nows = ev.filter(e => e.id === 'now');
  const announced = new Set();
  for (const s of states) for (const e of s.events) if (e.id === 'now' || e.id === 'fin' || e.id === 'near') announced.add(s.nextIndex);
  const missed = route.maneuvers.map((m, i) => [i, m]).filter(([i]) => !announced.has(i));
  ok('every maneuver got an at-the-turn prompt', missed.length === 0,
     missed.map(([i, m]) => fmt(m.d) + ' ' + m.text).join('; '));

  const fin = ev.filter(e => e.id === 'fin');
  ok('arrival announced', fin.length === 1);

  let ordered = true, prev = -1;
  for (const s of states) {
    if (s.nextIndex >= 0 && s.nextIndex < prev) ordered = false;
    prev = Math.max(prev, s.nextIndex);
  }
  ok('maneuver pointer never moves backward', ordered);

  let worstBack = 0;
  for (let i = 1; i < states.length; i++) {
    const back = states[i - 1].d - states[i].d;
    if (back > worstBack) worstBack = back;
  }
  ok('distance-along never jumps backward (< 25 m)', worstBack < 25, 'worst ' + worstBack.toFixed(1) + ' m');

  const off = ev.filter(e => e.id === 'off');
  ok('no false off-route warnings', off.length === 0, off.length + ' fired');

  const cts = states.map(s => s.crossTrack).sort((a, b) => a - b);
  const med = cts[Math.floor(cts.length * 0.5)];
  const p99 = cts[Math.floor(cts.length * 0.99)];
  const maxCT = cts[cts.length - 1];
  // What matters is that noise never reaches the off-route threshold. The tail is
  // fattest at the sharp corners, where a fix outside the bend projects to the vertex.
  ok('cross-track never approaches the off-route threshold',
     med < 6 && p99 < 30 && maxCT < 45,
     `median ${med.toFixed(1)} m, p99 ${p99.toFixed(1)} m, max ${maxCT.toFixed(1)} m`);

  const dupe = {};
  let dupes = 0;
  for (const s of states) for (const e of s.events) {
    const k = s.nextIndex + ':' + e.id;
    if (dupe[k]) dupes++; dupe[k] = 1;
  }
  ok('no prompt repeats for the same maneuver', dupes === 0, dupes + ' repeats');

  const missingFar = realTurns.filter((m, i) => {
    const prevD = route.maneuvers[route.maneuvers.indexOf(m) - 1];
    const gap = m.d - (prevD ? prevD.d : 0);
    return gap > 900 && !ev.some(e => e.id === 'far' && Math.abs(e.d - (m.d - 800)) < 120);
  });
  ok('half-mile warning given before every well-spaced turn',
     missingFar.length === 0, missingFar.map(m => fmt(m.d) + ' ' + m.text).join('; '));

  console.log('        fixes: ' + states.length + ', voice events: ' + ev.length);
}

/* ---------------------------------------------------------------- 2 */
head('2. Sugarloaf summit U-turn (the hard bit)');
{
  const nav = new Navigator(route);
  const uturn = route.maneuvers.find(m => m.kind === 'uturn');
  const states = ride(nav, { startD: uturn.d - 3000, endD: uturn.d + 3000, cruise: 18, noise: 6, seed: 11 });
  const ev = collect(states);

  ok('U-turn announced', ev.some(e => e.id === 'now' && /turn around/i.test(e.text)));

  const after = states[states.length - 1].d;
  ok('route position advanced past the summit', after > uturn.d + 2500,
     'ended at ' + fmt(after) + ', summit ' + fmt(uturn.d));

  let worst = 0;
  for (let i = 1; i < states.length; i++) worst = Math.max(worst, states[i - 1].d - states[i].d);
  ok('never snapped back onto the outbound leg', worst <= 10.001, 'worst slip ' + worst.toFixed(1) + ' m');

  ok('no off-route during the turnaround', !ev.some(e => e.id === 'off'));

  const seq = ev.filter(e => e.id === 'now').map(e => e.text.split('.')[0]);
  console.log('        prompts: ' + seq.join(' | '));
}

/* ---------------------------------------------------------------- 3 */
head('3. Wrong turn, then return to the route');
{
  const nav = new Navigator(route);
  const at = 60000;
  const states = ride(nav, { startD: at - 2000, endD: at + 6000, cruise: 20, noise: 5, seed: 23,
                             detour: { at, lengthM: 1200 } });
  const ev = collect(states);

  ok('off-route warning fired', ev.some(e => e.id === 'off'));
  ok('back-on-route confirmed', ev.some(e => e.id === 'on'));

  const offAt = ev.find(e => e.id === 'off');
  const onAt = ev.find(e => e.id === 'on');
  const detourStart = states.find(s => s.crossTrack > 15);
  const secs = offAt && detourStart ? (offAt.t - detourStart.t) / 1000 : Infinity;
  ok('off-route called within 20 s of leaving the route', secs <= 20, secs + ' s');
  ok('recovered after rejoining', onAt && onAt.t > offAt.t);

  const end = states[states.length - 1];
  ok('tracking continues normally afterwards', !end.offRoute && end.crossTrack < 20,
     'offRoute=' + end.offRoute + ' ct=' + end.crossTrack.toFixed(1));
}

/* ---------------------------------------------------------------- 4 */
head('4. App started mid-ride (no previous position)');
{
  for (const startKm of [20, 50, 80.6, 110]) {
    const nav = new Navigator(route);
    const states = ride(nav, { startD: startKm * 1000, endD: startKm * 1000 + 1500, cruise: 20, noise: 5, seed: 31 });
    const first = states[0], last = states[states.length - 1];
    const err = Math.abs(first.d - startKm * 1000);
    ok('localises correctly from a cold start at ' + startKm + ' km',
       err < 60 && !last.offRoute, 'off by ' + err.toFixed(0) + ' m');
  }
}

/* ---------------------------------------------------------------- 5 */
head('5. Rough conditions');
{
  const nav = new Navigator(route);
  const states = ride(nav, { startD: 25000, endD: 45000, cruise: 26, noise: 14, seed: 5, dropFixes: 0.35, headingNoise: 25 });
  const ev = collect(states);
  const end = states[states.length - 1];
  ok('survives 14 m noise and 35% dropped fixes', !end.offRoute && Math.abs(end.d - 45000) < 400,
     'ended ' + fmt(end.d) + ' offRoute=' + end.offRoute);
  const expected = route.maneuvers.filter(m => m.d > 25000 && m.d < 44500 && m.kind !== 'bend');
  const got = ev.filter(e => e.id === 'now');
  ok('still announced the maneuvers in that stretch', got.length >= expected.length,
     'got ' + got.length + ' of ' + expected.length);
}

/* ---------------------------------------------------------------- 6 */
head('6. Sitting still at the start');
{
  const nav = new Navigator(route);
  const start = route.points[0];
  let last;
  for (let i = 0; i < 40; i++) {
    last = nav.update({ lat: start[0] + (Math.random() - 0.5) * 8e-5, lon: start[1] + (Math.random() - 0.5) * 8e-5,
                        accuracy: 8, speed: 0, heading: null, t: i * 1000 });
  }
  ok('stays at the start and does not drift', last.d < 120, 'd=' + last.d.toFixed(0) + ' m');
  ok('no spurious prompts while parked',
     last.nextIndex === 0 || route.maneuvers[last.nextIndex].d < 15000);
  ok('not reported off-route while parked', !last.offRoute);
}

/* ---------------------------------------------------------------- 7 */
head('7. Instruction sanity');
{
  const bad = route.maneuvers.filter(m => !m.text || !m.voice || m.d < 0 || m.d > route.total + 1);
  ok('every maneuver has text, voice and a valid distance', bad.length === 0);
  let sorted = true;
  for (let i = 1; i < route.maneuvers.length; i++)
    if (route.maneuvers[i].d < route.maneuvers[i - 1].d) sorted = false;
  ok('maneuvers are in order', sorted);
  const kx = 111320 * Math.cos(28.45 * Math.PI / 180), ky = 110540;
  const far = route.maneuvers.filter(m => {
    let best = Infinity;
    for (let i = 0; i < route.points.length - 1; i++) {
      const a = route.points[i], b = route.points[i + 1];
      const px = (m.lon - a[1]) * kx, py = (m.lat - a[0]) * ky;
      const bx = (b[1] - a[1]) * kx, by = (b[0] - a[0]) * ky;
      const L2 = bx * bx + by * by || 1;
      let u = (px * bx + py * by) / L2; u = u < 0 ? 0 : u > 1 ? 1 : u;
      const dd = Math.hypot(px - u * bx, py - u * by);
      if (dd < best) best = dd;
    }
    return best > 5;
  });
  ok('every maneuver sits on the route line', far.length === 0, far.length + ' off the line');
  console.log('        route ' + fmt(route.total) + ', ' + route.points.length + ' points, '
    + route.maneuvers.length + ' maneuvers (' + realTurns.length + ' turns)');
}

/* ---------------------------------------------------------------- 8 */
head('8. Signal lost, then found again (the route re-uses the same roads)');
{
  // Outbound Rockridge/Greenpond (mile 8) looks identical to the ride home (mile 85).
  const cases = [
    { from: 1200,   to: 13000,  label: 'outbound Rockridge after an 11 km gap' },
    { from: 130000, to: 137900, label: 'homeward Rockridge after an 8 km gap' },
    { from: 79600,  to: 82900,  label: 'descending Sugarloaf after a gap' },
  ];
  for (const c of cases) {
    const nav = new Navigator(route);
    ride(nav, { startD: c.from - 600, endD: c.from, cruise: 20, noise: 4, seed: 3 });
    const after = ride(nav, { startD: c.to, endD: c.to + 900, cruise: 20, noise: 4, seed: 4 });
    const end = after[after.length - 1];
    const err = Math.abs(end.d - (c.to + 900));
    ok('picks the right leg — ' + c.label, err < 250, 'landed at ' + fmt(end.d) + ', wanted ' + fmt(c.to + 900));
  }

  // And a brief one-fix glitch must not move us at all.
  const nav = new Navigator(route);
  ride(nav, { startD: 12000, endD: 13000, cruise: 20, noise: 4, seed: 9 });
  const before = nav.d;
  nav.update({ lat: 28.5, lon: -81.7, accuracy: 60, speed: 20, heading: 0, t: 1e6 });
  ok('a single wild fix does not move us', Math.abs(nav.d - before) < 30,
     'moved ' + (nav.d - before).toFixed(0) + ' m');
}

/* ---------------------------------------------------------------- 9 */
head('9. Stopping for fuel and picking the ride back up');
{
  const spots = [13700, 60000, 81000, 137900, 139000];

  // (a) app left running while parked for five minutes
  for (const d0 of [60000, 81000]) {
    const nav = new Navigator(route);
    ride(nav, { startD: d0 - 500, endD: d0, cruise: 18, noise: 4, seed: 12 });
    const before = nav.d;
    const p = pointAt(route, d0);
    let st;
    for (let i = 0; i < 300; i++) {
      st = nav.update({ lat: p[0] + (Math.random() - .5) * 9e-5, lon: p[1] + (Math.random() - .5) * 9e-5,
                        accuracy: 9, speed: 0, heading: null, t: 1e6 + i * 1000 });
    }
    ok('parked 5 min at mile ' + fmt(d0) + ' without drifting',
       Math.abs(st.d - before) < 60 && !st.offRoute,
       'moved ' + (st.d - before).toFixed(0) + ' m, offRoute=' + st.offRoute);
  }

  // (b) app closed and reopened, standing still, with the saved mile-marker
  for (const d0 of spots) {
    const p = pointAt(route, d0);
    const nav = new Navigator(route, { resumeFrom: d0 - 120 });
    let st;
    for (let i = 0; i < 6; i++)
      st = nav.update({ lat: p[0] + (Math.random() - .5) * 6e-5, lon: p[1] + (Math.random() - .5) * 6e-5,
                        accuracy: 8, speed: 0, heading: null, t: i * 1000 });
    ok('resumes at mile ' + fmt(d0) + ' after a restart', Math.abs(st.d - d0) < 400,
       'resumed at ' + fmt(st.d));
  }

  // (c) reopened while already rolling, with no saved marker — heading must settle it
  for (const d0 of [137900, 139000, 82000]) {
    const nav = new Navigator(route);
    const states = ride(nav, { startD: d0, endD: d0 + 600, cruise: 20, noise: 4, seed: 17 });
    const st = states[states.length - 1];
    ok('rolling restart at mile ' + fmt(d0) + ' picks the right leg',
       Math.abs(st.d - (d0 + 600)) < 400, 'picked ' + fmt(st.d));
  }

  // (d) and the ride then continues normally from where it resumed
  const nav = new Navigator(route, { resumeFrom: 137800 });
  const states = ride(nav, { startD: 137900, endD: route.total, cruise: 20, noise: 4, seed: 19 });
  const ev = collect(states);
  ok('finishes the ride after resuming near the end',
     ev.some(e => /arrived/i.test(e.text)) && !states[states.length - 1].offRoute);
  ok('does not replay turns from the start of the loop',
     !ev.some(e => /State Road 33|Oakland/i.test(e.text)),
     ev.map(e => e.text).join(' | ').slice(0, 120));
}

/* ---------------------------------------------------------------- 10 */
head('10. Parked off the route is not nagged');
{
  const nav = new Navigator(route);
  ride(nav, { startD: 40000, endD: 41000, cruise: 20, noise: 4, seed: 21 });
  const g = pointAt(route, 41000);
  const spot = [g[0] + 0.0022, g[1] + 0.0008];     // ~260 m off, e.g. a gas station
  let t = 1e5, nags = 0, firstWarn = 0;
  for (let i = 0; i < 240; i++) {                   // four minutes parked
    const st = nav.update({ lat: spot[0], lon: spot[1], accuracy: 8, speed: 0, heading: null, t: t += 1000 });
    for (const e of st.events) { if (e.id === 'off') firstWarn++; if (e.id === 'off-again') nags++; }
  }
  ok('warned once on leaving the route', firstWarn === 1, firstWarn + ' warnings');
  ok('not nagged while parked', nags === 0, nags + ' repeats over 4 minutes');

  // but once rolling again and still off route, it does remind
  let nags2 = 0;
  for (let i = 0; i < 40; i++) {
    const st = nav.update({ lat: spot[0] + i * 1e-4, lon: spot[1], accuracy: 8, speed: 14, heading: 0, t: t += 1000 });
    for (const e of st.events) if (e.id === 'off-again') nags2++;
  }
  ok('reminds again once moving and still off route', nags2 >= 1, nags2 + ' reminders');
}

/* ---------------------------------------------------------------- 11 */
head('11. Overshooting a junction and backtracking to it');
{
  const RAD = Math.PI / 180;
  const off = (p, dx, dy) => [p[0] + dy / 110540, p[1] + dx / (111320 * Math.cos(p[0] * RAD))];
  const turn = route.maneuvers.find(m => m.d > 60000 && m.kind === 'turn');
  const nav = new Navigator(route);
  let t = 0; const heard = [];
  const go = (p, v) => { const st = nav.update({ lat: p[0], lon: p[1], accuracy: 8, speed: v, heading: null, t: t++ * 1000 });
                         for (const e of st.events) heard.push(e.text); return st; };
  for (let d = turn.d - 900; d < turn.d - 20; d += 22) go(pointAt(route, d), 22);
  const p0 = pointAt(route, turn.d - 10);
  const hdg = route.segBrg[Math.max(0, route.points.findIndex((_, k) => route.cum[k] > turn.d) - 2)];
  const th = hdg * RAD;
  heard.length = 0;
  for (let s2 = 22; s2 <= 800; s2 += 22) go(off(p0, Math.sin(th) * s2, Math.cos(th) * s2), 22);
  ok('warns after overshooting the junction', heard.some(h => /off route/i.test(h)));
  for (let s2 = 800; s2 >= 0; s2 -= 22) go(off(p0, Math.sin(th) * s2, Math.cos(th) * s2), 22);
  let st; for (let i = 0; i < 4; i++) st = go(pointAt(route, turn.d - 30), 2);
  ok('confirms back on route', heard.some(h => /back on route/i.test(h)));
  ok('calls the missed turn again on arriving back at it',
     heard.filter(h => h.includes(turn.text)).length >= 1,
     heard.slice(-4).join(' | '));
  ok('no nonsense "continue for 50 feet" after re-arming',
     !heard.some(h => /Continue for \d+ feet/i.test(h)), heard.filter(h => /Continue for/.test(h)).join(' | '));
  ok('the ride carries on from the junction', st.next && st.next.d >= turn.d,
     st.next ? st.next.text : 'none');
}

console.log('\n' + (fail ? 'FAILED' : 'ALL PASSED') + ' — ' + pass + ' passed, ' + fail + ' failed\n');
process.exit(fail ? 1 : 0);
