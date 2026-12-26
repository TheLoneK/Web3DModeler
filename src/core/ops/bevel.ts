import {
  add, addScaled, cross, dot, length, lerp, MeshEdit, NONE, normalize, scale, sub, type PolyMesh, type Vec3,
} from '../mesh';
import { OpError, taggedFaces, type Mask, type OpResult } from './common';

/** A new vertex at `v + k * width`. */
interface Pt { v: number; k: Vec3; id: number }

/**
 * Bevel edges with `segments` strips each (1 = chamfer, more = rounded).
 *
 * Every corner of the faces around a beveled vertex is replaced by one or two
 * points that slide away from the beveled edges. Strips join the points across
 * each edge, and a patch closes the gap where three or more strips meet.
 */
export function bevelEdges(m: PolyMesh, edgeMask: Mask, width: number, segments = 1): OpResult {
  const topo = m.topo;
  const selected = edgeMask.slice();
  let any = false;
  for (let e = 0; e < selected.length; e++) {
    if (!selected[e]) continue;
    if (topo.isBorder(e)) selected[e] = 0; else any = true;
  }
  for (const e of topo.badEdges) selected[e] = 0;
  if (!any) throw new OpError('Select one or more edges to bevel. Open border edges can\'t be beveled.');
  segments = Math.max(1, Math.round(segments));

  const verts = new Set<number>();
  for (let e = 0; e < selected.length; e++) if (selected[e]) for (const v of topo.edgeVerts(e)) verts.add(v);

  const P = (v: number) => m.vert(v);
  const outDir = (c: number): Vec3 => normalize(sub(P(m.corners[topo.next(c)]), P(m.corners[c])));
  const isSel = (c: number) => selected[topo.cornerEdge[c]] === 1;

  /** Replacement points for each corner, in the order the face visits them. */
  const repl = new Map<number, Pt[]>();
  interface FanInfo { v: number; corners: number[]; closed: boolean; slides: (Pt | null)[]; selCount: number }
  const fans: FanInfo[] = [];

  for (const v of verts) {
    for (const { corners, closed } of topo.fans(v)) {
      const n = corners.length, ne = closed ? n : n + 1;
      // Edge i leaves v at the clockwise side of corner i.
      const edgeSel: boolean[] = [], edgeDir: Vec3[] = [];
      for (let i = 0; i < ne; i++) {
        if (i < n) { edgeSel.push(isSel(corners[i])); edgeDir.push(outDir(corners[i])); }
        else {
          const p = topo.prev(corners[n - 1]);
          edgeSel.push(isSel(p));
          edgeDir.push(scale(outDir(p), -1));
        }
      }
      const selCount = edgeSel.filter(Boolean).length;
      if (!selCount) continue;
      const E = (i: number) => (closed ? (i + ne) % ne : i);
      const valid = (i: number) => closed || (i >= 0 && i < ne);
      const slides: (Pt | null)[] = [];
      for (let i = 0; i < ne; i++) {
        if (edgeSel[i]) { slides.push(null); continue; }
        // Slide far enough that the point is `width` away from the neighbouring beveled edge.
        let sum = 0, cnt = 0;
        for (const j of [i - 1, i + 1]) {
          if (!valid(j) || !edgeSel[E(j)]) continue;
          const s = length(cross(edgeDir[i], edgeDir[E(j)]));
          sum += 1 / Math.max(s, 0.25);
          cnt++;
        }
        slides.push({ v, k: scale(edgeDir[i], cnt ? sum / cnt : 1), id: -1 });
      }
      for (let i = 0; i < n; i++) {
        const a = i, b = E(i + 1), sa = edgeSel[a], sb = edgeSel[b];
        if (sa && sb) {
          const nor = m.faceNormal(topo.cornerFace[corners[i]]);
          const n1 = cross(nor, edgeDir[a]), n2 = cross(edgeDir[b], nor);
          const k = scale(add(n1, n2), 1 / Math.max(0.1, 1 + dot(n1, n2)));
          repl.set(corners[i], [{ v, k, id: -1 }]);
        } else if (sa) repl.set(corners[i], [slides[b]!]);
        else if (sb) repl.set(corners[i], [slides[a]!]);
        else repl.set(corners[i], [slides[b]!, slides[a]!]);
      }
      fans.push({ v, corners, closed, slides, selCount });
    }
  }

  // Limit the width so that points moving toward each other never pass.
  const touched = new Set<number>();
  for (const c of repl.keys()) touched.add(topo.cornerFace[c]);
  let limit = Infinity;
  for (const f of touched) {
    for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) {
      const n = topo.next(c), a = repl.get(c), b = repl.get(n);
      if (!a && !b) continue;
      const d = sub(P(m.corners[n]), P(m.corners[c])), len = length(d), u = normalize(d);
      const used = (a ? dot(a[a.length - 1].k, u) : 0) - (b ? dot(b[0].k, u) : 0);
      if (used > 1e-6) limit = Math.min(limit, len / used);
    }
  }
  const w = Math.min(width, limit * 0.98);

  const edit = new MeshEdit(m);
  const idOf = (p: Pt) => (p.id >= 0 ? p.id : (p.id = edit.addVert(addScaled(P(p.v), p.k, w))));
  const pos = (p: Pt) => addScaled(P(p.v), p.k, w);

  /** Profile across a beveled edge at one end, keyed by the half-edge leaving that vertex. */
  const arcs = new Map<number, number[]>();
  const makeArc = (v: number, d: Vec3, from: Pt, to: Pt, shared: boolean): number[] => {
    const a = idOf(from), b = idOf(to);
    if (a === b) return new Array(segments + 1).fill(a);
    const out = [a];
    if (segments > 1) {
      const pa = pos(from), pb = pos(to), o = P(v);
      const slide = shared ? 0 : (dot(sub(pa, o), d) + dot(sub(pb, o), d)) / 2;
      const c = addScaled(o, d, slide);
      // A conic with this weight is a true circular arc seen along the edge.
      const flat = (p: Vec3) => { const q = sub(p, c); return normalize(addScaled(q, d, -dot(q, d))); };
      const cos = Math.max(-1, Math.min(1, dot(flat(pa), flat(pb))));
      const weight = Math.sqrt((1 - cos) / 2);
      const half = (Math.PI - Math.acos(cos)) / 2;
      for (let i = 1; i < segments; i++) {
        // Even steps along the arc rather than along the conic's own parameter.
        const s = half > 1e-4 ? 0.5 + Math.tan(half * ((2 * i) / segments - 1) / 2) / (2 * Math.tan(half / 2)) : i / segments;
        const A = (1 - s) * (1 - s), B = 2 * s * (1 - s) * weight, C = s * s, D = A + B + C;
        out.push(edit.addVert([
          (A * pa[0] + B * c[0] + C * pb[0]) / D, (A * pa[1] + B * c[1] + C * pb[1]) / D, (A * pa[2] + B * c[2] + C * pb[2]) / D,
        ]));
      }
    }
    out.push(b);
    return out;
  };

  /** Extra profile points that a face at the end of a bevel has to include. */
  const faceArc = new Map<number, number[]>();
  const patches: { ring: number[]; mat: number; round: boolean }[] = [];

  for (const { v, corners, closed, slides, selCount } of fans) {
    const n = corners.length, ne = slides.length;
    // For each beveled edge: the point before it and after it, going counter-clockwise.
    const before = (i: number): Pt => { const r = repl.get(corners[(i - 1 + n) % n])!; return r[0]; };
    const after = (i: number): Pt => { const r = repl.get(corners[i])!; return r[r.length - 1]; };
    const ends = new Set<Pt>();
    for (let i = 0; i < ne; i++) if (!slides[i]) { ends.add(before(i)); ends.add(after(i)); }
    for (const s of slides) if (s) ends.add(s);
    // Two strips running straight through a vertex share one profile.
    const through = selCount === 2 && ends.size === 2;
    let sharedArc: number[] | null = null, sharedFrom: Pt | null = null;
    const ring: number[] = [];
    for (let i = 0; i < ne; i++) {
      if (slides[i]) { ring.push(idOf(slides[i]!)); continue; }
      const c = corners[i], from = before(i), to = after(i);
      let arc: number[];
      if (through && sharedArc) arc = sharedFrom === from ? sharedArc : sharedArc.slice().reverse();
      else arc = makeArc(v, outDir(c), from, to, through);
      if (through && !sharedArc) { sharedArc = arc; sharedFrom = from; }
      arcs.set(c, arc);
      ring.push(...arc);
    }
    if (through) continue;
    if (selCount === 1 && ends.size === 2) {
      // The strip ends against a single face, which takes the profile as its outline.
      if (closed && n === 3) {
        const i = slides.findIndex((s) => !s), opposite = corners[(i + 1) % 3];
        faceArc.set(opposite, arcs.get(corners[i])!);
      }
      continue;
    }
    if (ends.size < 3 && selCount < 3) continue;
    patches.push({ ring, mat: Math.min(...corners.map((c) => m.faceMat[topo.cornerFace[c]])), round: closed && segments > 1 && slides.every((s) => !s) });
  }

  for (const f of touched) {
    edit.removeFace(f);
    const loop: number[] = [];
    for (let c = m.faceStart[f]; c < m.faceStart[f + 1]; c++) {
      const r = repl.get(c);
      if (faceArc.has(c)) loop.push(...faceArc.get(c)!);
      else if (r) for (const p of r) loop.push(idOf(p));
      else loop.push(m.corners[c]);
    }
    edit.addFace(loop, m.faceMat[f]);
  }

  for (let e = 0; e < selected.length; e++) {
    if (!selected[e]) continue;
    // Half-edge ca runs u -> x with its face on the left; cb runs x -> u.
    const ca = topo.edgeA[e], cb = topo.edgeB[e];
    if (cb === NONE) continue;
    const U = arcs.get(ca), X = arcs.get(cb);
    if (!U || !X) continue;
    // Where two materials meet, always side with the same one so the strip is a single color.
    const mat = Math.min(m.faceMat[topo.cornerFace[ca]], m.faceMat[topo.cornerFace[cb]]);
    for (let i = 0; i < segments; i++) {
      // U runs from the right-hand face to the left-hand one, and X the other way.
      edit.addFace([U[i], X[segments - i], X[segments - i - 1], U[i + 1]], mat, 1);
    }
  }
  for (const p of patches) addPatch(edit, p.ring, p.mat, p.round, segments);

  const r = edit.finish();
  return {
    mesh: r.mesh,
    faces: taggedFaces(r, 1, 2),
    note: w < width ? `Bevel stopped at ${w.toFixed(2)} mm, where it would run into the next edge.` : undefined,
  };
}

function addPatch(edit: MeshEdit, ring: number[], mat: number, round: boolean, segments: number) {
  const loop = ring.filter((v, i) => v !== ring[(i + 1) % ring.length]);
  if (loop.length < 3) return;
  if (!round) { edit.addFace(loop, mat, 2); return; }
  const pts = loop.map((v) => edit.position(v));
  let mid: Vec3 = [0, 0, 0];
  for (const p of pts) mid = add(mid, p);
  mid = scale(mid, 1 / pts.length);
  const ball = fitSphere(pts, mid);
  let at: (p: Vec3, t: number) => Vec3;
  if (ball) {
    let dir: Vec3 = [0, 0, 0];
    for (const p of pts) dir = add(dir, normalize(sub(p, ball.center)));
    dir = normalize(dir);
    at = (p, t) => {
      const q = normalize(sub(p, ball.center));
      const ang = Math.acos(Math.max(-1, Math.min(1, dot(q, dir)))), s = Math.sin(ang);
      const d = s < 1e-6 ? dir : add(scale(q, Math.sin((1 - t) * ang) / s), scale(dir, Math.sin(t * ang) / s));
      return addScaled(ball.center, normalize(d), ball.radius);
    };
  } else at = (p, t) => lerp(p, mid, t);
  const rings = Math.max(1, Math.ceil(segments / 2));
  let outer = loop;
  for (let r = 1; r < rings; r++) {
    const inner = pts.map((p) => edit.addVert(at(p, r / rings)));
    for (let i = 0; i < loop.length; i++) {
      const j = (i + 1) % loop.length;
      edit.addFace([outer[i], outer[j], inner[j], inner[i]], mat, 2);
    }
    outer = inner;
  }
  const pole = edit.addVert(at(pts[0], 1));
  for (let i = 0; i < loop.length; i++) edit.addFace([outer[i], outer[(i + 1) % loop.length], pole], mat, 2);
}

/** Sphere through the points, or null if they don't lie close to one. */
function fitSphere(pts: Vec3[], mid: Vec3): { center: Vec3; radius: number } | null {
  let size = 0;
  for (const p of pts) size = Math.max(size, length(sub(p, mid)));
  if (size < 1e-9) return null;
  const A = Array.from({ length: 4 }, () => new Float64Array(5));
  for (const p of pts) {
    const q = scale(sub(p, mid), 1 / size), row = [2 * q[0], 2 * q[1], 2 * q[2], 1], rhs = dot(q, q);
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) A[i][j] += row[i] * row[j];
      A[i][4] += row[i] * rhs;
    }
  }
  for (let i = 0; i < 4; i++) {
    let p = i;
    for (let r = i + 1; r < 4; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    if (Math.abs(A[p][i]) < 1e-6) return null;
    [A[i], A[p]] = [A[p], A[i]];
    for (let r = 0; r < 4; r++) {
      if (r === i) continue;
      const k = A[r][i] / A[i][i];
      for (let j = i; j < 5; j++) A[r][j] -= k * A[i][j];
    }
  }
  const o: Vec3 = [A[0][4] / A[0][0], A[1][4] / A[1][1], A[2][4] / A[2][2]];
  const r = Math.sqrt(Math.max(0, A[3][4] / A[3][3] + dot(o, o)));
  for (const p of pts) if (Math.abs(length(sub(scale(sub(p, mid), 1 / size), o)) - r) > 0.03 * r) return null;
  return { center: addScaled(mid, o, size), radius: r * size };
}
