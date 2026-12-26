import { distance, lerp, MeshEdit, NONE, type PolyMesh } from '../mesh';
import { mapEdges, OpError, type OpResult } from './common';

interface Crossing { face: number; entry: number; exit: number }

/**
 * The strip of quads crossed by a loop cut through `edge`. Entry half-edges all run
 * from the same side of the strip to the other, so cuts line up from face to face.
 */
export function quadStrip(m: PolyMesh, edge: number): { crossings: Crossing[]; edges: { edge: number; from: number; to: number }[]; closed: boolean } {
  const topo = m.topo, seenFace = new Set<number>(), seenEdge = new Set<number>();
  const crossings: Crossing[] = [], edges: { edge: number; from: number; to: number }[] = [];
  const isQuad = (f: number) => m.faceStart[f + 1] - m.faceStart[f] === 4;
  let closed = false;
  const start = topo.edgeA[edge];
  const addEdge = (c: number, forward: boolean) => {
    const e = topo.cornerEdge[c];
    if (seenEdge.has(e)) return false;
    seenEdge.add(e);
    const a = m.corners[c], b = m.corners[topo.next(c)];
    edges.push(forward ? { edge: e, from: a, to: b } : { edge: e, from: b, to: a });
    return true;
  };
  addEdge(start, true);
  const walk = (c0: number, forward: boolean) => {
    let c = c0;
    while (c !== NONE) {
      const f = topo.cornerFace[c];
      if (!isQuad(f) || seenFace.has(f)) return;
      seenFace.add(f);
      const o = topo.next(topo.next(c));
      crossings.push(forward ? { face: f, entry: c, exit: o } : { face: f, entry: o, exit: c });
      if (!addEdge(o, !forward)) { closed = true; return; }
      c = topo.twin(o);
    }
  };
  walk(start, true);
  if (!closed && topo.twin(start) !== NONE) walk(topo.twin(start), false);
  return { crossings, edges, closed };
}

/** Insert `cuts` edge loops through the strip that crosses `edge`, shifted by `offset` mm. */
export function loopCut(m: PolyMesh, edge: number, cuts = 1, offset = 0): OpResult {
  if (edge < 0 || edge >= m.topo.edgeCount) throw new OpError('Pick an edge to cut across.');
  const topo = m.topo, { crossings, edges } = quadStrip(m, edge);
  if (!crossings.length) throw new OpError('A loop cut needs four-sided faces next to the edge.');
  const edit = new MeshEdit(m);
  const points = new Map<number, { from: number; verts: number[] }>();
  for (const { edge: e, from, to } of edges) {
    const a = m.vert(from), b = m.vert(to), len = distance(a, b) || 1;
    const verts: number[] = [];
    // Keep cuts inside the edge and in order, however far they are slid.
    const s = Math.max(-0.98, Math.min(0.98, (offset / len) * (cuts + 1)));
    for (let i = 1; i <= cuts; i++) verts.push(edit.addVert(lerp(a, b, (i + s) / (cuts + 1))));
    points.set(e, { from, verts });
  }
  /** Cut points along the half-edge at c, in its own direction. */
  const along = (c: number): number[] => {
    const p = points.get(topo.cornerEdge[c]);
    if (!p) return [];
    return p.from === m.corners[c] ? p.verts : p.verts.slice().reverse();
  };
  const loopEdges: [number, number][] = [];
  const done = new Set<number>();
  for (const { face, entry, exit } of crossings) {
    done.add(face);
    edit.removeFace(face);
    const v = m.corners, right = topo.next(entry), left = topo.next(exit);
    const P = [v[entry], ...along(entry), v[right]];
    const Q = [v[left], ...along(exit).slice().reverse(), v[exit]];
    for (let i = 0; i <= cuts; i++) {
      const loop = [P[i], P[i + 1]];
      if (i === cuts) loop.push(...along(right));
      loop.push(Q[i + 1], Q[i]);
      if (i === 0) loop.push(...along(left));
      edit.addFace(loop, m.faceMat[face], 1);
      if (i > 0) loopEdges.push([P[i], Q[i]]);
    }
  }
  // Faces that only touch the end of the strip gain the new vertices on that edge.
  for (const { edge: e } of edges) {
    for (const c of [topo.edgeA[e], topo.edgeB[e]]) {
      if (c === NONE) continue;
      const f = topo.cornerFace[c];
      if (done.has(f)) continue;
      done.add(f);
      edit.removeFace(f);
      const loop: number[] = [];
      for (let k = m.faceStart[f]; k < m.faceStart[f + 1]; k++) loop.push(m.corners[k], ...along(k));
      edit.addFace(loop, m.faceMat[f]);
    }
  }
  const r = edit.finish();
  return { mesh: r.mesh, edges: mapEdges(r, loopEdges) };
}
