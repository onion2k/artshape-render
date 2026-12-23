import { describe, expect, it } from 'vitest';
import { LIGHT_STRIDE, LightPool } from '../lights';
import { LIGHT_GRID, emptyLightGrid, gridLights, lightGridLength, lightsAt } from '../lightgrid';

/** Chance from a seed. */
function chance(seed: number) {
  let s = seed;
  return () => (s = (s * 16807) % 2147483647) / 2147483647;
}
/** A cave's worth: lamps that reach far and small ones between them, in no order, `long`, `deep` and `high`. */
function cave(n: number, [long, deep, high]: readonly number[] = [160, 120, 8], seed = 7) {
  const pool = new LightPool(Math.max(1, n)), rnd = chance(seed);
  for (let i = 0; i < n; i++) pool.add({ position: [rnd() * long - long / 2, rnd() * deep, rnd() * high], radius: i % 2 ? 34 : 6 + rnd() * 8, colour: [1, rnd(), 0], intensity: 1 });
  return pool;
}
function gridOf(pool: LightPool) {
  const grid = new Uint32Array(lightGridLength(pool.capacity)), floats = new Float32Array(grid.buffer);
  const words = gridLights(pool.data, pool.count, grid, floats);
  return { grid, floats, words };
}
/** The lights that reach a place, asked one after another as the plain build asks. */
const reaching = (pool: LightPool, at: readonly number[]) =>
  Array.from({ length: pool.count }, (_, i) => i).filter((i) => {
    const o = i * LIGHT_STRIDE, d = pool.data;
    return Math.hypot(d[o] - at[0], d[o + 1] - at[1], d[o + 2] - at[2]) <= d[o + 3];
  });

describe('the grid of the lights', () => {
  it('has every light that reaches a place in the place\'s square, in the order of the list', () => {
    for (const n of [1, 2, 9, 103, 256])
      for (const size of [[160, 120, 8], [160, 8, 120], [8, 160, 120], [0, 0, 0]]) {
        const pool = cave(n, size), { grid, floats } = gridOf(pool), rnd = chance(n);
        for (let k = 0; k < 400; k++) {
          const at = [rnd() * 260 - 130, rnd() * 260 - 70, rnd() * 260 - 70] as const;
          const asked = lightsAt(grid, floats, at);
          expect(asked, `${n} lights over ${size}`).toEqual([...asked].sort((a, b) => a - b));
          expect(reaching(pool, at).filter((i) => !asked.includes(i)), `${n} lights over ${size}, at ${at}`).toEqual([]);
        }
      }
  });

  it('has the light that stands in a square in that square, whichever of them it is', () => {
    const pool = new LightPool(LIGHT_GRID * LIGHT_GRID);
    for (let k = 0; k < pool.capacity; k++) pool.add({ position: [(k % LIGHT_GRID) * 2, Math.floor(k / LIGHT_GRID) * 2, 0], radius: 0.5, colour: [1, 1, 1], intensity: 1 });
    const { grid, floats } = gridOf(pool);
    for (let k = 0; k < pool.count; k++) expect(lightsAt(grid, floats, [(k % LIGHT_GRID) * 2, Math.floor(k / LIGHT_GRID) * 2, 0])).toEqual([k]);
  });

  it('asks a place after a few of a cave\'s lamps and not all of them', () => {
    const pool = cave(104), { grid, floats } = gridOf(pool);
    let asked = 0, near = 0, places = 0;
    for (let x = -75; x <= 75; x += 5) for (let y = 5; y <= 115; y += 5) { places++; asked += lightsAt(grid, floats, [x, y, 0]).length; near += reaching(pool, [x, y, 0]).length; }
    expect(near / places).toBeGreaterThan(5);
    // little more than what truly reaches it
    expect(asked / near).toBeLessThan(1.6);
  });

  it('never wants more room than it says, with every light over every square', () => {
    const pool = new LightPool(40);
    for (let i = 0; i < 40; i++) pool.add({ position: [i / 100, 0, 0], radius: 500, colour: [1, 1, 1], intensity: 1 });
    const { grid, words } = gridOf(pool);
    expect(words).toBeLessThanOrEqual(grid.length);
    expect(words).toBeGreaterThan(LIGHT_GRID * LIGHT_GRID * 40 * 0.7);
  });

  it('has nothing in it for no lights, new or after some', () => {
    const pool = cave(20), { grid, floats } = gridOf(pool);
    gridLights(pool.data, 0, grid, floats);
    const empty = emptyLightGrid();
    for (const at of [[0, 0, 0], [40, 40, 2]] as const) {
      expect(lightsAt(grid, floats, at)).toEqual([]);
      expect(lightsAt(empty, new Float32Array(empty.buffer), at)).toEqual([]);
    }
  });
});
