/**
 * The trace without its speckles.
 *
 * Light thrown on the table by polished metal reaches the tracer by chance,
 * and arrives as a few pixels far too bright: `RendererOptions.cleanTrace`
 * blurs what is met after a matte bounce and caps what one path may add. That
 * is a bias, so what it may not do is as much the test as what it does. The
 * dots go. The light they stood for stays where it was thrown and as strong.
 * And what is seen directly, in the metal itself, does not change.
 *
 * Nor is a glaze over polished metal the mirror the metal alone would be. A
 * white one is all but opaque, so what is under it cannot be told, and a plate
 * of it over polished silver is held to the same plate over satin.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevice, type Gpu } from '../../gpu/context';
import { compile } from '../../dsl/index';
import { groupByMesh } from '../../assembly/groups';
import { Renderer } from '../renderer';
import { resolveSketch, sketches } from './fixtures';
import { readPixels, saveFrame, type Pixels } from '../../game/__tests__/frame';

const W = 240, H = 168;
/** A plain polished band flat on a table, which gathers the key into a curve of light inside itself. */
const BAND = 'part b = shank(size: 18, width: 6, thickness: 1.6) in gold polished\nform f {\n  place b at (0, 0, 2.5)\n}\n';

describe('a trace asked to be clean', () => {
  let gpu: Gpu;
  let clean: Renderer, plain: Renderer;
  let target: GPUTexture;
  const errors: string[] = [];
  const consoleError = console.error;
  const view = () => target.createView();

  beforeAll(async () => {
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); consoleError(...args); };
    gpu = await createDevice();
    clean = new Renderer(gpu, { cleanTrace: true });
    plain = new Renderer(gpu);
    await Promise.all([clean.ready, plain.ready]);
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    const r = compile(BAND);
    expect(r.error).toBeUndefined();
    const assembly = r.sketch!.assembly;
    for (const x of [clean, plain]) {
      x.setSize(W, H);
      x.setFilm({ grain: 0, vignette: 0, fringe: 0 });
      x.setBloom(0);
      x.setKeyLight({ elevation: 0.75, azimuth: -0.8, strength: 2, warmth: 0.2, size: 0.04 });
      x.setInstanced(groupByMesh(assembly));
      x.frameBounds(assembly.bounds());
      x.camera.position = [0, -24, 42];
      x.camera.target = [0, 0, 1];
      x.setQuality('traced');
      await x.setEnvironment('studio').samples;
    }
  });
  afterAll(() => {
    console.error = consoleError;
    clean?.dispose();
    plain?.dispose();
    target?.destroy();
    gpu?.device.destroy();
  });

  async function traced(r: Renderer, samples: number): Promise<Pixels> {
    const deadline = performance.now() + 25_000;
    r.pathTracer?.reset();
    r.tracePixels = 8 * W * H;
    while ((r.traceSamples < samples || r.settling) && performance.now() < deadline) {
      r.requestRender();
      r.render(view);
      await new Promise((ok) => setTimeout(ok, 1));
    }
    expect(r.traceSamples).toBeGreaterThanOrEqual(samples);
    return readPixels(gpu, target);
  }

  const lum = (p: Pixels, x: number, y: number) => { const i = (y * p.width + x) * 3; return (p.rgb[i] + p.rgb[i + 1] + p.rgb[i + 2]) / 3; };
  /** Pixels standing well clear of every one of the eight round them. */
  function dots(p: Pixels): number {
    let n = 0;
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      let most = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) if (i || j) most = Math.max(most, lum(p, x + i, y + j));
      if (lum(p, x, y) > most + 12) n++;
    }
    return n;
  }

  /** The light itself at each pixel, before the film: a dot far past white counts for all it is. */
  async function floats(r: Renderer): Promise<(x: number, y: number) => number> {
    const texture = r.pathTracer!['accum'][0] as GPUTexture;
    const bytesPerRow = Math.ceil((W * 16) / 256) * 256;
    const buffer = gpu.device.createBuffer({ size: bytesPerRow * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = gpu.device.createCommandEncoder();
    enc.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [W, H]);
    gpu.queue.submit([enc.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    const f = new Float32Array(buffer.getMappedRange()).slice();
    buffer.destroy();
    return (x, y) => { const i = (y * bytesPerRow) / 4 + x * 4; return (f[i] + f[i + 1] + f[i + 2]) / 3 / f[i + 3]; };
  }
  /** The mean of it over a patch. */
  async function lightIn(r: Renderer, [x0, y0, x1, y1]: number[]): Promise<number> {
    const light = await floats(r);
    let sum = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += light(x, y);
    return sum / ((x1 - x0) * (y1 - y0));
  }

  /** Inside the band, where it gathers the key; the same table with nothing thrown on it; and the rim, seen directly. */
  const GATHERED = [72, 52, 112, 82], ELSEWHERE = [10, 60, 30, 100], RIM = [95, 126, 145, 134];

  it('leaves few of the dots, the light that was thrown, and the metal as it was', async () => {
    const a = await traced(clean, 250);
    await saveFrame('trace-clean', a);
    const now = await traced(plain, 250);
    await saveFrame('trace-plain', now);
    expect(dots(now), 'a trace has dots to lose').toBeGreaterThan(150);
    expect(dots(a), `${dots(a)} dots against ${dots(now)}`).toBeLessThan(dots(now) / 4);

    // the plain one is the truth here, and wants several times the samples to say it
    await traced(plain, 1000);
    const gathered = [await lightIn(clean, GATHERED), await lightIn(plain, GATHERED)];
    const elsewhere = [await lightIn(clean, ELSEWHERE), await lightIn(plain, ELSEWHERE)];
    const rim = [await lightIn(clean, RIM), await lightIn(plain, RIM)];
    expect(gathered[1], 'the band throws light on the table').toBeGreaterThan(elsewhere[1] * 1.1);
    expect(Math.abs(gathered[0] / gathered[1] - 1), 'and it is still there').toBeLessThan(0.1);
    expect(Math.abs(elsewhere[0] / elsewhere[1] - 1)).toBeLessThan(0.02);
    expect(Math.abs(rim[0] / rim[1] - 1)).toBeLessThan(0.02);
  });

  /** Two plates side by side, glazed alike over a mirror and over satin, under a sky that is the same all over, so that neither has anything of its own to show through the glaze. */
  const GLAZED = `
part a = petal(length: 14, width: 12, thickness: 0.6, shape: round, enamel: white) in silver polished
part b = petal(length: 14, width: 12, thickness: 0.6, shape: round, enamel: white) in silver satin
form f {
  place a at (-15, 0, 4)
  place b at (3, 0, 4)
}
`;
  it('shows a glaze over polished metal in its own colour, as it does over satin', async () => {
    const assembly = compile(GLAZED).sketch!.assembly;
    clean.setKeyLight({ elevation: 0.75, azimuth: -0.8, strength: 0, warmth: 0.2, size: 0.04 });
    clean.setInstanced(groupByMesh(assembly));
    clean.setEnvironmentImage({ width: 64, height: 32, data: new Float32Array(64 * 32 * 4).fill(0.6) }, 0.6);
    await clean.setEnvironment('image').samples;
    const p = await traced(clean, 128);
    await saveFrame('trace-glazed', p);
    /** The same part of each plate, clear of its rim. */
    const MIRROR = [56, 66, 78, 82], SATIN = [175, 66, 197, 82];
    const lit = [await lightIn(clean, MIRROR), await lightIn(clean, SATIN)];
    expect(lit[1], 'the sky lights the plate').toBeGreaterThan(0.1);
    expect(Math.abs(lit[0] / lit[1] - 1), `${lit[0].toFixed(3)} over a mirror against ${lit[1].toFixed(3)} over satin`).toBeLessThan(0.05);
    // and evenly, under a sky with small bright lights in it: not a dark plate with dots on it that come to as much
    await clean.setEnvironment('studio').samples;
    const lamps = await traced(clean, 32);
    /** How far a pixel stands from the four beside it, taken over a patch. */
    const rough = ([x0, y0, x1, y1]: number[]) => {
      let sum = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += Math.abs(lum(lamps, x, y) - (lum(lamps, x - 1, y) + lum(lamps, x + 1, y) + lum(lamps, x, y - 1) + lum(lamps, x, y + 1)) / 4);
      return sum / ((x1 - x0) * (y1 - y0));
    };
    expect(rough(MIRROR), `${rough(MIRROR).toFixed(2)} over a mirror against ${rough(SATIN).toFixed(2)} over satin`).toBeLessThan(rough(SATIN) * 2);
  });

  it('lights a glaze with what the table throws up at it, and not by the sky alone', async () => {
    // one plate on its edge, so that half of what it faces is table
    const assembly = compile('part a = petal(length: 14, width: 12, thickness: 0.6, shape: round, enamel: white) in silver polished\nform f {\n  place a at (-7, 0, 8) roll 90deg\n}\n').sketch!.assembly;
    clean.setKeyLight({ elevation: 0.75, azimuth: -0.8, strength: 0, warmth: 0.2, size: 0.04 });
    clean.setInstanced(groupByMesh(assembly));
    clean.camera.position = [0, -42, 20];
    clean.camera.target = [0, 0, 6];
    clean.setEnvironmentImage({ width: 64, height: 32, data: new Float32Array(64 * 32 * 4).fill(0.6) }, 0.6);
    await clean.setEnvironment('image').samples;
    const plate = [112, 74, 128, 90];
    const lit: number[] = [];
    for (const table of ['linen', 'slate'] as const) { clean.setTable(table); await saveFrame(`trace-standing-${table}`, await traced(clean, 128)); lit.push(await lightIn(clean, plate)); }
    clean.setTable('matte');
    expect(lit[0], `${lit[0].toFixed(3)} over pale linen against ${lit[1].toFixed(3)} over dark slate`).toBeGreaterThan(lit[1] * 1.08);
  });

  it('takes them from metal seen in metal as well, and little of the light with them', async () => {
    // a board and its men, all of it polished: the glints here are of the piece in itself, which the blur leaves
    const assembly = compile(sketches.chess, { resolve: resolveSketch }).sketch!.assembly;
    const seen: Array<{ glints: number; mean: number }> = [];
    for (const r of [clean, plain]) {
      r.setKeyLight({ elevation: 0.75, azimuth: -0.8, strength: 2, warmth: 0.2, size: 0.04 });
      await r.setEnvironment('studio').samples;
      r.setInstanced(groupByMesh(assembly));
      r.frameBounds(assembly.bounds());
      await saveFrame(`trace-board-${r === clean ? 'clean' : 'plain'}`, await traced(r, 128));
      const light = await floats(r);
      let glints = 0, sum = 0;
      for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        let most = 0;
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) if (i || j) most = Math.max(most, light(x + i, y + j));
        sum += light(x, y);
        if (light(x, y) > most * 1.6 + 0.05) glints++;
      }
      seen.push({ glints, mean: sum / ((W - 2) * (H - 2)) });
    }
    const [a, now] = seen;
    expect(now.glints, 'a board has glints to lose').toBeGreaterThan(50);
    expect(a.glints, `${a.glints} glints against ${now.glints}`).toBeLessThan(now.glints * 0.75);
    expect(a.mean / now.mean, 'the light that is left').toBeGreaterThan(0.88);
  });

  it('asked nothing the device refused', () => { expect(errors).toEqual([]); });
});
