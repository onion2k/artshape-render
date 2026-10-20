/**
 * The scene the focus's golden and its tests of a game's frame share: the golf scene's toon look, boxes near and far,
 * open water, the haze, grass in front and smoke rising, with the default bloom on, drawn by a fresh renderer for each
 * kind of frame. Kept apart from the golden's test file so another test can draw it without running that one.
 */
import type { Gpu } from '../../gpu/context';
import { GameRenderer, type Post } from '../renderer';
import { LightPool } from '../lights';
import { NO_FOG } from '../fog';
import type { Emit } from '../particles';
import type { GrassField, GrassKind } from '../grass';
import { readPixels, type Pixels } from './frame';
import { GROUND, golfLook } from './golfscene';

export const SIZE = 160;
export const KINDS = ['plain', 'msaa', 'fxaa', 'keep', 'fogless'] as const;
export type Kind = (typeof KINDS)[number];

const GREEN: GrassKind = { density: 30, height: 0.6, width: 0.08, base: [0.05, 0.3, 0.04], tip: [0.25, 0.7, 0.15], lean: 0.2, give: 0.3 };
/** A strip of grass across the near ground, in front of the camera. */
export function lawn(): GrassField {
  const cols = 40, rows = 24;
  return { origin: [-8, -2], cell: 0.5, cols, rows, mask: new Uint8Array(cols * rows).fill(1), heights: new Float32Array(cols * rows), kinds: [GREEN], seed: 7 };
}
/** Smoke rising from beside the far box. */
export const SMOKE: Emit = { position: [4, 50, 0], velocity: [0, 0, 8], spread: 2, count: 160, life: 3, size: 2, growth: 0.8, colour: [0.1, 0.09, 0.09], fade: [0.75, 0.75, 0.78], alpha: 0.7, gravity: -0.1 };

/**
 * The scene drawn for `kind`, twenty frames in, with the post chain as `post` says on top of the golf look's; a fresh
 * renderer each time, so nothing one frame compiled is in the next.
 */
export async function drawScene(
  gpu: Gpu, env: { specular: GPUTexture; brdf: GPUTexture; mips: number }, kind: Kind,
  made: { r: GameRenderer; target: GPUTexture }[], post: Partial<Post> = {}, size = SIZE,
): Promise<Pixels> {
  const r = new GameRenderer(gpu, 8, 8, 4096, 100);
  await r.ready;
  const target = gpu.device.createTexture({ size: [size, size], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
  made.push({ r, target });
  r.setEnvironment(env.specular, env.brdf, env.mips);
  r.resize(size, size);
  r.setLights(new LightPool(8));
  r.setStatic(GROUND);
  r.setDynamic([]);
  golfLook(r);
  r.post = { ...r.post, ...post };
  if (kind === 'msaa') r.look = { ...r.look, antialias: 'msaa' };
  if (kind === 'fxaa') r.look = { ...r.look, antialias: 'fxaa' };
  if (kind !== 'fogless') r.fog = { ...NO_FOG, density: Math.LN2 / 3000, base: -10, height: 1000, colour: [0.2, 0.3, 0.42], ambient: 0.4, anisotropy: 0, reach: 600, steps: 16, cones: 0 };
  r.setSunShadow({ min: [-16, 26, -4], max: [14, 72, 24] });
  await r.setGrass(lawn());
  r.time = 1.5;
  r.camera.position = [10, -25, 17];
  r.camera.target = [-4, 55, 0];
  r.camera.near = 0.5;
  r.camera.far = 800;
  await r.prepare();
  r.emit(SMOKE);
  const view = target.createView();
  for (let i = 0; i < 20; i++) r.frame(view, kind === 'keep' ? 'keep' : 'redraw', 1 / 60);
  return readPixels(gpu, target);
}

