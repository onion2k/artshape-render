/**
 * What a view can see, without a device: the six planes of a view-projection, the boxes inside them, and the arithmetic
 * of a static group drawn in spans (`GameGroup.spans`), which each pass of the renderer draws only as far as its own
 * matrix can see.
 *
 * The planes are the grass's too, which culls its chunks by them (`grass.ts`).
 */
import type { Box } from './shadows';

/** A part of a group: `count` whole triangles or placements from `first`, and the box, in world units, they stand in. */
export interface Span {
  first: number;
  count: number;
  box: Box;
}

/**
 * A group's parts, and what their `first` and `count` are counted in. The list covers the group exactly once, in order,
 * each span starting where the one before it ends.
 */
export interface GroupSpans {
  of: 'triangles' | 'placements';
  list: readonly Span[];
}

/**
 * How far outside a plane a span's box still counts as inside it, as a share of the sizes of the numbers the GPU adds
 * up to decide the same. The test is made here in doubles and the GPU clips what it has worked out in 32-bit floats,
 * which hold some seven figures, so a box touching the edge of a view can be out by a rounding here and drawn there.
 * A share, not a length, is the same slack in millimetres as in tenths of a metre. A millionth is some sixteen of a
 * float's roundings, and costs only the odd span that is drawn and not seen.
 */
export const SPAN_SLACK = 1e-6;

/** Where each of the six planes comes from in the matrix: the row added to or taken from the last, or the third alone. */
const ROW = [0, 0, 1, 1, 2, 2];
const SIGN = [1, -1, 1, -1, 1, -1];

/**
 * The six planes of a camera's frustum from its view-projection (column
 * major, depth nought to one as WebGPU clips it), each as a normal and a
 * distance, normalised, inside where it is positive: left, right, bottom,
 * top, near, far. The matrix is read from `at` in `m`, and nothing is made
 * when `out` is handed in.
 */
export function frustumPlanes(m: Float32Array, out = new Float32Array(24), at = 0): Float32Array {
  for (let i = 0; i < 6; i++) {
    const r = at + ROW[i], s = SIGN[i];
    // the near plane is the depth row by itself, since depth is clipped at nought and not at minus w
    const w = i === 4 ? 0 : 1;
    const a = w * m[at + 3] + s * m[r], b = w * m[at + 7] + s * m[r + 4];
    const c = w * m[at + 11] + s * m[r + 8], d = w * m[at + 15] + s * m[r + 12];
    const l = Math.hypot(a, b, c) || 1;
    out[i * 4] = a / l;
    out[i * 4 + 1] = b / l;
    out[i * 4 + 2] = c / l;
    out[i * 4 + 3] = d / l;
  }
  return out;
}

/** Whether a box is at least partly inside every plane: its corner furthest along each plane's normal is inside. */
export function boxInFrustum(p: Float32Array, x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean {
  for (let i = 0; i < 24; i += 4) {
    const x = p[i] >= 0 ? x1 : x0, y = p[i + 1] >= 0 ? y1 : y0, z = p[i + 2] >= 0 ? z1 : z0;
    if (p[i] * x + p[i + 1] * y + p[i + 2] * z + p[i + 3] < 0) return false;
  }
  return true;
}

/**
 * The planes a span is tested by: `frustumPlanes`, and after them, for each, the sizes of what was added up to make it,
 * 48 numbers in all. The far plane is the last row less the depth's, two rows that are very nearly each other when the
 * near plane is near, so what is left is small and the GPU's roundings of the two are not: the slack has to be a share
 * of the rows and not of the difference, or a box by the far end of a lamp's map is left out of it.
 */
export function viewPlanes(m: Float32Array, out = new Float32Array(48), at = 0): Float32Array {
  frustumPlanes(m, out, at);
  for (let i = 0; i < 6; i++) {
    const r = at + ROW[i], w = i === 4 ? 0 : 1;
    // the length the plane was divided by, so that its sizes are in the same measure as it is
    const l = Math.hypot(w * m[at + 3] + SIGN[i] * m[r], w * m[at + 7] + SIGN[i] * m[r + 4], w * m[at + 11] + SIGN[i] * m[r + 8]) || 1;
    for (let k = 0; k < 4; k++) out[24 + i * 4 + k] = (w * Math.abs(m[at + 3 + k * 4]) + Math.abs(m[r + k * 4])) / l;
  }
  return out;
}

/** `boxInFrustum` against `viewPlanes`, with `SPAN_SLACK`, which errs toward seeing: what a span is tested by. */
export function boxInView(p: Float32Array, box: Box): boolean {
  const { min, max } = box;
  for (let i = 0; i < 24; i += 4) {
    const a = p[i], b = p[i + 1], c = p[i + 2];
    const x = a >= 0 ? max[0] : min[0], y = b >= 0 ? max[1] : min[1], z = c >= 0 ? max[2] : min[2];
    const size = p[24 + i] * Math.abs(x) + p[25 + i] * Math.abs(y) + p[26 + i] * Math.abs(z) + p[27 + i];
    if (a * x + b * y + c * z + p[i + 3] < -SPAN_SLACK * size) return false;
  }
  return true;
}

/**
 * The spans a view can see, as runs written into `out`, a `first` and a `count` each, neighbours joined into one: how
 * many runs. The list is one `checkSpans` has passed, so two spans are neighbours when one ends where the other starts.
 * `out` holds two numbers for every span.
 */
export function runsInView(list: readonly Span[], planes: Float32Array, out: Int32Array): number {
  let runs = 0, end = -1;
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (!boxInView(planes, s.box)) continue;
    if (s.first === end) out[runs * 2 - 1] += s.count;
    else {
      out[runs * 2] = s.first;
      out[runs * 2 + 1] = s.count;
      runs++;
    }
    end = s.first + s.count;
  }
  return runs;
}

/** What of a group decides whether its spans can be drawn: how much it holds, and what it is drawn with. */
export interface SpannedGroup {
  /** Triangles in its mesh, and placements that are live. */
  triangles: number;
  placements: number;
  dynamic: boolean;
  sway: boolean;
  clear: boolean;
}

/** Spans that cannot be drawn as they say are refused here, by name, where they are handed over. */
export function checkSpans(spans: GroupSpans, group: SpannedGroup): void {
  const refuse = (why: string): never => {
    throw new Error(`spans: ${why}`);
  };
  if (spans.of !== 'triangles' && spans.of !== 'placements') refuse(`a list is of 'triangles' or 'placements', not ${String(spans.of)}`);
  if (group.dynamic) refuse('a dynamic group cannot have them: what moves would move out of its box');
  if (group.sway) refuse('a group with sway cannot have them: the wind would bend it out of its box');
  if (group.clear) refuse('a group of clear water cannot have them: its swells would lift it out of its box, and it is drawn by a pass of its own');
  if (spans.of === 'triangles' && group.placements > 1) refuse(`spans of triangles are for a group of one placement, and this one has ${group.placements}: a box holds a triangle in one place`);
  const total = spans.of === 'triangles' ? group.triangles : group.placements;
  let next = 0;
  spans.list.forEach((s, i) => {
    if (!Number.isInteger(s.first) || !Number.isInteger(s.count) || s.count < 1) refuse(`span ${i} is not a whole number of ${spans.of}, at least one: first ${s.first}, count ${s.count}`);
    if (s.first > next) refuse(`there is a gap before span ${i}, which starts at ${s.first} where ${next} is next`);
    if (s.first < next) refuse(`span ${i} is an overlap, starting at ${s.first} where ${next} is next`);
    const { min, max } = s.box;
    for (let k = 0; k < 3; k++)
      if (!(Number.isFinite(min[k]) && Number.isFinite(max[k]) && min[k] <= max[k])) refuse(`span ${i}'s box runs from ${min.join(' ')} to ${max.join(' ')}`);
    next += s.count;
  });
  if (next !== total) refuse(`the list does not add up to the group: ${next} ${spans.of} in the spans, ${total} in the group`);
}
