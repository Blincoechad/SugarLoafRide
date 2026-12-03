"""Drives the real app in a real browser with a mocked GPS, as a phone would see it."""
import json, math, subprocess, time, sys, os
from playwright.sync_api import sync_playwright

APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'shots')
os.makedirs(OUT, exist_ok=True)

route = json.load(open(f'{APP}/routes/sugarloaf-twisty.json'))
pts = route['points']
R = 6371008.8

def hav(a, b):
    p, q = math.radians(a[0]), math.radians(b[0])
    return 2*R*math.asin(math.sqrt(math.sin(math.radians(b[0]-a[0])/2)**2
          + math.cos(p)*math.cos(q)*math.sin(math.radians(b[1]-a[1])/2)**2))

cum = [0.0]
for i in range(1, len(pts)): cum.append(cum[-1] + hav(pts[i-1], pts[i]))
total = cum[-1]

def at(d):
    d = max(0.0, min(total, d)); lo, hi = 0, len(cum)-1
    while lo < hi-1:
        m = (lo+hi)//2
        if cum[m] <= d: lo = m
        else: hi = m
    t = (d-cum[lo])/((cum[lo+1]-cum[lo]) or 1.0)
    return (pts[lo][0]+(pts[lo+1][0]-pts[lo][0])*t, pts[lo][1]+(pts[lo+1][1]-pts[lo][1])*t)

# a throwaway second route, so the picker has something to pick between
IDX = f'{APP}/routes/index.json'
_orig_idx = open(IDX).read()
_slice = {k: route[k] for k in ('points',)}
_half = route['points'][:220]
_len = sum(hav(_half[i - 1], _half[i]) for i in range(1, len(_half)))
_tmp = {'name': 'Test Short Loop', 'slug': 'test-short-loop', 'source': 'test fixture',
        'totalM': round(_len, 1), 'points': _half,
        'maneuvers': [m for m in route['maneuvers'] if m['d'] < _len - 500] +
                     [{'d': round(_len, 1), 'lat': _half[-1][0], 'lon': _half[-1][1], 'kind': 'finish',
                       'dir': 'finish', 'angle': 0, 'road': '', 'text': 'You have arrived',
                       'voice': 'You have arrived.'}]}
_tmp_mi = round(_len / 1609.344, 1)
json.dump(_tmp, open(f'{APP}/routes/test-short-loop.json', 'w'))
_idx = json.loads(_orig_idx)
_idx.append({'slug': 'test-short-loop', 'name': 'Test Short Loop',
             'file': 'test-short-loop.json', 'miles': _tmp_mi,
             'turns': len([m for m in _tmp['maneuvers'] if m['kind'] in ('turn', 'uturn')])})
json.dump(_idx, open(IDX, 'w'), indent=2)

srv = subprocess.Popen([sys.executable, '-m', 'http.server', '8777', '--bind', '127.0.0.1'],
                       cwd=APP, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1.2)

results = []
def check(name, cond, detail=''):
    results.append((name, bool(cond), detail))
    print(('  PASS  ' if cond else '  FAIL  ') + name + (('\n        ' + str(detail)) if detail and not cond else ''))

try:
    with sync_playwright() as p:
        br = p.chromium.launch(args=['--use-fake-ui-for-media-stream'])
        ctx = br.new_context(
            viewport={'width': 390, 'height': 844},        # iPhone-ish
            device_scale_factor=2, is_mobile=True, has_touch=True,
            permissions=['geolocation'],
            geolocation={'latitude': pts[0][0], 'longitude': pts[0][1], 'accuracy': 8},
            user_agent='Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15')

        # Capture everything the app tries to say, and any JS error.
        ctx.add_init_script("""
          window.__said = []; window.__errs = [];
          window.addEventListener('error', e => window.__errs.push(String(e.message)));
          window.addEventListener('unhandledrejection', e => window.__errs.push('rej: ' + e.reason));
          class U { constructor(t){ this.text=t; } }
          Object.defineProperty(window, 'SpeechSynthesisUtterance',
            { value: U, configurable: true, writable: true });
          Object.defineProperty(window, 'speechSynthesis', {
            configurable: true,
            value: {
              speaking: false, pending: false, paused: false,
              speak(u){ if (u && u.text && String(u.text).trim()) window.__said.push(String(u.text)); },
              cancel(){}, pause(){}, resume(){}, getVoices(){ return []; },
              addEventListener(){}, removeEventListener(){}
            }
          });
        """)
        page = ctx.new_page()
        page.route('**tile.openstreetmap.org/**', lambda r: r.abort())   # no outside network here
        page.on('pageerror', lambda e: print('   PAGE ERROR:', e))
        page.goto('http://127.0.0.1:8777/index.html', wait_until='networkidle')

        print('\n=== A. Start screen ===')
        check('page title loads', 'Sugarloaf' in page.title())
        check('route summary shown from the route index', '94 mi' in page.inner_text('.badge').lower(),
              page.inner_text('.badge'))
        check('location marked available', 'ok' in (page.get_attribute('li[data-k="geo"]', 'class') or ''))
        check('voice marked available', 'ok' in (page.get_attribute('li[data-k="voice"]', 'class') or ''))
        page.screenshot(path=f'{OUT}/1-start.png')

        print('\n=== B. Live ride with mocked GPS ===')
        page.click('#btn-start')
        page.wait_for_timeout(700)
        check('navigation screen opened', page.is_visible('#nav'))
        check('map rendered', page.locator('#map .leaflet-pane').count() > 0)

        # Drive the first 14 km, then jump to the Sugarloaf summit and over the U-turn.
        def drive(d0, d1, step=30, settle=130):
            d = d0
            while d < d1:
                lat, lon = at(d)
                ctx.set_geolocation({'latitude': lat, 'longitude': lon, 'accuracy': 7})
                page.wait_for_timeout(settle)
                d += step

        def said():
            return page.evaluate('window.__said.slice()')

        drive(0, 1200, 40)
        print('        after 1.2km:', page.evaluate('window.__dbg'))
        drive(12400, 15100, 35)
        print('        after 15.1km:', page.evaluate('window.__dbg'))
        said_early = said()
        print('        heard:', ' | '.join(said_early[:6]))
        check('spoke the opening leg', any('Continue for' in s for s in said_early), said_early[:3])
        check('announced the Rockridge bends', any('bend' in s.lower() for s in said_early))
        check('announced Greenpond Road', any('Greenpond' in s for s in said_early))
        page.screenshot(path=f'{OUT}/2-riding.png')

        shown = page.inner_text('#instr')
        dist = page.inner_text('#dist')
        check('turn card shows the next instruction', len(shown) > 4, shown)
        check('turn card shows a distance', any(c.isdigit() for c in dist), dist)
        check('progress bar advanced', float((page.get_attribute('#bar-fill', 'style') or 'width:0%')
              .split('width:')[1].strip(' %;')) > 5)

        print('\n=== C. Sugarloaf summit U-turn ===')
        page.evaluate('window.__said = []')
        drive(80300, 82400, 30)
        print('        at summit:', page.evaluate('window.__dbg'))
        said_sum = said()
        print('        heard:', ' | '.join(said_sum))
        check('announced the U-turn', any('turn around' in s.lower() for s in said_sum), said_sum)
        check('kept tracking after the turnaround',
              any('stay on Sugarloaf' in s for s in said_sum), said_sum[-3:])
        page.screenshot(path=f'{OUT}/3-summit.png')

        print('\n=== D. Leaving the route ===')
        page.evaluate('window.__said = []')
        lat, lon = at(85000)
        # ride off down a curving side road, not a straight diagonal
        detour = []
        for k in range(1, 15):
            a = k / 14.0
            detour.append((lat + 0.0032 * a, lon + 0.0026 * math.sin(a * 2.2)))
        for la, lo in detour:
            ctx.set_geolocation({'latitude': la, 'longitude': lo, 'accuracy': 8})
            page.wait_for_timeout(150)
        said_off = said()
        print('        heard:', ' | '.join(said_off))
        check('warned that we are off route', any('off route' in s.lower() for s in said_off), said_off)
        check('off-route banner visible', page.is_visible('#banner') and
              'Off route' in page.inner_text('#banner'))
        bantxt = page.inner_text('#banner')
        check('banner tells you to follow the line back, with a distance',
              'dashed line' in bantxt and any(u in bantxt for u in ('ft', 'mi')), bantxt)
        dbg = page.evaluate('window.__dbg')
        check('backtrack trail follows the road actually ridden, not a straight hop',
              dbg and dbg.get('trailPts', 0) >= 6 and dbg.get('trailM', 0) > 150,
              f"{dbg.get('trailPts')} points, {dbg.get('trailM')} m")
        check('departure point recorded where the route was left',
              dbg and dbg.get('depart') is not None, dbg.get('depart'))
        check('a dashed trail is drawn on the map',
              page.evaluate("document.querySelectorAll('#map path[stroke-dasharray]').length") > 0)
        marker = page.evaluate("""() => {
            const el = document.querySelector('.me');
            const m = el && el.style.transform.match(/translate3d\\((-?[\\d.]+)px, (-?[\\d.]+)px/);
            return m ? [parseFloat(m[1]), parseFloat(m[2])] : null; }""")
        check('position marker is placed', marker is not None, marker)
        page.screenshot(path=f'{OUT}/4-offroute.png')

        for la, lo in reversed(detour):            # retrace the way we came
            ctx.set_geolocation({'latitude': la, 'longitude': lo, 'accuracy': 8})
            page.wait_for_timeout(150)
        ctx.set_geolocation({'latitude': lat, 'longitude': lon, 'accuracy': 8})
        page.wait_for_timeout(400)
        said_back = page.evaluate('window.__said.slice()')
        check('confirmed back on route', any('back on route' in s.lower() for s in said_back))
        check('banner cleared', not page.is_visible('#banner'))
        check('line back to the route removed once rejoined',
              page.evaluate("document.querySelectorAll('#map path[stroke-dasharray]').length") == 0)

        print('\n=== E. Controls ===')
        page.click('#btn-mute')
        check('mute button toggles label', page.inner_text('#btn-mute') == 'Voice off')
        page.evaluate('window.__said = []')
        page.click('#btn-repeat')
        page.wait_for_timeout(150)
        check('muted really silences voice', page.evaluate('window.__said.length') == 0)
        page.click('#btn-mute')
        page.evaluate('window.__said = []')
        page.click('#btn-repeat')
        page.wait_for_timeout(200)
        check('repeat speaks the current instruction', page.evaluate('window.__said.length') > 0,
              page.evaluate('window.__said.slice()'))

        print('\n=== F. Finish ===')
        page.evaluate('window.__said = []')
        drive(total - 900, total + 30, 30)
        said_fin = said()
        print('        heard:', ' | '.join(said_fin))
        check('announced arrival', any('arrived' in s.lower() for s in said_fin), said_fin)
        page.screenshot(path=f'{OUT}/5-finish.png')

        print('\n=== G. Offline and errors ===')
        errs = page.evaluate('window.__errs.slice()')
        check('no JavaScript errors during the whole ride', len(errs) == 0, errs)

        page2 = ctx.new_page()
        page2.goto('http://127.0.0.1:8777/index.html', wait_until='networkidle')
        page2.wait_for_timeout(1500)
        sw = page2.evaluate("navigator.serviceWorker ? navigator.serviceWorker.controller !== null : false")
        print(f'        (service worker active over http: {sw}; it needs https or localhost)')

        page.click('#btn-stop')
        page.wait_for_timeout(300)
        check('stop returns to the start screen', page.is_visible('#splash'))

        print('\n=== H. Practice mode ===')
        page.evaluate('window.__said = []')
        page.click('#btn-demo')
        page.wait_for_timeout(4200)
        check('practice run produces prompts without GPS',
              page.evaluate('window.__said.length') > 0, page.evaluate('window.__said.slice()'))
        check('skip-ahead control appears in practice mode', page.is_visible('#btn-skip'))
        page.screenshot(path=f'{OUT}/6-practice.png')

        print('\n=== I. Stopping and picking it back up ===')
        # leave practice mode first
        if page.is_visible('#btn-stop'):
            page.click('#btn-stop')
            page.wait_for_timeout(400)
        # ride a stretch of CR 561 (a road the route uses only once), then stop
        page.evaluate("localStorage.clear()")
        ctx.set_geolocation({'latitude': at(96000)[0], 'longitude': at(96000)[1], 'accuracy': 8})
        page.click('#btn-start')
        page.wait_for_timeout(500)
        drive(96000, 96900, 30)
        mid = page.evaluate('window.__dbg')
        page.click('#btn-stop')
        page.wait_for_timeout(300)
        saved = page.evaluate("JSON.parse(localStorage.getItem('sugarloaf-progress-v1:sugarloaf-twisty') || 'null')")
        # saves are throttled to one every 5 s, so it lands somewhere on the stretch
        # just ridden rather than exactly at the last fix
        check('progress saved while riding',
              saved and 95600 <= saved['d'] <= (mid['d'] + 400),
              f"saved {round(saved['d']) if saved else None}, ride reached {round(mid['d']) if mid else None}")

        page.reload(wait_until='networkidle')
        page.wait_for_timeout(600)
        label = page.inner_text('#btn-start')
        check('start screen offers to resume', 'Resume at mile' in label, label)
        check('start-over option offered', page.inner_text('#btn-resume').lower() == 'start over')

        page.click('#btn-start')
        page.wait_for_timeout(500)
        lat, lon = at(96900)
        for k in range(4):
            ctx.set_geolocation({'latitude': lat, 'longitude': lon, 'accuracy': 8})
            page.wait_for_timeout(200)
        back = page.evaluate('window.__dbg')
        check('resumes at the same mile, not the start',
              back and abs(back['d'] - 96900) < 500, f"resumed at {back}")
        page.click('#btn-stop'); page.wait_for_timeout(250)

        # the hard case: parked on Rockridge Road on the way home, which the route
        # also rides outbound at mile 8
        page.evaluate("localStorage.setItem('sugarloaf-progress-v1:sugarloaf-twisty', JSON.stringify({d:137900,t:Date.now()}))")
        page.reload(wait_until='networkidle')
        page.wait_for_timeout(600)
        check('offers to resume on the homeward leg', 'Resume at mile 85' in page.inner_text('#btn-start'),
              page.inner_text('#btn-start'))
        lat, lon = at(137900)
        ctx.set_geolocation({'latitude': lat, 'longitude': lon, 'accuracy': 8})
        page.click('#btn-start')
        page.wait_for_timeout(1200)
        d2 = page.evaluate('window.__dbg')
        check('resumes on the homeward leg, not the outbound one at mile 8',
              d2 and abs(d2['d'] - 137900) < 600, f"resumed at mile {round(d2['d']/1609.344,1) if d2 else None}")
        check('next instruction belongs to the end of the ride',
              'bend' in page.inner_text('#instr').lower() or 'arriv' in page.inner_text('#instr').lower(),
              page.inner_text('#instr'))
        page.screenshot(path=f'{OUT}/7-resume.png')
        page.click('#btn-stop'); page.wait_for_timeout(250)
        page.evaluate("localStorage.clear()")

        print('\n=== J. More than one route ===')
        page.evaluate("localStorage.clear()")
        page.reload(wait_until='networkidle')
        page.wait_for_timeout(700)
        check('route picker appears when there is more than one route',
              page.is_visible('#picker'))
        names = page.evaluate("[...document.querySelectorAll('.route .nm')].map(e=>e.textContent)")
        check('both routes listed', 'Sugarloaf Twisty' in names and 'Test Short Loop' in names, names)
        check('one route is selected',
              page.evaluate("document.querySelectorAll('.route[aria-pressed=\"true\"]').length") == 1)

        page.click('.route[data-slug="test-short-loop"]')
        page.wait_for_timeout(500)
        check('switching route updates the heading', page.inner_text('h1') == 'Test Short Loop',
              page.inner_text('h1'))
        check('switching route updates the distance badge',
              f'{round(_tmp_mi)} MI' in page.inner_text('.badge').upper(), page.inner_text('.badge'))

        # progress is kept per route, so one ride does not resume into another
        page.evaluate("localStorage.setItem('sugarloaf-progress-v1:sugarloaf-twisty', JSON.stringify({d:60000,t:Date.now()}))")
        page.reload(wait_until='networkidle')
        page.wait_for_timeout(700)
        check('the other route remembers it is selected', page.inner_text('h1') == 'Test Short Loop')
        check('no stray resume from the other route\'s progress',
              'Resume' not in page.inner_text('#btn-start'), page.inner_text('#btn-start'))
        page.click('.route[data-slug="sugarloaf-twisty"]')
        page.wait_for_timeout(500)
        check('switching back offers that route\'s own resume',
              'Resume at mile 37' in page.inner_text('#btn-start'), page.inner_text('#btn-start'))
        page.screenshot(path=f'{OUT}/8-routes.png')
        page.evaluate("localStorage.clear()")

        br.close()
finally:
    srv.terminate()
    open(IDX, 'w').write(_orig_idx)
    try: os.remove(f'{APP}/routes/test-short-loop.json')
    except OSError: pass

bad = [r for r in results if not r[1]]
print('\n' + ('ALL PASSED' if not bad else 'FAILED') +
      f' — {len(results)-len(bad)} passed, {len(bad)} failed')
sys.exit(1 if bad else 0)
