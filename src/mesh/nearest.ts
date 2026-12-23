/**
 * The signed distance from a point to a mesh, with the nearest point of it and
 * the shading normal there: what the blend between two parts is made from. It
 * is asked millions of times over a piece, so a tree of boxes is built once per
 * mesh and a lookup allocates nothing, leaving its answer on the object.
 *
 * The sign comes from angle-weighted pseudo-normals. Where the nearest point is
 * inside a face its own normal does, but on an edge or a corner a single face's
 * normal can call a point outside the solid inside it, and the blend would pull
 * the surface the wrong way.
 */

import type { Mesh } from './types';

/**
 * Which vertices are copies of one point. A uv seam and a crisp edge carry
 * several vertices at one position, and they are one point of the surface.
 * Returns an id per vertex, and how many ids there are.
 */
export function weldPositions(positions: ArrayLike<number>, tolerance?: number): { of: Int32Array; count: number } {
  const n = positions.length / 3;
  let extent = 0;
  for (let i = 0; i < positions.length; i++) extent = Math.max(extent, Math.abs(positions[i]));
  const tol = tolerance ?? Math.max(extent * 1e-6, 1e-6);
  const cell = tol * 8;
  let size = 16;
  while (size < n * 2) size *= 2;
  const head = new Int32Array(size).fill(-1);
  const next = new Int32Array(n);
  const of = new Int32Array(n);
  let count = 0;
  const slot = (ix: number, iy: number, iz: number) =>
    (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791)) & (size - 1);

  for (let i = 0; i < n; i++) {
    const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
    const fx = x / cell, fy = y / cell, fz = z / cell;
    const ix = Math.floor(fx), iy = Math.floor(fy), iz = Math.floor(fz);
    // a neighbour within the tolerance is in this cell or in the one the point leans toward
    const sx = fx - ix < 0.5 ? -1 : 1, sy = fy - iy < 0.5 ? -1 : 1, sz = fz - iz < 0.5 ? -1 : 1;
    let found = -1;
    for (let c = 0; c < 8 && found < 0; c++) {
      for (let j = head[slot(ix + (c & 1 ? sx : 0), iy + (c & 2 ? sy : 0), iz + (c & 4 ? sz : 0))]; j >= 0; j = next[j]) {
        if (Math.abs(positions[j * 3] - x) <= tol && Math.abs(positions[j * 3 + 1] - y) <= tol && Math.abs(positions[j * 3 + 2] - z) <= tol) {
          found = of[j];
          break;
        }
      }
    }
    of[i] = found >= 0 ? found : count++;
    const s = slot(ix, iy, iz);
    next[i] = head[s];
    head[s] = i;
  }
  return { of, count };
}

const LEAF = 4;

export class MeshDistance {
  /** 2 · volume / area: how thick the part is, in its own units. */
  readonly gauge: number;
  /** Copies of one position share an id. */
  readonly weld: Int32Array;
  readonly weldCount: number;
  /** The angle-weighted normal of the surface at each welded point, three a point. */
  readonly pointNormals: Float64Array;

  /** Triangles that have an area, in the tree's order. */
  readonly count: number;
  /** Each triangle's vertex indices into the mesh, in the tree's order. */
  readonly corners: Int32Array;
  /** Each triangle's three positions, nine a triangle. */
  readonly points: Float64Array;
  /** Each triangle's outward unit normal. */
  readonly faceNormals: Float64Array;
  /** The pseudo-normal of each triangle's edges ab, bc and ca: the two faces' normals added. */
  private readonly edgeNormals: Float64Array;

  /** The tree, in preorder: a node's first child follows it. `size` is nought for an inner node. */
  readonly box: Float64Array;
  readonly right: Int32Array;
  readonly start: Int32Array;
  readonly size: Int32Array;

  private readonly stack = new Int32Array(128);
  private nodes = 0;
  private readonly normals: Float32Array;

  /** The answer of the last lookup. */
  distance = 0;
  px = 0; py = 0; pz = 0;
  nx = 0; ny = 0; nz = 1;
  /** The triangle it was on, in the tree's order: hand it back as the next lookup's hint. */
  triangle = -1;
  /** How many lookups have been made of this mesh. */
  lookups = 0;

  // the closest point of the last triangle tried: barycentric, and which feature it lies on
  private v = 0; private w = 0; private feature = 0;

  constructor(mesh: Mesh) {
    const P = mesh.positions, I = mesh.indices;
    this.normals = mesh.normals;
    const welded = weldPositions(P);
    this.weld = welded.of;
    this.weldCount = welded.count;
    const W = this.weld;

    const total = I.length / 3;
    const keep = new Int32Array(total);
    const normal = new Float64Array(total * 3);
    let n = 0, volume = 0, area = 0;
    for (let t = 0; t < total; t++) {
      const a = I[t * 3], b = I[t * 3 + 1], c = I[t * 3 + 2];
      if (W[a] === W[b] || W[b] === W[c] || W[c] === W[a]) continue;
      const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
      const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
      const vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
      const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
      const l = Math.hypot(cx, cy, cz);
      // a sliver with no area has no direction to give
      if (!(l > 1e-12 * (ux * ux + uy * uy + uz * uz + vx * vx + vy * vy + vz * vz))) continue;
      normal[n * 3] = cx / l; normal[n * 3 + 1] = cy / l; normal[n * 3 + 2] = cz / l;
      volume += (ax * cx + ay * cy + az * cz) / 6;
      area += l / 2;
      keep[n++] = t;
    }
    this.count = n;
    this.gauge = area ? (2 * Math.abs(volume)) / area : 0;

    // --- the tree, over the triangles' centres ---
    const centre = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      const t = keep[i] * 3;
      for (let j = 0; j < 3; j++) centre[i * 3 + j] = (P[I[t] * 3 + j] + P[I[t + 1] * 3 + j] + P[I[t + 2] * 3 + j]) / 3;
    }
    const order = new Int32Array(n);
    for (let i = 0; i < n; i++) order[i] = i;
    const nodes = Math.max(1, 2 * Math.ceil(n / 2));
    this.box = new Float64Array(nodes * 6);
    this.right = new Int32Array(nodes);
    this.start = new Int32Array(nodes);
    this.size = new Int32Array(nodes);
    if (n) this.build(order, centre, keep, P, I, 0, n);

    // --- triangles laid out in the tree's order, so a leaf reads along memory ---
    this.corners = new Int32Array(n * 3);
    this.points = new Float64Array(n * 9);
    this.faceNormals = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      const from = order[i], t = keep[from] * 3;
      for (let k = 0; k < 3; k++) {
        const v = I[t + k];
        this.corners[i * 3 + k] = v;
        for (let j = 0; j < 3; j++) this.points[i * 9 + k * 3 + j] = P[v * 3 + j];
        this.faceNormals[i * 3 + k] = normal[from * 3 + k];
      }
    }

    // --- pseudo-normals: by the angle each face turns at a point, and both faces of an edge ---
    this.pointNormals = new Float64Array(this.weldCount * 3);
    this.edgeNormals = new Float64Array(n * 9);
    const edges = new Map<number, number[]>();
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) {
        const o = i * 9;
        const a = o + k * 3, b = o + ((k + 1) % 3) * 3, c = o + ((k + 2) % 3) * 3;
        const Q = this.points;
        const ux = Q[b] - Q[a], uy = Q[b + 1] - Q[a + 1], uz = Q[b + 2] - Q[a + 2];
        const vx = Q[c] - Q[a], vy = Q[c + 1] - Q[a + 1], vz = Q[c + 2] - Q[a + 2];
        const angle = Math.atan2(
          Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx),
          ux * vx + uy * vy + uz * vz,
        );
        const wa = W[this.corners[i * 3 + k]], wb = W[this.corners[i * 3 + ((k + 1) % 3)]];
        for (let j = 0; j < 3; j++) this.pointNormals[wa * 3 + j] += this.faceNormals[i * 3 + j] * angle;
        const key = wa < wb ? wa * this.weldCount + wb : wb * this.weldCount + wa;
        const held = edges.get(key);
        if (held) held.push(i * 3 + k); else edges.set(key, [i * 3 + k]);
      }
    }
    for (const slots of edges.values()) {
      let x = 0, y = 0, z = 0;
      for (const s of slots) {
        const i = (s / 3) | 0;
        x += this.faceNormals[i * 3]; y += this.faceNormals[i * 3 + 1]; z += this.faceNormals[i * 3 + 2];
      }
      for (const s of slots) { this.edgeNormals[s * 3] = x; this.edgeNormals[s * 3 + 1] = y; this.edgeNormals[s * 3 + 2] = z; }
    }
    for (let i = 0; i < this.weldCount; i++) {
      const x = this.pointNormals[i * 3], y = this.pointNormals[i * 3 + 1], z = this.pointNormals[i * 3 + 2];
      const l = Math.hypot(x, y, z) || 1;
      this.pointNormals[i * 3] = x / l; this.pointNormals[i * 3 + 1] = y / l; this.pointNormals[i * 3 + 2] = z / l;
    }
  }

  private build(
    order: Int32Array, centre: Float64Array, keep: Int32Array,
    P: Float32Array, I: Uint32Array, from: number, to: number,
  ): number {
    const node = this.nodes++;
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    let a0 = Infinity, b0 = Infinity, c0 = Infinity, a1 = -Infinity, b1 = -Infinity, c1 = -Infinity;
    for (let i = from; i < to; i++) {
      const o = order[i], t = keep[o] * 3;
      for (let k = 0; k < 3; k++) {
        const v = I[t + k] * 3;
        x0 = Math.min(x0, P[v]); x1 = Math.max(x1, P[v]);
        y0 = Math.min(y0, P[v + 1]); y1 = Math.max(y1, P[v + 1]);
        z0 = Math.min(z0, P[v + 2]); z1 = Math.max(z1, P[v + 2]);
      }
      a0 = Math.min(a0, centre[o * 3]); a1 = Math.max(a1, centre[o * 3]);
      b0 = Math.min(b0, centre[o * 3 + 1]); b1 = Math.max(b1, centre[o * 3 + 1]);
      c0 = Math.min(c0, centre[o * 3 + 2]); c1 = Math.max(c1, centre[o * 3 + 2]);
    }
    const at = node * 6;
    this.box[at] = x0; this.box[at + 1] = y0; this.box[at + 2] = z0;
    this.box[at + 3] = x1; this.box[at + 4] = y1; this.box[at + 5] = z1;
    if (to - from <= LEAF) {
      this.start[node] = from;
      this.size[node] = to - from;
      return node;
    }
    const axis = a1 - a0 >= b1 - b0 && a1 - a0 >= c1 - c0 ? 0 : b1 - b0 >= c1 - c0 ? 1 : 2;
    const middle = (from + to) >> 1;
    select(order, centre, axis, from, to - 1, middle);
    this.build(order, centre, keep, P, I, from, middle);
    this.right[node] = this.build(order, centre, keep, P, I, middle, to);
    return node;
  }

  /** Squared distance from a point to a node's box. */
  private away(node: number, x: number, y: number, z: number): number {
    const b = this.box, o = node * 6;
    const dx = x < b[o] ? b[o] - x : x > b[o + 3] ? x - b[o + 3] : 0;
    const dy = y < b[o + 1] ? b[o + 1] - y : y > b[o + 4] ? y - b[o + 4] : 0;
    const dz = z < b[o + 2] ? b[o + 2] - z : z > b[o + 5] ? z - b[o + 5] : 0;
    return dx * dx + dy * dy + dz * dz;
  }

  /** Squared distance to one triangle, leaving where on it in `v`, `w` and `feature`. */
  private toTriangle(t: number, x: number, y: number, z: number): number {
    const Q = this.points, o = t * 9;
    const ax = Q[o], ay = Q[o + 1], az = Q[o + 2];
    const abx = Q[o + 3] - ax, aby = Q[o + 4] - ay, abz = Q[o + 5] - az;
    const acx = Q[o + 6] - ax, acy = Q[o + 7] - ay, acz = Q[o + 8] - az;
    const apx = x - ax, apy = y - ay, apz = z - az;
    const d1 = abx * apx + aby * apy + abz * apz, d2 = acx * apx + acy * apy + acz * apz;
    let v = 0, w = 0, feature = 4;
    if (!(d1 <= 0 && d2 <= 0)) {
      const bpx = apx - abx, bpy = apy - aby, bpz = apz - abz;
      const d3 = abx * bpx + aby * bpy + abz * bpz, d4 = acx * bpx + acy * bpy + acz * bpz;
      if (d3 >= 0 && d4 <= d3) { v = 1; feature = 5; } else {
        const vc = d1 * d4 - d3 * d2;
        if (vc <= 0 && d1 >= 0 && d3 <= 0) { v = d1 / (d1 - d3); feature = 1; } else {
          const cpx = apx - acx, cpy = apy - acy, cpz = apz - acz;
          const d5 = abx * cpx + aby * cpy + abz * cpz, d6 = acx * cpx + acy * cpy + acz * cpz;
          if (d6 >= 0 && d5 <= d6) { w = 1; feature = 6; } else {
            const vb = d5 * d2 - d1 * d6;
            if (vb <= 0 && d2 >= 0 && d6 <= 0) { w = d2 / (d2 - d6); feature = 3; } else {
              const va = d3 * d6 - d5 * d4;
              if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) { w = (d4 - d3) / (d4 - d3 + d5 - d6); v = 1 - w; feature = 2; }
              else { const s = 1 / (va + vb + vc); v = vb * s; w = vc * s; feature = 0; }
            }
          }
        }
      }
    }
    this.v = v; this.w = w; this.feature = feature;
    const dx = apx - abx * v - acx * w, dy = apy - aby * v - acy * w, dz = apz - abz * v - acz * w;
    return dx * dx + dy * dy + dz * dz;
  }

  /**
   * Look up the point (x, y, z), leaving the answer on the object. `hint` is a
   * triangle thought to be near, usually the last one found: it saves opening
   * most of the tree and changes nothing but that. With `within`, only a
   * surface that near is of interest: where there is none the distance is
   * infinite, whichever side the point is on. A mesh with no triangles answers
   * the same.
   */
  nearest(x: number, y: number, z: number, hint = -1, within = Infinity): void {
    this.lookups++;
    const stack = this.stack;
    let best = within * within, found = -1, bv = 0, bw = 0, bf = 0;
    if (hint >= 0 && hint < this.count) {
      const d = this.toTriangle(hint, x, y, z);
      if (d <= best) { best = d; found = hint; bv = this.v; bw = this.w; bf = this.feature; }
    }
    let depth = 0;
    if (this.count) stack[depth++] = 0;
    while (depth) {
      let node = stack[--depth];
      if (this.away(node, x, y, z) >= best) continue;
      for (;;) {
        const size = this.size[node];
        if (size) {
          for (let t = this.start[node], end = t + size; t < end; t++) {
            const d = this.toTriangle(t, x, y, z);
            if (d < best) { best = d; found = t; bv = this.v; bw = this.w; bf = this.feature; }
          }
          break;
        }
        const left = node + 1, right = this.right[node];
        const dl = this.away(left, x, y, z), dr = this.away(right, x, y, z);
        // go down the nearer side, and leave the other for later if it could still hold something nearer
        if (dl <= dr) {
          if (dl >= best) break;
          if (dr < best) stack[depth++] = right;
          node = left;
        } else {
          if (dr >= best) break;
          if (dl < best) stack[depth++] = left;
          node = right;
        }
      }
    }

    if (found < 0) { this.distance = Infinity; this.triangle = -1; return; }

    const u = 1 - bv - bw;
    const Q = this.points, o = found * 9;
    this.px = Q[o] * u + Q[o + 3] * bv + Q[o + 6] * bw;
    this.py = Q[o + 1] * u + Q[o + 4] * bv + Q[o + 7] * bw;
    this.pz = Q[o + 2] * u + Q[o + 5] * bv + Q[o + 8] * bw;
    this.triangle = found;

    let normal: Float64Array, at: number;
    if (bf === 0) { normal = this.faceNormals; at = found * 3; }
    else if (bf < 4) { normal = this.edgeNormals; at = (found * 3 + bf - 1) * 3; }
    else { normal = this.pointNormals; at = this.weld[this.corners[found * 3 + bf - 4]] * 3; }
    const side = (x - this.px) * normal[at] + (y - this.py) * normal[at + 1] + (z - this.pz) * normal[at + 2];
    this.distance = side >= 0 ? Math.sqrt(best) : -Math.sqrt(best);

    const N = this.normals, a = this.corners[found * 3] * 3, b = this.corners[found * 3 + 1] * 3, c = this.corners[found * 3 + 2] * 3;
    const sx = N[a] * u + N[b] * bv + N[c] * bw;
    const sy = N[a + 1] * u + N[b + 1] * bv + N[c + 1] * bw;
    const sz = N[a + 2] * u + N[b + 2] * bv + N[c + 2] * bw;
    const l = Math.hypot(sx, sy, sz);
    if (l > 1e-6) { this.nx = sx / l; this.ny = sy / l; this.nz = sz / l; }
    else { this.nx = this.faceNormals[found * 3]; this.ny = this.faceNormals[found * 3 + 1]; this.nz = this.faceNormals[found * 3 + 2]; }
  }
}

/** Move the triangle of rank `k` on an axis to place `k`, with the lesser before it: quickselect. */
function select(order: Int32Array, centre: Float64Array, axis: number, lo: number, hi: number, k: number) {
  while (hi > lo) {
    const pivot = centre[order[(lo + hi) >> 1] * 3 + axis];
    let i = lo, j = hi;
    while (i <= j) {
      while (centre[order[i] * 3 + axis] < pivot) i++;
      while (centre[order[j] * 3 + axis] > pivot) j--;
      if (i <= j) { const t = order[i]; order[i] = order[j]; order[j] = t; i++; j--; }
    }
    if (k <= j) hi = j; else if (k >= i) lo = i; else return;
  }
}
