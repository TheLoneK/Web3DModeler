import type { Manifold as ManifoldT, ManifoldToplevel } from 'manifold-3d';
import { mergeCoplanar } from './ops/dissolve';
import { PolyMesh } from './mesh';

export type BooleanOp = 'union' | 'subtract' | 'intersect';

/** Above this many triangles, results stay triangulated rather than being rebuilt into larger faces. */
const REBUILD_LIMIT = 1_500_000;

/** Combine closed meshes that share one coordinate space. The first is what others are subtracted from. */
export function runBoolean(wasm: ManifoldToplevel, op: BooleanOp, meshes: PolyMesh[], names: string[]): PolyMesh {
  const { list, table, dispose } = load(wasm, meshes, names);
  try {
    const { Manifold } = wasm;
    const out = op === 'union' ? Manifold.union(list) : op === 'subtract' ? Manifold.difference(list) : Manifold.intersection(list);
    try { return unload(out, table); } finally { out.delete(); }
  } finally { dispose(); }
}

/** Cut a closed mesh in two along the plane `normal · p = offset`. Either half may be empty. */
export function runSlice(wasm: ManifoldToplevel, mesh: PolyMesh, name: string, normal: [number, number, number], offset: number): [PolyMesh, PolyMesh] {
  const { list, table, dispose } = load(wasm, [mesh], [name]);
  try {
    const [a, b] = list[0].splitByPlane(normal, offset);
    try { return [unload(a, table), unload(b, table)]; } finally { a.delete(); b.delete(); }
  } finally { dispose(); }
}

function load(wasm: ManifoldToplevel, meshes: PolyMesh[], names: string[]) {
  const list: ManifoldT[] = [], table: number[] = [];
  const dispose = () => list.forEach((m) => m.delete());
  try {
    meshes.forEach((m, i) => {
      const topo = m.topo;
      if (!m.faceCount) throw new Error(`"${names[i]}" is empty.`);
      if (!topo.closed) {
        const what = topo.borderCount ? `${topo.borderCount} open ${topo.borderCount === 1 ? 'edge' : 'edges'}` : `${topo.badEdges.length} badly joined edges`;
        throw new Error(`"${names[i]}" isn't a closed solid (${what}). Use Fill openings or Fix normals first.`);
      }
      // Number faces across all inputs so each output triangle can be traced back.
      const base = table.length, faceID = new Uint32Array(m.tris.face.length);
      for (let f = 0; f < m.faceCount; f++) table.push(m.faceMat[f]);
      for (let t = 0; t < faceID.length; t++) faceID[t] = m.tris.face[t] + base;
      const man = new wasm.Manifold(new wasm.Mesh({ numProp: 3, vertProperties: m.pos, triVerts: m.tris.index, faceID }));
      list.push(man);
      const status = man.status();
      if (status !== 'NoError') throw new Error(`"${names[i]}" can't be used in a boolean (${status}).`);
    });
  } catch (e) { dispose(); throw e; }
  return { list, table, dispose };
}

function unload(man: ManifoldT, table: number[]): PolyMesh {
  const out = man.getMesh();
  const nt = out.triVerts.length / 3;
  if (!nt) return PolyMesh.empty();
  const nv = out.vertProperties.length / out.numProp;
  const target = new Uint32Array(nv);
  for (let i = 0; i < nv; i++) target[i] = i;
  for (let i = 0; i < out.mergeFromVert.length; i++) target[out.mergeFromVert[i]] = out.mergeToVert[i];
  const remap = new Int32Array(nv).fill(-1), pos: number[] = [];
  let n = 0;
  const tris = new Uint32Array(out.triVerts.length);
  for (let i = 0; i < tris.length; i++) {
    let v = out.triVerts[i];
    while (target[v] !== v) v = target[v];
    if (remap[v] < 0) {
      remap[v] = n++;
      const o = v * out.numProp;
      pos.push(out.vertProperties[o], out.vertProperties[o + 1], out.vertProperties[o + 2]);
    }
    tris[i] = remap[v];
  }
  const mats = new Uint16Array(nt);
  for (let t = 0; t < nt; t++) mats[t] = table[out.faceID[t]] ?? 0;
  const mesh = PolyMesh.fromTriangles(new Float32Array(pos), tris, mats);
  return nt > REBUILD_LIMIT ? mesh : mergeCoplanar(mesh, 0.5, out.faceID);
}
