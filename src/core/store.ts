import type { Material, Project, ProjectModel } from './io';
import type { PolyMesh } from './mesh';
import { convertSelection, elementCount, type ElementMode } from './selection';
import type { Mask } from './ops/common';

export type Mode = 'object' | ElementMode;
export interface Selection {
  /** Selected model ids in the order they were picked. The last one is active. */
  models: number[];
  mode: Mode;
  /** Selected elements of the active model, or null when nothing is selected. */
  elems: Mask | null;
}
interface Step { label: string; doc: Project; sel: Selection }

const MAX_STEPS = 200, MAX_BYTES = 1.2e9;

export const DEFAULT_MATERIAL: Material = { id: 0, name: 'Default', color: '#b9bec7', roughness: 0.6 };
export const emptyProject = (): Project => ({
  layers: [{ id: 1, name: 'Layer 1', visible: true, locked: false }], models: [], materials: [DEFAULT_MATERIAL],
});

/** The open project, what is selected in it, and undo history. */
export class Store {
  private past: Step[] = [];
  private future: Step[] = [];
  private label = 'Open';
  private listeners: (() => void)[] = [];
  activeLayer = 1;
  activeMaterial = 0;
  /** Goes up with each change to the project itself, not to the selection. */
  revision = 0;

  constructor(public doc: Project = emptyProject(), public sel: Selection = { models: [], mode: 'object', elems: null }) {}

  onChange(fn: () => void) { this.listeners.push(fn); }
  emit() { for (const f of this.listeners) f(); }

  get active(): ProjectModel | undefined {
    const id = this.sel.models.at(-1);
    return this.doc.models.find((m) => m.id === id);
  }
  get selectedModels(): ProjectModel[] {
    return this.sel.models.map((id) => this.doc.models.find((m) => m.id === id)!).filter(Boolean);
  }
  model(id: number) { return this.doc.models.find((m) => m.id === id); }
  layerOf(m: ProjectModel) { return this.doc.layers.find((l) => l.id === m.layer); }
  isVisible(m: ProjectModel) { return m.visible && (this.layerOf(m)?.visible ?? true); }
  isLocked(m: ProjectModel) { return m.locked || (this.layerOf(m)?.locked ?? false); }
  nextId(list: { id: number }[]) { return list.reduce((a, b) => Math.max(a, b.id), 0) + 1; }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
  get undoLabel() { return this.label; }

  commit(label: string, doc: Project, sel: Selection = this.sel) {
    this.past.push({ label: this.label, doc: this.doc, sel: this.sel });
    this.label = label;
    this.future = [];
    this.swap(doc, sel);
    this.trim();
    this.emit();
  }

  setModels(label: string, models: ProjectModel[], sel?: Selection) { this.commit(label, { ...this.doc, models }, sel); }

  updateModel(label: string, id: number, patch: Partial<ProjectModel>, sel?: Selection) {
    this.setModels(label, this.doc.models.map((m) => (m.id === id ? { ...m, ...patch } : m)), sel);
  }

  select(sel: Partial<Selection>) {
    const next = { ...this.sel, ...sel };
    if (next.models.at(-1) !== this.sel.models.at(-1) && !('elems' in sel)) next.elems = null;
    this.sel = next;
    this.emit();
  }

  setMode(mode: Mode) {
    if (mode === this.sel.mode) return;
    const m = this.active;
    if (mode !== 'object' && !m) return;
    let elems: Mask | null = null;
    if (mode !== 'object' && this.sel.mode !== 'object' && this.sel.elems) elems = convertSelection(m!.mesh, this.sel.mode, mode, this.sel.elems);
    this.sel = { models: mode === 'object' ? this.sel.models : [m!.id], mode, elems };
    this.emit();
  }

  undo() { this.travel(this.past, this.future); }
  redo() { this.travel(this.future, this.past); }
  private travel(from: Step[], to: Step[]) {
    const s = from.pop();
    if (!s) return;
    to.push({ label: this.label, doc: this.doc, sel: this.sel });
    this.label = s.label;
    this.swap(s.doc, s.sel);
    this.emit();
  }

  replace(doc: Project) {
    this.past = [];
    this.future = [];
    this.label = 'Open';
    this.activeLayer = doc.layers[0].id;
    this.activeMaterial = doc.materials[0].id;
    this.swap(doc, { models: [], mode: 'object', elems: null });
    this.emit();
  }

  private swap(doc: Project, sel: Selection) {
    // Old meshes stay in history, but their derived tables are large and can be rebuilt.
    const live = new Set(doc.models.map((m) => m.mesh));
    for (const m of this.doc.models) if (!live.has(m.mesh)) m.mesh.dropCaches();
    this.doc = doc;
    const act = doc.models.find((m) => m.id === sel.models.at(-1));
    let elems = sel.elems;
    if (elems && (!act || sel.mode === 'object' || elems.length !== elementCount(act.mesh, sel.mode))) elems = null;
    this.sel = { models: sel.models.filter((id) => doc.models.some((m) => m.id === id)), mode: act ? sel.mode : 'object', elems };
    if (!doc.layers.some((l) => l.id === this.activeLayer)) this.activeLayer = doc.layers[0].id;
    if (!doc.materials.some((m) => m.id === this.activeMaterial)) this.activeMaterial = doc.materials[0].id;
    this.revision++;
  }

  private trim() {
    if (this.past.length > MAX_STEPS) this.past.shift();
    const seen = new Set<ArrayBufferLike>();
    let bytes = 0;
    const add = (m: PolyMesh) => {
      for (const a of [m.pos, m.faceStart, m.corners, m.faceMat]) if (!seen.has(a.buffer)) { seen.add(a.buffer); bytes += a.byteLength; }
    };
    for (const m of this.doc.models) add(m.mesh);
    let keep = this.past.length;
    while (keep > 0 && bytes < MAX_BYTES) for (const m of this.past[--keep].doc.models) add(m.mesh);
    if (keep > 0 && bytes >= MAX_BYTES) this.past.splice(0, Math.min(keep, this.past.length - 1));
  }
}
