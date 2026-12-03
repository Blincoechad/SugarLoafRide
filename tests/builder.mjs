/* The route builder, checked without touching the network.
   Feeds the committed route's own points back through it and checks the geometry
   comes out the same. Road naming needs OpenStreetMap, so that half is exercised
   against a small hand-written fixture instead. */
import fs from 'node:fs';
import {
  simplify, cumulative, resample, headingChange, pointAtDist,
  buildRouteFile, overpassQuery, speakRoad, slugify, hav,
} from '../tools/route-build.mjs';

let pass = 0, fail = 0;
const ok = (n, c, d = '') => { c ? (pass++, console.log('  PASS  ' + n))
  : (fail++, console.log('  FAIL  ' + n + (d ? '\n        ' + d : ''))); };
const head = (s) => console.log('\n=== ' + s + ' ===');
const known = JSON.parse(fs.readFileSync(new URL('../routes/sugarloaf-twisty.json', import.meta.url)));

head('1. Geometry');
{
  const out = buildRouteFile({ name: 'x', slug: 'x', source: 'x', points: known.points, elements: null });
  ok('route length preserved', Math.abs(out.totalM - known.totalM) < 10,
     `${out.totalM} vs ${known.totalM}`);

  const kd = known.maneuvers.filter(m => m.kind !== 'finish').map(m => m.d);
  const od = out.maneuvers.filter(m => m.kind !== 'finish').map(m => m.d);
  const found = kd.filter(d => od.some(o => Math.abs(o - d) < 40));
  const extra = od.filter(d => !kd.some(o => Math.abs(o - d) < 40));
  // Without road names only the geometric maneuvers can be found; the rest are
  // name changes and gentle junction turns, which need OpenStreetMap.
  ok('every geometric maneuver is found again', found.length === od.length,
     `${found.length} of ${od.length}`);
  ok('and no spurious ones are invented', extra.length === 0,
     extra.map(d => (d / 1609.344).toFixed(2) + 'mi').join(', '));
  ok('finish is always last', out.maneuvers[out.maneuvers.length - 1].kind === 'finish');
}

head('2. Simplification');
{
  const pts = known.points;
  const out = simplify(pts, 6);
  ok('keeps the ends exactly', out[0][0] === pts[0][0] && out[out.length - 1][0] === pts[pts.length - 1][0]);
  const cum = cumulative(out);
  ok('cumulative distance is monotonic', cum.every((v, i) => i === 0 || v > cum[i - 1]));
  const dense = resample(out, cum, 10);
  // Straight-line gaps, so at a sharp corner the chord is shorter than the 10 m
  // step along the route. What matters is that nothing exceeds the step.
  const gaps = dense.slice(1).map((p, i) => hav(dense[i], p)).sort((a, b) => a - b);
  const med = gaps[gaps.length >> 1];
  ok('resampling never overshoots its step, and is 10 m on open road',
     gaps[gaps.length - 1] <= 10.01 && med > 9.98,
     `median ${med.toFixed(2)} m, max ${gaps[gaps.length - 1].toFixed(2)} m, min ${gaps[0].toFixed(2)} m`);
  ok('point lookup lands on the line',
     Math.abs(pointAtDist(out, cum, 0)[0] - out[0][0]) < 1e-5);
  const dH = headingChange(dense, 8);
  ok('heading change is bounded', dH.every(v => v >= -180 && v <= 180));
}

head('3. The Overpass query covers the road, not just the corners');
{
  const q = overpassQuery(known.points);
  const coords = (q.match(/\d+\.\d+,-\d+\.\d+/g) || []);
  ok('samples by distance, roughly every 100 m',
     Math.abs(coords.length - known.totalM / 100) < 40,
     `${coords.length} samples for ${(known.totalM / 1000).toFixed(1)} km`);
  ok('asks only for roads a motorcycle can use', q.includes('motorway|trunk|primary') && !q.includes('footway'));
}

head('4. Classifying junctions, bends and name changes');
{
  // A square-cornered track: straight east, hard right, straight south.
  const pts = [];
  for (let i = 0; i <= 40; i++) pts.push([28.5, -81.8 + i * 0.0009]);
  for (let i = 1; i <= 40; i++) pts.push([28.5 - i * 0.0008, -81.8 + 40 * 0.0009]);

  const leg = (a, b, name, hw = 'tertiary') =>
    ({ tags: { name, highway: hw }, geometry: [{ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] }] });

  // (a) corner with a second road joining -> a turn, named
  const withJunction = [
    leg(pts[0], pts[40], 'First Street'),
    leg(pts[40], pts[80], 'Second Street'),
    leg(pts[40], [28.5, -81.8 + 44 * 0.0009], 'Third Street'),
  ];
  const a = buildRouteFile({ name: 'a', slug: 'a', source: '', points: pts, elements: withJunction });
  const turn = a.maneuvers.find(m => m.kind === 'turn');
  ok('a corner at a junction becomes a turn', !!turn, a.maneuvers.map(m => m.kind).join(','));
  ok('and names the road being joined', turn && /Second Street/.test(turn.text), turn && turn.text);

  // (b) the same corner with no other road -> a bend, not an instruction
  const noJunction = [leg(pts[0], pts[40], 'Lonely Road'), leg(pts[40], pts[80], 'Lonely Road')];
  const b = buildRouteFile({ name: 'b', slug: 'b', source: '', points: pts, elements: noJunction });
  ok('the same corner alone becomes a bend', b.maneuvers.some(m => m.kind === 'bend'),
     b.maneuvers.map(m => m.kind + ':' + m.text).join(' | '));
  ok('a bend is never called a turn', !b.maneuvers.some(m => m.kind === 'turn'));
}

head('5. Wording');
{
  ok('SR spoken in full', speakRoad('SR 33') === 'State Road 33');
  ok('CR spoken in full', speakRoad('CR 455') === 'County Road 455');
  ok('US spoken in full', speakRoad('US 27') === 'U S 27');
  ok('ordinary names left alone', speakRoad('Rockridge Road') === 'Rockridge Road');
  ok('slugs are safe for filenames', slugify('Blue Ridge / Day 1!') === 'blue-ridge-day-1');
  ok('empty name still yields a slug', slugify('') === 'route');

  for (const m of known.maneuvers) {
    if (!m.text || !m.voice) { ok('every committed maneuver has wording', false, JSON.stringify(m)); break; }
  }
  ok('every committed maneuver has wording', known.maneuvers.every(m => m.text && m.voice));
  ok('no maneuver mentions an unnamed road',
     !known.maneuvers.some(m => /~|undefined|null/.test(m.text)),
     known.maneuvers.filter(m => /~|undefined|null/.test(m.text)).map(m => m.text).join(', '));
}

console.log('\n' + (fail ? 'FAILED' : 'ALL PASSED') + ` — ${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
