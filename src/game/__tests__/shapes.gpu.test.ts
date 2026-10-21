/**
 * Particle shapes, on a real device: a leaf and a petal are longer than they
 * are wide where a disc is round, a leaf tumbles as it ages and one asked for
 * no tumble holds its angle, a petal is not a leaf, and a fall of leaves is
 * held to the pixels this adapter first drew it with (`shapes-golden.json`,
 * written with `VITE_GOLDEN=1`; an adapter with none skips and says so). A
 * frame of each fall is written under `VITE_FRAME_DIR` to look at. That a disc
 * is drawn as it always was is held by `particlefog-golden.json` and
 * `wind-golden.json`, which did not move.
 */
/// <reference types="vite/client" />
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { server } from '@vitest/browser/context';
import { createDevice, type Gpu } from '../../gpu/context';
import { bakeEnvironment } from '../../render/env';
import { GameRenderer } from '../renderer';
import { LightPool } from '../lights';
import type { Emit } from '../particles';
import { readPixels, saveFrame, type Pixels } from './frame';

const SIZE = 256;
const GOLDEN = 'src/game/__tests__/shapes-golden.json';
const WRITE_GOLDEN = !!import.meta.env.VITE_GOLDEN;

/** A hash of the pixels, which says only whether two frames are the same. */
function fnv(p: Pixels): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < p.rgb.length; i++) h = Math.imul(h ^ p.rgb[i], 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/**
 * The lit pixels' shape: how many there are, the ratio of the long axis of
 * their spread to the short (one for a disc), and the long axis's angle in
 * degrees, 0 to 180, each pixel weighted by its brightness.
 */
function silhouette(p: Pixels): { lit: number; ratio: number; angle: number } {
  let w = 0, mx = 0, my = 0, lit = 0;
  const b = (i: number) => (p.rgb[i] + p.rgb[i + 1] + p.rgb[i + 2]) / 3;
  for (let y = 0; y < p.height; y++)
    for (let x = 0; x < p.width; x++) {
      const v = b((y * p.width + x) * 3);
      if (v < 8) continue;
      lit++; w += v; mx += v * x; my += v * y;
    }
  mx /= w; my /= w;
  let xx = 0, yy = 0, xy = 0;
  for (let y = 0; y < p.height; y++)
    for (let x = 0; x < p.width; x++) {
      const v = b((y * p.width + x) * 3);
      if (v < 8) continue;
      xx += v * (x - mx) ** 2; yy += v * (y - my) ** 2; xy += v * (x - mx) * (y - my);
    }
  xx /= w; yy /= w; xy /= w;
  const half = (xx + yy) / 2, d = Math.sqrt(((xx - yy) / 2) ** 2 + xy * xy);
  const angle = ((Math.atan2(2 * xy, xx - yy) / 2) * 180) / Math.PI;
  return { lit, ratio: Math.sqrt((half + d) / Math.max(half - d, 1e-9)), angle: (angle + 180) % 180 };
}

/** The difference of two axis angles, the short way round the half turn. */
const apart = (a: number, b: number) => { const d = Math.abs(a - b) % 180; return Math.min(d, 180 - d); };

describe('particle shapes', () => {
  let gpu: Gpu;
  let renderer: GameRenderer;
  let target: GPUTexture;
  const view = () => target.createView();

  beforeAll(async () => {
    gpu = await createDevice();
    renderer = new GameRenderer(gpu, 8, 8, 4096);
    await renderer.ready;
    target = gpu.device.createTexture({
      size: [SIZE, SIZE], format: gpu.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const env = bakeEnvironment(gpu, 'studio', { size: 32, mips: 3 });
    await env.samples;
    renderer.setEnvironment(env.specular, env.brdf, env.mips);
    renderer.resize(SIZE, SIZE);
    // nothing in the scene but the dark: what is bright is a particle
    renderer.setStatic([]);
    renderer.setDynamic([]);
    renderer.setLights(new LightPool(8));
    renderer.look = { ...renderer.look, ambient: 0, sunColour: [0, 0, 0], background: [0, 0, 0] };
    renderer.camera.position = [0, -300, 0];
    renderer.camera.target = [0, 0, 0];
    renderer.gravity = 981;
  });

  afterAll(() => { renderer?.dispose(); target?.destroy(); gpu?.device.destroy(); });

  /** Enough frames at a long step for everything in the pool to have died. */
  const clear = () => { for (let i = 0; i < 12; i++) renderer.frame(view(), 'redraw', 0.5); };

  /** One large particle, still, in the middle of the view, born now and shot `age` seconds on; `later` steps the same one on and shoots it again. */
  async function one(shape: Emit['shape'], tumble: number | undefined, age = 0.3): Promise<Pixels & { later: (age: number) => Promise<Pixels> }> {
    clear();
    renderer.emit({ position: [0, 0, 0], velocity: [0, 0, 0], spread: 0, count: 1, life: 4, size: 60, colour: [1, 1, 1], alpha: 1, gravity: 0, shape, tumble });
    renderer.frame(view(), 'redraw', 1 / 60);
    let at = 1 / 60;
    const on = async (to: number) => { for (; at < to; at += 1 / 60) renderer.frame(view(), 'redraw', 1 / 60); return readPixels(gpu, target); };
    return { ...(await on(age)), later: on };
  }

  it('draws a leaf and a petal longer than wide, and a disc round', async () => {
    const disc = silhouette(await one('disc', undefined));
    const said = silhouette(await one(undefined, undefined));
    const leafShot = await one('leaf', 0);
    const petalShot = await one('petal', 0);
    await saveFrame('shapes-leaf', leafShot);
    await saveFrame('shapes-petal', petalShot);
    const leaf = silhouette(leafShot);
    const petal = silhouette(petalShot);
    expect(disc.lit).toBeGreaterThan(100);
    expect(disc.ratio).toBeLessThan(1.1);
    expect(said.ratio).toBeLessThan(1.1);
    // a vesica twice as long as it is wide, folded narrower still
    expect(leaf.lit).toBeGreaterThan(50);
    expect(leaf.ratio).toBeGreaterThan(1.6);
    // a petal is rounder than a leaf and still not a disc
    expect(petal.lit).toBeGreaterThan(50);
    expect(petal.ratio).toBeGreaterThan(1.15);
    expect(petal.ratio).toBeLessThan(leaf.ratio);
  });

  it('turns a leaf as it ages at the tumble asked for, and holds one asked for none', async () => {
    const still = await one('leaf', 0, 0.1);
    const still0 = silhouette(still);
    const still1 = silhouette(await still.later(0.6));
    expect(apart(still0.angle, still1.angle)).toBeLessThan(3);
    // at a turn a second at most, and half of it at least, a quarter of a second turns the axis 45 to 90 degrees
    const turned = await one('leaf', 1, 0.1);
    const turned0 = silhouette(turned);
    const turned1 = silhouette(await turned.later(0.35));
    expect(apart(turned0.angle, turned1.angle)).toBeGreaterThan(10);
  });

  it('draws a petal as something other than a leaf', async () => {
    const leaf = await one('leaf', 0);
    const petal = await one('petal', 0);
    let differ = 0;
    for (let i = 0; i < leaf.rgb.length; i++) if (leaf.rgb[i] !== petal.rgb[i]) differ++;
    expect(differ).toBeGreaterThan(200);
  });

  /** A fall of eighty of `shape`, scattered from above the view and a second and a half down. */
  async function fall(shape: Emit['shape'], colour: [number, number, number], fade: [number, number, number]): Promise<Pixels> {
    clear();
    renderer.emit({ position: [0, 0, 90], velocity: [0, 0, 0], spread: 160, count: 80, life: 6, size: 12, colour, fade, alpha: 1, gravity: 0.08, shape });
    for (let i = 0; i < 90; i++) renderer.frame(view(), 'redraw', 1 / 60);
    return readPixels(gpu, target);
  }

  it('draws a fall of leaves and of petals as it first did on this adapter', async (ctx) => {
    const key = gpu.adapter.key;
    const leaves = await fall('leaf', [0.6, 0.24, 0.04], [0.22, 0.1, 0.03]);
    const petals = await fall('petal', [0.95, 0.55, 0.7], [0.85, 0.4, 0.55]);
    await saveFrame('shapes-leaf-fall', leaves);
    await saveFrame('shapes-petal-fall', petals);
    const found = { leaves: fnv(leaves), petals: fnv(petals) };
    const file = await server.commands.readFile(GOLDEN).catch(() => '');
    const all = file.trim() ? (JSON.parse(file) as Record<string, Record<string, string>>) : {};
    if (WRITE_GOLDEN) {
      all[key] = found;
      await server.commands.writeFile(GOLDEN, JSON.stringify(all, null, 2) + '\n');
      return;
    }
    if (!all[key]) { console.warn(`shapes: no pixels of a fall are kept for ${key}, so nothing was held to them`); return ctx.skip(); }
    expect(found).toEqual(all[key]);
  });
});
