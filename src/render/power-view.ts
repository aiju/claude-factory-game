// The power overlay: where each network reaches. The outline of everything
// within wiring reach of a network's buildings, coloured by how that network
// is doing (cyan: enough, hazard yellow: brownout, fault red: no supply), and,
// dimmer, how far its pylons reach to the next pylon. Reads only.

import * as THREE from 'three';
import { BUILDINGS } from '../data/buildings';
import { POWER } from '../data/tunables';
import { buildingBody } from '../sim/build';
import { toLocal, toWorld, type OBB } from '../sim/geom';
import { netOf } from '../sim/power';
import { heightAt } from '../sim/terrain';
import type { Building } from '../sim/types';
import type { Sim } from '../sim/world';
import { PALETTE } from './palette';

/** Distance from a point to a footprint (0 inside). */
function gapTo(o: OBB, x: number, z: number): number {
  const [lx, lz] = toLocal(o.cx, o.cz, o.rot, x, z);
  const dx = Math.max(0, Math.abs(lx) - o.hx);
  const dz = Math.max(0, Math.abs(lz) - o.hz);
  return Math.hypot(dx, dz);
}

/** Points around a footprint at distance r: straight sides joined by quarter arcs. */
function outline(o: OBB, r: number): [number, number][] {
  const pts: [number, number][] = [];
  const cs: [number, number, number][] = [
    [o.hx, o.hz, 0],
    [-o.hx, o.hz, Math.PI / 2],
    [-o.hx, -o.hz, Math.PI],
    [o.hx, -o.hz, (3 * Math.PI) / 2],
  ];
  const arcSteps = Math.max(4, Math.ceil((r * Math.PI) / 2 / 1.5));
  for (let c = 0; c < 4; c++) {
    const [lx, lz, a0] = cs[c];
    for (let k = 0; k <= arcSteps; k++) {
      const a = a0 + ((Math.PI / 2) * k) / arcSteps;
      // Local frame: x across, z along; angle measured from +x towards +z.
      pts.push(toWorld(o.cx, o.cz, o.rot, lx + Math.cos(a) * r, lz + Math.sin(a) * r));
    }
    // The straight side to the next arc, split so it can follow the ground.
    const [nx, nz] = cs[(c + 1) % 4];
    const ex = lx + Math.cos(a0 + Math.PI / 2) * r;
    const ez = lz + Math.sin(a0 + Math.PI / 2) * r;
    const fx = nx + Math.cos(a0 + Math.PI / 2) * r;
    const fz = nz + Math.sin(a0 + Math.PI / 2) * r;
    const len = Math.hypot(fx - ex, fz - ez);
    const n = Math.ceil(len / 1.5);
    for (let k = 1; k < n; k++) pts.push(toWorld(o.cx, o.cz, o.rot, ex + ((fx - ex) * k) / n, ez + ((fz - ez) * k) / n));
  }
  return pts;
}

export class PowerView {
  private lines: THREE.LineSegments;
  private key = '';
  private acc = Infinity;
  overlay = false;

  constructor(
    private sim: Sim,
    parent: THREE.Object3D,
  ) {
    const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.95, depthTest: false });
    this.lines = new THREE.LineSegments(new THREE.BufferGeometry(), mat);
    this.lines.frustumCulled = false;
    this.lines.renderOrder = 11;
    this.lines.visible = false;
    parent.add(this.lines);
  }

  setSim(sim: Sim) {
    this.sim = sim;
    this.key = '';
  }

  setOverlay(on: boolean) {
    this.overlay = on;
    this.lines.visible = on;
    this.key = '';
  }

  update(dt: number) {
    if (!this.overlay) return;
    this.acc += dt;
    if (this.acc < 0.3) return;
    this.acc = 0;
    const sim = this.sim;
    const grid = sim.d.power;
    // Redraw when the grid or any network's state changes.
    const state = sim.state.buildings.map((b) => (netOf(sim, b.id)?.sat ?? 0).toFixed(2)).join(',');
    const key = `${grid.version}:${state}`;
    if (key === this.key) return;
    this.key = key;
    const t = sim.d.terrain;
    const pos: number[] = [];
    const col: number[] = [];
    const c = new THREE.Color();
    const colourOf = (b: Building) => {
      const n = netOf(sim, b.id);
      if (!n || n.supply <= 0) return PALETTE.fault;
      return n.sat < 1 ? PALETTE.hazard : PALETTE.power;
    };
    const body = new Map(sim.state.buildings.map((b) => [b.id, buildingBody(b)]));
    const sameNet = (a: Building, b: Building) => grid.net.get(a.id) === grid.net.get(b.id);
    const draw = (b: Building, r: number, dim: number, pylonsOnly: boolean, dashed = false) => {
      const o = body.get(b.id)!;
      const pts = outline(o, r);
      c.setHex(colourOf(b)).multiplyScalar(dim);
      // Only the outer edge of the network's reach: skip what lies within
      // reach of another building on the same network.
      const inside = (x: number, z: number) =>
        sim.state.buildings.some((q) => q !== b && sameNet(q, b) && (!pylonsOnly || q.type === 'pylon') && gapTo(body.get(q.id)!, x, z) < r - 0.05);
      for (let k = 0; k < pts.length; k++) {
        const [ax, az] = pts[k];
        const [bx, bz] = pts[(k + 1) % pts.length];
        if (dashed && k % 2 === 1) continue;
        if (inside((ax + bx) / 2, (az + bz) / 2)) continue;
        pos.push(ax, heightAt(t, ax, az) + 0.25, az, bx, heightAt(t, bx, bz) + 0.25, bz);
        col.push(c.r, c.g, c.b, c.r, c.g, c.b);
      }
    };
    for (const b of sim.state.buildings) {
      draw(b, POWER.reach, 1, false);
      if (b.type === 'pylon') draw(b, POWER.pylonReach - BUILDINGS.pylon.w / 2, 0.6, true, true);
    }
    const geo = this.lines.geometry;
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setDrawRange(0, pos.length / 3);
  }
}

