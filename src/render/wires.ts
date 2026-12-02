// Power wires: a sagging cable for each wire in the sim's power grid, from
// insulator to insulator. Rebuilt when the grid changes. Reads only.

import * as THREE from 'three';
import type { Sim } from '../sim/world';
import { Builder, kitMaterial } from './kit';
import type { BuildingModel } from './models';

const tmp = new THREE.Vector3();

export class WireView {
  readonly group = new THREE.Group();
  private mesh: THREE.Mesh | null = null;
  private key = '';

  constructor(
    private sim: Sim,
    private template: (type: import('../data/buildings').BuildingTypeId) => BuildingModel,
  ) {}

  setSim(sim: Sim) {
    this.sim = sim;
    this.key = '';
  }

  /** World position of a building's wire attachment. */
  private attach(id: number, out: THREE.Vector3): boolean {
    const b = this.sim.d.byId.get(id);
    if (!b) return false;
    const w = this.template(b.type).wireAt;
    const c = Math.cos(b.rot);
    const s = Math.sin(b.rot);
    out.set(b.x + w.x * c + w.z * s, b.y + w.y, b.z - w.x * s + w.z * c);
    return true;
  }

  update() {
    const g = this.sim.d.power;
    const key = `${g.version}:${g.wires.length}:${this.sim.state.buildings.length}`;
    if (key === this.key) return;
    this.key = key;
    if (this.mesh) {
      this.group.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    if (g.wires.length === 0) return;
    const B = new Builder();
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    for (const [ia, ib] of g.wires) {
      if (!this.attach(ia, a) || !this.attach(ib, b)) continue;
      const len = a.distanceTo(b);
      const sag = 0.15 + len * 0.035;
      const n = Math.max(4, Math.ceil(len / 1.5));
      let px = a.x;
      let py = a.y;
      let pz = a.z;
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        tmp.lerpVectors(a, b, t);
        tmp.y -= sag * 4 * t * (1 - t);
        B.beam('structure', [px, py, pz], [tmp.x, tmp.y, tmp.z], 0.035, { round: true, segs: 4 });
        px = tmp.x;
        py = tmp.y;
        pz = tmp.z;
      }
    }
    if (B.isEmpty()) return;
    this.mesh = B.build(kitMaterial());
    this.mesh.receiveShadow = false;
    this.group.add(this.mesh);
  }
}
