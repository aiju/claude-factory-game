// Zone controllers (architecture doc, "Zone controllers"): small shared
// spaces where haulers do not negotiate. Inside a zone they follow fixed
// tracks; a controller decides who is inside; everyone else waits in a queue
// at the gate. Zones are derived from the buildings (rebuilt when they
// change); what each hauler is doing in a zone is stored on the hauler, and
// each zone's direction and turn count in WorldState.zones.

import { BUILDINGS } from '../data/buildings';
import { DRIVE, ZONES } from '../data/tunables';
import { toWorld } from './geom';
import { blockedAt, lineClear } from './nav';
import type { Building, Hauler } from './types';
import type { Sim } from './world';

export interface Track {
  /** Polyline from end 0 to end 1, flat [x, z, ...]. */
  pts: number[];
  /** Distance along the track at each point. */
  cum: number[];
  len: number;
  /** Where haulers stop to work, as distances from end 0, ascending. */
  stands: number[];
}

export interface Queue {
  /** The head of the line, and the direction it grows (away from the zone). */
  x: number;
  z: number;
  ux: number;
  uz: number;
}

export interface Zone {
  key: string;
  kind: 'dock' | 'hub' | 'bays' | 'gap';
  /** The building it serves, or -1. */
  building: number;
  /** Nearest the building first. */
  tracks: Track[];
  /** Ends a hauler may enter by (0: start of the tracks, 1: their end). A dead end has one. */
  ends: number[];
  /** Driven in forwards and backed out, one hauler at a time. */
  deadEnd: boolean;
  /** Queue line per end (index 0, 1); null where that end is closed. */
  queues: (Queue | null)[];
}

/** Per zone, saved: the way haulers are travelling and how many it has let in that way. */
export interface ZoneState {
  /** 1: in at end 0, out at end 1. -1: the other way. 0: not set. */
  dir: number;
  admitted: number;
  /** The other end is waiting: let no more in this way, drain, then flip. */
  flip: boolean;
}

/** A hauler's part in a zone it is inside (saved on the hauler). */
export interface InZone {
  key: string;
  track: number;
  /** 1 or -1, as ZoneState.dir. */
  dir: number;
  /** Stand index it is going to or working at. */
  stand: number;
  /** Done at the stand, on its way out. */
  out: boolean;
}

/** A hauler's part in a zone it is heading for (saved on the hauler). */
export interface ForZone {
  key: string;
  /** The end it will enter by. */
  end: number;
  /** Tick it joined the queue, or -1 while still on its way. */
  queuedAt: number;
}

export interface ZoneSet {
  list: Zone[];
  byKey: Map<string, Zone>;
  /** Dock zone by building id. */
  byBuilding: Map<number, Zone>;
  dirty: boolean;
  version: number;
  /** Nav cells given extra cost for being in a zone (to undo on rebuild). */
  costed: number[];
}

export function createZones(): ZoneSet {
  return { list: [], byKey: new Map(), byBuilding: new Map(), dirty: true, version: 0, costed: [] };
}

// ---------------------------------------------------------------------------
// Geometry

function makeTrack(pts: number[], stands: number[]): Track {
  const cum = [0];
  for (let k = 2; k < pts.length; k += 2) cum.push(cum[cum.length - 1] + Math.hypot(pts[k] - pts[k - 2], pts[k + 1] - pts[k - 1]));
  return { pts, cum, len: cum[cum.length - 1], stands };
}

/** Point at distance s along a track. */
export function trackPoint(t: Track, s: number): [number, number] {
  const p = t.pts;
  for (let k = 1; k < t.cum.length; k++) {
    if (s <= t.cum[k] || k === t.cum.length - 1) {
      const seg = t.cum[k] - t.cum[k - 1];
      const f = seg > 0 ? Math.max(0, Math.min(1, (s - t.cum[k - 1]) / seg)) : 0;
      return [p[k * 2 - 2] + (p[k * 2] - p[k * 2 - 2]) * f, p[k * 2 - 1] + (p[k * 2 + 1] - p[k * 2 - 1]) * f];
    }
  }
  return [p[0], p[1]];
}

/** Distance along a track of the nearest point to (x, z). */
export function trackS(t: Track, x: number, z: number): number {
  let best = Infinity;
  let bs = 0;
  const p = t.pts;
  for (let k = 1; k < t.cum.length; k++) {
    const ax = p[k * 2 - 2];
    const az = p[k * 2 - 1];
    const dx = p[k * 2] - ax;
    const dz = p[k * 2 + 1] - az;
    const l2 = dx * dx + dz * dz;
    const f = l2 > 0 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
    const d = Math.hypot(ax + dx * f - x, az + dz * f - z);
    if (d < best) {
      best = d;
      bs = t.cum[k - 1] + f * Math.sqrt(l2);
    }
  }
  return bs;
}

/** Track points from distance a to distance b (either way round), flat [x, z, ...], both ends included. */
export function trackSpan(t: Track, a: number, b: number): number[] {
  const out: number[] = [...trackPoint(t, a)];
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const inner: number[] = [];
  for (let k = 0; k < t.cum.length; k++) if (t.cum[k] > lo + 0.05 && t.cum[k] < hi - 0.05) inner.push(k);
  if (b < a) inner.reverse();
  for (const k of inner) out.push(t.pts[k * 2], t.pts[k * 2 + 1]);
  out.push(...trackPoint(t, b));
  return out;
}

/**
 * A building's dock zone: two tracks along its front (at the kerb and one
 * lane out), one stand each in front of the trays, gates at both ends of a
 * straight run, and a queue beyond each gate, one lane further out. If a
 * neighbour closes one end, it is a dead end with one track.
 */
function dockZone(sim: Sim, b: Building, others: Zone[]): Zone | null {
  const def = BUILDINGS[b.type];
  if (!def.dock || b.type === 'hub' || !ZONES.docks) return null;
  const nav = sim.d.nav;
  const kerb = def.d / 2 + def.dock.d * 0.55;
  const lanes = [kerb, kerb + ZONES.lane];
  const run = ZONES.dockRun;
  const W = (lx: number, lz: number) => toWorld(b.x, b.z, b.rot, lx, lz);
  const open: boolean[] = [];
  const queues: (Queue | null)[] = [];
  const queuesDead: (Queue | null)[] = [];
  // Its ground would overlap another zone's: no zone here (it docks as before).
  let clash = false;
  for (const [e, sx] of [
    [0, -1],
    [1, 1],
  ] as const) {
    let ok = true;
    // (A dead end keeps only the kerb track; checked below with its own queue.)
    for (const lz of lanes) {
      const [sx0, sz0] = W(0, lz);
      const [gx, gz] = W(sx * run, lz);
      if (blockedAt(nav, gx, gz) || !lineClear(nav, sx0, sz0, gx, gz, 0)) ok = false;
    }
    const qz = lanes[1] + ZONES.lane;
    const [qx, qzw] = W(sx * (run + ZONES.queueGap), qz);
    const [tx, tz] = W(sx * (run + ZONES.queueGap + ZONES.queueSpacing), qz);
    if (blockedAt(nav, qx, qzw) || !lineClear(nav, qx, qzw, tx, tz, 0)) ok = false;
    // Its gates, its tracks to them and its queue must keep off other zones' ground.
    if (ok) {
      const mine: number[][] = lanes.map((lz) => [...W(0, lz), ...W(sx * run, lz)]);
      mine.push([qx, qzw, tx, tz]);
      if (mine.some((seg) => others.some((o) => onZoneGround(o, seg)))) {
        ok = false;
        if (!ZONES.clashDeadEnds) clash = true;
      }
    }
    open[e] = ok;
    const [ux, uz] = W(sx, 0);
    queues[e] = ok ? { x: qx, z: qzw, ux: ux - b.x, uz: uz - b.z } : null;
    // As a dead end: the kerb track alone, its queue one lane out from it.
    const [dx, dz] = W(sx * (run + ZONES.queueGap), lanes[0] + ZONES.lane);
    const [k0x, k0z] = W(0, lanes[0]);
    const [kgx, kgz] = W(sx * run, lanes[0]);
    const deadOk =
      !blockedAt(nav, kgx, kgz) &&
      lineClear(nav, k0x, k0z, kgx, kgz, 0) &&
      !blockedAt(nav, dx, dz) &&
      !others.some((o) => onZoneGround(o, [k0x, k0z, kgx, kgz]) || onZoneGround(o, [dx, dz, dx + (ux - b.x) * ZONES.queueSpacing, dz + (uz - b.z) * ZONES.queueSpacing]));
    queuesDead[e] = deadOk ? { x: dx, z: dz, ux: ux - b.x, uz: uz - b.z } : null;
  }
  const track = (lz: number) => {
    const [ax, az] = W(-run, lz);
    const [bx, bz] = W(run, lz);
    return makeTrack([ax, az, bx, bz], [run]);
  };
  const key = `dock:${b.id}`;
  if (clash) return null;
  if (open[0] && open[1]) return { key, kind: 'dock', building: b.id, tracks: lanes.map(track), ends: [0, 1], deadEnd: false, queues };
  // A dead end: one track, in forwards and back out by the open end.
  const e = open[0] || queuesDead[0] ? 0 : open[1] || queuesDead[1] ? 1 : -1;
  if (e < 0) return null;
  const q = queuesDead[e] ?? queues[e];
  return { key, kind: 'dock', building: b.id, tracks: [track(lanes[0])], ends: [e], deadEnd: true, queues: e === 0 ? [q, null] : [null, q] };
}

/** Distance from point to segment. */
function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2)) : 0;
  return Math.hypot(ax + dx * t - px, az + dz * t - pz);
}

/** Does a segment [ax, az, bx, bz] come within a hauler's width of a zone's tracks or queues? */
function onZoneGround(z: Zone, seg: number[]): boolean {
  const near = ZONES.lane;
  const segs: number[][] = [];
  for (const t of z.tracks) for (let k = 2; k < t.pts.length; k += 2) segs.push([t.pts[k - 2], t.pts[k - 1], t.pts[k], t.pts[k + 1]]);
  for (const q of z.queues) if (q) segs.push([q.x, q.z, q.x + q.ux * ZONES.queueSpacing, q.z + q.uz * ZONES.queueSpacing]);
  const [ax, az, bx, bz] = seg;
  for (const o of segs) {
    // Closest approach of two segments: check each end against the other.
    const d = Math.min(segDist(ax, az, o[0], o[1], o[2], o[3]), segDist(bx, bz, o[0], o[1], o[2], o[3]), segDist(o[0], o[1], ax, az, bx, bz), segDist(o[2], o[3], ax, az, bx, bz));
    if (d < near || segmentsCross(ax, az, bx, bz, o[0], o[1], o[2], o[3])) return true;
  }
  return false;
}

function segmentsCross(ax: number, az: number, bx: number, bz: number, cx: number, cz: number, dx: number, dz: number): boolean {
  const den = (bx - ax) * (dz - cz) - (bz - az) * (dx - cx);
  if (Math.abs(den) < 1e-9) return false;
  const t = ((cx - ax) * (dz - cz) - (cz - az) * (dx - cx)) / den;
  const u = ((cx - ax) * (bz - az) - (cz - az) * (bx - ax)) / den;
  return t >= 0 && t <= 1 && u >= 0 && u <= 1;
}

/** Rebuild the zones from the buildings (when they change, and on load). */
export function rebuildZones(sim: Sim) {
  const z = sim.d.zones;
  const nav = sim.d.nav;
  for (const k of z.costed) nav.cost[k] -= ZONES.cost;
  z.costed = [];
  z.list = [];
  z.byKey.clear();
  z.byBuilding.clear();
  for (const b of sim.state.buildings) {
    const zone = dockZone(sim, b, z.list);
    if (!zone) continue;
    z.list.push(zone);
    z.byKey.set(zone.key, zone);
    z.byBuilding.set(b.id, zone);
  }
  // Zone ground costs extra in route planning, so nothing passes through a
  // zone it is not visiting.
  const n = nav.size;
  const seen = new Set<number>();
  for (const zone of z.list) {
    for (const t of zone.tracks) {
      for (let s = 0; s <= t.len; s += 0.5) {
        const [x, zz] = trackPoint(t, s);
        for (let dj = -1; dj <= 1; dj++) {
          for (let di = -1; di <= 1; di++) {
            const i = Math.floor(x) + di;
            const j = Math.floor(zz) + dj;
            if (i < 0 || j < 0 || i >= n || j >= n) continue;
            const k = j * n + i;
            if (seen.has(k)) continue;
            seen.add(k);
            nav.cost[k] += ZONES.cost;
            z.costed.push(k);
          }
        }
      }
    }
  }
  nav.version++;
  z.dirty = false;
  z.version++;
  // Haulers in or bound for a zone that no longer exists drop it.
  for (const h of sim.state.haulers) {
    if (h.zIn && !z.byKey.has(h.zIn.key)) h.zIn = null;
    if (h.zFor && !z.byKey.has(h.zFor.key)) h.zFor = null;
  }
  for (const key of Object.keys(sim.state.zones)) if (!z.byKey.has(key)) delete sim.state.zones[key];
}

export function zones(sim: Sim): ZoneSet {
  if (sim.d.zones.dirty) rebuildZones(sim);
  return sim.d.zones;
}

export function zoneState(sim: Sim, key: string): ZoneState {
  return (sim.state.zones[key] ??= { dir: 0, admitted: 0, flip: false });
}

// ---------------------------------------------------------------------------
// Queues and admission

/** Where a track begins for a hauler travelling `dir`, and how far along that is. */
export function entryS(t: Track, dir: number): number {
  return dir > 0 ? 0 : t.len;
}

/** Haulers queued at one end of a zone, first come first. */
export function queueAt(sim: Sim, key: string, end: number): Hauler[] {
  return sim.state.haulers
    .filter((h) => h.zFor && h.zFor.key === key && h.zFor.end === end && h.zFor.queuedAt >= 0)
    .sort((a, b) => a.zFor!.queuedAt - b.zFor!.queuedAt || a.id - b.id);
}

/** Where the k-th hauler in a queue waits. */
export function queueSlot(q: Queue, k: number): [number, number] {
  return [q.x + q.ux * ZONES.queueSpacing * k, q.z + q.uz * ZONES.queueSpacing * k];
}

/** Haulers inside a zone. */
export function occupants(sim: Sim, key: string): Hauler[] {
  return sim.state.haulers.filter((h) => h.zIn?.key === key);
}

/**
 * Update a zone's direction and turn-taking. Called each tick before anyone
 * asks to come in.
 */
export function updateZone(sim: Sim, zone: Zone) {
  const st = zoneState(sim, zone.key);
  const inside = occupants(sim, zone.key).length;
  const q = zone.ends.map((e) => queueAt(sim, zone.key, e).length);
  const endOf = (dir: number) => (dir > 0 ? 0 : 1);
  if (zone.deadEnd) {
    st.dir = zone.ends[0] === 0 ? 1 : -1;
    st.flip = false;
    return;
  }
  if (inside === 0) {
    if (st.flip || st.dir === 0) {
      // Empty: serve whichever end has been waiting, the other end if both.
      const cur = st.dir;
      const other = -cur;
      if (cur === 0) st.dir = q[0] >= q[1] ? 1 : -1;
      else if (q[endOf(other)] > 0) st.dir = other;
      st.admitted = 0;
      st.flip = false;
    }
  }
  if (st.dir !== 0 && !st.flip && ZONES.flipping) {
    const here = q[endOf(st.dir)];
    const there = q[endOf(-st.dir)];
    if (there > 0 && (st.admitted >= ZONES.turn || here === 0)) st.flip = true;
  }
}

/**
 * Ask to come in by `end`. Returns the track and stand to go to, or null.
 * On a yes the hauler's run is claimed at once (it becomes an occupant).
 */
export function admit(sim: Sim, zone: Zone, end: number): InZone | null {
  const st = zoneState(sim, zone.key);
  const dir = end === 0 ? 1 : -1;
  if (st.dir === 0) st.dir = dir;
  if (st.dir !== dir || st.flip) return null;
  const inside = occupants(sim, zone.key);
  if (zone.deadEnd && inside.length > 0) return null;
  // Travel distance from the entry, for a point s along the track.
  const u = (t: Track, s: number) => (dir > 0 ? s : t.len - s);
  const L = DRIVE.halfLength * 2;
  for (let ti = 0; ti < zone.tracks.length; ti++) {
    const t = zone.tracks[ti];
    const on = inside.filter((o) => o.zIn!.track === ti);
    // The way in must be clear of anyone still near the gate.
    if (on.some((o) => u(t, trackS(t, o.x, o.z)) < L + ZONES.entryClear)) continue;
    // The furthest free stand that nobody ahead of it is still heading for or working at.
    const order = t.stands.map((s, k) => ({ k, u: u(t, s) })).sort((a, b) => b.u - a.u);
    for (const { k, u: us } of order) {
      // Taken while someone is still on the way to this stand or one short of
      // it. Once they are working there or pulling out, the next may follow
      // them in and wait behind (their claim is released as their tail clears).
      const taken = on.some((o) => {
        if (o.zIn!.out || o.mode === 'loading' || o.mode === 'unloading') return ZONES.followIn ? false : u(t, trackS(t, o.x, o.z)) < us + L;
        return u(t, t.stands[o.zIn!.stand]) <= us + 0.01;
      });
      if (taken) continue;
      st.admitted++;
      return { key: zone.key, track: ti, dir, stand: k, out: false };
    }
  }
  return null;
}

/** Ticks a hauler has been queued (for reports). */
export function queuedFor(sim: Sim, h: Hauler): number {
  return h.zFor && h.zFor.queuedAt >= 0 ? sim.state.tick - h.zFor.queuedAt : 0;
}

