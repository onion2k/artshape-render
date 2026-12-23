/**
 * Motes on a real device: smoke the lamps light, chips that tumble and come to rest, glass, sparks and drops drawn out
 * along their flight, in a build of the particles' own shader made only when a game first asks. VITE_FRAME_DIR writes the frames.
 */
/// <reference types="vite/client" />
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDevice, type Gpu } from '../../gpu/context';
import { bakeEnvironment } from '../../render/env';
import { DEFAULT_POST, FULL_ECONOMY, GameRenderer } from '../renderer';
import { LightPool, type PointLight } from '../lights';
import type { Emit } from '../particles';
import { MOTE_SHAPES } from '../motes';
import { differing, meanIn, readPixels, saveFrame, type Pixels } from './frame';

const SIZE = 256;
const lum = (c: readonly number[]) => (c[0] + c[1] + c[2]) / 3;

describe('motes on the game renderer', () => {
  let gpu: Gpu, env: ReturnType<typeof bakeEnvironment>, r: GameRenderer, target: GPUTexture;
  const view = () => target.createView();
  const lamp = (x: number, z: number, more: Partial<PointLight> = {}): PointLight => ({ position: [x, -40, z], radius: 400, colour: [1, 1, 1], intensity: 12, ...more });
  function light(...lights: PointLight[]) { const p = new LightPool(8); for (const l of lights) p.add(l); r.setLights(p); }
  function dress(to: GameRenderer) {
    to.setEnvironment(env.specular, env.brdf, env.mips);
    to.resize(SIZE, SIZE);
    to.setStatic([]); to.setDynamic([]); to.setLights(new LightPool(8));
    to.look = { ...to.look, ambient: 0, exposure: 1, falloffHalf: 200, sunColour: [0, 0, 0], background: [0, 0, 0] };
    to.post = { ...DEFAULT_POST, bloom: 0, vignette: 0, grain: 0 };
    // from the south, level, so that up in the world is up in the picture and x goes across it
    to.camera.position = [0, -300, 0]; to.camera.target = [0, 0, 0];
    to.gravity = 0;
  }

  beforeAll(async () => {
    gpu = await createDevice();
    env = bakeEnvironment(gpu, 'studio', { size: 32, mips: 3 });
    await env.samples;
    target = gpu.device.createTexture({ size: [SIZE, SIZE], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    r = new GameRenderer(gpu, 8, 8, 4096);
    await r.ready;
    dress(r);
    r.askMotes();
    await r.prepare();
  });
  afterAll(() => { r?.dispose(); env?.dispose(); target?.destroy(); gpu?.device.destroy(); });
  beforeEach(() => { dress(r); r.economy = { ...FULL_ECONOMY }; for (let i = 0; i < 14; i++) r.frame(view(), 'redraw', 0.5); });

  const puff: Emit = { position: [0, 0, 0], velocity: [0, 0, 0], spread: 0, count: 1, life: 4, size: 60, colour: [0.5, 0.5, 0.5], alpha: 1, gravity: 0, shape: 'puff', lit: true };
  /** One burst, born now and shot `age` seconds on. */
  async function shot(e: Emit | Emit[], age = 0.4, name = '', on = r): Promise<Pixels> {
    gpu.device.pushErrorScope('validation');
    for (const one of Array.isArray(e) ? e : [e]) expect(on.emit(one)).toBe(true);
    for (let t = 0; t < age; t += 1 / 60) expect(on.frame(view(), 'redraw', 1 / 60)).toBe(true);
    expect((await gpu.device.popErrorScope())?.message ?? null).toBeNull();
    const p = await readPixels(gpu, target);
    if (name) await saveFrame(`motes-${name}`, p);
    return p;
  }
  const middle = (p: Pixels) => meanIn(p, 100, 100, 156, 156);
  const lit = (p: Pixels, over = 10) => { let n = 0; for (let i = 0; i < p.rgb.length; i += 3) if (p.rgb[i] + p.rgb[i + 1] + p.rgb[i + 2] > over * 3) n++; return n; };
  /** How much wider than tall what is bright is, by the spread of its pixels. */
  function spread(p: Pixels) {
    let w = 0, mx = 0, my = 0;
    const each = (f: (x: number, y: number, v: number) => void) => { for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) { const i = (y * SIZE + x) * 3, v = p.rgb[i] + p.rgb[i + 1] + p.rgb[i + 2]; if (v > 24) f(x, y, v); } };
    each((x, y, v) => { w += v; mx += v * x; my += v * y; });
    mx /= w; my /= w;
    let xx = 0, yy = 0;
    each((x, y, v) => { xx += v * (x - mx) ** 2; yy += v * (y - my) ** 2; });
    return { wide: Math.sqrt(xx / w), tall: Math.sqrt(yy / w), x: mx, y: my };
  }

  it('is black smoke in the dark, and the lamp\'s own colour beside one', async () => {
    const dark = await shot(puff);
    expect(lum(middle(dark))).toBeLessThan(1);
    light(lamp(0, 0, { colour: [1, 0.2, 0.05] }));
    const red = middle(await shot(puff, 0.4, 'lit'));
    expect(red[0]).toBeGreaterThan(40);
    expect(red[0]).toBeGreaterThan(red[2] * 2.5);
  });

  it('hides what is behind it though it is dark', async () => {
    r.look = { ...r.look, background: [0.5, 0.5, 0.5] };
    const corner = meanIn(await shot(puff), 0, 0, 20, 20), mid = middle(await shot([], 0.02));
    expect(lum(mid)).toBeLessThan(lum(corner) * 0.5);
  });

  it('is brighter on the side the lamp is', async () => {
    light(lamp(140, 0));
    // several, since the lumps of any one are lit and shaded too
    let near = 0, far = 0;
    for (let k = 0; k < 6; k++) {
      for (let i = 0; i < 14; i++) r.frame(view(), 'redraw', 0.5);
      const p = await shot(puff, 0.4, k ? '' : 'side');
      near += lum(meanIn(p, 144, 100, 170, 156)); far += lum(meanIn(p, 86, 100, 112, 156));
    }
    expect(near).toBeGreaterThan(far * 1.3);
  });

  it('takes nothing from a lamp out of reach, or facing away, or given up', async () => {
    light(lamp(0, 0, { radius: 30 }));
    expect(lum(middle(await shot(puff)))).toBeLessThan(1);
    light(lamp(0, 0, { direction: [0, -1, 0], cone: [20, 30] }));
    expect(lum(middle(await shot([], 0.02)))).toBeLessThan(1);
    light(lamp(0, 0));
    expect(lum(middle(await shot([], 0.02)))).toBeGreaterThan(20);
    r.economy = { ...FULL_ECONOMY, points: false };
    expect(lum(middle(await shot([], 0.02)))).toBeLessThan(1);
  });

  it('burns by itself when it is not lit: a flame needs no lamp', async () => {
    const p = await shot({ ...puff, lit: false, colour: [2, 0.7, 0.1] }, 0.3, 'flame');
    expect(middle(p)[0]).toBeGreaterThan(100);
    expect(middle(p)[0]).toBeGreaterThan(middle(p)[2] * 2);
  });

  it('is torn at its edge, and more so as it thins, where a disc is round', async () => {
    light(lamp(0, 0));
    /** How unevenly far out the edge is, all the way round, as a share of how far. */
    const ragged = (p: Pixels) => {
      const out: number[] = [];
      for (let a = 0; a < 64; a++) {
        let far = 0;
        for (let q = 0; q < 120; q++) {
          const x = Math.round(128 + Math.cos((a / 64) * 2 * Math.PI) * q), y = Math.round(128 + Math.sin((a / 64) * 2 * Math.PI) * q), i = (y * SIZE + x) * 3;
          if (p.rgb[i] + p.rgb[i + 1] + p.rgb[i + 2] > 45) far = q;
        }
        out.push(far);
      }
      const mean = out.reduce((s, v) => s + v) / out.length;
      return Math.sqrt(out.reduce((s, v) => s + (v - mean) ** 2, 0) / out.length) / mean;
    };
    const young = ragged(await shot(puff, 0.4)), old = ragged(await shot([], 1.6, 'old'));
    for (let i = 0; i < 14; i++) r.frame(view(), 'redraw', 0.5);
    const disc = ragged(await shot({ ...puff, shape: 'disc', lit: false }, 0.4));
    expect(young).toBeGreaterThan(disc * 3);
    expect(old).toBeGreaterThan(young);
  });

  it('is as wide as it is tall, taken together, and never cut off at the edge of its quad', async () => {
    light(lamp(0, 0));
    let wide = 0, tall = 0, edge = 0;
    for (let k = 0; k < 8; k++) {
      for (let i = 0; i < 14; i++) r.frame(view(), 'redraw', 0.5);
      const p = await shot(puff, 0.4), s = spread(p);
      wide += s.wide; tall += s.tall;
      expect(Math.max(s.wide / s.tall, s.tall / s.wide)).toBeLessThan(1.5);
      // the steepest step from one pixel to the next but one, anywhere
      for (let y = 0; y < SIZE; y++) for (let x = 2; x < SIZE; x++) edge = Math.max(edge, Math.abs(p.rgb[(y * SIZE + x) * 3] - p.rgb[(y * SIZE + x - 2) * 3]));
    }
    expect(Math.abs(Math.log(wide / tall))).toBeLessThan(0.12);
    expect(edge).toBeLessThan(75);
  });

  it('fades out where it meets the floor, and is not cut off along it', async () => {
    light(lamp(0, 0));
    const p = await shot({ ...puff, floor: -20 }, 0.4, 'floor');
    // brightness down the middle of the picture: no step from one row to the next where the floor is
    let step = 0;
    for (let y = 120; y < 200; y++) step = Math.max(step, Math.abs(lum(meanIn(p, 110, y, 146, y + 1)) - lum(meanIn(p, 110, y + 1, 146, y + 2))));
    expect(step).toBeLessThan(14);
    // and nothing of it under the floor, which is 20 units down
    const down = Math.round(128 + (24 / 300 / Math.tan((r.camera.fov * Math.PI) / 360)) * 128);
    expect(lum(meanIn(p, 60, down, 196, SIZE))).toBeLessThan(1);
  });

  it('draws a spark out along its flight, and longer the faster it goes', async () => {
    const spark: Emit = { ...puff, shape: 'streak', lit: false, alpha: 0, size: 4, colour: [2, 1.2, 0.4], life: 2 };
    const still = spread(await shot(spark, 0.05));
    for (let i = 0; i < 14; i++) r.frame(view(), 'redraw', 0.5);
    const slow = spread(await shot({ ...spark, position: [-20, 0, 0], velocity: [300, 0, 0] }, 0.05));
    for (let i = 0; i < 14; i++) r.frame(view(), 'redraw', 0.5);
    const fast = spread(await shot({ ...spark, position: [-40, 0, 0], velocity: [900, 0, 0] }, 0.05, 'spark'));
    expect(still.wide / still.tall).toBeLessThan(1.6);
    expect(slow.wide / slow.tall).toBeGreaterThan(1.8);
    expect(fast.wide).toBeGreaterThan(slow.wide * 1.5);
    // straight along its flight: the two halves of it either side of the line are alike
    expect(Math.abs(fast.y - 127.5)).toBeLessThan(0.6);
    // and up the picture when it flies up
    for (let i = 0; i < 14; i++) r.frame(view(), 'redraw', 0.5);
    const up = spread(await shot({ ...spark, position: [0, 0, -40], velocity: [0, 0, 900] }, 0.05));
    expect(up.tall).toBeGreaterThan(up.wide * 1.8);
  });

  it('gives a chip corners, and turns it', async () => {
    light(lamp(-60, 60));
    const chip: Emit = { ...puff, shape: 'chip', tumble: 1 };
    const a = await shot(chip, 0.2, 'chip'), b = await shot([], 0.3);
    expect(lit(a)).toBeGreaterThan(400);
    expect(differing(a, b)).toBeGreaterThan(300);
    for (let i = 0; i < 14; i++) r.frame(view(), 'redraw', 0.5);
    const c = await shot({ ...chip, tumble: 0 }, 0.2), d = await shot([], 0.3);
    expect(differing(c, d)).toBeLessThan(60);
  });

  it('sees through glass and water, and not through stone', async () => {
    r.look = { ...r.look, background: [0.3, 0.3, 0.3] };
    const through: Record<string, number> = {};
    for (const shape of ['chip', 'shard', 'drop'] as const) {
      for (let i = 0; i < 14; i++) r.frame(view(), 'redraw', 0.5);
      through[shape] = lum(meanIn(await shot({ ...puff, shape, tumble: 0, size: 70 }, 0.2, shape), 118, 118, 138, 138));
    }
    expect(through.chip).toBeLessThan(3);
    expect(through.shard).toBeGreaterThan(20);
    expect(through.drop).toBeGreaterThan(20);
  });

  it('comes to rest on the floor when it may bounce, and is gone when it may not', async () => {
    light(lamp(0, 0));
    r.gravity = 400;
    const falling: Emit = { ...puff, shape: 'chip', size: 12, position: [0, 0, 40], floor: -30, gravity: 1, life: 6 };
    const first = await shot({ ...falling, bounce: 0.4 }, 2);
    expect(lit(first)).toBeGreaterThan(30);
    // at rest: neither moved nor turned a second later
    const later = await shot([], 0.5, 'rest');
    expect(differing(first, later)).toBeLessThan(12);
    const y = spread(later).y;
    expect(Math.abs(y - (128 + (30 / 300 / Math.tan((r.camera.fov * Math.PI) / 360)) * 128))).toBeLessThan(10);
    for (let i = 0; i < 14; i++) r.frame(view(), 'redraw', 0.5);
    expect(lit(await shot(falling, 2))).toBe(0);
  });

  it('draws the shapes there were to the very pixel, in either build', async () => {
    const fresh = async (motes: boolean) => {
      const f = new GameRenderer(gpu, 8, 8, 1024);
      await f.ready;
      dress(f);
      if (motes) { f.askMotes(); await f.prepare(); f.emit({ ...puff, count: 1, position: [5000, 0, 0] }); }
      else f.emit({ ...puff, shape: 'disc', count: 1, position: [5000, 0, 0] });
      const old: Emit[] = (['disc', 'leaf', 'petal'] as const).map((shape, k) => ({ ...puff, shape, lit: false, size: 24, count: 9, spread: 90, alpha: k ? 0.8 : 0, colour: [0.4 + k * 0.2, 0.7, 0.3], fade: [0.1, 0.2, 0.9] }));
      const p = await shot(old, 0.5, '', f);
      f.dispose();
      return p;
    };
    const [plain, made] = [await fresh(false), await fresh(true)];
    expect(lit(plain)).toBeGreaterThan(1000);
    expect(differing(plain, made)).toBe(0);
  });

  it('compiles nothing until it is asked, then once, and until then draws a mote as the disc it was', async () => {
    const device = gpu.device as unknown as { createRenderPipelineAsync: (d: GPURenderPipelineDescriptor) => Promise<GPURenderPipeline> };
    const real = device.createRenderPipelineAsync;
    let made = 0;
    device.createRenderPipelineAsync = function (d) { made++; return real.call(this, d); };
    try {
      const f = new GameRenderer(gpu, 8, 8, 1024);
      await f.ready;
      dress(f);
      await f.prepare();
      const before = made;
      const disc = await shot({ ...puff, shape: 'disc', lit: false }, 0.3, '', f);
      expect(made).toBe(before);
      f.dispose();
      // another, as new, so that its first particle is the other's own size
      const g = new GameRenderer(gpu, 8, 8, 1024);
      await g.ready;
      dress(g);
      const at = made;
      // the emit asks, and this one is born before the build can be in
      g.emit(puff);
      expect(made).toBe(at + 1);
      for (let t = 0; t < 0.3; t += 1 / 60) g.frame(view(), 'redraw', 1 / 60);
      expect(differing(disc, await readPixels(gpu, target))).toBe(0);
      await g.prepare();
      for (const shape of MOTE_SHAPES) g.emit({ ...puff, shape });
      expect(made).toBe(at + 1);
      g.dispose();
    } finally { device.createRenderPipelineAsync = real; }
  });

  it('is drawn alike over a kept frame, at four samples, and with the fog its own', async () => {
    const pool = new LightPool(8);
    pool.add(lamp(0, 0));
    /** The same puff, the first a renderer has, drawn one way. */
    const drawn = async (name: string, set: (f: GameRenderer) => void, mode: 'redraw' | 'keep' = 'redraw') => {
      const f = new GameRenderer(gpu, 8, 8, 1024);
      await f.ready;
      dress(f);
      f.setLights(pool);
      f.askMotes();
      set(f);
      await f.prepare();
      const p = await shot(puff, 0.4, name, f);
      if (mode === 'keep') f.frame(view(), 'keep', 0);
      const got = mode === 'keep' ? await readPixels(gpu, target) : p;
      f.dispose();
      return got;
    };
    const one = await drawn('one', () => {}), level = lum(middle(one));
    expect(level).toBeGreaterThan(20);
    expect(differing(one, await drawn('', () => {}, 'keep'))).toBe(0);
    expect(Math.abs(lum(middle(await drawn('four', (f) => { f.look = { ...f.look, antialias: 'msaa' }; }))) - level)).toBeLessThan(1);
    // fogged by its own distance: some of it is taken, and it is there
    const fogged = lum(middle(await drawn('own', (f) => { f.fog = { ...f.fog, density: 0.002, base: -1e6, height: 1e7, reach: 400 }; f.particleFog = 'own'; })));
    expect(fogged).toBeGreaterThan(5);
    expect(fogged).toBeLessThan(level - 3);
  });

  it('lets go of what it made', () => {
    const device = gpu.device as unknown as { createBuffer: (d: GPUBufferDescriptor) => GPUBuffer; createTexture: (d: GPUTextureDescriptor) => GPUTexture };
    const [buffer, texture] = [device.createBuffer, device.createTexture];
    let live = 0;
    const watched = <T extends { destroy(): undefined | void }>(made: T) => { live++; const gone = made.destroy.bind(made); made.destroy = () => { live--; gone(); }; return made; };
    device.createBuffer = function (d) { return /mote|light grid/.test(d.label ?? '') ? watched(buffer.call(this, d)) : buffer.call(this, d); };
    device.createTexture = function (d) { return /mote/.test(d.label ?? '') ? watched(texture.call(this, d)) : texture.call(this, d); };
    try {
      const f = new GameRenderer(gpu, 8, 8, 64);
      expect(live).toBe(0);
      f.askMotes(); f.askMotes();
      expect(live).toBe(2);
      f.dispose();
      expect(live).toBe(0);
    } finally { device.createBuffer = buffer; device.createTexture = texture; }
  });

  it('are gone at a word, with what was asked for this frame, and what is thrown next is all there is', async () => {
    const left: Emit = { ...puff, position: [-70, 0, 0] }, right: Emit = { ...puff, position: [70, 0, 0] };
    light(lamp(0, 0));
    await shot(left, 0.4);
    r.emit(left);
    r.clearParticles();
    expect(r.particles.pendingEmitters).toBe(0);
    expect(lit(await shot([], 0.05))).toBe(0);
    expect(r.particles.live).toBe(0);
    const after = await shot(right, 0.4);
    expect(meanIn(after, 170, 100, 200, 156).reduce((a, b) => a + b)).toBeGreaterThan(30);
    expect(lum(meanIn(after, 40, 100, 90, 156))).toBeLessThan(1);
    expect(r.particles.live).toBe(1);
  });
});
