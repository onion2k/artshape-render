/**
 * Which lights reach where: a grid laid over all of them, and for each of its squares the numbers of the lights that reach
 * any of it.
 *
 * A list of lights costs a pixel what the list is long and not what reaches it. In a cave of a hundred lamps, seen from
 * high up, asking after each cost 3.2 ms of a frame, and few places had more than a dozen in reach. With this a pixel asks
 * after its own square's.
 *
 * The picture is the same to the byte. A square has every light that reaches any of it, a hair over, and a light that is
 * left out would have added exactly nothing; and they are in the order of the list, so the sums come out alike.
 *
 * The grid lies along the two axes the lights are most spread over, whichever way up the game has its world, and is as
 * high as the world is: a light is in every square its shadow at noon would touch. Only the made surface reads it.
 */
import { LIGHT_STRIDE } from './lights';

/** Squares along each side. At this many a square of a cave a hundred and fifty units long is smaller than a lamp's reach, and the squares are quickly filled. */
export const LIGHT_GRID = 24;
const SQUARES = LIGHT_GRID * LIGHT_GRID;
/** Where the grid starts along its two axes, squares to a unit along each, and which axes they are. */
const HEADER = 6;

/** The words a grid can need for `capacity` lights: every one of them in every square. */
export const lightGridLength = (capacity: number) => HEADER + SQUARES + 1 + SQUARES * Math.max(1, capacity);

/** The words of an empty grid, for a renderer that has not been handed a light. */
export const emptyLightGrid = () => new Uint32Array(HEADER + SQUARES + 1);

/**
 * Write the grid of the first `count` lights of `data`, packed as a `LightPool` has them, into `out`, and return how many
 * words of it that is. After the header comes where each square's lights begin, one more than there are squares, and
 * then the lights' numbers. `floats` is the same memory as `out`.
 */
export function gridLights(data: Float32Array, count: number, out: Uint32Array, floats: Float32Array): number {
  const least = [Infinity, Infinity, Infinity], most = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < count; i++)
    for (let k = 0; k < 3; k++) {
      const at = data[i * LIGHT_STRIDE + k], r = data[i * LIGHT_STRIDE + 3];
      least[k] = Math.min(least[k], at - r);
      most[k] = Math.max(most[k], at + r);
    }
  // all but the axis they are least spread over
  const wide = [0, 1, 2].map((k) => (count ? most[k] - least[k] : 0));
  const up = wide[2] <= wide[0] && wide[2] <= wide[1] ? 2 : wide[1] <= wide[0] ? 1 : 0;
  const a = up === 0 ? 1 : 0, b = up === 2 ? 1 : 2;
  const perA = LIGHT_GRID / Math.max(wide[a], 1e-6), perB = LIGHT_GRID / Math.max(wide[b], 1e-6);
  floats[0] = count ? least[a] : 0; floats[1] = count ? least[b] : 0; floats[2] = perA; floats[3] = perB;
  out[4] = a; out[5] = b;
  const starts = HEADER, first = HEADER + SQUARES + 1;
  out.fill(0, starts, first);
  // twice over the lights: how many each square has, and then which, so that no square needs room of its own
  let end = first;
  for (const writing of [false, true]) {
    if (writing) {
      for (let q = 0; q < SQUARES; q++) { const n = out[starts + q]; out[starts + q] = end; end += n; }
      out[starts + SQUARES] = end;
    }
    for (let i = 0; i < count; i++) {
      const o = i * LIGHT_STRIDE;
      // in squares, and a hair over, since the shader's sums are rounded
      const x = (data[o + a] - least[a]) * perA, y = (data[o + b] - least[b]) * perB;
      const rx = data[o + 3] * perA + 0.01, ry = data[o + 3] * perB + 0.01;
      const x1 = Math.min(LIGHT_GRID - 1, Math.floor(x + rx)), y1 = Math.min(LIGHT_GRID - 1, Math.floor(y + ry));
      for (let j = Math.max(0, Math.floor(y - ry)); j <= y1; j++) {
        const dy = Math.max(j - y, 0, y - j - 1) / ry;
        for (let c = Math.max(0, Math.floor(x - rx)); c <= x1; c++) {
          const dx = Math.max(c - x, 0, x - c - 1) / rx;
          if (dx * dx + dy * dy > 1) continue;
          const q = starts + j * LIGHT_GRID + c;
          if (writing) out[out[q]++] = i;
          else out[q]++;
        }
      }
    }
  }
  // writing moved each square's start on to the next one's: back again
  for (let q = SQUARES - 1; q > 0; q--) out[starts + q] = out[starts + q - 1];
  out[starts] = first;
  return end;
}

/** The lights a place is told to ask after, for the tests: what `LIGHT_GRID_WGSL` does. */
export function lightsAt(grid: Uint32Array, floats: Float32Array, at: readonly [number, number, number]): number[] {
  const x = Math.floor((at[grid[4]] - floats[0]) * floats[2]), y = Math.floor((at[grid[5]] - floats[1]) * floats[3]);
  if (x < 0 || y < 0 || x >= LIGHT_GRID || y >= LIGHT_GRID) return [];
  const q = HEADER + y * LIGHT_GRID + x;
  return [...grid.subarray(grid[q], grid[q + 1])];
}

/** Where in the grid the numbers of the lights that may reach a place begin and end. */
export const LIGHT_GRID_WGSL = /* wgsl */`
fn lightsReaching(at: vec3f) -> vec2u {
  let corner = vec2f(bitcast<f32>(lightGrid[0]), bitcast<f32>(lightGrid[1]));
  let per = vec2f(bitcast<f32>(lightGrid[2]), bitcast<f32>(lightGrid[3]));
  let square = floor((vec2f(at[lightGrid[4]], at[lightGrid[5]]) - corner) * per);
  if (any(square < vec2f(0.0)) || any(square >= vec2f(${LIGHT_GRID}.0))) { return vec2u(0u); }
  let q = ${HEADER}u + u32(square.y) * ${LIGHT_GRID}u + u32(square.x);
  return vec2u(lightGrid[q], lightGrid[q + 1u]);
}
`;
