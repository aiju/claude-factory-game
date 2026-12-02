import { describe, expect, it } from 'vitest';
import { BUILDINGS } from '../src/data/buildings';
import { POWER } from '../src/data/tunables';
import { exec } from '../src/sim/commands';
import { checkReservations } from '../src/sim/haul';
import { connectedToSupply, netOf, wireGap } from '../src/sim/power';
import { createSim, deserialise, hubOf, run, serialise, type Sim } from '../src/sim/world';
import { b, must } from './helpers';

/** A row of smelters behind the hub, all within reach of it (and of each other). */
function smelterRow(sim: Sim, n: number): number[] {
  const ids: number[] = [];
  for (let k = 0; k < n; k++) ids.push(must(sim, { type: 'place', building: 'smelter', x: 107 + k * 6, z: 114, rot: Math.PI }));
  return ids;
}

/** Run, keeping the smelters fed and emptied by hand, so only power limits them. */
function runFed(sim: Sim, ids: number[], seconds: number) {
  for (let t = 0; t < seconds; t++) {
    for (const id of ids) {
      const s = b(sim, id);
      s.inp.ore!.n = s.inp.ore!.cap;
      s.out.plate!.n = 0;
    }
    run(sim, 30);
  }
}

describe('M5: power', () => {
  it('wires buildings within reach to the hub, and leaves one further off unpowered', () => {
    const sim = createSim();
    sim.state.haulers.length = 0;
    const near = must(sim, { type: 'place', building: 'smelter', x: 113, z: 114, rot: Math.PI });
    const far = must(sim, { type: 'place', building: 'smelter', x: 100, z: 142, rot: 0 });
    must(sim, { type: 'debugFill', id: near });
    must(sim, { type: 'debugFill', id: far });
    run(sim, 30 * 10);
    expect(connectedToSupply(sim, near)).toBe(true);
    expect(connectedToSupply(sim, far)).toBe(false);
    expect(b(sim, near).made).toBeGreaterThan(1);
    expect(b(sim, far).status).toBe('unpowered');
    expect(b(sim, far).made).toBe(0);
    expect(b(sim, far).power).toBe(0);
  });

  it('a pylon bridges the gap', () => {
    const sim = createSim();
    sim.state.haulers.length = 0;
    must(sim, { type: 'place', building: 'smelter', x: 107, z: 114, rot: Math.PI });
    const far = must(sim, { type: 'place', building: 'smelter', x: 100, z: 142, rot: 0 });
    must(sim, { type: 'debugFill', id: far });
    run(sim, 30);
    expect(b(sim, far).status).toBe('unpowered');
    // Within 12 m of the hub and of the far smelter.
    must(sim, { type: 'place', building: 'pylon', x: 110, z: 136, rot: 0 });
    run(sim, 30 * 10);
    expect(connectedToSupply(sim, far)).toBe(true);
    expect(b(sim, far).made).toBeGreaterThan(1);
  });

  it('pylons reach each other further than buildings reach', () => {
    const p = (x: number) => ({ type: 'pylon' as const, x, z: 100, rot: 0 });
    expect(wireGap(p(0), p(POWER.pylonReach - 1))).not.toBeNull();
    expect(wireGap(p(0), p(POWER.pylonReach + 1))).toBeNull();
    const s = (x: number) => ({ type: 'smelter' as const, x, z: 100, rot: 0 });
    // Footprint to footprint: 5 m wide smelters, 11 m and 13 m apart.
    expect(wireGap(s(0), s(16))).not.toBeNull();
    expect(wireGap(s(0), s(18))).toBeNull();
  });

  it('a factory that outgrows the hub slows down, in proportion', () => {
    const small = createSim();
    small.state.haulers.length = 0;
    const a = smelterRow(small, 4);
    runFed(small, a, 60);
    const big = createSim();
    big.state.haulers.length = 0;
    const c = smelterRow(big, 8);
    runFed(big, c, 60);
    const hub = netOf(big, big.state.hub)!;
    expect(hub.demand).toBe(8 * BUILDINGS.smelter.power!);
    expect(hub.sat).toBeCloseTo(BUILDINGS.hub.supply! / hub.demand, 5);
    const perSmall = b(small, a[0]).made;
    const perBig = b(big, c[0]).made;
    expect(perSmall).toBeGreaterThanOrEqual(14);
    expect(perBig / perSmall).toBeGreaterThan(0.65);
    expect(perBig / perSmall).toBeLessThan(0.85);
  });

  it('a coal-fed generator restores it', () => {
    const sim = createSim();
    const ids = smelterRow(sim, 8);
    must(sim, { type: 'debugStock', item: 'coal', n: 60 });
    const gen = must(sim, { type: 'place', building: 'generator', x: 140, z: 140, rot: 0 });
    runFed(sim, ids, 30);
    expect(b(sim, gen).made + (b(sim, gen).crafting ? 1 : 0)).toBeGreaterThan(0);
    const net = netOf(sim, sim.state.hub)!;
    expect(netOf(sim, gen)).toBe(net);
    expect(net.supply).toBe(BUILDINGS.hub.supply! + 20);
    expect(net.sat).toBe(1);
    const before = ids.map((id) => b(sim, id).made);
    runFed(sim, ids, 40);
    const per = ids.map((id, k) => b(sim, id).made - before[k]);
    // Full speed: one craft every 4 s.
    for (const n of per) expect(n).toBeGreaterThanOrEqual(9);
    expect(checkReservations(sim)).toEqual([]);
  });

  it('a link stops when its source has no power', () => {
    const sim = createSim();
    sim.state.haulers.length = 0;
    const far = must(sim, { type: 'place', building: 'smelter', x: 100, z: 142, rot: 0 });
    const near = must(sim, { type: 'place', building: 'smelter', x: 113, z: 114, rot: Math.PI });
    void near;
    const s = b(sim, far);
    s.out.plate = { n: 6, r: 0, cap: 6, since: -1 };
    const fab = must(sim, { type: 'place', building: 'fabricator', x: 92, z: 152, rot: 0 });
    const r = exec(sim, { type: 'link', from: far, to: fab });
    expect(r.ok).toBe(true);
    run(sim, 30 * 20);
    expect(sim.state.links[0].moved).toBe(0);
  });

  it('demolishing a pylon cuts off what it fed; power survives a save and load', () => {
    const sim = createSim();
    sim.state.haulers.length = 0;
    must(sim, { type: 'place', building: 'smelter', x: 107, z: 114, rot: Math.PI });
    const far = must(sim, { type: 'place', building: 'smelter', x: 100, z: 142, rot: 0 });
    const pylon = must(sim, { type: 'place', building: 'pylon', x: 110, z: 136, rot: 0 });
    must(sim, { type: 'debugFill', id: far });
    run(sim, 30 * 3);
    const copy = deserialise(serialise(sim));
    run(sim, 200);
    run(copy, 200);
    expect(serialise(copy)).toBe(serialise(sim));
    must(sim, { type: 'demolish', id: pylon });
    run(sim, 30 * 5);
    expect(b(sim, far).status).toBe('unpowered');
    expect(hubOf(sim).power).toBe(1);
  });
});
