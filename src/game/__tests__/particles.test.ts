import { describe, expect, it } from 'vitest';
import { EMITTER_STRIDE, PARTICLE_STRIDE, SHAPE_CODE, TUMBLE_DEFAULT, packEmitter, type Emit } from '../particles';

describe('the particle layouts', () => {
  it('pack a particle into six vec4s and an emitter into seven', () => {
    // the fifth is the colour it fades to and whether it does; the sixth its shape and its tumble's spin and phase
    expect(PARTICLE_STRIDE).toBe(24);
    expect(EMITTER_STRIDE).toBe(28);
  });
});

describe('an emitter packed with its shape', () => {
  const emit: Emit = { position: [1, 2, 3], velocity: [4, 5, 6], spread: 7, count: 8, life: 9, size: 10, colour: [0.1, 0.2, 0.3], alpha: 0.5 };
  const pack = (e: Emit) => { const d = new Float32Array(EMITTER_STRIDE).fill(-9); packEmitter(d, 0, e, 8, 3, 4); return d; };

  it('codes the disc as nought, so the shader takes its old path on an emitter that says nothing', () => {
    expect(SHAPE_CODE.disc).toBe(0);
    expect(SHAPE_CODE.leaf).toBe(1);
    expect(SHAPE_CODE.petal).toBe(2);
    expect([...pack(emit).slice(24, 28)]).toEqual([0, 0, 0, 0]);
    expect([...pack({ ...emit, shape: 'disc', tumble: 3 }).slice(24, 28)]).toEqual([0, 0, 0, 0]);
  });

  it('holds the shape and the most it tumbles, a quarter turn a second unless said', () => {
    expect([...pack({ ...emit, shape: 'leaf' }).slice(24, 28)]).toEqual([1, TUMBLE_DEFAULT, 0, 0]);
    expect([...pack({ ...emit, shape: 'petal', tumble: 0 }).slice(24, 28)]).toEqual([2, 0, 0, 0]);
    expect([...pack({ ...emit, shape: 'petal', tumble: 0.5 }).slice(24, 28)]).toEqual([2, 0.5, 0, 0]);
  });

  it('takes a tumble that is not a number, or under nought, as none', () => {
    expect(pack({ ...emit, shape: 'leaf', tumble: NaN })[25]).toBe(0);
    expect(pack({ ...emit, shape: 'leaf', tumble: -1 })[25]).toBe(0);
  });

  it('packs the rest as it always was', () => {
    const want = new Float32Array([1, 2, 3, 8, 4, 5, 6, 7, 0.1, 0.2, 0.3, 0.5, 9, 10, 0, -1e9, 1, 3, 0, 4, 0, 0, 0, 0]);
    expect(pack({ ...emit, shape: 'leaf' }).slice(0, 24)).toEqual(want);
  });
});
