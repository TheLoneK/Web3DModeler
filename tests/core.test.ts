import Module from 'manifold-3d';
import { beforeAll, describe, expect, it } from 'vitest';
import { runBoolean, runSlice } from '../src/core/boolean';
import { distance, PolyMesh, type Vec3 } from '../src/core/mesh';
import { bevelEdges } from '../src/core/ops/bevel';
import { bridge, connectVerts, fillHoles, fixNormals, flipFaces, joinMeshes, separate, splitEdges, subdivide, transformMesh } from '../src/core/ops/build';
import { maskFrom, regionLoops } from '../src/core/ops/common';
import { collapseEdges, deleteFaces, deleteFacesClosed, deleteVertsClean, dissolveEdges, dissolveFaces, mergeByDistance, mergeCoplanar, mergeVertsAtCenter } from '../src/core/ops/dissolve';
import { extrudeFaces, insetFaces } from '../src/core/ops/extrude';
import { loopCut } from '../src/core/ops/loopcut';
import { PRIMITIVES } from '../src/core/primitives';
import { decodeProject, encodeProject, read3MF, readOBJ, readSTL, write3MF, writeOBJ, writeSTL } from '../src/core/io';
import { unzipSync, strFromU8 } from 'fflate';

const make = (k: string, p: Record<string, number> = {}) =>
  PRIMITIVES[k].build({ ...Object.fromEntries(PRIMITIVES[k].params.map((q) => [q.key, q.value])), ...p });
const box = () => make('box', { x: 20, y: 20, z: 20 });

const findFaces = (m: PolyMesh, test: (n: Vec3, c: Vec3) => boolean) => {
  const mask = new Uint8Array(m.faceCount);
  for (let f = 0; f < m.faceCount; f++) if (test(m.faceNormal(f), m.faceCenter(f))) mask[f] = 1;
  return mask;
};
const up = (n: Vec3) => n[2] > 0.9;
const findEdges = (m: PolyMesh, test: (a: Vec3, b: Vec3) => boolean) => {
  const mask = new Uint8Array(m.topo.edgeCount);
  for (let e = 0; e < mask.length; e++) { const [a, b] = m.topo.edgeVerts(e); if (test(m.vert(a), m.vert(b))) mask[e] = 1; }
  return mask;
};
const near = (a: number, b: number) => Math.abs(a - b) < 1e-3;

/** A printable solid: closed, consistently wound, no repeated vertices in a face, no zero-size triangles. */
function expectSolid(m: PolyMesh, volume?: number) {
  expect(m.topo.borderCount, 'open edges').toBe(0);
  expect(m.topo.badEdges.length, 'bad edges').toBe(0);
  for (let f = 0; f < m.faceCount; f++) { const l = m.face(f); expect(new Set(l).size).toBe(l.length); }
  // Triangles must close up as well, because they are what gets exported.
  const t = PolyMesh.fromTriangles(m.pos, m.tris.index);
  expect(t.topo.closed, 'triangles closed').toBe(true);
  expect(m.pos.every(Number.isFinite)).toBe(true);
  if (volume !== undefined) expect(m.volume() / volume).toBeCloseTo(1, 3);
  else expect(m.volume()).toBeGreaterThan(0);
}
const euler = (m: PolyMesh) => m.vertexCount - m.topo.edgeCount + m.faceCount;

describe('primitives', () => {
  for (const k of Object.keys(PRIMITIVES)) it(`${k} is a closed solid resting on z = 0`, () => {
    const m = make(k);
    expectSolid(m);
    expect(m.bounds().min[2]).toBeCloseTo(0, 4);
    expect(euler(m)).toBe(k === 'torus' || k === 'tube' ? 0 : 2);
  });
  it('have the requested size', () => {
    expect(box().volume()).toBeCloseTo(8000, 2);
    const b = make('cylinder', { d: 12.5, h: 7.5 }).bounds();
    expect(b.max[0] - b.min[0]).toBeCloseTo(12.5, 4);
    expect(b.max[2]).toBeCloseTo(7.5, 4);
  });
});

describe('extrude', () => {
  it('adds and removes exact volume', () => {
    expectSolid(extrudeFaces(box(), findFaces(box(), up), 5).mesh, 20 * 20 * 25);
    expectSolid(extrudeFaces(box(), findFaces(box(), up), -5).mesh, 20 * 20 * 15);
  });
  it('separate islands go their own way', () => {
    const m = box();
    expectSolid(extrudeFaces(m, findFaces(m, (n) => Math.abs(n[2]) > 0.9), 5).mesh, 20 * 20 * 30);
  });
  it('individual faces', () => {
    const m = box(), r = extrudeFaces(m, new Uint8Array(6).fill(1), 5, 'individual');
    expect(r.faces!.length).toBe(6);
    expectSolid(r.mesh, 8000 + 6 * 2000);
  });
  it('along normals grows a whole solid evenly', () => {
    const r = extrudeFaces(box(), new Uint8Array(6).fill(1), 1, 'normals');
    expect(r.mesh.faceCount).toBe(6);
    const b = r.mesh.bounds();
    expect(b.max[0]).toBeCloseTo(11, 3);
    expect(b.min[2]).toBeCloseTo(-1, 3);
  });
  it('a loose sheet becomes a solid', () => {
    const sheet = PolyMesh.fromLists([[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]], [[0, 1, 2, 3]]);
    expectSolid(extrudeFaces(sheet, new Uint8Array([1]), 3).mesh, 300);
  });
});

describe('inset', () => {
  it('leaves a border of the exact width', () => {
    const m = box(), r = insetFaces(m, findFaces(m, up), 2.5);
    expectSolid(r.mesh, 8000);
    expect(r.mesh.faceAreaVector(r.faces![0])[2] / 2).toBeCloseTo(225, 2);
  });
  it('then extrude down makes a pocket', () => {
    const r = insetFaces(box(), findFaces(box(), up), 2);
    expectSolid(extrudeFaces(r.mesh, maskFrom(r.mesh.faceCount, r.faces!), -18).mesh, 8000 - 256 * 18);
  });
  it('a region over an edge, and faces one by one', () => {
    const m = box();
    expectSolid(insetFaces(m, findFaces(m, (n) => up(n) || n[0] > 0.9), 2).mesh, 8000);
    expectSolid(insetFaces(m, new Uint8Array(6).fill(1), 2, 0, true).mesh, 8000);
  });
  it('stops before edges cross', () => {
    const r = insetFaces(box(), findFaces(box(), up), 50);
    expect(r.note).toMatch(/stopped/);
    expectSolid(r.mesh, 8000);
  });
});

describe('loop cut', () => {
  it('goes all the way around a box', () => {
    const m = box(), e = findEdges(m, (a, b) => a[2] !== b[2]).indexOf(1);
    const r = loopCut(m, e, 1, 0);
    expect(r.mesh.faceCount).toBe(10);
    expect(r.edges!.length).toBe(4);
    expectSolid(r.mesh, 8000);
  });
  it('slides by an exact distance and makes several cuts', () => {
    const m = box(), e = findEdges(m, (a, b) => a[2] !== b[2]).indexOf(1);
    const z = new Set(Array.from(loopCut(m, e, 1, 3.5).mesh.pos).filter((_, i) => i % 3 === 2));
    expect([...z].some((v) => near(v, 13.5) || near(v, 6.5))).toBe(true);
    const r = loopCut(m, e, 4);
    expect(r.mesh.faceCount).toBe(2 + 4 * 5);
    expectSolid(r.mesh, 8000);
  });
  it('stops cleanly at n-gons', () => {
    const m = make('cylinder', { n: 16 }), e = findEdges(m, (a, b) => near(a[2], 0) && near(b[2], 0)).indexOf(1);
    const r = loopCut(m, e, 2);
    expectSolid(r.mesh, m.volume());
  });
});

describe('bevel', () => {
  const all = (m: PolyMesh) => new Uint8Array(m.topo.edgeCount).fill(1);
  for (const seg of [1, 2, 3, 4, 7]) {
    it(`one edge, ${seg} segments`, () => {
      const m = box(), one = maskFrom(12, [findEdges(m, (a, b) => near(a[2], 20) && near(b[2], 20)).indexOf(1)]);
      const r = bevelEdges(m, one, 4, seg);
      expectSolid(r.mesh);
      expect(euler(r.mesh)).toBe(2);
      // The strips are chords of a true 4 mm quarter circle.
      expect(8000 - r.mesh.volume()).toBeCloseTo((16 - seg * 8 * Math.sin(Math.PI / 2 / seg)) * 20, 1);
    });
    it(`top edges, ${seg} segments`, () => {
      const m = box();
      const r = bevelEdges(m, findEdges(m, (a, b) => near(a[2], 20) && near(b[2], 20)), 4, seg);
      expectSolid(r.mesh);
      expect(euler(r.mesh)).toBe(2);
    });
    it(`two edges meeting at a corner, ${seg} segments`, () => {
      const m = box();
      expectSolid(bevelEdges(m, findEdges(m, (a, b) => (near(a[0], 10) && near(b[0], 10) || near(a[1], 10) && near(b[1], 10)) && near(a[2], 20) && near(b[2], 20)), 3, seg).mesh);
    });
    it(`every edge of a box, ${seg} segments`, () => {
      const m = box(), r = bevelEdges(m, all(m), 4, seg);
      expectSolid(r.mesh);
      expect(euler(r.mesh)).toBe(2);
      const b = r.mesh.bounds();
      expect(b.max[0]).toBeCloseTo(10, 4);
      if (seg === 7) {
        // A box with 4 mm rounds: core + slabs + quarter cylinders + a sphere.
        const s = 12, w = 4, v = s ** 3 + 6 * s * s * w + 3 * Math.PI * w * w * s + (4 / 3) * Math.PI * w ** 3;
        expect(r.mesh.volume() / v).toBeGreaterThan(0.99);
        expect(r.mesh.volume() / v).toBeLessThan(1.001);
      }
    });
    it(`rim of a cylinder, ${seg} segments`, () => {
      const m = make('cylinder', { n: 24 });
      expectSolid(bevelEdges(m, findEdges(m, (a, b) => near(a[2], 20) && near(b[2], 20)), 2, seg).mesh);
    });
    it(`concave edge and part of an edge loop, ${seg} segments`, () => {
      const m0 = box(), inset = insetFaces(m0, findFaces(m0, up), 5);
      const m = extrudeFaces(inset.mesh, maskFrom(inset.mesh.faceCount, inset.faces!), 10).mesh;
      const inner = findEdges(m, (a, b) => near(a[2], 20) && near(b[2], 20) && Math.abs(a[0]) < 6 && Math.abs(b[0]) < 6);
      const r = bevelEdges(m, inner, 2, seg);
      expectSolid(r.mesh);
      expect(r.mesh.volume()).toBeGreaterThan(m.volume());
      const cut = loopCut(m0, findEdges(m0, (a, b) => a[0] !== b[0]).indexOf(1), 1).mesh;
      const half = maskFrom(cut.topo.edgeCount, [findEdges(cut, (a, b) => near(a[2], 20) && near(b[2], 20) && near(a[1], 10) && near(b[1], 10)).indexOf(1)]);
      expectSolid(bevelEdges(cut, half, 3, seg).mesh);
    });
    it(`dense corners, ${seg} segments`, () => {
      const m = subdivide(box(), new Uint8Array(6).fill(1)).mesh;
      expectSolid(bevelEdges(m, all(m), 1, seg).mesh);
      const s = make('sphere', { n: 12 });
      expectSolid(bevelEdges(s, all(s), 0.3, seg).mesh);
    });
  }
  it('stops before running into the next edge', () => {
    const m = box(), r = bevelEdges(m, all(m), 100, 3);
    expect(r.note).toMatch(/stopped/);
    expectSolid(r.mesh);
  });
});

describe('deleting', () => {
  it('a face leaves an opening, and Fill restores it', () => {
    const m = box(), r = deleteFaces(m, maskFrom(6, [1]));
    expect(r.mesh.topo.borderCount).toBe(4);
    expect(r.mesh.vertexCount).toBe(8);
    expectSolid(fillHoles(r.mesh).mesh, 8000);
  });
  it('deleting all faces around a vertex leaves no stray vertices', () => {
    const m = subdivide(box(), new Uint8Array(6).fill(1)).mesh;
    const r = deleteFaces(m, findFaces(m, up)).mesh;
    const used = new Set(r.corners);
    expect(used.size).toBe(r.vertexCount);
  });
  it('a boss can be removed without a trace of a hole', () => {
    const m0 = box(), inset = insetFaces(m0, findFaces(m0, up), 5);
    const e = extrudeFaces(inset.mesh, maskFrom(inset.mesh.faceCount, inset.faces!), 10).mesh;
    const r = deleteFacesClosed(e, findFaces(e, (_, c) => c[2] > 20.1));
    expectSolid(r.mesh, 8000);
  });
  it('a cube corner is cut off', () => {
    const m = box(), r = deleteVertsClean(m, [6]);
    expect(r.mesh.vertexCount).toBe(7);
    expect(r.mesh.faceCount).toBe(7);
    expectSolid(r.mesh, 8000 - (20 * 20 * 20) / 6);
  });
  it('vertices in flat areas and on ridges vanish without changing shape', () => {
    const m = subdivide(box(), new Uint8Array(6).fill(1)).mesh;
    const extra = Array.from({ length: m.vertexCount }, (_, i) => i).filter((v) => m.vert(v).filter((x, k) => near(Math.abs(k === 2 ? x - 10 : x), 10)).length < 3);
    const r = deleteVertsClean(m, extra);
    expect(r.mesh.vertexCount).toBe(8);
    expect(r.mesh.faceCount).toBe(6);
    expectSolid(r.mesh, 8000);
  });
  it('sphere vertices, one after another, stay closed', () => {
    const m = make('sphere', { n: 16 });
    const r = deleteVertsClean(m, Array.from({ length: 60 }, (_, i) => i));
    expectSolid(r.mesh);
    expect(r.mesh.vertexCount).toBeLessThanOrEqual(m.vertexCount - 55);
  });
  it('refuses to break a tetrahedron', () => {
    const t = make('cone', { n: 3 });
    expect(() => deleteVertsClean(t, [0])).toThrow(/hole/);
  });
  it('dissolving a loop cut restores the box', () => {
    const m = box(), c = loopCut(m, 0, 3), mask = new Uint8Array(c.mesh.topo.edgeCount);
    for (const [a, b] of c.edges!) mask[c.mesh.topo.findEdge(a, b)] = 1;
    const r = dissolveEdges(c.mesh, mask);
    expect(r.mesh.faceCount).toBe(6);
    expect(r.mesh.vertexCount).toBe(8);
    expectSolid(r.mesh, 8000);
  });
  it('dissolving faces and merging coplanar faces', () => {
    const m = subdivide(box(), new Uint8Array(6).fill(1)).mesh;
    expect(dissolveFaces(m, findFaces(m, up)).mesh.faceCount).toBe(24 - 3);
    const c = mergeCoplanar(PolyMesh.fromTriangles(m.pos, m.tris.index));
    expect(c.faceCount).toBe(6);
    expect(c.vertexCount).toBe(8);
    expectSolid(c, 8000);
  });
  it('a ring around a hole becomes simple faces, never one with a hole', () => {
    const t = make('tube', { n: 32 }), c = mergeCoplanar(t);
    expectSolid(c, t.volume());
    expect(c.faceCount).toBe(64 + 4);
  });
});

describe('merge and connect', () => {
  it('collapse and merge keep it closed', () => {
    const m = box();
    expectSolid(collapseEdges(m, maskFrom(12, [0])).mesh);
    expectSolid(mergeVertsAtCenter(m, [4, 5, 6, 7]).mesh, 8000 / 3);
  });
  it('by distance joins doubled vertices', () => {
    const a = box(), b = transformMesh(a, [1, 0, 0, 0, 1, 0, 0, 0, 1], [20, 0, 0]);
    const r = mergeByDistance(joinMeshes([a, b]), 0.01);
    expect(r.count).toBe(4);
  });
  it('split edges then connect them', () => {
    const m = box(), s = splitEdges(m, findEdges(m, (a, b) => near(a[2], 20) && near(b[2], 20) && near(a[0], b[0])));
    const r = connectVerts(s.mesh, maskFrom(s.mesh.vertexCount, s.verts!));
    expect(r.edges!.length).toBe(1);
    expect(r.mesh.faceCount).toBe(7);
    expectSolid(r.mesh, 8000);
  });
  it('bridging opposite faces cuts a tunnel', () => {
    const m = box(), i1 = insetFaces(m, findFaces(m, (n) => Math.abs(n[2]) > 0.9), 5);
    const r = bridge(i1.mesh, maskFrom(i1.mesh.faceCount, i1.faces!), null);
    expectSolid(r.mesh, 8000 - 100 * 20);
    expect(euler(r.mesh)).toBe(0);
  });
  it('bridging loops of different sizes', () => {
    const a = make('cylinder', { n: 24 }), b = transformMesh(make('cylinder', { n: 10 }), [1, 0, 0, 0, 1, 0, 0, 0, 1], [0, 0, 40]);
    const m = joinMeshes([a, b]);
    const r = bridge(m, findFaces(m, (n, c) => (up(n) && near(c[2], 20)) || (n[2] < -0.9 && near(c[2], 40))), null);
    expectSolid(r.mesh);
    expect(euler(r.mesh)).toBe(2);
  });
  it('subdivide part of a model, flat and smooth', () => {
    const m = box();
    expectSolid(subdivide(m, findFaces(m, up)).mesh, 8000);
    const s = subdivide(m, new Uint8Array(6).fill(1), true).mesh;
    expectSolid(s);
    expect(s.volume()).toBeLessThan(8000);
  });
  it('repairs flipped faces', () => {
    const m = flipFaces(make('sphere', { n: 16 }), maskFrom(10000, [1, 5, 9, 20]));
    expect(m.topo.closed).toBe(false);
    expectSolid(fixNormals(m).mesh);
    expectSolid(fixNormals(flipFaces(box())).mesh, 8000);
  });
  it('separate splits faces off', () => {
    const { rest, part } = separate(box(), maskFrom(6, [1]));
    expect([rest.faceCount, part.faceCount, part.vertexCount]).toEqual([5, 1, 4]);
  });
});

describe('boolean', () => {
  let wasm: Awaited<ReturnType<typeof Module>>;
  beforeAll(async () => { wasm = await Module(); wasm.setup(); });
  const at = (m: PolyMesh, t: Vec3) => transformMesh(m, [1, 0, 0, 0, 1, 0, 0, 0, 1], t);
  it('drills a hole, and rebuilds large faces', () => {
    const cyl = at(make('cylinder', { d: 10, h: 40, n: 32 }), [0, 0, -10]);
    const r = runBoolean(wasm, 'subtract', [box(), cyl], ['Box', 'Cylinder']);
    expectSolid(r, 8000 - cyl.volume() / 2);
    expect(euler(r)).toBe(0);
    expect(r.faceCount).toBeLessThan(6 + 32 + 6);
  });
  it('union and intersection', () => {
    const b = at(box(), [10, 10, 10]);
    expectSolid(runBoolean(wasm, 'union', [box(), b], ['A', 'B']), 16000 - 1000);
    const i = runBoolean(wasm, 'intersect', [box(), b], ['A', 'B']);
    expectSolid(i, 1000);
    expect(i.faceCount).toBe(6);
  });
  it('faces that touch exactly', () => {
    expectSolid(runBoolean(wasm, 'union', [box(), at(box(), [20, 0, 0])], ['A', 'B']), 16000);
    expectSolid(runBoolean(wasm, 'subtract', [box(), at(make('box', { x: 10, y: 10, z: 10 }), [0, 0, 10])], ['A', 'B']), 7000);
  });
  it('keeps materials on the faces they came from', () => {
    const red = box().withMaterials(new Uint16Array(6).fill(1)), blue = at(make('box', { x: 5, y: 5, z: 40 }), [0, 0, -5]).withMaterials(new Uint16Array(6).fill(2));
    const r = runBoolean(wasm, 'subtract', [red, blue], ['A', 'B']);
    for (let f = 0; f < r.faceCount; f++) expect(r.faceMat[f]).toBe(Math.abs(r.faceCenter(f)[0]) <= 2.6 && Math.abs(r.faceCenter(f)[1]) <= 2.6 && Math.abs(r.faceNormal(f)[2]) < 0.5 ? 2 : 1);
  });
  it('the result can be edited further', () => {
    const r = runBoolean(wasm, 'subtract', [box(), at(make('cylinder', { d: 10, h: 40, n: 32 }), [0, 0, -10])], ['A', 'B']);
    const rim = findEdges(r, (a, b) => near(a[2], 20) && near(b[2], 20) && near(Math.hypot(a[0], a[1]), 5) && near(Math.hypot(b[0], b[1]), 5) && distance(a, b) < 1.1);
    expect(rim.filter(Boolean).length).toBe(32);
    const b = bevelEdges(r, rim, 1, 3);
    expect(b.note, 'the full width fits').toBeUndefined();
    expectSolid(b.mesh);
  });
  it('names the model that isn\'t closed', () => {
    expect(() => runBoolean(wasm, 'union', [box(), deleteFaces(box(), maskFrom(6, [0])).mesh], ['A', 'Lid'])).toThrow(/"Lid" isn't a closed solid \(4 open edges\)/);
  });
  it('slices in two', () => {
    const [a, b] = runSlice(wasm, box(), 'A', [0, 0, 1], 5);
    expectSolid(a, 6000);
    expectSolid(b, 2000);
  });
});

describe('files', () => {
  const mats = [{ id: 0, name: 'Default', color: '#cccccc', roughness: 0.6 }, { id: 3, name: 'Red & "hot"', color: '#ff0000', roughness: 0.4 }];
  const mixed = () => box().withMaterials(new Uint16Array([0, 3, 0, 0, 0, 0]));
  it('STL round trip restores flat faces', () => {
    const m = readSTL(writeSTL([{ name: 'a', mesh: box() }]));
    expect([m.faceCount, m.vertexCount]).toEqual([6, 8]);
    expectSolid(m, 8000);
  });
  it('OBJ round trip keeps polygons', () => {
    const z = unzipSync(writeOBJ([{ name: 'a', mesh: mixed() }, { name: 'b', mesh: make('cylinder') }], mats));
    const r = readOBJ(strFromU8(z['model.obj']));
    expect(r.map((o) => [o.name, o.mesh.faceCount])).toEqual([['a', 6], ['b', 66]]);
    expect(strFromU8(z['model.mtl'])).toContain('Kd 1.0000 0.0000 0.0000');
  });
  it('3MF keeps units, models and face colors', () => {
    const data = write3MF([{ name: 'a<b', mesh: mixed() }, { name: 'c', mesh: make('tube') }], mats);
    const model = strFromU8(unzipSync(data)['3D/3dmodel.model']);
    expect(model).toContain('unit="millimeter"');
    expect(model.match(/pid="1" p1="1"/g)!.length).toBe(2);
    expect(model).toContain('displaycolor="#FF0000"');
    const r = read3MF(data);
    expect(r.length).toBe(2);
    expectSolid(r[0].mesh, 8000);
  });
  it('projects round trip', () => {
    const p = { layers: [{ id: 1, name: 'L', visible: true, locked: false }], materials: mats, models: [
      { id: 1, name: 'Ünï', layer: 1, visible: true, locked: false, mesh: mixed(), pos: [1, 2, 3] as Vec3, quat: [0, 0, 0, 1] as [number, number, number, number] },
      { id: 2, name: 'x', layer: 1, visible: false, locked: true, mesh: make('wedge'), pos: [0, 0, 0] as Vec3, quat: [0, 0, 0, 1] as [number, number, number, number] },
    ] };
    const q = decodeProject(encodeProject(p));
    expect(q.models.map((m) => [m.name, m.visible, Array.from(m.mesh.corners), Array.from(m.mesh.faceMat)])).toEqual(p.models.map((m) => [m.name, m.visible, Array.from(m.mesh.corners), Array.from(m.mesh.faceMat)]));
    expect(() => decodeProject(new Uint8Array(20))).toThrow(/project file/);
  });
});

it('region loops of a tube wall', () => {
  const m = make('tube', { n: 8 });
  const loops = regionLoops(m, findFaces(m, up));
  expect(loops.map((l) => l.length)).toEqual([8, 8]);
});
