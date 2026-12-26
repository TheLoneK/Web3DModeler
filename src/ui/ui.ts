import type { App, GizmoMode, LiveState, Orientation } from '../app';
import type { BooleanOp } from '../core/boolean';
import type { Material, ProjectLayer, ProjectModel } from '../core/io';
import { distance, type PolyMesh } from '../core/mesh';
import { maskList } from '../core/ops/common';
import { countMask, toVerts } from '../core/selection';
import { DEFAULT_MATERIAL, type Mode } from '../core/store';
import { PRIMITIVES } from '../core/primitives';
import type { ViewName } from '../view/viewport';
import * as THREE from 'three';
import { fmt, h, icon, numberBox } from './dom';
import type { Files } from './files';

interface Action { label: string; key?: string; run: () => void; title?: string }

const MODES: [Mode, string, string][] = [['object', 'Object', '1'], ['vert', 'Vertex', '2'], ['edge', 'Edge', '3'], ['face', 'Face', '4']];
const CHECK_LIMIT = 300_000;

export function buildUi(root: HTMLElement, make: (stage: HTMLElement, box: HTMLElement) => App, makeFiles: (app: App) => Files) {
  const box = h('div', { class: 'box' }), stage = h('main', { class: 'stage' });
  const top = h('header', { class: 'top' }), left = h('nav', { class: 'side', 'aria-label': 'Tools' }), right = h('aside', { class: 'side right' }), status = h('footer', { class: 'status' });
  root.append(top, left, stage, right, status);
  const app = make(stage, box), files = makeFiles(app), { store } = app;
  const card = h('div', { class: 'card', hidden: true }), toasts = h('div', { class: 'toasts', 'aria-live': 'polite' }), readout = h('div', { class: 'readout' });
  const empty = h('div', { class: 'empty' }), busy = h('div', { class: 'busy', hidden: true });
  stage.append(box, viewButtons(), empty, card, readout, busy, toasts);

  /* ---------- actions ---------- */

  const A: Record<string, Action> = {
    extrude: { label: 'Extrude', key: 'E', run: () => app.extrude() },
    inset: { label: 'Inset', key: 'I', run: () => app.inset() },
    bevel: { label: 'Bevel', key: 'B', run: () => app.bevel() },
    loop: { label: 'Loop cut', key: 'L', run: () => app.loopCutTool() },
    subdivide: { label: 'Subdivide', key: 'U', run: () => app.subdivide() },
    split: { label: 'Add vertices', key: 'V', run: () => app.splitEdges(), title: 'Put evenly spaced vertices on the selected edges' },
    connect: { label: 'Connect', key: 'J', run: () => app.connect(), title: 'Cut a face between two selected vertices' },
    bridge: { label: 'Bridge', key: 'P', run: () => app.bridge(), title: 'Join two faces with a tunnel, or two open borders' },
    fill: { label: 'Fill', key: 'F', run: () => app.fill(), title: 'Close openings' },
    merge: { label: 'Merge', key: 'M', run: () => app.merge(), title: 'Merge the selection to its center' },
    mergeClose: { label: 'Merge close', run: () => app.mergeClose(), title: 'Merge vertices that are nearly touching' },
    joinFaces: { label: 'Join faces', key: 'O', run: () => app.joinFaces(), title: 'Turn the selected faces into one' },
    flip: { label: 'Flip normals', run: () => app.flip() },
    del: { label: 'Delete', key: 'Del', run: () => app.remove(), title: 'Delete and keep the surface closed' },
    delOpen: { label: 'Delete, leave open', key: '⇧Del', run: () => app.remove(true), title: 'Delete the touching faces and leave an opening' },
    separate: { label: 'Split off faces', run: () => app.separate(), title: 'Move the selected faces to a new model' },
    all: { label: 'All', key: 'A', run: () => app.selectWith('all') },
    none: { label: 'None', key: 'Esc', run: () => app.selectWith('none') },
    invert: { label: 'Invert', run: () => app.selectWith('invert') },
    grow: { label: 'Grow', key: '+', run: () => app.selectWith('grow') },
    shrink: { label: 'Shrink', key: '−', run: () => app.selectWith('shrink') },
    linked: { label: 'Linked', run: () => app.selectWith('linked'), title: 'Everything connected to the selection' },
    flat: { label: 'Flat area', run: () => app.selectWith('flat'), title: 'Neighbors in the same plane. Alt+click a face does this too.' },
    edgeLoop: { label: 'Edge loop', run: () => app.selectWith('loop'), title: 'Alt+click an edge does this too.' },
    duplicate: { label: 'Duplicate', key: 'Ctrl D', run: () => app.duplicate() },
    array: { label: 'Array', run: () => app.array(), title: 'Evenly spaced copies' },
    join: { label: 'Join', run: () => app.join(), title: 'Put the selected models into one without combining their volumes' },
    bed: { label: 'Drop to bed', run: () => app.dropToBed() },
    center: { label: 'Center on bed', run: () => app.centerOnBed() },
    mergeFlat: { label: 'Merge flat faces', run: () => app.mergeFlat(), title: 'Turn flat areas made of many triangles into single faces' },
    repair: { label: 'Repair', run: () => app.repair(), title: 'Join loose vertices, close openings and turn faces outward' },
  };
  const btn = (id: string) => {
    const a = A[id];
    return h('button', { onclick: a.run, title: a.title, dataset: { act: id } }, a.label, a.key && h('kbd', {}, a.key));
  };
  const group = (title: string, ids: string[], two = false) => [h('h3', {}, title), h('div', { class: `tools${two ? ' two' : ''}` }, ...ids.map(btn))];

  /* ---------- top bar ---------- */

  const menu = (label: string, items: (Action | null)[]) => {
    const m = h('div', { class: 'menu' },
      h('button', { onclick: (e: Event) => { e.stopPropagation(); const was = m.classList.contains('open'); closeMenus(); m.classList.toggle('open', !was); } }, label),
      h('div', { class: 'pop' }, ...items.map((i) => (i ? h('button', { onclick: () => { closeMenus(); i.run(); }, title: i.title }, i.label, i.key && h('kbd', {}, i.key)) : h('hr')))));
    return m;
  };
  const closeMenus = () => root.querySelectorAll('.menu.open').forEach((m) => m.classList.remove('open'));
  addEventListener('pointerdown', (e) => { if (!(e.target as Element).closest('.menu')) closeMenus(); }, true);
  const undo = h('button', { onclick: () => step('undo'), title: 'Undo (Ctrl Z)' }, 'Undo'), redo = h('button', { onclick: () => step('redo'), title: 'Redo (Ctrl Shift Z)' }, 'Redo');
  const step = (d: 'undo' | 'redo') => { if (app.live) app.cancelLive(); else { app.pickingLoop = false; store[d](); } };
  const modeBtns = MODES.map(([m, label, key]) => h('button', { onclick: () => app.setMode(m), title: `${label} mode (${key})` }, label));
  const gizmos: [GizmoMode, string, string][] = [['none', 'Select', 'Q'], ['translate', 'Move', 'G'], ['rotate', 'Rotate', 'R'], ['scale', 'Scale', 'S']];
  const gizmoBtns = gizmos.map(([g, label, key]) => h('button', { onclick: () => app.setGizmo(g), title: `${label} (${key})` }, label));
  const orient = h('select', { title: 'Direction of the move, rotate and scale handles', 'aria-label': 'Handle direction', onchange: () => { app.orientation = orient.value as Orientation; app.sync(); } },
    h('option', { value: 'global' }, 'World axes'), h('option', { value: 'local' }, 'Model axes'), h('option', { value: 'normal' }, 'Face direction'));
  orient.style.width = 'auto';
  const snapOn = h('input', { type: 'checkbox', checked: true, onchange: () => app.setSnap(app.snap, snapOn.checked) });
  const snapBox = numberBox(app.snap, (v) => { if (v > 0) app.setSnap(v, app.snapOn); else snapBox.show(app.snap); }, { label: 'Snap step in mm', step: 0.1 });
  const xray = h('input', { type: 'checkbox', onchange: () => { app.xray = xray.checked; } });
  const wire = h('input', { type: 'checkbox', checked: true, onchange: () => { app.wireframe = wire.checked; app.sync(); } });
  top.append(
    menu('File', [
      { label: 'New project', run: () => files.newProject() },
      { label: 'Open project or model…', key: 'Ctrl O', run: () => files.open() },
      { label: 'Save project', key: 'Ctrl S', run: () => files.saveProject() },
      null,
      { label: 'Export 3MF (with colors)', run: () => files.export('3mf') },
      { label: 'Export STL', run: () => files.export('stl') },
      { label: 'Export OBJ', run: () => files.export('obj') },
    ]),
    menu('Add', Object.entries(PRIMITIVES).map(([k, p]) => ({ label: p.name, run: () => app.addPrimitive(k) }))),
    h('div', { class: 'seg' }, undo, redo),
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Mode' }, ...modeBtns),
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Handles' }, ...gizmoBtns),
    orient,
    h('div', { class: 'snap' }, h('label', { class: 'check', title: 'Move, scale and tool dragging land on multiples of this step. Rotation snaps to 5°.' }, snapOn, 'Snap'), snapBox.root, h('span', { class: 'hint' }, 'mm')),
    h('label', { class: 'check', title: 'Box select reaches through to hidden parts' }, xray, 'Select through'),
    h('label', { class: 'check', title: 'Show edges in the edit modes' }, wire, 'Edges'),
    h('span', { class: 'grow' }),
    h('button', { onclick: () => help.showModal(), title: 'Shortcuts (?)' }, 'Shortcuts'),
  );

  function viewButtons() {
    const v = (n: ViewName, l: string) => h('button', { onclick: () => app.view.look(n) }, l);
    const ortho = h('button', { onclick: () => { const on = app.view.camera !== app.view.ortho; app.view.setOrtho(on); ortho.classList.toggle('on', on); }, title: 'No perspective (N)' }, 'Flat view');
    ortho.id = 'ortho';
    return h('div', { class: 'views' },
      h('div', { class: 'seg' }, v('home', '3D'), v('top', 'Top'), v('front', 'Front'), v('right', 'Right')),
      h('div', { class: 'seg' }, ortho, h('button', { onclick: () => app.frame(), title: 'Zoom to the selection (Z)' }, 'Zoom to fit')));
  }

  /* ---------- left tools ---------- */

  const objectTools = h('div', {},
    h('h3', {}, 'Add'), h('div', { class: 'tools two' }, ...Object.entries(PRIMITIVES).map(([k, p]) => h('button', { onclick: () => app.addPrimitive(k) }, p.name))),
    ...group('Models', ['duplicate', 'array', 'join', 'del']),
    h('h3', {}, 'Mirror'), h('div', { class: 'tools', style: '' }, h('div', { class: 'seg' }, ...(['X', 'Y', 'Z'] as const).map((a, i) => h('button', { onclick: () => app.mirror(i as 0 | 1 | 2), 'aria-label': `Mirror ${a}` }, a)))),
    ...group('Placement', ['bed', 'center']),
    ...group('Clean up', ['mergeFlat', 'repair']),
    ...group('Select', ['all', 'invert'], true));
  const editTools = h('div', {},
    ...group('Build', ['extrude', 'inset', 'bevel', 'loop', 'subdivide', 'split', 'connect', 'bridge']),
    ...group('Remove', ['del', 'delOpen', 'joinFaces', 'merge', 'mergeClose']),
    ...group('Surface', ['fill', 'flip', 'separate']),
    ...group('Select', ['all', 'none', 'invert', 'linked', 'grow', 'shrink'], true),
    h('div', { class: 'tools', style: '' }, btn('flat'), btn('edgeLoop')));
  editTools.lastElementChild!.setAttribute('style', 'margin-top:3px');
  left.append(objectTools, editTools);

  /* ---------- right: outliner ---------- */

  const tree = h('div', { class: 'tree' });
  const collapsed = new Set<number>();
  let renaming: string | null = null;
  const setLayers = (label: string, layers: ProjectLayer[]) => { app.applyLive(); store.commit(label, { ...store.doc, layers }); };
  const patchLayer = (label: string, id: number, p: Partial<ProjectLayer>) => setLayers(label, store.doc.layers.map((l) => (l.id === id ? { ...l, ...p } : l)));
  const patchModel = (label: string, id: number, p: Partial<ProjectModel>) => { app.applyLive(); store.updateModel(label, id, p); };
  const leaveIfHidden = () => { const a = store.active; if (a && store.sel.mode !== 'object' && (!store.isVisible(a) || store.isLocked(a))) store.setMode('object'); };

  const nameEl = (key: string, name: string, rename: (s: string) => void) => {
    if (renaming !== key) return h('span', { class: 'name', title: name, ondblclick: (e: Event) => { e.stopPropagation(); renaming = key; drawTree(); } }, name);
    const input = h('input', { type: 'text', value: name, 'aria-label': 'Name', onblur: () => done(true), onkeydown: (e: KeyboardEvent) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); } });
    const done = (ok: boolean) => {
      if (renaming !== key) return;
      renaming = null;
      const v = input.value.trim();
      if (ok && v && v !== name) rename(v); else drawTree();
    };
    queueMicrotask(() => { input.focus(); input.select(); });
    return input;
  };

  function drawTree() {
    const { doc } = store, picked = new Set(store.sel.models), act = store.sel.models.at(-1);
    const scroll = tree.scrollTop;
    tree.replaceChildren(...doc.layers.flatMap((l) => {
      const models = doc.models.filter((m) => m.layer === l.id);
      const row = h('div', {
        class: `item layer${store.activeLayer === l.id ? ' cur' : ''}${l.visible ? '' : ' dim'}`, title: 'New models go to the active layer. Drag models here to move them.',
        onclick: () => { app.applyLive(); store.activeLayer = l.id; if (store.sel.mode === 'object') store.select({ models: models.filter((m) => store.isVisible(m) && !store.isLocked(m)).map((m) => m.id) }); else drawTree(); },
        ondragover: (e: DragEvent) => { if (e.dataTransfer?.types.includes('text/model')) { e.preventDefault(); row.classList.add('drop'); } },
        ondragleave: () => row.classList.remove('drop'),
        ondrop: (e: DragEvent) => {
          e.preventDefault();
          const id = +e.dataTransfer!.getData('text/model'), ids = picked.has(id) ? picked : new Set([id]);
          app.applyLive();
          store.setModels('Move to layer', store.doc.models.map((m) => (ids.has(m.id) ? { ...m, layer: l.id } : m)));
        },
      },
        h('button', { class: 'icon', title: collapsed.has(l.id) ? 'Expand' : 'Collapse', onclick: (e: Event) => { e.stopPropagation(); if (!collapsed.delete(l.id)) collapsed.add(l.id); drawTree(); } }, collapsed.has(l.id) ? '▸' : '▾'),
        nameEl(`l${l.id}`, l.name, (name) => patchLayer('Rename layer', l.id, { name })),
        doc.layers.length > 1 && icon('trash', 'Delete layer', (e) => { e.stopPropagation(); deleteLayer(l, models); }),
        icon(l.locked ? 'lock' : 'unlock', l.locked ? 'Unlock layer' : 'Lock layer', (e) => { e.stopPropagation(); patchLayer(l.locked ? 'Unlock layer' : 'Lock layer', l.id, { locked: !l.locked }); leaveIfHidden(); }, !l.locked),
        icon(l.visible ? 'eye' : 'eyeOff', l.visible ? 'Hide layer' : 'Show layer', (e) => { e.stopPropagation(); patchLayer(l.visible ? 'Hide layer' : 'Show layer', l.id, { visible: !l.visible }); leaveIfHidden(); }, !l.visible));
      if (collapsed.has(l.id)) return [row];
      return [row, ...models.map((m) => h('div', {
        class: `item model${picked.has(m.id) ? ' sel' : ''}${m.id === act ? ' act' : ''}${store.isVisible(m) ? '' : ' dim'}`, draggable: renaming !== `m${m.id}`,
        ondragstart: (e: DragEvent) => { e.dataTransfer!.setData('text/model', String(m.id)); e.dataTransfer!.effectAllowed = 'move'; },
        onclick: (e: MouseEvent) => {
          app.applyLive();
          if (e.detail > 1) return;
          const s = store.sel;
          if (s.mode !== 'object') { store.setMode('object'); store.select({ models: [m.id] }); return; }
          if (e.shiftKey || e.ctrlKey || e.metaKey) store.select({ models: picked.has(m.id) ? s.models.filter((i) => i !== m.id) : [...s.models, m.id] });
          else store.select({ models: [m.id] });
        },
      },
        nameEl(`m${m.id}`, m.name, (name) => patchModel('Rename', m.id, { name })),
        icon(m.locked ? 'lock' : 'unlock', m.locked ? 'Unlock' : 'Lock', (e) => { e.stopPropagation(); patchModel(m.locked ? 'Unlock' : 'Lock', m.id, { locked: !m.locked }); leaveIfHidden(); }, !m.locked),
        icon(m.visible ? 'eye' : 'eyeOff', m.visible ? 'Hide' : 'Show', (e) => { e.stopPropagation(); patchModel(m.visible ? 'Hide' : 'Show', m.id, { visible: !m.visible }); leaveIfHidden(); }, !m.visible)))];
    }));
    tree.scrollTop = scroll;
  }
  // Rebuilding the list on the first click would swallow a double-click, so listen on the container.
  tree.addEventListener('dblclick', (e) => {
    const rows = [...tree.children], i = rows.indexOf((e.target as Element).closest('.item')!);
    if (i < 0 || renaming || (e.target as Element).closest('.icon')) return;
    const keys = store.doc.layers.flatMap((l) => [`l${l.id}`, ...(collapsed.has(l.id) ? [] : store.doc.models.filter((m) => m.layer === l.id).map((m) => `m${m.id}`))]);
    renaming = keys[i];
    drawTree();
  });
  const deleteLayer = (l: ProjectLayer, models: ProjectModel[]) => {
    app.applyLive();
    const gone = new Set(models.map((m) => m.id));
    store.commit('Delete layer', { ...store.doc, layers: store.doc.layers.filter((q) => q !== l), models: store.doc.models.filter((m) => !gone.has(m.id)) }, { ...store.sel, models: store.sel.models.filter((i) => !gone.has(i)) });
    if (models.length) app.toast(`Deleted "${l.name}" and its ${models.length} ${models.length === 1 ? 'model' : 'models'}. Undo brings them back.`);
  };
  const addLayer = () => {
    app.applyLive();
    const id = store.nextId(store.doc.layers);
    store.activeLayer = id;
    renaming = `l${id}`;
    store.commit('Add layer', { ...store.doc, layers: [...store.doc.layers, { id, name: `Layer ${id}`, visible: true, locked: false }] });
  };

  /* ---------- right: size and position ---------- */

  const axes = [0, 1, 2] as const, XYZ = 'XYZ';
  const uniform = h('input', { type: 'checkbox' });
  const posBoxes = axes.map((i) => numberBox(0, (v) => app.moveTo(i, v), { label: `Position ${XYZ[i]}`, step: 0.5 }));
  const sizeBoxes = axes.map((i) => numberBox(0, (v) => app.resize(i, v, uniform.checked), { label: `Size ${XYZ[i]}`, step: 0.5 }));
  const rotBoxes = axes.map((i) => numberBox(0, (v) => { const d = rotBoxes.map((b, k) => (k === i ? v : +b.input.value)) as [number, number, number]; app.setRotation(d); }, { label: `Rotation ${XYZ[i]}`, step: 5 }));
  const row = (label: string, boxes: { root: HTMLElement }[]) => h('div', { class: 'xyz' }, h('span', {}, label), ...boxes.map((b) => b.root));
  const sizeRow = row('Size', sizeBoxes), rotRow = row('Rotate °', rotBoxes), keep = h('label', { class: 'check' }, uniform, 'Keep proportions'), measure = h('p', { class: 'hint' });
  const placeTitle = h('h2', {}, 'Size and position');
  const place = h('section', { class: 'sect' }, h('header', {}, placeTitle), h('div', { class: 'xyz' }, h('span', {}, 'mm'), ...'XYZ'.split('').map((c) => h('span', { style: '' }, c))), row('Center', posBoxes), sizeRow, rotRow, keep, measure);

  /* ---------- right: combine ---------- */

  const baseSel = h('select', { 'aria-label': 'Model to keep' }), keepTools = h('input', { type: 'checkbox' });
  const bool = (op: BooleanOp, label: string, title: string) => h('button', { onclick: () => app.boolean(op, +baseSel.value, keepTools.checked), title }, label);
  const combineBody = h('div', {},
    h('label', { class: 'field' }, 'Model to keep', baseSel),
    h('div', { class: 'btns' }, bool('union', 'Union', 'Fuse everything into one solid'), bool('subtract', 'Subtract', 'Cut the other models out of the one to keep'), bool('intersect', 'Intersect', 'Keep only where they overlap')),
    h('label', { class: 'check', style: '' }, keepTools, 'Leave the other models in place'));
  combineBody.lastElementChild!.setAttribute('style', 'margin-top:8px');
  const combineHint = h('p', { class: 'hint' }, 'Select two or more models to combine or cut them. Hold Shift to select several.');
  const sliceAxis = h('select', { 'aria-label': 'Slice axis' }, ...'XYZ'.split('').map((c, i) => h('option', { value: i }, c)));
  sliceAxis.value = '2';
  let sliceAt = 10;
  const sliceBox = numberBox(sliceAt, (v) => { sliceAt = v; }, { label: 'Slice position in mm', unit: 'mm', step: 0.5 });
  const sliceBody = h('div', {}, h('p', { class: 'hint' }, 'Slice the model in two at a world position'), h('div', { class: 'btns' }, sliceAxis, sliceBox.root, h('button', { onclick: () => { sliceBox.input.blur(); app.slice(+sliceAxis.value as 0 | 1 | 2, sliceAt); } }, 'Slice')));
  sliceAxis.style.width = '52px'; sliceBox.root.style.width = '86px';
  const combine = h('section', { class: 'sect' }, h('header', {}, h('h2', {}, 'Combine and slice')), combineHint, combineBody, sliceBody);

  /* ---------- right: materials ---------- */

  const matList = h('div', {});
  const setMats = (label: string, materials: Material[]) => { app.applyLive(); store.commit(label, { ...store.doc, materials }); };
  const patchMat = (label: string, id: number, p: Partial<Material>) => setMats(label, store.doc.materials.map((m) => (m.id === id ? { ...m, ...p } : m)));
  const previewMat = (id: number, p: Partial<Material>) => app.view.syncMaterials(store.doc.materials.map((m) => (m.id === id ? { ...m, ...p } : m)));
  let matsShown: Material[] | null = null, matCur = -1;
  function drawMats() {
    const { materials } = store.doc;
    if (matsShown === materials && matCur === store.activeMaterial) return;
    matsShown = materials;
    matCur = store.activeMaterial;
    const pick = (id: number) => { if (store.activeMaterial !== id) { store.activeMaterial = id; matList.querySelectorAll('.mat').forEach((e) => e.classList.toggle('cur', (e as HTMLElement).dataset.id === String(id))); matCur = id; } };
    matList.replaceChildren(...materials.map((m) => {
      const color = h('input', { type: 'color', value: m.color, title: 'Color', 'aria-label': `Color of ${m.name}`, oninput: () => previewMat(m.id, { color: color.value }), onchange: () => { if (color.value !== m.color) patchMat('Change color', m.id, { color: color.value }); } });
      const rough = h('input', { type: 'range', min: '0', max: '1', step: '0.05', value: String(m.roughness), title: 'Roughness: shiny to matte', 'aria-label': `Roughness of ${m.name}`, oninput: () => previewMat(m.id, { roughness: +rough.value }), onchange: () => { if (+rough.value !== m.roughness) patchMat('Change roughness', m.id, { roughness: +rough.value }); } });
      const name = h('input', { type: 'text', value: m.name, 'aria-label': 'Material name', onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter') name.blur(); }, onchange: () => { const v = name.value.trim(); if (v) patchMat('Rename material', m.id, { name: v }); else name.value = m.name; } });
      return h('div', { class: `mat${m.id === store.activeMaterial ? ' cur' : ''}`, dataset: { id: String(m.id) }, onpointerdown: () => pick(m.id), onfocusin: () => pick(m.id) }, color, name, rough,
        m.id === DEFAULT_MATERIAL.id ? h('span', { style: '' }) : icon('trash', 'Delete material', () => {
          app.applyLive();
          const models = store.doc.models.map((q) => (q.mesh.faceMat.includes(m.id) ? { ...q, mesh: q.mesh.withMaterials(q.mesh.faceMat.map((x) => (x === m.id ? DEFAULT_MATERIAL.id : x))) } : q));
          store.commit('Delete material', { ...store.doc, models, materials: store.doc.materials.filter((q) => q.id !== m.id) });
        }));
    }));
  }
  const PALETTE = ['#d1495b', '#3d7ea6', '#4f9d69', '#f0a04b', '#8d6cab', '#2f3037', '#f2f2f0', '#e3c567'];
  const addMat = () => {
    const id = store.nextId(store.doc.materials);
    store.activeMaterial = id;
    setMats('Add material', [...store.doc.materials, { id, name: `Material ${id}`, color: PALETTE[(id - 1) % PALETTE.length], roughness: 0.6 }]);
  };
  const assign = h('button', { onclick: () => app.assignMaterial(store.activeMaterial) }, 'Assign');
  const mats = h('section', { class: 'sect' }, h('header', {}, h('h2', {}, 'Materials'), h('button', { onclick: addMat }, 'Add')), matList,
    h('div', { class: 'btns' }, assign, h('button', { onclick: () => app.selectByMaterial(store.activeMaterial), title: 'Select everything that uses the highlighted material' }, 'Select users')));

  /* ---------- right: print check ---------- */

  const facts = h('dl', { class: 'facts' }), checkBtn = h('button', { onclick: () => { forced = store.active?.mesh ?? null; drawCheck(); } }, 'Check now');
  const check = h('section', { class: 'sect' }, h('header', {}, h('h2', {}, 'Print check')), facts, checkBtn);
  let forced: PolyMesh | null = null, checked: PolyMesh | null = null;
  function drawCheck() {
    const m = app.live ? undefined : store.active?.mesh;
    check.hidden = !m;
    if (!m) { checked = null; return; }
    const heavy = m.triangleCount > CHECK_LIMIT && forced !== m;
    checkBtn.hidden = !heavy;
    if (checked === m && !heavy && facts.childElementCount) return;
    checked = heavy ? null : m;
    const f = (k: string, v: string, cls = '') => [h('dt', {}, k), h('dd', { class: cls }, v)];
    const list = f('Triangles', m.triangleCount.toLocaleString());
    if (!heavy) {
      const { borderCount, badEdges, closed } = m.topo, v = closed ? m.volume() : 0;
      if (closed && v > 0) list.push(...f('Volume', `${(v / 1000).toFixed(2)} cm³`), ...f('Ready to print', 'Yes, closed solid', 'good'));
      else {
        if (borderCount) list.push(...f('Open edges', borderCount.toLocaleString(), 'bad'));
        if (badEdges.length) list.push(...f('Badly joined edges', badEdges.length.toLocaleString(), 'bad'));
        if (closed) list.push(...f('Direction', 'Inside out', 'bad'));
        list.push(...f('Ready to print', 'Not yet, try Repair', 'bad'));
      }
    }
    facts.replaceChildren(...list);
  }

  right.append(h('section', { class: 'sect' }, h('header', {}, h('h2', {}, 'Outliner'), h('button', { onclick: addLayer }, 'Add layer')), tree), place, combine, mats, check);

  /* ---------- tool settings ---------- */

  let cardFor: LiveState | null = null, cardBoxes = new Map<string, ReturnType<typeof numberBox>>(), cardMsg = h('p');
  function drawCard() {
    const L = app.live;
    if (app.pickingLoop) {
      cardFor = null;
      card.hidden = false;
      card.replaceChildren(h('h2', {}, 'Loop cut'), h('p', {}, 'Click the edge you want to cut across.'), h('button', { onclick: () => app.loopCutTool() }, 'Cancel'));
      return;
    }
    card.hidden = !L;
    if (!L) { cardFor = null; return; }
    if (cardFor !== L) {
      cardFor = L;
      cardBoxes = new Map();
      cardMsg = h('p');
      card.replaceChildren(h('h2', {}, L.tool.title),
        ...L.tool.params.map((p) => {
          const b = numberBox(L.values[p.key], (v) => app.setLive({ [p.key]: v }), { label: p.label, step: p.step, unit: p.unit, live: true });
          cardBoxes.set(p.key, b);
          return h('label', { class: 'field' }, p.label, b.root);
        }),
        ...(L.tool.toggles ?? []).map((t) => {
          const s = h('select', { 'aria-label': t.label, onchange: () => app.setLive({}, { [t.key]: s.value }) }, ...t.options.map((o) => h('option', { value: o.value }, o.label)));
          s.value = L.toggles[t.key];
          const f = h('label', { class: 'field' }, t.label, s);
          f.style.gridTemplateColumns = '1fr 132px';
          return f;
        }),
        cardMsg,
        h('div', { class: 'row2' }, h('button', { onclick: () => app.cancelLive() }, 'Cancel'), h('button', { class: 'main', onclick: () => app.applyLive() }, 'Apply')));
      const first = cardBoxes.get(L.tool.drag ?? L.tool.params[0]?.key ?? '');
      if (first) queueMicrotask(() => first.input.focus());
    }
    for (const [k, b] of cardBoxes) b.show(L.values[k]);
    const drag = L.tool.params.find((p) => p.key === L.tool.drag);
    cardMsg.textContent = L.error ?? L.note ?? (drag ? `Drag in the view to change ${drag.label[0].toLowerCase()}${drag.label.slice(1)}. Enter applies.` : 'Enter applies.');
    cardMsg.className = L.error ? 'err' : '';
  }

  /* ---------- start screen, status, toasts ---------- */

  empty.append(h('h1', {}, 'Add a shape to start'),
    h('div', {}, ...Object.entries(PRIMITIVES).map(([k, p]) => h('button', { onclick: () => app.addPrimitive(k) }, p.name))),
    h('p', { class: 'hint' }, 'Or drop an STL, OBJ, 3MF or project file here. Everything stays on this computer.'));

  const hintEl = h('span', { class: 'hint' }), counts = h('span'), saved = h('span');
  status.append(hintEl, counts, saved);
  files.onSaved = (t) => { saved.textContent = t; };
  function drawStatus() {
    const s = store.sel, m = store.active?.mesh;
    const total = app.doc.models.reduce((n, q) => n + q.mesh.triangleCount, 0);
    let text = `${app.doc.models.length} ${app.doc.models.length === 1 ? 'model' : 'models'} · ${total.toLocaleString()} triangles`;
    if (s.mode !== 'object' && m) {
      const n = s.elems ? countMask(s.elems) : 0, word = { vert: ['vertex', 'vertices'], edge: ['edge', 'edges'], face: ['face', 'faces'] }[s.mode];
      text = `${n.toLocaleString()} ${word[n === 1 ? 0 : 1]} selected · ${text}`;
    }
    counts.textContent = text;
    hintEl.textContent = app.live ? 'Enter applies, Esc cancels.'
      : s.mode === 'object' ? 'Click to select, Shift+click for more, double-click to edit faces. Right-drag turns the view, middle-drag moves it, wheel zooms.'
      : 'Click or drag a box to select. Shift adds, Ctrl+drag removes, Alt+click takes an edge loop or flat area.';
  }

  app.onToast = (msg, kind) => {
    const t = h('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, msg);
    toasts.append(t);
    while (toasts.childElementCount > 3) toasts.firstElementChild!.remove();
    setTimeout(() => t.remove(), 3500 + msg.length * 45);
  };
  app.onDrag = (at, d) => {
    readout.style.display = at ? 'block' : 'none';
    if (at) readout.textContent = d ? `Moved ${fmt(d.x)}, ${fmt(d.y)}, ${fmt(d.z)} mm` : `X ${fmt(at.x)}  Y ${fmt(at.y)}  Z ${fmt(at.z)}`;
  };

  /* ---------- refresh ---------- */

  function drawPlace() {
    const m = store.active, s = store.sel, p = app.live ? null : app.selectionPoint();
    place.hidden = !p || !m;
    if (!p || !m) return;
    posBoxes.forEach((b, i) => b.show(p.getComponent(i)));
    const single = s.mode === 'object' && s.models.length === 1;
    sizeRow.hidden = rotRow.hidden = keep.hidden = !single;
    sizeRow.style.display = rotRow.style.display = keep.style.display = single ? '' : 'none';
    placeTitle.textContent = single ? 'Size and position' : 'Position';
    measure.textContent = '';
    if (single) {
      const b = m.mesh.bounds();
      sizeBoxes.forEach((q, i) => q.show(b.max[i] - b.min[i]));
      const e = new THREE.Euler().setFromQuaternion(new THREE.Quaternion(...m.quat), 'ZYX');
      rotBoxes.forEach((q, i) => q.show((e.toArray()[i] as number) * (180 / Math.PI)));
    } else if (s.mode !== 'object' && s.elems) {
      const n = countMask(s.elems);
      const vs = n <= 4 ? maskList(toVerts(m.mesh, s.mode, s.elems)) : [];
      if (vs.length === 2) measure.textContent = `${s.mode === 'edge' ? 'Edge length' : 'Distance'}: ${fmt(distance(m.mesh.vert(vs[0]), m.mesh.vert(vs[1])))} mm`;
      else if (s.mode === 'face' && n === 1) { const a = m.mesh.faceAreaVector(s.elems.indexOf(1)); measure.textContent = `Face area: ${fmt(Math.hypot(...a) / 2, 2)} mm²`; }
    }
  }

  function draw() {
    const s = store.sel, edit = s.mode !== 'object';
    undo.disabled = !store.canUndo && !app.live;
    redo.disabled = !store.canRedo;
    undo.title = store.canUndo ? `Undo ${store.undoLabel.toLowerCase()} (Ctrl Z)` : 'Undo (Ctrl Z)';
    modeBtns.forEach((b, i) => { b.classList.toggle('on', MODES[i][0] === s.mode); b.setAttribute('aria-pressed', String(MODES[i][0] === s.mode)); if (i) b.disabled = !store.active; });
    gizmoBtns.forEach((b, i) => { b.classList.toggle('on', gizmos[i][0] === app.gizmo); b.setAttribute('aria-pressed', String(gizmos[i][0] === app.gizmo)); });
    snapOn.checked = app.snapOn;
    snapBox.show(app.snap);
    objectTools.hidden = edit;
    editTools.hidden = !edit;
    const none = !s.models.length;
    for (const id of ['duplicate', 'array', 'bed', 'center', 'mergeFlat', 'repair']) objectTools.querySelector<HTMLButtonElement>(`[data-act=${id}]`)!.disabled = none;
    objectTools.querySelector<HTMLButtonElement>('[data-act=del]')!.disabled = none;
    objectTools.querySelector<HTMLButtonElement>('[data-act=join]')!.disabled = s.models.length < 2;
    editTools.querySelector('[data-act=loop]')!.classList.toggle('on', app.pickingLoop);
    combine.hidden = edit || none || !!app.live;
    if (!combine.hidden) {
      const many = store.selectedModels;
      combineHint.hidden = many.length > 1;
      combineBody.hidden = many.length < 2;
      sliceBody.hidden = many.length !== 1;
      // Default to the model picked first, but keep the person's choice while the same models are selected.
      const same = [...baseSel.options].map((o) => o.value).join() === s.models.join(), keepId = same ? baseSel.value : String(many[0]?.id);
      baseSel.replaceChildren(...many.map((m) => h('option', { value: m.id }, m.name)));
      baseSel.value = keepId;
    }
    assign.textContent = edit ? 'Assign to faces' : 'Assign to model';
    assign.disabled = edit ? !s.elems : none;
    empty.hidden = app.doc.models.length > 0;
    empty.style.display = empty.hidden ? 'none' : '';
    busy.hidden = !app.busy;
    busy.textContent = app.busy;
    drawTree(); drawMats(); drawPlace(); drawCheck(); drawCard(); drawStatus();
  }
  for (const el of [card, combineBody, sliceBody, combineHint, checkBtn, objectTools, editTools, busy, place, combine, check]) hideable(el);
  app.onUi = draw;

  /* ---------- keyboard ---------- */

  const keys: Record<string, () => void> = {
    1: () => app.setMode('object'), 2: () => app.setMode('vert'), 3: () => app.setMode('edge'), 4: () => app.setMode('face'),
    q: () => app.setGizmo('none'), g: () => app.setGizmo('translate'), r: () => app.setGizmo('rotate'), s: () => app.setGizmo('scale'),
    a: A.all.run, z: () => app.frame(), n: () => document.getElementById('ortho')!.click(), '?': () => help.showModal(),
    7: () => app.view.look('top'), 8: () => app.view.look('front'), 9: () => app.view.look('right'), 0: () => app.view.look('home'),
    tab: () => app.setMode(store.sel.mode === 'object' ? 'face' : 'object'),
    delete: () => app.remove(), backspace: () => app.remove(), x: () => app.remove(),
    h: () => { for (const m of store.selectedModels) patchModel('Hide', m.id, { visible: false }); leaveIfHidden(); },
  };
  const editKeys: Record<string, () => void> = {
    e: A.extrude.run, i: A.inset.run, b: A.bevel.run, l: A.loop.run, u: A.subdivide.run, v: A.split.run, j: A.connect.run, p: A.bridge.run, f: A.fill.run, m: A.merge.run, o: A.joinFaces.run,
    '+': A.grow.run, '=': A.grow.run, '-': A.shrink.run,
  };
  addEventListener('keydown', (e) => {
    if (help.open) return;
    const t = e.target as HTMLElement, typing = t.matches?.('input[type=text], select');
    const k = e.key.toLowerCase();
    if (e.ctrlKey || e.metaKey) {
      if (typing && ['z', 'y', 'a', 'c', 'v', 'x'].includes(k)) return;
      const c: Record<string, () => void> = { z: () => step(e.shiftKey ? 'redo' : 'undo'), y: () => step('redo'), s: () => files.saveProject(), o: () => files.open(), d: A.duplicate.run };
      if (c[k]) { e.preventDefault(); c[k](); }
      return;
    }
    if (k === 'enter' && app.live) { e.preventDefault(); app.applyLive(); return; }
    if (k === 'escape') {
      closeMenus();
      if (app.live) app.cancelLive();
      else if (app.pickingLoop) app.loopCutTool();
      else if (typing) t.blur();
      else if (store.sel.mode !== 'object' && !store.sel.elems) app.setMode('object');
      else app.selectWith('none');
      return;
    }
    if (typing || e.altKey) return;
    if (k === 'tab' && t !== document.body) return;
    if (e.shiftKey && (k === 'delete' || k === 'backspace' || k === 'x')) { e.preventDefault(); app.remove(true); return; }
    const fn = (store.sel.mode !== 'object' && editKeys[k]) || keys[k];
    if (fn) { e.preventDefault(); fn(); }
  });

  /* ---------- shortcuts ---------- */

  const K = (title: string, rows: [string, string][]) => h('section', {}, h('h3', {}, title), ...rows.map(([a, b]) => h('div', { class: 'k' }, a, h('kbd', {}, b))));
  const help = h('dialog', { onclick: (e: Event) => { if (e.target === help) help.close(); } }, h('h2', {}, 'Shortcuts'), h('div', { class: 'cols' },
    K('View', [['Turn', 'Right-drag'], ['Turn', 'Alt+drag'], ['Move', 'Middle-drag'], ['Zoom', 'Wheel'], ['Zoom to selection', 'Z'], ['Top, front, right, 3D', '7 8 9 0'], ['No perspective', 'N']]),
    K('Modes', [['Object, vertex, edge, face', '1 2 3 4'], ['Object or face', 'Tab'], ['Edit a model', 'Double-click']]),
    K('Handles', [['Select only', 'Q'], ['Move, rotate, scale', 'G R S']]),
    K('Selecting', [['Add or remove', 'Shift+click'], ['Box', 'Drag'], ['Box, add', 'Shift+drag'], ['Box, remove', 'Ctrl+drag'], ['Edge loop or flat area', 'Alt+click'], ['All, none', 'A Esc'], ['Grow, shrink', '+ −']]),
    K('Editing', ['extrude', 'inset', 'bevel', 'loop', 'subdivide', 'split', 'connect', 'bridge', 'fill', 'merge', 'joinFaces', 'del', 'delOpen'].map((i) => [A[i].label, A[i].key!])),
    K('While a tool is open', [['Change the main value', 'Drag'], ['Type a value or a sum', '25.4/2'], ['Apply, cancel', 'Enter Esc']]),
    K('Project', [['Undo, redo', 'Ctrl Z / Ctrl Y'], ['Duplicate', 'Ctrl D'], ['Hide', 'H'], ['Open, save', 'Ctrl O / Ctrl S']])),
    h('button', { onclick: () => help.close() }, 'Close'));
  root.append(help);

  stage.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault(); });
  stage.addEventListener('drop', (e) => { if (e.dataTransfer?.files.length) { e.preventDefault(); files.load([...e.dataTransfer.files]); } });
  draw();
  return { app, files };
}

/** Elements with their own `display` ignore the hidden attribute, so tie the two together. */
function hideable(el: HTMLElement) {
  const sync = () => { el.style.display = el.hidden ? 'none' : ''; };
  new MutationObserver(sync).observe(el, { attributes: true, attributeFilter: ['hidden'] });
  sync();
}
