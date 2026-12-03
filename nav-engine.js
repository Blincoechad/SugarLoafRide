/* nav-engine.js — route following logic. No DOM, no browser APIs.
   Works in the browser and in Node, so the same code the app runs is the code the tests run. */

const R = 6371008.8;
const RAD = Math.PI / 180;

export function haversine(a, b) {
  const p = a[0] * RAD, q = b[0] * RAD;
  const dp = (b[0] - a[0]) * RAD, dl = (b[1] - a[1]) * RAD;
  const x = Math.sin(dp / 2) ** 2 + Math.cos(p) * Math.cos(q) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}

export function bearing(a, b) {
  const l1 = a[0] * RAD, l2 = b[0] * RAD, dl = (b[1] - a[1]) * RAD;
  const y = Math.sin(dl) * Math.cos(l2);
  const x = Math.cos(l1) * Math.sin(l2) - Math.sin(l1) * Math.cos(l2) * Math.cos(dl);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

export function angleDiff(a, b) {
  return Math.abs(((a - b + 540) % 360) - 180);
}

/* Local metres-per-degree, good enough over a 50 km area and much faster than
   haversine inside the per-fix snapping loop. */
function scales(lat) {
  return { kx: 111320 * Math.cos(lat * RAD), ky: 110540 };
}

/** Adds cumulative distances and a few lookup helpers to raw route.json. */
export function buildRoute(raw) {
  const pts = raw.points;
  const cum = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) cum[i] = cum[i - 1] + haversine(pts[i - 1], pts[i]);
  const total = cum[cum.length - 1];
  const segBrg = new Float64Array(Math.max(0, pts.length - 1));
  for (let i = 0; i < pts.length - 1; i++) segBrg[i] = bearing(pts[i], pts[i + 1]);
  const mans = (raw.maneuvers || []).slice().sort((a, b) => a.d - b.d);
  return { ...raw, points: pts, cum, total, segBrg, maneuvers: mans, ...scales(pts[0][0]) };
}

/** Index of the last point at or before distance d. */
export function segIndexAt(route, d) {
  const cum = route.cum;
  let lo = 0, hi = cum.length - 1;
  if (d <= 0) return 0;
  if (d >= route.total) return cum.length - 2;
  while (lo < hi - 1) {
    const m = (lo + hi) >> 1;
    if (cum[m] <= d) lo = m; else hi = m;
  }
  return lo;
}

/** Point on the route at distance d. */
export function pointAt(route, d) {
  const i = segIndexAt(route, Math.max(0, Math.min(route.total, d)));
  const p = route.points[i], q = route.points[i + 1];
  const seg = route.cum[i + 1] - route.cum[i] || 1;
  const t = (d - route.cum[i]) / seg;
  return [p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t];
}

/* Perpendicular distance from p to segment a→b, plus how far along the segment
   the foot of that perpendicular falls. */
function project(p, a, b, kx, ky) {
  const px = (p[1] - a[1]) * kx, py = (p[0] - a[0]) * ky;
  const bx = (b[1] - a[1]) * kx, by = (b[0] - a[0]) * ky;
  const L2 = bx * bx + by * by;
  let t = L2 ? (px * bx + py * by) / L2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const dx = px - t * bx, dy = py - t * by;
  return { dist: Math.hypot(dx, dy), t, segLen: Math.sqrt(L2) };
}

export const DEFAULTS = {
  windowBack: 80,        // m of route behind us that we will still snap to
  windowFwdMin: 30,      // m ahead, floor when the speed is known
  windowFwdBlind: 150,   // m ahead, floor when the device reports no speed
  windowFwdMax: 3000,    // m ahead, ceiling
  speedSlack: 15,        // m/s of headroom over the reported speed
  maxSpeedMps: 50,       // 112 mph — the blind-case assumption
  backwardCost: 0.6,     // penalty per metre of backward movement
  wrongWayCost: 45,      // penalty for facing against the route
  offRouteDist: 50,      // m of cross-track that counts as "off"
  offRouteFixes: 5,      // consecutive bad fixes before we say so
  rejoinDist: 25,        // m of cross-track that counts as back on
  rejoinFixes: 3,
  tieM: 25,              // cold-start candidates this close count as a tie
  maxBackStep: 10,       // m the snapped position may slip back in one fix
  // Prompt distances are floors. What actually decides them is time-to-turn, so a
  // rider at 85 gets the same seconds of warning as one pottering at 35.
  farM: 800,             // ≈ half a mile
  nearM: 250,
  nowM: 60,
  farSec: 30,            // seconds of warning for the first call
  nearSec: 14,           //   "" the set-up call — brake and pick your line
  nowSec: 3,             //   "" the call at the junction
  chainM: 400,           // announce the next-but-one if it is this close
  chainSec: 12,          //   "" or this many seconds, whichever is further
  longLegM: 4000,        // "continue for N miles" when a leg is at least this long
  arriveM: 40,
  speakBends: true,
  movingMps: 2,          // below this we treat the bike as stopped
  resumeFrom: null,      // mile-marker hint (metres) from a previous session, if any
};

const M_PER_MI = 1609.344;
const FT_PER_M = 3.28084;

function milesWord(m) {
  const mi = m / M_PER_MI;
  if (mi >= 10) return Math.round(mi) + ' miles';
  const r = Math.round(mi * 10) / 10;
  if (r === 1) return '1 mile';
  if (r % 1 === 0) return r + ' miles';
  return r + ' miles';
}

export function distancePhrase(m) {
  if (m >= 0.25 * M_PER_MI) return milesWord(m);
  const ft = m * FT_PER_M;
  const r = ft >= 300 ? Math.round(ft / 100) * 100 : Math.round(ft / 50) * 50;
  return Math.max(50, r) + ' feet';
}

export function distanceLabel(m) {
  if (m >= 0.19 * M_PER_MI) return (m / M_PER_MI).toFixed(1) + ' mi';
  return Math.max(0, Math.round(m * FT_PER_M / 10) * 10) + ' ft';
}

export class Navigator {
  constructor(route, opts = {}) {
    this.route = route;
    this.o = { ...DEFAULTS, ...opts };
    this.reset();
  }

  reset() {
    this.d = null;              // distance along route, metres
    this.lastFixT = null;
    this.badFixes = 0;
    this.goodFixes = 0;
    this.offRoute = false;
    this.lastOffAnnounce = 0;
    this.fired = new Map();     // maneuver index -> Set of fired prompt ids
    this.curIdx = -1;           // index of the maneuver we are currently heading to
    this.passedIdx = 0;         // maneuvers before this one are done with
    this._lastD = null;         // previous fix's distance, to size the at-the-turn window
    this.speedAvg = null;       // smoothed speed, m/s, for timing the prompts
    this._lastT = null;         // time of the previous fix, to bound the search window
    this.arrived = false;
    this.crossTrack = 0;
    this.speed = 0;
    this.nearestD = null;       // closest point on the route, even while off it
  }

  /* After an excursion off the route, re-arm the prompts for everything still ahead.
     A rider who overshot a junction and backtracked to it has already "had" that
     prompt, and would otherwise arrive back at the turn to silence. */
  _rearm() {
    this.curIdx = -1;
    this._pendingLeg = null;
    const mans = this.route.maneuvers;
    for (const i of [...this.fired.keys()]) {
      if (mans[i] && mans[i].d > this.d - 15) this.fired.delete(i);
    }
  }

  _firedSet(i) {
    let s = this.fired.get(i);
    if (!s) { s = new Set(); this.fired.set(i, s); }
    return s;
  }

  /* Best match for pos over a range of route distances. Returns null if the range is empty.
     This route passes the same tarmac twice — it is a loop, and Sugarloaf is an
     out-and-back — so a position can match two places equally well. `prefer` breaks
     those ties: 'earliest' for a cold start (at the start line that means the start,
     not the finish), or a number to stay nearest the position we already had. */
  _search(pos, fromD, toD, lastD, heading, speed, prefer = null) {
    const rt = this.route, pts = rt.points, cum = rt.cum;
    const kx = rt.kx, ky = rt.ky;
    const i0 = segIndexAt(rt, Math.max(0, fromD));
    const i1 = segIndexAt(rt, Math.min(rt.total, toD));
    let best = null;
    const all = prefer != null ? [] : null;
    for (let i = i0; i <= i1; i++) {
      const pr = project(pos, pts[i], pts[i + 1], kx, ky);
      const dAt = cum[i] + pr.t * pr.segLen;
      let cost = pr.dist;
      if (lastD != null && dAt < lastD) cost += (lastD - dAt) * this.o.backwardCost;
      if (heading != null && speed != null && speed > 3) {
        if (angleDiff(heading, rt.segBrg[i]) > 100) cost += this.o.wrongWayCost;
      }
      const cand = { cost, d: dAt, dist: pr.dist, seg: i };
      if (all) all.push(cand);
      if (!best || cost < best.cost) best = cand;
    }
    if (all && best) {
      const tie = best.cost + this.o.tieM;
      const score = prefer === 'earliest' ? (c) => c.d : (c) => Math.abs(c.d - prefer);
      for (const c of all) if (c.cost <= tie && score(c) < score(best)) best = c;
    }
    return best;
  }

  /**
   * Feed one GPS fix.
   * fix: {lat, lon, accuracy?, speed?, heading?, t?}  (speed m/s, heading degrees, t ms)
   * Returns a state object including any voice events produced by this fix.
   */
  update(fix) {
    const rt = this.route, o = this.o;
    const pos = [fix.lat, fix.lon];
    const t = fix.t == null ? Date.now() : fix.t;
    const heading = (fix.heading == null || Number.isNaN(fix.heading)) ? null : fix.heading;
    const speed = (fix.speed == null || Number.isNaN(fix.speed)) ? null : fix.speed;
    if (speed != null) {
      this.speed = speed;
      this.speedAvg = this.speedAvg == null ? speed : this.speedAvg * 0.7 + speed * 0.3;
    }
    const events = [];
    const dt = this._lastT == null ? 1 : Math.max(0.2, Math.min(120, (t - this._lastT) / 1000));

    let match, relocated = false;
    if (this.d == null) {
      // First fix of the session. If we know roughly where this rider got to last
      // time, use that to choose between legs that sit on the same tarmac; otherwise
      // assume the start. A rider already moving is sorted out by heading instead.
      const pref = (o.resumeFrom != null && Number.isFinite(o.resumeFrom)) ? o.resumeFrom : 'earliest';
      match = this._search(pos, 0, rt.total, null, heading, speed, pref);
    } else {
      // How far to look is set by how far the bike could have got since the last fix.
      // Standing still, the road 700 m on is not a candidate — which matters where the
      // route doubles back a metre from itself, as it does up Sugarloaf and along the
      // Old State Road 50 frontage. The window is near-symmetric so that noise has no
      // preferred direction to creep in.
      const vNow = speed != null ? speed : this.speedAvg;
      const fwd = vNow == null
        ? Math.min(o.windowFwdMax, Math.max(o.windowFwdBlind, dt * o.maxSpeedMps))
        : Math.min(o.windowFwdMax, Math.max(o.windowFwdMin, dt * (vNow + o.speedSlack)));
      const back = Math.min(o.windowBack, Math.max(20, fwd));
      // Prefer the candidate nearest where we already were. After a long gap the
      // window is necessarily wide, and on a road the route rides twice both legs
      // match equally well — nearest-to-last is the only sane way to choose.
      match = this._search(pos, this.d - back, this.d + fwd, this.d, heading, speed, this.d);
      // Lost the thread for several fixes running? Only then look along the whole route,
      // and prefer a match near where we already were — a one-off bad fix must never
      // teleport us to the matching stretch of road on the way home.
      if (match && match.dist > o.offRouteDist && this.badFixes + 1 >= o.offRouteFixes) {
        const g = this._search(pos, 0, rt.total, null, heading, speed, this.d);
        // Relocate only when we are genuinely standing on another part of the route.
        // Merely "closer than where we thought" is how a rider who missed a turn gets
        // silently teleported across the map instead of being told to turn back.
        if (g && g.dist < Math.min(o.rejoinDist, match.dist - 20)) { match = g; relocated = true; }
      }
    }
    if (!match) return this._state(events, t);

    this.crossTrack = match.dist;
    this.nearestD = match.d;    // tracked even when we refuse to move onto it

    // A phone reporting 60 m accuracy under trees should not be called off-route for
    // being 55 m from the line, so the tolerance follows the quality of the fix.
    const acc = (fix.accuracy == null || Number.isNaN(fix.accuracy)) ? 0 : fix.accuracy;
    const tol = Math.max(o.offRouteDist, acc * 1.5);
    const rejoinTol = Math.max(o.rejoinDist, acc);

    if (match.dist > tol) {
      this.badFixes++; this.goodFixes = 0;
      if (!this.offRoute && this.badFixes >= o.offRouteFixes) {
        this.offRoute = true;
        this.lastOffAnnounce = t;
        events.push({ id: 'off', priority: 2, text: 'Off route. Make a U-turn when it is safe.' });
      } else if (this.offRoute && t - this.lastOffAnnounce > 30000
                 && (this.speedAvg == null || this.speedAvg > o.movingMps)) {
        // Only nag a rider who is actually moving. Someone parked at a gas station
        // 200 m off the route knows perfectly well where they are.
        this.lastOffAnnounce = t;
        events.push({ id: 'off-again', priority: 1,
          text: 'Still off route. The route is ' + distancePhrase(match.dist) + ' away.' });
      }
    } else {
      this.badFixes = 0; this.goodFixes++;
      if (this.offRoute && match.dist < rejoinTol && this.goodFixes >= o.rejoinFixes) {
        this.offRoute = false;
        this.d = Math.min(this.d, match.d);   // rejoined behind where we left: rewind
        this._rearm();
        events.push({ id: 'on', priority: 2, text: 'Back on route.' });
      }
    }

    // Only advance along the route while we are actually on it. Allow a little
    // backward correction for GPS wander, but never enough to look like reversing.
    if (this.d == null) this.d = match.d;
    else if (relocated) {
      // Genuinely somewhere else on the route: start the maneuver list again from here.
      if (Math.abs(match.d - this.d) > 300) {
        this.passedIdx = 0; this.curIdx = -1; this._lastD = null;
        this.fired.clear(); this._pendingLeg = null;
      }
      this.d = match.d;
      this.badFixes = 0;
      if (this.offRoute) {
        this.offRoute = false;
        this._rearm();
        events.push({ id: 'on', priority: 2, text: 'Back on route.' });
      }
    }
    // A fix we do not believe moves nothing. Holding position beats being dragged to
    // the edge of the search window by one bad reading.
    else if (!this.offRoute && match.dist <= tol) {
      // Nor do we creep. Where the route doubles back on itself the far leg is only a
      // metre away in space but half a mile away along the route, and a long wait at a
      // gas station is thousands of chances for noise to ratchet onto it. If a match
      // is further ahead than the bike could have travelled, ignore it and hold.
      this.d = Math.max(match.d, this.d - o.maxBackStep);
    }

    this._lastT = t;
    this._prompts(events, t);
    return this._state(events, t);
  }

  /* Monotonic: once a maneuver is behind us it stays behind us, so a metre or two
     of GPS slip can never make the app re-announce a turn already taken. */
  _nextIndex() {
    const mans = this.route.maneuvers;
    let i = this.passedIdx;
    while (i < mans.length && mans[i].d <= this.d - 15) i++;
    this.passedIdx = i;
    return i < mans.length ? i : -1;
  }

  _prompts(events, t) {
    if (this.offRoute || this.d == null) return;
    const rt = this.route, o = this.o, mans = rt.maneuvers;
    const idx = this._nextIndex();
    if (idx < 0) return;
    const man = mans[idx];
    const dist = man.d - this.d;

    // A bend is a heads-up and gets one prompt, early. A name change gets one, at the
    // junction. A real turn gets the full three.
    const quietKind = man.kind === 'bend' || man.kind === 'continue';
    const wantsFar  = !quietKind;
    const wantsNear = man.kind !== 'continue';
    const wantsNow  = man.kind !== 'bend';
    const lastId    = wantsNow ? 'now' : 'near';

    const v = this.speedAvg || 0;
    const farM  = Math.max(o.farM,  v * o.farSec);
    const nearM = Math.max(o.nearM, v * o.nearSec);

    // Moving on to a new maneuver: drop any early prompt we are already too close to
    // use — but never the maneuver's last prompt, or it would pass in silence.
    if (idx !== this.curIdx) {
      this.curIdx = idx;
      const s = this._firedSet(idx);
      if (dist < farM * 0.9 && lastId !== 'far') s.add('far');
      if (dist < nearM * 0.9 && lastId !== 'near') s.add('near');
      // Long quiet leg ahead? Say so once, shortly after the previous maneuver.
      // The road named is the one we are riding now, not the one we turn onto next.
      const prevD = idx > 0 ? mans[idx - 1].d : 0;
      const onRoad = idx > 0 ? mans[idx - 1].road : man.road;
      if (man.d - prevD >= o.longLegM && man.kind !== 'finish') {
        this._pendingLeg = { idx, road: onRoad, at: prevD + 150, legTo: man.d };
      }
    }

    if (this._pendingLeg && this._pendingLeg.idx === idx && this.d >= this._pendingLeg.at) {
      const road = this._pendingLeg.road;
      const left = this._pendingLeg.legTo - this.d;
      this._pendingLeg = null;
      // Only worth saying on a stretch that is still long. Re-arming after an
      // excursion must not produce "continue for 50 feet".
      if (left >= o.longLegM * 0.4) {
        events.push({ id: 'leg', priority: 0,
          text: 'Continue for ' + distancePhrase(left) + (road ? ' on ' + speakRoad(road) : '') + '.' });
      }
    }

    const s = this._firedSet(idx);
    if (man.kind === 'bend' && !o.speakBends) return;

    if (man.kind === 'finish') {
      if (!s.has('far') && dist <= farM) { s.add('far'); events.push({ id: 'fin-far', priority: 1, text: 'The finish is ' + distancePhrase(dist) + ' ahead.' }); }
      if (!s.has('now') && dist <= o.arriveM) { s.add('now'); this.arrived = true; events.push({ id: 'fin', priority: 2, text: man.voice }); }
      return;
    }

    // Tack the next maneuver onto whichever prompt is the last one for this maneuver.
    const chain = () => {
      const nxt = mans[idx + 1];
      return (nxt && nxt.kind !== 'finish' && nxt.d - man.d <= Math.max(o.chainM, v * o.chainSec))
        ? ' Then ' + lower(nxt.voice) + '.' : '';
    };

    // If fixes are coming far apart (poor signal, tunnel, slow update), widen the
    // at-the-turn window so a single long jump cannot skip the prompt entirely.
    const jump = this._lastD == null ? 0 : Math.max(0, this.d - this._lastD);
    this._lastD = this.d;
    const nowM = Math.max(o.nowM, v * o.nowSec, jump * 1.3);

    if (wantsFar && !s.has('far') && dist <= farM) {
      s.add('far');
      events.push({ id: 'far', priority: 1,
        text: 'In ' + distancePhrase(dist) + ', ' + lower(man.voice) + '.' });
    }
    if (wantsNear && !s.has('near') && dist <= Math.max(nearM, nowM)) {
      s.add('near');
      events.push({ id: 'near', priority: 1,
        text: 'In ' + distancePhrase(dist) + ', ' + lower(man.voice) + '.' + (lastId === 'near' ? chain() : '') });
    }
    if (wantsNow && !s.has('now') && dist <= nowM) {
      s.add('now');
      events.push({ id: 'now', priority: 2,
        text: man.voice + (man.kind === 'continue' ? '.' : ' now.') + chain() });
    }
  }

  _state(events, t) {
    const rt = this.route;
    const idx = this.d == null ? -1 : this._nextIndex();
    const man = idx >= 0 ? rt.maneuvers[idx] : null;
    return {
      d: this.d,
      snapped: this.d == null ? null : pointAt(rt, this.d),
      nearest: this.nearestD == null ? null : pointAt(rt, this.nearestD),
      crossTrack: this.crossTrack,
      offRoute: this.offRoute,
      arrived: this.arrived,
      remainingM: this.d == null ? rt.total : Math.max(0, rt.total - this.d),
      progress: this.d == null ? 0 : Math.min(1, this.d / rt.total),
      next: man,
      nextIndex: idx,
      distToNext: man ? Math.max(0, man.d - this.d) : null,
      following: idx >= 0 ? rt.maneuvers[idx + 1] || null : null,
      speed: this.speed,
      events,
      t,
    };
  }
}

function lower(s) { return s ? s.charAt(0).toLowerCase() + s.slice(1) : s; }

export function speakRoad(n) {
  if (!n) return '';
  if (n.startsWith('SR ')) return 'State Road ' + n.slice(3);
  if (n.startsWith('CR Old ')) return 'County Road Old ' + n.slice(7);
  if (n.startsWith('CR ')) return 'County Road ' + n.slice(3);
  if (n.startsWith('US ')) return 'U S ' + n.slice(3);
  return n;
}
