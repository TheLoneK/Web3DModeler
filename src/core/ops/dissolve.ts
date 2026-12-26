import { add, cross, distance, dot, length, MeshEdit, NONE, normalize, PolyMesh, sub, compact, type Vec3 } from '../mesh';
import { maskList, OpError, regionLoops, regionParts, taggedFaces, type Mask, type OpResult } from './common';

/**
 * Merge faces across the edges accepted by `joins`, as long as each merged face
 * stays a simple loop (no holes, no vertex visited twice). Vertices left in the
 * middle of a straight edge are removed.
 */
export function mergeAcrossEdges(
  m: PolyMesh,
  joins: (edge: number) => boolean,
  opts: { flatCos?: number } = {},
): { mesh: PolyMesh; merged: Mask; blocked: number } {
  const topo = m.topo, nc = m.corners.length, nf = m.faceCount, verts = m.corners;
  const next = new Uint32Array(nc), prev = new Uint32Array(nc);
  for (let f = 0; f < nf; f++) {
    const s = m.faceStart[f], e = m.faceStart[f + 1];
    for (let c = s; c < e; c++) { next[c] = c + 1 < e ? c + 1 : s; prev[c] = c > s ? c - 1 : e - 1; }
  }
  const parent = new Uint32Array(nf), len = new Uint32Array(nf), head = new Uint32Array(nf);
  for (let f = 0; f < nf; f++) { parent[f] = f; len[f] = m.faceStart[f + 1] - m.faceStart[f]; head[f] = m.faceStart[f]; }
  const find = (f: number) => {
    while (parent[f] !== f) { parent[f] = parent[parent[f]]; f = parent[f]; }
    return f;
  };
  const rootOf = (c: number) => find(topo.cornerFace[c]);
  const normals = new Map<number, Vec3>();
  const normalOf = (f: number) => {
    let n = normals.get(f);
    if (!n) normals.set(f, (n = m.faceNormal(f)));
    return n;
  };
  const stamp = new Uint32Array(m.vertexCount);
  let tick = 0;
  const touched = new Uint8Array(m.vertexCount), mergedRoot = new Uint8Array(nf);
  let queue: number[] = [];
  for (let e = 0; e < topo.edgeCount; e++) if (topo.edgeB[e] !== NONE && joins(e)) queue.push(e);
  if (opts.flatCos !== undefined) queue = longestFirst(m, queue);

  for (let progress = true; progress && queue.length;) {
    progress = false;
    const later: number[] = [];
    for (const e of queue) {
      let c = topo.edgeA[e], t = topo.edgeB[e];
      let F = rootOf(c), G = rootOf(t);
      if (F === G) continue;
      if (len[G] > len[F]) { [c, t] = [t, c]; [F, G] = [G, F]; }
      if (opts.flatCos !== undefined && dot(normalOf(F), normalOf(G)) < opts.flatCos) continue;
      // Grow the shared run of edges in both directions.
      let c0 = c, c1 = c, k = 1;
      while (k < len[G] && topo.twin(next[c1]) === prev[topo.twin(c1)]) { c1 = next[c1]; k++; }
      while (k < len[G] && topo.twin(prev[c0]) === next[topo.twin(c0)]) { c0 = prev[c0]; k++; }
      if (k >= len[G] || k >= len[F] || len[F] + len[G] - 2 * k < 3) { later.push(e); continue; }
      let shared = 0;
      for (let i = 0, g = head[G]; i < len[G]; i++, g = next[g]) {
        const o = topo.twin(g);
        if (o !== NONE && rootOf(o) === F) shared++;
      }
      if (shared !== k) { later.push(e); continue; }
      tick++;
      const fEnd = next[c1];
      for (let q = next[fEnd]; q !== c0; q = next[q]) stamp[verts[q]] = tick;
      const g0 = topo.twin(c0), g1 = topo.twin(c1);
      let pinched = false;
      for (let q = next[g0]; q !== g1; q = next[q]) if (q !== next[g0] && stamp[verts[q]] === tick) { pinched = true; break; }
      if (pinched) { later.push(e); continue; }
      const pf = prev[c0], gn = next[g0], gp = prev[g1];
      for (let q = c0; ; q = next[q]) { touched[verts[q]] = 1; if (q === fEnd) break; }
      next[pf] = gn; prev[gn] = pf;
      next[gp] = fEnd; prev[fEnd] = gp;
      len[F] += len[G] - 2 * k;
      head[F] = fEnd;
      parent[G] = F;
      mergedRoot[F] = 1;
      progress = true;
    }
    queue = later;
  }

  // Remove vertices that now sit in the middle of a straight edge.
  const uses = new Uint8Array(m.vertexCount), first = new Uint32Array(m.vertexCount), second = new Uint32Array(m.vertexCount);
  for (let f = 0; f < nf; f++) {
    if (parent[f] !== f) continue;
    for (let i = 0, c = head[f]; i < len[f]; i++, c = next[c]) {
      const v = verts[c];
      if (!touched[v]) continue;
      if (uses[v] === 0) first[v] = c; else if (uses[v] === 1) second[v] = c;
      if (uses[v] < 3) uses[v]++;
    }
  }
  for (let v = 0; v < uses.length; v++) {
    if (uses[v] !== 2) continue;
    const a = first[v], b = second[v], F = rootOf(a), G = rootOf(b);
    if (F === G || len[F] <= 3 || len[G] <= 3) continue;
    if (verts[prev[a]] !== verts[next[b]] || verts[next[a]] !== verts[prev[b]]) continue;
    const p = m.vert(verts[prev[a]]), q = m.vert(verts[next[a]]), d = sub(q, p), L = length(d);
    if (length(cross(d, sub(m.vert(v), p))) / (L || 1) > 1e-4 * L + 1e-5) continue;
    for (const [c, R] of [[a, F], [b, G]]) {
      next[prev[c]] = next[c]; prev[next[c]] = prev[c];
      if (head[R] === c) head[R] = next[c];
      len[R]--;
    }
  }

  let faces = 0, total = 0;
  for (let f = 0; f < nf; f++) if (parent[f] === f) { faces++; total += len[f]; }
  const start = new Uint32Array(faces + 1), corners = new Uint32Array(total), mats = new Uint16Array(faces), merged = new Uint8Array(faces);
  let o = 0, k = 0;
  for (let f = 0; f < nf; f++) {
    if (parent[f] !== f) continue;
    start[k] = o;
    mats[k] = m.faceMat[f];
    merged[k++] = mergedRoot[f];
    for (let i = 0, c = head[f]; i < len[f]; i++, c = next[c]) corners[o++] = verts[c];
  }
  start[k] = o;
  return { mesh: compact(new PolyMesh(m.pos, start, corners, mats)).mesh, merged, blocked: queue.length };
}

/**
 * A flat area with a hole in it always keeps a couple of edges running across.
 * Merging over the longest edges first leaves the shortest ones, which meet the
 * hole's rim squarely instead of brushing past it, so the rim can be beveled.
 */
function longestFirst(m: PolyMesh, edges: number[]): number[] {
  const len = new Float64Array(edges.length);
  let max = 1e-12;
  for (let i = 0; i < edges.length; i++) { const [a, b] = m.topo.edgeVerts(edges[i]); len[i] = distance(m.vert(a), m.vert(b)); if (len[i] > max) max = len[i]; }
  // Pack length and position into one number, because sorting plain numbers is far quicker.
  for (let i = 0; i < len.length; i++) len[i] = Math.round((1 - len[i] / max) * 1e6) * 2 ** 32 + i;
  return Array.from(len.sort(), (k) => edges[k % 2 ** 32]);
}

/** Join neighbouring faces that lie in the same plane and share a material. */
export function mergeCoplanar(m: PolyMesh, angleDeg = 0.1, group?: ArrayLike<number>): PolyMesh {
  const { edgeA, edgeB, cornerFace } = m.topo;
  return mergeAcrossEdges(m, (e) => {
    const f = cornerFace[edgeA[e]], g = cornerFace[edgeB[e]];
    return m.faceMat[f] === m.faceMat[g] && (!group || group[f] === group[g]);
  }, { flatCos: Math.cos((angleDeg * Math.PI) / 180) }).mesh;
}

/** Remove edges, joining the faces on either side. */
export function dissolveEdges(m: PolyMesh, edgeMask: Mask): OpResult {
  const r = mergeAcrossEdges(m, (e) => edgeMask[e] === 1);
  if (r.mesh.faceCount === m.faceCount) throw new OpError('Those edges can\'t be removed without leaving a hole.');
  return { mesh: r.mesh, faces: maskList(r.merged) };
}

/** Join the selected faces into as few faces as possible. */
export function dissolveFaces(m: PolyMesh, mask: Mask): OpResult {
  const { edgeA, edgeB, cornerFace } = m.topo;
  const r = mergeAcrossEdges(m, (e) => mask[cornerFace[edgeA[e]]] === 1 && mask[cornerFace[edgeB[e]]] === 1);
  if (r.mesh.faceCount === m.faceCount) throw new OpError('Select two or more faces that share an edge.');
  return { mesh: r.mesh, faces: maskList(r.merged) };
}

/** Delete faces and leave an opening. */
export function deleteFaces(m: PolyMesh, mask: Mask): OpResult {
  const edit = new MeshEdit(m);
  for (let f = 0; f < mask.length; f++) if (mask[f]) edit.removeFace(f);
  return { mesh: edit.finish().mesh };
}

/** Delete faces, then close the surface behind them with one flat face for each opening. */
export function deleteFacesClosed(m: PolyMesh, mask: Mask): OpResult {
  const topo = m.topo, { part, count } = regionParts(m, mask);
  const loopsOf: number[][][] = Array.from({ length: count }, () => []);
  for (const l of regionLoops(m, mask)) loopsOf[part[topo.cornerFace[l[0]]]].push(l);
  const edit = new MeshEdit(m);
  const flat = new Uint8Array(count).fill(1), normals: (Vec3 | null)[] = new Array(count).fill(null);
  for (let f = 0; f < mask.length; f++) {
    if (!mask[f]) continue;
    edit.removeFace(f);
    const n = m.faceNormal(f), p = part[f];
    if (!normals[p]) normals[p] = n; else if (dot(normals[p]!, n) < 0.99999) flat[p] = 0;
  }
  let left = 0;
  loopsOf.forEach((loops, p) => {
    // Capping a flat patch would only put the same face back.
    if (flat[p] && loops.length === 1) { left++; return; }
    for (const l of loops) {
      if (l.some((c) => topo.twin(c) === NONE)) continue;
      edit.addFace(l.map((c) => m.corners[c]), m.faceMat[topo.cornerFace[l[0]]], 1);
    }
  });
  const r = edit.finish();
  return {
    mesh: r.mesh, faces: taggedFaces(r, 1),
    note: left ? 'Flat faces leave an opening when deleted. Use Fill to close it.' : undefined,
  };
}

/** Delete every face that touches the given vertices or edges. */
export function deleteTouching(m: PolyMesh, verts: Mask | null, edges: Mask | null): OpResult {
  const mask = new Uint8Array(m.faceCount), topo = m.topo;
  for (let c = 0; c < m.corners.length; c++) {
    if ((verts && verts[m.corners[c]]) || (edges && edges[topo.cornerEdge[c]])) mask[topo.cornerFace[c]] = 1;
  }
  return deleteFaces(m, mask);
}

/** A small editable copy of the faces around the vertices being worked on. */
class LocalFaces {
  readonly faces = new Map<number, { loop: number[]; mat: number }>();
  private at = new Map<number, Set<number>>();
  private loadedVert = new Set<number>();
  private loadedFace = new Set<number>();
  private nextId: number;
  constructor(readonly m: PolyMesh) { this.nextId = m.faceCount; }

  private link(id: number, loop: number[]) {
    for (const v of loop) {
      let s = this.at.get(v);
      if (!s) this.at.set(v, (s = new Set()));
      s.add(id);
    }
  }
  around(v: number): number[] {
    if (!this.loadedVert.has(v)) {
      this.loadedVert.add(v);
      for (const c of this.m.topo.vertexCorners(v)) {
        const f = this.m.topo.cornerFace[c];
        if (this.loadedFace.has(f)) continue;
        this.loadedFace.add(f);
        const loop = this.m.face(f);
        this.faces.set(f, { loop, mat: this.m.faceMat[f] });
        this.link(f, loop);
      }
    }
    return [...(this.at.get(v) ?? [])];
  }
  remove(id: number) {
    for (const v of this.faces.get(id)!.loop) this.at.get(v)!.delete(id);
    this.faces.delete(id);
  }
  insert(loop: number[], mat: number) {
    const id = this.nextId++;
    this.faces.set(id, { loop, mat });
    this.link(id, loop);
  }
  hasEdge(a: number, b: number, except: Set<number>): boolean {
    for (const id of this.around(a)) {
      if (except.has(id)) continue;
      const l = this.faces.get(id)!.loop, i = l.indexOf(a);
      if (l[(i + 1) % l.length] === b || l[(i + l.length - 1) % l.length] === b) return true;
    }
    return false;
  }
  finish(): OpResult {
    const edit = new MeshEdit(this.m);
    for (const f of this.loadedFace) if (!this.faces.has(f)) edit.removeFace(f);
    for (const [id, f] of this.faces) if (id >= this.m.faceCount) edit.addFace(f.loop, f.mat, 1);
    const r = edit.finish();
    return { mesh: r.mesh, faces: taggedFaces(r, 1) };
  }
}

function loopNormal(m: PolyMesh, loop: number[]): Vec3 {
  let n: Vec3 = [0, 0, 0];
  const o = m.vert(loop[0]);
  for (let i = 1; i < loop.length - 1; i++) n = add(n, cross(sub(m.vert(loop[i]), o), sub(m.vert(loop[i + 1]), o)));
  return normalize(n);
}

/**
 * Delete vertices without opening the surface. In a flat area the faces around the
 * vertex become one; on a straight ridge each side becomes one; at a corner every
 * face is trimmed and a new face closes the gap.
 */
export function deleteVertsClean(m: PolyMesh, verts: Iterable<number>): OpResult {
  const L = new LocalFaces(m);
  let kept = 0, done = 0;
  for (const v of verts) if (removeVert(L, v)) done++; else kept++;
  if (!done) throw new OpError('Those vertices can\'t be removed without leaving a hole.');
  const r = L.finish();
  if (kept) r.note = `${kept} ${kept === 1 ? 'vertex was' : 'vertices were'} kept, because removing ${kept === 1 ? 'it' : 'them'} would leave a hole.`;
  return r;
}

function removeVert(L: LocalFaces, v: number): boolean {
  const m = L.m, ids = L.around(v);
  if (!ids.length) return true;
  // Order the faces counter-clockwise. path = the face's outline from just after v back to just before it.
  const byOut = new Map<number, { id: number; path: number[]; mat: number; n: Vec3 }>();
  const ins = new Set<number>();
  for (const id of ids) {
    const { loop, mat } = L.faces.get(id)!, i = loop.indexOf(v);
    if (loop.indexOf(v, i + 1) >= 0) return false;
    const path = [...loop.slice(i + 1), ...loop.slice(0, i)];
    if (byOut.has(path[0])) return false;
    byOut.set(path[0], { id, path, mat, n: loopNormal(m, loop) });
    ins.add(path[path.length - 1]);
  }
  let start = byOut.keys().next().value as number, closed = true;
  for (const k of byOut.keys()) if (!ins.has(k)) { start = k; closed = false; }
  const fan: { id: number; path: number[]; mat: number; n: Vec3 }[] = [];
  for (let x = start; byOut.has(x) && fan.length < ids.length; x = fan[fan.length - 1].path.at(-1)!) fan.push(byOut.get(x)!);
  if (fan.length !== ids.length) return false;
  if (closed && fan[fan.length - 1].path.at(-1) !== start) return false;

  const n = fan.length;
  const joins = (a: number, b: number) => n > 2 && fan[a].mat === fan[b].mat && dot(fan[a].n, fan[b].n) > 0.99985;
  let first = 0;
  if (closed) while (first < n && joins((first + n - 1) % n, first)) first++;
  const groups: { path: number[]; mat: number }[] = [];
  if (closed && first === n) {
    const path = fan.flatMap((f) => f.path.slice(0, -1));
    groups.push({ path, mat: fan[0].mat });
  } else {
    for (let i = 0; i < n; i++) {
      const k = (first + i) % n, f = fan[k];
      if (i > 0 && joins((k + n - 1) % n, k)) groups[groups.length - 1].path.push(...f.path.slice(1));
      else groups.push({ path: f.path.slice(), mat: f.mat });
    }
  }
  const whole = closed && first === n;
  const add: { loop: number[]; mat: number }[] = [];
  const except = new Set(ids);
  for (const g of groups) {
    if (new Set(g.path).size !== g.path.length) return false;
    if (g.path.length < 3) continue;
    const a = g.path[0], b = g.path.at(-1)!;
    if (!whole && L.hasEdge(a, b, except)) return false;
    add.push({ loop: g.path, mat: g.mat });
  }
  if (closed && groups.length >= 3) {
    const cap = groups.map((g) => g.path[0]);
    if (new Set(cap).size !== cap.length) return false;
    // A tetrahedron's corner has nothing to fall back to.
    for (const id of L.around(cap[0])) {
      if (except.has(id)) continue;
      const l = L.faces.get(id)!.loop;
      if (l.length === cap.length && cap.every((q) => l.includes(q))) return false;
    }
    add.push({ loop: cap, mat: groups[0].mat });
  }
  for (const id of ids) L.remove(id);
  for (const f of add) L.insert(f.loop, f.mat);
  return true;
}

/** Replace vertices by others (`target[v]`), cleaning up faces that collapse. */
export function weld(m: PolyMesh, target: Uint32Array): PolyMesh {
  const edit = new MeshEdit(m);
  const seen = new Map<string, { loop: number[]; mat: number }[]>();
  for (let f = 0; f < m.faceCount; f++) {
    let hit = false;
    for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) if (target[m.corners[c]] !== m.corners[c]) { hit = true; break; }
    if (!hit) continue;
    edit.removeFace(f);
    const todo = [m.face(f).map((v) => target[v])];
    while (todo.length) {
      const l = todo.pop()!.filter((v, i, a) => v !== a[(i + 1) % a.length]);
      if (l.length < 3) continue;
      // A vertex visited twice pinches the face into two.
      const at = new Map<number, number>();
      let split = false;
      for (let i = 0; i < l.length; i++) {
        const j = at.get(l[i]);
        if (j !== undefined) { todo.push(l.slice(j, i), [...l.slice(i), ...l.slice(0, j)]); split = true; break; }
        at.set(l[i], i);
      }
      if (split) continue;
      const key = l.slice().sort((a, b) => a - b).join();
      const same = seen.get(key);
      // Two faces back to back cancel out.
      const back = same?.findIndex((o) => { const i = o.loop.indexOf(l[0]); return o.loop[(i + 1) % l.length] === l[l.length - 1]; }) ?? -1;
      if (same && back >= 0) same.splice(back, 1);
      else if (same) same.push({ loop: l, mat: m.faceMat[f] });
      else seen.set(key, [{ loop: l, mat: m.faceMat[f] }]);
    }
  }
  for (const list of seen.values()) for (const { loop, mat } of list) edit.addFace(loop, mat);
  return edit.finish().mesh;
}

function identity(n: number): Uint32Array {
  const t = new Uint32Array(n);
  for (let i = 0; i < n; i++) t[i] = i;
  return t;
}

export function mergeVertsAtCenter(m: PolyMesh, verts: number[]): OpResult {
  if (verts.length < 2) throw new OpError('Select two or more vertices to merge.');
  let c: Vec3 = [0, 0, 0];
  for (const v of verts) c = add(c, m.vert(v));
  const pos = m.pos.slice(), t = identity(m.vertexCount);
  for (const v of verts) t[v] = verts[0];
  pos.set([c[0] / verts.length, c[1] / verts.length, c[2] / verts.length], verts[0] * 3);
  return { mesh: weld(m.withPositions(pos), t) };
}

/** Join vertices closer together than `dist`. */
export function mergeByDistance(m: PolyMesh, dist: number, only?: Mask): OpResult & { count: number } {
  const t = identity(m.vertexCount), cell = Math.max(dist, 1e-6), grid = new Map<string, number[]>();
  let count = 0;
  for (let v = 0; v < m.vertexCount; v++) {
    if (only && !only[v]) continue;
    const p = m.vert(v), g = p.map((x) => Math.floor(x / cell));
    let hit = -1;
    for (let i = -1; i <= 1 && hit < 0; i++) for (let j = -1; j <= 1 && hit < 0; j++) for (let k = -1; k <= 1 && hit < 0; k++) {
      for (const q of grid.get(`${g[0] + i},${g[1] + j},${g[2] + k}`) ?? []) if (distance(p, m.vert(q)) <= dist) { hit = q; break; }
    }
    if (hit >= 0) { t[v] = hit; count++; continue; }
    const key = g.join();
    const list = grid.get(key);
    if (list) list.push(v); else grid.set(key, [v]);
  }
  return { mesh: count ? weld(m, t) : m, count, note: `${count} ${count === 1 ? 'vertex' : 'vertices'} merged.` };
}

/** Shrink each selected edge to its midpoint. */
export function collapseEdges(m: PolyMesh, edgeMask: Mask): OpResult {
  const t = identity(m.vertexCount);
  const find = (v: number) => { while (t[v] !== v) v = t[v] = t[t[v]]; return v; };
  for (let e = 0; e < edgeMask.length; e++) {
    if (!edgeMask[e]) continue;
    const [a, b] = m.topo.edgeVerts(e).map(find);
    if (a !== b) t[b] = a;
  }
  const sum = new Map<number, [Vec3, number]>();
  for (let v = 0; v < t.length; v++) {
    const r = (t[v] = find(v));
    const s = sum.get(r);
    if (s) { s[0] = add(s[0], m.vert(v)); s[1]++; } else sum.set(r, [m.vert(v), 1]);
  }
  const pos = m.pos.slice();
  for (const [r, [p, n]] of sum) if (n > 1) pos.set([p[0] / n, p[1] / n, p[2] / n], r * 3);
  return { mesh: weld(m.withPositions(pos), t) };
}
