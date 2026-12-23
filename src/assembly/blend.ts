/**
 * Parts cast into each other.
 *
 * Every part keeps its own mesh. Near a join its triangles are cut finer and
 * its vertices moved out along their normals onto one blended surface, so the
 * two meet in a fillet and shade as one, while engraving, enamel, picking and
 * instancing carry on as they did: a part is still a part.
 *
 * The blended surface is the zero of one function of position, F, and it must
 * be the same whichever part is asking or the two surfaces will not meet. So F
 * takes every cast part near a point by its signed distance, nearest first, and
 * folds them with a polynomial smooth minimum whose width is the pair's own at
 * that place: nothing where the surfaces run side by side, nothing far from
 * their crease.
 *
 * Past the seam a part's surface sinks a little under its neighbour and fades
 * back to where it was, so two surfaces never lie on each other and nothing
 * hidden is thrown about. A point there climbs the shape's own slope rather
 * than its own normal: in a narrow wedge between two parts the way straight out
 * from one runs into the other before the shape is reached, and left a notch.
 *
 * Pure: it runs under node and in a worker.
 */

import { Assembly, type Placement } from './assembly';
import { casting, joinSteps, solid, Join, type Solid } from './joins';
import { multiply, transformDirection, transformPoint } from '../geom/transform';
import type { Vec3 } from '../geom/types';
import { MeshDistance, weldPositions } from '../mesh/nearest';
import { mergeMeshes, type Mesh } from '../mesh/types';
import { meshBounds, type Part } from '../parts/types';

/** What blending reads: everything a worker needs and nothing it does not. */
export interface BlendRequest {
  /** One entry per distinct mesh. */
  meshes: Mesh[];
  placements: Array<{
    mesh: number;
    /** Column-major 4x4; may mirror, may scale. */
    matrix: Float32Array;
    /** False for what is never moved and never blended to: stones, pearls, glass, lights, wholly enamelled parts, solder. */
    casts: boolean;
    /** Resolved: the part's own, or the sketch's. */
    metal: string;
    /** World positions of the placement's anchors: where a thin sheet is attached. */
    anchors: Vec3[];
    /** The part's own-space ends that can be rounded where they are buried (a wire's or stem's base and tip). */
    ends: Array<{ at: Vec3; axis: Vec3 }>;
  }>;
  /** 1 is `joins cast`; the blend's width goes with it. */
  strength: number;
}

export interface BlendAnswer {
  /** The new meshes, each in its part's OWN space, so a repeated join shares one. */
  meshes: Mesh[];
  /** Per placement: an index into `meshes`, or -1 where the part is as it was. */
  of: Int32Array;
  /** Distance lookups made, and triangles in `meshes`: counts, so a test can hold them on any machine. */
  lookups: number;
  triangles: number;
  ms: number;
}

export function blendRequest(assembly: Assembly, strength: number, metal: string): BlendRequest {
  const meshes: Mesh[] = [];
  const index = new Map<Mesh, number>();
  const placements = assembly.placements.map((p) => {
    let mesh = index.get(p.part.mesh);
    if (mesh === undefined) { mesh = meshes.length; index.set(p.part.mesh, mesh); meshes.push(p.part.mesh); }
    const own = p.part.material?.metal ?? metal;
    const base = p.part.anchors.find((a) => a.name === 'base'), tip = p.part.anchors.find((a) => a.name === 'tip');
    return {
      mesh,
      matrix: p.matrix,
      casts: casting(p.part, own),
      metal: own,
      anchors: p.anchors.map((a) => a.position),
      ends: base && tip ? [{ at: base.position, axis: base.axis }, { at: tip.position, axis: tip.axis }] : [],
    };
  });
  return { meshes, placements, strength };
}

/** The assembly with its joined parts' meshes put in. */
export function withBlend(assembly: Assembly, answer: BlendAnswer): Assembly {
  const out = new Assembly(assembly.name);
  const made = new Map<Part, Map<number, Part>>();
  assembly.placements.forEach((p, i) => {
    const index = answer.of[i];
    if (index < 0) { out.placements.push(p); return; }
    let byMesh = made.get(p.part);
    if (!byMesh) made.set(p.part, byMesh = new Map());
    let part = byMesh.get(index);
    if (!part) {
      const mesh = answer.meshes[index];
      byMesh.set(index, part = { ...p.part, mesh, bounds: meshBounds(mesh) });
    }
    const placement: Placement = {
      part,
      matrix: p.matrix,
      anchors: p.anchors,
      origins: p.origins,
      anchor(name: string) {
        const found = p.anchors.find((a) => a.name === name);
        if (!found) throw new Error(`placement of "${part.name}" has no anchor "${name}"`);
        return found;
      },
    };
    out.placements.push(placement);
  });
  return out;
}

/** What may be kept from one blend to the next: the lookups made for a mesh, and the meshes made from it. */
export interface BlendCache {
  fields: WeakMap<Mesh, MeshDistance>;
  rounded: WeakMap<Mesh, Map<number, Mesh>>;
  /** The separate surfaces each mesh is made of. */
  shells: WeakMap<Mesh, Mesh[]>;
}

export const blendCache = (): BlendCache => ({ fields: new WeakMap(), rounded: new WeakMap(), shells: new WeakMap() });

export function blendParts(request: BlendRequest, cache: BlendCache = blendCache()): BlendAnswer {
  const steps = blendSteps(request, cache);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

// ---- the figures of the method, each a share of a blend's width unless it says otherwise ----

/** Edges are cut to this, where the blend acts. */
const COARSE = 1 / 2;
/** And to this, where the shape turns by more than `TURNS` between the two ends, or the surface goes under its neighbour. Cut to this all over, a piece is drawn no better and has twice the triangles added to it. */
const EDGE = 1 / 4;
/** As a cosine: nine degrees. */
const TURNS = Math.cos((9 * Math.PI) / 180);
/** And cut again where it turns inward by more than this between two points, as a cosine: sixteen degrees. */
const BENDS = Math.cos((16 * Math.PI) / 180);
/** But never finer than this. */
const FINEST = 1 / 14;
/** A blend narrower than this is not worth cutting or moving for. */
const FAINT = 0.03;
/** Past the seam a surface sinks this far under its neighbour: two that lay on each other would each be drawn in patches, and shade each other. */
const SINK = 0.04;
/** And it takes this far past the seam to get there. */
const SINKS = 0.7;
/** How far a vertex must have slid before it hangs back more than that: a cut edge's length and half as much again, so that the edge which crosses the seam lies along the shape from end to end. */
const LIES = 0.36;
/** How far for it to hang back altogether. */
const HANGS = 0.65;
/** And how far for it to be left where it was. */
const UNDER = 0.9;
/** The furthest a vertex is ever moved. */
const FURTHEST = 0.6;
/** How near the surface a solve must come. */
const SOLVED = 0.003;
/** How near the surface of another part a wire's end must be to count as buried, in its own gauge. */
const BURIED = 0.05;
/** What is done with a buried end: made round. */
const ROUND = 1;
/** How much further than need be a part is looked for, to know how clear of it the points round about are. */
const CLEAR = 1;

const smooth = (t: number) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));

/**
 * The same work as `blendParts`, stopping now and then so that a worker can
 * see whether anybody still wants the answer.
 *
 * Some parts are one mesh made of several surfaces that run through each other:
 * a claw setting is a ring and its claws. The distance to such a mesh is wrong
 * wherever they overlap, since the nearest surface may be one inside another,
 * and the crossings are joins like any other. So each surface is blended as a
 * part of its own, and the part put together again after.
 */
export function* blendSteps(request: BlendRequest, cache: BlendCache): Generator<void, BlendAnswer> {
  const started = performance.now();
  const meshes: Mesh[] = [], numbered = new Map<Mesh, number>();
  const number = (mesh: Mesh) => {
    let at = numbered.get(mesh);
    if (at === undefined) { at = meshes.length; numbered.set(mesh, at); meshes.push(mesh); }
    return at;
  };
  /** Which pieces each placement was taken into. */
  const pieces: number[][] = [];
  const placements: BlendRequest['placements'] = [];
  for (const p of request.placements) {
    const mesh = request.meshes[p.mesh];
    let shells = p.casts ? cache.shells.get(mesh) : [mesh];
    if (!shells) { cache.shells.set(mesh, shells = shellsOf(mesh)); yield; }
    pieces.push(shells.map((shell) => placements.push({ ...p, mesh: number(shell) }) - 1));
  }
  const answer = yield* blendPieces({ ...request, meshes, placements }, cache);

  const of = new Int32Array(request.placements.length).fill(-1);
  const out: Mesh[] = [], put = new Map<string, number>();
  let triangles = 0;
  pieces.forEach((taken, i) => {
    if (taken.every((piece) => answer.of[piece] < 0)) return;
    const key = `${request.placements[i].mesh}:${taken.map((piece) => answer.of[piece]).join()}`;
    let at = put.get(taken.length > 1 ? key : `${answer.of[taken[0]]}`);
    if (at === undefined) {
      at = out.length;
      put.set(taken.length > 1 ? key : `${answer.of[taken[0]]}`, at);
      const made = taken.map((piece) => (answer.of[piece] < 0 ? meshes[placements[piece].mesh] : answer.meshes[answer.of[piece]]));
      const whole = made.length > 1 ? mergeMeshes(made) : made[0];
      if (made.length > 1) {
        const from = request.meshes[request.placements[i].mesh];
        if (from.uvSpan) whole.uvSpan = from.uvSpan;
        if (from.engravePeriod !== undefined) whole.engravePeriod = from.engravePeriod;
      }
      out.push(whole);
      triangles += whole.indices.length / 3;
    }
    of[i] = at;
  });
  return { meshes: out, of, lookups: answer.lookups, triangles, ms: performance.now() - started };
}

/** The surfaces a mesh is made of, those that share no point with each other; the mesh itself where it is only one. */
function shellsOf(mesh: Mesh): Mesh[] {
  const { of: weld, count } = weldPositions(mesh.positions);
  const parent = Int32Array.from({ length: count }, (_, i) => i);
  const root = (i: number) => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  const I = mesh.indices;
  for (let t = 0; t < I.length; t += 3) {
    const a = root(weld[I[t]]);
    parent[root(weld[I[t + 1]])] = a;
    parent[root(weld[I[t + 2]])] = a;
  }
  const groups = new Map<number, number[]>();
  for (let t = 0; t < I.length; t += 3) {
    const key = root(weld[I[t]]);
    const held = groups.get(key);
    if (held) held.push(t); else groups.set(key, [t]);
  }
  if (groups.size < 2) return [mesh];
  return [...groups.values()].map((triangles) => {
    // its vertices in the order the whole mesh has them
    const from = [...new Set(triangles.flatMap((t) => [I[t], I[t + 1], I[t + 2]]))].sort((a, b) => a - b);
    const to = new Map(from.map((v, i) => [v, i]));
    const indices = new Uint32Array(triangles.length * 3);
    triangles.forEach((t, i) => { for (let k = 0; k < 3; k++) indices[i * 3 + k] = to.get(I[t + k])!; });
    const pick = (values: Float32Array, w: number) => {
      const out = new Float32Array(from.length * w);
      from.forEach((v, i) => { for (let k = 0; k < w; k++) out[i * w + k] = values[v * w + k]; });
      return out;
    };
    const shell: Mesh = { positions: pick(mesh.positions, 3), normals: pick(mesh.normals, 3), uvs: pick(mesh.uvs, 2), indices };
    if (mesh.enamel) shell.enamel = pick(mesh.enamel, 1);
    if (mesh.cap) shell.cap = pick(mesh.cap, 1);
    if (mesh.engrave) shell.engrave = pick(mesh.engrave, 2);
    if (mesh.uvSpan) shell.uvSpan = mesh.uvSpan;
    if (mesh.engravePeriod !== undefined) shell.engravePeriod = mesh.engravePeriod;
    return shell;
  });
}

function* blendPieces(request: BlendRequest, cache: BlendCache): Generator<void, BlendAnswer> {
  const started = performance.now();
  const n = request.placements.length;
  const of = new Int32Array(n).fill(-1);

  // Everything below is done in an order taken from the parts themselves, never
  // from the order they were listed in: the same piece, the same answer.
  const order = canonical(request);

  const counted = new Map<MeshDistance, number>();
  const fieldOf = (mesh: Mesh) => {
    let field = cache.fields.get(mesh);
    if (!field) cache.fields.set(mesh, field = new MeshDistance(mesh));
    if (!counted.has(field)) counted.set(field, field.lookups);
    return field;
  };

  const meshes: Mesh[] = [];
  const solids: Solid[] = [];
  /** Which placement each solid is. */
  const places: number[] = [];
  for (const i of order) {
    const p = request.placements[i];
    if (!p.casts) continue;
    const mesh = request.meshes[p.mesh];
    solids.push(solid(mesh, p.matrix, { metal: p.metal, anchors: p.anchors, field: fieldOf(mesh) }));
    places.push(i);
    yield;
  }

  // --- wire ends buried in another part are seen to, before anything is found ---
  /** For each solid, a byte for each end: nought as it is, `ROUND`, or that many more quarters of its radius to draw it back by. */
  const buried = new Int32Array(solids.length);
  const made: Mesh[] = solids.map((_, s) => request.meshes[request.placements[places[s]].mesh]);
  const distanceTo = (B: Solid, at: Vec3) => {
    const q = transformPoint(B.inverse, at);
    B.field.nearest(q[0], q[1], q[2]);
    return B.field.distance * B.scale;
  };
  /** The first solid but `s` that a point is in, or within `within` of the surface of. */
  const holding = (s: number, at: Vec3, within: number) =>
    solids.find((B, t) => t !== s && outside(B.box, at[0], at[1], at[2]) <= within && distanceTo(B, at) < within);
  for (let s = 0; s < solids.length; s++) {
    const p = request.placements[places[s]];
    const A = solids[s];
    for (let e = 0; e < p.ends.length; e++) {
      const at = p.ends[e].at, holder = holding(s, transformPoint(p.matrix, at), BURIED * A.field.gauge * A.scale);
      const end = holder && wireEnd(made[s], at, p.ends[e].axis);
      if (!end) continue;
      if (holding(s, transformPoint(p.matrix, end.crown), 0)) { buried[s] |= ROUND << (8 * e); continue; }
      // The dome would come out on the far side of what holds this end, as a
      // stalk's would that is flush with the top of a flower's floor. That end
      // is drawn back instead, to where it is deepest
      let deepest = distanceTo(holder, transformPoint(p.matrix, at)), back = 0;
      for (let q = 1; q <= 16; q++) {
        const by = (q / 4) * end.height;
        const d = distanceTo(holder, transformPoint(p.matrix, at.map((v, k) => v - end.outward[k] * by) as Vec3));
        if (d < deepest - 0.01 * end.height * A.scale) { deepest = d; back = q; }
      }
      if (back) buried[s] |= (ROUND + back) << (8 * e);
    }
  }
  for (let s = 0; s < solids.length; s++) {
    if (!buried[s]) continue;
    const p = request.placements[places[s]];
    const from = request.meshes[p.mesh];
    let byEnds = cache.rounded.get(from);
    if (!byEnds) cache.rounded.set(from, byEnds = new Map());
    let mesh = byEnds.get(buried[s]);
    if (!mesh) {
      mesh = from;
      for (let e = 0; e < p.ends.length; e++) {
        const how = (buried[s] >> (8 * e)) & 255;
        const { at, axis } = p.ends[e];
        if (how === ROUND) mesh = roundEnd(mesh, at, axis);
        else if (how) mesh = drawEndBack(mesh, at, axis, (how - ROUND) / 4);
      }
      byEnds.set(buried[s], mesh);
    }
    if (mesh === from) { buried[s] = 0; continue; }
    made[s] = mesh;
    solids[s] = solid(mesh, p.matrix, { metal: p.metal, anchors: p.anchors, field: fieldOf(mesh) });
    yield;
  }

  const joins = yield* joinSteps(solids, request.strength);
  yield;

  const mine: Join[][] = solids.map(() => []);
  for (const join of joins) { mine[join.a].push(join); mine[join.b].push(join); }

  const shared = new Map<string, Array<{ like: Likeness; mesh: number }>>();
  for (let s = 0; s < solids.length; s++) {
    let out = -1;
    if (mine[s].length) {
      const near = relevant(joins, mine[s]);
      const like = likeness(s, near, solids, places, request, buried);
      let bucket = shared.get(like.key);
      if (!bucket) shared.set(like.key, bucket = []);
      const same = bucket.find((other) => alike(other.like, like, solids[s].field.gauge));
      if (same) out = same.mesh;
      else {
        const mesh = yield* blendOne(s, solids, mine[s], near, made[s]);
        if (mesh) { out = meshes.length; meshes.push(mesh); }
        else if (buried[s]) { out = meshes.length; meshes.push(made[s]); }
        bucket.push({ like, mesh: out });
      }
    } else if (buried[s]) {
      out = meshes.indexOf(made[s]);
      if (out < 0) { out = meshes.length; meshes.push(made[s]); }
    }
    of[places[s]] = out;
    yield;
  }

  let lookups = 0;
  for (const [field, before] of counted) lookups += field.lookups - before;
  let triangles = 0;
  for (const mesh of meshes) triangles += mesh.indices.length / 3;
  return { meshes, of, lookups, triangles, ms: performance.now() - started };
}

/** How far a point is from a box, min then max, along the axis it is furthest out on. */
function outside(box: Float64Array, x: number, y: number, z: number): number {
  return Math.max(box[0] - x, x - box[3], box[1] - y, y - box[4], box[2] - z, z - box[5]);
}

/** The placements' indices in an order that depends only on what and where they are. */
function canonical(request: BlendRequest): number[] {
  const compare = (i: number, j: number) => {
    const a = request.placements[i], b = request.placements[j];
    for (let k = 0; k < 16; k++) if (a.matrix[k] !== b.matrix[k]) return a.matrix[k] - b.matrix[k];
    if (a.metal !== b.metal) return a.metal < b.metal ? -1 : 1;
    if (a.mesh === b.mesh) return 0;
    const p = request.meshes[a.mesh], q = request.meshes[b.mesh];
    if (p.positions.length !== q.positions.length) return p.positions.length - q.positions.length;
    if (p.indices.length !== q.indices.length) return p.indices.length - q.indices.length;
    for (let k = 0; k < p.positions.length; k++) if (p.positions[k] !== q.positions[k]) return p.positions[k] - q.positions[k];
    return 0;
  };
  return request.placements.map((_, i) => i).sort(compare);
}

/**
 * Every join that can be felt where a part's own are: those with a point of
 * crease near enough to one of theirs for both to reach the same place. It is
 * judged by distance and not by boxes, so that copies of one join turned
 * differently round a flower are told the same things.
 */
function relevant(joins: Join[], own: Join[]): Join[] {
  return joins.filter((j) => own.some((o) => j === o || creasesWithin(j, o, j.reach + o.reach)));
}

function creasesWithin(a: Join, b: Join, within: number): boolean {
  // the boxes are the creases' own, widened by each reach
  for (let k = 0; k < 3; k++) if (a.box[k] > b.box[k + 3] || a.box[k + 3] < b.box[k]) return false;
  const p = a.points, q = b.points, most = within * within;
  for (let i = 0; i < p.length; i += 4) {
    for (let j = 0; j < q.length; j += 4) {
      if ((p[i] - q[j]) ** 2 + (p[i + 1] - q[j + 1]) ** 2 + (p[i + 2] - q[j + 2]) ** 2 < most) return true;
    }
  }
  return false;
}

// ---- repeated joins, worked out once ----

/** What a part's blend depends on, told from its own point of view. */
interface Likeness {
  key: string;
  /** For each join near it: how its two parts are turned and scaled, and where they and their anchors are. */
  joins: Array<{ name: string; turned: number[]; placed: number[] }>;
  scale: number;
}

function likeness(
  s: number, near: Join[], solids: Solid[], places: number[], request: BlendRequest, buried: Int32Array,
): Likeness {
  const A = solids[s];
  const name = (t: number) => `${request.placements[places[t]].mesh}.${buried[t]}${t === s ? '*' : ''}`;
  const entries = near.map((join) => {
    const sheets = solids[join.a].sheet && solids[join.b].sheet;
    const sides = [join.a, join.b].map((t) => {
      const rel = multiply(A.inverse, solids[t].matrix);
      const placed = [rel[12], rel[13], rel[14]];
      if (sheets) for (const anchor of solids[t].anchors) placed.push(...transformPoint(A.inverse, anchor));
      return { name: name(t), turned: [0, 1, 2, 4, 5, 6, 8, 9, 10].map((k) => rel[k]), placed };
    });
    // which of the two came first in the piece is nothing to this part: put them in an order of their own
    // (rounded to whole hundredths, so that nought and a hair under it read alike)
    const order = (side: typeof sides[number]) => `${side.name} ${side.placed.concat(side.turned).map((v) => Math.round(v * 100) + 0).join(' ')}`;
    if (order(sides[1]) < order(sides[0])) sides.reverse();
    return {
      name: `${sides[0].name}-${sides[1].name}:${sides[0].placed.length}`,
      turned: sides[0].turned.concat(sides[1].turned),
      placed: sides[0].placed.concat(sides[1].placed),
    };
  });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { key: `${name(s)}|${entries.map((e) => e.name).join('|')}`, joins: entries, scale: A.scale };
}

/**
 * Two parts are blended alike if the same meshes stand round them in the same
 * places, in their own space. Copies round a ring differ by the rounding of
 * their matrices, about a millionth; a thousandth of the part's thickness, or
 * a ten-thousandth of a turn, is far above that and far below anything that
 * could be seen.
 */
function alike(a: Likeness, b: Likeness, gauge: number): boolean {
  if (Math.abs(a.scale - b.scale) > 1e-4 * a.scale) return false;
  const moved = 1e-3 * gauge;
  const close = (p: number[], q: number[], within: number) => p.every((v, i) => Math.abs(v - q[i]) <= within);
  // the keys match, so the two hold the same joins by name and in the same order
  const used = new Uint8Array(b.joins.length);
  return a.joins.every((p) => {
    const at = b.joins.findIndex((q, i) => !used[i] && p.name === q.name && close(p.turned, q.turned, 1e-4) && close(p.placed, q.placed, moved));
    if (at < 0) return false;
    used[at] = 1;
    return true;
  });
}

// ---- one part ----

/** A list of numbers that grows, kept in one typed array. */
class Floats {
  data: Float32Array;
  length: number;
  constructor(from: ArrayLike<number>, readonly width: number) {
    this.length = from.length / width;
    this.data = new Float32Array(Math.max(from.length * 2, 64));
    this.data.set(from);
  }
  /** Add the value half way between two, and return its place. */
  middle(a: number, b: number): number {
    const w = this.width;
    if ((this.length + 1) * w > this.data.length) {
      const bigger = new Float32Array(this.data.length * 2);
      bigger.set(this.data);
      this.data = bigger;
    }
    const d = this.data, at = this.length * w;
    for (let k = 0; k < w; k++) d[at + k] = (d[a * w + k] + d[b * w + k]) / 2;
    return this.length++;
  }
  done(): Float32Array { return this.data.slice(0, this.length * this.width); }
}

/** A number held for an unordered pair of whole numbers: the edges of a mesh. */
class Pairs {
  private keys = new Int32Array(2048).fill(-1);
  private values = new Int32Array(1024);
  private held = 0;
  /** What is held for (a, b), or `missing`. */
  get(a: number, b: number, missing: number): number {
    const at = this.slot(this.keys, a < b ? a : b, a < b ? b : a);
    return this.keys[at * 2] < 0 ? missing : this.values[at];
  }
  set(a: number, b: number, value: number) {
    if (this.held * 2 >= this.values.length) this.grow();
    const lo = a < b ? a : b, hi = a < b ? b : a;
    const at = this.slot(this.keys, lo, hi);
    if (this.keys[at * 2] < 0) { this.keys[at * 2] = lo; this.keys[at * 2 + 1] = hi; this.held++; }
    this.values[at] = value;
  }
  private slot(keys: Int32Array, lo: number, hi: number): number {
    const mask = keys.length / 2 - 1;
    let at = (Math.imul(lo, 0x9e3779b1) ^ Math.imul(hi, 0x85ebca6b)) >>> 7 & mask;
    while (keys[at * 2] >= 0 && (keys[at * 2] !== lo || keys[at * 2 + 1] !== hi)) at = (at + 1) & mask;
    return at;
  }
  private grow() {
    const keys = new Int32Array(this.keys.length * 2).fill(-1);
    const values = new Int32Array(this.values.length * 2);
    for (let i = 0; i < this.values.length; i++) {
      const lo = this.keys[i * 2];
      if (lo < 0) continue;
      const at = this.slot(keys, lo, this.keys[i * 2 + 1]);
      keys[at * 2] = lo; keys[at * 2 + 1] = this.keys[i * 2 + 1]; values[at] = this.values[i];
    }
    this.keys = keys;
    this.values = values;
  }
}

/**
 * The parts near one, sorted into cells by where each could be felt: its box,
 * widened by the widest blend it has. A part in a crowd of stamens has a
 * hundred near it and any one point is near a dozen.
 */
class Cells {
  private readonly low = [Infinity, Infinity, Infinity];
  private readonly step = [1, 1, 1];
  private readonly dims = [1, 1, 1];
  private readonly lists: number[][];
  private readonly all: number[];

  /** Cells over the asking part's own joins, which is where it is asked about. */
  constructor(own: Join[], boxes: Float64Array[], widths: Float64Array) {
    this.all = boxes.map((_, i) => i);
    const high = [-Infinity, -Infinity, -Infinity];
    let finest = Infinity;
    for (const j of own) {
      for (let k = 0; k < 3; k++) { this.low[k] = Math.min(this.low[k], j.box[k]); high[k] = Math.max(high[k], j.box[k + 3]); }
      finest = Math.min(finest, j.width);
    }
    for (let k = 0; k < 3; k++) {
      this.dims[k] = Math.max(1, Math.min(24, Math.ceil((high[k] - this.low[k]) / finest)));
      this.step[k] = (high[k] - this.low[k]) / this.dims[k] || 1;
    }
    this.lists = Array.from({ length: this.dims[0] * this.dims[1] * this.dims[2] }, () => []);
    const cell = (v: number, k: number) => Math.max(0, Math.min(this.dims[k] - 1, Math.floor((v - this.low[k]) / this.step[k])));
    boxes.forEach((box, at) => {
      const w = widths[at];
      for (let k = 0; k < 3; k++) if (box[k] - w > high[k] || box[k + 3] + w < this.low[k]) return;
      for (let z = cell(box[2] - w, 2); z <= cell(box[5] + w, 2); z++) {
        for (let y = cell(box[1] - w, 1); y <= cell(box[4] + w, 1); y++) {
          for (let x = cell(box[0] - w, 0); x <= cell(box[3] + w, 0); x++) {
            this.lists[x + this.dims[0] * (y + this.dims[1] * z)].push(at);
          }
        }
      }
    });
  }

  /** The parts that could be felt at a point: all of them, outside the cells. */
  at(x: number, y: number, z: number): number[] {
    const i = Math.floor((x - this.low[0]) / this.step[0]);
    const j = Math.floor((y - this.low[1]) / this.step[1]);
    const k = Math.floor((z - this.low[2]) / this.step[2]);
    if (i < 0 || j < 0 || k < 0 || i >= this.dims[0] || j >= this.dims[1] || k >= this.dims[2]) return this.all;
    return this.lists[i + this.dims[0] * (j + this.dims[1] * k)];
  }
}

/**
 * F, the blended shape, as asked from near one part: its value at a point, and
 * the share each nearby part has in it there, which the normals are mixed by.
 *
 * The parts are numbered here from nought, the asking one first, in the order
 * the whole piece gives them.
 */
class Shape {
  /** Each part's place among the solids. */
  private readonly of: number[];
  /** For each part, its joins, widest first. */
  private readonly joined: number[][];
  /** Which join two parts have, one more than it, nought for none. */
  private readonly between: Int32Array;
  private readonly widest: Float64Array;
  private readonly withSelf: Uint8Array;
  private readonly cells: Cells;
  private readonly hints: Int32Array;
  // where each part was last looked up, and how far off it is known to have been
  private readonly seen: Float64Array;
  private readonly clear: Float64Array;

  // a join's width at the point in hand, worked out once, when first wanted
  private readonly width: Float64Array;
  private readonly widthFor: Int32Array;
  // the parts in the fold at the point in hand, nearest first
  private readonly ids: Int32Array;
  private readonly distances: Float64Array;
  private readonly shares: Float64Array;
  private count = 0;
  private asked = 0;

  /** Left by `at`: the asking part's own distance, the nearest other's, and the shading normals. */
  own = 0;
  other = Infinity;
  readonly normals: Float64Array;
  private readonly spare: Float64Array;

  constructor(
    self: number,
    private readonly solids: Solid[],
    private readonly near: Join[],
    own: Join[],
  ) {
    const members = new Set<number>();
    for (const j of near) { members.add(j.a); members.add(j.b); }
    members.delete(self);
    this.of = [self, ...[...members].sort((a, b) => a - b)];
    const local = new Map(this.of.map((s, i) => [s, i]));
    const n = this.of.length;
    this.joined = Array.from({ length: n }, () => []);
    this.widest = new Float64Array(n);
    this.withSelf = new Uint8Array(n);
    this.between = new Int32Array(n * n);
    near.forEach((join, j) => {
      const a = local.get(join.a)!, b = local.get(join.b)!;
      this.joined[a].push(j);
      this.joined[b].push(j);
      this.between[a * n + b] = this.between[b * n + a] = j + 1;
      this.widest[a] = Math.max(this.widest[a], join.width);
      this.widest[b] = Math.max(this.widest[b], join.width);
      if (!a) this.withSelf[b] = 1;
      if (!b) this.withSelf[a] = 1;
    });
    for (const joins of this.joined) joins.sort((i, j) => near[j].width - near[i].width || i - j);
    this.cells = new Cells(own, this.of.slice(1).map((s) => solids[s].box), this.widest.slice(1));
    this.hints = new Int32Array(n).fill(-1);
    this.seen = new Float64Array(n * 3);
    this.clear = new Float64Array(n).fill(-Infinity);
    this.width = new Float64Array(near.length);
    this.widthFor = new Int32Array(near.length);
    this.ids = new Int32Array(n);
    this.distances = new Float64Array(n);
    this.shares = new Float64Array(n);
    this.normals = new Float64Array(n * 3);
    this.spare = new Float64Array(n * 3);
  }

  /** The signed distance from a world point to one solid. */
  distance(s: number, x: number, y: number, z: number, hint = -1, within = Infinity): number {
    const S = this.solids[s], m = S.inverse;
    S.field.nearest(
      m[0] * x + m[4] * y + m[8] * z + m[12],
      m[1] * x + m[5] * y + m[9] * z + m[13],
      m[2] * x + m[6] * y + m[10] * z + m[14],
      hint,
      within / S.scale,
    );
    return S.field.distance * S.scale;
  }

  /** The distance to the part numbered `i` here, leaving its normal in `spare` if asked. */
  private lookup(i: number, x: number, y: number, z: number, within = Infinity): number {
    const s = this.of[i];
    // a limit below nought asks only about how deep inside: there is no going by nearness then
    let d = this.distance(s, x, y, z, this.hints[i], within > 0 ? within : Infinity);
    const S = this.solids[s], f = S.field;
    // Nothing within reach means far off, unless the point is deeper inside the
    // box than the reach: then it may be deeper than that inside the part too
    if (d === Infinity && -outside(S.box, x, y, z) >= within) d = this.distance(s, x, y, z, this.hints[i]);
    if (d === Infinity) return d;
    this.hints[i] = f.triangle;
    {
      const m = S.matrix;
      const nx = m[0] * f.nx + m[4] * f.ny + m[8] * f.nz;
      const ny = m[1] * f.nx + m[5] * f.ny + m[9] * f.nz;
      const nz = m[2] * f.nx + m[6] * f.ny + m[10] * f.nz;
      const l = Math.hypot(nx, ny, nz) || 1;
      this.spare[i * 3] = nx / l; this.spare[i * 3 + 1] = ny / l; this.spare[i * 3 + 2] = nz / l;
    }
    return d;
  }

  /** No blend a part has is wider than this at a point. */
  private reachOf(i: number, x: number, y: number, z: number): number {
    const joins = this.joined[i];
    let most = 0;
    for (let e = 0; e < joins.length; e++) {
      const join = this.near[joins[e]];
      if (join.width <= most) break;
      const w = join.widthBound(x, y, z);
      if (w > most) most = w;
    }
    return most;
  }

  private widthOf(j: number, x: number, y: number, z: number): number {
    if (this.widthFor[j] !== this.asked) {
      this.widthFor[j] = this.asked;
      this.width[j] = this.near[j].widthAt(x, y, z);
    }
    return this.width[j];
  }

  /** How many parts had a say at the last point, and which, with each one's share and normal. */
  get parts() { return this.count; }
  isSelf(i: number) { return this.ids[i] === 0; }
  share(i: number) { return this.shares[i]; }

  /** The sine of the angle between the asking part's surface and the nearest other's, at the last point; never quite nothing. */
  parting(): number {
    let self = -1, other = -1;
    for (let i = 0; i < this.count; i++) {
      if (this.isSelf(i)) self = i;
      else if (other < 0) other = i;
    }
    if (self < 0 || other < 0) return 1;
    const n = this.normals, a = self * 3, b = other * 3;
    const cos = n[a] * n[b] + n[a + 1] * n[b + 1] + n[a + 2] * n[b + 2];
    return Math.max(0.08, Math.sqrt(Math.max(0, 1 - cos * cos)));
  }

  /** F at a world point, leaving each part's share in it and its normal there. */
  at(x: number, y: number, z: number): number {
    const ids = this.ids, d = this.distances;
    this.asked++;
    const own = this.lookup(0, x, y, z);
    this.own = own;
    this.other = Infinity;
    ids[0] = 0;
    d[0] = own;
    let kept = 1;
    /** The nearest so far. One further than this by its whole blend has no share in the fold. */
    let least = own;
    const listed = this.cells.at(x, y, z);
    for (let c = 0; c < listed.length; c++) {
      const i = listed[c] + 1;
      // too far off to touch the fold: its box says so without a lookup
      const off = outside(this.solids[this.of[i]].box, x, y, z);
      if (off >= own + this.widest[i]) continue;
      // the widest any blend of it is just here; with none it has no say
      const reach = this.reachOf(i, x, y, z);
      if (!reach) continue;
      // one joined to the asking part is wanted as well for being the nearest such
      const within = Math.max(least + reach, this.withSelf[i] ? Math.min(own + reach, this.other) : -Infinity);
      if (off >= within) continue;
      // no distance changes by more than the way gone: a part that was well
      // clear of the last point asked about is clear of one beside it
      const seen = this.seen, clear = this.clear[i];
      if (clear > within) {
        const dx = x - seen[i * 3], dy = y - seen[i * 3 + 1], dz = z - seen[i * 3 + 2], spare = clear - within;
        if (dx * dx + dy * dy + dz * dz <= spare * spare) continue;
      }
      // so it is worth looking a little further than need be
      const looked = within + CLEAR * this.widest[i];
      const value = this.lookup(i, x, y, z, looked);
      seen[i * 3] = x; seen[i * 3 + 1] = y; seen[i * 3 + 2] = z;
      this.clear[i] = Math.min(value, looked);
      if (value >= within) continue;
      if (value < least) least = value;
      if (this.withSelf[i] && value < this.other) this.other = value;
      // kept nearest first, the earlier part first where two are as near
      let at = kept++;
      while (at > 0 && (d[at - 1] > value || (d[at - 1] === value && this.of[ids[at - 1]] > this.of[i]))) {
        d[at] = d[at - 1]; ids[at] = ids[at - 1];
        at--;
      }
      d[at] = value; ids[at] = i;
    }

    this.count = kept;

    // the fold, each part with the widest blend it has with any before it
    let value = d[0];
    this.shares[0] = 1;
    const n = this.of.length, between = this.between;
    for (let i = 1; i < kept; i++) {
      this.shares[i] = 0;
      const part = ids[i], gap = d[i] - value;
      if (gap >= this.widest[part]) continue;
      let k = 0;
      for (let h = 0; h < i; h++) {
        const join = between[part * n + ids[h]] - 1;
        if (join < 0) continue;
        const most = this.near[join].width;
        if (most <= k || most <= gap) continue;
        const w = this.widthOf(join, x, y, z);
        if (w > k) k = w;
      }
      if (gap >= k) continue;
      const u = (k - Math.abs(gap)) / k;
      value = Math.min(value, d[i]) - (u * u * k) / 4;
      const share = u / 2;
      for (let h = 0; h < i; h++) this.shares[h] *= 1 - share;
      this.shares[i] = share;
    }

    for (let i = 0; i < kept; i++) {
      const part = ids[i];
      if (part && this.shares[i] && d[i] < this.other) this.other = d[i];
      for (let c = 0; c < 3; c++) this.normals[i * 3 + c] = this.spare[part * 3 + c];
    }
    return value;
  }
}

/** One part's new mesh, or null where nothing about it changes. */
function* blendOne(s: number, solids: Solid[], own: Join[], near: Join[], mesh: Mesh): Generator<void, Mesh | null> {
  const A = solids[s], field = A.field, matrix = A.matrix, inverse = A.inverse;
  const positions = new Floats(mesh.positions, 3);
  const normals = new Floats(mesh.normals, 3);
  const uvs = new Floats(mesh.uvs, 2);
  const enamel = mesh.enamel ? new Floats(mesh.enamel, 1) : null;
  const cap = mesh.cap ? new Floats(mesh.cap, 1) : null;
  const engrave = mesh.engrave ? new Floats(mesh.engrave, 2) : null;
  const streams = [positions, normals, uvs, enamel, cap, engrave].filter((x): x is Floats => !!x);

  // --- the welded points: which vertex is a copy of which, the way each would move, and what is glazed ---
  const weld: number[] = Array.from(field.weld);
  const dirs: number[] = Array.from(field.pointNormals);
  const glazed: boolean[] = new Array(field.weldCount).fill(false);
  if (mesh.enamel) for (let v = 0; v < weld.length; v++) if (mesh.enamel[v] > 0.5) glazed[weld[v]] = true;

  const shape = new Shape(s, solids, near, own);
  const world = new Float64Array(3);
  const toWorld = (v: number) => {
    const p = positions.data, x = p[v * 3], y = p[v * 3 + 1], z = p[v * 3 + 2];
    world[0] = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12];
    world[1] = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13];
    world[2] = matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14];
    return world;
  };
  const partner = own.map((j) => (j.a === s ? j.b : j.a));
  let widest = 0;
  for (const j of own) widest = Math.max(widest, j.width);

  // ----- cut the triangles finer where the blend acts -----

  /** Whether the edge from `a` to `b` is longer than so much of the width of a blend that acts on it. */
  const tooLong = (a: number, b: number, most = COARSE): boolean => {
    const p = toWorld(a), ax = p[0], ay = p[1], az = p[2];
    const q = toWorld(b), bx = q[0], by = q[1], bz = q[2];
    const length = Math.hypot(bx - ax, by - ay, bz - az);
    const mx = (ax + bx) / 2, my = (ay + by) / 2, mz = (az + bz) / 2;
    const half = length / 2;
    for (let j = 0; j < own.length; j++) {
      const join = own[j];
      if (length <= join.width * most) continue;
      // an edge whose ball misses the join's box cannot be near it
      if (outside(join.box, mx, my, mz) > half) continue;
      let k = Math.max(join.widthAt(ax, ay, az), join.widthAt(mx, my, mz), join.widthAt(bx, by, bz));
      // a long edge can pass through a join that neither end nor middle is in
      for (let t = 0.125; t < 1 && length > join.width && k <= FAINT * join.width; t += 0.125) {
        k = Math.max(k, join.widthAt(ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t));
      }
      if (k <= FAINT * join.width) continue;
      // and only where the other part is close enough for the fold to feel it
      const other = solids[partner[j]];
      if (outside(other.box, mx, my, mz) > k + half) continue;
      // nothing further than either limit counts, so the lookup need not go further
      const d = shape.distance(partner[j], mx, my, mz, -1, Math.max(k, UNDER * join.width) + half);
      if (d < k + half && d > -(UNDER * join.width + half)) return true;
    }
    return false;
  };

  let indices: Uint32Array = keepAreas(mesh.indices, weld);
  let cut = false;
  /** Halve every edge that `needs` it, and the halves that still do, as many times over as `rounds`. */
  function* cutWhere(needs: (a: number, b: number) => boolean, rounds: number): Generator<void> {
    // a welded edge is decided once: -1 leave it, else the welded point made at its middle
    const decided = new Pairs();
    for (let round = 0; round < rounds; round++) {
      const middles = new Pairs();   // by vertex, so each side of a seam has its own copy
      const halve = (a: number, b: number): number => {
        const wa = weld[a], wb = weld[b];
        let w = decided.get(wa, wb, -2);
        if (w === -2) {
          w = -1;
          if (!(glazed[wa] && glazed[wb]) && needs(a, b)) {
            w = glazed.length;
            glazed.push(false);
            const x = dirs[wa * 3] + dirs[wb * 3], y = dirs[wa * 3 + 1] + dirs[wb * 3 + 1], z = dirs[wa * 3 + 2] + dirs[wb * 3 + 2];
            const l = Math.hypot(x, y, z) || 1;
            dirs.push(x / l, y / l, z / l);
          } else if (glazed[wa] && glazed[wb] && needs(a, b)) {
            // the rim of a glazed face: cut with its neighbours, and held still
            w = glazed.length;
            glazed.push(true);
            dirs.push(dirs[wa * 3], dirs[wa * 3 + 1], dirs[wa * 3 + 2]);
          }
          decided.set(wa, wb, w);
        }
        if (w < 0) return -1;
        let m = middles.get(a, b, -1);
        if (m < 0) {
          m = positions.middle(a, b);
          for (let i = 1; i < streams.length; i++) streams[i].middle(a, b);
          const d = normals.data, x = d[m * 3], y = d[m * 3 + 1], z = d[m * 3 + 2];
          const l = Math.hypot(x, y, z);
          if (l > 1e-6) { d[m * 3] = x / l; d[m * 3 + 1] = y / l; d[m * 3 + 2] = z / l; }
          else { d[m * 3] = d[a * 3]; d[m * 3 + 1] = d[a * 3 + 1]; d[m * 3 + 2] = d[a * 3 + 2]; }
          weld.push(w);
          if (enamel && enamel.data[m] > 0.5) glazed[w] = true;
          middles.set(a, b, m);
        }
        return m;
      };

      const next: number[] = [];
      let any = false;
      const span = (a: number, b: number) => {
        const p = positions.data;
        return (p[a * 3] - p[b * 3]) ** 2 + (p[a * 3 + 1] - p[b * 3 + 1]) ** 2 + (p[a * 3 + 2] - p[b * 3 + 2]) ** 2;
      };
      for (let t = 0; t < indices.length; t += 3) {
        if (t % 1500 === 1497) yield;
        const a = indices[t], b = indices[t + 1], c = indices[t + 2];
        const x = halve(a, b), y = halve(b, c), z = halve(c, a);
        if (x < 0 && y < 0 && z < 0) { next.push(a, b, c); continue; }
        any = true;
        if (x >= 0 && y >= 0 && z >= 0) next.push(a, x, z, x, b, y, z, y, c, x, y, z);
        else if (y < 0 && z < 0) next.push(a, x, c, x, b, c);
        else if (x < 0 && z < 0) next.push(a, b, y, a, y, c);
        else if (x < 0 && y < 0) next.push(a, b, z, z, b, c);
        // two cut: the corner between them comes off, and the rest is split the shorter way
        else if (z < 0) { next.push(x, b, y); if (span(a, y) < span(x, c)) next.push(a, x, y, a, y, c); else next.push(a, x, c, x, y, c); }
        else if (x < 0) { next.push(y, c, z); if (span(b, z) < span(y, a)) next.push(a, b, z, b, y, z); else next.push(a, b, y, a, y, z); }
        else { next.push(z, a, x); if (span(c, x) < span(z, b)) next.push(c, z, x, x, b, c); else next.push(z, x, b, z, b, c); }
      }
      if (!any) break;
      cut = true;
      indices = Uint32Array.from(next);
      yield;
    }
  }
  yield* cutWhere((a, b) => tooLong(a, b), 10);

  // ----- and put each point of it out along its normal onto the blend -----

  // per welded point, grown as more are made
  const move: number[] = [];      // how it moves, in the part's own space
  const others: number[] = [];    // the other parts' normals, weighted, in own space
  const mine: number[] = [];      // and the share left to the vertex's own
  const touched: boolean[] = [];
  const shown: boolean[] = [];    // on the blended shape, and not gone under a neighbour
  const facing: number[] = [];    // the way the shape faces there, in the world
  let moved = false;

  function* solve(): Generator<void> {
    const points = glazed.length, from = touched.length;
    /** A vertex at each of the points that are new. */
    const first = new Int32Array(points - from).fill(-1);
    for (let v = weld.length - 1; v >= 0; v--) if (weld[v] >= from) first[weld[v] - from] = v;
    for (let w = from; w < points; w++) {
      move.push(0, 0, 0); others.push(0, 0, 0); facing.push(0, 0, 0);
      mine.push(1); touched.push(false); shown.push(false);
    }

    for (let w = from; w < points; w++) {
      if (w % 200 === 199) yield;
      const v = first[w - from];
      if (v < 0 || glazed[w]) continue;
      const p = toWorld(v), px = p[0], py = p[1], pz = p[2];

      // is any blend of this part's own felt here?
      let strongest = 0;
      for (let j = 0; j < own.length; j++) {
        const k = own[j].widthAt(px, py, pz);
        const share = k / own[j].width;
        if (share <= strongest || share <= 0.01) continue;
        const other = solids[partner[j]];
        if (outside(other.box, px, py, pz) >= k) continue;
        const deepest = (UNDER + FURTHEST) * own[j].width;
        const d = shape.distance(partner[j], px, py, pz, -1, Math.max(k, deepest));
        if (d < k && d > -deepest) strongest = share;
      }
      if (!strongest) continue;

      // the way out, in the world
      const n = transformDirection(matrix, [dirs[w * 3], dirs[w * 3 + 1], dirs[w * 3 + 2]]);
      const nl = Math.hypot(n[0], n[1], n[2]);
      if (!(nl > 1e-6)) continue;
      const nx = n[0] / nl, ny = n[1] / nl, nz = n[2] / nl;

      const solved = SOLVED * widest, furthest = FURTHEST * widest;
      const f0 = shape.at(px, py, pz);
      if (f0 >= -solved) continue;
      const other0 = shape.other, most = UNDER * widest;
      // already under a neighbour. No way out from here comes up on this part's
      // own side of the seam, since the neighbour's distance grows no faster
      const hidden = other0 <= 0;
      // and so far under that it would only be left where it is
      if (hidden && -f0 >= most) continue;

      // F rises on the way out: step by it until it is passed, then close in
      let t0 = 0, v0 = f0, t = 0, value = f0;
      if (!hidden) { t = Math.min(-f0, furthest); value = shape.at(px + nx * t, py + ny * t, pz + nz * t); }
      let t1 = -1, v1 = 0, side = 0;
      for (let it = 0; it < 12 && !hidden && Math.abs(value) > solved; it++) {
        if (value > 0) {
          t1 = t; v1 = value;
          if (side > 0) v0 /= 2;
          side = 1;
        } else {
          if (t >= furthest && t1 < 0) break;
          if (t1 >= 0) {
            t0 = t; v0 = value;
            if (side < 0) v1 /= 2;
            side = -1;
          }
        }
        let next: number;
        if (t1 >= 0) next = t0 - (v0 * (t1 - t0)) / (v1 - v0);
        else {
          const slope = t > t0 ? (value - v0) / (t - t0) : 1;
          next = t - value / Math.max(slope, 0.25);
          t0 = t; v0 = value;
        }
        t = Math.min(furthest, Math.max(0, next));
        value = shape.at(px + nx * t, py + ny * t, pz + nz * t);
      }

      // whose is this place? The last point evaluated is the one solved, so its
      // shares and normals are in hand
      let gx = nx * t, gy = ny * t, gz = nz * t, keep = 1;
      // a vertex that came straight out faces its own way still, crisp edges and
      // all; one that slid has left the place its normal was true of
      let strayed = 0;
      if (hidden || shape.own > shape.other || value < -solved * 2) {
        // Past the seam: the way out crosses into the neighbour before it is on
        // the shape. Go only to where the two are as near as each other
        let m = 0;
        if (other0 > 0) {
          // a neighbour out of reach is as good as a blend's width off: beside a part
          // that runs through itself the distance can jump from near to nowhere
          let lo = 0, hi = t, below = Math.max(-other0, -widest), above = shape.own - shape.other;
          if (above > 0) {
            m = hi;
            for (let it = 0; it < 6 && Math.abs(above) > solved; it++) {
              m = Math.min(hi, Math.max(lo, lo - (below * (hi - lo)) / (above - below)));
              shape.at(px + nx * m, py + ny * m, pz + nz * m);
              const h = Math.max(shape.own - shape.other, -widest);
              if (h > 0) { hi = m; above = h; } else { lo = m; below = h; if (-h <= solved) break; }
            }
          } else m = t;
        }
        // and from there up the shape's own slope, which in a narrow wedge is
        // across both surfaces and out between them, until it is reached
        const mx = px + nx * m, my = py + ny * m, mz = pz + nz * m;
        let x = mx, y = my, z = mz, slid = 0, f = hidden ? f0 : shape.at(x, y, z);
        for (let it = 0; it < 10 && Math.abs(f) > solved && slid < most; it++) {
          let sx = 0, sy = 0, sz = 0;
          const nrm = shape.normals;
          for (let i = 0; i < shape.parts; i++) {
            const share = shape.share(i);
            sx += nrm[i * 3] * share; sy += nrm[i * 3 + 1] * share; sz += nrm[i * 3 + 2] * share;
          }
          const slope = Math.hypot(sx, sy, sz);
          // two surfaces face to face: there is no way out between them. Nor is there
          // any use in going on where what is left is more than is allowed
          if (slope < 0.05 || slid - f >= most) { slid = most; break; }
          // the width changes on the way, so a step can go past: the next comes back
          const step = Math.max(-widest / 4, Math.min(-f / slope, widest / 4));
          x += (sx / slope) * step; y += (sy / slope) * step; z += (sz / slope) * step;
          slid += step;
          f = shape.at(x, y, z);
        }
        if (f < -solved * 4) slid = most;
        if (slid >= most) continue;
        // Those just past the seam come right up and lie with their neighbour's;
        // the further one had to slide the further it hangs back, and the last
        // are where they were, so the surface goes under in one sweep
        const depth = slid / widest;
        const back = smooth((depth - LIES) / (HANGS - LIES));
        // how far past the seam this is, along the surface: two that cross at a
        // glance part slowly, and a vertex a hair under may be a long way in
        const under = SINK * widest * smooth(slid / shape.parting() / (SINKS * widest));
        const down = [0, 0, 0];
        for (let i = 0; i < shape.parts; i++) for (let k = 0; k < 3; k++) down[k] -= shape.normals[i * 3 + k] * shape.share(i);
        const sunk = under / (Math.hypot(down[0], down[1], down[2]) || 1);
        // a blend too faint to see moves nothing hidden
        keep = (1 - smooth((depth - HANGS) / (UNDER - HANGS))) * smooth(strongest / 0.1);
        gx = (mx + (x - mx) * (1 - back) + down[0] * sunk - px) * keep;
        gy = (my + (y - my) * (1 - back) + down[1] * sunk - py) * keep;
        gz = (mz + (z - mz) * (1 - back) + down[2] * sunk - pz) * keep;
        keep *= 1 - smooth((depth - LIES) / (HANGS - LIES));
        strayed = smooth(depth / EDGE);
      }

      let ox = 0, oy = 0, oz = 0, left = 1;
      const nrm = shape.normals;
      for (let i = 0; i < shape.parts; i++) {
        for (let k = 0; k < 3; k++) facing[w * 3 + k] += nrm[i * 3 + k] * shape.share(i);
        const share = shape.share(i) * keep * (shape.isSelf(i) ? strayed : 1);
        if (!share) continue;
        const m = transformDirection(inverse, [nrm[i * 3], nrm[i * 3 + 1], nrm[i * 3 + 2]]);
        const l = Math.hypot(m[0], m[1], m[2]) || 1;
        ox += (m[0] / l) * share; oy += (m[1] / l) * share; oz += (m[2] / l) * share;
        left -= share;
      }
      if (!gx && !gy && !gz && left > 0.999) continue;
      touched[w] = true;
      shown[w] = keep > 0.99;
      moved = true;
      const step = transformDirection(inverse, [gx, gy, gz]);
      move[w * 3] = step[0]; move[w * 3 + 1] = step[1]; move[w * 3 + 2] = step[2];
      others[w * 3] = ox; others[w * 3 + 1] = oy; others[w * 3 + 2] = oz;
      mine[w] = left;
    }
  }
  yield* solve();

  // ----- finer where the shape turns, or the surface goes under -----

  /** The way a point faces: the shape's where it is on it, the part's own elsewhere. */
  const faces = (w: number): Vec3 => {
    const n: Vec3 = touched[w] ? [facing[w * 3], facing[w * 3 + 1], facing[w * 3 + 2]] : transformDirection(matrix, [dirs[w * 3], dirs[w * 3 + 1], dirs[w * 3 + 2]]);
    const l = Math.hypot(n[0], n[1], n[2]) || 1;
    return [n[0] / l, n[1] / l, n[2] / l];
  };
  /** Whether one edge of the first cut is too much for one line to draw. */
  const turns = (a: number, b: number): boolean => {
    const wa = weld[a], wb = weld[b];
    if (!touched[wa] && !touched[wb]) return false;
    if (shown[wa] === shown[wb]) {
      // under a neighbour, where nobody sees it
      if (!shown[wa]) return false;
      const p = faces(wa), q = faces(wb);
      if (p[0] * q[0] + p[1] * q[1] + p[2] * q[2] >= TURNS) return false;
    }
    return tooLong(a, b, EDGE);
  };
  if (moved) { yield* cutWhere(turns, 1); yield* solve(); }

  // ----- finer still where the shape turns in on itself, as the bottom of a wedge does -----

  /** Whether the shape bends inward too far between two points of it to be drawn by one edge. */
  const tooSharp = (a: number, b: number): boolean => {
    const wa = weld[a], wb = weld[b];
    if (!touched[wa] || !touched[wb] || !(shown[wa] || shown[wb])) return false;
    let dot = 0, la = 0, lb = 0;
    for (let k = 0; k < 3; k++) { dot += facing[wa * 3 + k] * facing[wb * 3 + k]; la += facing[wa * 3 + k] ** 2; lb += facing[wb * 3 + k] ** 2; }
    if (dot >= BENDS * Math.sqrt(la * lb)) return false;
    // from where the two were, by how each moved, to where they are
    const p = positions.data;
    const own = transformDirection(matrix, [0, 1, 2].map((k) => p[b * 3 + k] + move[wb * 3 + k] - p[a * 3 + k] - move[wa * 3 + k]) as Vec3);
    let inward = 0;
    for (let k = 0; k < 3; k++) inward += own[k] * (facing[wb * 3 + k] / Math.sqrt(lb) - facing[wa * 3 + k] / Math.sqrt(la));
    if (inward >= 0) return false;
    const q = toWorld(a), x = q[0], y = q[1], z = q[2], e = toWorld(b);
    return Math.hypot(e[0] - x, e[1] - y, e[2] - z) > widest * FINEST;
  };
  for (let round = 0; round < 2 && moved; round++) {
    const had = glazed.length;
    yield* cutWhere(tooSharp, 1);
    if (glazed.length === had) break;
    yield* solve();
  }

  if (!moved && !cut) return null;

  const P = positions.data, N = normals.data;
  for (let v = 0; v < weld.length; v++) {
    const w = weld[v];
    if (!touched[w]) continue;
    for (let k = 0; k < 3; k++) P[v * 3 + k] += move[w * 3 + k];
    const x = N[v * 3] * mine[w] + others[w * 3];
    const y = N[v * 3 + 1] * mine[w] + others[w * 3 + 1];
    const z = N[v * 3 + 2] * mine[w] + others[w * 3 + 2];
    const l = Math.hypot(x, y, z);
    // two normals that cancel give no direction: the vertex keeps its own
    if (l > 0.05) { N[v * 3] = x / l; N[v * 3 + 1] = y / l; N[v * 3 + 2] = z / l; }
  }

  const out: Mesh = {
    positions: positions.done(),
    normals: normals.done(),
    uvs: uvs.done(),
    indices,
  };
  if (enamel) out.enamel = enamel.done();
  if (cap) out.cap = cap.done();
  if (engrave) out.engrave = engrave.done();
  if (mesh.uvSpan) out.uvSpan = mesh.uvSpan;
  if (mesh.engravePeriod !== undefined) out.engravePeriod = mesh.engravePeriod;
  return out;
}

/** The triangles that have three different corners: the others have no area to cut or to draw. */
function keepAreas(indices: Uint32Array, weld: number[]): Uint32Array {
  const out = new Uint32Array(indices.length);
  let n = 0;
  for (let t = 0; t < indices.length; t += 3) {
    const a = weld[indices[t]], b = weld[indices[t + 1]], c = weld[indices[t + 2]];
    if (a === b || b === c || c === a) continue;
    out[n++] = indices[t]; out[n++] = indices[t + 1]; out[n++] = indices[t + 2];
  }
  return out.slice(0, n);
}

// ----- wire ends -----

/** A swept wire's flat end: its cap's middle and ring, and where the crown of a dome over it would be. */
interface WireEnd {
  centre: number;
  /** The cap's triangles, each giving one edge of the ring, wound as they are; and all the other triangles. */
  edges: Array<[number, number]>;
  keep: number[];
  ring: number[];
  /** From the middle to each point of the ring. */
  radial: Map<number, Vec3>;
  height: number;
  /** The way the wire goes on from here. */
  outward: Vec3;
  crown: Vec3;
}

/** How near two points of a mesh must be to be one. */
function closeness(P: Float32Array): number {
  let extent = 0;
  for (let i = 0; i < P.length; i++) extent = Math.max(extent, Math.abs(P[i]));
  return Math.max(extent * 1e-5, 1e-5);
}

/** The flat end of a wire at a place, or null where there is none that could be rounded. */
function wireEnd(mesh: Mesh, at: Vec3, axis: Vec3): WireEnd | null {
  const P = mesh.positions, N = mesh.normals, I = mesh.indices;
  const tolerance = closeness(P);

  // the cap's centre: a vertex at the end itself, facing out along it
  let centre = -1;
  for (let v = 0; v < P.length / 3 && centre < 0; v++) {
    if (Math.hypot(P[v * 3] - at[0], P[v * 3 + 1] - at[1], P[v * 3 + 2] - at[2]) < tolerance
      && N[v * 3] * axis[0] + N[v * 3 + 1] * axis[1] + N[v * 3 + 2] * axis[2] > 0.7) centre = v;
  }
  // a glazed end is left as it is: an enamelled vertex never moves
  if (centre < 0 || (mesh.enamel && mesh.enamel[centre] > 0.5)) return null;

  const edges: Array<[number, number]> = [];
  const keep: number[] = [];
  for (let t = 0; t < I.length; t += 3) {
    const k = I[t] === centre ? 0 : I[t + 1] === centre ? 1 : I[t + 2] === centre ? 2 : -1;
    if (k < 0) keep.push(I[t], I[t + 1], I[t + 2]);
    else edges.push([I[t + ((k + 1) % 3)], I[t + ((k + 2) % 3)]]);
  }
  if (edges.length < 3) return null;

  const ring = [...new Set(edges.flat())];
  const radial = new Map<number, Vec3>();
  let height = Infinity;
  for (const v of ring) {
    const d: Vec3 = [P[v * 3] - at[0], P[v * 3 + 1] - at[1], P[v * 3 + 2] - at[2]];
    radial.set(v, d);
    height = Math.min(height, Math.hypot(d[0], d[1], d[2]));
  }
  if (!(height > 0)) return null;

  const facing = axis[0] * N[centre * 3] + axis[1] * N[centre * 3 + 1] + axis[2] * N[centre * 3 + 2] >= 0 ? 1 : -1;
  const outward: Vec3 = [N[centre * 3] * facing, N[centre * 3 + 1] * facing, N[centre * 3 + 2] * facing];
  const crown: Vec3 = [at[0] + outward[0] * height, at[1] + outward[1] * height, at[2] + outward[2] * height];
  return { centre, edges, keep, ring, radial, height, outward, crown };
}

/** A swept wire made shorter at one end by so many of its radii there: all that was further along is laid flat on the new end. */
function drawEndBack(mesh: Mesh, at: Vec3, axis: Vec3, radii: number): Mesh {
  const end = wireEnd(mesh, at, axis);
  if (!end) return mesh;
  const { outward, height } = end, by = radii * height;
  const positions = mesh.positions.slice();
  for (let i = 0; i < positions.length; i += 3) {
    const d = [positions[i] - at[0], positions[i + 1] - at[1], positions[i + 2] - at[2]];
    const along = d[0] * outward[0] + d[1] * outward[1] + d[2] * outward[2];
    // only this end of it: a wire that curls may come round to the same height again
    if (along <= -by || Math.hypot(d[0], d[1], d[2]) > by + 2 * height) continue;
    for (let k = 0; k < 3; k++) positions[i + k] -= outward[k] * (along + by);
  }
  const next: Mesh = { ...mesh, positions };
  delete next.paint;
  return next;
}

/**
 * A swept wire's flat end made round: its cap taken off, and a half dome
 * closed over its last ring. A mesh with no flat cap there is given back as
 * it was.
 */
function roundEnd(mesh: Mesh, at: Vec3, axis: Vec3): Mesh {
  const end = wireEnd(mesh, at, axis);
  if (!end) return mesh;
  const { centre, edges, keep, ring, radial, height, outward, crown } = end;
  const P = mesh.positions, count = P.length / 3;
  const tolerance = closeness(P);

  // the wall's own vertex at each ring point, for the coordinates the dome carries on from
  const onWall = new Uint8Array(count);
  for (const v of keep) onWall[v] = 1;
  const wall = new Map<number, number>();
  for (const v of ring) {
    for (let u = 0; u < count; u++) {
      if (onWall[u] && Math.abs(P[u * 3] - P[v * 3]) < tolerance && Math.abs(P[u * 3 + 1] - P[v * 3 + 1]) < tolerance
        && Math.abs(P[u * 3 + 2] - P[v * 3 + 2]) < tolerance) { wall.set(v, u); break; }
    }
  }

  const rows = Math.max(3, Math.round(ring.length / 4));
  const streams: Array<{ name: 'positions' | 'normals' | 'uvs' | 'enamel' | 'cap' | 'engrave'; width: number; data: number[] }> = [];
  for (const [name, width] of [['positions', 3], ['normals', 3], ['uvs', 2], ['enamel', 1], ['cap', 1], ['engrave', 2]] as const) {
    const from = mesh[name];
    if (from) streams.push({ name, width, data: Array.from(from) });
  }
  /** Write ring point `v` at latitude `lat` into vertex `into`, or a new one. */
  const dome = (v: number, lat: number, into: number): number => {
    const d = radial.get(v)!;
    const r = Math.hypot(d[0], d[1], d[2]) || 1;
    const c = Math.cos(lat), s = Math.sin(lat);
    const source = wall.get(v) ?? v;
    for (const stream of streams) {
      const values: number[] = [];
      for (let k = 0; k < stream.width; k++) {
        if (stream.name === 'positions') values.push(at[k] + d[k] * c + outward[k] * height * s);
        else if (stream.name === 'normals') values.push((d[k] / r) * c + outward[k] * s);
        else values.push(mesh[stream.name]![source * stream.width + k]);
      }
      // the engraving carries on up the dome by the length of it
      if (stream.name === 'engrave') values[0] += (values[0] > 0 ? 1 : -1) * height * lat;
      if (into < 0) stream.data.push(...values);
      else for (let k = 0; k < stream.width; k++) stream.data[into * stream.width + k] = values[k];
    }
    return into < 0 ? streams[0].data.length / 3 - 1 : into;
  };

  // the ring's own cap vertices become the dome's first row, and the centre its crown
  let below = new Map<number, number>();
  for (const v of ring) below.set(v, dome(v, 0, v));
  for (let row = 1; row < rows; row++) {
    const above = new Map<number, number>();
    for (const v of ring) above.set(v, dome(v, (row / rows) * (Math.PI / 2), -1));
    for (const [a, b] of edges) {
      keep.push(below.get(a)!, below.get(b)!, above.get(b)!, below.get(a)!, above.get(b)!, above.get(a)!);
    }
    below = above;
  }
  for (const stream of streams) {
    if (stream.name === 'positions') for (let k = 0; k < 3; k++) stream.data[centre * 3 + k] = crown[k];
    if (stream.name === 'normals') for (let k = 0; k < 3; k++) stream.data[centre * 3 + k] = outward[k];
  }
  for (const [a, b] of edges) keep.push(centre, below.get(a)!, below.get(b)!);

  const next: Mesh = { ...mesh, indices: Uint32Array.from(keep) };
  delete next.paint;
  for (const stream of streams) next[stream.name] = Float32Array.from(stream.data);
  return next;
}
