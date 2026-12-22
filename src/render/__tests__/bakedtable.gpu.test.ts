/**
 * The table's light, baked.
 *
 * What reaches the table from the key and the rig was worked out afresh for
 * every pixel of it, thirty-six reads of a shadow map each, and again for
 * every pixel of polished metal that shows it. None of it depends on where it
 * is seen from. `RendererOptions.bakedTable` works it out once, into a map
 * over the disc, whenever something that casts or lights has moved, and reads
 * that map instead.
 *
 * So three things are held here. The picture is the one it was, on a hard
 * table, a cushion, under the key, under discs and under a lamp. The map
 * follows everything it depends on: a map one change behind is a shadow where
 * the piece no longer is. And it is baked when one of those changes and not
 * when the camera does, which is all it is for.
 *
 * A fourth came with it. A map worked out once can be worked out better, and a
 * light as wide as a softbox used to throw a shadow of speckles. The finished
 * bake is held to be smoother there, and nearer the tracer.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevice, type Gpu } from '../../gpu/context';
import { compile } from '../../dsl/index';
import { groupByMesh } from '../../assembly/groups';
import { Renderer, type RigLight, type TableName } from '../renderer';
import { readPixels, saveFrame, type Pixels } from '../../game/__tests__/frame';
import { sketches } from './fixtures';

const W = 320, H = 224;
const KEY = { elevation: Math.PI / 5, azimuth: -Math.PI / 4, strength: 1.5, warmth: 0.3, size: 0.08 };
const DISCS: RigLight[] = [
  { elevation: 0.5, azimuth: 2.4, strength: 0.8, warmth: -0.4, size: 0.1 },
  { elevation: 0.35, azimuth: 0.6, strength: 0.6, warmth: 0.2, size: 0.05 },
];

/** How far apart two frames are: the mean difference of a channel, and the share of pixels a person could see one in. */
function apart(a: Pixels, b: Pixels) {
  let sum = 0, seen = 0;
  for (let i = 0; i < a.rgb.length; i += 3) {
    const d = Math.max(Math.abs(a.rgb[i] - b.rgb[i]), Math.abs(a.rgb[i + 1] - b.rgb[i + 1]), Math.abs(a.rgb[i + 2] - b.rgb[i + 2]));
    sum += d;
    if (d > 10) seen++;
  }
  const n = a.rgb.length / 3;
  return { mean: sum / n, seen: seen / n };
}

describe('the table with its light baked', () => {
  let gpu: Gpu;
  /** One that bakes the table, and one that does not. */
  let baked: Renderer, plain: Renderer;
  let target: GPUTexture;
  const errors: string[] = [];
  const consoleError = console.error;
  const view = () => target.createView();
  const both = (f: (r: Renderer) => void) => { f(baked); f(plain); };

  beforeAll(async () => {
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); consoleError(...args); };
    gpu = await createDevice();
    baked = new Renderer(gpu, { bakedTable: true });
    plain = new Renderer(gpu);
    await Promise.all([baked.ready, plain.ready]);
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const assembly = compile(sketches.rosette).sketch!.assembly;
    both((r) => {
      r.setSize(W, H);
      r.setFilm({ grain: 0 });
      r.setKeyLight(KEY);
      r.setInstanced(groupByMesh(assembly));
      r.frameBounds(assembly.bounds());
    });
    // the sky's radiance read back, which the shadow under the piece waits for
    await Promise.all([baked, plain].map((r) => r.setEnvironment('studio').samples));
  });
  afterAll(() => {
    console.error = consoleError;
    baked?.dispose();
    plain?.dispose();
    target?.destroy();
    gpu?.device.destroy();
  });

  /** The frame once nothing more is due. */
  async function settled(r: Renderer): Promise<Pixels> {
    const deadline = performance.now() + 20_000;
    do { r.render(view); await new Promise((ok) => setTimeout(ok, 5)); } while (r.pending && performance.now() < deadline);
    r.requestRender();
    r.render(view);
    return readPixels(gpu, target);
  }

  /** The two frames held to each other, and to not being the same frame as before whatever changed. */
  async function same(name: string, was?: Pixels): Promise<Pixels> {
    const a = await settled(baked), b = await settled(plain);
    await saveFrame(`table-${name}-baked`, a);
    await saveFrame(`table-${name}-plain`, b);
    const d = apart(a, b);
    expect(d.mean, `${name}: the mean of a channel's difference`).toBeLessThan(0.3);
    expect(d.seen, `${name}: the share of pixels off by more than 10`).toBeLessThan(0.006);
    if (was) expect(apart(b, was).seen, `${name}: what changed is seen`).toBeGreaterThan(0.03);
    return b;
  }

  it('is not done unless asked for', async () => {
    await settled(plain);
    expect(plain.tableBakes).toBe(0);
    await settled(baked);
    expect(baked.tableBakes).toBeGreaterThan(0);
  });

  it('draws what it drew, and follows the key, the rig, a lamp, the table and the piece', async () => {
    let was = await same('key');
    both((r) => r.setKeyLight({ ...KEY, azimuth: 1.2, elevation: 0.5 }));
    was = await same('key-moved', was);
    both((r) => r.setRig(DISCS));
    was = await same('rig', was);
    const lamp: RigLight = { elevation: 0, azimuth: 0, strength: 2.6, warmth: 0.1, size: 2, at: [50, -45, 60], cone: [18, 30] };
    both((r) => { r.setKeyLight({ ...KEY, strength: 0 }); r.setRig([lamp]); });
    was = await same('lamp', was);
    both((r) => { r.setKeyLight(KEY); r.setRig([]); });
    was = await same('key-again', was);
    for (const table of ['walnut', 'velvet', 'silk', 'matte'] as TableName[]) {
      both((r) => r.setTable(table));
      was = await same(table, was);
    }
    const other = compile('part b = bead(radius: 6, point: 3) in silver satin\nform f {\n  place b at (0, 0, 12)\n}\n').sketch!.assembly;
    both((r) => { r.setInstanced(groupByMesh(other)); r.frameBounds(other.bounds()); });
    await same('another-piece', was);
  });

  /** The table on the far side of a bead from a wide key, where its shadow is all penumbra. */
  const SHADE = { x0: 205, y0: 150, x1: 290, y1: 195 };

  it('leaves less grain in a wide shadow than a frame does, and is nearer the tracer there', async () => {
    both((r) => { r.setTable('matte'); r.setKeyLight({ ...KEY, strength: 2.5, size: 0.3 }); });
    const a = await settled(baked), b = await settled(plain);
    plain.setQuality('traced');
    for (let i = 0; i < 4000 && plain.traceSamples < 400; i++) { plain.requestRender(); plain.render(view); await new Promise((ok) => setTimeout(ok, 1)); }
    expect(plain.traceSamples).toBeGreaterThanOrEqual(400);
    const t = await readPixels(gpu, target);
    plain.setQuality('draft');
    for (const [name, p] of [['baked', a], ['plain', b], ['traced', t]] as const) await saveFrame(`table-wide-${name}`, p);
    /** The mean step from a pixel to the next along a row: a smooth shadow has next to none. */
    const grain = (p: Pixels) => {
      let sum = 0, n = 0;
      for (let y = SHADE.y0; y < SHADE.y1; y++) for (let x = SHADE.x0; x < SHADE.x1; x++, n++) sum += Math.abs(p.rgb[(y * W + x) * 3 + 1] - p.rgb[(y * W + x + 1) * 3 + 1]);
      return sum / n;
    };
    const off = (p: Pixels) => {
      let sum = 0, n = 0;
      for (let y = SHADE.y0; y < SHADE.y1; y++) for (let x = SHADE.x0; x < SHADE.x1; x++, n++) sum += Math.abs(p.rgb[(y * W + x) * 3 + 1] - t.rgb[(y * W + x) * 3 + 1]);
      return sum / n;
    };
    expect(grain(a)).toBeLessThan(grain(b) * 0.6);
    expect(off(a)).toBeLessThan(off(b));
  });

  it('is baked roughly while a light is moving, finished when it stops, and left alone when the camera moves', async () => {
    both((r) => r.setKeyLight(KEY));
    await settled(baked);
    const before = baked.tableBakes;
    baked.camera.position = [baked.camera.position[0] + 6, baked.camera.position[1], baked.camera.position[2] + 4];
    for (let i = 0; i < 5; i++) { baked.requestRender(); baked.render(view); }
    baked.setBloom(0.02);
    await settled(baked);
    expect(baked.tableBakes).toBe(before);
    for (let i = 1; i <= 3; i++) {
      baked.setKeyLight({ ...KEY, azimuth: i * 0.1 });
      baked.render(view);
      expect(baked.tableBakes).toBe(before + i);
    }
    await settled(baked);
    expect(baked.tableBakes).toBe(before + 4);
  });

  it('asked nothing the device refused', () => { expect(errors).toEqual([]); });
});
