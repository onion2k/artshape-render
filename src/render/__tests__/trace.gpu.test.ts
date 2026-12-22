/**
 * How much is traced a frame.
 *
 * A traced frame took one band of rows and no more, whatever the machine: at a
 * laptop's window that was a third of what the GPU could do in the time, and in
 * a small one a tenth, so a picture took a minute that could have taken twenty
 * seconds. `Renderer.tracePixels` says how many pixels a frame may trace, over
 * as many bands and samples as that is. What it must never do is change the
 * picture: a sample is the same sample whichever frame it lands in, so the mean
 * of so many is held here to the bit.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevice, type Gpu } from '../../gpu/context';
import { compile } from '../../dsl/index';
import { groupByMesh } from '../../assembly/groups';
import { Renderer } from '../renderer';
import { MAX_BANDS } from '../tracer';
import { differing, readPixels, saveFrame, type Pixels } from '../../game/__tests__/frame';
import { sketches } from './fixtures';

const W = 200, H = 136;

describe('the pixels traced a frame', () => {
  let gpu: Gpu;
  let renderer: Renderer;
  let target: GPUTexture;
  const errors: string[] = [];
  const consoleError = console.error;
  const view = () => target.createView();
  const draw = () => { renderer.requestRender(); return renderer.render(view); };

  beforeAll(async () => {
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); consoleError(...args); };
    gpu = await createDevice();
    renderer = new Renderer(gpu);
    await renderer.ready;
    renderer.setSize(W, H);
    renderer.setFilm({ grain: 0 });
    renderer.setKeyLight({ elevation: Math.PI / 4, azimuth: -Math.PI / 4, strength: 1, warmth: 0.3, size: 0.08 });
    const assembly = compile(sketches.rosette).sketch!.assembly;
    renderer.setInstanced(groupByMesh(assembly));
    renderer.frameBounds(assembly.bounds());
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    renderer.setQuality('traced');
    // the module fetched, the scene built off the thread, and every bake in: nothing is left to start the trace over
    for (let i = 0; i < 2000 && (renderer.traceSamples < 3 || renderer['baking'] > 0 || renderer['fullBakeDue'] > 0 || renderer['probeDirty']); i++) {
      draw();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(renderer.traceSamples).toBeGreaterThanOrEqual(3);
    await gpu.queue.onSubmittedWorkDone();
  });
  afterAll(() => {
    console.error = consoleError;
    renderer?.dispose();
    target?.destroy();
    gpu?.device.destroy();
  });

  /** The picture from the start, `pixels` a frame, until `samples` are in; and the frames it took. */
  async function picture(pixels: number | null, samples: number): Promise<{ frames: number; pixels: Pixels }> {
    const tracer = renderer.pathTracer!;
    tracer.maxSamples = samples;
    tracer.reset();
    renderer.tracePixels = pixels;
    let frames = 0;
    while (!tracer.done && frames < 500) { expect(draw()).toBe(true); frames++; }
    expect(renderer.traceSamples).toBe(samples);
    return { frames, pixels: await readPixels(gpu, target) };
  }

  it('is one band a frame unless asked, which in a small frame is one sample', async () => {
    expect(renderer.tracePixels).toBeNull();
    renderer.pathTracer!.maxSamples = 1024;
    renderer.pathTracer!.reset();
    for (let n = 1; n <= 5; n++) {
      draw();
      expect(renderer.traceSamples).toBe(n);
      expect(renderer.tracedPixels).toBe(W * H);
    }
  });

  it('is the same picture to the bit, however many samples a frame takes', async () => {
    const one = await picture(null, 12);
    await saveFrame('trace-one-band', one.pixels);
    expect(one.frames).toBe(12);
    const four = await picture(4 * W * H, 12);
    await saveFrame('trace-four-samples', four.pixels);
    expect(four.frames).toBe(3);
    expect(differing(one.pixels, four.pixels)).toBe(0);
    // and there is a picture for it to be
    expect(new Set(one.pixels.rgb).size).toBeGreaterThan(40);
  });

  it('is the same again where a frame ends part way through a sample', async () => {
    const one = await picture(null, 5);
    // a sample and a half a frame, then a third of one
    for (const share of [1.5, 0.33]) {
      const some = await picture(Math.round(share * W * H), 5);
      expect(some.frames).toBeGreaterThan(share > 1 ? 2 : 10);
      expect(some.frames).toBeLessThan(share > 1 ? 5 : 20);
      expect(differing(one.pixels, some.pixels)).toBe(0);
    }
  });

  it('stops at the last sample, with room left in the frame', async () => {
    const all = await picture(4 * W * H, 6);
    expect(all.frames).toBe(2);
    expect(renderer.tracedPixels).toBe(2 * W * H);
    expect(renderer.pathTracer!.done).toBe(true);
  });

  it('takes a bounded number of bands, however much it is told it may', async () => {
    renderer.pathTracer!.maxSamples = 1024;
    renderer.pathTracer!.reset();
    renderer.tracePixels = 1e12;
    draw();
    expect(renderer.traceSamples).toBe(MAX_BANDS);
    // and a number that is no number is one band, not none and not for ever
    renderer.pathTracer!.reset();
    renderer.tracePixels = NaN;
    draw();
    expect(renderer.traceSamples).toBeLessThanOrEqual(1);
    expect(renderer.tracedPixels).toBeGreaterThan(0);
    renderer.tracePixels = null;
  });

  it('says nothing was traced by a frame that was drawn in raster', () => {
    renderer.setQuality('draft');
    draw();
    expect(renderer.tracedPixels).toBe(0);
    renderer.setQuality('traced');
  });

  it('raised no GPU error', async () => {
    await gpu.queue.onSubmittedWorkDone();
    await new Promise((r) => setTimeout(r, 50));
    expect(errors).toEqual([]);
  });
});
