/**
 * Where parts are cast into each other: which of them cross, along what line,
 * and how squarely.
 *
 * A join is made only between two parts of one true metal that cross. A stone
 * in its setting, a pearl on its post, a glazed face or two metals meeting are
 * each made some other way at the bench, and are left as they are.
 *
 * What the blend needs from a crossing is not the facets under a point but the
 * line near it: the facets' normals jump from one to the next, and a width
 * taken from them wrinkled the surface. So the crossing points are thinned and
 * averaged here, and the width at any place is read off the ones nearby.
 */

import { determinant3, invert, multiply, transformDirection, transformPoint, type Mat4 } from '../geom/transform';
import type { Vec3 } from '../geom/types';
import { MeshDistance } from '../mesh/nearest';
import type { Mesh } from '../mesh/types';
import type { Part } from '../parts/types';
import { metals } from '../render/materials';

/**
 * Whether a part is cast: whether it may be moved, and others blended to it.
 * Stones, pearls, glass, lights, woods and plastics have a material model of
 * their own, so what is left is the true metals.
 */
export function casting(part: Part, metal: string): boolean {
  if (part.name === 'solder' || part.solderable === false) return false;
  if (part.glow || part.gemPlanes || part.pavilionFacets) return false;
  if (metals[metal]?.model) return false;
  // glazed all over is glass to the touch; a glazed face leaves the rest of it metal
  return !(part.enamel && part.mesh.enamel && part.mesh.enamel.every((e) => e > 0.5));
}

/** A placed part, as the joins see it. */
export interface Solid {
  field: MeshDistance;
  /** Own space to the world, and back. */
  matrix: Mat4;
  inverse: Mat4;
  /** How many world units one of its own is. */
  scale: number;
  /** The box round it in the world, min then max. */
  box: Float64Array;
  casts: boolean;
  metal: string;
  anchors: Vec3[];
  /** A plate, which grazes its neighbours as often as it grows from them. */
  sheet: boolean;
  enamel?: Float32Array;
}

export interface SolidOptions {
  casts?: boolean;
  metal?: string;
  anchors?: Vec3[];
  /** The mesh's lookups, where they are already made. */
  field?: MeshDistance;
}

export function solid(mesh: Mesh, matrix: Mat4, opts: SolidOptions = {}): Solid {
  const field = opts.field ?? new MeshDistance(mesh);
  const box = new Float64Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
  if (field.count) {
    for (let i = 0; i < 8; i++) {
      const w = transformPoint(matrix, [field.box[i & 1 ? 3 : 0], field.box[i & 2 ? 4 : 1], field.box[i & 4 ? 5 : 2]]);
      for (let k = 0; k < 3; k++) { box[k] = Math.min(box[k], w[k]); box[k + 3] = Math.max(box[k + 3], w[k]); }
    }
  }
  return {
    field, matrix, box,
    inverse: invert(matrix) ?? matrix,
    scale: Math.cbrt(Math.abs(determinant3(matrix))),
    casts: (opts.casts ?? true) && field.count > 0,
    metal: opts.metal ?? 'gold',
    anchors: opts.anchors ?? [],
    sheet: !!mesh.cap,
    enamel: mesh.enamel,
  };
}

/** A blend's width falls to nothing this many widths from its crease. */
export const REACH = 2.4;
/** Crease points closer than this share of a width are taken as one. */
const THIN = 0.35;

/** One crossing of two solids. */
export class Join {
  /** How wide the blend is at most: 2 · strength · sqrt(gauge · gauge). */
  readonly width: number;
  readonly reach: number;
  /** Where the width is anything at all, min then max. */
  readonly box: Float64Array;
  /** The thinned crease: x, y, z and how squarely the surfaces cross there, 0 to 1. */
  readonly points: Float64Array;
  readonly count: number;

  private readonly cols: number;
  private readonly rows: number;
  private readonly deep: number;
  private readonly first: Int32Array;
  private readonly items: Float64Array;

  /**
   * `a` and `b` are the solids' places in the list handed to `findJoins`. A
   * point of the crease that is `hidden` is left out.
   */
  constructor(
    readonly a: number, readonly b: number, width: number, crease: number[],
    hidden: (x: number, y: number, z: number) => boolean = () => false,
  ) {
    this.width = width;
    this.reach = REACH * width;
    const R = this.reach;

    // thin: average the points that share a small cell
    const cell = THIN * width;
    const x0 = lowest(crease, 0), y0 = lowest(crease, 1), z0 = lowest(crease, 2);
    const slots = new Map<number, number>();
    const sums: number[] = [];
    for (let i = 0; i < crease.length; i += 4) {
      const key = Math.floor((crease[i] - x0) / cell)
        + 65536 * (Math.floor((crease[i + 1] - y0) / cell) + 65536 * Math.floor((crease[i + 2] - z0) / cell));
      let at = slots.get(key);
      if (at === undefined) { at = sums.length; slots.set(key, at); sums.push(0, 0, 0, 0, 0); }
      for (let j = 0; j < 4; j++) sums[at + j] += crease[i + j];
      sums[at + 4]++;
    }
    const seen: number[] = [];
    for (let i = 0; i < sums.length; i += 5) {
      const n = sums[i + 4], x = sums[i] / n, y = sums[i + 1] / n, z = sums[i + 2] / n;
      if (!hidden(x, y, z)) seen.push(x, y, z, sums[i + 3] / n);
    }
    this.count = seen.length / 4;
    this.points = Float64Array.from(seen);
    this.box = new Float64Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]);
    for (let i = 0; i < this.count; i++) {
      for (let j = 0; j < 3; j++) {
        this.box[j] = Math.min(this.box[j], this.points[i * 4 + j] - R);
        this.box[j + 3] = Math.max(this.box[j + 3], this.points[i * 4 + j] + R);
      }
    }

    // and sort them into cells a reach across, to be read three by three by three
    const cellOf = (i: number, j: number) => Math.floor((this.points[i * 4 + j] - this.box[j]) / R);
    const across = (j: number) => (this.count ? Math.floor((this.box[j + 3] - this.box[j]) / R) + 1 : 1);
    this.cols = across(0);
    this.rows = across(1);
    this.deep = across(2);
    this.first = new Int32Array(this.cols * this.rows * this.deep + 1);
    const home = new Int32Array(this.count);
    for (let i = 0; i < this.count; i++) {
      home[i] = cellOf(i, 0) + this.cols * (cellOf(i, 1) + this.rows * cellOf(i, 2));
      this.first[home[i] + 1]++;
    }
    for (let c = 1; c < this.first.length; c++) this.first[c] += this.first[c - 1];
    this.items = new Float64Array(this.count * 4);
    const filled = this.first.slice();
    for (let i = 0; i < this.count; i++) this.items.set(this.points.subarray(i * 4, i * 4 + 4), filled[home[i]]++ * 4);
  }

  /**
   * No less than the width at a place, and cheap: the fade from the box round
   * the whole crease, which is never further off than the crease is.
   */
  widthBound(x: number, y: number, z: number): number {
    const box = this.box, R = this.reach;
    const dx = Math.max(box[0] + R - x, x - box[3] + R, 0);
    const dy = Math.max(box[1] + R - y, y - box[4] + R, 0);
    const dz = Math.max(box[2] + R - z, z - box[5] + R, 0);
    const fade = 1 - (dx * dx + dy * dy + dz * dz) / (R * R);
    return fade <= 0 ? 0 : this.width * fade * fade;
  }

  /**
   * The blend's width at a place: the pair's own, times how squarely the
   * surfaces cross on the crease nearby, fading to nothing a reach from it.
   */
  widthAt(x: number, y: number, z: number): number {
    const box = this.box;
    if (x < box[0] || y < box[1] || z < box[2] || x > box[3] || y > box[4] || z > box[5]) return 0;
    const R = this.reach, R2 = R * R;
    const cx = Math.floor((x - box[0]) / R), cy = Math.floor((y - box[1]) / R), cz = Math.floor((z - box[2]) / R);
    const items = this.items, first = this.first;
    let weight = 0, square = 0, near = R2;
    for (let k = Math.max(cz - 1, 0); k <= Math.min(cz + 1, this.deep - 1); k++) {
      for (let j = Math.max(cy - 1, 0); j <= Math.min(cy + 1, this.rows - 1); j++) {
        for (let i = Math.max(cx - 1, 0); i <= Math.min(cx + 1, this.cols - 1); i++) {
          const c = i + this.cols * (j + this.rows * k);
          for (let o = first[c] * 4, end = first[c + 1] * 4; o < end; o += 4) {
            const dx = items[o] - x, dy = items[o + 1] - y, dz = items[o + 2] - z;
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 >= R2) continue;
            if (d2 < near) near = d2;
            const t = 1 - d2 / R2, t2 = t * t, t4 = t2 * t2, w = t4 * t4;
            weight += w;
            square += w * items[o + 3];
          }
        }
      }
    }
    if (!weight) return 0;
    const fade = 1 - near / R2;
    return this.width * (square / weight) * fade * fade;
  }
}

function lowest(crease: number[], axis: number): number {
  let out = Infinity;
  for (let i = axis; i < crease.length; i += 4) out = Math.min(out, crease[i]);
  return out;
}

/** A thin sheet is joined only where it grows from: this many widths, and a little, from an anchor. */
const ANCHOR_WIDTHS = 1.6;
const ANCHOR_SLACK = 0.5;

/** A crease this many widths deep in a third part is not seen, and nothing is made of it. */
const SUNK = 0.5;

/**
 * Every pair of cast solids of one metal that cross, `a` before `b` in the
 * list. Forty spokes that meet in the middle of a hub cross each other a
 * thousand times where nobody will ever look: only their joins with the hub
 * are kept.
 */
export function findJoins(solids: Solid[], strength: number): Join[] {
  const steps = joinSteps(solids, strength);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** The same, stopping after each pair so that whoever asked can be overtaken. */
export function* joinSteps(solids: Solid[], strength: number): Generator<void, Join[]> {
  const order: number[] = [];
  for (let i = 0; i < solids.length; i++) if (solids[i].casts) order.push(i);
  order.sort((i, j) => solids[i].box[0] - solids[j].box[0] || i - j);
  const pairs: Array<[number, number]> = [];
  for (let x = 0; x < order.length; x++) {
    const a = solids[order[x]];
    for (let y = x + 1; y < order.length; y++) {
      const b = solids[order[y]];
      if (b.box[0] > a.box[3]) break;
      if (a.metal !== b.metal) continue;
      if (a.box[1] > b.box[4] || b.box[1] > a.box[4] || a.box[2] > b.box[5] || b.box[2] > a.box[5]) continue;
      const i = order[x], j = order[y];
      pairs.push(i < j ? [i, j] : [j, i]);
    }
  }
  pairs.sort((p, q) => p[0] - q[0] || p[1] - q[1]);

  const joins: Join[] = [];
  for (const [i, j] of pairs) {
    const a = solids[i], b = solids[j];
    yield;
    let crease = crossings(a, b);
    if (!crease.length) continue;
    const width = 2 * strength * Math.sqrt(a.field.gauge * a.scale * b.field.gauge * b.scale);
    if (!(width > 0)) continue;
    if (a.sheet && b.sheet) crease = nearAnchors(crease, a.anchors.concat(b.anchors), ANCHOR_WIDTHS * width + ANCHOR_SLACK);
    if (!crease.length) continue;
    const join = new Join(i, j, width, crease, hiddenIn(solids, order, i, j, SUNK * width));
    if (join.count) joins.push(join);
  }
  return joins;
}

/** Whether a point is deeper than `deep` in any solid but the two whose crossing it is on. */
function hiddenIn(solids: Solid[], among: number[], a: number, b: number, deep: number) {
  const round = [0, 1, 2].map((k) => [
    Math.max(solids[a].box[k], solids[b].box[k]), Math.min(solids[a].box[k + 3], solids[b].box[k + 3]),
  ]);
  // only one whose box goes well round some of where the two meet can hide any of it
  const over = among.filter((c) => c !== a && c !== b && !solids[c].sheet && round.every(([low, high], k) => {
    const box = solids[c].box;
    return box[k + 3] - box[k] > 2 * deep && box[k] + deep < high && box[k + 3] - deep > low;
  }));
  return (x: number, y: number, z: number): boolean => over.some((c) => {
    const C = solids[c], box = C.box;
    if (x - box[0] < deep || box[3] - x < deep || y - box[1] < deep || box[4] - y < deep || z - box[2] < deep || box[5] - z < deep) return false;
    const q = transformPoint(C.inverse, [x, y, z]);
    C.field.nearest(q[0], q[1], q[2]);
    return C.field.distance * C.scale < -deep;
  });
}

function nearAnchors(crease: number[], anchors: Vec3[], within: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < crease.length; i += 4) {
    if (anchors.some((o) => Math.hypot(crease[i] - o[0], crease[i + 1] - o[1], crease[i + 2] - o[2]) < within)) {
      out.push(crease[i], crease[i + 1], crease[i + 2], crease[i + 3]);
    }
  }
  return out;
}

/**
 * Where the surfaces of two solids cross, as x, y, z and squareness: every
 * place an edge of either passes through a triangle of the other, found by
 * going down both trees together in the first one's own space.
 */
function crossings(sa: Solid, sb: Solid): number[] {
  const fa = sa.field, fb = sb.field;
  const rel = multiply(sa.inverse, sb.matrix);
  const out: number[] = [];

  // the second tree's boxes carried into the first's space, as they are wanted
  const boxes = new Float64Array(fb.size.length * 6);
  const made = new Uint8Array(fb.size.length);
  const boxOfB = (n: number) => {
    const o = n * 6;
    if (!made[n]) {
      made[n] = 1;
      const s = fb.box;
      for (let i = 0; i < 3; i++) {
        let c = rel[12 + i], h = 0;
        for (let j = 0; j < 3; j++) {
          c += rel[j * 4 + i] * (s[o + j] + s[o + 3 + j]) / 2;
          h += Math.abs(rel[j * 4 + i]) * (s[o + 3 + j] - s[o + j]) / 2;
        }
        boxes[o + i] = c - h; boxes[o + 3 + i] = c + h;
      }
    }
    return o;
  };

  // one leaf of the second's triangles, carried over, nine numbers a triangle
  const tris = new Float64Array(9 * 8);
  const normalA: Vec3 = [0, 0, 0];
  const nb = Array.from({ length: 8 }, (): Vec3 => [0, 0, 0]);

  const hit = (
    P: Float64Array, p: number, q: number,   // an edge
    T: Float64Array, t: number,               // a triangle
  ): [number, number, number, number] | null => {
    const px = P[p], py = P[p + 1], pz = P[p + 2];
    const dx = P[q] - px, dy = P[q + 1] - py, dz = P[q + 2] - pz;
    const ax = T[t], ay = T[t + 1], az = T[t + 2];
    const e1x = T[t + 3] - ax, e1y = T[t + 4] - ay, e1z = T[t + 5] - az;
    const e2x = T[t + 6] - ax, e2y = T[t + 7] - ay, e2z = T[t + 8] - az;
    const hx = dy * e2z - dz * e2y, hy = dz * e2x - dx * e2z, hz = dx * e2y - dy * e2x;
    const det = e1x * hx + e1y * hy + e1z * hz;
    if (Math.abs(det) < 1e-14) return null;
    const inv = 1 / det;
    const sx = px - ax, sy = py - ay, sz = pz - az;
    const u = (sx * hx + sy * hy + sz * hz) * inv;
    if (u < 0 || u > 1) return null;
    const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < 0 || u + v > 1) return null;
    const s = (e2x * qx + e2y * qy + e2z * qz) * inv;
    if (s < 0 || s > 1) return null;
    return [s, u, v, 0];
  };

  const glazed = (of: Solid, tri: number, u: number, v: number) => {
    if (!of.enamel) return false;
    const c = of.field.corners;
    return of.enamel[c[tri * 3]] * (1 - u - v) + of.enamel[c[tri * 3 + 1]] * u + of.enamel[c[tri * 3 + 2]] * v > 0.5;
  };
  const glazedEdge = (of: Solid, tri: number, k: number, s: number) => {
    if (!of.enamel) return false;
    const c = of.field.corners;
    return of.enamel[c[tri * 3 + k]] * (1 - s) + of.enamel[c[tri * 3 + ((k + 1) % 3)]] * s > 0.5;
  };

  const found = (P: Float64Array, p: number, q: number, s: number, na: Vec3, n: Vec3) => {
    const w = transformPoint(sa.matrix, [
      P[p] + (P[q] - P[p]) * s, P[p + 1] + (P[q + 1] - P[p + 1]) * s, P[p + 2] + (P[q + 2] - P[p + 2]) * s,
    ]);
    const cos = na[0] * n[0] + na[1] * n[1] + na[2] * n[2];
    const t = Math.min(1, Math.max(0, (1 - cos) / 0.9));
    out.push(w[0], w[1], w[2], t * t * (3 - 2 * t));
  };

  const worldNormal = (m: Mat4, normals: Float64Array, tri: number, into: Vec3) => {
    const d = transformDirection(m, [normals[tri * 3], normals[tri * 3 + 1], normals[tri * 3 + 2]]);
    const l = Math.hypot(d[0], d[1], d[2]) || 1;
    into[0] = d[0] / l; into[1] = d[1] / l; into[2] = d[2] / l;
  };

  const leaves = (i: number, j: number) => {
    const startB = fb.start[j], sizeB = fb.size[j];
    for (let y = 0; y < sizeB; y++) {
      const from = (startB + y) * 9;
      for (let k = 0; k < 9; k += 3) {
        const px = fb.points[from + k], py = fb.points[from + k + 1], pz = fb.points[from + k + 2];
        for (let c = 0; c < 3; c++) tris[y * 9 + k + c] = rel[c] * px + rel[4 + c] * py + rel[8 + c] * pz + rel[12 + c];
      }
      worldNormal(sb.matrix, fb.faceNormals, startB + y, nb[y]);
    }
    for (let x = fa.start[i]; x < fa.start[i] + fa.size[i]; x++) {
      worldNormal(sa.matrix, fa.faceNormals, x, normalA);
      const A = x * 9;
      for (let y = 0; y < sizeB; y++) {
        const B = y * 9, triB = startB + y;
        for (let k = 0; k < 3; k++) {
          const p = A + k * 3, q = A + ((k + 1) % 3) * 3;
          const one = hit(fa.points, p, q, tris, B);
          if (one && !glazedEdge(sa, x, k, one[0]) && !glazed(sb, triB, one[1], one[2])) found(fa.points, p, q, one[0], normalA, nb[y]);
          const r = B + k * 3, s = B + ((k + 1) % 3) * 3;
          const other = hit(tris, r, s, fa.points, A);
          if (other && !glazedEdge(sb, triB, k, other[0]) && !glazed(sa, x, other[1], other[2])) found(tris, r, s, other[0], normalA, nb[y]);
        }
      }
    }
  };

  const span = (b: Float64Array, o: number) => b[o + 3] - b[o] + b[o + 4] - b[o + 1] + b[o + 5] - b[o + 2];
  const down = (i: number, j: number) => {
    const a = i * 6, b = boxOfB(j);
    for (let k = 0; k < 3; k++) if (fa.box[a + k] > boxes[b + 3 + k] || fa.box[a + 3 + k] < boxes[b + k]) return;
    if (fa.size[i] && fb.size[j]) leaves(i, j);
    // open whichever box is the larger
    else if (fb.size[j] || (!fa.size[i] && span(fa.box, a) > span(boxes, b))) { down(i + 1, j); down(fa.right[i], j); }
    else { down(i, j + 1); down(i, fb.right[j]); }
  };
  if (fa.count && fb.count) down(0, 0);
  return out;
}
