import { cross, dot, length, NONE, normalize, sub, type PolyMesh, type Vec3 } from './mesh';
import type { Mask } from './ops/common';

export type ElementMode = 'vert' | 'edge' | 'face';

export const elementCount = (m: PolyMesh, mode: ElementMode) =>
  mode === 'vert' ? m.vertexCount : mode === 'edge' ? m.topo.edgeCount : m.faceCount;

export function countMask(m: Mask): number {
  let n = 0;
  for (let i = 0; i < m.length; i++) n += m[i];
  return n;
}

/** Vertices used by the selected elements. */
export function toVerts(m: PolyMesh, mode: ElementMode, mask: Mask): Mask {
  if (mode === 'vert') return mask;
  const out = new Uint8Array(m.vertexCount);
  if (mode === 'face') {
    for (let f = 0; f < mask.length; f++) if (mask[f]) for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) out[m.corners[c]] = 1;
  } else {
    for (let e = 0; e < mask.length; e++) if (mask[e]) { const [a, b] = m.topo.edgeVerts(e); out[a] = out[b] = 1; }
  }
  return out;
}

/** Elements whose vertices are all in `verts`. */
export function fromVerts(m: PolyMesh, mode: ElementMode, verts: Mask): Mask {
  if (mode === 'vert') return verts;
  const out = new Uint8Array(elementCount(m, mode));
  if (mode === 'face') {
    for (let f = 0; f < out.length; f++) {
      let all = 1;
      for (let c = m.faceStart[f]; c < m.faceStart[f + 1] && all; c++) all = verts[m.corners[c]];
      out[f] = all;
    }
  } else for (let e = 0; e < out.length; e++) { const [a, b] = m.topo.edgeVerts(e); out[e] = verts[a] & verts[b]; }
  return out;
}

export function convertSelection(m: PolyMesh, from: ElementMode, to: ElementMode, mask: Mask): Mask {
  if (from === to) return mask;
  if (from === 'face' && to === 'edge') {
    const out = new Uint8Array(m.topo.edgeCount);
    for (let c = 0; c < m.corners.length; c++) if (mask[m.topo.cornerFace[c]]) out[m.topo.cornerEdge[c]] = 1;
    return out;
  }
  return fromVerts(m, to, toVerts(m, from, mask));
}

export function growSelection(m: PolyMesh, mode: ElementMode, mask: Mask): Mask {
  const v = toVerts(m, mode, mask), near = new Uint8Array(m.vertexCount);
  for (let f = 0; f < m.faceCount; f++) {
    let hit = false;
    for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) if (v[m.corners[c]]) hit = true;
    if (hit) for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) near[m.corners[c]] = 1;
  }
  if (mode !== 'face') return fromVerts(m, mode, near);
  const out = mask.slice();
  for (let f = 0; f < m.faceCount; f++) for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) if (v[m.corners[c]]) { out[f] = 1; break; }
  return out;
}

export function shrinkSelection(m: PolyMesh, mode: ElementMode, mask: Mask): Mask {
  const inv = mask.map((x) => 1 - x), grown = growSelection(m, mode, inv);
  return grown.map((x) => 1 - x);
}

function floodFaces(m: PolyMesh, seeds: number[], ok: (from: number, to: number) => boolean): Mask {
  const out = new Uint8Array(m.faceCount), stack = seeds.slice(), topo = m.topo;
  for (const f of seeds) out[f] = 1;
  while (stack.length) {
    const f = stack.pop()!;
    for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) {
      const t = topo.twin(c);
      if (t === NONE) continue;
      const g = topo.cornerFace[t];
      if (!out[g] && ok(f, g)) { out[g] = 1; stack.push(g); }
    }
  }
  return out;
}

const listOf = (mask: Mask) => { const l: number[] = []; mask.forEach((x, i) => { if (x) l.push(i); }); return l; };

/** Everything connected to the selection. */
export function linkedSelection(m: PolyMesh, mode: ElementMode, mask: Mask): Mask {
  const v = toVerts(m, mode, mask), seeds: number[] = [];
  for (let c = 0; c < m.corners.length; c++) if (v[m.corners[c]]) seeds.push(m.topo.cornerFace[c]);
  return convertSelection(m, 'face', mode, floodFaces(m, [...new Set(seeds)], () => true));
}

/** Extend a face selection over neighbours that continue the same flat surface. */
export function flatSelection(m: PolyMesh, mask: Mask, angleDeg = 1): Mask {
  const cos = Math.cos((angleDeg * Math.PI) / 180), out = mask.slice();
  for (const f of listOf(mask)) {
    const n = m.faceNormal(f);
    floodFaces(m, [f], (_, g) => dot(m.faceNormal(g), n) >= cos).forEach((x, i) => { if (x) out[i] = 1; });
  }
  return out;
}

export function edgeAngle(m: PolyMesh, e: number): number {
  const { edgeA, edgeB, cornerFace } = m.topo;
  if (edgeB[e] === NONE) return Math.PI;
  return Math.acos(Math.max(-1, Math.min(1, dot(m.faceNormal(cornerFace[edgeA[e]]), m.faceNormal(cornerFace[edgeB[e]])))));
}

/**
 * The edge loop through `start`. On a quad grid it runs straight across each
 * vertex. Elsewhere it follows the crease, which picks up the rim of a hole.
 */
export function edgeLoop(m: PolyMesh, start: number): number[] {
  const topo = m.topo, seen = new Set([start]);
  const SHARP = (15 * Math.PI) / 180;
  const creased = edgeAngle(m, start) > SHARP;
  const step = (e: number, v: number): number => {
    const around = new Set<number>();
    let quads = true;
    for (const c of topo.vertexCorners(v)) {
      around.add(topo.cornerEdge[c]);
      around.add(topo.cornerEdge[topo.prev(c)]);
      const f = topo.cornerFace[c];
      if (m.faceStart[f + 1] - m.faceStart[f] !== 4) quads = false;
    }
    if (quads && around.size === 4 && topo.vertexCorners(v).length === 4) {
      const mine = new Set<number>();
      for (const c of topo.vertexCorners(v)) {
        const a = topo.cornerEdge[c], b = topo.cornerEdge[topo.prev(c)];
        if (a === e) mine.add(b); else if (b === e) mine.add(a);
      }
      for (const o of around) if (o !== e && !mine.has(o)) return o;
      return -1;
    }
    if (!creased) return -1;
    const other = (x: number) => { const [a, b] = topo.edgeVerts(x); return a === v ? b : a; };
    const inDir = normalize(sub(m.vert(v), m.vert(other(e))));
    let best = -1, bestDot = Math.cos((60 * Math.PI) / 180) - 1e-6;
    for (const o of around) {
      if (o === e || edgeAngle(m, o) <= SHARP) continue;
      const d = dot(inDir, normalize(sub(m.vert(other(o)), m.vert(v))));
      if (d > bestDot) { bestDot = d; best = o; }
    }
    return best;
  };
  for (const side of [0, 1]) {
    let e = start, v = topo.edgeVerts(start)[side];
    for (;;) {
      const n = step(e, v);
      if (n < 0 || seen.has(n)) break;
      seen.add(n);
      const [a, b] = topo.edgeVerts(n);
      v = a === v ? b : a;
      e = n;
    }
  }
  return [...seen];
}

export function selectionCenter(m: PolyMesh, verts: Mask): Vec3 | null {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity], p = m.pos;
  let any = false;
  for (let v = 0; v < verts.length; v++) {
    if (!verts[v]) continue;
    any = true;
    for (let k = 0; k < 3; k++) { const x = p[v * 3 + k]; if (x < min[k]) min[k] = x; if (x > max[k]) max[k] = x; }
  }
  return any ? [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2] : null;
}

/** Average outward direction of the selection. */
export function selectionNormal(m: PolyMesh, mode: ElementMode, mask: Mask): Vec3 {
  const n: Vec3 = [0, 0, 0], v = mode === 'face' ? null : toVerts(m, mode, mask);
  for (let f = 0; f < m.faceCount; f++) {
    let use = v ? 0 : mask[f];
    if (v) for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) if (v[m.corners[c]]) { use = 1; break; }
    if (!use) continue;
    const a = v ? m.faceNormal(f) : m.faceAreaVector(f);
    n[0] += a[0]; n[1] += a[1]; n[2] += a[2];
  }
  return length(n) > 1e-9 ? normalize(n) : [0, 0, 1];
}

/** Rotation matrix columns with `n` as the third axis. */
export function basisFor(n: Vec3): [Vec3, Vec3, Vec3] {
  const x = normalize(cross(Math.abs(n[2]) > 0.99 ? [0, 1, 0] : [0, 0, 1], n));
  return [x, cross(n, x), n];
}
