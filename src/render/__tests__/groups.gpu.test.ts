/**
 * A piece of more than 256 groups, traced.
 *
 * The tracer finds a group's vertices in a table that is a uniform, and for
 * most pieces 256 of them are plenty. A larger piece compiles a tracer with a
 * longer table. The oracle for it is the same geometry gathered into a few
 * instanced groups, which the ordinary tracer takes: the rays are the same, so
 * the picture is, unless a group past the 256th was taken for another.
 *
 * Each of the three hundred is a dome with its own number of sides, so that a
 * group read as another reads other normals as well as another metal.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDevice, type Gpu } from '../../gpu/context';
import type { Mesh } from '../../mesh/types';
import { differing, meanIn, readPixels, saveFrame, type Pixels } from '../../game/__tests__/frame';
import { buildScene } from '../bvh';
import { Renderer, type InstanceGroup } from '../renderer';

const W = 400, H = 300;
const COLUMNS = 20, ROWS = 15, COUNT = COLUMNS * ROWS;
const PITCH = 10, RADIUS = 4.5;
const METALS = ['gold', 'silver', 'copper', 'sapphire', 'black plastic'];
const metalOf = (i: number) => METALS[i % METALS.length];
const sidesOf = (i: number) => 8 + (i % 7);

/** A dome on the table: `sides` round, three rings up, smooth. */
function dome(sides: number, radius = RADIUS): Mesh {
  const rings = 3;
  const positions: number[] = [], normals: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let r = 0; r <= rings; r++) {
    const up = (r / rings) * (Math.PI / 2);
    for (let s = 0; s <= sides; s++) {
      const round = (s / sides) * Math.PI * 2;
      const n = [Math.cos(up) * Math.cos(round), Math.cos(up) * Math.sin(round), Math.sin(up)];
      normals.push(...n);
      positions.push(n[0] * radius, n[1] * radius, n[2] * radius);
      uvs.push(s / sides, r / rings);
    }
  }
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < sides; s++) {
      const a = r * (sides + 1) + s, b = a + sides + 1;
      indices.push(a, a + 1, b + 1, a, b + 1, b);
    }
  }
  return { positions: new Float32Array(positions), normals: new Float32Array(normals), uvs: new Float32Array(uvs), indices: new Uint32Array(indices) };
}

const centreOf = (i: number): [number, number] => [
  (i % COLUMNS - (COLUMNS - 1) / 2) * PITCH,
  (Math.floor(i / COLUMNS) - (ROWS - 1) / 2) * PITCH,
];
const placed = (i: number) => {
  const [x, y] = centreOf(i);
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, 0, 1];
};

/** `count` groups of a dome each, every one with a mesh of its own. */
const apart = (count: number): InstanceGroup[] => Array.from({ length: count }, (_, i) => ({
  mesh: dome(sidesOf(i)), matrices: new Float32Array(placed(i % COUNT)), metal: metalOf(i),
}));

/** The same three hundred domes, gathered into a group for each shape and metal there is. */
function together(): InstanceGroup[] {
  const kinds = new Map<string, { sides: number; metal: string; matrices: number[] }>();
  for (let i = 0; i < COUNT; i++) {
    const key = `${sidesOf(i)} ${metalOf(i)}`;
    let kind = kinds.get(key);
    if (!kind) kinds.set(key, kind = { sides: sidesOf(i), metal: metalOf(i), matrices: [] });
    kind.matrices.push(...placed(i));
  }
  return [...kinds.values()].map((k) => ({ mesh: dome(k.sides), matrices: new Float32Array(k.matrices), metal: k.metal }));
}

describe('a piece of more than 256 groups', () => {
  let gpu: Gpu;
  let renderer: Renderer;
  let target: GPUTexture;
  /** When each tracer was asked for, and how long it took to come. */
  const compiles: number[] = [];
  const errors: string[] = [];
  const consoleError = console.error;
  const view = () => target.createView();
  const draw = () => { renderer.requestRender(); return renderer.render(view); };
  const wait = () => new Promise((r) => setTimeout(r, 10));

  beforeAll(async () => {
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); consoleError(...args); };
    gpu = await createDevice();
    const make = gpu.device.createComputePipelineAsync.bind(gpu.device);
    gpu.device.createComputePipelineAsync = (desc) => {
      const made = make(desc);
      if (desc.label?.startsWith('path tracer')) {
        const asked = performance.now(), n = compiles.push(-1) - 1;
        made.then(() => { compiles[n] = Math.round(performance.now() - asked); }, () => {});
      }
      return made;
    };
    renderer = new Renderer(gpu);
    await renderer.ready;
    renderer.setSize(W, H);
    renderer.setFilm({ grain: 0 });
    target = gpu.device.createTexture({ size: [W, H], format: gpu.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    renderer.frameBounds({ min: [-105, -80, 0], max: [105, 80, RADIUS] });
    // straight down, but for enough of a lean that up stays up
    renderer.camera.position = [0, -2, 320];
    renderer.camera.target = [0, 0, 0];
    renderer.camera.far = 3000;
    renderer.camera.update();
  });
  afterAll(() => {
    console.error = consoleError;
    renderer?.dispose();
    target?.destroy();
    gpu?.device.destroy();
  });

  /** Set the piece and trace it, from the start, to `samples`. */
  async function picture(groups: InstanceGroup[], samples = 16): Promise<Pixels> {
    renderer.setQuality('draft');
    renderer.setInstanced(groups);
    renderer.setQuality('traced');
    for (let i = 0; i < 2000 && (renderer.traceSamples < 1 || renderer['baking'] > 0 || renderer['fullBakeDue'] > 0 || renderer['probeDirty']); i++) {
      draw();
      await wait();
    }
    expect(errors).toEqual([]);
    expect(renderer.traceSamples, 'a sample was taken').toBeGreaterThanOrEqual(1);
    const tracer = renderer.pathTracer!;
    tracer.maxSamples = samples;
    tracer.reset();
    for (let i = 0; i < 500 && !tracer.done; i++) draw();
    expect(renderer.traceSamples).toBe(samples);
    const out = await readPixels(gpu, target);
    tracer.maxSamples = 1024;
    return out;
  }

  /** The mean colour at the top of dome `i`. */
  function at(p: Pixels, i: number): [number, number, number] {
    const m = renderer.camera.viewProjection, [x, y] = centreOf(i), z = RADIUS;
    const w = m[3] * x + m[7] * y + m[11] * z + m[15];
    const px = Math.round(((m[0] * x + m[4] * y + m[8] * z + m[12]) / w + 1) / 2 * W);
    const py = Math.round((1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w) / 2 * H);
    return meanIn(p, px - 2, py - 2, px + 3, py + 3);
  }
  const between = (a: number[], b: number[]) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

  let small: Pixels, large: Pixels;

  it('compiles nothing more for a piece that needs no more', async () => {
    small = await picture(together());
    await saveFrame('groups-gathered', small);
    expect(together().length).toBeLessThanOrEqual(256);
    expect(compiles.length).toBe(1);
  });

  it('traces three hundred groups, each with its own metal past the 256th', async () => {
    large = await picture(apart(COUNT));
    await saveFrame('groups-apart', large);
    expect(compiles.length).toBe(2);
    // 270 is gold, and 14, which is what 270 comes to when the index wraps at 256, is black plastic
    expect([metalOf(270), metalOf(270 - 256)]).toEqual(['gold', 'black plastic']);
    const gold = at(large, 270);
    expect(between(gold, at(large, 270 - 256)), 'not the metal 256 before').toBeGreaterThan(60);
    // 0 is gold too, and under the 256th
    expect(between(gold, at(large, 0)), 'gold').toBeLessThan(between(gold, at(large, 14)));
    expect(gold[0], 'gold is warm').toBeGreaterThan(gold[2] + 40);
    // and every one of them is what it is when the same domes are gathered into a few groups
    expect(differing(small, large)).toBe(0);
    expect(errors).toEqual([]);
  });

  it('draws the small piece as it did before the large one', async () => {
    const again = await picture(together());
    expect(differing(small, again)).toBe(0);
    expect(compiles.length).toBe(2);
  });

  it('does not compile again for a piece a little bigger', async () => {
    await picture(apart(400), 1);
    expect(compiles.length).toBe(2);
    expect(errors).toEqual([]);
  });

  it('takes as many as 4,096 and no more, and a small piece after that', async () => {
    const tracer = renderer.pathTracer!;
    const ground = renderer['groundBuffer'], cushion = renderer['cushion'].height.createView();
    const tiny = dome(3, 1);
    const scene = (n: number) => buildScene(Array.from({ length: n }, () => ({ mesh: tiny, matrices: new Float32Array(placed(0)) })));
    tracer.setScene(scene(4096), ground, cushion);
    expect(tracer.compiled, 'not until it has compiled').toBe(false);
    for (let i = 0; i < 2000 && !tracer.compiled; i++) await wait();
    expect(tracer.compiled).toBe(true);
    expect(compiles.length).toBe(3);
    expect(() => tracer.setScene(scene(4097), ground, cushion)).toThrow('the path tracer takes at most 4096 groups, and this piece has 4097');
    expect(tracer.hasScene, 'the piece before is not traced in its place').toBe(false);
    const again = await picture(together());
    expect(differing(small, again)).toBe(0);
    expect(compiles.length).toBe(3);
    await gpu.queue.onSubmittedWorkDone();
    expect(errors).toEqual([]);
    console.log(`the tracer compiled in ${compiles.join(', ')} ms, for tables of 256, 512 and 4096 groups`);
  });
});
