/**
 * The film's grain, in the two places it may be laid.
 *
 * It was always meant to sit on the finished picture, an even few levels
 * whatever is under it, and was laid instead on the light, before the display's
 * own curve: that curve is steepest at black, so the shadows took many times
 * the grain the highlights did, and a black page came out twice as bright as it
 * was asked for. `Film.grainOn: 'picture'` lays it where it belongs. A film
 * that says nothing is drawn as it always was, held here to the hash of its
 * pixels in `film-golden.json`, by adapter: an adapter with none skips and says
 * so, and `VITE_GOLDEN=1` writes this one's, which is only to be done on the
 * old code (it was written from 9245cb2, v0.51.0).
 *
 * What is drawn is the page's colour alone, with no piece on it: a flat field
 * has no other texture for the grain to be mistaken for.
 */
/// <reference types="vite/client" />
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { server } from '@vitest/browser/context';
import { createDevice, type Gpu } from '../../gpu/context';
import { Renderer } from '../renderer';
import type { Film } from '../post';
import { meanIn, readPixels, saveFrame, type Pixels } from '../../game/__tests__/frame';
import { fnv } from '../../game/__tests__/golfscene';

const GOLDEN = 'src/render/__tests__/film-golden.json';
const WRITE_GOLDEN = !!import.meta.env.VITE_GOLDEN;
const W = 128, H = 96;

describe('the film, on a page with nothing on it', () => {
  let gpu: Gpu;
  let renderer: Renderer;
  let target: GPUTexture;

  beforeAll(async () => {
    gpu = await createDevice();
    renderer = new Renderer(gpu);
    await renderer.ready;
    renderer.setSize(W, H);
    // the sky's readback, still in flight, must not be cut off by the device going at the end
    await vi.waitFor(() => expect(renderer['envSamples']).not.toBeNull());
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  });
  afterAll(() => { renderer?.dispose(); target?.destroy(); gpu?.device.destroy(); });

  /** The page in one grey, 0..255, through a film: its pixels, rows unpadded. */
  async function page(grey: number, film: Partial<Film>): Promise<Pixels> {
    renderer.film = { tonemap: 1, vignette: 0.3, grain: 0.25, fringe: 0.3 };
    renderer.setFilm(film);
    renderer.setBackground([grey / 255, grey / 255, grey / 255]);
    renderer.requestRender();
    expect(renderer.render(() => target.createView())).toBe(true);
    return readPixels(gpu, target);
  }

  /** The mean of a page's green and how far its pixels stray from it, in levels, and its darkest and brightest. */
  function spread(p: Pixels) {
    const [, mean] = meanIn(p, 0, 0, W, H);
    let square = 0, least = 255, most = 0;
    for (let i = 1; i < p.rgb.length; i += 3) {
      square += (p.rgb[i] - mean) ** 2;
      least = Math.min(least, p.rgb[i]);
      most = Math.max(most, p.rgb[i]);
    }
    return { mean, stray: Math.sqrt(square / (W * H)), least, most };
  }
  /** Only the grain: no vignette, so a page is one colour from edge to edge. */
  const only = (grain: number, more: Partial<Film> = {}): Partial<Film> => ({ vignette: 0, fringe: 0, grain, ...more });

  it('is drawn as it always was by a film that says nothing of where the grain goes', async (ctx) => {
    const found = {
      'dark, agx': fnv(await page(11, {})),
      'grey, agx': fnv(await page(110, {})),
      'pale, aces': fnv(await page(225, { tonemap: 0, grain: 1 })),
    };
    const file = await server.commands.readFile(GOLDEN).catch(() => '');
    const all = file.trim() ? (JSON.parse(file) as Record<string, Record<string, string>>) : {};
    if (WRITE_GOLDEN) {
      all[gpu.adapter.key] = found;
      await server.commands.writeFile(GOLDEN, JSON.stringify(all, null, 2) + '\n');
      return;
    }
    if (!all[gpu.adapter.key]) { console.warn(`film golden: no pixels of v0.51.0 are kept for ${gpu.adapter.key}, so nothing was held to them`); return ctx.skip(); }
    expect(found).toEqual(all[gpu.adapter.key]);
  });

  it('and by one that asks for the grain on the light, which is the same thing said aloud', async () => {
    expect(fnv(await page(11, { grainOn: 'light' }))).toBe(fnv(await page(11, {})));
  });

  it('leaves a dark page the brightness it was asked for, with the grain on the picture', async () => {
    const plain = spread(await page(11, only(0)));
    const light = spread(await page(11, only(0.25)));
    const picture = await page(11, only(0.25, { grainOn: 'picture' }));
    await saveFrame('film-dark-light', await page(11, only(0.25)));
    await saveFrame('film-dark-picture', picture);
    // the fault, as it was: the page lifted by a quarter of itself, and more than twenty levels over at the worst
    expect(light.mean - plain.mean).toBeGreaterThan(2);
    expect(light.most - plain.mean).toBeGreaterThan(20);
    const now = spread(picture);
    expect(Math.abs(now.mean - plain.mean)).toBeLessThan(0.6);
    // there is grain, and none of it past the four levels a quarter of the slider is
    expect(now.stray).toBeGreaterThan(1);
    expect(now.most - plain.mean).toBeLessThanOrEqual(4.5);
    expect(plain.mean - now.least).toBeLessThanOrEqual(4.5);
  });

  it('strays no further in the dark than in the middle, and least in the highlights', async () => {
    const on = only(0.5, { grainOn: 'picture' });
    const dark = spread(await page(30, on)).stray;
    const middle = spread(await page(110, on)).stray;
    const pale = spread(await page(225, on)).stray;
    expect(dark / middle).toBeGreaterThan(0.8);
    expect(dark / middle).toBeLessThan(1.5);
    expect(pale).toBeLessThan(middle * 0.8);
    // where on the light the dark took several times the middle's
    const was = only(0.5);
    expect(spread(await page(30, was)).stray).toBeGreaterThan(dark * 2);
  });

  it('is no grain at nought, wherever it is laid, and none over a debug view', async () => {
    expect(spread(await page(110, only(0, { grainOn: 'picture' }))).stray).toBe(0);
    renderer.setDebug(1);
    const raw = spread(await page(110, only(1, { grainOn: 'picture' })));
    renderer.setDebug(0);
    expect(raw.stray).toBe(0);
  });

  it('is the same from frame to frame, so a still picture stays still', async () => {
    const on = only(0.5, { grainOn: 'picture' });
    expect(fnv(await page(60, on))).toBe(fnv(await page(60, on)));
  });
});
