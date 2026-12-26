import * as THREE from 'three';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import type { PolyMesh } from '../core/mesh';
import type { ElementMode } from '../core/selection';
import type { Mask } from '../core/ops/common';

/** GPU copy of one model. Vertices are shared between faces, and triangles are grouped by material. */
export class ModelView {
  readonly object: THREE.Mesh<THREE.BufferGeometry, THREE.Material[]>;
  mesh!: PolyMesh;
  position!: THREE.BufferAttribute;
  private box: THREE.Box3 | null = null;

  constructor(readonly id: number) {
    this.object = new THREE.Mesh(new THREE.BufferGeometry(), []);
    this.object.frustumCulled = false;
  }

  setMesh(mesh: PolyMesh, materialFor: (id: number) => THREE.Material) {
    if (this.mesh === mesh) return;
    const geo = this.object.geometry, old = this.mesh as PolyMesh | undefined;
    this.mesh = mesh;
    this.box = null;
    if (!old || old.pos.length !== mesh.pos.length) {
      // Buffers can't change size, so start a new geometry.
      geo.dispose();
      const fresh = new THREE.BufferGeometry();
      this.object.geometry = fresh;
      this.position = new THREE.BufferAttribute(mesh.pos.slice(), 3).setUsage(THREE.DynamicDrawUsage);
      fresh.setAttribute('position', this.position);
    } else if (this.position.array !== mesh.pos) {
      (this.position.array as Float32Array).set(mesh.pos);
      this.position.clearUpdateRanges();
      this.position.needsUpdate = true;
    }
    const tris = mesh.tris;
    if (old && old.faceMat === mesh.faceMat && old.corners === mesh.corners && this.lastIndex === tris.index) return;
    this.lastIndex = tris.index;
    const g = this.object.geometry;
    g.clearGroups();
    const counts = new Map<number, number>();
    for (let f = 0; f < mesh.faceCount; f++) {
      const n = tris.faceTri[f + 1] - tris.faceTri[f], k = mesh.faceMat[f];
      counts.set(k, (counts.get(k) ?? 0) + n);
    }
    let index = tris.index;
    if (counts.size > 1) {
      const at = new Map<number, number>();
      let o = 0;
      for (const [k, n] of counts) { at.set(k, o * 3); o += n; }
      index = new Uint32Array(tris.index.length);
      for (let f = 0; f < mesh.faceCount; f++) {
        const s = tris.faceTri[f] * 3, e = tris.faceTri[f + 1] * 3, k = mesh.faceMat[f], a = at.get(k)!;
        for (let i = s; i < e; i++) index[a + i - s] = tris.index[i];
        at.set(k, a + e - s);
      }
    }
    if (g.index) {
      // Free the old index buffer; three.js only does so when the whole geometry goes.
      const fresh = new THREE.BufferGeometry();
      this.position = new THREE.BufferAttribute(this.position.array, 3).setUsage(THREE.DynamicDrawUsage);
      fresh.setAttribute('position', this.position);
      g.dispose();
      this.object.geometry = fresh;
    }
    this.object.geometry.setIndex(new THREE.BufferAttribute(index, 1));
    const mats: THREE.Material[] = [];
    let o = 0;
    for (const [k, n] of counts) { this.object.geometry.addGroup(o * 3, n * 3, mats.length); mats.push(materialFor(k)); o += n; }
    this.object.material = mats;
  }
  private lastIndex?: Uint32Array;

  /** Upload moved vertices during a drag, without touching the mesh itself. */
  movePositions(pos: Float32Array, first: number, last: number) {
    const a = this.position.array as Float32Array;
    a.set(pos.subarray(first * 3, last * 3 + 3), first * 3);
    this.position.clearUpdateRanges();
    this.position.addUpdateRange(first * 3, (last - first + 1) * 3);
    this.position.needsUpdate = true;
  }

  worldBox(): THREE.Box3 {
    if (!this.box) { const b = this.mesh.bounds(); this.box = new THREE.Box3(new THREE.Vector3(...b.min), new THREE.Vector3(...b.max)); }
    return this.mesh.vertexCount ? this.box.clone().applyMatrix4(this.object.matrixWorld) : new THREE.Box3();
  }

  dispose() { this.object.geometry.dispose(); }
}

const THICK_LIMIT = 20000;
const ACCENT = '#f0a04b';

/** Wireframe, selected elements and hover highlight for the model being edited. */
export class Overlay {
  readonly group = new THREE.Group();
  private wire = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: '#0b0b0e', transparent: true, opacity: 0.55 }));
  private dots = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ color: '#0b0b0e', size: 5, sizeAttenuation: false }));
  private selDots = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ color: ACCENT, size: 9, sizeAttenuation: false }));
  private selThin = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: ACCENT }));
  private thickMat = new LineMaterial({ color: ACCENT, linewidth: 3 });
  private selThick = new LineSegments2(new LineSegmentsGeometry(), this.thickMat);
  private selFaces = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: ACCENT, transparent: true, opacity: 0.45, side: THREE.DoubleSide, depthWrite: false }));
  private hoverMat = new LineMaterial({ color: '#7cc4ff', linewidth: 3, depthTest: false, transparent: true });
  private hoverLines = new LineSegments2(new LineSegmentsGeometry(), this.hoverMat);
  private hoverDot = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ color: '#7cc4ff', size: 10, sizeAttenuation: false, depthTest: false }));
  private outlines = new THREE.Group();
  private wireFor: Uint32Array | null = null;
  private thickEdges: Uint32Array | null = null;
  private view: ModelView | null = null;
  showDots = false;

  constructor() {
    this.group.add(this.wire, this.dots, this.selFaces, this.selThin, this.selThick, this.selDots, this.hoverLines, this.hoverDot, this.outlines);
    this.group.traverse((o) => { o.frustumCulled = false; });
    [this.selFaces, this.wire, this.selThin, this.selThick, this.dots, this.selDots, this.hoverLines, this.hoverDot].forEach((o, i) => { o.renderOrder = i + 1; });
    this.hover(null);
  }

  setResolution(w: number, h: number) { this.thickMat.resolution.set(w, h); this.hoverMat.resolution.set(w, h); }

  show(view: ModelView | null, mode: ElementMode, mask: Mask | null, wire: boolean) {
    this.view = view;
    for (const o of [this.wire, this.dots, this.selDots, this.selThin, this.selThick, this.selFaces]) o.visible = false;
    if (!view) { this.wireFor = null; release(this.wire.geometry); this.wire.geometry = new THREE.BufferGeometry(); return; }
    this.follow(view.object);
    const m = view.mesh;
    if (wire) {
      if (this.wireFor !== m.corners) { this.wireFor = m.corners; this.setGeo(this.wire, edgeIndex(m, null)); }
      this.wire.geometry.setAttribute('position', view.position);
      this.wire.visible = true;
    }
    if (mode === 'vert' && m.vertexCount <= 400_000) { this.setGeo(this.dots, null); this.dots.visible = true; }
    if (!mask) return;
    if (mode === 'vert') {
      this.setGeo(this.selDots, Uint32Array.from(indices(mask)));
      this.selDots.visible = true;
    } else if (mode === 'edge') {
      const idx = edgeIndex(m, mask);
      if (idx.length <= THICK_LIMIT * 2) { this.thickEdges = idx; this.refreshThick(); this.selThick.visible = idx.length > 0; }
      else { this.setGeo(this.selThin, idx); this.selThin.visible = true; }
    } else {
      const { index, faceTri } = m.tris;
      let n = 0;
      for (let f = 0; f < mask.length; f++) if (mask[f]) n += faceTri[f + 1] - faceTri[f];
      const idx = new Uint32Array(n * 3);
      let o = 0;
      for (let f = 0; f < mask.length; f++) if (mask[f]) { idx.set(index.subarray(faceTri[f] * 3, faceTri[f + 1] * 3), o); o += (faceTri[f + 1] - faceTri[f]) * 3; }
      this.setGeo(this.selFaces, idx);
      this.selFaces.visible = true;
    }
  }

  /** Thick lines hold their own copy of the positions, so refresh them while dragging. */
  refreshThick() {
    if (!this.thickEdges || !this.view) return;
    const p = this.view.position.array, out = new Float32Array(this.thickEdges.length * 3);
    this.thickEdges.forEach((v, i) => { out[i * 3] = p[v * 3]; out[i * 3 + 1] = p[v * 3 + 1]; out[i * 3 + 2] = p[v * 3 + 2]; });
    this.selThick.geometry.dispose();
    this.selThick.geometry = new LineSegmentsGeometry();
    if (out.length) this.selThick.geometry.setPositions(out);
  }

  hover(what: { lines?: Float32Array; point?: ArrayLike<number> } | null, at?: THREE.Object3D) {
    this.hoverLines.visible = !!what?.lines?.length;
    this.hoverDot.visible = !!what?.point;
    if (at) for (const o of [this.hoverLines, this.hoverDot]) this.place(o, at);
    if (what?.lines?.length) {
      this.hoverLines.geometry.dispose();
      this.hoverLines.geometry = new LineSegmentsGeometry().setPositions(what.lines);
    }
    if (what?.point) {
      this.hoverDot.geometry.dispose();
      this.hoverDot.geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(Array.from(what.point), 3));
    }
  }

  /** Boxes around the models selected in object mode. The last is the active one. */
  outline(views: ModelView[]) {
    for (const o of this.outlines.children as THREE.LineSegments[]) { o.geometry.dispose(); (o.material as THREE.Material).dispose(); }
    this.outlines.clear();
    views.forEach((v, i) => {
      if (!v.mesh.vertexCount) return;
      const b = v.mesh.bounds(), box = new THREE.Box3(new THREE.Vector3(...b.min), new THREE.Vector3(...b.max));
      const h = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(...box.getSize(new THREE.Vector3()).toArray())), new THREE.LineBasicMaterial({ color: i === views.length - 1 ? ACCENT : '#a06a30' }));
      h.geometry.translate(...box.getCenter(new THREE.Vector3()).toArray());
      h.userData.view = v;
      h.frustumCulled = false;
      this.outlines.add(h);
    });
    this.followOutlines();
  }
  followOutlines() { for (const o of this.outlines.children) this.place(o, (o.userData.view as ModelView).object); }

  private follow(at: THREE.Object3D) { for (const o of [this.wire, this.dots, this.selDots, this.selThin, this.selThick, this.selFaces]) this.place(o, at); }
  private place(o: THREE.Object3D, at: THREE.Object3D) { o.matrixAutoUpdate = false; o.matrix.copy(at.matrix); o.matrixWorldNeedsUpdate = true; }

  private setGeo(o: THREE.LineSegments | THREE.Points | THREE.Mesh, index: Uint32Array | null) {
    release(o.geometry);
    o.geometry = new THREE.BufferGeometry();
    o.geometry.setAttribute('position', this.view!.position);
    if (index) o.geometry.setIndex(new THREE.BufferAttribute(index, 1));
  }
}

/** Dispose a geometry that borrows its positions. Disposing those too would cut other geometries off from updates. */
function release(g: THREE.BufferGeometry) {
  g.deleteAttribute('position');
  g.dispose();
}

function indices(mask: Mask): number[] {
  const out: number[] = [];
  for (let i = 0; i < mask.length; i++) if (mask[i]) out.push(i);
  return out;
}

function edgeIndex(m: PolyMesh, mask: Mask | null): Uint32Array {
  const { edgeA, edgeCount, cornerFace } = m.topo, { corners, faceStart } = m;
  let n = 0;
  if (mask) { for (let e = 0; e < edgeCount; e++) n += mask[e]; } else n = edgeCount;
  const out = new Uint32Array(n * 2);
  let o = 0;
  for (let e = 0; e < edgeCount; e++) {
    if (mask && !mask[e]) continue;
    const c = edgeA[e], f = cornerFace[c];
    out[o++] = corners[c];
    out[o++] = corners[c + 1 < faceStart[f + 1] ? c + 1 : faceStart[f]];
  }
  return out;
}
