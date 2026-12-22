/**
 * A group that sways, on a real device. The WGSL's bend is `swayAt`'s at a dozen points and more; a tall thin mesh drawn
 * at two moments in a wind differs in the pixels of its top and not of its foot; its shadow on the ground, the sun's and
 * a spot's, and the contact shade the occlusion's prepass lays beside it, move with it; in a still wind, at a strength of
 * nought and with `economy.wind` false it is the pixels of the same group without `sway`; it holds on every rung of the
 * ladder, in both looks and each antialiasing mode, in a kept frame, as a mover, and at any scale; and it is refused by
 * name where it cannot stand. VITE_FRAME_DIR writes the frames.
 *
 * The scenes are measured against themselves, never against a number written here: the moments are found by the sum
 * itself (`swayAt`, held to the shader by the first test), the places probed are worked out from the geometry, and what
 * does not sway is compared with the same scene drawn by a group that never asked.
 */
/// <reference types="vite/client" />
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDevice, shader, type Gpu } from '../../gpu/context';
import { MeshBuilder, type Mesh } from '../../mesh/types';
import { bakeEnvironment } from '../../render/env';
import { DEFAULT_POST, FULL_ECONOMY, GameRenderer, type FrameMode, type GameEconomy, type GameGroup } from '../renderer';
import { LightPool } from '../lights';
import { GRASS_HASH_WGSL, GROUND_NOISE_WGSL, type Wind } from '../grass';
import { SWAY_GROUP_FLOATS, SWAY_WGSL, SWAY_WIND_FLOATS, packSwayGroup, packSwayWind, swayAt, type GroupSway } from '../sway';
import { packFlow, FLOW_RIPPLE } from '../flow';
import { packTexture } from '../texture';
import { differing, meanIn, readPixels, saveFrame, type Pixels } from './frame';

const W = 192, H = 192;
const WIND: Wind = { direction: [1, 0], strength: 1, gustSize: 20, gustSpeed: 4 };
/** A tree's worth of bend: the top of a post forty tall moves sixteen units in the gust's peak, nothing below the eighth. */
const TREE: GroupSway = { strength: 16, from: 8, height: 40 };
const HEIGHT = 40;
const GREEN: [number, number, number] = [0.3, 0.55, 0.2];

/** An upright box `wx` by `wy` and `h` tall standing on z = 0, its sides cut every four units so the bend has vertices to move. */
function column(wx: number, wy: number, h: number, rings = Math.round(h / 4)): Mesh {
  const b = new MeshBuilder();
  // each side: the middle of its foot, its normal, and the half of its width along x and along y
  const sides: [number, number, number, number, number, number][] = [
    [0, -wy / 2, 0, -1, wx / 2, 0], [0, wy / 2, 0, 1, wx / 2, 0], [-wx / 2, 0, -1, 0, 0, wy / 2], [wx / 2, 0, 1, 0, 0, wy / 2],
  ];
  for (const [cx, cy, nx, ny, hx, hy] of sides) {
    const base = b.vertexCount;
    for (let k = 0; k <= rings; k++)
      for (const s of [-1, 1]) b.vertex(cx + s * hx, cy + s * hy, (k * h) / rings, nx, ny, 0, (s + 1) / 2, k / rings);
    for (let k = 0; k < rings; k++) b.quad(base + k * 2, base + k * 2 + 1, base + k * 2 + 3, base + k * 2 + 2);
  }
  const top = b.vertexCount;
  b.vertex(-wx / 2, -wy / 2, h, 0, 0, 1, 0, 0);
  b.vertex(wx / 2, -wy / 2, h, 0, 0, 1, 1, 0);
  b.vertex(wx / 2, wy / 2, h, 0, 0, 1, 1, 1);
  b.vertex(-wx / 2, wy / 2, h, 0, 0, 1, 0, 1);
  b.quad(top, top + 1, top + 2, top + 3);
  return b.build();
}

/** A flat square, `half` either side of the origin, facing up at z = 0. */
function floor(half: number): Mesh {
  const b = new MeshBuilder();
  b.vertex(-half, -half, 0, 0, 0, 1, 0, 0);
  b.vertex(half, -half, 0, 0, 0, 1, 1, 0);
  b.vertex(half, half, 0, 0, 0, 1, 1, 1);
  b.vertex(-half, half, 0, 0, 0, 1, 0, 1);
  b.quad(0, 1, 2, 3);
  return b.build();
}

/** A wall standing on z = 0 at y = `y`, facing -y, from x = -half to half and `h` tall. */
function wall(y: number, half: number, h: number): Mesh {
  const b = new MeshBuilder();
  b.vertex(-half, y, 0, 0, -1, 0, 0, 0);
  b.vertex(half, y, 0, 0, -1, 0, 1, 0);
  b.vertex(half, y, h, 0, -1, 0, 1, 1);
  b.vertex(-half, y, h, 0, -1, 0, 0, 1);
  b.quad(0, 1, 2, 3);
  return b.build();
}

const placed = (x: number, y: number, z: number, scale = 1) => new Float32Array([scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0, x, y, z, 1]);

/** The moments in a gust's life at which the top of a post at the origin is bent least and most, and how far apart that is. */
function extremes(sway: GroupSway, h: number) {
  let lo = { t: 0, d: Infinity }, hi = { t: 0, d: -Infinity };
  for (let t = 0; t <= 60; t += 0.25) {
    const d = swayAt(sway, WIND, t, 0, 0, h)[0];
    if (d < lo.d) lo = { t, d };
    if (d > hi.d) hi = { t, d };
  }
  return { lo, hi, span: hi.d - lo.d };
}

describe('a group that sways', () => {
  let gpu: Gpu;
  let env: ReturnType<typeof bakeEnvironment>;
  let r: GameRenderer;
  let target: GPUTexture;

  beforeAll(async () => {
    gpu = await createDevice();
    env = bakeEnvironment(gpu, 'daylight', { size: 32, mips: 3 });
    await env.samples;
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    r = new GameRenderer(gpu, 16, 8, 256, 1);
    await r.ready;
    r.setEnvironment(env.specular, env.brdf, env.mips);
    r.resize(W, H);
    r.post = { ...DEFAULT_POST, bloom: 0, vignette: 0, grain: 0, tone: 'clamp' };
  });

  afterAll(() => { r?.dispose(); target?.destroy(); gpu?.device.destroy(); });

  /** The side view: a post at the origin seen from -y, the wind along +x across the picture. */
  function side() {
    r.camera.fov = 12; r.camera.near = 100; r.camera.far = 600;
    r.camera.target = [0, 0, 20];
    r.camera.position = [0, -300, 20];
  }
  /** The high view: the ground under the post and the shadow it throws along +x. */
  function high() {
    r.camera.fov = 20; r.camera.near = 100; r.camera.far = 700;
    r.camera.target = [0, 0, 0];
    r.camera.position = [0, -60, 260];
  }

  beforeEach(() => {
    r.look = { ...r.look, shading: 'pbr', antialias: undefined, background: [0.02, 0.02, 0.03], occlusion: 0, sunColour: [0, 0, 0], ambient: 0.8, exposure: 1, falloffHalf: 600, spotSoftness: 0 };
    r.economy = { ...FULL_ECONOMY, shadows: true };
    r.setLights(new LightPool(16));
    r.setSunShadow(null);
    r.setStatic([]);
    r.setDynamic([]);
    r.wind = WIND;
    r.time = 0;
    side();
  });

  function pixelOf(p: [number, number, number]): [number, number] {
    r.camera.update();
    const m = r.camera.viewProjection;
    const x = m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12];
    const y = m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13];
    const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    return [Math.round((x / w * 0.5 + 0.5) * W), Math.round((0.5 - y / w * 0.5) * H)];
  }

  function value(p: Pixels, point: [number, number, number], size = 1): number {
    const [x, y] = pixelOf(point);
    // a place off the picture reads as a neighbouring row or as nothing, and either is a number that means nothing
    expect(Math.min(x, y, W - 1 - x, H - 1 - y), `the place read, ${x} across and ${y} down, is in the picture`).toBeGreaterThanOrEqual(size);
    const [a, b, c] = meanIn(p, x - size, y - size, x + size + 1, y + size + 1);
    return (a + b + c) / 3;
  }

  /** How many pixels differ between two frames in the rows of the picture from `y0` up to `y1`. */
  function differingIn(a: Pixels, b: Pixels, y0: number, y1: number): number {
    let n = 0;
    for (let y = Math.max(0, y0); y < Math.min(H, y1); y++)
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 3;
        if (a.rgb[i] !== b.rgb[i] || a.rgb[i + 1] !== b.rgb[i + 1] || a.rgb[i + 2] !== b.rgb[i + 2]) n++;
      }
    return n;
  }

  /** The rows of the side view that z from `z0` to `z1` fall in. */
  const rows = (z0: number, z1: number): [number, number] => [pixelOf([0, 0, z1])[1], pixelOf([0, 0, z0])[1] + 1];

  /** The rows of the foot: well below where the bend starts, and further from it than the antialiasing's longest search reaches. */
  const foot = () => rows(0, 3);

  /** The mean column of the pixels of a row band that are not background, a post's middle. The background is the picture's own top left corner. */
  function middleOf(p: Pixels, y0: number, y1: number): number {
    const [r0, g0, b0] = p.rgb;
    let sum = 0, n = 0;
    for (let y = y0; y < y1; y++)
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 3;
        if (Math.abs(p.rgb[i] - r0) + Math.abs(p.rgb[i + 1] - g0) + Math.abs(p.rgb[i + 2] - b0) > 12) { sum += x; n++; }
      }
    return n ? sum / n : NaN;
  }

  async function draw(name = '', mode: FrameMode = 'redraw'): Promise<Pixels> {
    gpu.device.pushErrorScope('validation');
    const drew = r.frame(target.createView(), mode, 0);
    const error = await gpu.device.popErrorScope();
    expect(error?.message ?? null).toBeNull();
    expect(drew).toBe(true);
    const px = await readPixels(gpu, target);
    if (name) await saveFrame(`sway ${name}`, px);
    return px;
  }

  /** The groups drawn at game time `t` (the wind and the rungs as they stand), once their builds are in. */
  async function drawnAt(groups: GameGroup[], t: number, name = '', mode: FrameMode = 'redraw'): Promise<Pixels> {
    r.setStatic(groups);
    await r.prepare();
    r.time = t;
    return draw(name, mode);
  }

  const post = (sway?: GroupSway | null, more: Partial<GameGroup> = {}): GameGroup => ({
    mesh: column(6, 6, HEIGHT), matrices: placed(0, 0, 0), albedo: GREEN, roughness: 0.9, ...(sway ? { sway } : {}), ...more,
  });

  describe('the sum, in WGSL and in TypeScript', () => {
    it('is the same at a dozen points and more, nought exactly where it is nought', async () => {
      const { device } = gpu;
      const winds: Wind[] = [
        WIND,
        { direction: [3, 4], strength: 0.6, gustSize: 12, gustSpeed: 2.5 },
        { direction: [-1, 0.2], strength: 1.7, gustSize: 35, gustSpeed: 7 },
        { direction: [0, -5], strength: 0.25, gustSize: 6, gustSpeed: 1 },
        { direction: [0, 0], strength: 1, gustSize: 20, gustSpeed: 4 },
        { direction: [1, 1], strength: 0, gustSize: 20, gustSpeed: 4 },
      ];
      const cases: { sway: GroupSway; wind: Wind; time: number; ox: number; oy: number; h: number }[] = [
        { sway: TREE, wind: winds[0], time: 0, ox: 0, oy: 0, h: 40 },
        { sway: TREE, wind: winds[0], time: 9.25, ox: 14.5, oy: -3.75, h: 24 },
        { sway: TREE, wind: winds[1], time: 31.5, ox: -22.25, oy: 17.125, h: 33 },
        { sway: { strength: 3, height: 10 }, wind: winds[2], time: 120.5, ox: 300.5, oy: -411.25, h: 7 },
        { sway: { strength: 0.8, from: 0.5, height: 2 }, wind: winds[3], time: 0.125, ox: -0.75, oy: 0.5, h: 1.5 },
        { sway: TREE, wind: winds[1], time: 1000.75, ox: 63.5, oy: 64.25, h: 19.5 },
        { sway: TREE, wind: winds[2], time: 4.5, ox: -150.25, oy: -80.5, h: 100 },
        { sway: { strength: 5, from: 2, height: 3 }, wind: winds[3], time: 77.25, ox: 5.5, oy: 5.5, h: 2.5 },
        { sway: TREE, wind: winds[4], time: 12.5, ox: 9.5, oy: -9.5, h: 30 },
        // and where it is nought: below the foot, at it, a wind of none, a group of none
        { sway: TREE, wind: winds[0], time: 3, ox: 1, oy: 2, h: 8 },
        { sway: TREE, wind: winds[0], time: 3, ox: 1, oy: 2, h: -4 },
        { sway: TREE, wind: winds[5], time: 3, ox: 1, oy: 2, h: 40 },
        { sway: { ...TREE, strength: 0 }, wind: winds[0], time: 3, ox: 1, oy: 2, h: 40 },
        { sway: TREE, wind: { ...winds[0], strength: -2 }, time: 3, ox: 1, oy: 2, h: 40 },
      ];
      // each case a group's four floats, the wind's four and the clock's four as the renderer packs them, then the vertex's
      const laid = new Float32Array(cases.length * 16);
      cases.forEach((c, i) => {
        const g = new Float32Array(SWAY_GROUP_FLOATS), w = new Float32Array(SWAY_WIND_FLOATS);
        packSwayGroup(g, c.sway);
        packSwayWind(w, c.wind, c.time);
        laid.set(g, i * 16);
        laid.set(w.subarray(0, 4), i * 16 + 4);
        laid.set(w.subarray(4, 8), i * 16 + 8);
        laid.set([c.ox, c.oy, c.h, 0], i * 16 + 12);
      });
      const module = shader(device, `
        struct Case { shape: vec4f, wind: vec4f, clock: vec4f, at: vec4f };
        @group(0) @binding(0) var<storage, read> cases: array<Case>;
        @group(0) @binding(1) var<storage, read_write> result: array<vec4f>;
        ${GRASS_HASH_WGSL}
        ${GROUND_NOISE_WGSL}
        ${SWAY_WGSL}
        @compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
          let c = cases[id.x];
          result[id.x] = vec4f(swayShift(c.shape.xyz, c.wind, c.clock.xy, c.at.xy, c.at.z), 0.0, 0.0);
        }`, 'sway probe');
      const pipe = await device.createComputePipelineAsync({ layout: 'auto', compute: { module, entryPoint: 'main' } });
      const inBuf = device.createBuffer({ size: laid.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      device.queue.writeBuffer(inBuf, 0, laid);
      const out = device.createBuffer({ size: cases.length * 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
      const read = device.createBuffer({ size: cases.length * 16, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const bind = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries: [inBuf, out].map((buffer, binding) => ({ binding, resource: { buffer } })) });
      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe); pass.setBindGroup(0, bind); pass.dispatchWorkgroups(cases.length); pass.end();
      enc.copyBufferToBuffer(out, 0, read, 0, cases.length * 16);
      device.queue.submit([enc.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const got = new Float32Array(read.getMappedRange().slice(0));
      read.unmap();
      for (const b of [inBuf, out, read]) b.destroy();
      let bending = 0;
      cases.forEach((c, i) => {
        const want = swayAt(c.sway, c.wind, c.time, c.ox, c.oy, c.h);
        if (Math.hypot(...want) > 0.05) bending++;
        for (let k = 0; k < 2; k++) {
          if (want[k] === 0) expect(got[i * 4 + k], `case ${i} component ${k} is nought`).toBe(0);
          else expect(got[i * 4 + k], `case ${i} component ${k}`).toBeCloseTo(want[k], 3);
        }
      });
      // the check is not run over a bend that is nothing everywhere
      expect(bending).toBeGreaterThanOrEqual(8);
    });
  });

  describe('the colour pass', () => {
    it('bends the top of a tall thin mesh between two moments and not its foot', async () => {
      const { lo, hi, span } = extremes(TREE, HEIGHT);
      expect(span, 'the gust at the origin moves the top by something to see').toBeGreaterThan(4);
      const a = await drawnAt([post(TREE)], lo.t, 'top low');
      const b = await drawnAt([post(TREE)], hi.t, 'top high');
      const [t0, t1] = rows(30, HEIGHT);
      const [f0, f1] = foot();
      expect(differingIn(a, b, t0, t1), 'the crown moved').toBeGreaterThan(100);
      expect(differingIn(a, b, f0, f1), 'the foot did not').toBe(0);
      // and the middle of the crown is where the sum says it is, give or take a pixel or two
      const px = (d: number) => pixelOf([d, 0, 35])[0] - pixelOf([0, 0, 35])[0];
      const moved = middleOf(b, ...rows(32, 38)) - middleOf(a, ...rows(32, 38));
      const want = px(swayAt(TREE, WIND, hi.t, 0, 0, 35)[0]) - px(swayAt(TREE, WIND, lo.t, 0, 0, 35)[0]);
      expect(Math.abs(moved - want), `the crown moved ${moved.toFixed(1)} px and the sum says ${want.toFixed(1)}`).toBeLessThan(2.5);
    });

    it('bends a mover as it does a fixture', async () => {
      const { lo, hi } = extremes(TREE, HEIGHT);
      r.setDynamic([post(TREE)]);
      await r.prepare();
      r.time = lo.t;
      const a = await draw('mover low');
      r.time = hi.t;
      const b = await draw('mover high');
      expect(differingIn(a, b, ...rows(30, HEIGHT)), 'the crown moved').toBeGreaterThan(100);
      expect(differingIn(a, b, ...foot()), 'the foot did not').toBe(0);
    });

    it('bends a placement by its scale: a mesh half the height placed twice the size is the one twice the height', async () => {
      const { hi } = extremes(TREE, HEIGHT);
      const whole = await drawnAt([post(TREE)], hi.t, 'scale whole');
      const half = await drawnAt([{ ...post({ strength: TREE.strength / 2, from: TREE.from! / 2, height: TREE.height / 2 }), mesh: column(3, 3, HEIGHT / 2, HEIGHT / 4), matrices: placed(0, 0, 0, 2) }], hi.t, 'scale half');
      const [y0, y1] = rows(30, HEIGHT);
      expect(Math.abs(middleOf(whole, y0, y1) - middleOf(half, y0, y1)), 'the crowns are in the same place').toBeLessThan(1.5);
    });

    it('is drawn still until its builds are in, without a validation error, and then bends', async () => {
      const { hi } = extremes(TREE, HEIGHT);
      r.setStatic([post(TREE)]);
      r.time = hi.t;
      const early = await draw('before prepare');
      await r.prepare();
      const later = await draw('after prepare');
      const still = await drawnAt([post()], hi.t, 'never asked');
      // whichever of the builds had got in, the frame before `prepare` is one of the two, and the one after is the bent one
      const nearest = Math.min(differing(early, still), differing(early, later));
      expect(nearest).toBe(0);
      expect(differing(later, still), 'bent after prepare').toBeGreaterThan(100);
    });

    it('holds in a kept frame: the fixture is drawn over the kept rest each frame and moves', async () => {
      const { lo, hi } = extremes(TREE, HEIGHT);
      const ground = { mesh: floor(80), matrices: placed(0, 0, -0.01), albedo: [0.5, 0.5, 0.5] as [number, number, number], roughness: 0.9 };
      const a = await drawnAt([ground, post(TREE)], lo.t, 'keep low', 'keep');
      const b = await drawnAt([ground, post(TREE)], hi.t, 'keep high', 'keep');
      expect(differingIn(a, b, ...rows(30, HEIGHT)), 'the crown moved').toBeGreaterThan(100);
      expect(differingIn(a, b, ...foot()), 'the foot did not').toBe(0);
      const redrawn = await drawnAt([ground, post(TREE)], hi.t, 'keep high, redrawn', 'redraw');
      expect(differingIn(b, redrawn, ...rows(30, HEIGHT)), 'kept and redrawn agree at the crown').toBeLessThan(20);
    });
  });

  describe('what it asks nothing of', () => {
    it('is the same pixels as the group without sway in a still wind, at a strength of nought, and with the wind rung off', async () => {
      const { hi } = extremes(TREE, HEIGHT);
      const plain = await drawnAt([post()], hi.t, 'plain');
      const blowing = await drawnAt([post(TREE)], hi.t, 'blowing');
      expect(differing(plain, blowing), 'the control: blowing, it differs').toBeGreaterThan(100);

      r.wind = { ...WIND, strength: 0 };
      expect(differing(await drawnAt([post(TREE)], hi.t, 'still wind'), plain), 'a still wind').toBe(0);
      r.wind = WIND;

      expect(differing(await drawnAt([post({ ...TREE, strength: 0 })], hi.t, 'strength nought'), plain), 'a group of strength nought').toBe(0);

      r.economy = { ...r.economy, wind: false };
      expect(differing(await drawnAt([post(TREE)], hi.t, 'wind rung off'), plain), 'the wind rung off').toBe(0);
      r.economy = { ...FULL_ECONOMY, shadows: true };

      // stepped down and back, the frame is the bent one again
      const again = await drawnAt([post(TREE)], hi.t, 'back on');
      expect(differing(again, blowing), 'the rung stepped down and back').toBe(0);
    });

    it('is the same on the next frame at the same moment, and moves with time alone', async () => {
      const { lo, hi } = extremes(TREE, HEIGHT);
      const a = await drawnAt([post(TREE)], hi.t);
      const b = await draw();
      expect(differing(a, b), 'the same moment, the same picture').toBe(0);
      r.time = lo.t;
      expect(differing(a, await draw()), 'another moment').toBeGreaterThan(100);
    });
  });

  describe('the passes that make a shade of it', () => {
    it('bends the sun\'s shadow on the ground', async () => {
      high();
      const { lo, hi } = extremes(TREE, HEIGHT);
      expect(hi.d - lo.d, 'the crown moves enough to put the shadow\'s tip somewhere else').toBeGreaterThan(4);
      r.look = { ...r.look, sunDir: [-0.6, 0, 0.8], sunColour: [3, 3, 3], ambient: 0.2 };
      r.setSunShadow({ min: [-80, -80, -10], max: [100, 80, 60] });
      const ground = { mesh: floor(100), matrices: placed(0, 0, 0), albedo: [0.7, 0.7, 0.7] as [number, number, number], roughness: 0.9 };
      // the cap's far edge throws its shadow 0.75 of its height along +x, and the bend carries it on
      const tip = (d: number) => 3 + 0.75 * HEIGHT + d;
      const probe: [number, number, number] = [(tip(lo.d) + tip(hi.d)) / 2, 0, 0];
      const a = await drawnAt([ground, post(TREE)], lo.t, 'sun shadow low');
      const b = await drawnAt([ground, post(TREE)], hi.t, 'sun shadow high');
      const c = await drawnAt([ground, post()], hi.t, 'sun shadow still');
      const d = await drawnAt([ground, post()], lo.t, 'sun shadow still, earlier');
      expect(value(a, probe) - value(b, probe), 'the tip is not there yet when the crown is least bent, and is when it is most').toBeGreaterThan(25);
      expect(Math.abs(value(c, probe) - value(d, probe)), 'the control: a group that does not sway throws the same shadow whenever').toBeLessThan(2);
    });

    it('bends a spot\'s shadow on the ground', async () => {
      high();
      // the lamp is low and throws the tip further than the high view reaches, so it looks along the shadow
      r.camera.target = [30, 0, 0];
      r.camera.position = [30, -60, 260];
      const { lo, hi } = extremes(TREE, HEIGHT);
      const LAMP: [number, number, number] = [-60, 0, 120];
      const pool = new LightPool(16);
      pool.add({ position: LAMP, radius: 900, colour: [1, 1, 1], intensity: 12, direction: [60, 0, -120], cone: [30, 40] });
      r.setLights(pool, [0]);
      r.look = { ...r.look, ambient: 0.05 };
      const ground = { mesh: floor(100), matrices: placed(0, 0, 0), albedo: [0.7, 0.7, 0.7] as [number, number, number], roughness: 0.9 };
      // the lamp is 120 up and the cap 40: its far edge is thrown one and a half times as far from the lamp's foot
      const scale = LAMP[2] / (LAMP[2] - HEIGHT);
      const tip = (d: number) => LAMP[0] + (3 + d - LAMP[0]) * scale;
      const probe: [number, number, number] = [(tip(lo.d) + tip(hi.d)) / 2, 0, 0];
      const a = await drawnAt([ground, post(TREE)], lo.t, 'spot shadow low');
      const b = await drawnAt([ground, post(TREE)], hi.t, 'spot shadow high');
      expect(value(a, probe) - value(b, probe), 'the spot\'s shadow tip moved').toBeGreaterThan(25);
    });

    it('bends the contact shade the occlusion\'s prepass lays beside it', async () => {
      const { lo, hi } = extremes(TREE, HEIGHT);
      expect(hi.d - lo.d).toBeGreaterThan(4);
      // a pale wall in a bright room, and a reach of eight units: the shade is faint, and this is where it is plain
      const backdrop = { mesh: wall(2, 80, 70), matrices: placed(0, 0, 0), albedo: [0.9, 0.9, 0.9] as [number, number, number], roughness: 0.9 };
      const slim = (): GameGroup => ({ ...post(TREE), mesh: column(6, 1, HEIGHT) });
      // a patch of the wall a unit outside the crown's left edge when the crown is least bent, and well clear of it when it is most
      const z = 34;
      const left = swayAt(TREE, WIND, lo.t, 0, 0, z)[0] - 3 - 1;
      const probe: [number, number, number] = [left, 2, z];
      r.look = { ...r.look, ambient: 2, occlusion: 3, occlusionRadius: 8, occlusionDirect: 0 };
      const on0 = await drawnAt([backdrop, slim()], lo.t, 'occlusion low');
      const on1 = await drawnAt([backdrop, slim()], hi.t, 'occlusion high');
      r.economy = { ...r.economy, occlusion: false };
      const off0 = await drawnAt([backdrop, slim()], lo.t, 'no occlusion low');
      const off1 = await drawnAt([backdrop, slim()], hi.t, 'no occlusion high');
      expect(value(off0, probe) - value(on0, probe), 'the control: the wall is shaded beside the crown').toBeGreaterThan(4);
      expect(Math.abs(value(off0, probe) - value(off1, probe)), 'with no occlusion the wall is the same whenever').toBeLessThan(1.5);
      expect(value(on1, probe) - value(on0, probe), 'the shade went with the crown').toBeGreaterThan(4);
    });
  });

  describe('every rung and every antialiasing mode', () => {
    const rungs: [string, Partial<GameEconomy>][] = [
      ['the whole ladder', {}],
      ['no shadows', { shadows: false }],
      ['no point lights', { points: false }],
      ['lights not culled', { cullLights: false }],
      ['no occlusion', { occlusion: false }],
      ['no post', { post: false }],
      ['all of the shader\'s given up', { shadows: false, points: false, cullLights: false }],
    ];
    for (const shading of ['pbr', 'toon'] as const)
      for (const antialias of [undefined, 'fxaa', 'msaa'] as const)
        for (const [name, rung] of rungs)
          it(`bends the crown and not the foot: ${shading} look, ${antialias ?? 'no antialiasing'}, ${name}`, async () => {
            const { lo, hi } = extremes(TREE, HEIGHT);
            r.look = { ...r.look, shading, antialias, occlusion: 1, occlusionRadius: 4 };
            r.economy = { ...FULL_ECONOMY, shadows: true, ...rung };
            const a = await drawnAt([post(TREE)], lo.t);
            const b = await drawnAt([post(TREE)], hi.t);
            expect(differingIn(a, b, ...rows(30, HEIGHT)), 'the crown moved').toBeGreaterThan(50);
            expect(differingIn(a, b, ...foot()), 'the foot did not').toBe(0);
          });

    it('holds a patterned group and one with a colour of its own for each placement', async () => {
      const { lo, hi } = extremes(TREE, HEIGHT);
      const patterns = new Float32Array(8);
      patterns.set([4, 3, 0.4, 0, 0.9, 0.9, 0.2, 0]);
      const materials = new Float32Array([0.8, 0.3, 0.2, 0.7]);
      for (const more of [{ patterns }, { materials }, { patterns, materials }]) {
        const a = await drawnAt([post(TREE, more)], lo.t);
        const b = await drawnAt([post(TREE, more)], hi.t);
        expect(differingIn(a, b, ...rows(30, HEIGHT)), `${Object.keys(more)}: the crown moved`).toBeGreaterThan(50);
        expect(differingIn(a, b, ...foot()), `${Object.keys(more)}: the foot did not`).toBe(0);
      }
    });
  });

  describe('what it will not be', () => {
    const refused = (g: GameGroup, words: RegExp) => {
      expect(() => r.setStatic([g]), 'setStatic').toThrow(words);
      expect(() => r.setDynamic([g]), 'setDynamic').toThrow(words);
    };

    it('is refused by name where its numbers are not what they say', () => {
      refused(post({ strength: -1, height: 40 }), /sway strength/);
      refused(post({ strength: 1, from: 40, height: 40 }), /sway.*above where it starts/);
      refused(post({ strength: Number.NaN, height: 40 }), /sway strength/);
    });

    it('is refused by name with a flow kind, a ground texture, a card or paint, each a build of its own', () => {
      const words = /sway and also a flow kind, a ground texture, a card or paint/;
      const flow = new Float32Array(8);
      packFlow(flow, 0, { kind: FLOW_RIPPLE, scale: 2, speed: 1, glow: 0, second: [1, 1, 1] });
      refused(post(TREE, { patterns: flow }), words);
      refused(post(TREE, { texture: packTexture(new Float32Array(4), 0, { layer: 1, repeat: 1, albedo: 0.5, shade: 0.5 }) }), words);
      const mesh = column(6, 6, HEIGHT);
      refused({ ...post(TREE), mesh: { ...mesh, uvs: new Float32Array((mesh.positions.length / 3) * 2) }, card: { layer: 1 } }, words);
      refused({ ...post(TREE), mesh: { ...mesh, paint: new Float32Array(20 * (mesh.positions.length / 3)) } }, words);
    });

    it('is let through at a strength of nought, being no sway at all, though its other numbers are still checked', async () => {
      expect(() => r.setStatic([post({ strength: 0, height: 40 })])).not.toThrow();
      expect(() => r.setStatic([post({ strength: 0, from: 50, height: 40 })])).toThrow(/sway/);
      r.setStatic([]);
      await r.prepare();
    });
  });
});
