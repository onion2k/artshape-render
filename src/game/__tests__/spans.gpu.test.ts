/**
 * A static group drawn in spans, on a real device: the same scene handed over whole and in spans gives the same bytes,
 * through the camera, the sun's map, a spot's, the contact occlusion, a kept frame, four samples a pixel and the clear
 * water's mirror, in millimetres and in tenths of a metre; and what is out of a pass's view is not drawn in it, counted
 * at `drawIndexed`. A comparison of two frames proves nothing about a shadow that is not there, so each pass's part of
 * the picture is first shown to be in it: the casters stand out of the camera's view, and taking one away changes the
 * frame. VITE_FRAME_DIR writes the frames.
 */
/// <reference types="vite/client" />
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDevice, type Gpu } from '../../gpu/context';
import { MeshBuilder, type Mesh } from '../../mesh/types';
import { bakeEnvironment } from '../../render/env';
import { DEFAULT_POST, FULL_ECONOMY, GameRenderer, type FrameMode, type GameGroup } from '../renderer';
import { LightPool } from '../lights';
import { FLOW_CLEAR, packFlow } from '../flow';
import { spotShadowMatrix, sunShadowMatrix, type Box } from '../shadows';
import type { Span } from '../frustum';
import { differing, readPixels, saveFrame, type Pixels } from './frame';

const W = 192, H = 192;
type V = [number, number, number];
const SUN: V = [0.6, 0, 0.8];

/** A unit box standing on its base, each face its own four corners. */
function unitBox(): Mesh {
  const b = new MeshBuilder();
  const faces: [number[], number[], number[]][] = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
    [[0, 1, 0], [-1, 0, 0], [0, 0, 1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  for (const [n, u, v] of faces) {
    const base = b.vertexCount;
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const p = [0, 1, 2].map((k) => (n[k] + su * u[k] + sv * v[k]) / 2 + (k === 2 ? 0.5 : 0));
      b.vertex(p[0], p[1], p[2], n[0], n[1], n[2], 0, 0);
    }
    b.quad(base, base + 1, base + 2, base + 3);
  }
  return b.build();
}

const IDENTITY = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** The ground, 200 by 60 in twenty columns of six tiles, its triangles listed a column at a time: a span a column. */
function ground(s: number): { group: GameGroup; spans: Span[] } {
  const b = new MeshBuilder();
  const spans: Span[] = [];
  for (let i = 0; i < 20; i++) {
    const x0 = (-100 + i * 10) * s, x1 = x0 + 10 * s;
    for (let j = 0; j < 6; j++) {
      const y0 = (-30 + j * 10) * s, y1 = y0 + 10 * s;
      const base = b.vertexCount;
      b.vertex(x0, y0, 0, 0, 0, 1, 0, 0);
      b.vertex(x1, y0, 0, 0, 0, 1, 1, 0);
      b.vertex(x1, y1, 0, 0, 0, 1, 1, 1);
      b.vertex(x0, y1, 0, 0, 0, 1, 0, 1);
      b.quad(base, base + 1, base + 2, base + 3);
    }
    spans.push({ first: i * 12, count: 12, box: { min: [x0, -30 * s, 0], max: [x1, 30 * s, 0] } });
  }
  return { group: { mesh: b.build(), matrices: IDENTITY, albedo: [0.7, 0.7, 0.7], roughness: 0.9 }, spans };
}

/** A thing as a place and a size, in tenths of a metre. */
type Thing = [x: number, y: number, z: number, w: number, d: number, h: number];

function placed(things: Thing[], s: number): Float32Array {
  const m = new Float32Array(things.length * 16);
  things.forEach(([x, y, z, w, d, h], i) => m.set([w * s, 0, 0, 0, 0, d * s, 0, 0, 0, 0, h * s, 0, x * s, y * s, z * s, 1], i * 16));
  return m;
}

/** The box round some things. */
function round(things: Thing[], s: number): Box {
  const lo: V = [Infinity, Infinity, Infinity], hi: V = [-Infinity, -Infinity, -Infinity];
  for (const [x, y, z, w, d, h] of things) {
    const a: V = [(x - w / 2) * s, (y - d / 2) * s, z * s], b: V = [(x + w / 2) * s, (y + d / 2) * s, (z + h) * s];
    for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], a[k]); hi[k] = Math.max(hi[k], b[k]); }
  }
  return { min: lo, max: hi };
}

/** Eighty boxes on the ground, four a column of ten units, in column order: a span a column. */
const CRATES: Thing[] = [];
for (let i = 0; i < 20; i++)
  for (const x of [-97.5, -92.5])
    for (const y of [-9, 9]) CRATES.push([x + i * 10, y, 0, 2.5, 2.5, 4]);

/** A colour and roughness a box, no two neighbours alike: a run drawn from the wrong placement wears the wrong one. */
const PAINTS = Float32Array.from(CRATES.flatMap((_, i) => [0.2 + 0.7 * ((i * 7) % 11) / 11, 0.2 + 0.6 * ((i * 3) % 5) / 5, 0.15 + 0.5 * (i % 3) / 3, 0.6]));

/** What stands out of the camera's view and is in the picture all the same, each a span of its own. */
const CASTERS = {
  /** High over the view, seen only in the water's mirror. */
  mirrored: [0, 20, 35, 12, 4, 10] as Thing,
  /** Between the lamp and the ground in view. */
  spot: [17.5, -5, 30, 5, 5, 0.5] as Thing,
  /** Toward the sun from the ground in view. */
  sun: [25, 5, 35, 8, 6, 0.5] as Thing,
};
type Caster = keyof typeof CASTERS;
const LAMP: V = [40, -5, 60], AIM: V = [-5, -5, 0];
const CONE: [number, number] = [12, 16];
const REACH = 200;

interface SceneOf { spans: boolean; without?: Caster; water?: boolean }

/** Whether a box is not wholly past one side of the clip volume of `m`: the test's own sum, not the renderer's. */
function inClip(m: Float32Array, box: Box): boolean {
  const clips = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
    const p = [i & 1 ? box.max[0] : box.min[0], i & 2 ? box.max[1] : box.min[1], i & 4 ? box.max[2] : box.min[2]];
    return [0, 1, 2, 3].map((r) => m[r] * p[0] + m[4 + r] * p[1] + m[8 + r] * p[2] + m[12 + r]);
  });
  const outside = [
    (c: number[]) => c[0] < -c[3], (c: number[]) => c[0] > c[3], (c: number[]) => c[1] < -c[3],
    (c: number[]) => c[1] > c[3], (c: number[]) => c[2] < 0, (c: number[]) => c[2] > c[3],
  ];
  return !outside.some((o) => clips.every(o));
}

/** Triangles and draws each pass asked for, by its label, gathered while `run` runs. */
type Counts = Record<string, { triangles: number; draws: number }>;
function counting(run: () => void): Counts {
  const counts: Counts = {};
  const labels = new WeakMap<GPURenderPassEncoder, string>();
  const begin = GPUCommandEncoder.prototype.beginRenderPass, draw = GPURenderPassEncoder.prototype.drawIndexed;
  GPUCommandEncoder.prototype.beginRenderPass = function (d) {
    const pass = begin.call(this, d);
    labels.set(pass, d.label ?? '');
    return pass;
  };
  GPURenderPassEncoder.prototype.drawIndexed = function (indices, instances = 1, first, vertex, instance) {
    const c = (counts[labels.get(this) ?? ''] ??= { triangles: 0, draws: 0 });
    c.triangles += (indices / 3) * instances;
    c.draws++;
    draw.call(this, indices, instances, first, vertex, instance);
  };
  try {
    run();
  } finally {
    GPUCommandEncoder.prototype.beginRenderPass = begin;
    GPURenderPassEncoder.prototype.drawIndexed = draw;
  }
  return counts;
}

describe.each([['millimetres', 1], ['tenths of a metre', 100]] as const)('a static group in spans, in %s', (_, mmPerUnit) => {
  // one number of the scene below is a tenth of a metre
  const s = 100 / mmPerUnit;
  let gpu: Gpu;
  let r: GameRenderer;
  let target: GPUTexture;

  beforeAll(async () => {
    gpu = await createDevice();
    const env = bakeEnvironment(gpu, 'daylight', { size: 32, mips: 3 });
    await env.samples;
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    r = new GameRenderer(gpu, 16, 8, 256, mmPerUnit);
    await r.ready;
    r.setEnvironment(env.specular, env.brdf, env.mips);
    r.resize(W, H);
    r.post = { ...DEFAULT_POST, bloom: 0, vignette: 0, grain: 0, tone: 'clamp' };
    r.camera.fov = 24; r.camera.near = 2 * s; r.camera.far = 800 * s;
  });

  afterAll(() => { r?.dispose(); target?.destroy(); gpu?.device.destroy(); });

  /** The camera over the ground at `x`, looking down at sixty degrees. */
  function look(x: number) {
    r.camera.position = [x * s, -40 * s, 70 * s];
    r.camera.target = [x * s, 0, 0];
    r.camera.update();
  }

  interface Lit { sun?: boolean; spot?: boolean; occlusion?: boolean; msaa?: boolean; mirror?: boolean }

  function light({ sun, spot, occlusion, msaa, mirror }: Lit) {
    r.look = {
      ...r.look, shading: 'pbr', background: [0.02, 0.02, 0.03], exposure: 1, ambient: 0.3, falloffHalf: 60000, spotSoftness: 0,
      sunDir: SUN, sunColour: sun ? [2.5, 2.5, 2.5] : [0, 0, 0],
      occlusion: occlusion ? 3 : 0, occlusionRadius: 4 * s, occlusionDirect: 0.5,
      antialias: msaa ? 'msaa' : undefined,
      clear: mirror ? { mirrorScene: true, mirrorPlane: 0.5 * s, mirror: 10 } : undefined,
    };
    r.economy = { ...FULL_ECONOMY, shadows: true };
    const pool = new LightPool(16);
    if (spot)
      pool.add({
        position: LAMP.map((v) => v * s) as V, radius: REACH * s, colour: [1, 0.95, 0.9], intensity: 8,
        direction: [AIM[0] - LAMP[0], AIM[1] - LAMP[1], AIM[2] - LAMP[2]], cone: CONE,
      });
    r.setLights(pool, spot ? [0] : []);
    r.setSunShadow(sun ? sunBox() : null);
  }

  const sunBox = (): Box => ({ min: [-60 * s, -35 * s, -s], max: [60 * s, 35 * s, 50 * s] });

  const casters = (without?: Caster) => (Object.keys(CASTERS) as Caster[]).filter((k) => k !== without).map((k) => CASTERS[k]);

  function scene({ spans, without, water }: SceneOf): GameGroup[] {
    const floor = ground(s);
    const crateSpans: Span[] = [...Array(20)].map((_, i) => ({ first: i * 4, count: 4, box: round(CRATES.slice(i * 4, i * 4 + 4), s) }));
    const stood = casters(without);
    const groups: GameGroup[] = [
      { ...floor.group, ...(spans ? { spans: { of: 'triangles' as const, list: floor.spans } } : {}) },
      { mesh: unitBox(), matrices: placed(CRATES, s), materials: PAINTS, ...(spans ? { spans: { of: 'placements' as const, list: crateSpans } } : {}) },
      { mesh: unitBox(), matrices: placed(stood, s), albedo: [0.9, 0.1, 0.1], roughness: 0.6, ...(spans ? { spans: { of: 'placements' as const, list: stood.map((t, i) => ({ first: i, count: 1, box: round([t], s) })) } } : {}) },
    ];
    if (water) {
      const sheet = new MeshBuilder();
      const w = 14 * s;
      sheet.vertex(-w, -w, 0, 0, 0, 1, 0, 0);
      sheet.vertex(w, -w, 0, 0, 0, 1, 1, 0);
      sheet.vertex(w, w, 0, 0, 0, 1, 1, 1);
      sheet.vertex(-w, w, 0, 0, 0, 1, 0, 1);
      sheet.quad(0, 1, 2, 3);
      groups.push({
        mesh: sheet.build(), matrices: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0.5 * s, 1]), albedo: [0.05, 0.1, 0.12], roughness: 0.3,
        patterns: packFlow(new Float32Array(8), 0, { kind: FLOW_CLEAR, scale: 0.4 / s, speed: 0, glow: 0, second: [0.6, 0.8, 1] }),
      });
    }
    return groups;
  }

  async function draw(name = '', mode: FrameMode = 'redraw'): Promise<Pixels> {
    gpu.device.pushErrorScope('validation');
    const drew = r.frame(target.createView(), mode, 0);
    const error = await gpu.device.popErrorScope();
    expect(error?.message ?? null).toBeNull();
    expect(drew).toBe(true);
    const px = await readPixels(gpu, target);
    if (name) await saveFrame(`spans ${mmPerUnit} ${name}`, px);
    return px;
  }

  async function drawn(of: SceneOf, name = '', mode: FrameMode = 'redraw'): Promise<Pixels> {
    r.setStatic(scene(of));
    await r.prepare();
    return draw(name, mode);
  }

  /** The scene whole and in spans, from each of the views, byte for byte. */
  async function same(name: string, of: Omit<SceneOf, 'spans'> = {}, mode: FrameMode = 'redraw') {
    for (const x of [0, 23, -47]) {
      look(x);
      const whole = await drawn({ ...of, spans: false }, `${name} ${x} whole`, mode);
      const cut = await drawn({ ...of, spans: true }, `${name} ${x} spans`, mode);
      expect(differing(whole, cut), `${name}, looking at ${x}: pixels that differ`).toBe(0);
    }
    look(0);
  }

  beforeEach(() => {
    look(0);
    light({});
    r.setStatic([]);
    r.setDynamic([]);
  });

  it('has each caster out of the camera\'s view', () => {
    for (const t of casters()) expect(inClip(r.camera.viewProjection, round([t], s))).toBe(false);
  });

  it('is the same through the camera', async () => {
    const bare = await drawn({ spans: false });
    expect(bare.rgb.some((v) => v > 60), 'something is in the picture').toBe(true);
    await same('camera');
  });

  it('is the same under the sun, whose shadow from out of view is in the picture', async () => {
    light({ sun: true });
    const cast = await drawn({ spans: false });
    expect(differing(cast, await drawn({ spans: false, without: 'sun' })), 'the caster out of view shades the ground in view').toBeGreaterThan(150);
    await same('sun');
  });

  it('is the same under a spot, whose caster is out of the camera\'s view and inside its own', async () => {
    light({ spot: true });
    const spot = new Float32Array(16);
    spotShadowMatrix(spot, LAMP.map((v) => v * s) as V, [AIM[0] - LAMP[0], AIM[1] - LAMP[1], AIM[2] - LAMP[2]], CONE[1], REACH * s, 20 / mmPerUnit);
    expect(inClip(spot, round([CASTERS.spot], s))).toBe(true);
    const cast = await drawn({ spans: false });
    expect(differing(cast, await drawn({ spans: false, without: 'spot' })), 'its shadow is in view').toBeGreaterThan(150);
    await same('spot');
  });

  it('is the same with the contact occlusion, which shades the picture', async () => {
    light({ occlusion: true });
    const on = await drawn({ spans: false });
    light({});
    expect(differing(on, await drawn({ spans: false })), 'the occlusion is in the picture').toBeGreaterThan(300);
    light({ occlusion: true });
    await same('occlusion');
  });

  it('is the same in a kept frame', async () => {
    light({ sun: true, spot: true, occlusion: true });
    await same('keep', {}, 'keep');
    // and a frame kept from one place and then looked at from another is the one kept, spans or none
    look(0);
    await drawn({ spans: false }, '', 'keep');
    look(30);
    const whole = await draw('', 'keep');
    look(0);
    await drawn({ spans: true }, '', 'keep');
    look(30);
    expect(differing(whole, await draw('', 'keep'))).toBe(0);
  });

  it('is the same at four samples a pixel', async () => {
    light({ sun: true, spot: true, occlusion: true, msaa: true });
    await same('msaa');
    await same('msaa keep', {}, 'keep');
  });

  it('is the same in the water\'s mirror, which shows a thing the camera cannot see', async () => {
    light({ sun: true, mirror: true });
    const shown = await drawn({ spans: false, water: true }, 'mirror there');
    expect(differing(shown, await drawn({ spans: false, water: true, without: 'mirrored' }, 'mirror gone')), 'the thing overhead is in the mirror').toBeGreaterThan(100);
    await same('mirror', { water: true });
  });

  /** The triangles the groups of `scene` have in the spans a matrix can see. */
  function seenBy(m: Float32Array): number {
    const floor = ground(s);
    let n = 0;
    for (const span of floor.spans) if (inClip(m, span.box)) n += span.count;
    for (let i = 0; i < 20; i++) if (inClip(m, round(CRATES.slice(i * 4, i * 4 + 4), s))) n += 4 * 12;
    for (const t of casters()) if (inClip(m, round([t], s))) n += 12;
    return n;
  }

  const WHOLE = 20 * 12 + 80 * 12 + 3 * 12;

  it('draws in each pass only what that pass can see, neighbours as one draw', async () => {
    light({ sun: true, spot: true, occlusion: true });
    const sun = new Float32Array(16), spot = new Float32Array(16);
    sunShadowMatrix(sun, SUN, sunBox());
    spotShadowMatrix(spot, LAMP.map((v) => v * s) as V, [AIM[0] - LAMP[0], AIM[1] - LAMP[1], AIM[2] - LAMP[2]], CONE[1], REACH * s, 20 / mmPerUnit);
    const views = [seenBy(r.camera.viewProjection), seenBy(sun), seenBy(spot)];
    expect(new Set([...views, WHOLE]).size, `the camera, the sun, the lamp and the whole each see a different amount: ${views}`).toBe(4);

    r.setStatic(scene({ spans: false }));
    const whole = counting(() => r.frame(target.createView(), 'redraw', 0));
    for (const label of ['sun shadow', 'spot shadow 0', 'occlusion depth', 'game scene']) expect(whole[label], label).toEqual({ triangles: WHOLE, draws: 3 });

    r.setStatic(scene({ spans: true }));
    const cut = counting(() => r.frame(target.createView(), 'redraw', 0));
    expect(cut['game scene'].triangles).toBe(views[0]);
    expect(cut['occlusion depth'].triangles).toBe(views[0]);
    expect(cut['sun shadow'].triangles).toBe(views[1]);
    expect(cut['spot shadow 0'].triangles).toBe(views[2]);
    // the ground's and the boxes' columns in view are neighbours, so one draw each; the casters in view are one more
    for (const label of ['sun shadow', 'spot shadow 0', 'occlusion depth', 'game scene']) expect(cut[label].draws, label).toBeLessThanOrEqual(3);
  });

  it('draws a spanned group whole into the kept frame and into the mirror', async () => {
    light({ mirror: true });
    r.setStatic(scene({ spans: true, water: true }));
    await r.prepare();
    const kept = counting(() => r.frame(target.createView(), 'keep', 0));
    expect(kept['game static'].triangles).toBe(WHOLE);
    expect(kept['game mirror'].triangles).toBe(WHOLE);
  });

  it('draws placements from the live ones alone, when the count is below the pool', async () => {
    const some = CRATES.slice(0, 40);
    const group = (spans: boolean): GameGroup => ({
      mesh: unitBox(), matrices: placed(CRATES, s), count: 40, albedo: [0.6, 0.3, 0.15],
      ...(spans ? { spans: { of: 'placements' as const, list: [{ first: 0, count: 40, box: round(some, s) }] } } : {}),
    });
    look(-60);
    r.setStatic([ground(s).group, group(false)]);
    const whole = await draw();
    r.setStatic([ground(s).group, group(true)]);
    expect(differing(whole, await draw())).toBe(0);
    const counts = counting(() => r.frame(target.createView(), 'redraw', 0));
    expect(counts['game scene'].triangles).toBe(20 * 6 * 2 + 40 * 12);
  });

  it('is refused by name, and the scene it had is kept', async () => {
    look(0);
    light({});
    const before = await drawn({ spans: true });
    const [floor, crates] = scene({ spans: true });
    const gap: GameGroup = { ...crates, spans: { of: 'placements', list: crates.spans!.list.slice(1) } };
    expect(() => r.setStatic([floor, gap])).toThrow(/gap/);
    expect(() => r.setDynamic([crates])).toThrow(/dynamic/);
    expect(() => r.setStatic([{ ...crates, sway: { strength: 1, from: 0, height: 1 } }])).toThrow(/sway/);
    expect(() => r.setStatic([{ ...crates, spans: { of: 'triangles', list: floor.spans!.list } }])).toThrow(/one placement/);
    const water = scene({ spans: false, water: true })[3];
    expect(() => r.setStatic([{ ...water, spans: { of: 'placements', list: [{ first: 0, count: 1, box: sunBox() }] } }])).toThrow(/clear water/);
    expect(differing(before, await draw())).toBe(0);
  });
});
