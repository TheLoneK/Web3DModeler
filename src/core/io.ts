import { strFromU8, strToU8, Unzip, UnzipInflate, Zip, ZipDeflate, zipSync } from 'fflate';
import { PolyMesh } from './mesh';
import { mergeCoplanar } from './ops/dissolve';

export interface Material { id: number; name: string; color: string; roughness: number }
/** A model ready to export: positions already in world space. */
export interface ExportItem { name: string; mesh: PolyMesh }

/* ---------- STL ---------- */

export function writeSTL(items: ExportItem[]): Uint8Array<ArrayBuffer> {
  const total = items.reduce((s, i) => s + i.mesh.triangleCount, 0);
  const buf = new ArrayBuffer(84 + total * 50), dv = new DataView(buf);
  new Uint8Array(buf).set(strToU8('Binary STL, millimeters'));
  dv.setUint32(80, total, true);
  let o = 84;
  for (const { mesh } of items) {
    const p = mesh.pos, t = mesh.tris.index;
    for (let i = 0; i < t.length; i += 3) {
      const a = t[i] * 3, b = t[i + 1] * 3, c = t[i + 2] * 3;
      const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
      const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
      const x = uy * vz - uz * vy, y = uz * vx - ux * vz, z = ux * vy - uy * vx, l = Math.hypot(x, y, z) || 1;
      dv.setFloat32(o, x / l, true); dv.setFloat32(o + 4, y / l, true); dv.setFloat32(o + 8, z / l, true);
      o += 12;
      for (const v of [a, b, c]) {
        dv.setFloat32(o, p[v], true); dv.setFloat32(o + 4, p[v + 1], true); dv.setFloat32(o + 8, p[v + 2], true);
        o += 12;
      }
      o += 2;
    }
  }
  return new Uint8Array(buf);
}

export function readSTL(data: Uint8Array): PolyMesh {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = data.length >= 84 ? dv.getUint32(80, true) : 0;
  let soup: Float32Array;
  if (data.length >= 84 && 84 + n * 50 === data.length) {
    soup = new Float32Array(n * 9);
    for (let i = 0; i < n; i++) for (let k = 0; k < 9; k++) soup[i * 9 + k] = dv.getFloat32(84 + i * 50 + 12 + k * 4, true);
  } else {
    const out: number[] = [], re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g, text = strFromU8(data);
    for (let m; (m = re.exec(text));) out.push(+m[1], +m[2], +m[3]);
    if (!out.length || out.length % 9 || out.some(Number.isNaN)) throw new Error('This file isn\'t a readable STL.');
    soup = new Float32Array(out);
  }
  return weldSoup(soup);
}

/** Turn loose triangles into a connected mesh by joining identical positions. */
export function weldSoup(soup: Float32Array): PolyMesh {
  const n = soup.length / 3;
  let size = 1;
  while (size < n * 2) size *= 2;
  const table = new Int32Array(size).fill(-1), bits = new Int32Array(soup.buffer, soup.byteOffset, soup.length);
  const pos = new Float32Array(soup.length), tris = new Uint32Array(n);
  let nv = 0;
  for (let i = 0; i < soup.length; i++) if (soup[i] === 0) soup[i] = 0; // -0 and 0 are the same place
  for (let i = 0; i < n; i++) {
    const o = i * 3, x = bits[o], y = bits[o + 1], z = bits[o + 2];
    let h = Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791);
    h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
    h = (h ^ (h >>> 13)) & (size - 1);
    for (;;) {
      const v = table[h];
      if (v < 0) {
        table[h] = nv;
        pos[nv * 3] = soup[o]; pos[nv * 3 + 1] = soup[o + 1]; pos[nv * 3 + 2] = soup[o + 2];
        tris[i] = nv++;
        break;
      }
      if (pos[v * 3] === soup[o] && pos[v * 3 + 1] === soup[o + 1] && pos[v * 3 + 2] === soup[o + 2]) { tris[i] = v; break; }
      h = (h + 1) & (size - 1);
    }
  }
  let k = 0;
  for (let i = 0; i < n; i += 3) {
    const a = tris[i], b = tris[i + 1], c = tris[i + 2];
    if (a === b || b === c || a === c) continue;
    tris[k++] = a; tris[k++] = b; tris[k++] = c;
  }
  const mesh = PolyMesh.fromTriangles(pos.slice(0, nv * 3), tris.slice(0, k));
  // Bring back flat faces, so that imported parts can be edited by face.
  return k / 3 <= 1_000_000 ? mergeCoplanar(mesh, 0.05) : mesh;
}

/* ---------- OBJ ---------- */

/** Reads geometry only. OBJ is taken as is: millimeters, Z up. */
export function readOBJ(text: string): { name: string; mesh: PolyMesh }[] {
  const verts: number[] = [], groups: { name: string; faces: number[][] }[] = [{ name: 'Imported', faces: [] }];
  for (const line of text.split('\n')) {
    const p = line.trim().split(/\s+/);
    if (p[0] === 'v') verts.push(+p[1], +p[2], +p[3]);
    else if (p[0] === 'o') groups.push({ name: p.slice(1).join(' ') || 'Imported', faces: [] });
    else if (p[0] === 'f') {
      const nv = verts.length / 3;
      const loop = p.slice(1).map((s) => { const i = parseInt(s, 10); return i < 0 ? nv + i : i - 1; });
      if (loop.some((v) => !(v >= 0 && v < nv))) throw new Error('This OBJ refers to vertices that aren\'t in the file.');
      if (loop.length >= 3 && new Set(loop).size === loop.length) groups[groups.length - 1].faces.push(loop);
    }
  }
  const out = groups.filter((g) => g.faces.length).map((g) => {
    const map = new Map<number, number>(), pos: number[] = [];
    const faces = g.faces.map((f) => f.map((v) => {
      let i = map.get(v);
      if (i === undefined) { map.set(v, (i = map.size)); pos.push(verts[v * 3], verts[v * 3 + 1], verts[v * 3 + 2]); }
      return i;
    }));
    return { name: g.name, mesh: PolyMesh.fromFaces(new Float32Array(pos), faces) };
  });
  if (!out.length) throw new Error('This OBJ has no faces.');
  return out;
}

/** OBJ and its MTL color file, zipped together. */
export function writeOBJ(items: ExportItem[], mats: Material[]): Uint8Array<ArrayBuffer> {
  const mtl = mats.map((m) => {
    const c = parseInt(m.color.slice(1), 16);
    return `newmtl ${objName(m)}\nKd ${[c >> 16, (c >> 8) & 255, c & 255].map((v) => (v / 255).toFixed(4)).join(' ')}\nPr ${m.roughness.toFixed(2)}\n`;
  }).join('\n');
  const chunks: Uint8Array[] = [];
  let part: string[] = ['# millimeters, Z up\nmtllib model.mtl\n'];
  const flush = (force = false) => { if (force || part.length > 20000) { chunks.push(strToU8(part.join(''))); part = []; } };
  const names = new Map(mats.map((m) => [m.id, objName(m)]));
  let base = 1;
  for (const { name, mesh } of items) {
    part.push(`o ${name}\n`);
    for (let v = 0; v < mesh.vertexCount; v++) { const [x, y, z] = mesh.vert(v); part.push(`v ${num(x)} ${num(y)} ${num(z)}\n`); flush(); }
    const order = Array.from({ length: mesh.faceCount }, (_, i) => i).sort((a, b) => mesh.faceMat[a] - mesh.faceMat[b]);
    let cur = -1;
    for (const f of order) {
      if (mesh.faceMat[f] !== cur) { cur = mesh.faceMat[f]; part.push(`usemtl ${names.get(cur) ?? names.values().next().value}\n`); }
      part.push(`f ${mesh.face(f).map((v) => v + base).join(' ')}\n`);
      flush();
    }
    base += mesh.vertexCount;
  }
  flush(true);
  return zipSync({ 'model.obj': concat(chunks), 'model.mtl': strToU8(mtl) }, { level: 4 }) as Uint8Array<ArrayBuffer>;
}

const objName = (m: Material) => `${m.name.replace(/\s+/g, '_')}_${m.id}`;
const num = (x: number) => String(Math.round(x * 1e5) / 1e5);

/* ---------- 3MF ---------- */

/** 3MF keeps units, separate models and a color for each face. */
export function write3MF(items: ExportItem[], mats: Material[]): Uint8Array<ArrayBuffer> {
  const out: Uint8Array[] = [];
  const zip = new Zip((err, data) => { if (err) throw err; out.push(data); });
  const file = (name: string, text: string) => { const f = new ZipDeflate(name, { level: 4 }); zip.add(f); f.push(strToU8(text), true); };
  file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>');
  file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>');
  const model = new ZipDeflate('3D/3dmodel.model', { level: 4 });
  zip.add(model);
  let part: string[] = [];
  const put = (s: string) => { part.push(s); if (part.length > 20000) { model.push(strToU8(part.join(''))); part = []; } };
  put('<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n<resources>\n<basematerials id="1">');
  for (const m of mats) put(`<base name="${xml(m.name)}" displaycolor="${m.color.toUpperCase()}"/>`);
  put('</basematerials>\n');
  const slot = new Map(mats.map((m, i) => [m.id, i]));
  items.forEach(({ name, mesh }, i) => {
    const uses = new Map<number, number>();
    for (const q of mesh.faceMat) uses.set(q, (uses.get(q) ?? 0) + 1);
    const main = slot.get([...uses].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 0) ?? 0;
    put(`<object id="${i + 2}" type="model" name="${xml(name)}" pid="1" pindex="${main}"><mesh><vertices>\n`);
    for (let v = 0; v < mesh.vertexCount; v++) { const [x, y, z] = mesh.vert(v); put(`<vertex x="${num(x)}" y="${num(y)}" z="${num(z)}"/>`); }
    put('</vertices><triangles>\n');
    const { index, face } = mesh.tris;
    for (let t = 0; t < face.length; t++) {
      const s = slot.get(mesh.faceMat[face[t]]) ?? 0;
      put(`<triangle v1="${index[t * 3]}" v2="${index[t * 3 + 1]}" v3="${index[t * 3 + 2]}"${s === main ? '' : ` pid="1" p1="${s}"`}/>`);
    }
    put('</triangles></mesh></object>\n');
  });
  put('</resources>\n<build>');
  items.forEach((_, i) => put(`<item objectid="${i + 2}"/>`));
  put('</build>\n</model>');
  model.push(strToU8(part.join('')), true);
  zip.end();
  return concat(out);
}

const xml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export function concat(list: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(list.reduce((s, a) => s + a.length, 0));
  let o = 0;
  for (const a of list) { out.set(a, o); o += a.length; }
  return out;
}

/* ---------- Project files ---------- */

export interface ProjectLayer { id: number; name: string; visible: boolean; locked: boolean }
export interface ProjectModel {
  id: number; name: string; layer: number; visible: boolean; locked: boolean;
  mesh: PolyMesh; pos: [number, number, number]; quat: [number, number, number, number];
}
export interface Project { layers: ProjectLayer[]; models: ProjectModel[]; materials: Material[] }

const MAGIC = 'W3DM';

/** A short JSON header followed by the raw mesh arrays. */
export function encodeProject(p: Project): Uint8Array<ArrayBuffer> {
  const blobs: Uint8Array[] = [];
  const models = p.models.map(({ mesh, ...rest }) => {
    const arrays = [mesh.pos, mesh.faceStart, mesh.corners, mesh.faceMat];
    // Pad so that every array starts on a 4-byte boundary.
    for (const a of arrays) { blobs.push(new Uint8Array(a.buffer, a.byteOffset, a.byteLength)); if (a.byteLength % 4) blobs.push(new Uint8Array(2)); }
    return { ...rest, sizes: arrays.map((a) => a.length) };
  });
  let head = JSON.stringify({ version: 1, layers: p.layers, materials: p.materials, models });
  let bytes = strToU8(head);
  while ((bytes.length + 8) % 4) { head += ' '; bytes = strToU8(head); }
  const size = new Uint8Array(4);
  new DataView(size.buffer).setUint32(0, bytes.length, true);
  return concat([strToU8(MAGIC), size, bytes, ...blobs]);
}

export function decodeProject(data: Uint8Array): Project {
  if (data.length < 8 || strFromU8(data.subarray(0, 4)) !== MAGIC) throw new Error('This isn\'t a project file from this modeler.');
  const buf = data.slice().buffer, n = new DataView(buf).getUint32(4, true);
  const head = JSON.parse(strFromU8(new Uint8Array(buf, 8, n)));
  if (head.version !== 1) throw new Error('This project was saved by a newer version of the modeler.');
  let o = 8 + n;
  const models: ProjectModel[] = head.models.map(({ sizes, ...rest }: { sizes: number[] } & Omit<ProjectModel, 'mesh'>) => {
    const take = (len: number, bytes: number) => { const at = o; o += Math.ceil((len * bytes) / 4) * 4; if (o > buf.byteLength) throw new Error('This project file is cut short.'); return at; };
    const pos = new Float32Array(buf, take(sizes[0], 4), sizes[0]).slice();
    const start = new Uint32Array(buf, take(sizes[1], 4), sizes[1]).slice();
    const corners = new Uint32Array(buf, take(sizes[2], 4), sizes[2]).slice();
    const mat = new Uint16Array(buf, take(sizes[3], 2), sizes[3]).slice();
    return { ...rest, mesh: new PolyMesh(pos, start, corners, mat) };
  });
  return { layers: head.layers, materials: head.materials, models };
}

/** Reads the geometry of a 3MF, one entry for each object. */
export function read3MF(data: Uint8Array): { name: string; mesh: PolyMesh }[] {
  let xmlText = '';
  const chunks: Uint8Array[] = [];
  const un = new Unzip((f) => {
    if (!/\.model$/i.test(f.name)) return;
    f.ondata = (err, d) => { if (err) throw err; chunks.push(d); };
    f.start();
  });
  un.register(UnzipInflate);
  un.push(data, true);
  xmlText = strFromU8(concat(chunks));
  const unit = /<model[^>]*\sunit="(\w+)"/.exec(xmlText)?.[1] ?? 'millimeter';
  const k = ({ micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 } as Record<string, number>)[unit] ?? 1;
  const out: { name: string; mesh: PolyMesh }[] = [];
  const attr = (s: string, a: string) => +(new RegExp(`\\s${a}="([^"]+)"`).exec(s)?.[1] ?? NaN);
  for (const m of xmlText.matchAll(/<object\b([^>]*)>([\s\S]*?)<\/object>/g)) {
    const pos: number[] = [], tris: number[] = [];
    for (const v of m[2].matchAll(/<vertex\b[^>]*>/g)) pos.push(attr(v[0], 'x') * k, attr(v[0], 'y') * k, attr(v[0], 'z') * k);
    for (const t of m[2].matchAll(/<triangle\b[^>]*>/g)) tris.push(attr(t[0], 'v1'), attr(t[0], 'v2'), attr(t[0], 'v3'));
    if (!tris.length) continue;
    const mesh = PolyMesh.fromTriangles(new Float32Array(pos), new Uint32Array(tris));
    out.push({ name: /\sname="([^"]*)"/.exec(m[1])?.[1] || 'Imported', mesh: tris.length / 3 <= 1_000_000 ? mergeCoplanar(mesh, 0.05) : mesh });
  }
  if (!out.length) throw new Error('This 3MF has no models in it.');
  return out;
}
