import type { Ray } from 'three';
import type { PolyMesh } from '../core/mesh';

/**
 * Nearest triangle along a ray, by testing all of them. This takes a few
 * milliseconds per million triangles and, unlike a search tree, never has to be
 * rebuilt after an edit.
 */
export function pickTriangle(m: PolyMesh, ray: Ray): { face: number; t: number } | null {
  const { index, face } = m.tris, p = m.pos;
  const { x: ox, y: oy, z: oz } = ray.origin, { x: dx, y: dy, z: dz } = ray.direction;
  let best = Infinity, hit = -1;
  for (let i = 0, t = 0; i < index.length; i += 3, t++) {
    const a = index[i] * 3, b = index[i + 1] * 3, c = index[i + 2] * 3;
    const ax = p[a], ay = p[a + 1], az = p[a + 2];
    const ux = p[b] - ax, uy = p[b + 1] - ay, uz = p[b + 2] - az;
    const vx = p[c] - ax, vy = p[c + 1] - ay, vz = p[c + 2] - az;
    const px = dy * vz - dz * vy, py = dz * vx - dx * vz, pz = dx * vy - dy * vx;
    const det = ux * px + uy * py + uz * pz;
    if (det > -1e-14 && det < 1e-14) continue;
    const inv = 1 / det, sx = ox - ax, sy = oy - ay, sz = oz - az;
    const u = (sx * px + sy * py + sz * pz) * inv;
    if (u < 0 || u > 1) continue;
    const qx = sy * uz - sz * uy, qy = sz * ux - sx * uz, qz = sx * uy - sy * ux;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < 0 || u + v > 1) continue;
    const d = (vx * qx + vy * qy + vz * qz) * inv;
    if (d < best && d > 1e-6) { best = d; hit = t; }
  }
  return hit < 0 ? null : { face: face[hit], t: best };
}

/** Distance in pixels from a point to a segment. */
export function segmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l)) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
}
