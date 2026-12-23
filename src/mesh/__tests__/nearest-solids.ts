import { MeshBuilder, type Mesh } from '../types';
import { revolve } from '../revolve';

/** Solids with distances that can be written down, for holding the mesh lookups to. */

export function sphere(r: number, segments = 160, rows = 80): Mesh {
  return revolve({ points: Array.from({ length: rows + 1 }, (_, i) => {
    const a = -Math.PI / 2 + (i / rows) * Math.PI;
    return [i === 0 || i === rows ? 0 : r * Math.cos(a), r * Math.sin(a)] as [number, number];
  }) }, { segments });
}

/**
 * A cylinder about Z, capped, from -h to h. Crisp at the rims, so the two copies of a rim point are welded. The wall
 * is cut into `rows`, so that no triangle runs the length of it.
 */
export function cylinder(r: number, h: number, segments = 160, rows = 64): Mesh {
  const points: [number, number][] = [[0, -h], [r, -h]];
  for (let i = 1; i <= rows; i++) points.push([r, -h + (2 * h * i) / rows]);
  points.push([0, h]);
  const sharp = points.map((_, i) => i === 1 || i === points.length - 2);
  return revolve({ points, sharp }, { segments });
}

/** A box of half sizes a, b, c, each face with its own vertices. */
export function box(a: number, b: number, c: number): Mesh {
  const mb = new MeshBuilder();
  const h = [a, b, c];
  for (let axis = 0; axis < 3; axis++) {
    for (const sign of [-1, 1]) {
      const u = (axis + 1) % 3, v = (axis + 2) % 3;
      const corner = (su: number, sv: number) => {
        const p = [0, 0, 0];
        const n = [0, 0, 0];
        p[axis] = sign * h[axis]; p[u] = su * h[u]; p[v] = sv * h[v]; n[axis] = sign;
        return mb.vertex(p[0], p[1], p[2], n[0], n[1], n[2], (su + 1) / 2, (sv + 1) / 2);
      };
      const q = [corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)];
      if (sign > 0) mb.quad(q[0], q[1], q[2], q[3]); else mb.quad(q[0], q[3], q[2], q[1]);
    }
  }
  return mb.build();
}

export const sdSphere = (r: number) => (x: number, y: number, z: number) => Math.hypot(x, y, z) - r;

export const sdCylinder = (r: number, h: number) => (x: number, y: number, z: number) => {
  const q = Math.hypot(x, y) - r, w = Math.abs(z) - h;
  return Math.min(Math.max(q, w), 0) + Math.hypot(Math.max(q, 0), Math.max(w, 0));
};

export const sdBox = (a: number, b: number, c: number) => (x: number, y: number, z: number) => {
  const qx = Math.abs(x) - a, qy = Math.abs(y) - b, qz = Math.abs(z) - c;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qy, qz), 0);
};

/** A repeatable scatter in [-span, span]. */
export function scatter(n: number, span: number): Array<[number, number, number]> {
  let s = 1234567;
  const rnd = () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s / 4294967296) * 2 * span - span; };
  return Array.from({ length: n }, () => [rnd(), rnd(), rnd()]);
}
