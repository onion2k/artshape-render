/**
 * The made surface on a real device: metal told from paint, the relief, the wear and the coat, in the surfaced build.
 * VITE_FRAME_DIR writes the frames.
 */
/// <reference types="vite/client" />
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDevice, type Gpu } from '../../gpu/context';
import { roundedBox } from '../../mesh/rounded';
import { revolve } from '../../mesh/revolve';
import type { Mesh } from '../../mesh/types';
import { bakeEnvironment } from '../../render/env';
import { DEFAULT_POST, FULL_ECONOMY, GameRenderer, type GameGroup } from '../renderer';
import { LightPool } from '../lights';
import { SURFACE_VERTEX, reliefOf, type GroupSurface } from '../surface';
import { bed, water } from './clearscene';
import { differing, meanIn, readPixels, saveFrame } from './frame';

const W = 640, H = 256;
/** The pipelines a renderer makes before `ready`, as v0.19.0's did: a game asking for nothing new makes no more. */
const PIPELINES_AT_0_19 = 46;
const at = (x: number, y = 0, z = 0, s = 1) => new Float32Array([s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, x, y, z, 1]);

/** A ball, by turning a half circle. */
function ball(r = 1): Mesh {
  const n = 24;
  return revolve({ points: Array.from({ length: n + 1 }, (_, i) => { const a = -Math.PI / 2 + (Math.PI * i) / n; return [Math.max(0, Math.cos(a) * r), Math.sin(a) * r]; }) }, { segments: 48 });
}

/** A relief of soft lumps, wrapping. */
function lumps(side = 128) {
  const h = new Float32Array(side * side);
  for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) h[y * side + x] = 0.5 + 0.25 * Math.sin((x / side) * Math.PI * 8) + 0.25 * Math.sin((y / side) * Math.PI * 8);
  return reliefOf(side, h, 0.02);
}

/** The same for every vertex. */
function all(mesh: Mesh, v: readonly number[]): Mesh {
  const n = mesh.positions.length / 3;
  const surface = new Float32Array(n * SURFACE_VERTEX);
  for (let i = 0; i < n; i++) surface.set(v, i * SURFACE_VERTEX);
  return { ...mesh, surface };
}

describe('the made surface on the game renderer', () => {
  let gpu: Gpu, env: ReturnType<typeof bakeEnvironment>, r: GameRenderer, target: GPUTexture;
  beforeAll(async () => {
    gpu = await createDevice();
    env = bakeEnvironment(gpu, 'studio', { size: 64, mips: 5 });
    await env.samples;
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    r = new GameRenderer(gpu, 8, 8, 64, 100);
    await r.ready;
    r.setEnvironment(env.specular, env.brdf, env.mips);
    r.resize(W, H);
    r.look = { ...r.look, background: [0.02, 0.02, 0.03], occlusion: 0, ambient: 0.6, sunDir: [0.3, -0.6, 0.7], sunColour: [2, 2, 2] };
    r.post = { ...DEFAULT_POST, bloom: 0, vignette: 0, grain: 0 };
    r.economy = { ...FULL_ECONOMY };
    r.camera.fov = 20; r.camera.near = 1; r.camera.far = 100;
    r.camera.target = [0, 0, 0]; r.camera.position = [0, -20, 8];
    r.setLights(new LightPool(8));
    r.setRelief([lumps()]);
  });
  afterAll(() => { r?.dispose(); target?.destroy(); gpu?.device.destroy(); });
  // each test from the same place, so that one that fails half way through takes no other with it
  let look: GameRenderer['look'];
  beforeEach(() => {
    look ??= r.look;
    r.look = look;
    r.economy = { ...FULL_ECONOMY };
    r.setLights(new LightPool(8));
    r.setRelief([lumps()]);
  });

  async function draw(groups: GameGroup[], name?: string) {
    gpu.device.pushErrorScope('validation');
    r.setStatic(groups);
    await r.prepare();
    expect(r.frame(target.createView(), 'redraw', 0)).toBe(true);
    const e = await gpu.device.popErrorScope();
    expect(e?.message ?? null).toBeNull();
    const p = await readPixels(gpu, target);
    if (name) await saveFrame(name, p);
    return p;
  }
  /** The groups as they are, drawn again. */
  async function again(mode: 'keep' | 'redraw' = 'redraw') {
    await r.prepare();
    expect(r.frame(target.createView(), mode, 0)).toBe(true);
    return readPixels(gpu, target);
  }
  /** Counts the pipelines the device is asked for while `fn` runs. */
  async function counting(fn: (made: () => number) => Promise<void>) {
    const device = gpu.device as unknown as Record<string, (...a: unknown[]) => unknown>;
    const names = ['createRenderPipelineAsync', 'createComputePipelineAsync', 'createRenderPipeline', 'createComputePipeline'], originals = names.map((m) => device[m]);
    let made = 0;
    names.forEach((m, i) => { device[m] = function (this: unknown, ...a: unknown[]) { made++; return originals[i].apply(this, a); }; });
    try { await fn(() => made); } finally { names.forEach((m, i) => { device[m] = originals[i]; }); }
  }
  const GOLD: [number, number, number] = [1.0, 0.71, 0.29], YELLOW: [number, number, number] = [0.85, 0.5, 0.05];
  const thing = (x: number, surface: GroupSurface | undefined, albedo = GOLD, roughness = 0.3, mesh = ball()): GameGroup => ({ mesh, matrices: at(x), albedo, roughness, ...(surface ? { surface } : {}) });

  it('draws gold, paint, worn paint and rock as four different things', async () => {
    const worn = all(roundedBox([1.8, 1.8, 1.8], 0.25), [1, 1, 1, 1, 1, 0, 1, 0]);
    await draw([
      thing(-5, undefined), thing(-2.5, { metal: 1 }), thing(0, { coat: 1 }, YELLOW, 0.5),
      thing(2.5, { coat: 0.6, relief: 1, scale: 0.5, slope: 0.6, space: 'local', worn: { colour: [0.6, 0.6, 0.62], amount: 1 } }, YELLOW, 0.5, worn),
      thing(5, { relief: 1, scale: 0.5, slope: 1.5, cavity: 1 }, [0.3, 0.25, 0.2], 0.9),
    ], 'surface-sheet');
  });

  it('gives a metal no matte light: out of the sky and the highlight it is black, and paint is not', async () => {
    r.look = { ...r.look, ambient: 0 };
    // low on the ball, turned from the sun's highlight
    const side = { x0: 326, y0: 140, x1: 338, y1: 150 };
    const metal = await draw([thing(0, { metal: 1 }, GOLD, 0.1)]);
    const paint = await draw([thing(0, {}, GOLD, 0.1)]);
    const lum = (p: typeof metal) => meanIn(p, side.x0, side.y0, side.x1, side.y1).reduce((a, b) => a + b, 0);
    expect(lum(paint)).toBeGreaterThan(lum(metal) + 20);
  });

  it('wears its relief, and the ladder takes it away and gives it back', async () => {
    const g = [thing(0, { relief: 1, scale: 0.5, slope: 1.5 }, [0.4, 0.4, 0.4], 0.8)];
    const on = await draw(g);
    r.economy = { ...r.economy, relief: false };
    const off = await draw(g);
    r.economy = { ...r.economy, relief: true };
    const again = await draw(g);
    expect(differing(on, off)).toBeGreaterThan(2000);
    expect(differing(on, again)).toBe(0);
  });

  it('is exactly smooth while no relief is set, and wears one as soon as it is, with nothing compiled', async () => {
    const asks = [thing(0, { relief: 1, scale: 0.5, slope: 1.5, cavity: 1 }, [0.4, 0.4, 0.4], 0.8)];
    r.setRelief(null);
    const none = await draw(asks), smooth = await draw([thing(0, {}, [0.4, 0.4, 0.4], 0.8)]);
    expect(differing(none, smooth), 'a relief asked for and none there').toBe(0);
    await draw(asks);
    await counting(async (made) => {
      r.setRelief([lumps()]);
      const worn = await again();
      expect(differing(worn, none)).toBeGreaterThan(2000);
      expect(made(), 'pipelines made by a second set of reliefs').toBe(0);
    });
  });

  it('is fixed to the world or to the thing: only a relief of the thing\'s own goes with it', async () => {
    // the same patch of the ball, straight ahead, as the ball is turned a quarter round about the way it is looked at
    const turned = new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const s: GroupSurface = { relief: 1, scale: 0.37, slope: 1.5 };
    const both = async (space: 'world' | 'local') => {
      const g = { ...thing(0, { ...s, space }, [0.4, 0.4, 0.4], 0.9) };
      return differing(await draw([g]), await draw([{ ...g, matrices: turned }]));
    };
    expect(await both('world'), 'a ball turned under a relief of the world\'s').toBeLessThan(200);
    expect(await both('local'), 'and with one of its own').toBeGreaterThan(1000);
  });

  it('is lit as the shape it is when it is stretched one way', async () => {
    // a slope of a half on x, pressed to a quarter of its height, is a slope of an eighth: it is lit as one made so
    const wedge = (dz: number): Mesh => {
      const l = Math.hypot(dz, 2), n = [-dz / l, 0, 2 / l];
      return {
        positions: new Float32Array([-1, -1, 0, 1, -1, dz, 1, 1, dz, -1, 1, 0]), normals: new Float32Array([...n, ...n, ...n, ...n]),
        uvs: new Float32Array(8), indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      };
    };
    const pressed = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0.25, 0, 0, 0, 0, 1]);
    const middle = (p: Awaited<ReturnType<typeof draw>>) => meanIn(p, 310, 122, 330, 134);
    const a = middle(await draw([{ ...thing(0, { metal: 0 }, GOLD, 0.6, wedge(2)), matrices: pressed }]));
    const b = middle(await draw([thing(0, { metal: 0 }, GOLD, 0.6, wedge(0.5))]));
    a.forEach((x, k) => expect(Math.abs(x - b[k]), `channel ${k}`).toBeLessThan(1.5));
  });

  it('has a metal in a black place as black as the place, where its reflections are lit by the lamps', async () => {
    r.look = { ...look, sunColour: [0, 0, 0] };
    const free = await draw([thing(0, { metal: 1 })]), held = await draw([thing(0, { metal: 1, lit: 1 })]);
    const lum = (p: typeof free) => meanIn(p, 300, 100, 340, 150).reduce((a, b) => a + b, 0);
    expect(lum(free)).toBeGreaterThan(60);
    expect(lum(held)).toBeLessThan(6);
    // and a lamp come near it lights it, whichever way it is turned from it
    const lights = new LightPool(8);
    lights.add({ position: [0, 6, 6], colour: [1, 1, 1], intensity: 60, radius: 40 });
    r.setLights(lights);
    expect(lum(await draw([thing(0, { metal: 1, lit: 1 })]))).toBeGreaterThan(30);
  });

  it('glows where its vertices say so and nowhere else, in the dark', async () => {
    r.look = { ...look, sunColour: [0, 0, 0], ambient: 0 };
    const lum = (p: Awaited<ReturnType<typeof draw>>) => meanIn(p, 310, 110, 330, 140).reduce((a, b) => a + b, 0);
    expect(lum(await draw([thing(0, { glow: 2 }, GOLD, 0.5, all(ball(), [1, 1, 1, 1, 0, 0, 1, 1]))]))).toBeGreaterThan(200);
    expect(lum(await draw([thing(0, { glow: 2 })]))).toBeLessThan(20);
  });

  it('keeps its numbers to itself: two groups of one mesh are two materials', async () => {
    const metal = thing(-2, { metal: 1 }), paint = thing(2, { coat: 1 }, YELLOW, 0.5);
    const left = (p: Awaited<ReturnType<typeof draw>>) => meanIn(p, 150, 60, 310, 200), right = (p: Awaited<ReturnType<typeof draw>>) => meanIn(p, 330, 60, 490, 200);
    const [one, other, both] = [await draw([metal]), await draw([paint]), await draw([metal, paint])];
    expect(left(both)).toEqual(left(one));
    expect(right(both)).toEqual(right(other));
  });

  it('is lit the same to the byte by the lamps its place in the grid has as by all of them, whenever they were set', async () => {
    // small and great, in no order, and more than r has room for
    const many = new GameRenderer(gpu, 90, 8, 64, 100);
    try {
      await many.ready;
      many.setEnvironment(env.specular, env.brdf, env.mips);
      many.resize(W, H);
      many.look = { ...r.look, sunColour: [0, 0, 0] };
      many.post = r.post;
      Object.assign(many.camera, { fov: 20, near: 1, far: 100, target: [0, 0, 0], position: [0, -20, 8] });
      const pool = new LightPool(90);
      let s = 11;
      const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
      for (let i = 0; i < 90; i++) pool.add({ position: [rnd() * 24 - 12, rnd() * 10 - 8, rnd() * 4], radius: i % 3 ? 1.5 + rnd() : 7, colour: [rnd(), rnd(), rnd()], intensity: 6 });
      many.setLights(pool);
      many.setStatic([thing(-3, { metal: 1 }), thing(0, { coat: 1, lit: 1 }, YELLOW), thing(3, { metal: 0.2, lit: 1 })]);
      const shot = async (cullLights: boolean) => {
        many.economy = { ...FULL_ECONOMY, cullLights };
        await many.prepare();
        expect(many.frame(target.createView(), 'redraw', 0)).toBe(true);
        return readPixels(gpu, target);
      };
      const before = await shot(true);
      expect(meanIn(before, 0, 0, W, H)[0], 'lit at all').toBeGreaterThan(4);
      expect(differing(before, await shot(false)), 'against every lamp asked in turn').toBe(0);
      many.setLights(pool);
      expect(differing(before, await shot(true)), 'the lamps set again, after the surface was').toBe(0);
      many.setLights(new LightPool(90));
      const dark = await shot(true);
      expect(differing(dark, await shot(false)), 'none of them left in the grid once they are gone').toBe(0);
      expect(meanIn(dark, 0, 0, W, H)[0]).toBeLessThan(meanIn(before, 0, 0, W, H)[0]);
    } finally {
      many.dispose();
    }
  });

  it('is drawn the same kept as redrawn, and a kept frame follows its reliefs and the rung', async () => {
    const g = [thing(0, { relief: 1, scale: 0.5, slope: 1.5 }, [0.4, 0.4, 0.4], 0.8)];
    for (const antialias of ['none', 'msaa'] as const) {
        r.look = { ...look, antialias };
      const redrawn = await draw(g);
      expect(differing(await again('keep'), redrawn), `kept, ${antialias}`).toBe(0);
      r.economy = { ...r.economy, relief: false };
      const smooth = await again('redraw');
      expect(differing(smooth, redrawn)).toBeGreaterThan(2000);
      expect(differing(await again('keep'), smooth), `kept with the reliefs off, ${antialias}`).toBe(0);
      r.economy = { ...r.economy, relief: true };
      expect(differing(await again('keep'), redrawn), `kept with them on again, ${antialias}`).toBe(0);
      r.look = look;
    }
  });

  it('is drawn plain in a toon look, from its albedo and roughness', async () => {
    r.look = { ...look, shading: 'toon' };
    expect(differing(await draw([thing(0, { metal: 1, coat: 1, glow: 3 })]), await draw([thing(0, undefined)]))).toBe(0);
  });

  it('comes back as it was from every rung of the ladder, and from another size', async () => {
    const g = [thing(-2, { metal: 1, lit: 0.5 }), thing(2, { coat: 1, relief: 1, scale: 0.5, slope: 1 }, YELLOW, 0.5)];
    const was = await draw(g);
    const economy = r.economy;
    for (const rung of [{ shadows: false }, { points: false }, { cullLights: false }, { occlusion: false }, { fog: false }, { post: false }]) {
      r.economy = { ...economy, ...rung };
      await again();
      r.economy = economy;
      expect(differing(await again(), was), JSON.stringify(rung)).toBe(0);
    }
    r.resize(1, 1); r.resize(333, 77); r.resize(W, H);
    expect(differing(await again(), was), 'resized and back').toBe(0);
  });

  it('is drawn beside clear water that mirrors the scene, which has it plain', async () => {
    r.look = { ...look, clear: { mirrorScene: true } };
    const g = [...bed(), thing(0, { metal: 1, relief: 1 }), water()];
    // `draw` holds that the device refused nothing, the mirror's pass among it
    const mirrored = await draw(g);
    expect(differing(mirrored, await draw(bed()))).toBeGreaterThan(2000);
  });

  it('is refused, by name, on a group that is another kind of thing as well', () => {
    const g = thing(0, {});
    expect(() => r.setStatic([{ ...g, patterns: new Float32Array(8) }])).toThrow(/a surface and also/);
    expect(() => r.setStatic([{ ...g, surface: { metal: NaN } }])).toThrow(/metal/);
    r.setStatic([]);
  });

  it('sways as a plain group does: the same outline at the same moment, and still to the pixel with no wind', async () => {
    const post = roundedBox([0.6, 0.6, 3], 0.1, { steps: 1 }), sway = { strength: 1.2, height: 1.5 }, wind = { direction: [1, 0] as [number, number], strength: 1, gustSize: 20, gustSpeed: 4 };
    const plain = thing(0, undefined, GOLD, 0.5, post), dressed = thing(0, { relief: 1, scale: 0.5 }, GOLD, 0.5, post);
    // light on black, so that what is drawn is told from what is not
    r.look = { ...r.look, background: [0, 0, 0], ambient: 1 };
    const outline = (p: Awaited<ReturnType<typeof draw>>, q: typeof p) => {
      let odd = 0;
      for (let i = 0; i < p.rgb.length; i += 3) if ((p.rgb[i] + p.rgb[i + 1] + p.rgb[i + 2] > 0) !== (q.rgb[i] + q.rgb[i + 1] + q.rgb[i + 2] > 0)) odd++;
      return odd;
    };
    const before = r.wind;
    try {
      const still = await draw([dressed]);
      expect(differing(still, await draw([{ ...dressed, sway }])), 'with no wind').toBe(0);
      r.wind = wind;
      r.time = 3;
      const bent = await draw([{ ...dressed, sway }], 'surface-sway');
      expect(outline(bent, still), 'bent').toBeGreaterThan(400);
      expect(outline(bent, await draw([{ ...plain, sway }])), 'as the plain one is').toBe(0);
      // one that sways among those that do not, each with its own second bind group and third
      expect(outline(await draw([thing(-5, { metal: 1 }), { ...dressed, sway }, { ...plain, matrices: at(5), sway }, thing(5, {})]), bent)).toBeGreaterThan(400);
      await draw([{ ...dressed, sway }]);
      expect(differing(await again('keep'), bent), 'over a kept frame').toBe(0);
      // at four samples its edges are softened, so it is where it bends to that is held, and not its outline to the pixel
      r.look = { ...r.look, antialias: 'msaa' };
      const four = await draw([{ ...dressed, sway }]);
      expect(outline(four, bent), 'at four samples').toBeLessThan(outline(four, still));
      r.look = { ...r.look, antialias: 'none' };
      r.economy = { ...r.economy, wind: false };
      expect(differing(await draw([{ ...dressed, sway }]), still), 'the ladder has given the wind up').toBe(0);
      r.economy = { ...FULL_ECONOMY };
      // a toon look has it plain, and still, and its shadow with it
      r.look = { ...r.look, shading: 'toon' };
      expect(differing(await draw([{ ...dressed, sway }]), await draw([dressed])), 'in a toon look').toBe(0);
    } finally { r.wind = before; r.time = 0; }
  });

  it('compiles eight builds more, and the two depth builds that bend, for the first surface that sways', async () => {
    await counting(async (made) => {
      const fresh = new GameRenderer(gpu, 8, 8, 64, 100);
      await fresh.ready;
      fresh.setStatic([thing(0, { metal: 1 })]);
      await fresh.prepare();
      const before = made();
      fresh.setStatic([{ ...thing(0, { metal: 1 }), sway: { strength: 1, height: 1 } }]);
      await fresh.prepare();
      expect(made() - before).toBe(8 + 2);
      fresh.dispose();
    });
  });

  it('compiles nothing for a game with none, and its eight builds once for a game with one', async () => {
    await counting(async (made) => {
      const fresh = new GameRenderer(gpu, 8, 8, 64, 100);
      await fresh.ready;
      expect(made(), 'pipelines made before ready').toBe(PIPELINES_AT_0_19);
      fresh.setStatic([thing(0, undefined)]);
      await fresh.prepare();
      expect(made(), 'pipelines made by a group with no surface').toBe(PIPELINES_AT_0_19);
      fresh.setStatic([thing(0, { metal: 1 })]);
      await fresh.prepare();
      expect(made(), 'pipelines made by the first surface').toBe(PIPELINES_AT_0_19 + 8);
      fresh.setDynamic([thing(2, { coat: 1 })]);
      await fresh.prepare();
      expect(made(), 'and by the second').toBe(PIPELINES_AT_0_19 + 8);
      fresh.dispose();
    });
  });

  it('lets go of everything it made', async () => {
    const device = gpu.device as unknown as { createBuffer: (d: GPUBufferDescriptor) => GPUBuffer; createTexture: (d: GPUTextureDescriptor) => GPUTexture };
    const live = new Set<string>();
    const [buffer, texture] = [device.createBuffer, device.createTexture];
    const watched = <T extends { destroy(): undefined | void }>(made: T, label = '') => {
      if (!/surface|relief/.test(label)) return made;
      const name = `${label} ${live.size}-${Math.round(performance.now() * 1000)}`, gone = made.destroy.bind(made);
      live.add(name);
      made.destroy = () => { live.delete(name); gone(); };
      return made;
    };
    device.createBuffer = function (d) { return watched(buffer.call(this, d), d.label); };
    device.createTexture = function (d) { return watched(texture.call(this, d), d.label); };
    try {
      const fresh = new GameRenderer(gpu, 8, 8, 64, 100);
      await fresh.ready;
      fresh.setRelief([lumps()]);
      fresh.setRelief([lumps(), lumps()]);
      fresh.setStatic([thing(0, { relief: 1 })]);
      fresh.setStatic([thing(0, { relief: 2 }), thing(2, {})]);
      fresh.setDynamic([thing(1, {})]);
      // two buffers a group, the rungs and the one relief: what was replaced has gone already
      expect(live.size).toBe(3 * 2 + 1 + 1);
      await fresh.prepare();
      fresh.dispose();
      expect([...live]).toEqual([]);
    } finally { device.createBuffer = buffer; device.createTexture = texture; }
  });
});
