import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PARKING, ZONES } from '../src/data/tunables';
import { SCENARIOS } from '../src/debug/scenarios';
import { exec } from '../src/sim/commands';
import { checkReservations } from '../src/sim/haul';
import { zones } from '../src/sim/zones';
import { createSim, deserialise, hubOf, run, serialise, type Sim } from '../src/sim/world';

// The hub forecourt zone is off by default (it misses its targets; see
// docs/notes.md). These tests switch it on, with parking off the forecourt.
const saved = { zones: { ...ZONES }, parking: { ...PARKING } };
beforeAll(() => {
  Object.assign(ZONES, { hub: true });
  Object.assign(PARKING, { front: 0, side: 0, behindRowGap: 7 });
});
afterAll(() => {
  Object.assign(ZONES, saved.zones);
  Object.assign(PARKING, saved.parking);
});

function m2(fleet: number): Sim {
  const sim = createSim();
  for (const c of SCENARIOS.m2()) exec(sim, c);
  const extra = fleet - sim.state.haulers.length;
  if (extra > 0) exec(sim, { type: 'debugAddHaulers', count: extra });
  else sim.state.haulers.length = fleet;
  return sim;
}

describe('M3.6: hub forecourt zone', () => {
  it('lays three tracks across the hub front', () => {
    const sim = m2(6);
    const z = zones(sim).byBuilding.get(sim.state.hub);
    expect(z).toBeDefined();
    expect(z!.kind).toBe('hub');
    expect(z!.tracks.length).toBe(ZONES.hubRows.length);
    for (const t of z!.tracks) expect(t.stands.length).toBe(ZONES.hubStands.length);
  });

  it('one hauler at a stand at a time, one way through, and parts keep arriving', () => {
    const sim = m2(12);
    const key = `hub:${sim.state.hub}`;
    let maxAtStand = 0;
    let wrongWay = 0;
    let admitted = 0;
    const seen = new Set<number>();
    for (let t = 0; t < 30 * 60 * 5; t++) {
      run(sim, 1);
      const at = new Map<string, number>();
      for (const h of sim.state.haulers) {
        if (h.zIn?.key !== key) continue;
        if (!seen.has(h.id)) {
          seen.add(h.id);
          admitted++;
        }
        if (h.mode === 'loading' || h.mode === 'unloading') {
          const s = `${h.zIn.track}:${h.zIn.stand}`;
          at.set(s, (at.get(s) ?? 0) + 1);
        }
        if (h.zIn.dir !== (ZONES.oneWayEnd === 0 ? 1 : -1)) wrongWay++;
      }
      for (const h of sim.state.haulers) if (h.zIn?.key !== key) seen.delete(h.id);
      for (const n of at.values()) maxAtStand = Math.max(maxAtStand, n);
    }
    expect(maxAtStand).toBe(1);
    expect(wrongWay).toBe(0);
    expect(admitted).toBeGreaterThan(30);
    expect(hubOf(sim).store!.part?.n ?? 0).toBeGreaterThan(15);
    expect(checkReservations(sim)).toEqual([]);
  });

  it('survives a save and load mid-visit', () => {
    const sim = m2(12);
    run(sim, 30 * 90);
    const copy = deserialise(serialise(sim));
    run(sim, 30 * 20);
    run(copy, 30 * 20);
    expect(serialise(copy)).toBe(serialise(sim));
  });
});
