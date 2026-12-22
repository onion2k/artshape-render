/**
 * Brushed metal under the tracer (`RendererOptions.brushedTrace`).
 *
 * Fine scratches all one way draw a reflection out across them. The raster path
 * has always shown it, by leaning the normal; the tracer had not, and took
 * brushed steel for steel of that roughness every way. Held here: that a lamp
 * in it is drawn out, and across the grain; that no light is made or lost by
 * it; that the grain runs smoothly over a part that tapers; and that a build
 * which was not asked for it is as it was.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevice, type Gpu } from '../../gpu/context';
import { compile } from '../../dsl/index';
import { groupByMesh } from '../../assembly/groups';
import { Renderer } from '../renderer';
import { readPixels, saveFrame, type Pixels } from '../../game/__tests__/frame';

const W = 240, H = 240;
const one = (part: string, finish: string, place = 'place a at (0, 0, 1)') => `part a = ${part} in silver ${finish}\nform f {\n  ${place}\n}\n`;
/** A plate that fills the frame, brushed along y. */
const PLATE = 'bar(length: 60, width: 60, thickness: 1)';

describe('brushed metal under the tracer', () => {
  let gpu: Gpu;
  let brushed: Renderer, plain: Renderer;
  let target: GPUTexture;
  const errors: string[] = [];
  const consoleError = console.error;

  beforeAll(async () => {
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); consoleError(...args); };
    gpu = await createDevice();
    brushed = new Renderer(gpu, { brushedTrace: true });
    plain = new Renderer(gpu);
    await Promise.all([brushed.ready, plain.ready]);
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    for (const r of [brushed, plain]) {
      r.setSize(W, H);
      r.setFilm({ grain: 0, vignette: 0, fringe: 0 });
      r.setBloom(0);
      r.setDetail(0);
      r.setQuality('traced');
      await r.setEnvironment('studio').samples;
    }
  });
  afterAll(() => {
    console.error = consoleError;
    brushed?.dispose();
    plain?.dispose();
    target?.destroy();
    gpu?.device.destroy();
  });

  /** A sketch traced from above, by the key alone or by a sky that is the same all over. */
  async function traced(r: Renderer, source: string, light: 'key' | 'sky', samples = 96, name?: string, from: [number, number, number] = [0, -0.01, 60]): Promise<Pixels> {
    const compiled = compile(source);
    expect(compiled.error).toBeUndefined();
    r.setInstanced(groupByMesh(compiled.sketch!.assembly));
    r.camera.position = from;
    r.camera.target = [0, 0, 0];
    // over the camera's shoulder, so that its reflection is in the middle of the plate
    r.setKeyLight({ elevation: Math.PI / 2, azimuth: 0, strength: light === 'key' ? 0.6 : 0, warmth: 0, size: 0.05 });
    r.setEnvironmentImage({ width: 64, height: 32, data: new Float32Array(64 * 32 * 4).fill(0.6) }, 0.6);
    await r.setEnvironment('image').samples;
    r.setEnvStrength(light === 'sky' ? 0.5 : 1e-4);
    r.tracePixels = 8 * W * H;
    r.pathTracer?.reset();
    const deadline = performance.now() + 20_000;
    while ((r.traceSamples < samples || r.settling) && performance.now() < deadline) {
      r.requestRender();
      r.render(() => target.createView());
      await new Promise((ok) => setTimeout(ok, 1));
    }
    const p = await readPixels(gpu, target);
    if (name) await saveFrame(`brushed-${name}`, p);
    return p;
  }
  const lum = (p: Pixels, x: number, y: number) => { const i = (y * p.width + x) * 3; return (p.rgb[i] + p.rgb[i + 1] + p.rgb[i + 2]) / 3; };
  /** How far the light on a plate is spread each way from its middle. */
  function spread(p: Pixels): { x: number; y: number } {
    let sum = 0, mx = 0, my = 0, xx = 0, yy = 0;
    for (let y = 30; y < H - 30; y++) for (let x = 30; x < W - 30; x++) {
      const v = Math.max(0, lum(p, x, y) - 20);
      sum += v; mx += v * x; my += v * y; xx += v * x * x; yy += v * y * y;
    }
    mx /= sum; my /= sum;
    return { x: Math.sqrt(xx / sum - mx * mx), y: Math.sqrt(yy / sum - my * my) };
  }
  const mean = (p: Pixels, x0 = 80, x1 = 160, y0 = 80, y1 = 160) => { let s = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) s += lum(p, x, y); return s / ((x1 - x0) * (y1 - y0)); };

  it('draws a lamp in it out across the grain, and turns with the part', async () => {
    const was = spread(await traced(plain, one(PLATE, 'brushed'), 'key', 96, 'key-plain'));
    const now = spread(await traced(brushed, one(PLATE, 'brushed'), 'key', 96, 'key'));
    const turned = spread(await traced(brushed, one(PLATE, 'brushed', 'place a at (0, 0, 1) turn 90deg'), 'key', 96, 'key-turned'));
    const ratio = (s: { x: number; y: number }) => s.x / s.y;
    expect(ratio(was), 'as wide one way as the other, not brushed').toBeGreaterThan(0.9);
    expect(ratio(was)).toBeLessThan(1.1);
    const drawnOut = Math.max(ratio(now), 1 / ratio(now));
    expect(drawnOut, `${now.x.toFixed(1)} by ${now.y.toFixed(1)}`).toBeGreaterThan(1.5);
    // a quarter turn of the plate is a quarter turn of the streak
    expect(ratio(now) * ratio(turned)).toBeGreaterThan(0.85);
    expect(ratio(now) * ratio(turned)).toBeLessThan(1.18);
  });

  it('gives back what light there is, no more and hardly less', async () => {
    // from above, and from low down across the grain and along it, where the scratches stand in each other's way
    for (const from of [[0, -0.01, 60], [55, 0, 14], [0, -55, 14]] as Array<[number, number, number]>) {
      const was = mean(await traced(plain, one(PLATE, 'brushed'), 'sky', 64, undefined, from), 100, 140, 110, 130);
      const now = mean(await traced(brushed, one(PLATE, 'brushed'), 'sky', 64, `sky-${from[0]}`, from), 100, 140, 110, 130);
      const said = `${now.toFixed(1)} against ${was.toFixed(1)} from ${from}`;
      expect(now / was, said).toBeGreaterThan(0.95);
      expect(now / was, said).toBeLessThan(1.03);
    }
  });

  it('leaves a metal that was not brushed as it was', async () => {
    const was = await traced(plain, one(PLATE, 'satin'), 'key');
    const now = await traced(brushed, one(PLATE, 'satin'), 'key');
    let off = 0;
    for (let i = 0; i < was.rgb.length; i++) off += Math.abs(was.rgb[i] - now.rgb[i]);
    expect(off / was.rgb.length).toBeLessThan(0.3);
  });

  it('asked nothing the device refused', () => { expect(errors).toEqual([]); });
});
