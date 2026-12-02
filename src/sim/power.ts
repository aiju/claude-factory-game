// Power networks (architecture doc, "Power"). Buildings within reach of each
// other, or of a pylon, are wired together automatically; pylons reach each
// other further. Each network shares its supply among what is working; when
// demand outruns supply everything on it slows in proportion (brownout).

import { BUILDINGS, type BuildingTypeId } from '../data/buildings';
import { LINK_TYPES } from '../data/links';
import { RECIPES } from '../data/recipes';
import { POWER } from '../data/tunables';
import { bodyOBB } from './build';
import { corners, obbOverlap, type OBB } from './geom';
import type { Building } from './types';
import type { Sim } from './world';

export interface PowerNet {
  supply: number;
  demand: number;
  /** min(1, supply / demand); 0 with no supply at all. */
  sat: number;
}

/** Derived from the buildings; rebuilt when one is placed or removed. */
export interface PowerGrid {
  /** Network index per building id. */
  net: Map<number, number>;
  /** Wires drawn between buildings: the shortest set that connects each network. */
  wires: [number, number][];
  /** Per network, as of the last tick. */
  nets: PowerNet[];
  dirty: boolean;
  /** Bumped on every rebuild, so the view knows to redraw wires. */
  version: number;
}

export function createGrid(): PowerGrid {
  return { net: new Map(), wires: [], nets: [], dirty: true, version: 0 };
}

function segDist(px: number, pz: number, ax: number, az: number, bx: number, bz: number): number {
  const dx = bx - ax;
  const dz = bz - az;
  const l2 = dx * dx + dz * dz;
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / l2)) : 0;
  return Math.hypot(ax + dx * t - px, az + dz * t - pz);
}

/** Gap between two footprints, metres (0 if they touch). */
export function footprintGap(a: OBB, b: OBB): number {
  if (obbOverlap(a, b, 0)) return 0;
  const ca = corners(a);
  const cb = corners(b);
  let d = Infinity;
  for (const [p, q] of [
    [ca, cb],
    [cb, ca],
  ]) {
    for (const [x, z] of p) {
      for (let k = 0; k < 4; k++) {
        const [ax, az] = q[k];
        const [bx, bz] = q[(k + 1) % 4];
        d = Math.min(d, segDist(x, z, ax, az, bx, bz));
      }
    }
  }
  return d;
}

type Node = Pick<Building, 'type' | 'x' | 'z' | 'rot'>;

/** How far apart two buildings are for wiring, or null if out of reach. */
export function wireGap(a: Node, b: Node): number | null {
  if (a.type === 'pylon' && b.type === 'pylon') {
    const d = Math.hypot(a.x - b.x, a.z - b.z);
    return d <= POWER.pylonReach ? d : null;
  }
  const g = footprintGap(bodyOBB(BUILDINGS[a.type], a.x, a.z, a.rot), bodyOBB(BUILDINGS[b.type], b.x, b.z, b.rot));
  return g <= POWER.reach ? g : null;
}

/** Buildings a new one at this pose would be wired to (for the placement ghost). */
export function wiresFor(sim: Sim, type: BuildingTypeId, x: number, z: number, rot: number): Building[] {
  const probe: Node = { type, x, z, rot };
  return sim.state.buildings.filter((b) => wireGap(probe, b) !== null);
}

/** Would a building here be on a network with any supply? */
export function poweredAt(sim: Sim, type: BuildingTypeId, x: number, z: number, rot: number): boolean {
  if (sim.d.power.dirty) rebuildGrid(sim);
  const g = sim.d.power;
  return wiresFor(sim, type, x, z, rot).some((b) => g.net.has(b.id) && suppliesAnything(sim, g.net.get(b.id)!));
}

/** Does a network contain anything that can supply power (whether or not it is right now)? */
function suppliesAnything(sim: Sim, net: number): boolean {
  for (const b of sim.state.buildings) {
    if (sim.d.power.net.get(b.id) !== net) continue;
    if (BUILDINGS[b.type].supply || b.type === 'generator') return true;
  }
  return false;
}

/** Union-find over the wiring graph; the wires kept are a minimum spanning forest. */
export function rebuildGrid(sim: Sim) {
  const bs = sim.state.buildings;
  const n = bs.length;
  const parent = bs.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  const edges: [number, number, number][] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const a = bs[i];
      const b = bs[j];
      // Cheap reject before the footprint test.
      if (Math.hypot(a.x - b.x, a.z - b.z) > POWER.pylonReach + 30) continue;
      const g = wireGap(a, b);
      if (g !== null) edges.push([g, i, j]);
    }
  }
  edges.sort((p, q) => p[0] - q[0] || p[1] - q[1] || p[2] - q[2]);
  const wires: [number, number][] = [];
  for (const [, i, j] of edges) {
    const ri = find(i);
    const rj = find(j);
    if (ri === rj) continue;
    parent[Math.max(ri, rj)] = Math.min(ri, rj);
    wires.push([bs[i].id, bs[j].id]);
  }
  const grid = sim.d.power;
  grid.net.clear();
  const index = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!index.has(r)) index.set(r, index.size);
    grid.net.set(bs[i].id, index.get(r)!);
  }
  grid.wires = wires;
  grid.nets = Array.from({ length: index.size }, () => ({ supply: 0, demand: 0, sat: 1 }));
  grid.dirty = false;
  grid.version++;
}

/**
 * Before buildings tick: add up supply and demand on each network (demand
 * from what was working last tick) and set each building's share.
 */
export function tickPower(sim: Sim) {
  const g = sim.d.power;
  if (g.dirty) rebuildGrid(sim);
  for (const net of g.nets) {
    net.supply = 0;
    net.demand = 0;
  }
  for (const b of sim.state.buildings) {
    const net = g.nets[g.net.get(b.id)!];
    const def = BUILDINGS[b.type];
    net.supply += def.supply ?? 0;
    if (b.type === 'generator' && b.crafting && b.recipe) net.supply += RECIPES[b.recipe].power ?? 0;
    if (def.power && b.status === 'working') net.demand += def.power;
  }
  for (const l of sim.state.links) {
    if (l.items.length === 0) continue;
    const net = g.nets[g.net.get(l.from) ?? -1];
    if (net) net.demand += LINK_TYPES[l.type].power;
  }
  for (const net of g.nets) net.sat = net.supply <= 0 ? 0 : net.demand <= 0 ? 1 : Math.min(1, net.supply / net.demand);
  for (const b of sim.state.buildings) b.power = g.nets[g.net.get(b.id)!].sat;
}

/** The network a building is on, as of the last tick. */
export function netOf(sim: Sim, id: number): PowerNet | null {
  const k = sim.d.power.net.get(id);
  return k === undefined ? null : (sim.d.power.nets[k] ?? null);
}


/** Is a building on a network with anything that supplies power? */
export function connectedToSupply(sim: Sim, id: number): boolean {
  if (sim.d.power.dirty) rebuildGrid(sim);
  const k = sim.d.power.net.get(id);
  return k !== undefined && suppliesAnything(sim, k);
}
