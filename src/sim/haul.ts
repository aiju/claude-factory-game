// Haulers and the dispatcher. Everything that moves does so because of a
// request: inputs below target ask, outputs and the hub offer.

import { BUILDINGS } from '../data/buildings';
import type { ItemId } from '../data/items';
import { RECIPES } from '../data/recipes';
import { DISPATCH, DRIVE, HAULER, NAV, PARKING, TICK_RATE, ZONES } from '../data/tunables';
import { dockLanes, dockPoint } from './build';
import type { CommandResult } from './commands';
import { angleDiff, toWorld } from './geom';
import { buildTraffic, drive, forward, stampStanding, standingAhead } from './drive';
import { linkDrawn, linkFed } from './links';
import { blockedAt, findPath, lineClear, roundCorners, type NavGrid } from './nav';
import { pruneOutputs } from './prod';
import type { Building, Hauler, Job, Slot } from './types';
import { admit, entryEnds, entryS, queueAt, queueSlot, trackPoint, trackS, trackSpan, updateZone, zones, type InZone, type Zone } from './zones';
import type { Sim } from './world';

// ---------------------------------------------------------------------------
// Parking

/** Bay position and heading (facing out) for bay `k` at a hub. */
export function bayPose(hub: Building, k: number): { x: number; z: number; heading: number } {
  const def = BUILDINGS[hub.type];
  const P = PARKING;
  if (k < P.front) {
    const [x, z] = toWorld(hub.x, hub.z, hub.rot, (k - (P.front - 1) / 2) * P.spacing, def.d / 2 + P.rowZ);
    return { x, z, heading: hub.rot };
  }
  if (k < P.front + P.side * 2) {
    const j = k - P.front;
    const left = j < P.side;
    const lz = -((P.side - 1) / 2) * P.spacing + (j % P.side) * P.spacing;
    const lx = (left ? -1 : 1) * (def.w / 2 + P.sideX);
    const [x, z] = toWorld(hub.x, hub.z, hub.rot, lx, lz);
    return { x, z, heading: hub.rot + (left ? -Math.PI / 2 : Math.PI / 2) };
  }
  // Rows behind the hub, facing away from it.
  const j = k - P.front - P.side * 2;
  const row = Math.floor(j / P.behind);
  const col = j % P.behind;
  const [x, z] = toWorld(hub.x, hub.z, hub.rot, (col - (P.behind - 1) / 2) * P.spacing, -(def.d / 2 + P.rowZ + row * P.behindRowGap));
  return { x, z, heading: hub.rot + Math.PI };
}

export function addHaulers(sim: Sim, n: number): CommandResult {
  const home = sim.d.byId.get(sim.state.hub);
  if (!home) return { ok: false, reason: 'There is no hub.' };
  for (let i = 0; i < n; i++) {
    const used = new Set(sim.state.haulers.filter((h) => h.home === home.id).map((h) => h.bay));
    let bay = 0;
    while (used.has(bay)) bay++;
    const p = bayPose(home, bay);
    sim.state.haulers.push({
      id: sim.state.nextId++,
      x: p.x,
      z: p.z,
      heading: p.heading,
      speed: 0,
      mode: 'idle',
      timer: 0,
      job: null,
      cargo: null,
      cargoN: 0,
      home: home.id,
      bay,
      path: [],
      pathI: 0,
      revFrom: -1,
      man: 'drive',
      manT: 0,
      mdir: 1,
      hold: 0,
      odo: 0,
      wait: 0,
      still: 0,
      squeeze: 0,
      squeezes: 0,
      curv: 0,
      replanAt: -1e9,
      nearT: 0,
      leftAt: -1e9,
      leftX: 0,
      leftZ: 0,
      bestLeft: 1e9,
      bestLeftT: 0,
      zIn: null,
      zFor: null,
    });
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Helpers

function jobById(sim: Sim, id: number | null): Job | undefined {
  return id === null ? undefined : sim.state.jobs.find((j) => j.id === id);
}

function haulerById(sim: Sim, id: number): Hauler | undefined {
  return sim.state.haulers.find((h) => h.id === id);
}

/** The slot a job takes from: an output buffer, or hub storage. */
function sourceSlot(b: Building, item: ItemId): Slot | undefined {
  return b.store ? b.store[item] : b.out[item];
}

/** The slot a job delivers to: an input buffer, or hub storage. */
function destSlot(b: Building, item: ItemId): Slot | undefined {
  return b.store ? b.store[item] : b.inp[item];
}

function isHub(b: Building) {
  return b.store !== null;
}

function setPath(sim: Sim, h: Hauler, tx: number, tz: number): boolean {
  if (exiting(h)) return true;
  const p = loopPath(sim, h, tx, tz) ?? findPath(sim, h.x, h.z, tx, tz);
  h.pathI = 0;
  h.revFrom = -1;
  h.man = 'drive';
  h.manT = 0;
  h.nearT = 0;
  h.bestLeft = 1e9;
  if (!p) {
    h.path = [];
    return false;
  }
  // The start is kept as waypoint 0, so the first leg has a segment to follow.
  h.path = [h.x, h.z, ...p];
  h.pathI = 1;
  return true;
}

/**
 * When the way is back behind the hauler, swing round forwards in a loop
 * instead of a three-point turn, if there is room ahead: the route starts by
 * pulling forward and out to the side the way lies. Null if not needed or no
 * room.
 */
function loopPath(sim: Sim, h: Hauler, tx: number, tz: number): number[] | null {
  const direct = Math.atan2(tx - h.x, tz - h.z);
  const off = angleDiff(direct, h.heading);
  if (Math.abs(off) < (110 * Math.PI) / 180 || Math.hypot(tx - h.x, tz - h.z) < 4) return null;
  const nav = sim.d.nav;
  const [fx, fz] = forward(h.heading);
  const R = HAULER.minTurnRadius * 1.2;
  // Towards the side the way lies; failing that (a wall there), the other.
  for (const side of [Math.sign(off), -Math.sign(off)]) {
    // Turning by a positive angle swings the nose towards (fz, -fx).
    const rx = fz * side;
    const rz = -fx * side;
    const ax = h.x + fx * R;
    const az = h.z + fz * R;
    const bx = ax + rx * R;
    const bz = az + rz * R;
    // Swinging away from the way: carry on round until facing back.
    const pts = side === Math.sign(off) ? [ax, az, bx, bz] : [ax, az, bx + rx * R, bz + rz * R, bx + rx * R - fx * R, bz + rz * R - fz * R];
    // Room for the body all the way round, and not through the hub's parking.
    let ok = true;
    let px = h.x;
    let pz = h.z;
    for (let k = 0; k < pts.length && ok; k += 2) {
      ok = lineClear(nav, px, pz, pts[k], pts[k + 1], 0.8) && !crossesParking(nav, px, pz, pts[k], pts[k + 1]);
      px = pts[k];
      pz = pts[k + 1];
    }
    if (!ok) continue;
    const p = findPath(sim, px, pz, tx, tz);
    if (!p) continue;
    return roundCorners(nav, h.x, h.z, [...pts, ...p]);
  }
  return null;
}

/** Does a straight line run over the hub's parking rows (cells costed for parking)? */
function crossesParking(nav: NavGrid, ax: number, az: number, bx: number, bz: number): boolean {
  const n = nav.size;
  const steps = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / 0.5));
  for (let q = 0; q <= steps; q++) {
    const i = Math.floor(ax + ((bx - ax) * q) / steps);
    const j = Math.floor(az + ((bz - az) * q) / steps);
    if (i >= 0 && j >= 0 && i < n && j < n && nav.cost[j * n + i] >= 1 + NAV.parkingCost) return true;
  }
  return false;
}

/** The dock spot fewest other haulers are heading for (ties: the first). */
function pickLane(sim: Sim, h: Hauler, b: Building): [number, number] {
  const n = dockLanes(b);
  if (n === 1) return dockPoint(b, 0);
  const pts = Array.from({ length: n }, (_, i) => dockPoint(b, i));
  const use = new Array(n).fill(0);
  for (const o of sim.state.haulers) {
    if (o === h || o.path.length === 0 || o.mode === 'home') continue;
    const ex = o.path[o.path.length - 2];
    const ez = o.path[o.path.length - 1];
    pts.forEach(([x, z], i) => {
      if (Math.abs(ex - x) < 0.01 && Math.abs(ez - z) < 0.01) use[i]++;
    });
  }
  // Also count haulers standing at a spot (loading, unloading).
  for (const o of sim.state.haulers) {
    if (o === h || (o.mode !== 'loading' && o.mode !== 'unloading')) continue;
    pts.forEach(([x, z], i) => {
      if (Math.hypot(o.x - x, o.z - z) < 0.8) use[i]++;
    });
  }
  let best = 0;
  for (let i = 1; i < n; i++) if (use[i] < use[best]) best = i;
  return pts[best];
}

/**
 * Route to a building's dock. `next`: where the hauler goes afterwards, if
 * known (picking up: the delivery); otherwise it is taken to head back the
 * way it came.
 */
function routeToDock(sim: Sim, h: Hauler, b: Building, next?: [number, number]): boolean {
  const zone = zones(sim).byBuilding.get(b.id);
  if (zone) return routeToZone(sim, h, zone, next ?? [h.x, h.z]);
  h.zFor = null;
  if (exiting(h)) return true;
  const [x, z] = pickLane(sim, h, b);
  if (setAlongsidePath(sim, h, b, x, z, next ?? [h.x, h.z])) return true;
  return setPath(sim, h, x, z);
}

/**
 * Pull up alongside a building's dock, the way a van stops at a kerb: the last
 * stretch runs parallel to the building's front, so it can drive off forwards
 * afterwards. From whichever side is nearer; false if neither has room.
 */
function setAlongsidePath(sim: Sim, h: Hauler, b: Building, x: number, z: number, next: [number, number]): boolean {
  const nav = sim.d.nav;
  const ax = Math.cos(b.rot);
  const az = -Math.sin(b.rot);
  const [ox, oz] = forward(b.rot);
  const run = DOCK_RUN_IN;
  // Start the run-in a little out from the wall, so it merges in gently.
  const out = 0;
  // Whichever side costs least: distance, the turn onto the run-in, and the
  // turn on leaving (it drives off forwards, the way the run-in points).
  let best: number[] | null = null;
  let bestCost = Infinity;
  for (const side of [1, -1]) {
    const ex = x + ax * side * run + ox * out;
    const ez = z + az * side * run + oz * out;
    if (blockedAt(nav, ex, ez) || !lineClear(nav, ex, ez, x, z, 0.3)) continue;
    const p = loopPath(sim, h, ex, ez) ?? findPath(sim, h.x, h.z, ex, ez);
    if (!p) continue;
    let len = 0;
    let px = h.x;
    let pz = h.z;
    for (let k = 0; k < p.length; k += 2) {
      len += Math.hypot(p[k] - px, p[k + 1] - pz);
      if (k < p.length - 2) {
        px = p[k];
        pz = p[k + 1];
      }
    }
    const runDir = Math.atan2(x - ex, z - ez);
    const turn = Math.abs(angleDiff(runDir, Math.atan2(ex - px, ez - pz)));
    const exit = Math.hypot(next[0] - x, next[1] - z) > 3 ? Math.abs(angleDiff(Math.atan2(next[0] - x, next[1] - z), runDir)) : 0;
    const cost = len + (turn + exit) * HAULER.minTurnRadius * 2;
    if (cost < bestCost) {
      bestCost = cost;
      best = p;
    }
  }
  if (!best) return false;
  h.path = [h.x, h.z, ...roundCorners(nav, h.x, h.z, [...best, x, z])];
  h.pathI = 1;
  h.revFrom = -1;
  h.man = 'drive';
  h.manT = 0;
  h.nearT = 0;
  h.bestLeft = 1e9;
  return true;
}

// ---------------------------------------------------------------------------
// Zones: queue at the gate, come in when let in, follow the track

/** On its way out of a zone: it finishes that before going anywhere else. */
function exiting(h: Hauler): boolean {
  return h.zIn !== null && h.zIn.out;
}

/**
 * Head for a zone: pick the end to go in by (distance, the turn into the
 * zone, the turn on leaving towards `next`, and who is already waiting), then
 * drive to that end's queue. Admission is asked for on the way (tickHaulers).
 */
function routeToZone(sim: Sim, h: Hauler, zone: Zone, next: [number, number]): boolean {
  if (h.zFor?.key === zone.key && h.zFor.queuedAt >= 0) return true;
  let best = -1;
  let bestCost = Infinity;
  for (const e of entryEnds(zone)) {
    const q = zone.queues[e]!;
    const t = zone.tracks[0];
    const dir = e === 0 ? 1 : -1;
    const [gx, gz] = trackSpan(t, entryS(t, dir), entryS(t, dir) + dir * 0.5);
    const inDir = Math.atan2(-q.ux, -q.uz);
    const [ox, oz] = [h.x, h.z];
    const len = Math.hypot(q.x - ox, q.z - oz);
    const turn = Math.abs(angleDiff(inDir, Math.atan2(q.x - ox, q.z - oz)));
    const exitDir = zone.deadEnd ? Math.atan2(q.ux, q.uz) : inDir;
    const exit = Math.hypot(next[0] - gx, next[1] - gz) > 3 ? Math.abs(angleDiff(Math.atan2(next[0] - gx, next[1] - gz), exitDir)) : 0;
    const waiting = queueAt(sim, zone.key, e).length;
    const cost = len + (turn + exit) * HAULER.minTurnRadius * 2 + waiting * ZONE_WAIT_COST;
    if (cost < bestCost) {
      bestCost = cost;
      best = e;
    }
  }
  if (best < 0) return false;
  h.zFor = { key: zone.key, end: best, queuedAt: -1 };
  if (exiting(h)) return true;
  const q = zone.queues[best]!;
  return setPathInto(sim, h, q.x, q.z, q.ux, q.uz);
}

/**
 * A route that reaches (tx, tz) travelling towards the zone, along a queue
 * line that runs out in direction (ux, uz): by way of a point `lead` further
 * out on the line, unless it is already on the line and coming in. Flat
 * [x, z, ...] excluding the start, or null.
 */
function pathInto(sim: Sim, h: Hauler, tx: number, tz: number, ux: number, uz: number, lead: number): number[] | null {
  const along = (h.x - tx) * ux + (h.z - tz) * uz;
  const across = Math.abs((h.x - tx) * uz - (h.z - tz) * ux);
  const facing = Math.abs(angleDiff(Math.atan2(-ux, -uz), h.heading)) < 0.7;
  if (along > -0.5 && along < lead + 4 && across < 1.2 && facing) return [tx, tz];
  const lx = tx + ux * lead;
  const lz = tz + uz * lead;
  const p = loopPath(sim, h, lx, lz) ?? findPath(sim, h.x, h.z, lx, lz);
  return p ? [...p, tx, tz] : null;
}

/** How far out along a queue line a hauler lines up before driving in, metres. */
const ZONE_LEAD = 5;

/** Set a path reaching (tx, tz) along a queue line (see pathInto). */
function setPathInto(sim: Sim, h: Hauler, tx: number, tz: number, ux: number, uz: number): boolean {
  if (exiting(h)) return true;
  const p = pathInto(sim, h, tx, tz, ux, uz, ZONE_LEAD);
  if (!p) return setPath(sim, h, tx, tz);
  h.path = [h.x, h.z, ...roundCorners(sim.d.nav, h.x, h.z, p)];
  h.pathI = 1;
  h.revFrom = -1;
  h.man = 'drive';
  h.manT = 0;
  h.nearT = 0;
  h.bestLeft = 1e9;
  return true;
}

/** How much a hauler already waiting at an end counts against going in by it, metres. */
const ZONE_WAIT_COST = 8;

/** Path from where it is along its track to its stand (just let in). */
function setTrackPath(sim: Sim, h: Hauler, zone: Zone, a: InZone) {
  const t = zone.tracks[a.track];
  const nav = sim.d.nav;
  const start = entryS(t, a.dir);
  const stand = t.stands[a.stand];
  const s0 = trackS(t, h.x, h.z);
  const [px, pz] = trackPoint(t, s0);
  // Already on the track, past its start and facing along it: carry on from here.
  const [ax, az] = trackPoint(t, s0 + a.dir * 0.5);
  const along = Math.abs(angleDiff(Math.atan2(ax - px, az - pz), h.heading)) < 0.5;
  const onIt = (a.dir > 0 ? s0 - start : start - s0) > 0.5 && Math.hypot(px - h.x, pz - h.z) < 0.6 && along;
  const track = trackSpan(t, onIt ? s0 : start, stand);
  const q = zone.queues[a.dir > 0 ? 0 : 1]!;
  let lead: number[] = [];
  if (!onIt && Math.hypot(q.x - h.x, q.z - h.z) > 1.5) {
    // Not at the head of the queue: line up on the track's own axis, which
    // runs inside the queue line, so it passes anyone waiting there.
    const [gx, gz] = trackPoint(t, start);
    const [nx, nz] = trackPoint(t, start + a.dir);
    lead = (pathInto(sim, h, gx, gz, gx - nx, gz - nz, ZONES.queueGap) ?? []).slice(0, -2);
  }
  h.path = [h.x, h.z, ...roundCorners(nav, h.x, h.z, [...lead, ...track])];
  h.pathI = 1;
  h.revFrom = -1;
  h.man = 'drive';
  h.manT = 0;
  h.nearT = 0;
  h.bestLeft = 1e9;
}

/** Done at the stand: the way out along the track (backing out of a dead end). */
function setExitPath(sim: Sim, h: Hauler) {
  const zone = zones(sim).byKey.get(h.zIn!.key);
  if (!zone) {
    h.zIn = null;
    return;
  }
  const a = h.zIn!;
  const t = zone.tracks[a.track];
  const s0 = trackS(t, h.x, h.z);
  if (zone.deadEnd) {
    // Back out past the gate along the track's line, clear of the mouth (and
    // inside the queue line), so there is room to turn.
    const g = entryS(t, a.dir);
    const [gx, gz] = trackPoint(t, g);
    const [ix, iz] = trackPoint(t, g + a.dir);
    const ox = gx - ix;
    const oz = gz - iz;
    h.path = [h.x, h.z, ...trackSpan(t, s0, g), gx + ox * ZONES.backOut, gz + oz * ZONES.backOut];
    h.revFrom = 1;
  } else {
    h.path = [h.x, h.z, ...trackSpan(t, s0, entryS(t, -a.dir))];
    h.revFrom = -1;
  }
  h.pathI = 1;
  h.man = 'drive';
  h.manT = 0;
  h.nearT = 0;
  h.bestLeft = 1e9;
}

/**
 * A hauler heading for a zone: ask to come in when near its queue (if no one
 * is ahead of it in line), else join the queue and wait at its place in it.
 * True if it is waiting and should not drive this tick.
 */
function queueStep(sim: Sim, h: Hauler): boolean {
  const f = h.zFor!;
  const zone = zones(sim).byKey.get(f.key);
  const q = zone?.queues[f.end];
  if (!zone || !q) {
    h.zFor = null;
    replan(sim, h);
    return false;
  }
  if (exiting(h)) return false;
  const line = queueAt(sim, f.key, f.end);
  const rank = f.queuedAt >= 0 ? line.indexOf(h) : line.length;
  const dHead = Math.hypot(q.x - h.x, q.z - h.z);
  // Only from the queue's side of the gate (not from across the zone).
  const outside = (h.x - q.x) * q.ux + (h.z - q.z) * q.uz > -1;
  // It asks on reaching the head of the line, more or less lined up with it
  // (then it goes straight on in without stopping if the way is free).
  const lined = Math.abs(angleDiff(Math.atan2(-q.ux, -q.uz), h.heading)) < 1.1;
  const onLine = f.queuedAt >= 0 && Math.abs((h.x - q.x) * q.uz - (h.z - q.z) * q.ux) < 1.5 && (h.x - q.x) * q.ux + (h.z - q.z) * q.uz > -2;
  if (rank === 0 && ((dHead < ZONES.headRadius && (lined || f.queuedAt >= 0)) || (ZONES.admitOnLine && onLine && lined))) {
    const a = admit(sim, zone, f.end);
    if (a) {
      h.zIn = a;
      h.zFor = null;
      setTrackPath(sim, h, zone, a);
      return false;
    }
  }
  if (f.queuedAt < 0) {
    if (dHead >= ZONES.askRadius || !outside) return false;
    f.queuedAt = sim.state.tick;
  }
  // Its place in line: drive there, then wait.
  const [sx, sz] = queueSlot(q, line.indexOf(h) < 0 ? line.length : line.indexOf(h));
  const n = h.path.length;
  const there = Math.hypot(sx - h.x, sz - h.z) < 0.7;
  if (there) {
    h.path = [];
    h.speed = Math.max(0, h.speed - HAULER.decel * 1.6 / TICK_RATE);
    h.still++;
    return true;
  }
  if (n === 0 || Math.hypot(h.path[n - 2] - sx, h.path[n - 1] - sz) > 0.3) setPathInto(sim, h, sx, sz, q.ux, q.uz);
  return false;
}

/** Where a job's delivery is, for choosing which way to pull up at its pickup. */
function nextFor(sim: Sim, job: Job): [number, number] | undefined {
  const to = sim.d.byId.get(job.to);
  return to ? dockPoint(to, 0) : undefined;
}

/** Length of the straight run-in alongside a dock, metres. */
const DOCK_RUN_IN = 4;

function goHome(sim: Sim, h: Hauler) {
  h.job = null;
  h.zFor = null;
  const home = sim.d.byId.get(h.home);
  if (!home) {
    h.mode = 'idle';
    h.path = [];
    return;
  }
  const bay = bayPose(home, h.bay);
  if (Math.hypot(h.x - bay.x, h.z - bay.z) < 0.1) {
    h.mode = 'idle';
    h.path = [];
    return;
  }
  h.mode = 'home';
  if (exiting(h)) return;
  if (!setParkPath(sim, h, bay) && !setPath(sim, h, bay.x, bay.z)) {
    // Can't get to the bay; wait where we are.
    h.mode = 'idle';
  }
}

/**
 * Park: drive up to a point straight out in front of the bay, turn on the spot
 * to face away from it, and reverse straight in. False if there is no room.
 */
function setParkPath(sim: Sim, h: Hauler, bay: { x: number; z: number; heading: number }): boolean {
  const nav = sim.d.nav;
  const [ox, oz] = forward(bay.heading);
  // Every other bay stops further out, so neighbours can turn at once.
  const out = PARKING.approach + (h.bay % 2) * PARKING.stagger;
  const fx = bay.x + ox * out;
  const fz = bay.z + oz * out;
  if (blockedAt(nav, fx, fz)) return false;
  const p = findPath(sim, h.x, h.z, fx, fz);
  if (!p) return false;
  const path = [h.x, h.z, ...p];
  h.revFrom = path.length / 2;
  path.push(bay.x, bay.z);
  h.path = path;
  h.pathI = 1;
  h.man = 'drive';
  h.manT = 0;
  h.nearT = 0;
  h.bestLeft = 1e9;
  return true;
}

function endJob(sim: Sim, job: Job) {
  const i = sim.state.jobs.indexOf(job);
  if (i >= 0) sim.state.jobs.splice(i, 1);
}

/** Release everything a job holds. The hauler is left to the caller. */
function releaseJob(sim: Sim, job: Job) {
  const from = sim.d.byId.get(job.from);
  const to = sim.d.byId.get(job.to);
  if (!job.loaded && from) {
    const s = sourceSlot(from, job.item);
    if (s) s.r -= job.n;
    pruneOutputs(from);
  }
  if (to && !isHub(to)) {
    const s = destSlot(to, job.item);
    if (s) s.r -= job.n;
  }
}

/** Send a loaded hauler's cargo to the hub instead. */
function redirectToHub(sim: Sim, h: Hauler, job: Job) {
  const to = sim.d.byId.get(job.to);
  if (to && !isHub(to)) {
    const s = destSlot(to, job.item);
    if (s) s.r -= job.n;
  }
  job.to = sim.state.hub;
  h.mode = 'drop';
  const hub = sim.d.byId.get(sim.state.hub)!;
  if (!routeToDock(sim, h, hub)) {
    // Nowhere to go: put it away directly rather than lose it.
    hub.store![job.item]!.n += h.cargoN;
    h.cargo = null;
    h.cargoN = 0;
    endJob(sim, job);
    goHome(sim, h);
  }
}

/**
 * Cancel jobs that involve building `id`. With `inboundOnly`, only those
 * delivering to it (recipe change). Loaded haulers take their cargo to the hub.
 */
export function cancelJobsFor(sim: Sim, id: number, inboundOnly: boolean) {
  for (const job of [...sim.state.jobs]) {
    const inbound = job.to === id;
    const outbound = job.from === id && !inboundOnly;
    if (!inbound && !outbound) continue;
    const h = haulerById(sim, job.hauler)!;
    if (job.loaded) {
      if (inbound) redirectToHub(sim, h, job);
      // Outbound and already loaded: the source no longer matters.
      continue;
    }
    releaseJob(sim, job);
    endJob(sim, job);
    goHome(sim, h);
  }
}

/** Re-route haulers whose remaining path now runs through something new. */
export function repathBlocked(sim: Sim) {
  const nav = sim.d.nav;
  for (const h of sim.state.haulers) {
    if (h.path.length === 0) continue;
    let px = h.x;
    let pz = h.z;
    let bad = false;
    for (let k = h.pathI; k < h.path.length / 2; k++) {
      const x = h.path[k * 2];
      const z = h.path[k * 2 + 1];
      if (!lineClear(nav, px, pz, x, z, 0)) {
        bad = true;
        break;
      }
      px = x;
      pz = z;
    }
    if (!bad) continue;
    const job = jobById(sim, h.job);
    if (h.mode === 'home') goHome(sim, h);
    else if (job && (h.mode === 'pickup' || h.mode === 'drop')) {
      const target = sim.d.byId.get(h.mode === 'pickup' ? job.from : job.to);
      if (!target || !routeToDock(sim, h, target, h.mode === 'pickup' ? nextFor(sim, job) : undefined)) {
        if (h.mode === 'pickup') {
          releaseJob(sim, job);
          endJob(sim, job);
          goHome(sim, h);
        } else redirectToHub(sim, h, job);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Dispatcher

interface Request {
  to: Building;
  item: ItemId;
  want: number;
  /** 0: consumers. 1: hub tidying. */
  cls: number;
  fill: number;
  since: number;
  starving: boolean;
  /** Hub tidying names its source. */
  from?: Building;
}

function freeHaulers(sim: Sim): Hauler[] {
  return sim.state.haulers.filter((h) => h.job === null && (h.mode === 'idle' || h.mode === 'home'));
}

function dist(ax: number, az: number, bx: number, bz: number) {
  return Math.hypot(ax - bx, az - bz);
}

function assign(sim: Sim, h: Hauler, from: Building, to: Building, item: ItemId, n: number): boolean {
  const job: Job = { id: sim.state.nextId++, hauler: h.id, item, n, from: from.id, to: to.id, loaded: false, created: sim.state.tick };
  const wasParked = h.mode === 'idle';
  if (!routeToDock(sim, h, from, dockPoint(to, 0))) {
    sim.state.nextId--; // nothing happened
    return false;
  }
  sourceSlot(from, item)!.r += n;
  if (!isHub(to)) destSlot(to, item)!.r += n;
  sim.state.jobs.push(job);
  h.job = job.id;
  h.mode = 'pickup';
  if (wasParked) h.hold = Math.round(HAULER.pullOut * TICK_RATE);
  return true;
}

function collectRequests(sim: Sim): Request[] {
  const reqs: Request[] = [];
  const hub = sim.d.byId.get(sim.state.hub)!;
  // An input fed by a link doesn't ask haulers; if the link under-delivers,
  // the building starves (design doc, "Links").
  const fed = linkFed(sim);
  const drawn = linkDrawn(sim);
  for (const b of sim.state.buildings) {
    if (isHub(b) || !b.recipe) continue;
    const r = RECIPES[b.recipe];
    for (const [item, s] of Object.entries(b.inp) as [ItemId, Slot][]) {
      if (fed.has(`${b.id}:${item}`)) {
        s.since = -1;
        continue;
      }
      const perCraft = r.inputs[item] ?? 1;
      const have = s.n + s.r;
      const want = s.cap - have;
      const starving = have < perCraft;
      const asking = want > 0 && (starving || want >= Math.min(DISPATCH.minRequest, s.cap));
      if (!asking) {
        s.since = -1;
        continue;
      }
      if (s.since < 0) s.since = sim.state.tick;
      reqs.push({ to: b, item, want, cls: 0, fill: have / s.cap, since: s.since, starving });
    }
  }
  // The hub takes from a producer only when its tray is full, or when nothing
  // on the map consumes the item (end products, leftovers).
  const consumed = new Set<ItemId>();
  for (const b of sim.state.buildings) for (const item of Object.keys(b.inp) as ItemId[]) consumed.add(item);
  for (const b of sim.state.buildings) {
    if (isHub(b)) continue;
    for (const [item, s] of Object.entries(b.out) as [ItemId, Slot][]) {
      const avail = s.n - s.r;
      if (avail <= 0) continue;
      if (drawn.has(`${b.id}:${item}`)) continue;
      if (s.n >= s.cap || (!consumed.has(item) && avail >= DISPATCH.tidyMin)) {
        reqs.push({ to: hub, item, want: avail, cls: 1, fill: 0, since: sim.state.tick, starving: false, from: b });
      }
    }
  }
  reqs.sort((a, b) => a.cls - b.cls || a.fill - b.fill || a.since - b.since || a.to.id - b.to.id || (a.item < b.item ? -1 : a.item > b.item ? 1 : 0));
  return reqs;
}

export function dispatch(sim: Sim) {
  let free = freeHaulers(sim);
  if (free.length === 0) return;
  const hub = sim.d.byId.get(sim.state.hub)!;
  const reqs = collectRequests(sim);
  for (const req of reqs) {
    if (free.length === 0) break;
    const [tx, tz] = dockPoint(req.to, 0);
    while (req.want > 0 && free.length > 0) {
      // Offers: producers first; the hub only if no producer has any.
      const offers: { b: Building; avail: number }[] = [];
      if (req.from) {
        const s = req.from.out[req.item];
        if (s && s.n - s.r > 0) offers.push({ b: req.from, avail: s.n - s.r });
      } else {
        const need = Math.min(req.want, HAULER.capacity);
        for (const b of sim.state.buildings) {
          if (isHub(b) || b === req.to) continue;
          const s = b.out[req.item];
          if (!s) continue;
          const avail = s.n - s.r;
          if (avail >= need || (avail > 0 && req.starving)) offers.push({ b, avail });
        }
        if (offers.length === 0) {
          const s = hub.store![req.item]!;
          if (s.n - s.r > 0) offers.push({ b: hub, avail: s.n - s.r });
        }
      }
      if (offers.length === 0) break;
      // Cheapest offer-and-hauler pair by straight-line trip estimate.
      let best: { o: (typeof offers)[0]; h: Hauler; cost: number } | null = null;
      for (const o of offers) {
        const [ox, oz] = dockPoint(o.b, 0);
        const leg2 = dist(ox, oz, tx, tz);
        for (const h of free) {
          const cost = dist(h.x, h.z, ox, oz) + leg2;
          if (!best || cost < best.cost - 1e-9) best = { o, h, cost };
        }
      }
      if (!best) break;
      const n = Math.min(req.want, best.o.avail, HAULER.capacity);
      const h = best.h;
      free = free.filter((f) => f !== h);
      if (assign(sim, h, best.o.b, req.to, req.item, n)) req.want -= n;
    }
  }
}

// ---------------------------------------------------------------------------
// Movement: see drive.ts

/** Plan the route to wherever the hauler is going again. */
function replan(sim: Sim, h: Hauler) {
  const job = jobById(sim, h.job);
  const mdir = h.mdir;
  const man = h.man;
  const n = h.path.length;
  if (h.mode === 'home') goHome(sim, h);
  else if (job && (h.mode === 'pickup' || h.mode === 'drop')) {
    const b = sim.d.byId.get(h.mode === 'pickup' ? job.from : job.to);
    if (b) routeToDock(sim, h, b, h.mode === 'pickup' ? nextFor(sim, job) : undefined);
  } else if (n >= 2) setPath(sim, h, h.path[n - 2], h.path[n - 1]);
  // Keep whatever it was in the middle of (a stop before changing direction).
  h.mdir = mdir;
  h.man = man;
}

function onArrive(sim: Sim, h: Hauler) {
  const job = jobById(sim, h.job);
  switch (h.mode) {
    case 'home': {
      h.mode = 'idle';
      // Settle square in the bay if it came in close to straight.
      const home = sim.d.byId.get(h.home);
      if (home) {
        const want = bayPose(home, h.bay).heading;
        if (Math.abs(angleDiff(want, h.heading)) < 0.35) h.heading = want;
      }
      break;
    }
    case 'pickup':
      h.mode = 'loading';
      h.timer = Math.round(HAULER.loadTime * TICK_RATE);
      break;
    case 'drop':
      h.mode = 'unloading';
      h.timer = Math.round(HAULER.unloadTime * TICK_RATE);
      break;
    default:
      if (!job) h.mode = 'idle';
  }
}

function finishLoading(sim: Sim, h: Hauler, job: Job) {
  const from = sim.d.byId.get(job.from);
  const to = sim.d.byId.get(job.to);
  const s = from ? sourceSlot(from, job.item) : undefined;
  const take = s ? Math.min(job.n, s.n) : 0;
  if (s) {
    s.n -= take;
    s.r -= job.n;
    pruneOutputs(from!);
  }
  if (take < job.n && to && !isHub(to)) destSlot(to, job.item)!.r -= job.n - take;
  job.n = take;
  if (take === 0) {
    endJob(sim, job);
    goHome(sim, h);
    return;
  }
  job.loaded = true;
  h.cargo = job.item;
  h.cargoN = take;
  h.mode = 'drop';
  h.hold = Math.round(HAULER.pullOut * TICK_RATE);
  if (!to || !routeToDock(sim, h, to)) redirectToHub(sim, h, job);
}

function finishUnloading(sim: Sim, h: Hauler, job: Job) {
  const to = sim.d.byId.get(job.to);
  const hub = sim.d.byId.get(sim.state.hub)!;
  if (to) {
    const s = destSlot(to, job.item);
    if (s) {
      s.n += h.cargoN;
      if (!isHub(to)) s.r -= job.n;
    } else {
      // No longer wanted here (should not happen: recipe changes cancel inbound jobs).
      hub.store![job.item]!.n += h.cargoN;
    }
  } else hub.store![job.item]!.n += h.cargoN;
  h.cargo = null;
  h.cargoN = 0;
  endJob(sim, job);
  h.hold = Math.round(HAULER.pullOut * TICK_RATE);
  goHome(sim, h);
}

/** On its way out of a zone and nearly past the gate: free to plan onwards. */
function exitDone(sim: Sim, h: Hauler): boolean {
  const zone = zones(sim).byKey.get(h.zIn!.key);
  if (!zone) return true;
  if (zone.deadEnd) return false;
  const t = zone.tracks[h.zIn!.track];
  const s = trackS(t, h.x, h.z);
  const left = h.zIn!.dir > 0 ? t.len - s : s;
  return left < ZONE_EXIT_EARLY;
}

/** Leaving a zone, it plans onwards this far before the gate (so it needn't stop there), metres. */
const ZONE_EXIT_EARLY = 2.5;

export function tickHaulers(sim: Sim) {
  if (sim.state.tick % DISPATCH.interval === 0) dispatch(sim);
  for (const zone of zones(sim).list) updateZone(sim, zone);
  const tr = buildTraffic(sim);
  stampStanding(sim, tr);
  for (const h of sim.state.haulers) {
    switch (h.mode) {
      case 'idle':
        h.speed = 0;
        break;
      case 'loading':
      case 'unloading': {
        h.speed = 0;
        if (--h.timer > 0) break;
        // Pulling away from a dock: it goes first for a little while (drive.ts).
        h.leftAt = sim.state.tick;
        h.leftX = h.x;
        h.leftZ = h.z;
        if (h.zIn) {
          h.zIn.out = true;
          setExitPath(sim, h);
        }
        const job = jobById(sim, h.job);
        if (!job) goHome(sim, h);
        else if (h.mode === 'loading') finishLoading(sim, h, job);
        else finishUnloading(sim, h, job);
        break;
      }
      default:
        if (h.zFor && !h.zIn && queueStep(sim, h)) break;
        if (h.zIn?.out && exitDone(sim, h)) {
          h.zIn = null;
          replan(sim, h);
        }
        if (h.path.length === 0) {
          // Lost its route (e.g. it was blocked in); try again now and then.
          if (sim.state.tick % 30 === h.id % 30) replan(sim, h);
          break;
        }
        // A hauler standing on the way ahead: plan round it, now and then
        // (not on a track: that is fixed).
        if (
          !h.zIn &&
          sim.state.tick - h.replanAt >= DRIVE.replanEvery * TICK_RATE &&
          (sim.state.tick + h.id) % 10 === 0 &&
          !(h.revFrom >= 0 && h.pathI >= h.revFrom - 1) &&
          standingAhead(sim, h)
        ) {
          h.replanAt = sim.state.tick;
          replan(sim, h);
          if (h.path.length === 0) break;
        }
        const r = drive(sim, h, tr);
        if (r === 'arrived') {
          if (h.zIn?.out) {
            // Backed out of a dead end (or reached the far gate): on its way.
            h.zIn = null;
            replan(sim, h);
          } else if (h.zFor && !h.zIn) {
            // At the queue, not let in yet: wait there.
            h.path = [];
            h.speed = 0;
          } else onArrive(sim, h);
        }
        else if (r === 'reapproach') {
          // Can't line up from here: plan a fresh approach (parking picks its
          // side again).
          const n = h.path.length;
          const [x, z] = [h.path[n - 2], h.path[n - 1]];
          const nearT = h.nearT;
          if (h.mode === 'home') replan(sim, h);
          else if (!setPath(sim, h, x, z)) replan(sim, h);
          h.nearT = nearT;
        } else if (r === 'redock') {
          const n = h.path.length;
          const [x, z] = [h.path[n - 2], h.path[n - 1]];
          if (!setPath(sim, h, x, z)) replan(sim, h);
        }
    }
  }
}

// ---------------------------------------------------------------------------
// Checks (tests and debugging)

/** Compare every slot's reservation with what the live jobs account for. */
export function checkReservations(sim: Sim): string[] {
  const expect = new Map<string, number>();
  const add = (id: number, side: string, item: ItemId, n: number) => {
    const k = `${id}:${side}:${item}`;
    expect.set(k, (expect.get(k) ?? 0) + n);
  };
  for (const j of sim.state.jobs) {
    const from = sim.d.byId.get(j.from);
    const to = sim.d.byId.get(j.to);
    if (!j.loaded && from) add(j.from, from.store ? 'store' : 'out', j.item, j.n);
    if (to && !to.store) add(j.to, 'inp', j.item, j.n);
    const h = haulerById(sim, j.hauler);
    if (!h || h.job !== j.id) expect.set(`job ${j.id} hauler mismatch`, -1);
  }
  const problems: string[] = [];
  for (const b of sim.state.buildings) {
    for (const [side, slots] of [['inp', b.inp], ['out', b.out], ['store', b.store ?? {}]] as const) {
      for (const [item, s] of Object.entries(slots) as [ItemId, Slot][]) {
        const k = `${b.id}:${side}:${item}`;
        const e = expect.get(k) ?? 0;
        expect.delete(k);
        if (s.r !== e) problems.push(`${BUILDINGS[b.type].name} ${b.id} ${side} ${item}: r=${s.r}, jobs say ${e}`);
        if (s.n < 0) problems.push(`${BUILDINGS[b.type].name} ${b.id} ${side} ${item}: n=${s.n}`);
      }
    }
  }
  for (const [k, v] of expect) if (v !== 0) problems.push(`unmatched reservation ${k}: ${v}`);
  for (const h of sim.state.haulers) {
    if (h.job !== null && !jobById(sim, h.job)) problems.push(`hauler ${h.id} has a stale job ${h.job}`);
  }
  return problems;
}
