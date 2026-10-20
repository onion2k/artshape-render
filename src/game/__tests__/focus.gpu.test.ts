/**
 * The focus on a real device. Three black boards against a grey sky, lit by nothing, so each box's edge is a step from
 * black to grey: one near, one in the middle and one far, each the same size on the screen, side by side along the
 * middle row. A box in focus keeps its step; one off it has the step spread over the blur, and the steepest rise
 * across its edge falls. Read against the same frame with no focus: the box at the distance in focus stays sharp and
 * the others blur, focused near, in the middle and far; a near board filling the frame on a slant has a soft edge
 * spread over what is behind it and no lighter band inside it; a band wide enough keeps them all sharp; no strength is the
 * frame without a focus to the pixel, as is the post rung off; at four samples a pixel and in the fog it works the
 * same; a kept frame is the redrawn one; it compiles nothing until a post asks, and seven pipelines when one does; and it
 * draws over the golf scene's grass, smoke and water without an error. Every frame is drawn under an error scope.
 * VITE_FRAME_DIR writes the frames.
 */
/// <reference types="vite/client" />
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDevice, type Gpu } from '../../gpu/context';
import { bakeEnvironment } from '../../render/env';
import { DEFAULT_POST, FULL_ECONOMY, GameRenderer, type FrameMode, type GameGroup } from '../renderer';
import { LightPool } from '../lights';
import { noFog } from '../fog';
import type { Focus } from '../focus';
import { differing, readPixels, saveFrame, type Pixels } from './frame';
import { block } from './golfscene';
import { drawScene } from './focusscene';

const W = 480, H = 400;
const GREY: [number, number, number] = [0.5, 0.5, 0.5];
const FOV = 40;
/** How far to the side each box stands, in degrees from the middle of the view. */
const SIDE = 12;
/** The boxes' view depths to their near faces, and the share of that depth each is across, so all are the same size on the screen. */
const NEAR = 5.7, MID = 19, FAR = 76;
const ACROSS = 0.1;

/**
 * A black board whose near face is `d` ahead of the camera, `angle` degrees to the side, centred on the middle row: a
 * box a fiftieth as deep as it is wide, so its side, which is further than its face and so blurred a little when the
 * face is in focus, is too thin to be seen.
 */
function box(d: number, angle: number): GameGroup {
  const s = d * ACROSS, deep = s / 50;
  const y = d + deep / 2;
  return block(s, deep, s, y * Math.tan((angle * Math.PI) / 180), y, -s / 2, [0, 0, 0]);
}
const BOXES: GameGroup[] = [box(NEAR, -SIDE), box(MID, 0), box(FAR, SIDE)];

/** The column of the frame a box at `angle` degrees is centred on. */
function column(angle: number): number {
  const half = Math.atan((W / H) * Math.tan((FOV * Math.PI) / 360));
  return Math.round(W / 2 + (Math.tan((angle * Math.PI) / 180) / Math.tan(half)) * (W / 2));
}

/** The steepest rise in red between neighbours across a box's edges, on the rows about the middle, its mean over them. */
function edge(p: Pixels, angle: number): number {
  const cx = column(angle);
  let sum = 0, rows = 0;
  for (let y = H / 2 - 4; y <= H / 2 + 4; y++) {
    let steepest = 0;
    for (let x = Math.max(0, cx - 60); x < Math.min(W - 1, cx + 60); x++) {
      const a = p.rgb[(y * W + x) * 3], b = p.rgb[(y * W + x + 1) * 3];
      steepest = Math.max(steepest, Math.abs(a - b));
    }
    sum += steepest;
    rows++;
  }
  return sum / rows;
}
const edges = (p: Pixels) => ({ near: edge(p, -SIDE), mid: edge(p, 0), far: edge(p, SIDE) });

/**
 * A black board `d` ahead filling the left of the frame, turned a third of a right angle about the line of sight so
 * its right edge crosses the middle of the frame on a slant: a near tree's crown filling most of a viewfinder, which
 * Snappy's review found drawn with a crisp edge and a lighter band inside it.
 */
function slab(d: number): GameGroup {
  const t = Math.PI / 6, c = Math.cos(t), s = Math.sin(t);
  const w = d * 3, h = d * 3, deep = d / 100;
  const m = new Float32Array(16);
  // the box's x along the turned across, its y the depth, its z the turned up
  m[0] = c * w; m[2] = s * w;
  m[5] = deep;
  m[8] = -s * h; m[10] = c * h;
  // its right edge's middle, local (0.5, 0, 0.5), on the line of sight at depth d
  m[12] = -0.5 * c * w + 0.5 * s * h; m[13] = d + deep / 2; m[14] = -0.5 * s * w - 0.5 * c * h; m[15] = 1;
  return { ...block(1, 1, 1, 0, 0, 0, [0, 0, 0]), matrices: m };
}

/** Across the slab's edge, row by row about the middle: where the sharp frame steps, and what the frame is either side of it. */
function across(sharp: Pixels, p: Pixels) {
  let steepest = 0, inside = 0, rows = 0, turns = 0, reached = 0, ramp = Infinity;
  for (let y = H / 2 - 20; y <= H / 2 + 20; y += 4) {
    const red = (q: Pixels, x: number) => q.rgb[(y * W + x) * 3];
    let xs = 0;
    while (xs < W - 1 && red(sharp, xs) < 93) xs++;
    for (let x = xs - 40; x < xs + 40; x++) steepest = Math.max(steepest, Math.abs(red(p, x + 1) - red(p, x)));
    // inside the board: black up to its edge, as a near thing in front of everything is opaque
    for (let x = xs - 30; x <= xs - 3; x++) inside = Math.max(inside, red(p, x));
    // outside: rising, never falling back, to the sky's grey within the largest blur and a little
    for (let x = xs - 3; x < xs + 40; x++) if (red(p, x + 1) < red(p, x) - 2) turns++;
    reached = Math.max(reached, red(sharp, xs + 30) - red(p, xs + 30));
    // how many pixels the edge takes to rise from a tenth of the sky's grey to nine tenths of it
    let between = 0;
    for (let x = xs - 40; x < xs + 40; x++) if (red(p, x) > 0.1 * red(sharp, xs + 30) && red(p, x) < 0.9 * red(sharp, xs + 30)) between++;
    ramp = Math.min(ramp, between);
    rows++;
  }
  return { steepest, inside, turns, reached, ramp, rows };
}

describe('the focus on the game renderer', () => {
  let gpu: Gpu;
  let env: ReturnType<typeof bakeEnvironment>;
  let r: GameRenderer;
  let target: GPUTexture;
  const made: { r: GameRenderer; target: GPUTexture }[] = [];

  async function make(): Promise<GameRenderer> {
    const renderer = new GameRenderer(gpu, 8, 8, 1024, 100);
    await renderer.ready;
    renderer.setEnvironment(env.specular, env.brdf, env.mips);
    renderer.resize(W, H);
    renderer.setLights(new LightPool(8));
    renderer.look = { ...renderer.look, sunColour: [0, 0, 0], ambient: 0, background: GREY, occlusion: 0 };
    renderer.post = { ...DEFAULT_POST, bloom: 0, vignette: 0, grain: 0, tone: 'clamp' };
    renderer.economy = { ...FULL_ECONOMY, shadows: true };
    renderer.camera.fov = FOV; renderer.camera.near = 0.5; renderer.camera.far = 400;
    renderer.camera.position = [0, 0, 0];
    renderer.camera.target = [0, 100, 0];
    renderer.setStatic(BOXES);
    renderer.setDynamic([]);
    return renderer;
  }

  beforeAll(async () => {
    gpu = await createDevice();
    env = bakeEnvironment(gpu, 'daylight', { size: 32, mips: 3 });
    await env.samples;
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    r = await make();
  });

  afterAll(() => {
    r?.dispose();
    target?.destroy();
    for (const x of made) { x.r.dispose(); x.target.destroy(); }
    gpu?.device.destroy();
  });

  beforeEach(() => {
    r.look = { ...r.look, antialias: undefined };
    r.economy = { ...FULL_ECONOMY, shadows: true };
    r.fog = noFog(100);
    r.post = { ...DEFAULT_POST, bloom: 0, vignette: 0, grain: 0, tone: 'clamp' };
  });

  /** One frame with `focus`, read back, under an error scope that fails the test on a validation error. */
  async function draw(focus: Focus | undefined, name = '', mode: FrameMode = 'redraw', renderer = r, into = target): Promise<Pixels> {
    renderer.post = { ...renderer.post, focus };
    await renderer.prepare();
    gpu.device.pushErrorScope('validation');
    // two frames, so a kept frame's second is drawn from what the first kept; a time of nought, so the fog's dither is the same in each
    renderer.frame(into.createView(), mode, 0);
    const drew = renderer.frame(into.createView(), mode, 0);
    const error = await gpu.device.popErrorScope();
    expect(error?.message ?? null).toBeNull();
    expect(drew).toBe(true);
    const px = await readPixels(gpu, into);
    if (name) await saveFrame(`focus ${name}`, px);
    return px;
  }

  const at = (distance: number, band = 0, strength = 1): Focus => ({ distance, band, strength });

  it('keeps the box at the distance in focus sharp and blurs the others, focused in the middle, near and far', async () => {
    const sharp = edges(await draw(undefined, 'none'));
    // the steps are there to blur: black against grey, a pixel wide
    for (const v of Object.values(sharp)) expect(v).toBeGreaterThan(100);
    const mid = edges(await draw(at(MID), 'mid'));
    const near = edges(await draw(at(NEAR), 'near'));
    const far = edges(await draw(at(FAR), 'far'));
    console.log('edges', JSON.stringify({ sharp, mid, near, far }));
    expect(mid.mid).toBeGreaterThan(0.9 * sharp.mid);
    expect(mid.near).toBeLessThan(0.5 * sharp.near);
    expect(mid.far).toBeLessThan(0.5 * sharp.far);
    expect(near.near).toBeGreaterThan(0.9 * sharp.near);
    expect(near.mid).toBeLessThan(0.5 * sharp.mid);
    expect(near.far).toBeLessThan(0.5 * sharp.far);
    expect(far.far).toBeGreaterThan(0.9 * sharp.far);
    expect(far.mid).toBeLessThan(0.5 * sharp.mid);
    expect(far.near).toBeLessThan(0.5 * sharp.near);
  });

  it('blurs a near thing filling the frame with a soft edge spread over what is behind it, and no lighter band inside it', async () => {
    r.setStatic([slab(4)]);
    try {
      for (const aa of [undefined, 'msaa'] as const) {
        r.look = { ...r.look, antialias: aa };
        const sharp = await draw(undefined, `slab ${aa ?? 'one'} sharp`);
        const soft = await draw(at(MID), `slab ${aa ?? 'one'} near blurred`);
        const a = across(sharp, soft), b = across(sharp, sharp);
        console.log('slab', aa ?? 'one', JSON.stringify({ sharp: b, soft: a }));
        expect(b.steepest, `${aa}: the sharp edge is a step`).toBeGreaterThan(100);
        // a step spread over the largest blur, 10 pixels at this size: a crisp edge is one pixel
        expect(a.steepest, `${aa}: the blurred edge's steepest step`).toBeLessThan(0.35 * b.steepest);
        expect(a.ramp, `${aa}: the pixels the edge rises over`).toBeGreaterThanOrEqual(5);
        expect(a.inside, `${aa}: the board inside its edge`).toBeLessThan(12);
        expect(a.turns, `${aa}: falls across the edge`).toBe(0);
        expect(a.reached, `${aa}: the sky reached past the blur`).toBeLessThan(8);
      }
    } finally {
      r.setStatic(BOXES);
    }
  });

  it('blurs more the stronger it is', async () => {
    const gentle = edges(await draw(at(MID, 0, 0.25)));
    const hard = edges(await draw(at(MID, 0, 1)));
    expect(hard.far).toBeLessThan(gentle.far);
    expect(hard.near).toBeLessThanOrEqual(gentle.near);
  });

  it('keeps sharp what the band takes in: wide enough, every box', async () => {
    const sharp = edges(await draw(undefined));
    const narrow = edges(await draw(at(MID, 0)));
    const wide = edges(await draw(at(MID, 2 * (FAR + 4 - MID)), 'band'));
    expect(narrow.far).toBeLessThan(0.5 * sharp.far);
    for (const k of ['near', 'mid', 'far'] as const) expect(wide[k], k).toBeGreaterThan(0.9 * sharp[k]);
    // a band reaching past the middle box only: the far box blurred less than with none, and still blurred
    const some = edges(await draw(at(MID, 30)));
    expect(some.far).toBeGreaterThan(narrow.far);
  });

  it('draws the frame without a focus to the pixel with no strength, before and after one was asked for, and with the post rung off', async () => {
    const none = await draw(undefined);
    expect(differing(await draw(at(MID, 0, 0)), none)).toBe(0);
    await draw(at(MID));
    expect(differing(await draw(at(MID, 0, 0)), none)).toBe(0);
    expect(differing(await draw(undefined), none)).toBe(0);
    r.economy = { ...FULL_ECONOMY, shadows: true, post: false };
    const off = await draw(undefined);
    expect(differing(await draw(at(MID), 'rung off'), off)).toBe(0);
    // and stepped back up, the focus is back
    r.economy = { ...FULL_ECONOMY, shadows: true };
    const back = await draw(at(MID));
    expect(differing(back, none)).toBeGreaterThan(0);
    expect(differing(back, await draw(at(MID)))).toBe(0);
  });

  it('works at four samples a pixel, reading their depth', async () => {
    r.look = { ...r.look, antialias: 'msaa' };
    const sharp = edges(await draw(undefined, 'msaa none'));
    const mid = edges(await draw(at(MID), 'msaa mid'));
    expect(mid.mid).toBeGreaterThan(0.9 * sharp.mid);
    expect(mid.near).toBeLessThan(0.5 * sharp.near);
    expect(mid.far).toBeLessThan(0.5 * sharp.far);
    const far = edges(await draw(at(FAR), 'msaa far'));
    expect(far.far).toBeGreaterThan(0.9 * sharp.far);
    expect(far.mid).toBeLessThan(0.5 * sharp.mid);
  });

  it('works in the fog, at one sample and at four', async () => {
    r.fog = { ...noFog(100), density: Math.LN2 / 400, base: -50, height: 100, colour: [0.3, 0.32, 0.36], ambient: 0.6, anisotropy: 0, reach: 300, steps: 16, cones: 0 };
    for (const aa of [undefined, 'msaa'] as const) {
      r.look = { ...r.look, antialias: aa };
      const sharp = edges(await draw(undefined, `fog ${aa ?? 'one'} none`));
      const mid = edges(await draw(at(MID), `fog ${aa ?? 'one'} mid`));
      expect(mid.mid, `${aa}`).toBeGreaterThan(0.9 * sharp.mid);
      expect(mid.near, `${aa}`).toBeLessThan(0.5 * sharp.near);
      expect(mid.far, `${aa}`).toBeLessThan(0.5 * sharp.far);
    }
  });

  it('draws a kept frame as a redrawn one, at one sample and at four', async () => {
    for (const aa of [undefined, 'msaa'] as const) {
      r.look = { ...r.look, antialias: aa };
      const redrawn = await draw(at(MID), '', 'redraw');
      expect(differing(await draw(at(MID), '', 'keep'), redrawn), `${aa}`).toBe(0);
    }
  });

  it('makes no pipeline until a post asks for a focus, and its seven when one does', async () => {
    const device = gpu.device as unknown as Record<string, (...a: unknown[]) => unknown>;
    let made = 0;
    const originals: Record<string, (...a: unknown[]) => unknown> = {};
    for (const m of ['createRenderPipelineAsync', 'createComputePipelineAsync', 'createRenderPipeline', 'createComputePipeline']) {
      originals[m] = device[m];
      device[m] = function (this: unknown, ...a: unknown[]) { made++; return originals[m].apply(this, a); };
    }
    try {
      const fresh = await make();
      await draw(undefined, '', 'redraw', fresh);
      const before = made;
      await draw(at(MID, 0, 0), '', 'redraw', fresh);
      await draw({ distance: NaN, band: 0, strength: 1 }, '', 'redraw', fresh);
      expect(made, 'pipelines made by a focus of no strength, or none at all').toBe(before);
      await draw(at(MID), '', 'redraw', fresh);
      expect(made, 'pipelines made once a focus is asked for').toBe(before + 7);
      await draw(at(FAR), '', 'redraw', fresh);
      expect(made, 'and no more for another').toBe(before + 7);
      fresh.dispose();
    } finally {
      for (const m of Object.keys(originals)) device[m] = originals[m];
    }
  });

  it('draws at a pixel, at an odd size, and resized mid-run, and is disposed of without an error', async () => {
    const fresh = await make();
    for (const [w, h] of [[1, 1], [97, 61], [W, H]] as const) {
      const into = gpu.device.createTexture({ size: [w, h], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
      fresh.resize(w, h);
      for (const aa of [undefined, 'msaa'] as const) {
        fresh.look = { ...fresh.look, antialias: aa };
        await draw(at(MID), '', 'redraw', fresh, into);
      }
      into.destroy();
    }
    gpu.device.pushErrorScope('validation');
    fresh.dispose();
    expect((await gpu.device.popErrorScope())?.message ?? null).toBeNull();
  });

  it('draws over the golf scene\'s grass, smoke, water and haze, plain, at four samples, with FXAA and kept', async () => {
    for (const kind of ['plain', 'msaa', 'fxaa', 'keep', 'fogless'] as const) {
      gpu.device.pushErrorScope('validation');
      const sharp = await drawScene(gpu, env, kind, made, {}, 320);
      const focused = await drawScene(gpu, env, kind, made, { focus: { distance: 50, band: 4, strength: 1 } }, 320);
      expect((await gpu.device.popErrorScope())?.message ?? null, kind).toBeNull();
      expect(differing(focused, sharp), kind).toBeGreaterThan(1000);
      if (kind === 'plain') {
        await saveFrame('focus golf sharp', sharp);
        await saveFrame('focus golf far', focused);
        await saveFrame('focus golf near', await drawScene(gpu, env, kind, made, { focus: { distance: 18, band: 2, strength: 1 } }, 320));
      }
    }
  });
});
