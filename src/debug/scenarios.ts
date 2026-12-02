// Debug scenarios for screenshots and manual testing: a list of commands.
// Selected with ?scenario=name.

import type { Command } from '../sim/commands';
import type { Game } from '../game';
import type { ItemId } from '../data/items';

const D = Math.PI / 180;

export const SCENARIOS: Record<string, () => Command[]> = {
  /** M1: one of each building, inputs filled by hand. Haulers removed. */
  m1: () => [
    { type: 'place', building: 'extractor', x: 152, z: 104, rot: 20 * D },
    { type: 'place', building: 'smelter', x: 141, z: 110, rot: 0 },
    { type: 'place', building: 'fabricator', x: 158, z: 118, rot: -30 * D },
    { type: 'place', building: 'fabricator', x: 136, z: 100, rot: 0, recipe: 'frame' },
  ],
  /** Design showroom: one of each building with full trays, and haulers posed nearby. */
  showroom: () => [
    { type: 'place', building: 'extractor', x: 152, z: 104, rot: 20 * D },
    { type: 'place', building: 'smelter', x: 141, z: 108, rot: 0 },
    { type: 'place', building: 'fabricator', x: 152, z: 116, rot: 0 },
  ],
  /** M2: extractor → smelter → fabricator → hub, haulers only. */
  m2: () => [
    { type: 'place', building: 'extractor', x: 152, z: 104, rot: -60 * D },
    { type: 'place', building: 'extractor', x: 157, z: 107, rot: -20 * D },
    { type: 'place', building: 'smelter', x: 141, z: 112, rot: 150 * D },
    { type: 'place', building: 'smelter', x: 147, z: 119, rot: 180 * D },
    { type: 'place', building: 'fabricator', x: 112, z: 116, rot: 90 * D },
  ],
  /** As m2 but with two haulers, to show starving and blocking. */
  'm2-small': () => SCENARIOS.m2(),
  /** Hauler faces, one of each, lined up for a close look (see main.ts). */
  faces: () => [],
  /** M3: the M2 chain, run for ten minutes, then everything demolished (roads fading). */
  'm3-fade': () => SCENARIOS.m2(),
  /**
   * M3: a wall of buildings between the hub and seven smelters, with one
   * narrow gap. The hub is stocked with ore; 30 haulers carry it through.
   */
  'm3-gap': () => gapScenario(),
  /** M4: the M2 chain run for six minutes on haulers, then its four busy flows put on conveyors. */
  m4: () => SCENARIOS.m2(),
  /** M4: an extractor and a smelter side by side, joined by an arm. */
  'm4-arm': () => [
    { type: 'place', building: 'extractor', x: 152, z: 104, rot: 0 },
    { type: 'place', building: 'smelter', x: 145.5, z: 104, rot: 0 },
  ],
  /** M4: two smelter → fabricator conveyors crossing; ore from the hub by hauler. */
  'm4-cross': () => [
    { type: 'place', building: 'smelter', x: 104, z: 100, rot: 90 * D },
    { type: 'place', building: 'fabricator', x: 146, z: 98, rot: -90 * D },
    { type: 'place', building: 'smelter', x: 126, z: 88, rot: 0 },
    { type: 'place', building: 'fabricator', x: 128, z: 112, rot: 180 * D },
    { type: 'debugStock', item: 'ore', n: 400 },
  ],
  /**
   * M3.6: the M2 chain laid out with room, each dock facing open ground, and
   * pylons to carry power that far. The hub is then what limits it.
   */
  'm36-roomy': () => [
    { type: 'place', building: 'extractor', x: 149, z: 102, rot: -90 * D },
    { type: 'place', building: 'extractor', x: 155, z: 107, rot: 0 },
    { type: 'place', building: 'smelter', x: 134, z: 100, rot: 0 },
    { type: 'place', building: 'smelter', x: 160, z: 124, rot: -90 * D },
    { type: 'place', building: 'fabricator', x: 112, z: 116, rot: 90 * D },
    ...([[137, 116], [141, 96], [152, 97], [163, 113], [120, 123]] as const).map(([x, z]): Command => ({ type: 'place', building: 'pylon', x, z, rot: 0 })),
  ],
  /** M3.6: two smelters in open ground fed from the hub's stock: a dock with room for its zone. */
  'm36-open': () => [
    { type: 'place', building: 'smelter', x: 147, z: 140, rot: 0 },
    { type: 'place', building: 'smelter', x: 109, z: 140, rot: 0 },
    { type: 'debugStock', item: 'ore', n: 5000 },
  ],
  /**
   * M5: eight smelters behind the hub, more than it can power. Kept fed and
   * emptied by hand, without haulers, so the picture is about power alone.
   */
  'm5-brownout': () => [0, 1, 2, 3, 4, 5, 6, 7].map((k): Command => ({ type: 'place', building: 'smelter', x: 107 + k * 6, z: 114, rot: Math.PI })),
  /** M5: as m5-brownout, with a coal-fed generator beside the hub. */
  'm5-generator': () => [...SCENARIOS['m5-brownout'](), { type: 'place', building: 'generator', x: 140, z: 140, rot: 0 }],
  /** M5: a smelter out of reach and unpowered, another reached by a line of pylons. */
  'm5-pylons': () => [
    { type: 'place', building: 'smelter', x: 100, z: 142, rot: 0 },
    { type: 'place', building: 'pylon', x: 110, z: 136, rot: 0 },
    { type: 'place', building: 'pylon', x: 108, z: 160, rot: 0 },
    { type: 'place', building: 'pylon', x: 104, z: 184, rot: 0 },
    { type: 'place', building: 'smelter', x: 114, z: 190, rot: 0 },
    { type: 'place', building: 'smelter', x: 140, z: 160, rot: 0 },
    { type: 'debugStock', item: 'ore', n: 500 },
  ],
};

/** Links made after a scenario's buildings, by index into the ids it placed. */
const SCENARIO_LINKS: Record<string, [number, number][]> = {
  m4: [
    [0, 2],
    [1, 3],
    [2, 4],
    [3, 4],
  ],
  'm4-arm': [[0, 1]],
  'm4-cross': [
    [0, 1],
    [2, 3],
  ],
};

/** Shared with tests/m3.test.ts. */
export function gapScenario(gapX = 136, gapW = 3, extraHaulers = 24): Command[] {
  const cmds: Command[] = [];
  for (const [x, z] of [[124, 100], [132, 100], [140, 100], [148, 100], [128, 88], [136, 88], [120, 88]]) {
    cmds.push({ type: 'place', building: 'smelter', x, z, rot: 0 });
  }
  for (let x = gapX - gapW / 2 - 4; x > 72; x -= 8) cmds.push({ type: 'place', building: 'fabricator', x, z: 114, rot: Math.PI });
  for (let x = gapX + gapW / 2 + 4; x < 196; x += 8) cmds.push({ type: 'place', building: 'fabricator', x, z: 114, rot: Math.PI });
  cmds.push({ type: 'debugAddHaulers', count: extraHaulers }, { type: 'debugStock', item: 'ore', n: 5000 });
  return cmds;
}

export function runScenario(game: Game, name: string) {
  const make = SCENARIOS[name];
  if (!make) return;
  if (name === 'm1' || name === 'm5-brownout' || name === 'm5-generator') game.sim.state.haulers.length = 0;
  if (name === 'm2-small') game.sim.state.haulers.length = 2;
  const ids: number[] = [];
  for (const cmd of make()) {
    const r = game.command(cmd);
    if (!r.ok) console.warn(`scenario ${name}: ${cmd.type} refused: ${r.reason}`);
    else if (r.id) ids.push(r.id);
  }
  if (name === 'm1' || name === 'showroom') for (const id of ids) game.command({ type: 'debugFill', id });
  if (name === 'faces') {
    game.sim.state.haulers.slice(0, 4).forEach((h, i) => {
      Object.assign(h, { x: 140 + i * 2.2, z: 140, heading: (200 - i * 8) * D, mode: 'home', path: [], hold: 0 });
    });
    game.sim.state.haulers.length = 4;
  }
  if (name === 'm4') game.warp(30 * 360);
  if (name === 'm5-brownout' || name === 'm5-generator') {
    // A minute or so of work, topping up and emptying by hand every few seconds.
    for (let k = 0; k < 25; k++) {
      for (const id of ids) {
        game.command({ type: 'debugFill', id });
        game.command({ type: 'debugClearOutputs', id });
      }
      game.warp(30 * 3);
    }
    for (const id of ids) game.command({ type: 'debugFill', id });
  }
  for (const [a, b] of SCENARIO_LINKS[name] ?? []) {
    const r = game.command({ type: 'link', from: ids[a], to: ids[b] });
    if (!r.ok) console.warn(`scenario ${name}: link refused: ${r.reason}`);
  }
  if (name === 'm3-fade') {
    game.warp(30 * 600);
    for (const id of ids) game.command({ type: 'demolish', id });
  }
  if (name === 'showroom') {
    // A still life. Run the buildings briefly without haulers so they are
    // caught mid-craft, then pose everything by poking state directly.
    const st = game.sim.state;
    const fleet = st.haulers.splice(0);
    game.warp(100);
    st.haulers.push(...fleet);
    for (const b of st.buildings) {
      const outs = Object.values(b.out);
      outs.forEach((s) => (s.n = 5));
      if (b.store) Object.values(b.store).forEach((s, k) => (s.n = [30, 14, 6, 22, 9, 3][k % 6]));
    }
    const poses: [number, number, number, ItemId | null, number][] = [
      [140, 116, 40, 'ore', 4],
      [142.6, 116.6, -150, 'plate', 4],
      [137.5, 117.5, 100, null, 0],
      [144, 119.5, -20, 'part', 3],
      [139.5, 120.5, 170, 'frame', 2],
      [146.5, 116.5, -80, 'coal', 4],
    ];
    st.haulers.forEach((h, i) => {
      const p = poses[i % poses.length];
      h.x = p[0];
      h.z = p[1];
      h.heading = p[2] * D;
      h.cargo = p[3];
      h.cargoN = p[4];
    });
  }
}
