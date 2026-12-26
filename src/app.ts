import * as THREE from 'three';
import type { Job, RawMesh, Reply } from './core/boolean.worker';
import type { BooleanOp } from './core/boolean';
import type { Project, ProjectModel } from './core/io';
import { PolyMesh, type Vec3 } from './core/mesh';
import { bevelEdges } from './core/ops/bevel';
import * as build from './core/ops/build';
import { maskFrom, maskList, OpError, type Mask, type OpResult } from './core/ops/common';
import * as dis from './core/ops/dissolve';
import { extrudeFaces, insetFaces, type ExtrudeMode } from './core/ops/extrude';
import { loopCut, quadStrip } from './core/ops/loopcut';
import { PRIMITIVES, type ParamSpec } from './core/primitives';
import * as sel from './core/selection';
import { Store, type Mode, type Selection } from './core/store';
import { Overlay } from './view/modelview';
import { segmentDistance } from './view/picking';
import { Viewport } from './view/viewport';

export type GizmoMode = 'none' | 'translate' | 'rotate' | 'scale';
export type Orientation = 'global' | 'local' | 'normal';
export interface ToggleSpec { key: string; label: string; options: { value: string; label: string }[]; value: string }

/** A tool whose settings can be changed with a live preview until it is applied. */
export interface LiveTool {
  title: string;
  params: ParamSpec[];
  toggles?: ToggleSpec[];
  /** The value that dragging in the viewport changes. */
  drag?: string;
  run: (p: Record<string, number>, t: Record<string, string>) => { doc: Project; sel: Selection; note?: string };
}
export interface LiveState { tool: LiveTool; values: Record<string, number>; toggles: Record<string, string>; doc: Project; sel: Selection; note?: string; error?: string }

const WIRE_LIMIT = 1_500_000;

export class App {
  readonly store = new Store();
  readonly view: Viewport;
  readonly overlay = new Overlay();
  live: LiveState | null = null;
  gizmo: GizmoMode = 'translate';
  orientation: Orientation = 'global';
  snap = 0.5;
  snapOn = true;
  xray = false;
  wireframe = true;
  /** Waiting for a click on the edge where a loop cut should go. */
  pickingLoop = false;
  busy = '';
  onUi: () => void = () => {};
  onToast: (msg: string, kind: 'info' | 'error') => void = () => {};
  private worker?: Worker;
  private jobs = new Map<number, { ok: (m: RawMesh[]) => void; fail: (e: Error) => void }>();
  private jobId = 0;

  constructor(host: HTMLElement, private readonly boxEl: HTMLElement) {
    this.view = new Viewport(host, this.overlay);
    this.store.onChange(() => this.sync());
    this.bindPointer();
    this.bindGizmo();
    this.sync();
  }

  get doc() { return this.live?.doc ?? this.store.doc; }
  get sel() { return this.live?.sel ?? this.store.sel; }
  get mode() { return this.store.sel.mode; }
  get active() { return this.store.active; }
  toast(msg: string, kind: 'info' | 'error' = 'info') { this.onToast(msg, kind); }

  /* ---------- drawing ---------- */

  sync() {
    const { doc, sel: s } = this;
    this.view.syncMaterials(doc.materials);
    this.view.syncModels(doc.models, (m) => m.visible && (doc.layers.find((l) => l.id === m.layer)?.visible ?? true));
    if (s.mode === 'object') {
      this.view.showSelection(null, 'face', null, false);
      this.overlay.outline(s.models.map((id) => this.view.views.get(id)!).filter((v) => v?.object.visible));
    } else {
      this.overlay.outline([]);
      const m = doc.models.find((q) => q.id === s.models.at(-1))!;
      this.view.showSelection(m.id, s.mode, s.elems, this.wireframe && m.mesh.triangleCount <= WIRE_LIMIT);
    }
    this.overlay.hover(null);
    this.placeGizmo();
    this.view.render();
    this.onUi();
  }

  frame(all = false) {
    const s = this.sel, m = this.active;
    if (!all && s.mode !== 'object' && s.elems && m) {
      const v = sel.toVerts(m.mesh, s.mode, s.elems), box = new THREE.Box3(), mat = this.view.views.get(m.id)!.object.matrixWorld;
      for (let i = 0; i < v.length; i++) if (v[i]) box.expandByPoint(new THREE.Vector3(...m.mesh.vert(i)).applyMatrix4(mat));
      if (!box.isEmpty()) return this.view.frame(box);
    }
    const ids = !all && s.models.length ? s.models : this.doc.models.map((q) => q.id);
    this.view.frame(this.view.boxOf(ids));
  }

  /* ---------- live tools ---------- */

  startLive(tool: LiveTool) {
    this.applyLive();
    const values = Object.fromEntries(tool.params.map((p) => [p.key, p.value]));
    const toggles = Object.fromEntries((tool.toggles ?? []).map((t) => [t.key, t.value]));
    try {
      const r = tool.run(values, toggles);
      this.live = { tool, values, toggles, ...r };
      this.sync();
    } catch (e) { this.fail(e); }
  }

  private liveTimer = 0;
  private liveCost = 0;
  setLive(values: Record<string, number>, toggles: Record<string, string> = {}) {
    const L = this.live;
    if (!L) return;
    for (const p of L.tool.params) {
      if (!(p.key in values) || !Number.isFinite(values[p.key])) continue;
      let v = values[p.key];
      if (p.integer) v = Math.round(v);
      L.values[p.key] = Math.min(p.max ?? Infinity, Math.max(p.min ?? -Infinity, v));
    }
    Object.assign(L.toggles, toggles);
    this.onUi();
    // On heavy meshes wait for a pause instead of recomputing at every step.
    clearTimeout(this.liveTimer);
    this.liveTimer = window.setTimeout(() => this.refreshLive(), this.liveCost > 120 ? 220 : 0);
  }
  private refreshLive() {
    this.liveTimer = 0;
    const L = this.live;
    if (!L) return;
    const t0 = performance.now();
    try { Object.assign(L, { note: undefined, error: undefined }, L.tool.run(L.values, L.toggles)); }
    catch (e) { L.error = e instanceof Error ? e.message : String(e); }
    this.sync();
    this.liveCost = performance.now() - t0;
  }

  applyLive() {
    if (!this.live) return;
    if (this.liveTimer) { clearTimeout(this.liveTimer); this.refreshLive(); }
    const L = this.live;
    this.live = null;
    if (L.error) { this.toast(L.error, 'error'); this.sync(); return; }
    this.store.commit(L.tool.title, L.doc, L.sel);
    if (L.note) this.toast(L.note);
  }
  cancelLive() {
    clearTimeout(this.liveTimer);
    this.liveTimer = 0;
    this.live = null;
    this.sync();
  }

  fail(e: unknown) {
    if (!(e instanceof OpError)) console.error(e);
    this.toast(e instanceof Error ? e.message : String(e), 'error');
  }

  /* ---------- editing helpers ---------- */

  private editTarget(): { model: ProjectModel; mesh: PolyMesh; mode: sel.ElementMode; mask: Mask | null } {
    const m = this.store.active, s = this.store.sel;
    if (!m || s.mode === 'object') throw new OpError('Select a model and switch to vertex, edge or face mode first.');
    if (this.store.isLocked(m)) throw new OpError(`"${m.name}" is locked.`);
    return { model: m, mesh: m.mesh, mode: s.mode, mask: s.elems };
  }

  private masks() {
    const t = this.editTarget(), empty = (n: number) => new Uint8Array(n);
    const as = (to: sel.ElementMode) => (t.mask ? sel.convertSelection(t.mesh, t.mode, to, t.mask) : empty(sel.elementCount(t.mesh, to)));
    return { ...t, faces: () => as('face'), edges: () => as('edge'), verts: () => as('vert') };
  }

  private applied(model: ProjectModel, r: OpResult, doc = this.store.doc): { doc: Project; sel: Selection; note?: string } {
    const mode = this.store.sel.mode, m = r.mesh;
    if (!m.faceCount) throw new OpError('That would delete the whole model. Delete it in object mode instead.');
    let elems: Mask | null = null;
    if (mode === 'face' && r.faces) elems = maskFrom(m.faceCount, r.faces);
    else if (mode === 'vert' && r.verts) elems = maskFrom(m.vertexCount, r.verts);
    else if (mode === 'edge' && r.edges) elems = maskFrom(m.topo.edgeCount, r.edges.map(([a, b]) => m.topo.findEdge(a, b)).filter((e) => e >= 0));
    return {
      doc: { ...doc, models: doc.models.map((q) => (q.id === model.id ? { ...q, mesh: m } : q)) },
      sel: { ...this.store.sel, elems }, note: r.note,
    };
  }

  /** Run a tool once, with no settings. */
  private once(title: string, fn: () => OpResult) {
    this.applyLive();
    try {
      const { model } = this.editTarget(), r = this.applied(model, fn());
      this.store.commit(title, r.doc, r.sel);
      if (r.note) this.toast(r.note);
    } catch (e) { this.fail(e); }
  }

  private liveEdit(title: string, params: ParamSpec[], drag: string | undefined, prepare: () => (p: Record<string, number>, t: Record<string, string>) => OpResult, toggles?: ToggleSpec[]) {
    this.applyLive();
    try {
      const { model } = this.editTarget(), run = prepare();
      this.startLive({ title, params, toggles, drag, run: (p, t) => this.applied(model, run(p, t)) });
    } catch (e) { this.fail(e); }
  }

  /* ---------- modeling tools ---------- */

  extrude() {
    this.needFaces(() => this.liveEdit('Extrude', [{ key: 'd', label: 'Distance', value: 5, step: this.snap, unit: 'mm' }], 'd', () => {
      const m = this.masks(), f = m.faces();
      return (p, t) => extrudeFaces(m.mesh, f, p.d || 1e-3, t.mode as ExtrudeMode);
    }, [{ key: 'mode', label: 'Direction', value: 'region', options: [{ value: 'region', label: 'Together' }, { value: 'normals', label: 'Even thickness' }, { value: 'individual', label: 'Each face' }] }]));
  }
  inset() {
    this.needFaces(() => this.liveEdit('Inset', [{ key: 'w', label: 'Width', value: 2, min: 0.01, step: this.snap, unit: 'mm' }, { key: 'h', label: 'Height', value: 0, step: this.snap, unit: 'mm' }], 'w', () => {
      const m = this.masks(), f = m.faces();
      return (p, t) => insetFaces(m.mesh, f, p.w, p.h, t.mode === 'each');
    }, [{ key: 'mode', label: 'Faces', value: 'group', options: [{ value: 'group', label: 'As a group' }, { value: 'each', label: 'Each face' }] }]));
  }
  bevel() {
    this.liveEdit('Bevel', [{ key: 'w', label: 'Width', value: 1, min: 0.01, step: this.snap, unit: 'mm' }, { key: 's', label: 'Segments', value: 1, min: 1, max: 32, step: 1, integer: true }], 'w', () => {
      const m = this.masks(), e = m.edges();
      return (p) => bevelEdges(m.mesh, e, p.w, p.s);
    });
  }
  loopCutTool() {
    this.applyLive();
    try {
      const t = this.editTarget(), picked = t.mode === 'edge' && t.mask ? maskList(t.mask) : [];
      if (picked.length === 1) return this.startLoopCut(picked[0]);
      this.pickingLoop = !this.pickingLoop;
      this.onUi();
    } catch (e) { this.fail(e); }
  }
  private startLoopCut(edge: number) {
    this.pickingLoop = false;
    this.liveEdit('Loop cut', [{ key: 'n', label: 'Cuts', value: 1, min: 1, max: 200, step: 1, integer: true }, { key: 'o', label: 'Slide', value: 0, step: this.snap, unit: 'mm' }], 'o', () => {
      const m = this.masks();
      return (p) => loopCut(m.mesh, edge, p.n, p.o);
    });
  }
  subdivide() {
    this.needFaces(() => this.liveEdit('Subdivide', [{ key: 'n', label: 'Times', value: 1, min: 1, max: 5, step: 1, integer: true }], undefined, () => {
      const m = this.masks(), f = m.faces();
      return (p, t) => {
        let r: OpResult = { mesh: m.mesh, faces: maskList(f) };
        for (let i = 0; i < p.n; i++) {
          if (r.faces!.length > 400_000) throw new OpError('That would make too many faces. Use fewer steps.');
          r = build.subdivide(r.mesh, maskFrom(r.mesh.faceCount, r.faces!), t.mode === 'smooth');
        }
        return r;
      };
    }, [{ key: 'mode', label: 'Shape', value: 'flat', options: [{ value: 'flat', label: 'Keep flat' }, { value: 'smooth', label: 'Round off' }] }]));
  }
  splitEdges() {
    this.liveEdit('Add vertices', [{ key: 'n', label: 'Per edge', value: 1, min: 1, max: 100, step: 1, integer: true }], undefined, () => {
      const m = this.masks(), e = m.edges();
      return (p) => build.splitEdges(m.mesh, e, p.n);
    });
  }
  private needFaces(then: () => void) {
    try { const m = this.masks(); if (!m.faces().includes(1)) throw new OpError('Select one or more faces first.'); } catch (e) { this.fail(e); return; }
    then();
  }
  bridge() {
    this.once('Bridge', () => {
      const m = this.masks();
      return m.mode === 'face' ? build.bridge(m.mesh, m.faces(), null) : build.bridge(m.mesh, null, m.verts());
    });
  }
  fill() { this.once('Fill', () => { const m = this.masks(); return build.fillHoles(m.mesh, m.mask ? m.verts() : undefined); }); }
  connect() { this.once('Connect', () => { const m = this.masks(); return build.connectVerts(m.mesh, m.verts()); }); }
  merge() {
    this.once('Merge', () => {
      const m = this.masks();
      return m.mode === 'edge' ? dis.collapseEdges(m.mesh, m.edges()) : dis.mergeVertsAtCenter(m.mesh, maskList(m.verts()));
    });
  }
  mergeClose() {
    this.liveEdit('Merge by distance', [{ key: 'd', label: 'Closer than', value: 0.01, min: 0.0001, step: 0.01, unit: 'mm' }], undefined, () => {
      const m = this.masks(), only = m.mask ? m.verts() : undefined;
      return (p) => dis.mergeByDistance(m.mesh, p.d, only);
    });
  }
  joinFaces() { this.once('Join faces', () => { const m = this.masks(); return m.mode === 'edge' ? dis.dissolveEdges(m.mesh, m.edges()) : dis.dissolveFaces(m.mesh, m.faces()); }); }
  flip() { this.once('Flip normals', () => { const m = this.masks(); return { mesh: build.flipFaces(m.mesh, m.mask ? m.faces() : undefined) }; }); }

  /** Delete. In edit modes the surface closes up behind the deleted parts unless `open` is set. */
  remove(open = false) {
    if (this.mode === 'object') {
      this.applyLive();
      const gone = this.store.selectedModels.filter((m) => !this.store.isLocked(m)), ids = new Set(gone.map((m) => m.id));
      if (!ids.size) return;
      this.store.setModels(ids.size > 1 ? 'Delete models' : 'Delete model', this.store.doc.models.filter((m) => !ids.has(m.id)), { ...this.store.sel, models: [] });
      return;
    }
    this.once('Delete', () => {
      const m = this.masks();
      if (!m.mask?.includes(1)) throw new OpError('Nothing is selected.');
      if (m.mode === 'face') return open ? dis.deleteFaces(m.mesh, m.mask) : dis.deleteFacesClosed(m.mesh, m.mask);
      if (open) return dis.deleteTouching(m.mesh, m.mode === 'vert' ? m.mask : null, m.mode === 'edge' ? m.mask : null);
      return m.mode === 'vert' ? dis.deleteVertsClean(m.mesh, maskList(m.mask)) : dis.dissolveEdges(m.mesh, m.mask);
    });
  }

  /* ---------- whole models ---------- */

  addPrimitive(kind: string) {
    this.applyLive();
    const p = PRIMITIVES[kind], { store } = this;
    if (store.sel.mode !== 'object') store.setMode('object');
    const id = store.nextId(store.doc.models), name = this.freeName(p.name);
    this.startLive({
      title: `Add ${p.name.toLowerCase()}`, params: p.params.map((q) => ({ ...q, step: q.integer ? 1 : this.snap })), drag: p.params[0].key,
      run: (v) => {
        const mesh = p.build(v), mats = new Uint16Array(mesh.faceCount).fill(store.activeMaterial);
        const model: ProjectModel = { id, name, layer: store.activeLayer, visible: true, locked: false, mesh: mesh.withMaterials(mats), pos: [0, 0, 0], quat: [0, 0, 0, 1] };
        return { doc: { ...store.doc, models: [...store.doc.models, model] }, sel: { models: [id], mode: 'object', elems: null } };
      },
    });
  }

  freeName(base: string): string {
    const used = new Set(this.store.doc.models.map((m) => m.name));
    if (!used.has(base)) return base;
    for (let i = 2; ; i++) if (!used.has(`${base} ${i}`)) return `${base} ${i}`;
  }

  /** Names copies "Box 2", "Box 3" and so on, whatever number the original had. */
  private copyNamer(): (name: string) => string {
    const used = new Set(this.store.doc.models.map((m) => m.name)), at = new Map<string, number>();
    return (name) => {
      const base = name.replace(/ \d+$/, '');
      let n = at.get(base) ?? 2;
      while (used.has(`${base} ${n}`)) n++;
      at.set(base, n + 1);
      return `${base} ${n}`;
    };
  }

  addMeshes(label: string, list: { name: string; mesh: PolyMesh }[]) {
    this.applyLive();
    const { store } = this;
    let id = store.nextId(store.doc.models);
    const added = list.map(({ name, mesh }): ProjectModel => ({
      id: id++, name: name || 'Imported', layer: store.activeLayer, visible: true, locked: false,
      mesh: mesh.withMaterials(new Uint16Array(mesh.faceCount).fill(store.activeMaterial)), pos: [0, 0, 0], quat: [0, 0, 0, 1],
    }));
    store.setModels(label, [...store.doc.models, ...added], { models: added.map((m) => m.id), mode: 'object', elems: null });
  }

  /** The selected models that may be changed, after confirming there are enough of them. */
  private targets(min = 1): ProjectModel[] {
    this.applyLive();
    const all = this.store.selectedModels;
    if (all.length < min) throw new OpError(min === 1 ? 'Select a model first.' : `Select ${min} or more models first. Hold Shift to select several.`);
    const locked = all.find((m) => this.store.isLocked(m));
    if (locked) throw new OpError(`"${locked.name}" is locked.`);
    return all;
  }
  private attempt(fn: () => void) { try { fn(); } catch (e) { this.fail(e); } }

  duplicate() {
    this.attempt(() => {
      const src = this.targets();
      let id = this.store.nextId(this.store.doc.models);
      const box = this.view.boxOf(src.map((m) => m.id)), dx = Math.ceil(box.max.x - box.min.x) + 5;
      const used: ProjectModel[] = [], name = this.copyNamer();
      for (const m of src) {
        used.push({ ...m, id: id++, name: name(m.name), pos: [m.pos[0] + dx, m.pos[1], m.pos[2]] });
      }
      this.store.setModels('Duplicate', [...this.store.doc.models, ...used], { models: used.map((m) => m.id), mode: 'object', elems: null });
    });
  }

  array() {
    this.attempt(() => {
      const src = this.targets(), first = this.store.nextId(this.store.doc.models);
      const s = this.view.boxOf(src.map((m) => m.id)).getSize(new THREE.Vector3()), gap = (v: number) => Math.round((v + 5) * 2) / 2;
      const n = (key: string, label: string, value: number): ParamSpec => ({ key, label, value, min: 1, max: 100, step: 1, integer: true });
      const d = (key: string, label: string, value: number): ParamSpec => ({ key, label, value, step: this.snap, unit: 'mm' });
      this.startLive({
        title: 'Array', drag: 'dx', params: [n('nx', 'Copies X', 3), d('dx', 'Spacing X', gap(s.x)), n('ny', 'Copies Y', 1), d('dy', 'Spacing Y', gap(s.y)), n('nz', 'Copies Z', 1), d('dz', 'Spacing Z', gap(s.z))],
        run: (p) => {
          if (p.nx * p.ny * p.nz * src.length > 2000) throw new OpError('That is more than 2,000 models. Use fewer copies.');
          const add: ProjectModel[] = [], name = this.copyNamer();
          let id = first;
          for (let k = 0; k < p.nz; k++) for (let j = 0; j < p.ny; j++) for (let i = 0; i < p.nx; i++) {
            if (!i && !j && !k) continue;
            for (const m of src) add.push({ ...m, id: id++, name: name(m.name), pos: [m.pos[0] + i * p.dx, m.pos[1] + j * p.dy, m.pos[2] + k * p.dz] });
          }
          return { doc: { ...this.store.doc, models: [...this.store.doc.models, ...add] }, sel: { models: [...src, ...add].map((m) => m.id), mode: 'object', elems: null } };
        },
      });
    });
  }

  mirror(axis: 0 | 1 | 2) {
    this.attempt(() => {
      const src = this.targets(), c = this.view.boxOf(src.map((m) => m.id)).getCenter(new THREE.Vector3());
      const s = new THREE.Vector3(1, 1, 1).setComponent(axis, -1);
      this.transformModels('Mirror', new THREE.Matrix4().makeTranslation(c).scale(s).multiply(new THREE.Matrix4().makeTranslation(c.clone().negate())));
    });
  }

  dropToBed() {
    this.attempt(() => {
      const ids = new Set(this.targets().map((m) => m.id));
      this.store.setModels('Drop to bed', this.store.doc.models.map((m) => (ids.has(m.id) ? { ...m, pos: [m.pos[0], m.pos[1], m.pos[2] - this.view.boxOf([m.id]).min.z] as Vec3 } : m)));
    });
  }
  centerOnBed() {
    this.attempt(() => {
      const src = this.targets(), c = this.view.boxOf(src.map((m) => m.id));
      const mid = c.getCenter(new THREE.Vector3());
      this.transformModels('Center on bed', new THREE.Matrix4().makeTranslation(-mid.x, -mid.y, -c.min.z));
    });
  }

  worldMesh(m: ProjectModel): PolyMesh {
    const e = new THREE.Matrix4().compose(new THREE.Vector3(...m.pos), new THREE.Quaternion(...m.quat), new THREE.Vector3(1, 1, 1)).elements;
    return build.transformMesh(m.mesh, [e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]], [e[12], e[13], e[14]]);
  }
  private toLocal(world: PolyMesh, m: ProjectModel): PolyMesh {
    const e = new THREE.Matrix4().compose(new THREE.Vector3(...m.pos), new THREE.Quaternion(...m.quat), new THREE.Vector3(1, 1, 1)).invert().elements;
    return build.transformMesh(world, [e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]], [e[12], e[13], e[14]]);
  }

  join() {
    this.attempt(() => {
      const src = this.targets(2), keep = src[0], ids = new Set(src.map((m) => m.id));
      const mesh = this.toLocal(build.joinMeshes(src.map((m) => this.worldMesh(m))), keep);
      this.store.setModels('Join', this.store.doc.models.filter((m) => m === keep || !ids.has(m.id)).map((m) => (m === keep ? { ...m, mesh } : m)), { models: [keep.id], mode: 'object', elems: null });
    });
  }

  separate() {
    this.attempt(() => {
      const t = this.masks(), f = t.faces(), n = sel.countMask(f);
      if (!n || n === t.mesh.faceCount) throw new OpError('Select some of the faces to split off.');
      const { rest, part } = build.separate(t.mesh, f), id = this.store.nextId(this.store.doc.models);
      const models = this.store.doc.models.map((m) => (m.id === t.model.id ? { ...m, mesh: rest } : m));
      models.push({ ...t.model, id, name: this.freeName(`${t.model.name} part`), mesh: part });
      this.store.setModels('Split off', models, { models: [id], mode: 'object', elems: null });
    });
  }

  mergeFlat() {
    this.attempt(() => {
      const src = this.targets(), next = new Map(src.map((m) => [m.id, dis.mergeCoplanar(m.mesh, 0.2)]));
      const saved = src.reduce((a, m) => a + m.mesh.faceCount - next.get(m.id)!.faceCount, 0);
      if (!saved) return this.toast('The flat areas are already single faces.');
      this.store.setModels('Merge flat faces', this.store.doc.models.map((m) => (next.has(m.id) ? { ...m, mesh: next.get(m.id)! } : m)));
      this.toast(`${saved.toLocaleString()} fewer faces, same shape.`);
    });
  }

  repair() {
    this.attempt(() => {
      const src = this.targets();
      const notes: string[] = [];
      const next = new Map(src.map((m) => {
        const welded = dis.mergeByDistance(m.mesh, 0.001);
        let mesh = build.fixNormals(welded.mesh).mesh, filled = 0;
        if (mesh.topo.borderCount) { filled = build.borderLoops(mesh).length; mesh = build.fixNormals(build.fillHoles(mesh).mesh).mesh; }
        notes.push(`${m.name}: ${welded.count} vertices merged, ${filled} openings closed${mesh.topo.closed ? ', now a closed solid' : `, still ${mesh.topo.borderCount + mesh.topo.badEdges.length} problem edges`}.`);
        return [m.id, mesh] as const;
      }));
      this.store.setModels('Repair', this.store.doc.models.map((m) => (next.has(m.id) ? { ...m, mesh: next.get(m.id)! } : m)));
      this.toast(notes.join(' '));
    });
  }

  /* ---------- booleans ---------- */

  private job(job: Omit<Extract<Job, { kind: 'boolean' }>, 'id'> | Omit<Extract<Job, { kind: 'slice' }>, 'id'>): Promise<PolyMesh[]> {
    if (!this.worker) {
      this.worker = new Worker(new URL('./core/boolean.worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = (ev: MessageEvent<Reply>) => {
        const j = this.jobs.get(ev.data.id);
        this.jobs.delete(ev.data.id);
        if ('error' in ev.data) j?.fail(new OpError(ev.data.error)); else j?.ok(ev.data.meshes);
      };
      this.worker.onerror = () => {
        for (const j of this.jobs.values()) j.fail(new Error('The boolean engine stopped unexpectedly. The models may be too large.'));
        this.jobs.clear();
        this.worker?.terminate();
        this.worker = undefined;
      };
    }
    const id = ++this.jobId;
    return new Promise<RawMesh[]>((ok, fail) => {
      this.jobs.set(id, { ok, fail });
      this.worker!.postMessage({ ...job, id });
    }).then((l) => l.map((m) => new PolyMesh(m.pos, m.faceStart, m.corners, m.faceMat)));
  }
  private raw = (m: PolyMesh): RawMesh => ({ pos: m.pos, faceStart: m.faceStart, corners: m.corners, faceMat: m.faceMat });

  /** `baseId` is the model that stays; the other selected models are used on it. */
  async boolean(op: BooleanOp, baseId: number, keepTools: boolean) {
    if (this.busy) return;
    try {
      const src = this.targets(2), base = src.find((m) => m.id === baseId) ?? src[0], order = [base, ...src.filter((m) => m !== base)];
      const title = { union: 'Union', subtract: 'Subtract', intersect: 'Intersect' }[op], rev = this.store.revision;
      this.setBusy(`${title}…`);
      const [out] = await this.job({ kind: 'boolean', op, meshes: order.map((m) => this.raw(this.worldMesh(m))), names: order.map((m) => m.name) });
      if (rev !== this.store.revision) throw new OpError(`${title} was dropped because the project changed while it ran.`);
      if (!out.faceCount) throw new OpError(op === 'intersect' ? 'Those models don\'t overlap, so nothing would be left.' : 'Nothing would be left.');
      const mesh = this.toLocal(out, base), drop = new Set(keepTools ? [] : order.slice(1).map((m) => m.id));
      this.setBusy('');
      this.store.setModels(title, this.store.doc.models.filter((m) => !drop.has(m.id)).map((m) => (m.id === base.id ? { ...m, mesh } : m)), { models: [base.id], mode: 'object', elems: null });
    } catch (e) { this.fail(e); } finally { this.setBusy(''); }
  }

  async slice(axis: 0 | 1 | 2, at: number) {
    if (this.busy) return;
    try {
      const [m] = this.targets(), normal: Vec3 = [0, 0, 0], rev = this.store.revision;
      normal[axis] = 1;
      this.setBusy('Slicing…');
      const [a, b] = await this.job({ kind: 'slice', meshes: [this.raw(this.worldMesh(m))], names: [m.name], normal, offset: at });
      if (rev !== this.store.revision) throw new OpError('The slice was dropped because the project changed while it ran.');
      if (!a.faceCount || !b.faceCount) throw new OpError(`The cut at ${at} mm misses "${m.name}".`);
      const id = this.store.nextId(this.store.doc.models);
      this.setBusy('');
      this.store.setModels('Slice', [...this.store.doc.models.map((q) => (q.id === m.id ? { ...q, name: `${m.name} A`, mesh: this.toLocal(b, m) } : q)), { ...m, id, name: `${m.name} B`, mesh: this.toLocal(a, m) }], { models: [m.id, id], mode: 'object', elems: null });
    } catch (e) { this.fail(e); } finally { this.setBusy(''); }
  }
  private setBusy(s: string) { if (this.busy !== s) { this.busy = s; this.onUi(); } }

  /* ---------- materials ---------- */

  assignMaterial(id: number) {
    this.attempt(() => {
      if (this.mode === 'object') {
        const ids = new Set(this.targets().map((m) => m.id));
        this.store.setModels('Assign material', this.store.doc.models.map((m) => (ids.has(m.id) ? { ...m, mesh: m.mesh.withMaterials(new Uint16Array(m.mesh.faceCount).fill(id)) } : m)));
        return;
      }
      this.applyLive();
      const t = this.masks(), f = t.faces(), mats = t.mesh.faceMat.slice();
      if (!f.includes(1)) throw new OpError('Select the faces to color first.');
      for (let i = 0; i < f.length; i++) if (f[i]) mats[i] = id;
      this.store.updateModel('Assign material', t.model.id, { mesh: t.mesh.withMaterials(mats) });
    });
  }
  selectByMaterial(id: number) {
    this.applyLive();
    if (this.mode === 'object') { this.store.select({ models: this.store.doc.models.filter((m) => m.mesh.faceMat.includes(id) && this.store.isVisible(m)).map((m) => m.id) }); return; }
    const m = this.active!.mesh, f = new Uint8Array(m.faceCount);
    for (let i = 0; i < f.length; i++) if (m.faceMat[i] === id) f[i] = 1;
    this.store.select({ mode: 'face', elems: f });
  }

  /* ---------- selecting ---------- */

  setMode(mode: Mode) {
    this.applyLive();
    this.pickingLoop = false;
    if (mode !== 'object') {
      if (!this.active) return this.toast('Select a model first.');
      if (this.store.isLocked(this.active)) return this.toast(`"${this.active.name}" is locked.`);
    }
    this.store.setMode(mode);
  }

  selectWith(kind: 'all' | 'none' | 'invert' | 'grow' | 'shrink' | 'linked' | 'flat' | 'loop') {
    this.applyLive();
    const s = this.store.sel, m = this.active;
    if (s.mode === 'object') {
      const pick = this.store.doc.models.filter((q) => this.store.isVisible(q) && !this.store.isLocked(q)).map((q) => q.id);
      if (kind === 'all') this.store.select({ models: pick });
      if (kind === 'none') this.store.select({ models: [] });
      if (kind === 'invert') this.store.select({ models: pick.filter((id) => !s.models.includes(id)) });
      return;
    }
    const mesh = m!.mesh, mode = s.mode, n = sel.elementCount(mesh, mode), cur = s.elems ?? new Uint8Array(n);
    let out: Mask | null = null;
    if (kind === 'all') out = new Uint8Array(n).fill(1);
    else if (kind === 'invert') out = cur.map((x) => 1 - x);
    else if (kind === 'grow') out = sel.growSelection(mesh, mode, cur);
    else if (kind === 'shrink') out = sel.shrinkSelection(mesh, mode, cur);
    else if (kind === 'linked') out = sel.linkedSelection(mesh, mode, cur);
    else if (kind === 'flat') { if (mode !== 'face') return this.toast('Flat area works in face mode.'); out = sel.flatSelection(mesh, cur); }
    else if (kind === 'loop') {
      if (mode !== 'edge') return this.toast('Edge loop works in edge mode.');
      out = cur.slice();
      for (const e of maskList(cur)) for (const q of sel.edgeLoop(mesh, e)) out[q] = 1;
    }
    this.store.select({ elems: out?.includes(1) ? out : null });
  }

  private tmp = new Float64Array(3);
  private tmp2 = new Float64Array(3);

  /** The element of the active model under the cursor. */
  private pickElement(x: number, y: number, mode: sel.ElementMode): number {
    const m = this.active;
    if (!m) return -1;
    const mesh = m.mesh, hit = this.view.pickFace(x, y, (id) => id === m.id);
    if (mode === 'face') return hit?.face ?? -1;
    const [px, py] = this.view.local({ clientX: x, clientY: y }), project = this.view.projector(m.id), a = this.tmp, b = this.tmp2;
    let best = -1, bestD = hit ? 20 : 12;
    if (mode === 'vert') {
      const test = (v: number) => { project(mesh.pos, v * 3, a); if (a[2] > 1) return; const d = Math.hypot(a[0] - px, a[1] - py); if (d < bestD) { bestD = d; best = v; } };
      if (hit) for (let c = mesh.faceStart[hit.face]; c < mesh.faceStart[hit.face + 1]; c++) test(mesh.corners[c]);
      else for (let v = 0; v < mesh.vertexCount; v++) test(v);
      return best;
    }
    const topo = mesh.topo;
    const test = (e: number) => {
      const [u, v] = topo.edgeVerts(e);
      project(mesh.pos, u * 3, a); project(mesh.pos, v * 3, b);
      if (a[2] > 1 || b[2] > 1) return;
      const d = segmentDistance(px, py, a[0], a[1], b[0], b[1]);
      if (d < bestD) { bestD = d; best = e; }
    };
    if (hit) for (let c = mesh.faceStart[hit.face]; c < mesh.faceStart[hit.face + 1]; c++) test(topo.cornerEdge[c]);
    else if (topo.edgeCount < 500_000) for (let e = 0; e < topo.edgeCount; e++) test(e);
    return best;
  }

  private click(ev: PointerEvent) {
    const add = ev.shiftKey || ev.ctrlKey || ev.metaKey, s = this.store.sel;
    if (this.pickingLoop) {
      const e = this.pickElement(ev.clientX, ev.clientY, 'edge');
      if (e >= 0) this.startLoopCut(e);
      return;
    }
    if (this.live) return;
    if (s.mode === 'object') {
      const hit = this.view.pickFace(ev.clientX, ev.clientY, (id) => !this.store.isLocked(this.store.model(id)!));
      if (!hit) { if (!add && s.models.length) this.store.select({ models: [] }); return; }
      const has = s.models.includes(hit.id);
      this.store.select({ models: add ? (has ? s.models.filter((i) => i !== hit.id) : [...s.models, hit.id]) : [hit.id] });
      return;
    }
    const mesh = this.active!.mesh, i = this.pickElement(ev.clientX, ev.clientY, s.mode);
    if (i < 0) { if (!add && s.elems) this.store.select({ elems: null }); return; }
    let group = [i];
    if (ev.altKey) {
      if (s.mode === 'edge') group = sel.edgeLoop(mesh, i);
      else if (s.mode === 'face') group = maskList(sel.flatSelection(mesh, maskFrom(mesh.faceCount, [i])));
    }
    const mask = add && s.elems ? s.elems.slice() : new Uint8Array(sel.elementCount(mesh, s.mode));
    const on = add && s.elems?.[i] ? 0 : 1;
    for (const g of group) mask[g] = on;
    this.store.select({ elems: mask.includes(1) ? mask : null });
  }

  private boxSelect(x0: number, y0: number, x1: number, y1: number, add: boolean, remove: boolean) {
    const s = this.store.sel;
    const [ax, bx] = [Math.min(x0, x1), Math.max(x0, x1)], [ay, by] = [Math.min(y0, y1), Math.max(y0, y1)];
    const inside = (p: Float64Array) => p[2] <= 1 && p[0] >= ax && p[0] <= bx && p[1] >= ay && p[1] <= by, a = this.tmp;
    if (s.mode === 'object') {
      const hits = this.store.doc.models.filter((m) => {
        if (!this.store.isVisible(m) || this.store.isLocked(m)) return false;
        const project = this.view.projector(m.id), step = Math.max(1, Math.floor(m.mesh.vertexCount / 20000)) * 3;
        for (let i = 0; i < m.mesh.pos.length; i += step) { project(m.mesh.pos, i, a); if (inside(a)) return true; }
        return false;
      }).map((m) => m.id);
      this.store.select({ models: remove ? s.models.filter((i) => !hits.includes(i)) : add ? [...new Set([...s.models, ...hits])] : hits });
      return;
    }
    const model = this.active!, mesh = model.mesh, project = this.view.projector(model.id);
    const depth = this.xray ? null : this.view.depthReader();
    const visible = (p: Float64Array) => {
      if (!depth) return true;
      let far = 0;
      for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) far = Math.max(far, depth(p[0] + i, p[1] + j));
      return this.view.linearDepth(p[2]) <= far * 1.003;
    };
    const mask = (add || remove) && s.elems ? s.elems.slice() : new Uint8Array(sel.elementCount(mesh, s.mode));
    const value = remove ? 0 : 1;
    if (s.mode === 'face') {
      for (let f = 0; f < mesh.faceCount; f++) { project(mesh.faceCenter(f), 0, a); if (inside(a) && visible(a)) mask[f] = value; }
    } else {
      const ok = new Uint8Array(mesh.vertexCount);
      for (let v = 0; v < ok.length; v++) { project(mesh.pos, v * 3, a); if (inside(a) && visible(a)) ok[v] = 1; }
      if (s.mode === 'vert') ok.forEach((x, i) => { if (x) mask[i] = value; });
      else for (let e = 0; e < mask.length; e++) { const [u, v] = mesh.topo.edgeVerts(e); if (ok[u] && ok[v]) mask[e] = value; }
    }
    this.store.select({ elems: mask.includes(1) ? mask : null });
  }

  /* ---------- pointer ---------- */

  private bindPointer() {
    const el = this.view.renderer.domElement;
    let down: { x: number; y: number; moved: boolean; alt: boolean; gizmo: boolean; start: number } | null = null;
    let hoverAt: PointerEvent | null = null, hoverBusy = false, hoverCost = 0;
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    el.addEventListener('pointerdown', (e) => {
      (document.activeElement as HTMLElement | null)?.blur?.();
      this.view.orbit.mouseButtons.LEFT = e.altKey ? THREE.MOUSE.ROTATE : null;
      if (e.button !== 0) return;
      const L = this.live, onGizmo = this.view.gizmo.dragging || (!!this.view.gizmo.object && this.view.gizmo.axis !== null);
      down = { x: e.clientX, y: e.clientY, moved: false, alt: e.altKey, gizmo: onGizmo, start: L?.tool.drag ? L.values[L.tool.drag] : 0 };
      if (!onGizmo) el.setPointerCapture(e.pointerId);
    }, true);
    el.addEventListener('pointermove', (e) => {
      if (down && !down.gizmo) {
        const dx = e.clientX - down.x, dy = e.clientY - down.y;
        if (!down.moved && Math.hypot(dx, dy) < 5) return;
        down.moved = true;
        if (down.alt) return;
        const L = this.live;
        if (L) {
          if (!L.tool.drag) return;
          const p = L.tool.params.find((q) => q.key === L.tool.drag)!;
          const raw = down.start + (dx - dy) * this.mmPerPixel(), step = this.snapOn ? this.snap : 0.01;
          this.setLive({ [p.key]: Math.round(raw / step) * step });
          return;
        }
        const [x0, y0] = this.view.local({ clientX: down.x, clientY: down.y }), [x1, y1] = this.view.local(e);
        Object.assign(this.boxEl.style, { display: 'block', left: `${Math.min(x0, x1)}px`, top: `${Math.min(y0, y1)}px`, width: `${Math.abs(x1 - x0)}px`, height: `${Math.abs(y1 - y0)}px` });
        return;
      }
      hoverAt = e;
      if (hoverBusy || e.buttons) return;
      hoverBusy = true;
      const wait = hoverCost > 12 ? Math.min(400, hoverCost * 4) : 0;
      window.setTimeout(() => requestAnimationFrame(() => {
        hoverBusy = false;
        const t = performance.now();
        if (hoverAt && !down) this.hover(hoverAt);
        hoverCost = performance.now() - t;
      }), wait);
    });
    el.addEventListener('pointerleave', () => { hoverAt = null; this.overlay.hover(null); this.view.render(); });
    const up = (e: PointerEvent) => {
      const d = down;
      down = null;
      this.boxEl.style.display = 'none';
      if (!d || d.gizmo || e.type === 'pointercancel') return;
      if (!d.moved) return this.click(e);
      if (d.alt || this.live || this.pickingLoop) return;
      this.boxSelect(...this.view.local({ clientX: d.x, clientY: d.y }), ...this.view.local(e), e.shiftKey, e.ctrlKey || e.metaKey);
    };
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('dblclick', (e) => {
      if (this.mode !== 'object' || this.live) return;
      const hit = this.view.pickFace(e.clientX, e.clientY, (id) => !this.store.isLocked(this.store.model(id)!));
      if (hit) { this.store.select({ models: [hit.id] }); this.setMode('face'); }
    });
  }

  private mmPerPixel(): number {
    const v = this.view, h = v.host.clientHeight;
    if (v.camera === v.ortho) return (v.ortho.top - v.ortho.bottom) / v.ortho.zoom / h;
    return (2 * Math.tan((v.persp.fov * Math.PI) / 360) * v.camera.position.distanceTo(v.orbit.target)) / h;
  }

  private hover(e: PointerEvent) {
    const m = this.active, s = this.store.sel;
    if (s.mode === 'object' || !m || this.live || this.view.gizmo.dragging) return;
    const at = this.view.views.get(m.id)!.object, mesh = m.mesh;
    const mode: sel.ElementMode = this.pickingLoop ? 'edge' : s.mode, i = this.pickElement(e.clientX, e.clientY, mode);
    if (i < 0) this.overlay.hover(null);
    else if (this.pickingLoop) {
      const { crossings, edges } = quadStrip(mesh, i), mid = new Map<number, Vec3>(), lines: number[] = [];
      for (const { edge } of edges) { const [a, b] = mesh.topo.edgeVerts(edge), p = mesh.vert(a), q = mesh.vert(b); mid.set(edge, [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2, (p[2] + q[2]) / 2]); }
      for (const c of crossings) lines.push(...mid.get(mesh.topo.cornerEdge[c.entry])!, ...mid.get(mesh.topo.cornerEdge[c.exit])!);
      if (!lines.length) { const [a, b] = mesh.topo.edgeVerts(i); lines.push(...mesh.vert(a), ...mesh.vert(b)); }
      this.overlay.hover({ lines: new Float32Array(lines) }, at);
    } else if (mode === 'vert') this.overlay.hover({ point: mesh.vert(i) }, at);
    else {
      const lines: number[] = [];
      if (mode === 'edge') { const [a, b] = mesh.topo.edgeVerts(i); lines.push(...mesh.vert(a), ...mesh.vert(b)); }
      else { const f = mesh.face(i); f.forEach((v, k) => lines.push(...mesh.vert(v), ...mesh.vert(f[(k + 1) % f.length]))); }
      this.overlay.hover({ lines: new Float32Array(lines) }, at);
    }
    this.view.render();
  }

  /* ---------- moving, rotating, scaling ---------- */

  setGizmo(g: GizmoMode) { this.gizmo = g; this.placeGizmo(); this.view.render(); this.onUi(); }

  private pivot(): { at: THREE.Vector3; axes: THREE.Quaternion } | null {
    const s = this.store.sel, axes = new THREE.Quaternion(), m = this.active;
    if (!m || this.live || this.store.isLocked(m)) return null;
    if (this.orientation !== 'global') axes.fromArray(m.quat);
    if (s.mode === 'object') {
      const box = this.view.boxOf(s.models.filter((id) => !this.store.isLocked(this.store.model(id)!)));
      if (box.isEmpty()) return null;
      if (s.models.length === 1) {
        const b = m.mesh.bounds(), c = new THREE.Vector3((b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2);
        return { at: c.applyQuaternion(new THREE.Quaternion(...m.quat)).add(new THREE.Vector3(...m.pos)), axes };
      }
      return { at: box.getCenter(new THREE.Vector3()), axes };
    }
    if (!s.elems) return null;
    const c = sel.selectionCenter(m.mesh, sel.toVerts(m.mesh, s.mode, s.elems));
    if (!c) return null;
    if (this.orientation === 'normal') {
      const [x, y, z] = sel.basisFor(sel.selectionNormal(m.mesh, s.mode, s.elems));
      axes.multiply(new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(new THREE.Vector3(...x), new THREE.Vector3(...y), new THREE.Vector3(...z))));
    }
    return { at: new THREE.Vector3(...c).applyQuaternion(new THREE.Quaternion(...m.quat)).add(new THREE.Vector3(...m.pos)), axes };
  }

  /** Center of the selection in world space, for the number fields. */
  selectionPoint(): THREE.Vector3 | null { return this.pivot()?.at ?? null; }

  private placeGizmo() {
    const g = this.view.gizmo, p = this.gizmo === 'none' ? null : this.pivot();
    if (g.dragging) return;
    if (!p) { g.detach(); return; }
    this.view.proxy.position.copy(p.at);
    this.view.proxy.quaternion.copy(p.axes);
    this.view.proxy.scale.set(1, 1, 1);
    this.view.proxy.updateMatrixWorld();
    if (this.gizmo !== 'none') g.setMode(this.gizmo);
    g.attach(this.view.proxy);
  }

  private bindGizmo() {
    const g = this.view.gizmo, { proxy } = this.view;
    let start: { at: THREE.Vector3; axes: THREE.Quaternion } | null = null, last: THREE.Matrix4 | null = null;
    let verts: Mask | null = null, first = 0, end = 0, pos: Float32Array | null = null;
    g.addEventListener('mouseDown', () => {
      start = { at: proxy.position.clone(), axes: proxy.quaternion.clone() };
      last = null;
      this.overlay.hover(null);
      const s = this.store.sel, m = this.active!;
      if (s.mode !== 'object') {
        verts = sel.toVerts(m.mesh, s.mode, s.elems!);
        first = verts.indexOf(1); end = verts.lastIndexOf(1);
        pos = m.mesh.pos.slice();
      }
    });
    g.addEventListener('objectChange', () => {
      if (!start) return;
      const snap = this.snapOn ? this.snap : 0, inv = start.axes.clone().invert();
      const d = proxy.position.clone().sub(start.at).applyQuaternion(inv);
      if (snap && this.gizmo === 'translate') for (const k of ['x', 'y', 'z'] as const) d[k] = Math.round(d[k] / snap) * snap;
      proxy.position.copy(start.at).add(d.applyQuaternion(start.axes));
      const s = this.store.sel, model = this.active!;
      if (snap && this.gizmo === 'scale' && s.mode === 'object' && s.models.length === 1 && this.orientation !== 'global') {
        // Land on sizes that are multiples of the snap step.
        const b = model.mesh.bounds();
        ['x', 'y', 'z'].forEach((k, i) => {
          const size = b.max[i] - b.min[i], a = k as 'x';
          if (size > 0) proxy.scale[a] = Math.max(snap, Math.round((size * proxy.scale[a]) / snap) * snap) / size;
        });
      }
      const A = new THREE.Matrix4().makeRotationFromQuaternion(start.axes);
      const R = new THREE.Matrix4().makeRotationFromQuaternion(proxy.quaternion.clone().multiply(inv));
      const M = new THREE.Matrix4().makeTranslation(proxy.position).multiply(R).multiply(A).scale(proxy.scale).multiply(A.clone().transpose()).multiply(new THREE.Matrix4().makeTranslation(start.at.clone().negate()));
      last = M;
      if (s.mode === 'object') {
        for (const m of this.store.selectedModels) {
          if (this.store.isLocked(m)) continue;
          const o = this.view.views.get(m.id)!.object;
          o.matrixAutoUpdate = false;
          o.matrix.copy(M).multiply(modelMatrix(m));
          o.matrixWorldNeedsUpdate = true;
        }
        this.overlay.followOutlines();
      } else if (pos && verts) {
        const W = modelMatrix(model), v = new THREE.Vector3(), L = W.clone().invert().multiply(M).multiply(W), src = model.mesh.pos;
        for (let i = first; i <= end; i++) if (verts[i]) v.fromArray(src, i * 3).applyMatrix4(L).toArray(pos, i * 3);
        this.view.views.get(model.id)!.movePositions(pos, first, end);
        this.overlay.refreshThick();
      }
      this.view.render();
      this.onDrag?.(proxy.position, this.gizmo === 'translate' ? proxy.position.clone().sub(start.at) : null);
    });
    g.addEventListener('mouseUp', () => {
      const M = last, s = this.store.sel, p = pos, m = this.active;
      start = null; last = null; pos = null; verts = null;
      for (const v of this.view.views.values()) v.object.matrixAutoUpdate = true;
      this.onDrag?.(null, null);
      if (!M || !m) return;
      const label = { translate: 'Move', rotate: 'Rotate', scale: 'Scale', none: '' }[this.gizmo];
      // The gizmo still counts as being dragged until this event is over.
      queueMicrotask(() => { if (s.mode === 'object') this.transformModels(label, M); else this.store.updateModel(label, m.id, { mesh: m.mesh.withPositions(p!) }); });
    });
    this.view.gizmo.setRotationSnap(Math.PI / 36);
  }
  onDrag?: (at: THREE.Vector3 | null, delta: THREE.Vector3 | null) => void;

  setSnap(step: number, on: boolean) {
    this.snap = step;
    this.snapOn = on;
    this.view.gizmo.setRotationSnap(on ? Math.PI / 36 : null);
    this.onUi();
  }

  /** Apply a world-space transform to the selected models. Scaling goes into the mesh, so sizes stay in mm. */
  transformModels(label: string, M: THREE.Matrix4) {
    const ids = new Set(this.store.selectedModels.filter((m) => !this.store.isLocked(m)).map((m) => m.id));
    this.store.setModels(label, this.store.doc.models.map((m) => {
      if (!ids.has(m.id)) return m;
      const W = M.clone().multiply(modelMatrix(m)), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
      W.decompose(p, q, s);
      const rigid = Math.abs(s.x - 1) < 1e-6 && Math.abs(s.y - 1) < 1e-6 && Math.abs(s.z - 1) < 1e-6;
      if (rigid) return { ...m, pos: p.toArray(), quat: q.toArray() as ProjectModel['quat'] };
      // Keep the model's own rotation and bake the rest.
      const L = new THREE.Matrix4().compose(p, new THREE.Quaternion(...m.quat), new THREE.Vector3(1, 1, 1)).invert().multiply(W).elements;
      return { ...m, pos: p.toArray(), mesh: build.transformMesh(m.mesh, [L[0], L[4], L[8], L[1], L[5], L[9], L[2], L[6], L[10]]) };
    }));
  }

  /** Move the selection so that its center lands on `v` along one axis. */
  moveTo(axis: 0 | 1 | 2, v: number) {
    this.applyLive();
    const p = this.pivot();
    if (!p || !Number.isFinite(v)) return;
    const d = new THREE.Vector3().setComponent(axis, v - p.at.getComponent(axis));
    if (d.length() < 1e-7) return;
    if (this.mode === 'object') return this.transformModels('Move', new THREE.Matrix4().makeTranslation(d));
    const m = this.active!, s = this.store.sel, verts = sel.toVerts(m.mesh, s.mode as sel.ElementMode, s.elems!);
    d.applyQuaternion(new THREE.Quaternion(...m.quat).invert());
    const pos = m.mesh.pos.slice();
    for (let i = 0; i < verts.length; i++) if (verts[i]) { pos[i * 3] += d.x; pos[i * 3 + 1] += d.y; pos[i * 3 + 2] += d.z; }
    this.store.updateModel('Move', m.id, { mesh: m.mesh.withPositions(pos) });
  }

  /** Resize the active model along its own axis, or all axes together. */
  resize(axis: 0 | 1 | 2, size: number, uniform: boolean) {
    this.applyLive();
    const m = this.active;
    if (!m || !(size > 0) || this.store.isLocked(m)) return;
    const b = m.mesh.bounds(), old = b.max[axis] - b.min[axis];
    if (old <= 0 || Math.abs(old - size) < 1e-6) return;
    const k = size / old, s: Vec3 = uniform ? [k, k, k] : [1, 1, 1];
    s[axis] = k;
    // Stay put sideways and keep standing on the same height.
    const c: Vec3 = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, b.min[2]];
    const mesh = build.transformMesh(m.mesh, [s[0], 0, 0, 0, s[1], 0, 0, 0, s[2]], [c[0] * (1 - s[0]), c[1] * (1 - s[1]), c[2] * (1 - s[2])]);
    this.store.updateModel('Resize', m.id, { mesh });
  }

  setRotation(deg: Vec3) {
    const m = this.active;
    if (!m || deg.some((d) => !Number.isFinite(d)) || this.store.isLocked(m)) return;
    const at = this.pivot()!.at, q = new THREE.Quaternion().setFromEuler(new THREE.Euler(...(deg.map((d) => (d * Math.PI) / 180) as Vec3), 'ZYX'));
    const turn = q.clone().multiply(new THREE.Quaternion(...m.quat).invert());
    const pos = new THREE.Vector3(...m.pos).sub(at).applyQuaternion(turn).add(at);
    this.store.updateModel('Rotate', m.id, { pos: pos.toArray(), quat: q.toArray() as ProjectModel['quat'] });
  }
}

export function modelMatrix(m: ProjectModel): THREE.Matrix4 {
  return new THREE.Matrix4().compose(new THREE.Vector3(...m.pos), new THREE.Quaternion(...m.quat), new THREE.Vector3(1, 1, 1));
}
