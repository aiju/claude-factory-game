// DOM overlay: info bar, time controls, build bar, selection panel, ghost label.

import * as THREE from 'three';
import { BUILDINGS, BUILD_BAR } from '../data/buildings';
import { ITEMS, ITEM_IDS, type ItemId } from '../data/items';
import { RECIPES, type RecipeDef } from '../data/recipes';
import { TICK_RATE } from '../data/tunables';
import type { Game, Speed } from '../game';
import type { Tools } from '../input/tools';
import type { GhostView } from '../render/ghost';
import type { GroundView } from '../render/ground-view';
import type { LogisticsView } from '../render/logistics';
import type { PowerView } from '../render/power-view';
import { netOf } from '../sim/power';
import { LINK_TYPES } from '../data/links';
import { carries, linkFed } from '../sim/links';
import { lowerName } from '../sim/build';
import type { Link } from '../sim/types';
import { ITEM_COLOURS, css } from '../render/palette';
import { craftTicks } from '../sim/prod';
import type { Building, Slot } from '../sim/types';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, parent?: HTMLElement): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  parent?.appendChild(e);
  return e;
}

function esc(s: string) {
  return s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
}

function itemName(item: ItemId) {
  return ITEMS[item].name.toLowerCase();
}

function dot(item: ItemId) {
  return `<span class="dot" style="background:${css(ITEM_COLOURS[item])}"></span>`;
}

export function statusText(b: Building): string {
  switch (b.status) {
    case 'working':
      return 'Working';
    case 'idle':
      return 'Idle';
    case 'starved':
      return b.missing ? `Starved: needs ${itemName(b.missing)}` : 'Starved';
    case 'blocked':
      return 'Blocked: output full';
    case 'unpowered':
      return 'Unpowered';
  }
}

export function recipeText(r: RecipeDef, b?: Building): string {
  const side = (m: Partial<Record<ItemId, number>>) =>
    (Object.entries(m) as [ItemId, number][]).map(([i, n]) => `${n} ${itemName(i)}`).join(' + ');
  if (r.extract) return `${r.extract} ${b?.extracts ? itemName(b.extracts) : 'raw item'} every ${r.time} s`;
  return `${side(r.inputs)} → ${side(r.outputs) || `${r.power} power`}, ${r.time} s`;
}

export class Hud {
  private root = document.getElementById('ui')!;
  private info = el('div', 'panel info', this.root);
  private infoText = el('span', '', this.info);
  private help = el('div', 'panel help', this.root);
  /** Called when the player picks a scenario from the menu. */
  onScenario: (name: string) => void = () => {};
  private scenarioSel!: HTMLSelectElement;
  private time = el('div', 'panel time', this.root);
  private bar = el('div', 'panel bar', this.root);
  private hint = el('div', 'hint', this.root);
  private side = el('div', 'panel side', this.root);
  private label = el('div', 'ghost-label', this.root);
  private toast = el('div', 'toast', this.root);
  private toastUntil = 0;
  private lastSide = '';
  private lastInfo = '';
  private acc = 0;

  constructor(
    private game: Game,
    private tools: Tools,
    private ghost: GhostView,
    private camera: THREE.Camera,
    private ground: GroundView,
    private logistics: LogisticsView,
    private power: PowerView,
  ) {
    this.buildTime();
    this.buildBar();
    this.buildInfo();
    this.side.addEventListener('click', (e) => this.onSideClick(e));
    tools.onChange = () => this.refreshTools();
    tools.onMessage = (t) => this.message(t);
    window.addEventListener('keydown', (e) => {
      const t = e.target as HTMLElement;
      if (t.tagName === 'INPUT') return;
      if (e.code === 'Space') {
        e.preventDefault();
        this.setSpeed(this.game.speed === 0 ? this.resumeSpeed : 0);
      } else if (e.code === 'Equal' || e.code === 'NumpadAdd') {
        this.setSpeed(this.game.speed === 0 ? 1 : (Math.min(4, this.game.speed * 2) as Speed));
      } else if (e.code === 'Minus' || e.code === 'NumpadSubtract') {
        this.setSpeed(this.game.speed <= 1 ? 0 : ((this.game.speed / 2) as Speed));
      }
    });
    this.refreshTools();
  }

  private resumeSpeed: Speed = 1;

  setSpeed(s: Speed) {
    if (s !== 0) this.resumeSpeed = s;
    this.game.speed = s;
    for (const b of this.time.querySelectorAll('button')) b.classList.toggle('on', Number(b.dataset.speed) === s);
  }

  private buildInfo() {
    el('span', 'sep', this.info);
    const sel = el('select', '', this.info);
    sel.id = 'scenario';
    sel.title = 'Start over with a scenario';
    for (const [v, label] of [
      ['', 'Empty map'],
      ['m2', 'Mine chain'],
      ['m3-gap', 'Narrow gap, 30 haulers'],
      ['m4', 'Mine chain on conveyors'],
      ['m4-cross', 'Crossing conveyors'],
      ['m4-arm', 'An arm'],
      ['m5-pylons', 'Pylons, and a smelter out of reach'],
      ['m1', 'One of each, filled by hand'],
    ]) {
      const o = el('option', '', sel);
      o.value = v;
      o.textContent = label;
    }
    sel.onchange = () => {
      this.onScenario(sel.value);
      sel.blur();
    };
    this.scenarioSel = sel;
    const hb = el('button', '', this.info);
    hb.textContent = '?';
    hb.title = 'Controls (H)';
    hb.onclick = () => this.toggleHelp();
    this.help.innerHTML = `
      <h3>Controls</h3>
      <dl>
        <dt>Pan</dt><dd>WASD, arrow keys or middle-drag</dd>
        <dt>Zoom</dt><dd>Mouse wheel</dd>
        <dt>Rotate</dt><dd>Q / E or right-drag</dd>
        <dt>Build</dt><dd>1 extractor (on a deposit), 2 smelter, 3 fabricator, 4 generator, 5 pylon</dd>
        <dt>Link</dt><dd>C, then drag from one building to another: a conveyor, or an arm if they are close</dd>
        <dt>Rotate building</dt><dd>R or right-drag while placing; Shift places without snapping</dd>
        <dt>Select</dt><dd>Click a building; Esc to clear</dd>
        <dt>Demolish</dt><dd>X, then click</dd>
        <dt>Overlays</dt><dd>T traffic, L logistics, P power</dd>
        <dt>Speed</dt><dd>Space pauses; + and − change speed</dd>
      </dl>
      <p>Haulers carry everything by themselves. Busy routes wear into tracks, then roads.
      A link takes a flow off the haulers. Buildings within 12 m of each other share power;
      pylons carry it further. Select the hub to add haulers.</p>`;
    this.help.hidden = true;
    window.addEventListener('keydown', (e) => {
      if (e.code === 'KeyH' && !e.ctrlKey && !e.metaKey && !e.altKey && (e.target as HTMLElement).tagName !== 'INPUT') this.toggleHelp();
    });
  }

  toggleHelp(on = this.help.hidden) {
    this.help.hidden = !on;
  }

  setScenario(name: string) {
    if (this.scenarioSel) this.scenarioSel.value = name;
    this.lastSide = '';
  }

  private buildTime() {
    const speeds: [Speed, string, string][] = [
      [0, 'Pause', 'Space'],
      [1, '×1', ''],
      [2, '×2', ''],
      [4, '×4', ''],
    ];
    for (const [s, label, key] of speeds) {
      const b = el('button', '', this.time);
      b.textContent = label;
      b.dataset.speed = String(s);
      b.title = key ? `${label} (${key})` : `${label} (+/-)`;
      b.onclick = () => this.setSpeed(s);
    }
    this.setSpeed(this.game.speed);
  }

  private buildBar() {
    for (const type of BUILD_BAR) {
      const def = BUILDINGS[type];
      const b = el('button', '', this.bar);
      b.innerHTML = `<span class="key">${def.hotkey ?? ''}</span>${def.name}`;
      b.title = def.blurb;
      b.dataset.tool = type;
      b.onclick = () => {
        const t = this.tools.st.tool;
        this.tools.setTool(t.kind === 'place' && t.type === type ? { kind: 'select' } : { kind: 'place', type });
      };
    }
    const lk = el('button', '', this.bar);
    lk.innerHTML = `<span class="key">C</span>Link`;
    lk.title = 'Join two buildings with a conveyor, or an arm if they are close. Carries what the first makes that the second uses.';
    lk.dataset.tool = 'link';
    lk.onclick = () => this.tools.setTool(this.tools.st.tool.kind === 'link' ? { kind: 'select' } : { kind: 'link' });
    el('span', 'sep', this.bar);
    const d = el('button', '', this.bar);
    d.innerHTML = `<span class="key">X</span>Demolish`;
    d.dataset.tool = 'demolish';
    d.onclick = () => this.tools.setTool(this.tools.st.tool.kind === 'demolish' ? { kind: 'select' } : { kind: 'demolish' });
    el('span', 'sep', this.bar);
    const t = el('button', '', this.bar);
    t.innerHTML = `<span class="key">T</span>Traffic`;
    t.title = 'Overlay: tracks, roads, crowding and where each hauler is going.';
    t.dataset.overlay = 'traffic';
    t.onclick = () => this.toggleTraffic();
    const lg = el('button', '', this.bar);
    lg.innerHTML = `<span class="key">L</span>Logistics`;
    lg.title = 'Overlay: what haulers are carrying from where to where, and inputs asking with nothing on the way.';
    lg.dataset.overlay = 'logistics';
    lg.onclick = () => this.toggleLogistics();
    const pw = el('button', '', this.bar);
    pw.innerHTML = `<span class="key">P</span>Power`;
    pw.title = 'Overlay: how far each power network reaches, and how it is doing.';
    pw.dataset.overlay = 'power';
    pw.onclick = () => this.togglePower();
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey || (e.target as HTMLElement).tagName === 'INPUT') return;
      if (e.code === 'KeyT') this.toggleTraffic();
      if (e.code === 'KeyL') this.toggleLogistics();
      if (e.code === 'KeyP') this.togglePower();
    });
  }

  togglePower(on = !this.power.overlay) {
    this.power.setOverlay(on);
    this.bar.querySelector('[data-overlay="power"]')?.classList.toggle('on', on);
  }

  toggleLogistics(on = !this.logistics.overlay) {
    this.logistics.setOverlay(on);
    this.bar.querySelector('[data-overlay="logistics"]')?.classList.toggle('on', on);
  }

  toggleTraffic(on = !this.ground.overlay) {
    this.ground.setOverlay(on);
    this.bar.querySelector('[data-overlay="traffic"]')?.classList.toggle('on', on);
  }

  private refreshTools() {
    const t = this.tools.st.tool;
    for (const b of this.bar.querySelectorAll('button')) {
      const on = (t.kind === 'place' && b.dataset.tool === t.type) || ((t.kind === 'demolish' || t.kind === 'link') && b.dataset.tool === t.kind);
      b.classList.toggle('on', on);
    }
    if (t.kind === 'place') {
      this.hint.textContent = 'Click to place. R or right-drag to rotate. Hold Shift to place without snapping. Esc or right-click to stop.';
    } else if (t.kind === 'link') {
      this.hint.textContent = 'Drag from one building to another, or click one and then the other. Esc to stop.';
    } else if (t.kind === 'demolish') {
      this.hint.textContent = 'Click a building or a link to remove it. Esc to stop.';
    } else this.hint.textContent = '';
    this.hint.style.display = this.hint.textContent ? '' : 'none';
    this.lastSide = '';
  }

  message(text: string) {
    this.toast.textContent = text;
    this.toast.style.opacity = '1';
    this.toastUntil = performance.now() + 2500;
  }

  private onSideClick(e: MouseEvent) {
    const btn = (e.target as HTMLElement).closest('button');
    if (!btn) return;
    const id = this.tools.st.selected;
    const a = btn.dataset.action;
    let res: { ok: boolean; reason?: string } | null = null;
    if (a === 'recipe' && id !== null) res = this.game.command({ type: 'setRecipe', id, recipe: btn.dataset.recipe as never });
    if (a === 'fill' && id !== null) res = this.game.command({ type: 'debugFill', id });
    if (a === 'clear' && id !== null) res = this.game.command({ type: 'debugClearOutputs', id });
    if (a === 'haulers') res = this.game.command({ type: 'debugAddHaulers', count: Number(btn.dataset.n ?? 1) });
    if (a === 'unlink' && this.tools.st.selectedLink !== null) {
      res = this.game.command({ type: 'unlink', id: this.tools.st.selectedLink });
      if (res.ok) this.tools.selectLink(null);
    }
    if (a === 'demolish' && id !== null) {
      res = this.game.command({ type: 'demolish', id });
      if (res.ok) this.tools.select(null);
    }
    if (res && !res.ok && res.reason) this.message(res.reason);
    this.lastSide = '';
  }

  /** Per frame. Text panels refresh at about 10 Hz. */
  update(dt: number) {
    // Ghost label follows the ghost.
    const st = this.tools.st;
    const placeText = st.tool.kind === 'place' && st.pose ? (!st.valid ? st.reason : st.note) : '';
    this.label.classList.toggle('note', st.tool.kind === 'place' && st.valid);
    if (placeText) {
      const p = this.ghost.labelAt.clone().project(this.camera);
      this.label.style.display = '';
      this.label.textContent = placeText;
      this.label.style.left = `${((p.x + 1) / 2) * window.innerWidth}px`;
      this.label.style.top = `${((1 - p.y) / 2) * window.innerHeight}px`;
    } else if (st.tool.kind === 'link' && st.reason && st.labelAt) {
      this.label.style.display = '';
      this.label.textContent = st.reason;
      this.label.style.left = `${st.labelAt.x}px`;
      this.label.style.top = `${st.labelAt.y - 28}px`;
    } else this.label.style.display = 'none';

    if (this.toastUntil && performance.now() > this.toastUntil) {
      this.toast.style.opacity = '0';
      this.toastUntil = 0;
    }

    this.acc += dt;
    if (this.acc < 0.1) return;
    this.acc = 0;
    this.updateInfo();
    this.updateSide();
  }

  private updateInfo() {
    const s = this.game.sim.state;
    const secs = Math.floor(s.tick / TICK_RATE);
    const clock = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
    const total = s.haulers.length;
    const busy = s.haulers.filter((h) => h.job !== null).length;
    const net = netOf(this.game.sim, s.hub);
    const pw = net ? `<span class="sep"></span><span class="${net.sat < 1 ? 'warn' : ''}">Power <span class="mono">${Math.round(net.demand)}/${Math.round(net.supply)}</span></span>` : '';
    const html = `<span class="mono">${clock}</span><span class="sep"></span>Haulers <span class="mono">${busy}/${total}</span> busy${pw}`;
    if (html !== this.lastInfo) {
      this.infoText.innerHTML = html;
      this.lastInfo = html;
    }
  }

  private updateSide() {
    const lid = this.tools.st.selectedLink;
    const link = lid !== null ? this.game.sim.state.links.find((l) => l.id === lid) : undefined;
    if (link) {
      const html = this.linkPanel(link);
      if (html !== this.lastSide) {
        this.side.innerHTML = html;
        this.lastSide = html;
      }
      this.side.style.display = '';
      return;
    }
    const id = this.tools.st.selected;
    const b = id !== null ? this.game.sim.d.byId.get(id) : undefined;
    if (!b) {
      this.side.style.display = 'none';
      this.lastSide = '';
      return;
    }
    const html = b.type === 'hub' ? this.hubPanel(b) : b.type === 'pylon' ? this.pylonPanel(b) : this.buildingPanel(b);
    if (html !== this.lastSide) {
      this.side.innerHTML = html;
      this.lastSide = html;
    }
    this.side.style.display = '';
  }

  private linkPanel(l: Link) {
    const sim = this.game.sim;
    const a = sim.d.byId.get(l.from);
    const b = sim.d.byId.get(l.to);
    const T = LINK_TYPES[l.type];
    let h = `<h2>${T.name}</h2>`;
    if (a && b) {
      const items = carries(a, b);
      h += `<div class="recipe">${items.map((i) => `${dot(i)} ${itemName(i)}`).join(', ')} from ${lowerName(a)} to ${lowerName(b)}</div>`;
    }
    const rate = l.speed / l.spacing;
    h += `<div class="row"><span class="grow">Length</span><span class="mono">${l.length.toFixed(0)} m</span></div>`;
    h += `<div class="row"><span class="grow">Up to</span><span class="mono">${rate.toFixed(1)}/s</span></div>`;
    h += `<div class="row"><span class="grow">On it</span><span class="mono">${l.items.length}</span></div>`;
    h += `<div class="row made"><span class="grow">Delivered</span><span class="mono">${l.moved}</span></div>`;
    h += `<div class="buttons"><button data-action="unlink">Remove</button></div>`;
    return h;
  }

  private slotRow(item: ItemId, s: Slot, kind: 'in' | 'out', fed = false) {
    const extra = fed ? 'by link' : s.r > 0 ? (kind === 'in' ? `${s.r} on the way` : `${s.r} promised`) : '';
    const cap = s.cap > 0 ? ` / ${s.cap}` : '';
    return `<div class="row">${dot(item)}<span class="grow">${ITEMS[item].name}</span><span class="mono">${s.n}${cap}</span><span class="note">${extra}</span></div>`;
  }

  private buildingPanel(b: Building) {
    const def = BUILDINGS[b.type];
    const r = b.recipe ? RECIPES[b.recipe] : null;
    let h = `<h2>${def.name}</h2>`;
    const working = b.status === 'working' && b.power < 1 && def.power ? `Working at ${Math.round(b.power * 100)}%: not enough power` : statusText(b);
    h += `<div class="status s-${b.status}"><span class="lamp"></span>${esc(working)}</div>`;
    if (def.recipes.length > 1) {
      h += `<div class="recipes">`;
      for (const rid of def.recipes) {
        h += `<button data-action="recipe" data-recipe="${rid}" class="${rid === b.recipe ? 'on' : ''}">${RECIPES[rid].name}</button>`;
      }
      h += `</div>`;
    }
    if (r) {
      h += `<div class="recipe">${esc(recipeText(r, b))}</div>`;
      const p = b.crafting ? b.progress / craftTicks(r) : 0;
      h += `<div class="progress"><div style="width:${(p * 100).toFixed(0)}%"></div></div>`;
    }
    const ins = Object.entries(b.inp) as [ItemId, Slot][];
    const outs = Object.entries(b.out) as [ItemId, Slot][];
    const fed = linkFed(this.game.sim);
    if (ins.length) h += `<h3>Input</h3>` + ins.map(([i, s]) => this.slotRow(i, s, 'in', fed.has(`${b.id}:${i}`))).join('');
    if (outs.length) h += `<h3>Output</h3>` + outs.map(([i, s]) => this.slotRow(i, s, 'out')).join('');
    h += `<div class="row made"><span class="grow">Made</span><span class="mono">${b.made}</span></div>`;
    h += this.powerRows(b);
    h += `<div class="buttons">`;
    if (ins.length) h += `<button data-action="fill" class="debug">Fill inputs</button>`;
    if (outs.length) h += `<button data-action="clear" class="debug">Clear outputs</button>`;
    h += `<button data-action="demolish">Demolish</button></div>`;
    return h;
  }

  /** What a building uses or supplies, and how its network is doing. */
  private powerRows(b: Building) {
    const def = BUILDINGS[b.type];
    const net = netOf(this.game.sim, b.id);
    let h = '';
    if (def.power) h += `<div class="row"><span class="grow">Uses</span><span class="mono">${def.power}</span><span class="note">power while working</span></div>`;
    if (b.recipe && RECIPES[b.recipe].power) h += `<div class="row"><span class="grow">Supplies</span><span class="mono">${RECIPES[b.recipe].power}</span><span class="note">while burning</span></div>`;
    if (def.supply) h += `<div class="row"><span class="grow">Supplies</span><span class="mono">${def.supply}</span><span class="note">always</span></div>`;
    if (net) {
      const state = net.supply <= 0 ? 'no supply' : net.sat < 1 ? `short, ${Math.round(net.sat * 100)}%` : 'enough';
      h += `<div class="row"><span class="grow">Network</span><span class="mono">${Math.round(net.demand)}/${Math.round(net.supply)}</span><span class="note">${state}</span></div>`;
    }
    return h;
  }

  private pylonPanel(b: Building) {
    let h = `<h2>Pylon</h2>`;
    h += `<div class="recipe">${esc(BUILDINGS.pylon.blurb)}</div>`;
    h += this.powerRows(b);
    h += `<div class="buttons"><button data-action="demolish">Demolish</button></div>`;
    return h;
  }

  private hubPanel(b: Building) {
    const s = this.game.sim.state;
    let h = `<h2>Hub</h2>`;
    const busy = s.haulers.filter((x) => x.job !== null).length;
    h += `<div class="row"><span class="grow">Haulers</span><span class="mono">${s.haulers.length}</span><span class="note">${busy} busy</span></div>`;
    h += this.powerRows(b);
    h += `<h3>Stored</h3>`;
    let any = false;
    for (const item of ITEM_IDS) {
      const sl = b.store?.[item];
      if (!sl || (sl.n === 0 && sl.r === 0)) continue;
      any = true;
      const extra = sl.r > 0 ? `${sl.r} promised` : '';
      h += `<div class="row">${dot(item)}<span class="grow">${ITEMS[item].name}</span><span class="mono">${sl.n}</span><span class="note">${extra}</span></div>`;
    }
    if (!any) h += `<div class="row note">Nothing yet.</div>`;
    h += `<div class="buttons"><button data-action="haulers" data-n="1" class="debug">Add hauler</button><button data-action="haulers" data-n="5" class="debug">Add 5</button></div>`;
    return h;
  }
}
