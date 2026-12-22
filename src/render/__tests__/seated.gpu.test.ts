/**
 * Cut stones in their settings under the tracer (`RendererOptions.seatedStones`).
 *
 * A stone is fastened by its girdle, so its pavilion stands in the same place
 * as whatever it is fastened to. The raster path traces a stone by its own
 * facets and never knew; a path in the tracer met the metal inside the stone,
 * and a sapphire in an axe came out grey. Held here: that a stone has its
 * colour whatever it is sunk in, that one which is sunk in nothing is as it
 * was, and that no light comes up through the table.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevice, type Gpu } from '../../gpu/context';
import { compile } from '../../dsl/index';
import { groupByMesh } from '../../assembly/groups';
import { Renderer, type TableName } from '../renderer';
import { readPixels, saveFrame, type Pixels } from '../../game/__tests__/frame';

const W = 160, H = 160;
const STONE = 'part s = gem(cut: oval, width: 7, length: 10) in sapphire\n';
const LOOSE = `${STONE}form f {\n  place s at (0, 0, 12)\n}\n`;
/** Sunk to the girdle in a plate of something. */
const sunk = (metal: string) => `${STONE}part p = bar(length: 40, width: 40, thickness: 3) in ${metal}\nform f {\n  place p at (0, 0, 10.5)\n  place s at (0, 0, 12)\n}\n`;
/** And with another on the far side of the plate, the two deeper together than it is thick. */
const BACK_TO_BACK = sunk('walnut matte').replace('  place s at (0, 0, 12)\n', '  place s at (0, 0, 12)\n  place s at (0, 0, 9) roll 180deg\n');

describe('a stone in its setting, under the tracer', () => {
  let gpu: Gpu;
  let seated: Renderer, plain: Renderer;
  let target: GPUTexture;
  const errors: string[] = [];
  const consoleError = console.error;

  beforeAll(async () => {
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); consoleError(...args); };
    gpu = await createDevice();
    seated = new Renderer(gpu, { seatedStones: true });
    plain = new Renderer(gpu);
    await Promise.all([seated.ready, plain.ready]);
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    for (const r of [seated, plain]) {
      r.setSize(W, H);
      r.setFilm({ grain: 0, vignette: 0, fringe: 0 });
      r.setBloom(0);
      r.setDetail(0);
      r.setQuality('traced');
      r.setKeyLight({ elevation: 0.9, azimuth: 2.2, strength: 0.4, warmth: 0.2, size: 0.1 });
      await r.setEnvironment('studio').samples;
    }
  });
  afterAll(() => {
    console.error = consoleError;
    seated?.dispose();
    plain?.dispose();
    target?.destroy();
    gpu?.device.destroy();
  });

  async function traced(r: Renderer, source: string, { name, table = 'matte', at = 12 }: { name?: string; table?: TableName; at?: number } = {}): Promise<Pixels> {
    const compiled = compile(source);
    expect(compiled.error).toBeUndefined();
    r.setTable(table);
    r.setInstanced(groupByMesh(compiled.sketch!.assembly));
    r.camera.position = [6, -14, at + 30];
    r.camera.target = [0, 0, at];
    r.tracePixels = 8 * W * H;
    r.pathTracer?.reset();
    const deadline = performance.now() + 20_000;
    while ((r.traceSamples < 160 || r.settling) && performance.now() < deadline) {
      r.requestRender();
      r.render(() => target.createView());
      await new Promise((ok) => setTimeout(ok, 1));
    }
    const p = await readPixels(gpu, target);
    if (name) await saveFrame(`seated-${name}`, p);
    return p;
  }
  /** The middle of the stone, channel by channel. */
  function colour(p: Pixels): [number, number, number] {
    const s = [0, 0, 0];
    let n = 0;
    for (let y = 64; y < 96; y++) for (let x = 66; x < 94; x++, n++) for (let c = 0; c < 3; c++) s[c] += p.rgb[(y * W + x) * 3 + c];
    return [s[0] / n, s[1] / n, s[2] / n];
  }
  const blue = (p: Pixels) => { const [r, , b] = colour(p); return b - r; };

  it('has its colour sunk in something dark, as it has loose', async () => {
    const loose = blue(await traced(seated, LOOSE, { name: 'loose' }));
    const was = blue(await traced(plain, sunk('walnut matte'), { name: 'dark-plain' }));
    const now = blue(await traced(seated, sunk('walnut matte'), { name: 'dark' }));
    expect(was, 'the fault this is for').toBeLessThan(loose * 0.3);
    expect(now, `${now.toFixed(1)} sunk, ${loose.toFixed(1)} loose`).toBeGreaterThan(loose * 0.8);
  });

  it('and in gold, which it does not show through itself', async () => {
    const was = blue(await traced(plain, sunk('gold satin'), { name: 'gold-plain' }));
    const now = blue(await traced(seated, sunk('gold satin'), { name: 'gold' }));
    expect(was).toBeLessThan(0);
    expect(now).toBeGreaterThan(15);
  });

  it('and with another stone in the same place', async () => {
    const one = blue(await traced(seated, sunk('walnut matte')));
    const two = blue(await traced(seated, BACK_TO_BACK, { name: 'two' }));
    expect(two, `${two.toFixed(1)} with another behind it, ${one.toFixed(1)} without`).toBeGreaterThan(one * 0.75);
  });

  it('and is as it was pressed into velvet, which lies against it and is not cut away', async () => {
    const pressed = `${STONE}form f {\n  place s\n}\n`;
    const was = blue(await traced(plain, pressed, { table: 'velvet', at: 0 }));
    const now = blue(await traced(seated, pressed, { table: 'velvet', at: 0 }));
    expect(now, `${now.toFixed(1)} against ${was.toFixed(1)}`).toBeGreaterThan(was - 3);
    expect(now).toBeLessThan(was + 3);
  });

  it('is as it was where there is nothing in it', async () => {
    const apart = (a: Pixels, b: Pixels) => { let off = 0; for (let i = 0; i < a.rgb.length; i++) off += Math.abs(a.rgb[i] - b.rgb[i]); return off / a.rgb.length; };
    const was = await traced(plain, LOOSE);
    // two traces of the one thing differ by whatever few samples one had over the other
    const noise = apart(was, await traced(plain, LOOSE));
    expect(apart(was, await traced(seated, LOOSE))).toBeLessThan(noise + 0.25);
  });

  it('lets no light up through a cloth it is pressed into', async () => {
    // a sky that is dark above and bright below the table, where nothing should see it
    const data = new Float32Array(64 * 32 * 4);
    for (let i = 64 * 16 * 4; i < data.length; i++) data[i] = 4;
    for (const r of [plain, seated]) { r.setEnvironmentImage({ width: 64, height: 32, data }, 1); await r.setEnvironment('image').samples; r.setKeyLight({ elevation: 0.9, azimuth: 2.2, strength: 0, warmth: 0, size: 0.1 }); }
    const source = `${STONE}form f {\n  place s\n}\n`;
    const was = colour(await traced(plain, source, { name: 'velvet-plain', table: 'velvet', at: 0 }));
    const now = colour(await traced(seated, source, { name: 'velvet', table: 'velvet', at: 0 }));
    const said = `${now.map((v) => v.toFixed(1)).join(' ')} against ${was.map((v) => v.toFixed(1)).join(' ')}`;
    for (let c = 0; c < 3; c++) expect(now[c], said).toBeLessThan(was[c] + 2);
  });

  it('asked nothing the device refused', () => { expect(errors).toEqual([]); });
});
