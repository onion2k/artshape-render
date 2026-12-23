/**
 * The scenes the perf gate times and the goldens draw: the standard scene, the shore and the painted standard. They are
 * here and not in `perf.gpu.test.ts` so that a test which imports them does not register the perf suite in its own file.
 */
import { MeshBuilder, type Mesh } from '../../mesh/types';
import { painted, split } from '../../mesh/paint';
import { boulder } from '../../parts/lowpoly';
import type { GameGroup, Span } from '../renderer';
import { reliefOf, type GroupSurface, type Relief } from '../surface';

/** A flat square of `size`, facing up. */
function plane(size: number): Mesh {
  const b = new MeshBuilder();
  const s = size / 2;
  b.vertex(-s, -s, 0, 0, 0, 1, 0, 0);
  b.vertex(s, -s, 0, 0, 0, 1, 1, 0);
  b.vertex(s, s, 0, 0, 0, 1, 1, 1);
  b.vertex(-s, s, 0, 0, 0, 1, 0, 1);
  b.quad(0, 1, 2, 3);
  return b.build();
}

/** A unit box standing on its base, each face its own four corners. */
function box(): Mesh {
  const b = new MeshBuilder();
  const faces: [number[], number[], number[]][] = [
    [[1, 0, 0], [0, 1, 0], [0, 0, 1]], [[-1, 0, 0], [0, -1, 0], [0, 0, 1]],
    [[0, 1, 0], [-1, 0, 0], [0, 0, 1]], [[0, -1, 0], [1, 0, 0], [0, 0, 1]],
    [[0, 0, 1], [1, 0, 0], [0, 1, 0]], [[0, 0, -1], [-1, 0, 0], [0, 1, 0]],
  ];
  for (const [n, u, v] of faces) {
    const base = b.vertexCount;
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      const p = [0, 1, 2].map((k) => (n[k] + su * u[k] + sv * v[k]) / 2 + (k === 2 ? 0.5 : 0));
      b.vertex(p[0], p[1], p[2], n[0], n[1], n[2], 0, 0);
    }
    b.quad(base, base + 1, base + 2, base + 3);
  }
  return b.build();
}

/**
 * The standard scene: a ground eighty units across with a grid of four
 * hundred boxes on it, in ooergolf's look (toon, a straight tone, daylight,
 * a sun shadow, occlusion and a thin haze) and from its home view. It holds
 * the game path as a whole, for every game on it, and is what a feature's
 * own scene is measured over.
 */
export function standardScene(): GameGroup[] {
  const boxes = new Float32Array(400 * 16);
  for (let i = 0; i < 400; i++) {
    const x = (i % 20) * 4 - 38, y = Math.floor(i / 20) * 4 - 38;
    boxes.set([1.2, 0, 0, 0, 0, 1.2, 0, 0, 0, 0, 1.6, 0, x, y, 0, 1], i * 16);
  }
  return [
    { mesh: plane(600), matrices: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), albedo: [0.1, 0.42, 0.08], roughness: 0.85 },
    { mesh: box(), matrices: boxes, albedo: [0.58, 0.3, 0.13], roughness: 0.55 },
  ];
}

/**
 * The shore: two hundred boulders (`boulder(1, { seed, rings: 5, segments: 8 })` at seeds one to two hundred, scaled two
 * to six by seed) scattered over the standard ground in a square sixty units across by a hash of their seed, each its own
 * group, with the standard ground under them and nothing else. Painted, each carries the ridge choice at a budget of
 * three; plain, each is the same mesh cut apart and unpainted, so the paint's own cost is the pair's difference.
 */
export function shoreScene(paint: boolean): GameGroup[] {
  const hash = (n: number) => { let h = Math.imul(n + 1, 374761393); h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967296; };
  const groups: GameGroup[] = [standardScene()[0]];
  for (let seed = 1; seed <= 200; seed++) {
    const scale = 2 + (4 * (seed - 1)) / 199;
    const x = (hash(seed * 4 + 1) - 0.5) * 60, y = (hash(seed * 4 + 2) - 0.5) * 60, turn = hash(seed * 4 + 3) * Math.PI * 2;
    const [c, n] = [Math.cos(turn) * scale, Math.sin(turn) * scale];
    const mesh = split(boulder(1, { seed, rings: 5, segments: 8 }).parts[0].mesh);
    groups.push({
      mesh: paint ? painted(mesh, { choice: 'ridge', ridge: { budget: 3, spacing: 0.4 } }) : mesh,
      matrices: new Float32Array([c, n, 0, 0, -n, c, 0, 0, 0, 0, scale, 0, x, y, 0, 1]),
      albedo: [0.13, 0.12, 0.11], roughness: 0.9,
    });
  }
  return groups;
}

/** The standard scene with its boxes' meshes cut apart and painted by the gate's choice, the default set, and the ground plain. */
export function paintedStandard(): GameGroup[] {
  const [ground, boxes] = standardScene();
  return [ground, { ...boxes, mesh: painted(split(boxes.mesh), { choice: 'gate' }) }];
}

/**
 * The standard scene with its four hundred boxes standing as trees do: tall (a unit box scaled one and a fifth by one
 * and a fifth by three), and, if `swaying`, each bent by the wind in the group's `sway` (a quarter of the box's own
 * height at the top, nothing in the lower tenth), through the swaying builds in the colour pass, the sun's map and the
 * occlusion's prepass. The ground is the standard one. With `swaying` false it is the same scene with no `sway`, the
 * pair's difference being what the sway costs.
 */
export function swayStandard(swaying: boolean): GameGroup[] {
  const [ground] = standardScene();
  const trees = new Float32Array(400 * 16);
  for (let i = 0; i < 400; i++) {
    const x = (i % 20) * 4 - 38, y = Math.floor(i / 20) * 4 - 38;
    trees.set([1.2, 0, 0, 0, 0, 1.2, 0, 0, 0, 0, 3, 0, x, y, 0, 1], i * 16);
  }
  return [ground, { mesh: standardScene()[1].mesh, matrices: trees, albedo: [0.12, 0.38, 0.1], roughness: 0.8, ...(swaying ? { sway: { strength: 0.25, from: 0.1, height: 1 } } : {}) }];
}

/**
 * The standard scene with its four hundred boxes made surfaces, half a painted metal worn at its edges and half a bare
 * one, and its ground a rock, each wearing a relief and lit by what reaches it; or, with `surfaced` false, the same
 * three groups with none, so that the pair's difference is what the material costs. It is for a physically based look.
 */
export function surfacedStandard(surfaced: boolean): GameGroup[] {
  const [ground, boxes] = standardScene();
  const made = (g: GameGroup, surface: GroupSurface): GameGroup => (surfaced ? { ...g, surface } : g);
  const half = (from: number): GameGroup => ({ ...boxes, matrices: boxes.matrices.slice(from * 16, (from + 200) * 16), count: 200, roughness: 0.4 });
  return [
    made(ground, { relief: 1, scale: 0.2, slope: 1, cavity: 0.6, lit: 1 }),
    made(half(0), { coat: 0.8, relief: 2, scale: 0.5, slope: 0.4, lit: 1, space: 'local', worn: { colour: [0.6, 0.6, 0.62], amount: 1 } }),
    made(half(200), { metal: 1, relief: 2, scale: 0.5, slope: 0.4, lit: 1, space: 'local' }),
  ];
}

/** Two reliefs for them, 256 across: soft lumps, and lines one way. */
export function standardReliefs(): Relief[] {
  const side = 256, turn = (Math.PI * 2) / side;
  const relief = (f: (x: number, y: number) => number) => reliefOf(side, Float32Array.from({ length: side * side }, (_, i) => f(i % side, Math.floor(i / side))), 0.02);
  return [
    relief((x, y) => 0.5 + 0.25 * Math.sin(x * turn * 5) * Math.sin(y * turn * 7) + 0.2 * Math.sin((x + y) * turn * 23)),
    relief((x) => 0.5 + 0.3 * Math.sin(x * turn * 40)),
  ];
}

/**
 * The standard scene handed over in spans (`GameGroup.spans`): its ground cut into sixty-four squares of seventy-five
 * units, two triangles each, a span a square, and its four hundred boxes sorted into sixteen squares of five by five, a
 * span a square of placements. From the home view every box is in every pass, and only ground squares are left out, two
 * triangles each, so the scene is what spans cost where they save next to nothing: the test of eighty boxes a pass, and
 * the draws the ground breaks into.
 */
export function spannedStandard(): GameGroup[] {
  const [ground, boxes] = standardScene();
  const floor = new MeshBuilder();
  const squares: Span[] = [];
  for (let j = 0; j < 8; j++)
    for (let i = 0; i < 8; i++) {
      const x0 = -300 + i * 75, y0 = -300 + j * 75, base = floor.vertexCount;
      floor.vertex(x0, y0, 0, 0, 0, 1, 0, 0);
      floor.vertex(x0 + 75, y0, 0, 0, 0, 1, 1, 0);
      floor.vertex(x0 + 75, y0 + 75, 0, 0, 0, 1, 1, 1);
      floor.vertex(x0, y0 + 75, 0, 0, 0, 1, 0, 1);
      floor.quad(base, base + 1, base + 2, base + 3);
      squares.push({ first: squares.length * 2, count: 2, box: { min: [x0, y0, 0], max: [x0 + 75, y0 + 75, 0] } });
    }
  const matrices = new Float32Array(400 * 16);
  const blocks: Span[] = [];
  for (let b = 0; b < 16; b++) {
    for (let k = 0; k < 25; k++) {
      const i = (b % 4) * 5 + (k % 5), j = Math.floor(b / 4) * 5 + Math.floor(k / 5), from = (j * 20 + i) * 16;
      matrices.set(boxes.matrices.subarray(from, from + 16), (b * 25 + k) * 16);
    }
    // the first and last boxes of the square, each 1.2 across and 1.6 tall about its place
    const x = (b % 4) * 20 - 38, y = Math.floor(b / 4) * 20 - 38;
    blocks.push({ first: b * 25, count: 25, box: { min: [x - 0.6, y - 0.6, 0], max: [x + 16.6, y + 16.6, 1.6] } });
  }
  return [
    { ...ground, mesh: floor.build(), spans: { of: 'triangles', list: squares } },
    { ...boxes, matrices, spans: { of: 'placements', list: blocks } },
  ];
}
