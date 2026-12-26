import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { TransformControls } from 'three/addons/controls/TransformControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import type { Material, ProjectModel } from '../core/io';
import type { PolyMesh, Vec3 } from '../core/mesh';
import type { ElementMode } from '../core/selection';
import type { Mask } from '../core/ops/common';
import { ModelView, type Overlay } from './modelview';
import { pickTriangle } from './picking';

export interface FaceHit { id: number; face: number; point: THREE.Vector3; distance: number }
export type ViewName = 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right' | 'home';

const VIEW_DIRS: Record<ViewName, [number, number, number]> = {
  top: [0, -0.0001, 1], bottom: [0, -0.0001, -1], front: [0, -1, 0], back: [0, 1, 0], left: [-1, 0, 0], right: [1, 0, 0], home: [0.8, -1.2, 0.9],
};

/** Everything WebGL. Knows how to draw and pick, but not what any of it means. */
export class Viewport {
  readonly scene = new THREE.Scene();
  readonly renderer: THREE.WebGLRenderer;
  readonly persp = new THREE.PerspectiveCamera(40, 1, 0.5, 8000);
  readonly ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, -4000, 8000);
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera = this.persp;
  readonly orbit: OrbitControls;
  readonly gizmo: TransformControls;
  readonly proxy = new THREE.Object3D();
  readonly views = new Map<number, ModelView>();
  readonly overlay: Overlay;
  private materials = new Map<number, THREE.MeshStandardMaterial>();
  private queued = false;
  private grid: THREE.Object3D;
  private depthTarget?: THREE.WebGLRenderTarget;
  onRender?: () => void;

  constructor(readonly host: HTMLElement, overlay: Overlay) {
    THREE.Object3D.DEFAULT_UP.set(0, 0, 1);
    this.overlay = overlay;
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    this.scene.background = new THREE.Color('#17171c');
    host.append(this.renderer.domElement);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 0.45;
    this.scene.environmentRotation.set(Math.PI / 2, 0, 0);
    for (const cam of [this.persp, this.ortho]) {
      cam.up.set(0, 0, 1);
      cam.position.set(80, -120, 90);
      const key = new THREE.DirectionalLight('#ffffff', 1.9);
      key.position.set(0.5, 0.9, 1);
      cam.add(key, key.target);
      key.target.position.set(0, 0, -1);
      this.scene.add(cam);
    }
    this.persp.children[0].visible = true;
    this.ortho.children[0].visible = false;
    this.grid = makeGrid();
    this.scene.add(this.grid, this.proxy, overlay.group);

    this.orbit = new OrbitControls(this.camera, this.renderer.domElement);
    this.orbit.mouseButtons = { LEFT: null, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.ROTATE };
    this.orbit.target.set(0, 0, 10);
    this.orbit.zoomToCursor = true;
    this.orbit.addEventListener('change', () => this.render());
    this.gizmo = new TransformControls(this.camera, this.renderer.domElement);
    this.gizmo.setSpace('local');
    this.gizmo.setSize(0.85);
    this.gizmo.addEventListener('change', () => this.render());
    this.gizmo.addEventListener('dragging-changed', (e) => { this.orbit.enabled = !e.value; });
    this.scene.add(this.gizmo.getHelper());
    this.orbit.update();
    new ResizeObserver(() => this.resize()).observe(host);
    this.resize();
  }

  render() {
    if (this.queued) return;
    this.queued = true;
    requestAnimationFrame(() => { this.queued = false; this.renderNow(); });
  }

  renderNow() {
    if (this.camera === this.ortho) this.syncOrtho();
    const d = this.camera.position.distanceTo(this.orbit.target);
    this.persp.near = Math.max(0.05, d / 500);
    this.persp.far = d + 6000;
    this.persp.updateProjectionMatrix();
    this.renderer.render(this.scene, this.camera);
    this.onRender?.();
  }

  private resize() {
    const w = this.host.clientWidth || 1, h = this.host.clientHeight || 1;
    this.renderer.setSize(w, h);
    this.persp.aspect = w / h;
    this.persp.updateProjectionMatrix();
    this.syncOrtho();
    this.overlay.setResolution(w, h);
    this.render();
  }

  private syncOrtho() {
    const w = this.host.clientWidth || 1, h = this.host.clientHeight || 1;
    // The view height is fixed when switching; OrbitControls changes only `zoom`.
    const half = this.orthoHalf;
    Object.assign(this.ortho, { top: half, bottom: -half, left: (-half * w) / h, right: (half * w) / h });
    this.ortho.updateProjectionMatrix();
  }
  private orthoHalf = 50;

  setOrtho(on: boolean) {
    if (on === (this.camera === this.ortho)) return;
    const from = this.camera, to = on ? this.ortho : this.persp, t = this.orbit.target;
    const tan = Math.tan((this.persp.fov * Math.PI) / 360);
    if (on) {
      this.orthoHalf = from.position.distanceTo(t) * tan;
      this.ortho.zoom = 1;
      to.position.copy(from.position);
    } else {
      const dist = this.orthoHalf / this.ortho.zoom / tan;
      to.position.copy(from.position).sub(t).setLength(dist).add(t);
    }
    to.quaternion.copy(from.quaternion);
    this.camera = to;
    this.persp.children[0].visible = !on;
    this.ortho.children[0].visible = on;
    this.orbit.object = to;
    this.gizmo.camera = to;
    this.syncOrtho();
    this.orbit.update();
    this.render();
  }

  look(name: ViewName) {
    const d = this.camera.position.distanceTo(this.orbit.target);
    const dir = new THREE.Vector3(...VIEW_DIRS[name]).normalize();
    this.camera.position.copy(this.orbit.target).addScaledVector(dir, d);
    this.orbit.update();
    this.render();
  }

  frame(box: THREE.Box3) {
    if (box.isEmpty()) return;
    const s = box.getBoundingSphere(new THREE.Sphere()), r = Math.max(s.radius, 1);
    const tan = Math.tan((this.persp.fov * Math.PI) / 360) * Math.min(1, this.persp.aspect);
    const dir = this.camera.position.clone().sub(this.orbit.target).normalize();
    this.orbit.target.copy(s.center);
    this.camera.position.copy(s.center).addScaledVector(dir, (r * 1.25) / tan);
    if (this.camera === this.ortho) { this.orthoHalf = r * 1.25; this.ortho.zoom = 1; }
    this.orbit.update();
    this.render();
  }

  setGridVisible(on: boolean) { this.grid.visible = on; this.render(); }

  /* ---------- models ---------- */

  syncMaterials(list: Material[]) {
    const ids = new Set(list.map((m) => m.id));
    for (const [id, m] of this.materials) if (!ids.has(id)) { m.dispose(); this.materials.delete(id); }
    for (const { id, color, roughness } of list) {
      let m = this.materials.get(id);
      if (!m) {
        // Flat shading comes from screen-space derivatives, so meshes need no normals.
        m = new THREE.MeshStandardMaterial({ flatShading: true, side: THREE.DoubleSide, metalness: 0, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
        this.materials.set(id, m);
      }
      m.color.set(color);
      m.roughness = roughness;
    }
    this.render();
  }
  private materialFor = (id: number) => this.materials.get(id) ?? this.materials.values().next().value!;

  syncModels(models: ProjectModel[], visible: (m: ProjectModel) => boolean) {
    const ids = new Set(models.map((m) => m.id));
    for (const [id, v] of this.views) if (!ids.has(id)) { v.dispose(); this.scene.remove(v.object); this.views.delete(id); }
    for (const m of models) {
      let v = this.views.get(m.id);
      if (!v) { this.views.set(m.id, (v = new ModelView(m.id))); this.scene.add(v.object); }
      v.setMesh(m.mesh, this.materialFor);
      v.object.position.fromArray(m.pos);
      v.object.quaternion.fromArray(m.quat);
      v.object.scale.set(1, 1, 1);
      v.object.visible = visible(m);
      v.object.updateMatrixWorld();
    }
    this.render();
  }

  previewMesh(id: number, mesh: PolyMesh) {
    this.views.get(id)?.setMesh(mesh, this.materialFor);
    this.render();
  }

  boxOf(ids: Iterable<number>): THREE.Box3 {
    const out = new THREE.Box3();
    for (const id of ids) { const v = this.views.get(id); if (v) out.union(v.worldBox()); }
    return out;
  }

  /* ---------- picking ---------- */

  private ndc(x: number, y: number) {
    const r = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
  }
  local(ev: { clientX: number; clientY: number }): [number, number] {
    const r = this.renderer.domElement.getBoundingClientRect();
    return [ev.clientX - r.left, ev.clientY - r.top];
  }

  private rayAt(x: number, y: number): THREE.Ray {
    const rc = new THREE.Raycaster();
    this.camera.updateMatrixWorld();
    rc.setFromCamera(this.ndc(x, y), this.camera);
    return rc.ray;
  }

  pickFace(x: number, y: number, allow: (id: number) => boolean): FaceHit | null {
    const ray = this.rayAt(x, y);
    let best: FaceHit | null = null;
    for (const [id, v] of this.views) {
      if (!v.object.visible || !allow(id)) continue;
      if (!ray.intersectsBox(v.worldBox())) continue;
      const inv = v.object.matrixWorld.clone().invert(), r = ray.clone().applyMatrix4(inv);
      const hit = pickTriangle(v.mesh, r);
      if (!hit) continue;
      const point = r.at(hit.t, new THREE.Vector3()).applyMatrix4(v.object.matrixWorld);
      const distance = point.clone().sub(ray.origin).dot(ray.direction);
      if (!best || distance < best.distance) best = { id, face: hit.face, point, distance };
    }
    return best;
  }

  /** Function that maps a model-space position to canvas pixels; z is depth, or > 1 when behind the camera. */
  projector(id: number): (p: ArrayLike<number>, i: number, out: Float64Array) => void {
    const v = this.views.get(id)!;
    this.camera.updateMatrixWorld();
    const e = new THREE.Matrix4().multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse).multiply(v.object.matrixWorld).elements;
    const w = this.host.clientWidth / 2, h = this.host.clientHeight / 2;
    return (p, i, out) => {
      const x = p[i], y = p[i + 1], z = p[i + 2];
      const q = e[3] * x + e[7] * y + e[11] * z + e[15];
      if (q <= 0) { out[2] = 9; return; }
      out[0] = ((e[0] * x + e[4] * y + e[8] * z + e[12]) / q + 1) * w;
      out[1] = (1 - (e[1] * x + e[5] * y + e[9] * z + e[13]) / q) * h;
      out[2] = (e[2] * x + e[6] * y + e[10] * z + e[14]) / q;
    };
  }

  /** Distance in front of the camera for a normalized depth from -1 to 1. */
  linearDepth(z: number): number {
    const { near: n, far: f } = this.camera;
    return this.camera === this.persp ? (2 * f * n) / (f + n - z * (f - n)) : n + ((z + 1) / 2) * (f - n);
  }

  /** Depth of what is on screen, for telling visible elements from hidden ones. */
  depthReader(): (x: number, y: number) => number {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    this.depthTarget ??= new THREE.WebGLRenderTarget(1, 1);
    this.depthTarget.setSize(w, h);
    const hidden: THREE.Object3D[] = [];
    const hide = (o: THREE.Object3D) => { if (o.visible) { hidden.push(o); o.visible = false; } };
    hide(this.grid); hide(this.overlay.group); hide(this.gizmo.getHelper());
    const depthMat = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
    const bg = this.scene.background;
    this.scene.background = null;
    this.scene.overrideMaterial = depthMat;
    const clear = this.renderer.getClearColor(new THREE.Color()).clone(), alpha = this.renderer.getClearAlpha();
    this.renderer.setClearColor('#ffffff', 1);
    this.renderer.setRenderTarget(this.depthTarget);
    this.renderer.clear();
    this.renderer.render(this.scene, this.camera);
    const px = new Uint8Array(w * h * 4);
    this.renderer.readRenderTargetPixels(this.depthTarget, 0, 0, w, h, px);
    this.renderer.setRenderTarget(null);
    this.renderer.setClearColor(clear, alpha);
    this.scene.overrideMaterial = null;
    this.scene.background = bg;
    for (const o of hidden) o.visible = true;
    depthMat.dispose();
    const k = 255 / 256;
    return (x, y) => {
      const i = ((h - 1 - Math.floor(y)) * w + Math.floor(x)) * 4;
      if (i < 0 || i >= px.length) return Infinity;
      const raw = (px[i] / 255) * k + ((px[i + 1] / 255) * k) / 256 + ((px[i + 2] / 255) * k) / 65536 + px[i + 3] / 255 / 16777216;
      return px[i] === 255 && px[i + 1] === 255 && px[i + 2] === 255 ? Infinity : this.linearDepth(raw * 2 - 1);
    };
  }

  /* ---------- edit overlay ---------- */

  showSelection(id: number | null, mode: ElementMode, mask: Mask | null, wire: boolean) {
    const v = id === null ? undefined : this.views.get(id);
    this.overlay.show(v ?? null, mode, mask, wire);
    this.render();
  }
}

function makeGrid(): THREE.Object3D {
  const g = new THREE.Group(), size = 250;
  const lines = (step: number, skip: number, color: string, opacity: number) => {
    const p: number[] = [];
    for (let i = -size; i <= size; i += step) {
      if (i === 0 || (skip && i % skip === 0)) continue;
      p.push(i, -size, 0, i, size, 0, -size, i, 0, size, i, 0);
    }
    const geo = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
    return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false }));
  };
  const axis = (v: Vec3, color: string) => new THREE.LineSegments(
    new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute([-v[0], -v[1], -v[2], ...v], 3)),
    new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.7 }));
  g.add(lines(10, 50, '#8a8a99', 0.18), lines(50, 0, '#8a8a99', 0.4), axis([size, 0, 0], '#d1495b'), axis([0, size, 0], '#4f9d69'));
  return g;
}
