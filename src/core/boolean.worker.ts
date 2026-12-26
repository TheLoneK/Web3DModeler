import Module, { type ManifoldToplevel } from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import { runBoolean, runSlice, type BooleanOp } from './boolean';
import { PolyMesh } from './mesh';

export interface RawMesh { pos: Float32Array; faceStart: Uint32Array; corners: Uint32Array; faceMat: Uint16Array }
export type Job = { id: number; meshes: RawMesh[]; names: string[] } & (
  | { kind: 'boolean'; op: BooleanOp }
  | { kind: 'slice'; normal: [number, number, number]; offset: number });
export type Reply = { id: number; meshes: RawMesh[] } | { id: number; error: string };

let ready: Promise<ManifoldToplevel> | undefined;
const load = () => (ready ??= Module({ locateFile: () => wasmUrl }).then((w) => { w.setup(); return w; }));

self.onmessage = async (ev: MessageEvent<Job>) => {
  const job = ev.data;
  let reply: Reply;
  try {
    const wasm = await load();
    const meshes = job.meshes.map((m) => new PolyMesh(m.pos, m.faceStart, m.corners, m.faceMat));
    const out = job.kind === 'boolean' ? [runBoolean(wasm, job.op, meshes, job.names)] : runSlice(wasm, meshes[0], job.names[0], job.normal, job.offset);
    reply = { id: job.id, meshes: out.map(({ pos, faceStart, corners, faceMat }) => ({ pos, faceStart, corners, faceMat })) };
  } catch (e) {
    reply = { id: job.id, error: e instanceof Error ? e.message : String(e) };
  }
  self.postMessage(reply);
};
