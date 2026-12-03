# Sugarloaf Twisty — Ride Nav

A phone web app (PWA) that gives spoken turn-by-turn directions along one fixed
motorcycle route: the 94-mile Sugarloaf Twisty loop out of Lakeland, Florida,
converted from a calimoto ride.

Unlike the Google Maps workaround of splitting the ride into four separate
routes, this follows the whole loop in one go — including the out-and-back
up Sugarloaf Mountain, which normal routers refuse to reproduce.

## What it does

- Follows your GPS position along a fixed route and works out how far you are along it
- Speaks each turn three times, through a Bluetooth helmet headset. The prompts are
  timed, not spaced: roughly 30, 13 and 3 seconds before the junction, so a rider at
  85 gets the same warning as one pottering at 35
- Warns you when you leave the route, repeats every 30 s while you are still moving,
  and tells you when you are back on. It does not reroute: it follows one fixed route
  and shows you where it is
- Shows the next turn in large type, the one after it, speed, distance left and ETA
- Keeps the screen awake while navigating
- Works offline once the app and map tiles are cached
- Remembers how far you got, so stopping for fuel and closing the app resumes where
  you left off instead of restarting the loop
- Has a practice mode that replays the ride at 6× speed with no GPS, so you can hear the prompts at home

## Adding another route

One command. Copy a share link from the calimoto app and run:

```bash
node tools/add-route.mjs https://calimoto.com/calimotour/r-XXXXXXXX
```

It reads the track off the share page, simplifies it, asks OpenStreetMap for the
road names along it, works out the turns, and writes `routes/<slug>.json` plus an
entry in `routes/index.json`. Commit those two files and the route appears in the
picker on the start screen with every feature the first one has: voice prompts,
off-route trail, resume, offline.

```bash
node tools/add-route.mjs <url> --name "Blue Ridge Day"   # your own label
node tools/add-route.mjs <url> --no-names                # skip OpenStreetMap
node tools/add-route.mjs --points saved.json --name "X"  # from a saved track
```

Nothing in the app is specific to one route. The engine, the prompts, the map and
the tests all read whatever is in `routes/`.

The builder was checked by running it against the live calimoto link and
OpenStreetMap and diffing the result against the route file that had been produced
by hand: **35 maneuvers against 35, no difference in any instruction or
classification**, positions within 30 m, total length within 1 m. That comparison
found one real bug — the Overpass query was built from the simplified route's
vertices, so roads joining in the middle of a long straight were never fetched and
the junction with CR 561 was mistaken for a bend. It samples by distance now.

## Running it

It needs to be served over HTTPS (or `localhost`) — browsers refuse GPS otherwise.

**GitHub Pages**

1. Create a repo and copy this folder's contents into it.
2. Settings → Pages → Source: `main`, folder `/ (root)`.
3. Open the published `https://<user>.github.io/<repo>/` on your phone.

**Locally**

```bash
cd sugarloaf-nav
python3 -m http.server 8000
# then open http://localhost:8000
```

## Before a ride

1. Open the page, tap **Before you ride → Save map for offline** while you have signal.
2. Add it to your home screen (iPhone: Share → Add to Home Screen) so it opens full screen.
3. Pair your helmet headset *before* tapping Start.
4. Mount the phone, plug in power, and leave the screen on — if the phone locks,
   iOS and Android stop giving the browser GPS and the prompts stop.

## Files

| File | What it is |
| --- | --- |
| `index.html` | Markup for the start screen and the navigation screen |
| `app.css` | Styling, dark theme, large touch targets |
| `app.js` | GPS handling, voice, Leaflet map, wake lock, offline tiles, practice mode |
| `nav-engine.js` | The route-following logic. No DOM, no browser APIs — pure and testable |
| `routes/index.json` | the routes on offer, shown in the picker |
| `routes/*.json` | one file per route: points plus maneuvers with spoken instructions |
| `tools/add-route.mjs` | command line: calimoto link in, route file out |
| `tools/route-build.mjs` | the geometry and wording behind it, kept testable |
| `sw.js` | Service worker: app cached first, map tiles cached as seen |
| `manifest.webmanifest` | Makes it installable to the home screen |
| `vendor/` | Leaflet 1.9.4, bundled so the app works with no network |

## How the route following works

`nav-engine.js` keeps one number: how far along the route you are, in metres.
Each GPS fix is projected onto the route line, searching only a window from 80 m
behind to 700 m ahead of where you were. That window is what makes the Sugarloaf
out-and-back work — the road up and the road down are the same tarmac, so a plain
nearest-point search would snap you onto the wrong leg and the app would think you
had already come down.

Three further rules keep it honest:

- Going backwards is penalised, so GPS wander cannot make you appear to reverse.
- Facing the wrong way along a segment is penalised, which separates the two legs
  of an out-and-back when your heading is known.
- The app only re-locates you elsewhere on the route after several bad fixes in a
  row *and* only onto a point you are genuinely sitting on (within 25 m). Without
  that, one wild fix near the homeward leg of Rockridge Road would teleport you
  85 miles down the route — this really happened during testing.

## Tests

```bash
node tests/run.mjs        # 33 checks on the engine, with simulated rides
python3 tests/browser.py  # 26 checks driving the real app in a real browser
node tests/builder.mjs    # 23 checks on the route builder, no network needed
node tests/speed.mjs      # warning times at 55-100 mph and 1 or 0.5 GPS fixes a second
```

The engine tests ride the whole route at 1 Hz with GPS noise, crawl through the
summit U-turn, miss a turn and come back, start cold from four different points,
and survive 14 m noise with 35% of fixes dropped. The browser tests run the actual
page in Chromium with a mocked GPS and assert on what the app would have spoken.

## Going off course

Measured by riding the cases, not assumed:

| What you do | What the app does |
| --- | --- |
| Miss a turn and carry straight on | "Off route. Make a U-turn when it is safe." about 6 s / 130 m past the turn |
| Stay off it | Repeats every 30 s with the distance back, but only while you are moving |
| Turn round and come back | "Back on route", then the turn you missed is announced again |
| Detour round a closure and rejoin further along | Picks you up at the point you rejoined and carries on from there |
| Pull into a gas station 250 m off | Warns once, then stays quiet while you are parked |
| Lose accuracy under trees (45 m) | No false warnings — the threshold follows the quality of the fix |

### Getting back on

The moment you go off route:

- your marker switches from the tidied position on the line to where you actually are;
- a dashed red line traces **the road you just rode**, from you back to the exact spot
  you left the route, marked with a red dot;
- the banner reads "Off route — follow the dashed line back, 0.6 mi".

The line is your own breadcrumb trail, not a straight line to the nearest tarmac. A
straight line can cross a lake; the road you just came down cannot. Turn round, follow
it, and it shortens as you retrace it.

Rejoining at the departure point picks the ride up exactly where it stopped — and
because the prompts are re-armed on rejoining, a junction you overshot is called out
again as you reach it, rather than passing in silence because it was announced once
already.

It is still not a router: there is no "turn left in 200 feet to rejoin". If you would
rather carry on and rejoin further along, that works too — the app picks you up
wherever you meet the route again.

## Stopping and resuming

The app saves your mile-marker to `localStorage` every five seconds and offers
**Resume at mile X** when you reopen it within twelve hours. That is not only a
convenience. This route rides Rockridge Road, Greenpond Road and Sugarloaf Mountain
Road twice, in opposite directions, so a phone standing still at the kerb on the way
home sits on tarmac the route also covers at mile 8. Position alone cannot tell the
two apart. Three things resolve it, in order:

1. the saved mile-marker, which picks the nearer leg;
2. your heading, once you are moving, which rules out the leg running the other way;
3. the search window, which is sized by how far the bike could have travelled since
   the last fix — so standing still, the road half a mile on is not a candidate.

The window is near-symmetric for the same reason. Clamping only backward movement
biases every noisy fix forward, and five minutes parked is enough for that to walk
the position onto the far leg on its own.

## Speed

`tests/speed.mjs` rides the whole loop at 55, 70, 80, 90 and 100 mph, with GPS
updating once a second and again only once every two seconds, and reports how much
warning each turn got. Every turn is announced at every speed tested — nothing is
skipped, because the at-the-turn window widens with however far the last fix jumped.

Because the prompt distances scale with speed, the set-up call lands about 13 seconds
before the junction whether you are doing 55 or 100. Fixed distances do not behave
that way: at a flat 250 m the same call shrinks from 10 seconds to 5 as you speed up,
which is the wrong way round.

## Credits

Route from calimoto. Map data © OpenStreetMap contributors. Road names for the
spoken instructions come from OpenStreetMap via the Overpass API. Map rendering
by Leaflet.
