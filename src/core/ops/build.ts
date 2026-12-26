import { add, addScaled, cross, distance, dot, length, MeshEdit, NONE, PolyMesh, scale, sub, type Vec3 } from '../mesh';
import { mapEdges, OpError, regionLoops, regionParts, taggedFaces, type Mask, type OpResult } from './common';

/** Open border loops, as corners whose half-edges have nothing on the other side. */
export function borderLoops(m: PolyMesh): number[][] {
  if (!m.topo.borderCount) return [];
  return regionLoops(m, new Uint8Array(m.faceCount).fill(1));
}

/** Close openings with one face each. With a selection, only openings that touch it. */
export function fillHoles(m: PolyMesh, verts?: Mask): OpResult {
  const loops = borderLoops(m).filter((l) => !verts || l.filter((c) => verts[m.corners[c]]).length >= 2);
  if (!loops.length) throw new OpError(verts ? 'The selection isn\'t on the border of an opening.' : 'This model has no openings to fill.');
  const edit = new MeshEdit(m);
  for (const l of loops) edit.addFace(l.map((c) => m.corners[c]).reverse(), m.faceMat[m.topo.cornerFace[l[0]]], 1);
  const r = edit.finish();
  return { mesh: r.mesh, faces: taggedFaces(r, 1), note: `${loops.length} ${loops.length === 1 ? 'opening' : 'openings'} closed.` };
}

/**
 * Join two loops with a band of faces. With faces selected, the two selected
 * regions are removed first, which cuts a tunnel or builds a connection. With
 * edges selected, the two open borders are joined.
 */
export function bridge(m: PolyMesh, faceMask: Mask | null, vertMask: Mask | null): OpResult {
  const edit = new MeshEdit(m);
  let a: number[], b: number[], mat: number;
  if (faceMask) {
    const { count } = regionParts(m, faceMask), loops = regionLoops(m, faceMask);
    if (count !== 2 || loops.length !== 2) throw new OpError('Select two separate faces, or two groups of faces without holes, to bridge.');
    [a, b] = loops.map((l) => l.map((c) => m.corners[c]));
    mat = m.faceMat[m.topo.cornerFace[loops[0][0]]];
    for (let f = 0; f < faceMask.length; f++) if (faceMask[f]) edit.removeFace(f);
  } else {
    const loops = borderLoops(m).filter((l) => l.filter((c) => vertMask![m.corners[c]]).length >= 2);
    if (loops.length !== 2) throw new OpError('Select edges on two open borders to bridge.');
    // The faces to add take the place of a cap, which runs against the border.
    [a, b] = loops.map((l) => l.map((c) => m.corners[c]).reverse());
    mat = m.faceMat[m.topo.cornerFace[loops[0][0]]];
  }
  if (a.length < b.length) [a, b] = [b, a];
  if (a.some((v) => b.includes(v))) throw new OpError('Those loops touch each other, so there\'s nothing to bridge.');
  // Seen from one side the two loops run in opposite directions.
  const q = b.slice().reverse(), na = a.length, nb = q.length;
  const pa = a.map((v) => m.vert(v)), pb = q.map((v) => m.vert(v));
  const mean = (l: Vec3[]) => scale(l.reduce((s, p) => add(s, p), [0, 0, 0] as Vec3), 1 / l.length);
  const ca = mean(pa), cb = mean(pb);
  let best = 0, bestCost = Infinity;
  for (let o = 0; o < nb; o++) {
    let cost = 0;
    for (let i = 0; i < na; i++) {
      const j = (o + Math.floor((i * nb) / na)) % nb;
      const d = length(sub(sub(pa[i], ca), sub(pb[j], cb)));
      cost += d * d;
    }
    if (cost < bestCost) { bestCost = cost; best = o; }
  }
  const A = (i: number) => a[i % na], B = (j: number) => q[(best + j) % nb];
  if (na === nb) for (let i = 0; i < na; i++) edit.addFace([A(i), A(i + 1), B(i + 1), B(i)], mat, 1);
  else {
    for (let i = 0, j = 0; i < na || j < nb;) {
      const stepA = j >= nb || (i < na && (i + 1) * nb <= (j + 1) * na);
      if (stepA) { edit.addFace([A(i), A(i + 1), B(j)], mat, 1); i++; }
      else { edit.addFace([A(i), B(j + 1), B(j)], mat, 1); j++; }
    }
  }
  const r = edit.finish();
  return { mesh: r.mesh, faces: taggedFaces(r, 1) };
}

/** Split each selected face into quads around its center; `smooth` rounds it (Catmull-Clark). */
export function subdivide(m: PolyMesh, mask: Mask, smooth = false): OpResult {
  if (!mask.includes(1)) throw new OpError('Select one or more faces to subdivide.');
  const topo = m.topo, edit = new MeshEdit(m), mid = new Map<number, number>(), center = new Map<number, number>();
  const fc = new Map<number, Vec3>();
  for (let f = 0; f < mask.length; f++) if (mask[f]) { const c = m.faceCenter(f); fc.set(f, c); center.set(f, edit.addVert(c)); }
  const inner = (e: number) => topo.edgeB[e] !== NONE && mask[topo.cornerFace[topo.edgeA[e]]] === 1 && mask[topo.cornerFace[topo.edgeB[e]]] === 1;
  const half = (e: number): Vec3 => { const [a, b] = topo.edgeVerts(e); return scale(add(m.vert(a), m.vert(b)), 0.5); };
  const midOf = (e: number) => {
    let v = mid.get(e);
    if (v === undefined) {
      let p = half(e);
      if (smooth && inner(e)) p = scale(add(p, scale(add(fc.get(topo.cornerFace[topo.edgeA[e]])!, fc.get(topo.cornerFace[topo.edgeB[e]])!), 0.5)), 0.5);
      mid.set(e, (v = edit.addVert(p)));
    }
    return v;
  };
  const moved = new Map<number, number>();
  const vert = (v: number): number => {
    if (!smooth) return v;
    let id = moved.get(v);
    if (id !== undefined) return id;
    id = v;
    const cs = topo.vertexCorners(v), n = cs.length;
    let ok = true, F: Vec3 = [0, 0, 0], R: Vec3 = [0, 0, 0];
    for (const c of cs) {
      const f = topo.cornerFace[c], e = topo.cornerEdge[c];
      if (!mask[f] || !inner(e) || !inner(topo.cornerEdge[topo.prev(c)])) { ok = false; break; }
      F = add(F, fc.get(f)!);
      R = add(R, half(e));
    }
    if (ok) id = edit.addVert(scale(add(add(scale(F, 1 / n), scale(R, 2 / n)), scale(m.vert(v), n - 3)), 1 / n));
    moved.set(v, id);
    return id;
  };
  const neighbours = new Set<number>();
  for (let f = 0; f < mask.length; f++) {
    if (!mask[f]) continue;
    edit.removeFace(f);
    for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) {
      const p = topo.prev(c), t = topo.twin(c);
      edit.addFace([vert(m.corners[c]), midOf(topo.cornerEdge[c]), center.get(f)!, midOf(topo.cornerEdge[p])], m.faceMat[f], 1);
      if (t !== NONE && !mask[topo.cornerFace[t]]) neighbours.add(topo.cornerFace[t]);
    }
  }
  insertMidpoints(m, edit, neighbours, (e) => (mid.has(e) ? [mid.get(e)!] : []));
  const r = edit.finish();
  return { mesh: r.mesh, faces: taggedFaces(r, 1) };
}

function insertMidpoints(m: PolyMesh, edit: MeshEdit, faces: Iterable<number>, points: (edge: number, from: number) => number[]) {
  for (const f of faces) {
    edit.removeFace(f);
    const loop: number[] = [];
    for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) loop.push(m.corners[c], ...points(m.topo.cornerEdge[c], m.corners[c]));
    edit.addFace(loop, m.faceMat[f]);
  }
}

/** Add evenly spaced vertices on the selected edges. */
export function splitEdges(m: PolyMesh, edgeMask: Mask, count = 1): OpResult {
  const topo = m.topo, edit = new MeshEdit(m), pts = new Map<number, { from: number; ids: number[] }>(), faces = new Set<number>();
  for (let e = 0; e < edgeMask.length; e++) {
    if (!edgeMask[e]) continue;
    const [a, b] = topo.edgeVerts(e), ids: number[] = [];
    for (let i = 1; i <= count; i++) ids.push(edit.addVert(addScaled(m.vert(a), sub(m.vert(b), m.vert(a)), i / (count + 1))));
    pts.set(e, { from: a, ids });
  }
  if (!pts.size) throw new OpError('Select one or more edges.');
  for (let c = 0; c < m.corners.length; c++) if (edgeMask[topo.cornerEdge[c]]) faces.add(topo.cornerFace[c]);
  insertMidpoints(m, edit, faces, (e, from) => {
    const p = pts.get(e);
    return !p ? [] : p.from === from ? p.ids : p.ids.slice().reverse();
  });
  const r = edit.finish();
  return { mesh: r.mesh, verts: [...pts.values()].flatMap((p) => p.ids).map((v) => r.vertMap[v]) };
}

/** Cut each face that has exactly two selected vertices along the line between them. */
export function connectVerts(m: PolyMesh, verts: Mask): OpResult {
  const edit = new MeshEdit(m), made: [number, number][] = [];
  for (let f = 0; f < m.faceCount; f++) {
    const s = m.faceStart[f], n = m.faceStart[f + 1] - s;
    let i = -1, j = -1, hits = 0;
    for (let k = 0; k < n; k++) if (verts[m.corners[s + k]]) { if (hits++ === 0) i = k; else j = k; }
    if (hits !== 2 || j - i === 1 || (i === 0 && j === n - 1)) continue;
    const loop = m.face(f), l1 = loop.slice(i, j + 1), l2 = [...loop.slice(j), ...loop.slice(0, i + 1)];
    if (m.topo.findEdge(loop[i], loop[j]) >= 0) continue;
    edit.removeFace(f);
    edit.addFace(l1, m.faceMat[f]);
    edit.addFace(l2, m.faceMat[f]);
    made.push([loop[i], loop[j]]);
  }
  if (!made.length) throw new OpError('Select two vertices on opposite sides of the same face.');
  const r = edit.finish();
  return { mesh: r.mesh, edges: mapEdges(r, made) };
}

function reverseFaces(m: PolyMesh, flip: (f: number) => boolean): PolyMesh {
  const corners = m.corners.slice();
  for (let f = 0; f < m.faceCount; f++) if (flip(f)) corners.subarray(m.faceStart[f], m.faceStart[f + 1]).reverse();
  return new PolyMesh(m.pos, m.faceStart, corners, m.faceMat);
}

export function flipFaces(m: PolyMesh, mask?: Mask): PolyMesh {
  return reverseFaces(m, (f) => !mask || mask[f] === 1);
}

/** Make neighbouring faces agree on which side is out, then turn each shell outward. */
export function fixNormals(m: PolyMesh): OpResult {
  const topo = m.topo, nf = m.faceCount;
  const shell = new Int32Array(nf).fill(-1), flip = new Uint8Array(nf), vol: number[] = [];
  const origin = m.bounds().min;
  for (let f0 = 0; f0 < nf; f0++) {
    if (shell[f0] >= 0) continue;
    const id = vol.length;
    vol.push(0);
    shell[f0] = id;
    const stack = [f0];
    while (stack.length) {
      const f = stack.pop()!;
      vol[id] += dot(m.faceAreaVector(f), sub(m.vert(m.corners[m.faceStart[f]]), origin)) * (flip[f] ? -1 : 1);
      for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) {
        const t = topo.twin(c);
        if (t === NONE) continue;
        const g = topo.cornerFace[t];
        if (shell[g] >= 0) continue;
        shell[g] = id;
        // Twins that start at the same vertex mean the two faces disagree.
        flip[g] = m.corners[c] === m.corners[t] ? 1 - flip[f] : flip[f];
        stack.push(g);
      }
    }
  }
  let n = 0;
  const turn = (f: number) => (vol[shell[f]] < 0 ? flip[f] === 0 : flip[f] === 1);
  for (let f = 0; f < nf; f++) if (turn(f)) n++;
  return { mesh: n ? reverseFaces(m, turn) : m, note: n ? `${n} faces turned around.` : 'All faces already point outward.' };
}

/** Rotation (3x3, row major) times position plus translation. A mirroring matrix also flips the faces. */
export function transformMesh(m: PolyMesh, r: ArrayLike<number>, t: Vec3 = [0, 0, 0]): PolyMesh {
  const p = m.pos, q = new Float32Array(p.length);
  for (let i = 0; i < p.length; i += 3) {
    const x = p[i], y = p[i + 1], z = p[i + 2];
    q[i] = r[0] * x + r[1] * y + r[2] * z + t[0];
    q[i + 1] = r[3] * x + r[4] * y + r[5] * z + t[1];
    q[i + 2] = r[6] * x + r[7] * y + r[8] * z + t[2];
  }
  const det = dot([r[0], r[1], r[2]], cross([r[3], r[4], r[5]], [r[6], r[7], r[8]]));
  const out = m.withPositions(q);
  return det < 0 ? flipFaces(out) : out;
}

/** Put several meshes into one, without combining their volumes. */
export function joinMeshes(list: PolyMesh[]): PolyMesh {
  const sum = (f: (m: PolyMesh) => number) => list.reduce((s, m) => s + f(m), 0);
  const pos = new Float32Array(sum((m) => m.pos.length)), corners = new Uint32Array(sum((m) => m.corners.length));
  const start = new Uint32Array(sum((m) => m.faceCount) + 1), mats = new Uint16Array(sum((m) => m.faceCount));
  let v = 0, c = 0, f = 0;
  for (const m of list) {
    pos.set(m.pos, v * 3);
    mats.set(m.faceMat, f);
    for (let i = 0; i < m.corners.length; i++) corners[c + i] = m.corners[i] + v;
    for (let i = 0; i < m.faceCount; i++) start[f + i] = m.faceStart[i] + c;
    v += m.vertexCount; c += m.corners.length; f += m.faceCount;
  }
  start[f] = c;
  return new PolyMesh(pos, start, corners, mats);
}

/** Split off the masked faces into their own mesh. */
export function separate(m: PolyMesh, mask: Mask): { rest: PolyMesh; part: PolyMesh } {
  const keep = new MeshEdit(m), take = new MeshEdit(m);
  for (let f = 0; f < mask.length; f++) (mask[f] ? keep : take).removeFace(f);
  return { rest: keep.finish().mesh, part: take.finish().mesh };
}

export function edgeLength(m: PolyMesh, e: number): number {
  const [a, b] = m.topo.edgeVerts(e);
  return distance(m.vert(a), m.vert(b));
}
