import earcut from 'earcut';

/**
 * Immutable polygon mesh in flat arrays. Faces are n-gons wound counter-clockwise
 * seen from outside. A "corner" is one entry of `corners`: one vertex of one face.
 * Corner c also names the half-edge running from its vertex to the next one in the face.
 *
 * Editing tools return a new mesh and never write to an existing one, so undo
 * history can hold on to old meshes for free.
 */
export class PolyMesh {
  private _topo?: Topology;
  private _tris?: Triangulation;

  constructor(
    readonly pos: Float32Array,
    readonly faceStart: Uint32Array,
    readonly corners: Uint32Array,
    /** Material id for each face. */
    readonly faceMat: Uint16Array,
  ) {}

  static empty(): PolyMesh {
    return new PolyMesh(new Float32Array(0), new Uint32Array(1), new Uint32Array(0), new Uint16Array(0));
  }

  static fromLists(verts: number[][], faces: number[][], mats?: ArrayLike<number>): PolyMesh {
    const pos = new Float32Array(verts.length * 3);
    verts.forEach((v, i) => pos.set(v, i * 3));
    return PolyMesh.fromFaces(pos, faces, mats);
  }

  static fromFaces(pos: Float32Array, faces: ArrayLike<number>[], mats?: ArrayLike<number>): PolyMesh {
    const start = new Uint32Array(faces.length + 1);
    let n = 0;
    faces.forEach((f, i) => { n += f.length; start[i + 1] = n; });
    const corners = new Uint32Array(n);
    faces.forEach((f, i) => corners.set(f, start[i]));
    const mat = new Uint16Array(faces.length);
    if (mats) mat.set(mats);
    return new PolyMesh(pos, start, corners, mat);
  }

  static fromTriangles(pos: Float32Array, tris: Uint32Array, mats?: Uint16Array): PolyMesh {
    const nf = tris.length / 3;
    const start = new Uint32Array(nf + 1);
    for (let i = 0; i <= nf; i++) start[i] = i * 3;
    return new PolyMesh(pos, start, tris, mats ?? new Uint16Array(nf));
  }

  get vertexCount() { return this.pos.length / 3; }
  get faceCount() { return this.faceMat.length; }
  get triangleCount() { return this.corners.length - 2 * this.faceCount; }
  get byteSize() { return this.pos.byteLength + this.faceStart.byteLength + this.corners.byteLength + this.faceMat.byteLength; }

  get topo(): Topology { return (this._topo ??= new Topology(this)); }
  get tris(): Triangulation { return (this._tris ??= triangulate(this)); }
  /** Drop derived data. It is rebuilt when next asked for. */
  dropCaches() { this._topo = undefined; this._tris = undefined; }

  /** Same connectivity with different positions; keeps the connectivity cache. */
  withPositions(pos: Float32Array): PolyMesh {
    const m = new PolyMesh(pos, this.faceStart, this.corners, this.faceMat);
    m._topo = this._topo;
    // Triangles stay valid as a set of indices unless an n-gon changes shape.
    if (this._tris && !this._tris.hasNgons) m._tris = this._tris;
    return m;
  }

  withMaterials(faceMat: Uint16Array): PolyMesh {
    const m = new PolyMesh(this.pos, this.faceStart, this.corners, faceMat);
    m._topo = this._topo;
    m._tris = this._tris;
    return m;
  }

  face(f: number): number[] {
    return Array.from(this.corners.subarray(this.faceStart[f], this.faceStart[f + 1]));
  }

  vert(v: number): Vec3 {
    return [this.pos[v * 3], this.pos[v * 3 + 1], this.pos[v * 3 + 2]];
  }

  faceNormal(f: number): Vec3 { return normalize(this.faceAreaVector(f)); }

  /** Newell's method: direction is the normal, length is twice the area. */
  faceAreaVector(f: number): Vec3 {
    const { pos, corners, faceStart } = this;
    const s = faceStart[f], e = faceStart[f + 1];
    const o = corners[s] * 3, ox = pos[o], oy = pos[o + 1], oz = pos[o + 2];
    let x = 0, y = 0, z = 0;
    for (let i = s + 1; i < e - 1; i++) {
      const a = corners[i] * 3, b = corners[i + 1] * 3;
      const ax = pos[a] - ox, ay = pos[a + 1] - oy, az = pos[a + 2] - oz;
      const bx = pos[b] - ox, by = pos[b + 1] - oy, bz = pos[b + 2] - oz;
      x += ay * bz - az * by; y += az * bx - ax * bz; z += ax * by - ay * bx;
    }
    return [x, y, z];
  }

  faceCenter(f: number): Vec3 {
    const { pos, corners, faceStart } = this;
    const s = faceStart[f], e = faceStart[f + 1];
    let x = 0, y = 0, z = 0;
    for (let i = s; i < e; i++) {
      const a = corners[i] * 3;
      x += pos[a]; y += pos[a + 1]; z += pos[a + 2];
    }
    const n = e - s;
    return [x / n, y / n, z / n];
  }

  bounds(): { min: Vec3; max: Vec3 } {
    const min: Vec3 = [Infinity, Infinity, Infinity], max: Vec3 = [-Infinity, -Infinity, -Infinity];
    const p = this.pos;
    for (let i = 0; i < p.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const v = p[i + k];
        if (v < min[k]) min[k] = v;
        if (v > max[k]) max[k] = v;
      }
    }
    if (!p.length) return { min: [0, 0, 0], max: [0, 0, 0] };
    return { min, max };
  }

  /** Signed volume in cubic mm. Only meaningful for a closed mesh. */
  volume(): number {
    const p = this.pos, t = this.tris.index;
    let v = 0;
    for (let i = 0; i < t.length; i += 3) {
      const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
      v += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1])
        + p[a + 1] * (p[b + 2] * p[c] - p[b] * p[c + 2])
        + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
    }
    return v / 6;
  }
}

export const NONE = 0xffffffff;

/** Edge connectivity, built once for each distinct mesh structure. */
export class Topology {
  readonly edgeCount: number;
  /** One corner (half-edge) of each edge, and its opposite, or NONE on a border. */
  readonly edgeA: Uint32Array;
  readonly edgeB: Uint32Array;
  readonly cornerEdge: Uint32Array;
  readonly cornerFace: Uint32Array;
  /** Edges used by more than two faces, or by two faces that disagree on direction. */
  readonly badEdges: number[] = [];
  readonly borderCount: number;
  private _vcStart?: Uint32Array;
  private _vc?: Uint32Array;

  constructor(readonly mesh: PolyMesh) {
    const { corners, faceStart } = mesh;
    const nc = corners.length, nf = mesh.faceCount, nv = mesh.vertexCount;
    const cornerFace = (this.cornerFace = new Uint32Array(nc));
    const hi = new Uint32Array(nc);
    const bucket = new Uint32Array(nv + 2);
    for (let f = 0; f < nf; f++) {
      const s = faceStart[f], e = faceStart[f + 1];
      for (let c = s; c < e; c++) {
        cornerFace[c] = f;
        const a = corners[c], b = corners[c + 1 < e ? c + 1 : s];
        bucket[(a < b ? a : b) + 2]++;
        hi[c] = a < b ? b : a;
      }
    }
    for (let i = 2; i < nv + 2; i++) bucket[i] += bucket[i - 1];
    const order = new Uint32Array(nc);
    for (let c = 0; c < nc; c++) {
      const a = corners[c], f = cornerFace[c];
      const b = corners[c + 1 < faceStart[f + 1] ? c + 1 : faceStart[f]];
      order[bucket[(a < b ? a : b) + 1]++] = c;
    }
    const cornerEdge = (this.cornerEdge = new Uint32Array(nc));
    const edgeA = new Uint32Array(nc), edgeB = new Uint32Array(nc).fill(NONE);
    let ne = 0, borders = 0;
    const bad = new Set<number>();
    for (let v = 0; v < nv; v++) {
      const s = bucket[v], e = bucket[v + 1], first = ne;
      const map = e - s > 48 ? new Map<number, number>() : null;
      for (let i = s; i < e; i++) {
        const c = order[i], h = hi[c];
        let found = -1;
        if (map) found = map.get(h) ?? -1;
        else for (let k = first; k < ne; k++) if (hi[edgeA[k]] === h) { found = k; break; }
        if (found < 0) {
          edgeA[ne] = c;
          cornerEdge[c] = ne;
          map?.set(h, ne);
          ne++;
          borders++;
        } else {
          cornerEdge[c] = found;
          if (edgeB[found] === NONE) {
            edgeB[found] = c;
            borders--;
            if (corners[c] === corners[edgeA[found]]) bad.add(found);
          } else bad.add(found);
        }
      }
    }
    this.edgeCount = ne;
    this.edgeA = edgeA.slice(0, ne);
    this.edgeB = edgeB.slice(0, ne);
    this.borderCount = borders;
    this.badEdges = [...bad];
  }

  get closed() { return this.borderCount === 0 && this.badEdges.length === 0; }

  next(c: number): number {
    const f = this.cornerFace[c], s = this.mesh.faceStart;
    return c + 1 < s[f + 1] ? c + 1 : s[f];
  }
  prev(c: number): number {
    const f = this.cornerFace[c], s = this.mesh.faceStart;
    return c > s[f] ? c - 1 : s[f + 1] - 1;
  }
  twin(c: number): number {
    const e = this.cornerEdge[c];
    return this.edgeA[e] === c ? this.edgeB[e] : this.edgeB[e] === c ? this.edgeA[e] : NONE;
  }
  edgeVerts(e: number): [number, number] {
    const c = this.edgeA[e], m = this.mesh.corners;
    return [m[c], m[this.next(c)]];
  }
  isBorder(e: number) { return this.edgeB[e] === NONE; }

  private buildVertexCorners() {
    const { corners } = this.mesh, nv = this.mesh.vertexCount;
    const start = new Uint32Array(nv + 2);
    for (let c = 0; c < corners.length; c++) start[corners[c] + 2]++;
    for (let i = 2; i < nv + 2; i++) start[i] += start[i - 1];
    const list = new Uint32Array(corners.length);
    for (let c = 0; c < corners.length; c++) list[start[corners[c] + 1]++] = c;
    this._vcStart = start;
    this._vc = list;
  }

  /** All corners at a vertex, in no particular order. */
  vertexCorners(v: number): Uint32Array {
    if (!this._vc) this.buildVertexCorners();
    return this._vc!.subarray(this._vcStart![v], this._vcStart![v + 1]);
  }

  /**
   * Corners around a vertex counter-clockwise, one list for each separate fan.
   * An open fan starts at the corner whose outgoing edge is a border.
   */
  fans(v: number): { corners: number[]; closed: boolean }[] {
    const all = this.vertexCorners(v);
    const left = new Set<number>(all);
    const out: { corners: number[]; closed: boolean }[] = [];
    while (left.size) {
      let first = left.values().next().value as number;
      let closed = true;
      // Rewind clockwise to find where an open fan begins.
      for (let c = first, guard = 0; guard <= all.length; guard++) {
        const t = this.twin(c);
        if (t === NONE || !left.has(this.next(t))) { first = c; closed = false; break; }
        c = this.next(t);
        if (c === first) break;
      }
      const fan: number[] = [];
      for (let c = first; ;) {
        fan.push(c);
        left.delete(c);
        const t = this.twin(this.prev(c));
        if (t === NONE || !left.has(t)) break;
        c = t;
      }
      out.push({ corners: fan, closed });
    }
    return out;
  }

  findEdge(a: number, b: number): number {
    for (const c of this.vertexCorners(a)) {
      if (this.mesh.corners[this.next(c)] === b) return this.cornerEdge[c];
      const p = this.prev(c);
      if (this.mesh.corners[p] === b) return this.cornerEdge[p];
    }
    return -1;
  }
}

export interface Triangulation {
  index: Uint32Array;
  /** Face that each triangle belongs to. */
  face: Uint32Array;
  /** Triangles of face f start at faceTri[f]. A face always yields (corners - 2) triangles. */
  faceTri: Uint32Array;
  hasNgons: boolean;
}

function triangulate(m: PolyMesh): Triangulation {
  const { pos, corners, faceStart } = m;
  const nf = m.faceCount;
  const index = new Uint32Array(m.triangleCount * 3), face = new Uint32Array(m.triangleCount);
  const faceTri = new Uint32Array(nf + 1);
  let t = 0, hasNgons = false;
  for (let f = 0; f < nf; f++) {
    const s = faceStart[f], n = faceStart[f + 1] - s;
    faceTri[f] = t;
    if (n === 3) {
      index[t * 3] = corners[s]; index[t * 3 + 1] = corners[s + 1]; index[t * 3 + 2] = corners[s + 2];
      face[t++] = f;
      continue;
    }
    hasNgons = true;
    const list = triangulateLoop(pos, corners.subarray(s, s + n));
    for (let i = 0; i < list.length; i += 3) {
      index[t * 3] = corners[s + list[i]];
      index[t * 3 + 1] = corners[s + list[i + 1]];
      index[t * 3 + 2] = corners[s + list[i + 2]];
      face[t++] = f;
    }
  }
  faceTri[nf] = t;
  return { index, face, faceTri, hasNgons };
}

const QUAD_A = [0, 1, 2, 0, 2, 3], QUAD_B = [1, 2, 3, 1, 3, 0];

/** Triangulate one loop; always returns (n - 2) triangles as loop positions. */
function triangulateLoop(pos: Float32Array, loop: Uint32Array): ArrayLike<number> {
  const n = loop.length;
  if (n === 4) {
    const p = (i: number): Vec3 => { const a = loop[i] * 3; return [pos[a], pos[a + 1], pos[a + 2]]; };
    const a = p(0), b = p(1), c = p(2), d = p(3);
    const ac = sub(c, a), bd = sub(d, b), nor = cross(ac, bd);
    // Splitting along a-c works if b and d are on opposite sides of it, and likewise for b-d.
    const acOk = dot(cross(sub(b, a), ac), nor) > 0 && dot(cross(ac, sub(d, a)), nor) > 0;
    const bdOk = dot(cross(sub(c, b), bd), nor) > 0 && dot(cross(bd, sub(a, b)), nor) > 0;
    if (acOk && bdOk) return dot(ac, ac) <= dot(bd, bd) * 1.0001 ? QUAD_A : QUAD_B;
    return bdOk ? QUAD_B : QUAD_A;
  }
  let nx = 0, ny = 0, nz = 0;
  const o = loop[0] * 3;
  for (let i = 1; i < n - 1; i++) {
    const a = loop[i] * 3, b = loop[i + 1] * 3;
    const ax = pos[a] - pos[o], ay = pos[a + 1] - pos[o + 1], az = pos[a + 2] - pos[o + 2];
    const bx = pos[b] - pos[o], by = pos[b + 1] - pos[o + 1], bz = pos[b + 2] - pos[o + 2];
    nx += ay * bz - az * by; ny += az * bx - ax * bz; nz += ax * by - ay * bx;
  }
  // Drop the dominant axis, keeping counter-clockwise winding.
  const X = Math.abs(nx), Y = Math.abs(ny), Z = Math.abs(nz);
  let u = 0, v = 1, flip = nz < 0;
  if (X >= Y && X >= Z) { u = 1; v = 2; flip = nx < 0; }
  else if (Y >= Z) { u = 2; v = 0; flip = ny < 0; }
  const flat = new Array<number>(n * 2);
  for (let i = 0; i < n; i++) {
    const a = loop[i] * 3;
    flat[i * 2] = pos[a + u] - pos[o + u];
    flat[i * 2 + 1] = (pos[a + v] - pos[o + v]) * (flip ? -1 : 1);
  }
  const r = earcut(flat);
  if (r.length === (n - 2) * 3) {
    // earcut does not promise a winding, so match it to the loop's.
    let area = 0;
    for (let i = 0; i < r.length; i += 3) {
      const a = r[i] * 2, b = r[i + 1] * 2, c = r[i + 2] * 2;
      area += (flat[b] - flat[a]) * (flat[c + 1] - flat[a + 1]) - (flat[c] - flat[a]) * (flat[b + 1] - flat[a + 1]);
    }
    if (area < 0) for (let i = 0; i < r.length; i += 3) { const q = r[i]; r[i] = r[i + 1]; r[i + 1] = q; }
    return r;
  }
  // earcut discards points on straight edges. Clip ears here instead so that every
  // vertex stays connected and the triangles stay watertight.
  return clipEars(flat, n);
}

function clipEars(p: number[], n: number): number[] {
  const idx = Array.from({ length: n }, (_, i) => i);
  const out: number[] = [];
  const area = (a: number, b: number, c: number) =>
    (p[b * 2] - p[a * 2]) * (p[c * 2 + 1] - p[a * 2 + 1]) - (p[c * 2] - p[a * 2]) * (p[b * 2 + 1] - p[a * 2 + 1]);
  while (idx.length > 3) {
    const m = idx.length;
    let best = -1, bestScore = -Infinity;
    for (let i = 0; i < m; i++) {
      const a = idx[(i + m - 1) % m], b = idx[i], c = idx[(i + 1) % m];
      const ar = area(a, b, c);
      if (ar <= 0) continue;
      let ok = true;
      for (let k = 0; k < m && ok; k++) {
        const q = idx[k];
        if (q === a || q === b || q === c) continue;
        // Points on the new diagonal count as inside, so no flat triangle is left behind.
        if (area(a, b, q) >= 0 && area(b, c, q) >= 0 && area(c, a, q) >= 0) ok = false;
      }
      if (!ok) continue;
      const len = Math.hypot(p[a * 2] - p[c * 2], p[a * 2 + 1] - p[c * 2 + 1]);
      const score = ar / (len * len + 1e-12);
      if (score > bestScore) { bestScore = score; best = i; }
    }
    if (best < 0) {
      // Degenerate loop: take the flattest corner so the count still comes out right.
      let min = Infinity;
      for (let i = 0; i < m; i++) {
        const ar = Math.abs(area(idx[(i + m - 1) % m], idx[i], idx[(i + 1) % m]));
        if (ar < min) { min = ar; best = i; }
      }
    }
    out.push(idx[(best + m - 1) % m], idx[best], idx[(best + 1) % m]);
    idx.splice(best, 1);
  }
  out.push(idx[0], idx[1], idx[2]);
  return out;
}

/**
 * Applies a local edit: drop some faces, add others, add vertices. Untouched
 * faces are block-copied, so a small edit to a huge mesh stays cheap.
 */
export class MeshEdit {
  private removed: Uint8Array;
  private newPos: number[] = [];
  private newFaces: number[][] = [];
  private newMats: number[] = [];
  private newTags: number[] = [];

  constructor(readonly base: PolyMesh) {
    this.removed = new Uint8Array(base.faceCount);
  }
  removeFace(f: number) { this.removed[f] = 1; }
  isRemoved(f: number) { return this.removed[f] === 1; }
  addVert(p: ArrayLike<number>): number {
    this.newPos.push(p[0], p[1], p[2]);
    return this.base.vertexCount + this.newPos.length / 3 - 1;
  }
  position(v: number): Vec3 {
    const n = this.base.vertexCount;
    if (v < n) return this.base.vert(v);
    const i = (v - n) * 3;
    return [this.newPos[i], this.newPos[i + 1], this.newPos[i + 2]];
  }
  /** `tag` marks faces the caller wants to find again, for example to select them. */
  addFace(loop: number[], mat: number, tag = 0) {
    const l = cleanLoop(loop);
    if (l.length < 3) return;
    this.newFaces.push(l);
    this.newMats.push(mat);
    this.newTags.push(tag);
  }

  finish(): EditResult {
    const { base, removed } = this;
    const nf = base.faceCount;
    let keptFaces = 0, keptCorners = 0;
    for (let f = 0; f < nf; f++) if (!removed[f]) { keptFaces++; keptCorners += base.faceStart[f + 1] - base.faceStart[f]; }
    let addCorners = 0;
    for (const l of this.newFaces) addCorners += l.length;
    const total = keptFaces + this.newFaces.length;
    const start = new Uint32Array(total + 1), corners = new Uint32Array(keptCorners + addCorners), mats = new Uint16Array(total);
    const faceMap = new Int32Array(nf).fill(-1);
    let o = 0, k = 0;
    for (let f = 0; f < nf;) {
      if (removed[f]) { f++; continue; }
      let g = f;
      while (g < nf && !removed[g]) g++;
      const cs = base.faceStart[f], ce = base.faceStart[g];
      corners.set(base.corners.subarray(cs, ce), o);
      mats.set(base.faceMat.subarray(f, g), k);
      for (let i = f; i < g; i++) { faceMap[i] = k; start[k++] = base.faceStart[i] - cs + o; }
      o += ce - cs;
      f = g;
    }
    const tags = new Uint8Array(total);
    this.newFaces.forEach((l, i) => {
      start[k] = o;
      mats[k] = this.newMats[i];
      tags[k++] = this.newTags[i];
      corners.set(l, o);
      o += l.length;
    });
    start[total] = o;
    const pos = new Float32Array(base.pos.length + this.newPos.length);
    pos.set(base.pos);
    pos.set(this.newPos, base.pos.length);
    const { mesh, vertMap } = compact(new PolyMesh(pos, start, corners, mats));
    return { mesh, tags, faceMap, vertMap };
  }
}

export interface EditResult {
  mesh: PolyMesh;
  /** Tag given to each added face, 0 for faces that were already there. */
  tags: Uint8Array;
  /** New index of each original face, or -1. */
  faceMap: Int32Array;
  /** New index of each vertex, or -1. */
  vertMap: Int32Array;
}

/** Remove vertices that no face uses. */
export function compact(m: PolyMesh): { mesh: PolyMesh; vertMap: Int32Array } {
  const nv = m.vertexCount, used = new Uint8Array(nv);
  for (let i = 0; i < m.corners.length; i++) used[m.corners[i]] = 1;
  const map = new Int32Array(nv).fill(-1);
  let n = 0;
  for (let v = 0; v < nv; v++) if (used[v]) map[v] = n++;
  if (n === nv) return { mesh: m, vertMap: map };
  const pos = new Float32Array(n * 3);
  for (let v = 0; v < nv; v++) {
    const t = map[v];
    if (t < 0) continue;
    pos[t * 3] = m.pos[v * 3]; pos[t * 3 + 1] = m.pos[v * 3 + 1]; pos[t * 3 + 2] = m.pos[v * 3 + 2];
  }
  const corners = new Uint32Array(m.corners.length);
  for (let i = 0; i < corners.length; i++) corners[i] = map[m.corners[i]];
  return { mesh: new PolyMesh(pos, m.faceStart, corners, m.faceMat), vertMap: map };
}

/** Drop repeated neighbours and "there and back" spikes from a loop. */
export function cleanLoop(loop: number[]): number[] {
  const l = loop.slice();
  for (let i = 0; l.length > 1 && i < l.length;) {
    const n = l.length;
    if (l[i] === l[(i + 1) % n]) { l.splice(i, 1); i = Math.max(0, i - 2); }
    else if (n > 2 && l[i] === l[(i + 2) % n]) {
      const a = (i + 1) % n, b = (i + 2) % n;
      for (const k of [a, b].sort((x, y) => y - x)) l.splice(k, 1);
      i = 0;
    } else i++;
  }
  return l;
}

export type Vec3 = [number, number, number];
export const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
export const addScaled = (a: Vec3, b: Vec3, s: number): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
export const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const length = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
export const distance = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
export const normalize = (a: Vec3): Vec3 => { const l = length(a); return l > 1e-20 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0]; };
export const lerp = (a: Vec3, b: Vec3, t: number): Vec3 => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
