import type { Command } from '../src/sim/commands';
import { exec } from '../src/sim/commands';
import { connectedToSupply } from '../src/sim/power';
import type { Sim } from '../src/sim/world';

/** Apply a command now and insist it succeeds. Returns the new id, if any. */
export function must(sim: Sim, cmd: Command): number {
  const r = exec(sim, cmd);
  if (!r.ok) throw new Error(`${cmd.type} refused: ${r.reason}`);
  return r.id ?? 0;
}

export function b(sim: Sim, id: number) {
  const x = sim.d.byId.get(id);
  if (!x) throw new Error(`no building ${id}`);
  return x;
}

/**
 * Wire a building to the hub's network with pylons, the way a player would:
 * along the line from the hub towards it, stepping aside where a pylon won't go.
 */
export function powerUp(sim: Sim, id: number) {
  const hub = sim.d.byId.get(sim.state.hub)!;
  const target = b(sim, id);
  const dist = Math.hypot(target.x - hub.x, target.z - hub.z);
  const ux = (target.x - hub.x) / dist;
  const uz = (target.z - hub.z) / dist;
  for (let s = 12; !connectedToSupply(sim, id) && s < dist + 12; s += 9) {
    let placed = false;
    for (const off of [0, 2, -2, 4, -4, 6, -6]) {
      const x = hub.x + ux * s - uz * off;
      const z = hub.z + uz * s + ux * off;
      if (exec(sim, { type: 'place', building: 'pylon', x, z, rot: 0 }).ok) {
        placed = true;
        break;
      }
    }
    if (!placed) throw new Error(`no room for a pylon ${s} m out`);
  }
  if (!connectedToSupply(sim, id)) throw new Error('could not wire it up');
}
