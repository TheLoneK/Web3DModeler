import { PolyMesh } from './mesh';

export interface ParamSpec {
  key: string;
  label: string;
  value: number;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  unit?: string;
}
type Params = Record<string, number>;
export interface Primitive { name: string; params: ParamSpec[]; build: (p: Params) => PolyMesh }

const mm = (key: string, label: string, value: number, min = 0.01): ParamSpec => ({ key, label, value, min, step: 0.5, unit: 'mm' });
const count = (key: string, label: string, value: number, min: number, max: number): ParamSpec => ({ key, label, value, min, max, step: 1, integer: true });

const circle = (r: number, n: number, z: number) =>
  Array.from({ length: n }, (_, i) => [r * Math.cos((2 * Math.PI * i) / n), r * Math.sin((2 * Math.PI * i) / n), z]);
const seq = (n: number, from = 0) => Array.from({ length: n }, (_, i) => from + i);

/** Every primitive is a closed solid standing on z = 0, except that spheres and tori also rest on it. */
export const PRIMITIVES: Record<string, Primitive> = {
  box: {
    name: 'Box',
    params: [mm('x', 'Width (X)', 20), mm('y', 'Depth (Y)', 20), mm('z', 'Height (Z)', 20)],
    build: ({ x, y, z }) => {
      const a = x / 2, b = y / 2;
      return PolyMesh.fromLists(
        [[-a, -b, 0], [a, -b, 0], [a, b, 0], [-a, b, 0], [-a, -b, z], [a, -b, z], [a, b, z], [-a, b, z]],
        [[3, 2, 1, 0], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]],
      );
    },
  },
  cylinder: {
    name: 'Cylinder',
    params: [mm('d', 'Diameter', 20), mm('h', 'Height', 20), count('n', 'Sides', 64, 3, 1024)],
    build: ({ d, h, n }) => frustum(d / 2, d / 2, h, n),
  },
  cone: {
    name: 'Cone',
    params: [mm('d1', 'Bottom diameter', 20), mm('d2', 'Top diameter', 0, 0), mm('h', 'Height', 20), count('n', 'Sides', 64, 3, 1024)],
    build: ({ d1, d2, h, n }) => frustum(d1 / 2, d2 / 2, h, n),
  },
  sphere: {
    name: 'Sphere',
    params: [mm('d', 'Diameter', 20), count('n', 'Segments', 48, 4, 1024)],
    build: ({ d, n }) => {
      const r = d / 2, rows = Math.max(2, Math.round(n / 2)), v: number[][] = [[0, 0, 0]], f: number[][] = [];
      for (let i = 1; i < rows; i++) { const a = (Math.PI * i) / rows; v.push(...circle(r * Math.sin(a), n, r - r * Math.cos(a))); }
      v.push([0, 0, d]);
      const top = v.length - 1, at = (i: number, j: number) => 1 + (i - 1) * n + (j % n);
      for (let j = 0; j < n; j++) {
        f.push([0, at(1, j + 1), at(1, j)]);
        for (let i = 1; i < rows - 1; i++) f.push([at(i, j), at(i, j + 1), at(i + 1, j + 1), at(i + 1, j)]);
        f.push([at(rows - 1, j), at(rows - 1, j + 1), top]);
      }
      return PolyMesh.fromLists(v, f);
    },
  },
  torus: {
    name: 'Torus',
    params: [mm('d', 'Outer diameter', 30), mm('t', 'Thickness', 6), count('n', 'Segments', 64, 3, 1024), count('m', 'Tube sides', 24, 3, 512)],
    build: ({ d, t, n, m }) => {
      const r = Math.min(t, d * 0.499) / 2, R = d / 2 - r, v: number[][] = [], f: number[][] = [];
      for (let i = 0; i < m; i++) { const a = (2 * Math.PI * i) / m; v.push(...circle(R + r * Math.cos(a), n, r + r * Math.sin(a))); }
      for (let i = 0; i < m; i++) for (let j = 0; j < n; j++) {
        const k = (i + 1) % m, l = (j + 1) % n;
        f.push([i * n + j, i * n + l, k * n + l, k * n + j]);
      }
      return PolyMesh.fromLists(v, f);
    },
  },
  tube: {
    name: 'Tube',
    params: [mm('d', 'Outer diameter', 20), mm('i', 'Inner diameter', 14), mm('h', 'Height', 20), count('n', 'Sides', 64, 3, 1024)],
    build: ({ d, i, h, n }) => {
      const r = d / 2, q = Math.min(i / 2, r * 0.999);
      const v = [...circle(r, n, 0), ...circle(r, n, h), ...circle(q, n, h), ...circle(q, n, 0)], f: number[][] = [];
      for (let k = 0; k < 4; k++) for (let j = 0; j < n; j++) {
        const a = k * n, b = ((k + 1) % 4) * n, l = (j + 1) % n;
        f.push([a + j, a + l, b + l, b + j]);
      }
      return PolyMesh.fromLists(v, f);
    },
  },
  wedge: {
    name: 'Wedge',
    params: [mm('x', 'Width (X)', 20), mm('y', 'Depth (Y)', 20), mm('z', 'Height (Z)', 20)],
    build: ({ x, y, z }) => {
      const a = x / 2, b = y / 2;
      return PolyMesh.fromLists(
        [[-a, -b, 0], [a, -b, 0], [a, b, 0], [-a, b, 0], [-a, b, z], [a, b, z]],
        [[3, 2, 1, 0], [0, 1, 5, 4], [2, 3, 4, 5], [1, 2, 5], [3, 0, 4]],
      );
    },
  },
};

function frustum(r1: number, r2: number, h: number, n: number): PolyMesh {
  if (r2 < 1e-6) {
    const f = seq(n).map((i) => [i, (i + 1) % n, n]);
    return PolyMesh.fromLists([...circle(r1, n, 0), [0, 0, h]], [seq(n).reverse(), ...f]);
  }
  const f = seq(n).map((i) => [i, (i + 1) % n, n + ((i + 1) % n), n + i]);
  return PolyMesh.fromLists([...circle(r1, n, 0), ...circle(r2, n, h)], [seq(n).reverse(), seq(n, n), ...f]);
}
