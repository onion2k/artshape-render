/**
 * The focus's sums without a device: the circle of confusion from a depth, both sides of the plane in focus, the band
 * that stays sharp and the strength; when a focus is asked for at all; the taps of the gather; and the packing the
 * passes read. The passes themselves are held to their pixels in `focus.gpu.test.ts`.
 */
import { describe, expect, it } from 'vitest';
import {
  FOCUS_FLOATS, FOCUS_REACH, FOCUS_TAPS, FOCUS_WGSL, circleOfConfusion, focusAsked, focusRadius, focusTaps, packFocus, type Focus,
} from '../focus';
import { viewDepth } from '../fog';
import { FOCUS_BLEND_WGSL, FOCUS_DOWN_WGSL, FOCUS_GATHER_WGSL, focusBlendSource, focusDownSource } from '../shaders';

const AT_20: Focus = { distance: 20, band: 0, strength: 1 };
const R = 10;

describe('the circle of confusion', () => {
  it('is nought at the distance in focus, and grows either side of it', () => {
    expect(circleOfConfusion(20, AT_20, R)).toBe(0);
    let last = 0;
    for (const d of [21, 25, 40, 80, 400]) {
      const c = circleOfConfusion(d, AT_20, R);
      expect(c, `${d}`).toBeGreaterThan(last);
      last = c;
    }
    last = 0;
    for (const d of [19, 17, 14, 11]) {
      const c = circleOfConfusion(d, AT_20, R);
      expect(c, `${d}`).toBeLessThan(last);
      last = c;
    }
  });

  it('is signed: nearer than the focus is negative and further positive, so the sign says which side, and the order is the depth\'s', () => {
    expect(circleOfConfusion(10, AT_20, R)).toBeLessThan(0);
    expect(circleOfConfusion(40, AT_20, R)).toBeGreaterThan(0);
    const ds = [1, 3, 8, 12, 19, 20, 21, 30, 60, 200, 5000];
    const cs = ds.map((d) => circleOfConfusion(d, { distance: 20, band: 4, strength: 2 }, R));
    for (let i = 1; i < cs.length; i++) expect(cs[i]).toBeGreaterThanOrEqual(cs[i - 1]);
  });

  it('is a thin lens\'s: the far side tends to the strength as it goes out of sight, and at half the distance the near side is as blurred as the far side at infinity', () => {
    // |d - D| / d: a lens focused at D blurs infinity by the same circle as D / 2
    expect(circleOfConfusion(1e9, { distance: 20, band: 0, strength: 0.5 }, R)).toBeCloseTo(0.5 * R, 4);
    expect(circleOfConfusion(10, { distance: 20, band: 0, strength: 0.5 }, R)).toBeCloseTo(-0.5 * R, 6);
    // and the far side of a lens falls off with the distance: twice as far past is less than twice the blur
    const a = circleOfConfusion(30, AT_20, R), b = circleOfConfusion(40, AT_20, R);
    expect(b).toBeLessThan(2 * a);
  });

  it('is never more than the radius, however near or strong', () => {
    for (const d of [0.01, 0.5, 2, 1e6]) {
      expect(Math.abs(circleOfConfusion(d, { distance: 20, band: 0, strength: 50 }, R))).toBeLessThanOrEqual(R);
    }
    expect(circleOfConfusion(0.01, AT_20, R)).toBe(-R);
  });

  it('keeps the band sharp: half of it either side of the distance is nought, and past it the blur starts from nought', () => {
    const f: Focus = { distance: 20, band: 6, strength: 1 };
    for (const d of [17, 18.5, 20, 21.5, 23]) expect(circleOfConfusion(d, f, R), `${d}`).toBe(0);
    expect(circleOfConfusion(23.01, f, R)).toBeGreaterThan(0);
    expect(circleOfConfusion(23.01, f, R)).toBeLessThan(0.01);
    expect(circleOfConfusion(16.99, f, R)).toBeLessThan(0);
    // and past the band it is less than with none: the band widens what is sharp and softens what is not
    expect(Math.abs(circleOfConfusion(30, f, R))).toBeLessThan(Math.abs(circleOfConfusion(30, AT_20, R)));
    expect(Math.abs(circleOfConfusion(10, f, R))).toBeLessThan(Math.abs(circleOfConfusion(10, AT_20, R)));
  });

  it('scales with the strength, and at none is nought everywhere', () => {
    const half = circleOfConfusion(30, { ...AT_20, strength: 0.5 }, R);
    expect(circleOfConfusion(30, { ...AT_20, strength: 1 }, R)).toBeCloseTo(2 * half, 6);
    for (const d of [1, 10, 20, 30, 1e6]) expect(circleOfConfusion(d, { ...AT_20, strength: 0 }, R)).toBe(0);
  });
});

describe('a focus asked for', () => {
  it('is one with a strength over nought and a distance over nought, all of them numbers', () => {
    expect(focusAsked(AT_20)).toBe(true);
    expect(focusAsked(undefined)).toBe(false);
    expect(focusAsked(null)).toBe(false);
    expect(focusAsked({ ...AT_20, strength: 0 })).toBe(false);
    expect(focusAsked({ ...AT_20, strength: -1 })).toBe(false);
    expect(focusAsked({ ...AT_20, strength: NaN })).toBe(false);
    expect(focusAsked({ ...AT_20, distance: 0 })).toBe(false);
    expect(focusAsked({ ...AT_20, distance: Infinity })).toBe(false);
    expect(focusAsked({ ...AT_20, band: NaN })).toBe(false);
  });
});

describe('the gather\'s taps', () => {
  it('are spread over the unit disc: inside it, none twice, reaching near its edge, and centred', () => {
    for (const [n, taps] of [[FOCUS_TAPS, focusTaps(FOCUS_TAPS)], [12, focusTaps(12)]] as const) {
      expect(taps.length).toBe(n);
      let mx = 0, my = 0, far = 0;
      const seen = new Set<string>();
      for (const [x, y] of taps) {
        const r = Math.hypot(x, y);
        expect(r).toBeLessThanOrEqual(1);
        expect(r).toBeGreaterThan(0);
        far = Math.max(far, r);
        mx += x / n; my += y / n;
        seen.add(`${x.toFixed(4)},${y.toFixed(4)}`);
      }
      expect(seen.size).toBe(n);
      expect(far).toBeGreaterThan(0.95);
      expect(Math.hypot(mx, my)).toBeLessThan(0.1);
      // as many in the inner half of the area as the outer: an even spread over the disc, not over the radius
      const inner = taps.filter(([x, y]) => Math.hypot(x, y) < Math.SQRT1_2).length;
      expect(Math.abs(inner - n / 2)).toBeLessThanOrEqual(1);
    }
  });

  it('are in the gather\'s WGSL as the TypeScript has them', () => {
    for (const [x, y] of focusTaps(FOCUS_TAPS)) expect(FOCUS_WGSL).toContain(`vec2f(${x.toFixed(6)}, ${y.toFixed(6)})`);
    expect(FOCUS_GATHER_WGSL).toContain(FOCUS_WGSL);
  });
});

describe('the packing', () => {
  it('writes the distance, half the band, the strength, the radius, the camera\'s near and far, and the texel sizes', () => {
    const out = new Float32Array(FOCUS_FLOATS);
    packFocus(out, { distance: 20, band: 6, strength: 0.75 }, 0.5, 800, 1280, 800);
    expect([...out.slice(0, 6)]).toEqual([20, 3, 0.75, focusRadius(800), 0.5, 800]);
    expect(focusRadius(800)).toBeCloseTo((FOCUS_REACH * 800) / 2, 6);
    expect(out[6]).toBeCloseTo(1 / 1280, 9);
    expect(out[7]).toBeCloseTo(1 / 800, 9);
    expect(out[8]).toBeCloseTo(1 / 640, 9);
    expect(out[9]).toBeCloseTo(1 / 400, 9);
  });

  it('rounds the half size up, as the textures are made, and refuses a band under nought', () => {
    const out = new Float32Array(FOCUS_FLOATS);
    packFocus(out, { distance: 20, band: -4, strength: 1 }, 1, 100, 161, 99);
    expect(out[1]).toBe(0);
    expect(out[8]).toBeCloseTo(1 / 81, 9);
    expect(out[9]).toBeCloseTo(1 / 50, 9);
  });

  it('reads back through the WGSL\'s depth: the pass\'s view depth is the fog\'s', () => {
    // the sum the WGSL writes, said in TypeScript: near over (1 + z (near - far) / far), as viewDepth
    expect(FOCUS_WGSL).toContain('focus.near / max(1.0 + z * (focus.near - focus.far) / focus.far, 1e-6)');
    expect(viewDepth(0, 0.5, 800)).toBeCloseTo(0.5, 6);
  });
});

describe('the passes\' text', () => {
  it('reads the frame through finite and writes it through finite', () => {
    expect(FOCUS_DOWN_WGSL).toContain('finite(textureLoad(src,');
    expect(FOCUS_BLEND_WGSL).toMatch(/return vec4f\(finite\(/);
  });

  it('has a build for a multisampled depth that reads the nearest of its samples, and the plain build reads one', () => {
    for (const make of [focusDownSource, focusBlendSource]) {
      const plain = make(1), four = make(4);
      expect(plain).toContain('var depthTex: texture_depth_2d;');
      expect(plain).not.toContain('multisampled');
      expect(four).toContain('var depthTex: texture_depth_multisampled_2d;');
      expect(four).toContain('for (var s = 1; s < 4; s++) { nearest = min(nearest, textureLoad(depthTex, at, s)); }');
      // the rest of the pass is the same text: only the depth's read differs
      const body = (src: string) => src.slice(src.indexOf('@group(0) @binding(0)'));
      expect(body(four)).toBe(body(plain));
    }
    expect(FOCUS_DOWN_WGSL).toBe(focusDownSource(1));
    expect(FOCUS_BLEND_WGSL).toBe(focusBlendSource(1));
  });
});
