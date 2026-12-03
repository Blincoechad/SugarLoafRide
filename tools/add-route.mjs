#!/usr/bin/env node
/* Add a calimoto route to the app.
 *
 *   node tools/add-route.mjs https://calimoto.com/calimotour/r-XXXXXXXX
 *   node tools/add-route.mjs <url> --name "Blue Ridge Day" --no-names
 *   node tools/add-route.mjs --points saved-points.json --name "Offline Route"
 *
 * Writes routes/<slug>.json and updates routes/index.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRouteFile, overpassQuery, slugify } from './route-build.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..');
const ROUTES = path.join(APP, 'routes');

const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null; };
const has = (n) => argv.includes(n);
const positional = argv.filter((a, i) =>
  !a.startsWith('--') && (i === 0 || !['--name', '--slug', '--points', '--overpass'].includes(argv[i - 1])));

const OVERPASS = flag('--overpass') || 'https://overpass-api.de/api/interpreter';

function die(msg) { console.error('\n  ' + msg + '\n'); process.exit(1); }
const say = (m) => console.log('  ' + m);

async function getText(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'SugarLoafRide route builder' } });
      if (r.ok) return await r.text();
      if (i === tries - 1) throw new Error('HTTP ' + r.status);
    } catch (e) { if (i === tries - 1) throw e; }
    await new Promise(r => setTimeout(r, 2500));
  }
}

async function fromCalimoto(url) {
  say('reading the calimoto page…');
  const html = await getText(url);
  const m = html.match(/https:\/\/parse-file-storage\.s3\.amazonaws\.com\/parse-files\/[a-z0-9]+_points\.json/i);
  if (!m) die('No route data on that page. Open the link in a browser and check it still works,\n' +
              '  and that it is a public "share" link (calimoto.com/calimotour/r-...).');
  const nm = html.match(/\\"name\\":\\"([^"\\]{1,80})\\"/);
  const cm = html.match(/\\"comment\\":\\"([^"\\]{1,80})\\"/);
  say('fetching the track…');
  const pts = JSON.parse(await getText(m[0])).points;
  if (!Array.isArray(pts) || pts.length < 2) die('The track came back empty.');
  return { points: pts, title: (cm && cm[1]) || (nm && nm[1]) || 'Calimoto route', source: url };
}

async function fetchRoadNames(pts) {
  const q = overpassQuery(pts);
  say(`asking OpenStreetMap for road names (${Math.round(q.length / 1024)} KB query)…`);
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(OVERPASS, {
        method: 'POST', body: 'data=' + encodeURIComponent(q),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded',
                   'User-Agent': 'SugarLoafRide route builder' },
      });
      const t = await r.text();
      if (t.trim().startsWith('{')) { const j = JSON.parse(t); say(`got ${j.elements.length} roads`); return j.elements; }
      say(`  overpass busy (${r.status}); retrying…`);
    } catch (e) { say('  overpass unreachable; retrying…'); }
    await new Promise(r => setTimeout(r, 8000));
  }
  say('could not reach OpenStreetMap — carrying on without road names.');
  return null;
}

(async () => {
  let points, title, source;
  const pf = flag('--points');
  if (pf) {
    const raw = JSON.parse(fs.readFileSync(pf, 'utf8'));
    points = Array.isArray(raw) ? raw : raw.points;
    title = flag('--name') || path.basename(pf, '.json');
    source = 'file: ' + path.basename(pf);
  } else {
    const url = positional[0];
    if (!url) die('Usage: node tools/add-route.mjs <calimoto share link> [--name "Display name"]');
    ({ points, title, source } = await fromCalimoto(url));
  }
  const name = flag('--name') || title;
  const slug = slugify(flag('--slug') || name);

  const elements = has('--no-names') ? null : await fetchRoadNames(points);
  say('working out the turns…');
  const route = buildRouteFile({ name, slug, source, points, elements });

  fs.mkdirSync(ROUTES, { recursive: true });
  const file = `${slug}.json`;
  fs.writeFileSync(path.join(ROUTES, file), JSON.stringify(route));

  const idxPath = path.join(ROUTES, 'index.json');
  let index = [];
  try { index = JSON.parse(fs.readFileSync(idxPath, 'utf8')); } catch {}
  const turns = route.maneuvers.filter(m => m.kind === 'turn' || m.kind === 'uturn').length;
  const entry = { slug, name, file, miles: +(route.totalM / 1609.344).toFixed(1), turns };
  index = index.filter(e => e.slug !== slug).concat([entry]).sort((a, b) => a.name.localeCompare(b.name));
  fs.writeFileSync(idxPath, JSON.stringify(index, null, 2) + '\n');

  console.log('');
  say(`${name}`);
  say(`${entry.miles} miles, ${route.points.length} points, ${route.maneuvers.length} maneuvers (${turns} turns)`);
  say(`written to routes/${file}`);
  if (!elements) say('no road names: prompts will say "Turn left" without naming the road');
  console.log('');
  for (const m of route.maneuvers.slice(0, 8))
    console.log(`     ${(m.d / 1609.344).toFixed(2).padStart(6)} mi  ${m.text}`);
  if (route.maneuvers.length > 8) console.log(`     … and ${route.maneuvers.length - 8} more`);
  console.log('');
})().catch(e => die(e.stack || String(e)));
