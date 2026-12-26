import { add, addScaled, cross, dot, length, MeshEdit, NONE, normalize, scale, sub, type PolyMesh, type Vec3 } from '../mesh';
import { OpError, regionParts, taggedFaces, twinInside, type Mask, type OpResult } from './common';

export type ExtrudeMode = 'region' | 'normals' | 'individual';

/** Corners of the region that will share one new vertex, listed counter-clockwise. */
interface Fan { v: number; corners: number[]; closed: boolean }

function regionFans(m: PolyMesh, mask: Mask, individual: boolean): Fan[] {
  const topo = m.topo, seen = new Set<number>(), fans: Fan[] = [];
  const inside = (c: number) => (individual ? NONE : twinInside(m, mask, c));
  for (let f = 0; f < m.faceCount; f++) {
    if (!mask[f]) continue;
    for (let c0 = m.faceStart[f]; c0 < m.faceStart[f + 1]; c0++) {
      if (seen.has(c0)) continue;
      let first = c0, closed = false;
      for (;;) {
        const t = inside(first);
        if (t === NONE) break;
        first = topo.next(t);
        if (first === c0) { closed = true; break; }
      }
      const corners: number[] = [];
      for (let c = first; ;) {
        corners.push(c);
        seen.add(c);
        const t = inside(topo.prev(c));
        if (t === NONE || t === first) break;
        c = t;
      }
      fans.push({ v: m.corners[c0], corners, closed });
    }
  }
  return fans;
}

/** Offset direction that moves every face around a corner outward by the same amount. */
function evenNormal(m: PolyMesh, fan: Fan): Vec3 {
  let n: Vec3 = [0, 0, 0];
  const ns = fan.corners.map((c) => m.faceNormal(m.topo.cornerFace[c]));
  for (const q of ns) n = add(n, q);
  n = normalize(n);
  let s = 0;
  for (const q of ns) s += dot(q, n);
  return scale(n, 1 / Math.max(0.35, s / ns.length));
}

export function extrudeFaces(m: PolyMesh, mask: Mask, distance: number, mode: ExtrudeMode = 'region'): OpResult {
  if (!mask.includes(1)) throw new OpError('Select one or more faces to extrude.');
  const individual = mode === 'individual', topo = m.topo;
  const fans = regionFans(m, mask, individual);
  const { part, count } = regionParts(m, mask);
  const dirs: Vec3[] = Array.from({ length: count }, () => [0, 0, 0]);
  const areas = new Float64Array(count);
  // A part whose border is entirely the mesh's own border is a loose sheet: keep a
  // reversed copy at the start so extruding it gives a closed solid.
  const sheet = new Uint8Array(count);
  const attached = new Uint8Array(count);
  for (let f = 0; f < m.faceCount; f++) {
    if (!mask[f]) continue;
    const p = part[f], a = m.faceAreaVector(f);
    dirs[p] = add(dirs[p], a);
    areas[p] += length(a);
    for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) {
      const t = topo.twin(c);
      if (t === NONE) sheet[p] = 1; else if (!mask[topo.cornerFace[t]]) attached[p] = 1;
    }
  }
  const edit = new MeshEdit(m);
  const newVert = new Map<number, number>();
  for (const fan of fans) {
    const f = topo.cornerFace[fan.corners[0]], p = part[f];
    let d: Vec3;
    if (individual) d = m.faceNormal(f);
    else if (mode === 'normals' || length(dirs[p]) < areas[p] * 1e-3) d = evenNormal(m, fan);
    else d = normalize(dirs[p]);
    const nv = edit.addVert(addScaled(m.vert(fan.v), d, distance));
    for (const c of fan.corners) newVert.set(c, nv);
  }
  for (let f = 0; f < m.faceCount; f++) {
    if (!mask[f]) continue;
    edit.removeFace(f);
    const loop: number[] = [], mat = m.faceMat[f];
    for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) {
      loop.push(newVert.get(c)!);
      if (!individual && twinInside(m, mask, c) !== NONE) continue;
      const n = topo.next(c);
      edit.addFace([m.corners[c], m.corners[n], newVert.get(n)!, newVert.get(c)!], mat, 2);
    }
    edit.addFace(loop, mat, 1);
    if (sheet[part[f]] && !attached[part[f]] && !individual) edit.addFace(m.face(f).reverse(), mat, 3);
  }
  const r = edit.finish();
  return { mesh: r.mesh, faces: taggedFaces(r, 1) };
}

/** Shrink the selected faces inward, leaving a ring of new faces around them. */
export function insetFaces(m: PolyMesh, mask: Mask, width: number, depth = 0, individual = false): OpResult {
  if (!mask.includes(1)) throw new OpError('Select one or more faces to inset.');
  const topo = m.topo, fans = regionFans(m, mask, individual);
  const slide = new Map<number, Vec3>();
  const unit = (c: number): Vec3 => normalize(sub(m.vert(m.corners[topo.next(c)]), m.vert(m.corners[c])));
  for (const fan of fans) {
    let k: Vec3 = [0, 0, 0];
    if (!fan.closed) {
      const out = fan.corners[0], last = fan.corners[fan.corners.length - 1], inn = topo.prev(last);
      const n1 = cross(m.faceNormal(topo.cornerFace[out]), unit(out));
      const n2 = cross(m.faceNormal(topo.cornerFace[last]), unit(inn));
      k = scale(add(n1, n2), 1 / Math.max(0.1, 1 + dot(n1, n2)));
    }
    for (const c of fan.corners) slide.set(c, k);
  }
  // Find the widest inset that does not turn an edge inside out.
  let limit = Infinity;
  for (const [c, k] of slide) {
    const n = topo.next(c), d = sub(m.vert(m.corners[n]), m.vert(m.corners[c])), len = length(d);
    const used = dot(sub(k, slide.get(n)!), normalize(d));
    if (used > 1e-6) limit = Math.min(limit, len / used);
  }
  const w = Math.min(width, limit * 0.98);
  const edit = new MeshEdit(m), newVert = new Map<number, number>();
  for (const fan of fans) {
    if (fan.closed && !depth) { for (const c of fan.corners) newVert.set(c, fan.v); continue; }
    let p = addScaled(m.vert(fan.v), slide.get(fan.corners[0])!, w);
    if (depth) p = addScaled(p, evenNormal(m, fan), depth);
    const nv = edit.addVert(p);
    for (const c of fan.corners) newVert.set(c, nv);
  }
  for (let f = 0; f < m.faceCount; f++) {
    if (!mask[f]) continue;
    edit.removeFace(f);
    const loop: number[] = [], mat = m.faceMat[f];
    for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) {
      loop.push(newVert.get(c)!);
      if (!individual && twinInside(m, mask, c) !== NONE) continue;
      const n = topo.next(c);
      edit.addFace([m.corners[c], m.corners[n], newVert.get(n)!, newVert.get(c)!], mat, 2);
    }
    edit.addFace(loop, mat, 1);
  }
  const r = edit.finish();
  return { mesh: r.mesh, faces: taggedFaces(r, 1), note: w < width ? `Inset stopped at ${w.toFixed(2)} mm, where the edges would cross.` : undefined };
}
