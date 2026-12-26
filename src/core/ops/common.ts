import { NONE, PolyMesh, type EditResult } from '../mesh';

/** What every modeling tool returns. */
export interface OpResult {
  mesh: PolyMesh;
  /** What to select afterwards, as indices into the new mesh. */
  verts?: number[];
  edges?: [number, number][];
  faces?: number[];
  /** Plain-language remark for the status bar. */
  note?: string;
}

export class OpError extends Error {}

export type Mask = Uint8Array;

export function maskFrom(n: number, items: Iterable<number>): Mask {
  const m = new Uint8Array(n);
  for (const i of items) m[i] = 1;
  return m;
}

export function maskList(m: Mask): number[] {
  const out: number[] = [];
  for (let i = 0; i < m.length; i++) if (m[i]) out.push(i);
  return out;
}

export function taggedFaces(r: EditResult, ...tags: number[]): number[] {
  const out: number[] = [];
  for (let f = 0; f < r.tags.length; f++) if (r.tags[f] && tags.includes(r.tags[f])) out.push(f);
  return out;
}

export function mapEdges(r: EditResult, edges: [number, number][]): [number, number][] {
  return edges.map(([a, b]) => [r.vertMap[a], r.vertMap[b]] as [number, number]).filter(([a, b]) => a >= 0 && b >= 0);
}

/** The half-edge on the far side of corner c, if its face is in the region. */
export function twinInside(m: PolyMesh, mask: Mask, c: number): number {
  const t = m.topo.twin(c);
  return t !== NONE && mask[m.topo.cornerFace[t]] ? t : NONE;
}

/**
 * Border loops of a face region, each as a list of corners in the direction of
 * the region's own faces.
 */
export function regionLoops(m: PolyMesh, mask: Mask): number[][] {
  const topo = m.topo;
  const seen = new Set<number>();
  const loops: number[][] = [];
  for (let f = 0; f < m.faceCount; f++) {
    if (!mask[f]) continue;
    for (let c0 = m.faceStart[f]; c0 < m.faceStart[f + 1]; c0++) {
      if (seen.has(c0) || twinInside(m, mask, c0) !== NONE) continue;
      const loop: number[] = [];
      let c = c0;
      do {
        loop.push(c);
        seen.add(c);
        let n = topo.next(c), t: number, guard = 0;
        while ((t = twinInside(m, mask, n)) !== NONE && guard++ < 1e5) n = topo.next(t);
        c = n;
      } while (c !== c0 && !seen.has(c));
      loops.push(loop);
    }
  }
  return loops;
}

/** Split a region into connected parts; returns a part number for each face, or -1. */
export function regionParts(m: PolyMesh, mask: Mask): { part: Int32Array; count: number } {
  const part = new Int32Array(m.faceCount).fill(-1);
  let count = 0;
  const stack: number[] = [];
  for (let f0 = 0; f0 < m.faceCount; f0++) {
    if (!mask[f0] || part[f0] >= 0) continue;
    part[f0] = count;
    stack.push(f0);
    while (stack.length) {
      const f = stack.pop()!;
      for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) {
        const t = twinInside(m, mask, c);
        if (t === NONE) continue;
        const g = m.topo.cornerFace[t];
        if (part[g] < 0) { part[g] = count; stack.push(g); }
      }
    }
    count++;
  }
  return { part, count };
}
