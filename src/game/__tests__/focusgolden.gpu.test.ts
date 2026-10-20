/**
 * A game that asks for no focus draws the pixels it drew at v0.46.0. The scene has everything the focus pass reaches:
 * the golf scene's toon look, boxes near and far, open water, the haze, grass in front and smoke rising, with the
 * default bloom on; drawn plain, at four samples a pixel, with FXAA, kept, and without the fog. Each is drawn too with
 * a focus of no strength, which must be the same pixels again.
 *
 * A hash of each frame's pixels was written from the code at v0.46.0 (1a67a70), before any of the change, into
 * `focus-golden.json` under the adapter's key, and is checked here. A hash is a fact about one GPU's rounding, so an
 * adapter with none skips and says so; `VITE_GOLDEN=1` writes this adapter's, which is only to be done on the old code.
 */
/// <reference types="vite/client" />
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { server } from '@vitest/browser/context';
import { createDevice, type Gpu } from '../../gpu/context';
import { bakeEnvironment } from '../../render/env';
import type { GameRenderer } from '../renderer';
import { saveFrame } from './frame';
import { fnv } from './golfscene';
import { KINDS, drawScene } from './focusscene';

const GOLDEN = 'src/game/__tests__/focus-golden.json';
const WRITE_GOLDEN = !!import.meta.env.VITE_GOLDEN;

describe('a game that asks for no focus', () => {
  let gpu: Gpu;
  let env: { specular: GPUTexture; brdf: GPUTexture; mips: number };
  const made: { r: GameRenderer; target: GPUTexture }[] = [];

  beforeAll(async () => {
    gpu = await createDevice();
    const baked = bakeEnvironment(gpu, 'daylight', { size: 32, mips: 3 });
    await baked.samples;
    env = baked;
  });
  afterAll(() => {
    for (const x of made) { x.r.dispose(); x.target.destroy(); }
    gpu?.device.destroy();
  });

  it('draws the same pixels as the code at v0.46.0 did, on an adapter with a record of them', async (ctx) => {
    const key = gpu.adapter.key;
    const found: Record<string, string> = {};
    for (const kind of KINDS) {
      const p = await drawScene(gpu, env, kind, made);
      await saveFrame(`focus-unasked-${kind}`, p);
      found[kind] = fnv(p);
    }
    const file = await server.commands.readFile(GOLDEN).catch(() => '');
    const all = file.trim() ? (JSON.parse(file) as Record<string, Record<string, string>>) : {};
    if (WRITE_GOLDEN) {
      all[key] = found;
      await server.commands.writeFile(GOLDEN, JSON.stringify(all, null, 2) + '\n');
      return;
    }
    if (!all[key]) { console.warn(`focus: no pixels of v0.46.0 are kept for ${key}, so nothing was held to them`); return ctx.skip(); }
    expect(found).toEqual(all[key]);
  });

  it('draws them again with a focus of no strength, which asks for nothing', async (ctx) => {
    const file = await server.commands.readFile(GOLDEN).catch(() => '');
    const all = file.trim() ? (JSON.parse(file) as Record<string, Record<string, string>>) : {};
    const kept = all[gpu.adapter.key];
    if (!kept) return ctx.skip();
    const found: Record<string, string> = {};
    for (const kind of KINDS) found[kind] = fnv(await drawScene(gpu, env, kind, made, { focus: { distance: 30, band: 2, strength: 0 } }));
    expect(found).toEqual(kept);
  });
});
