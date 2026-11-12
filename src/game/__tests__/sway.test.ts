import { describe, expect, it } from 'vitest';
import { STILL, gust, type Wind } from '../grass';
import {
  SWAY_BINDINGS_WGSL, SWAY_BOUND, SWAY_GROUP_FLOATS, SWAY_GUST, SWAY_LEAN, SWAY_WGSL, SWAY_WIND_FLOATS, checkSway, packSwayGroup, packSwayWind, swayAt, swayReach, swayWeight,
  type GroupSway,
} from '../sway';

const wind: Wind = { direction: [3, 4], strength: 0.8, gustSize: 20, gustSpeed: 4 };
const tree: GroupSway = { strength: 2, from: 1, height: 5 };

/** Magnitude of a displacement. */
const length = ([x, y]: [number, number]) => Math.hypot(x, y);

describe('the sum a swaying group is bent by', () => {
  it('is nought, exactly, in a still wind', () => {
    for (const h of [0, 1, 3, 5, 9]) {
      expect(swayAt(tree, STILL, 12.5, 7, -3, h)).toEqual([0, 0]);
      expect(swayAt(tree, { ...STILL, strength: 0 }, 99, 7, -3, h)).toEqual([0, 0]);
    }
    // a wind that blows backwards is not a wind the shader bends in either: the grass's own WGSL reads strength over nought
    expect(swayAt(tree, { ...wind, strength: -1 }, 3, 1, 1, 5)).toEqual([0, 0]);
  });

  it('is nought, exactly, at a strength of nought', () => {
    // and a nought that is not minus nought, which a wind blowing toward the origin would otherwise make of it
    for (const h of [0, 3, 5, 9]) expect(swayAt({ ...tree, strength: 0 }, { ...wind, direction: [-3, -4] }, 3.3, 4, 5, h)).toEqual([0, 0]);
    for (const h of [0, 3, 5, 9]) expect(swayAt({ ...tree, strength: 0 }, wind, 3.3, 4, 5, h)).toEqual([0, 0]);
  });

  it('is nought, exactly, at or below the height it starts from', () => {
    for (const h of [1, 0.5, 0, -2]) expect(swayAt(tree, wind, 3.3, 4, 5, h)).toEqual([0, 0]);
    // and with no `from` at all, nothing moves at the placement's own origin
    expect(swayAt({ strength: 2, height: 5 }, wind, 3.3, 4, 5, 0)).toEqual([0, 0]);
    expect(length(swayAt({ strength: 2, height: 5 }, wind, 3.3, 4, 5, 0.01))).toBeGreaterThan(0);
  });

  it('is nought, exactly, in the same four cases whatever the time and the place', () => {
    for (let i = 0; i < 40; i++) {
      const x = i * 3.1 - 50, y = 70 - i * 1.7, t = i * 0.37;
      expect(swayAt(tree, STILL, t, x, y, 5)).toEqual([0, 0]);
      expect(swayAt({ ...tree, strength: 0 }, wind, t, x, y, 5)).toEqual([0, 0]);
      expect(swayAt(tree, wind, t, x, y, 1)).toEqual([0, 0]);
    }
  });

  it('moves along the wind and never across it', () => {
    const l = Math.hypot(...wind.direction);
    const dx = wind.direction[0] / l, dy = wind.direction[1] / l;
    for (let i = 0; i < 60; i++) {
      const [sx, sy] = swayAt(tree, wind, i * 0.21, i * 2.3 - 40, 33 - i * 1.1, 1.5 + (i % 7) * 0.6);
      const across = -sx * dy + sy * dx, along = sx * dx + sy * dy;
      expect(Math.abs(across)).toBeLessThan(1e-9);
      expect(along).toBeGreaterThanOrEqual(0);
    }
  });

  it('follows a wind of any direction, and a direction of nought as the grass does, along +x', () => {
    const [x, y] = swayAt(tree, { ...wind, direction: [0, 0] }, 1, 2, 3, 5);
    expect(x).toBeGreaterThan(0);
    expect(y).toBe(0);
    const [ax, ay] = swayAt(tree, { ...wind, direction: [0, -7] }, 1, 2, 3, 5);
    expect(ax).toBeCloseTo(0, 12);
    expect(ay).toBeLessThan(0);
  });

  it('never moves more than its strength times the wind\'s, times the bound said in the file', () => {
    expect(SWAY_BOUND).toBe(SWAY_LEAN + SWAY_GUST);
    expect(SWAY_BOUND).toBe(1);
    let most = 0;
    for (let i = 0; i < 400; i++) {
      const m = length(swayAt(tree, wind, i * 0.173, i * 5.7 - 900, i * 3.1 - 300, 5 + (i % 3)));
      most = Math.max(most, m);
      expect(m).toBeLessThanOrEqual(swayReach(tree, wind.strength) + 1e-12);
    }
    // the bound is not slack by much: the lean alone is a quarter of it, and the gusts of four hundred places reach well past half
    expect(most).toBeGreaterThan(0.5 * swayReach(tree, wind.strength));
    for (let i = 0; i < 100; i++) {
      expect(length(swayAt(tree, wind, i * 0.5, i, -i, 5))).toBeGreaterThanOrEqual(tree.strength * wind.strength * SWAY_LEAN - 1e-12);
    }
  });

  it('reaches strength times the wind\'s strength, times the bound, and is nought for a wind or a group that does nothing', () => {
    expect(swayReach(tree, 0.8)).toBeCloseTo(2 * 0.8 * SWAY_BOUND, 12);
    expect(swayReach(tree, 0)).toBe(0);
    expect(swayReach(tree, -3)).toBe(0);
    expect(swayReach({ ...tree, strength: 0 }, 5)).toBe(0);
  });

  it('is the grass\'s own gust at the placement\'s origin, on a steady lean, scaled by the weight', () => {
    const x = 12.5, y = -4.25, t = 3.75;
    const g = gust(x, y, wind, t);
    const l = Math.hypot(...wind.direction);
    const mag = tree.strength * 1 * wind.strength * (SWAY_LEAN + SWAY_GUST * g);
    const [sx, sy] = swayAt(tree, wind, t, x, y, tree.height);
    expect(sx).toBeCloseTo((mag * wind.direction[0]) / l, 12);
    expect(sy).toBeCloseTo((mag * wind.direction[1]) / l, 12);
  });

  it('is the same for the same arguments', () => {
    const a = swayAt(tree, wind, 8.125, 3, 4, 3.3);
    for (let i = 0; i < 5; i++) expect(swayAt(tree, wind, 8.125, 3, 4, 3.3)).toEqual(a);
  });

  it('is at another phase for a placement a gust\'s size away, and in step for one in the same place', () => {
    const at = (x: number, y: number) => length(swayAt(tree, wind, 6, x, y, 5));
    // a gust is twenty across here: across the wind, so the one gust is not carried to both, and well beyond a cell of the noise
    let differing = 0;
    for (let i = 0; i < 30; i++) {
      const x = i * 11.3, y = i * 7.9;
      // direction (3, 4) normalised; across it is (-4, 3)
      if (Math.abs(at(x, y) - at(x - 4 * 4, y + 3 * 4)) > 1e-3) differing++;
      expect(at(x, y)).toBe(at(x, y));
    }
    expect(differing).toBeGreaterThan(25);
  });

  it('is carried downwind by its speed, as the grass\'s gust is', () => {
    const l = Math.hypot(...wind.direction), dx = wind.direction[0] / l, dy = wind.direction[1] / l;
    const a = swayAt(tree, wind, 2, 5, 9, 4);
    const b = swayAt(tree, wind, 3.5, 5 + dx * wind.gustSpeed * 1.5, 9 + dy * wind.gustSpeed * 1.5, 4);
    expect(b[0]).toBeCloseTo(a[0], 9);
    expect(b[1]).toBeCloseTo(a[1], 9);
    // and a moment later in the same place it has changed
    expect(length(swayAt(tree, wind, 2.8, 5, 9, 4))).not.toBeCloseTo(length(a), 4);
  });
});

describe('the weight by height', () => {
  it('is nought at the foot, one at the top, and the square of the share of the way up between', () => {
    expect(swayWeight(tree, 1)).toBe(0);
    expect(swayWeight(tree, 5)).toBe(1);
    expect(swayWeight(tree, 3)).toBeCloseTo(0.25, 12);
    expect(swayWeight(tree, 2)).toBeCloseTo(1 / 16, 12);
    expect(swayWeight(tree, 4)).toBeCloseTo(9 / 16, 12);
  });

  it('is nought below the foot and one above the top, and rises all the way', () => {
    expect(swayWeight(tree, -10)).toBe(0);
    expect(swayWeight(tree, 0.999)).toBe(0);
    expect(swayWeight(tree, 50)).toBe(1);
    let last = -1;
    for (let h = 0; h <= 6; h += 0.1) {
      const w = swayWeight(tree, h);
      expect(w).toBeGreaterThanOrEqual(last);
      last = w;
    }
  });

  it('starts at the placement\'s own origin when it names no `from`', () => {
    expect(swayWeight({ strength: 1, height: 2 }, 0)).toBe(0);
    expect(swayWeight({ strength: 1, height: 2 }, 1)).toBeCloseTo(0.25, 12);
  });
});

describe('what a group may ask for', () => {
  it('is refused by name where the numbers are not what they say', () => {
    expect(() => checkSway({ strength: -1, height: 2 })).toThrow(/sway.*strength.*nought or more.*-1/);
    expect(() => checkSway({ strength: Number.NaN, height: 2 })).toThrow(/sway.*strength/);
    expect(() => checkSway({ strength: Infinity, height: 2 })).toThrow(/sway.*strength/);
    expect(() => checkSway({ strength: 1, from: -0.5, height: 2 })).toThrow(/sway.*starts.*nought or more.*-0.5/);
    expect(() => checkSway({ strength: 1, from: Number.NaN, height: 2 })).toThrow(/sway.*starts/);
    expect(() => checkSway({ strength: 1, from: 2, height: 2 })).toThrow(/sway.*full.*above.*2/);
    expect(() => checkSway({ strength: 1, from: 3, height: 2 })).toThrow(/sway.*full.*above/);
    expect(() => checkSway({ strength: 1, height: Number.NaN })).toThrow(/sway.*full/);
    expect(() => checkSway({ strength: 1, height: 0 })).toThrow(/sway.*full/);
    expect(() => checkSway(null as unknown as GroupSway)).toThrow(/sway/);
  });

  it('is let through where they are, a strength of nought among them', () => {
    expect(() => checkSway(tree)).not.toThrow();
    expect(() => checkSway({ strength: 0, height: 1 })).not.toThrow();
    expect(() => checkSway({ strength: 0.4, from: 0, height: 1e-3 })).not.toThrow();
  });
});

describe('the sum as the GPU reads it', () => {
  it('packs the wind with its direction made a unit, its gust no smaller than a hair, and its clock', () => {
    const out = new Float32Array(SWAY_WIND_FLOATS).fill(9);
    packSwayWind(out, wind, 12.5);
    expect([...out]).toEqual([0.6, 0.8, 0.8, 20, 4, 12.5, 0, 0].map(Math.fround));
    packSwayWind(out, { direction: [0, 0], strength: 1, gustSize: 0, gustSpeed: 2 }, 0);
    expect(out[0]).toBe(1);
    expect(out[1]).toBe(0);
    expect(out[3]).toBe(Math.fround(1e-6));
    packSwayWind(out, STILL, 1);
    expect(out[2]).toBe(0);
  });

  it('packs the group\'s three numbers, the foot defaulting to nought', () => {
    const out = new Float32Array(SWAY_GROUP_FLOATS).fill(9);
    packSwayGroup(out, tree);
    expect([...out]).toEqual([2, 1, 5, 0]);
    packSwayGroup(out, { strength: 0.5, height: 3 });
    expect([...out]).toEqual([0.5, 0, 3, 0]);
  });

  it('builds the WGSL from the same constants: the lean, the gust, and the grass\'s own octaves', () => {
    expect(SWAY_WGSL).toContain(`${SWAY_LEAN} + ${SWAY_GUST} *`);
    // the grass's gust, spliced from the one place it is said
    for (const word of ['groundNoise', 'swayGust', 'swayShift', '0.65', '0.35', '5.2', '1.3']) expect(SWAY_WGSL).toContain(word);
    // the sum is pure, so a device can run it on its own; the bindings and the placement that reads them are another piece
    expect(SWAY_WGSL).not.toContain('@group');
    expect(SWAY_WGSL).not.toContain('swayPlace');
    expect(SWAY_BINDINGS_WGSL).toContain('fn swayPlace(');
    expect(SWAY_BINDINGS_WGSL).toContain('@group(1) @binding(0)');
    expect(SWAY_BINDINGS_WGSL).toContain('@group(1) @binding(1)');
    expect(SWAY_BINDINGS_WGSL).not.toContain('frame.');
  });
});
