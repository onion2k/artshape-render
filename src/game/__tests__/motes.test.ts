import { describe, expect, it } from 'vitest';
import { DRAW_OWN_WGSL, DRAW_WGSL, EMITTER_STRIDE, SHAPE_CODE, packEmitter, type Emit, type ParticleShape } from '../particles';
import { MOTE_DRAW_WGSL, MOTE_OWN_WGSL, MOTE_SHAPES, isMote, moteNoise } from '../motes';

const emit: Emit = { position: [1, 2, 3], velocity: [4, 5, 6], spread: 7, count: 8, life: 9, size: 10, colour: [0.1, 0.2, 0.3], alpha: 0.5 };
const pack = (e: Emit) => { const d = new Float32Array(EMITTER_STRIDE).fill(-9); packEmitter(d, 0, e, 8, 3, 4); return d; };

describe('a mote\'s emitter', () => {
  it('has a code of its own for each shape, past the ones there were', () => {
    expect(MOTE_SHAPES.map((s) => SHAPE_CODE[s])).toEqual([3, 4, 5, 6, 7]);
    for (const s of ['disc', 'leaf', 'petal', undefined] as (ParticleShape | undefined)[]) expect(isMote(s)).toBe(false);
    for (const s of MOTE_SHAPES) expect(isMote(s)).toBe(true);
  });

  it('packs whether it is lit and how it bounces, and noughts for a particle that has no use for either', () => {
    expect([...pack({ ...emit, shape: 'chip', lit: true, bounce: 0.25, tumble: 2 }).slice(24)]).toEqual([4, 2, 1, 0.25]);
    expect([...pack({ ...emit, shape: 'puff' }).slice(26)]).toEqual([0, 0]);
    // the shapes that were there are drawn by themselves and land as they did
    for (const shape of ['disc', 'leaf', 'petal'] as const) expect([...pack({ ...emit, shape, lit: true, bounce: 0.5 }).slice(26)]).toEqual([0, 0]);
  });

  it('never bounces higher than it fell, nor by what is not a number', () => {
    expect(pack({ ...emit, shape: 'chip', bounce: 3 })[27]).toBeLessThan(1);
    expect(pack({ ...emit, shape: 'chip', bounce: -1 })[27]).toBe(0);
    expect(pack({ ...emit, shape: 'chip', bounce: NaN })[27]).toBe(0);
  });
});

describe('the motes\' shader', () => {
  it('is the particles\' own with more put into it, so a disc is drawn by the same lines', () => {
    const [plain, made] = [DRAW_WGSL, MOTE_DRAW_WGSL].map((s) => s.split('\n'));
    // all but the lines a mote is let in by are there, and in order
    let at = 0, missing = 0;
    for (const line of plain) { const found = made.indexOf(line, at); if (found < 0) missing++; else at = found + 1; }
    expect(missing).toBeLessThanOrEqual(2);
    expect(made.length).toBeGreaterThan(plain.length + 50);
    expect(DRAW_OWN_WGSL).not.toContain('lightGrid');
  });

  it('keeps the fog and the lights in groups of their own, in the build that fogs itself', () => {
    expect(MOTE_OWN_WGSL).toContain('@group(2) @binding(0) var<uniform> fog');
    expect(MOTE_OWN_WGSL).not.toContain('@group(1) @binding(0) var<uniform> fog');
  });
});

describe('what smoke is torn by', () => {
  const side = 64, tile = moteNoise(side);
  const at = (x: number, y: number, k: number) => tile[(((y + side) % side) * side + ((x + side) % side)) * 4 + k];

  it('wraps, so that wherever a puff is laid on it there is no seam', () => {
    const step = (ax: number, ay: number, bx: number, by: number, k: number) => Math.abs(at(ax, ay, k) - at(bx, by, k));
    for (const k of [2, 3]) {
      let seam = 0, inside = 0;
      for (let i = 0; i < side; i++) {
        seam = Math.max(seam, step(side - 1, i, 0, i, k), step(i, side - 1, i, 0, k));
        for (let j = 0; j < side - 1; j++) inside = Math.max(inside, step(j, i, j + 1, i, k), step(i, j, i, j + 1, k));
      }
      expect(seam).toBeLessThanOrEqual(inside);
    }
  });

  it('uses the whole of its range, evenly about the middle, and leans the way it slopes', () => {
    for (const k of [2, 3]) {
      const all = Array.from({ length: side * side }, (_, i) => tile[i * 4 + k]);
      expect(Math.min(...all)).toBeLessThan(30);
      expect(Math.max(...all)).toBeGreaterThan(225);
      expect(all.reduce((a, b) => a + b) / all.length).toBeGreaterThan(100);
      expect(all.reduce((a, b) => a + b) / all.length).toBeLessThan(156);
    }
    let agree = 0, told = 0;
    for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
      const slope = at(x + 1, y, 2) - at(x - 1, y, 2);
      if (Math.abs(slope) < 6) continue;
      told++;
      // a normal leans down the slope
      if (Math.sign(at(x, y, 0) - 127.5) === -Math.sign(slope)) agree++;
    }
    expect(told).toBeGreaterThan(500);
    expect(agree / told).toBeGreaterThan(0.99);
  });

  it('is the same every time', () => expect(moteNoise(side)).toEqual(tile));
});
