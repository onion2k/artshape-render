import { describe, expect, it } from 'vitest';
import { MeshBuilder, mergeMeshes, type Mesh } from '../../mesh/types';
import { sceneSource, type SceneVariant } from '../shaders';
import {
  PLAIN_VERTEX, RELIEF_LAYERS_MOST, SURFACE_FLOATS, SURFACE_SPLICES, SURFACE_VERTEX, SURFACE_VERTEX_BYTES, checkRelief, checkSurface, packSurface,
  packSurfaceVertices, reliefOf, type GroupSurface,
} from '../surface';
import { SWAY_SPLICES } from '../sway';

/** One triangle, facing up. */
function triangle(): Mesh {
  const b = new MeshBuilder();
  for (const [x, y] of [[0, 0], [1, 0], [0, 1]]) b.vertex(x, y, 0, 0, 0, 1, 0, 0);
  b.triangle(0, 1, 2);
  return b.build();
}

const LADDER: SceneVariant[] = [];
for (const shadows of [true, false]) for (const points of [true, false]) for (const cullLights of [true, false]) LADDER.push({ shadows, points, cullLights });

describe('a group\'s surface', () => {
  it('is packed where the shader reads it, held to its range, and is plain where nothing is said', () => {
    const out = packSurface(new Float32Array(SURFACE_FLOATS), {});
    expect([...out].map((x) => +x.toFixed(3))).toEqual([0, 0, 0.12, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0.4, 0, 0]);
    const full: GroupSurface = {
      metal: 2, coat: 0.5, coatRoughness: 0.25, glow: 3, relief: 2, scale: 0.5, slope: 1.5, cavity: 0.75, lit: 1, space: 'local',
      worn: { colour: [0.25, 0.5, 0.75], metal: 0.5, roughness: 0.25, amount: 1 },
    };
    expect([...packSurface(out, full)]).toEqual([1, 0.5, 0.25, 3, 2, 0.5, 1.5, 0.75, 0.25, 0.5, 0.75, 1, 0.5, 0.25, 1, 1]);
  });

  it('has no slope and no cavity with no relief to have them, whatever it asks', () => {
    const out = packSurface(new Float32Array(SURFACE_FLOATS), { slope: 2, cavity: 1 });
    expect([out[4], out[6], out[7]]).toEqual([0, 0, 0]);
  });

  it('is refused by name with a number that is not one', () => {
    expect(() => checkSurface({ metal: NaN })).toThrow(/metal/);
    expect(() => checkSurface({ glow: -1 })).toThrow(/glow/);
    expect(() => checkSurface({ scale: Infinity })).toThrow(/scale/);
    expect(() => checkSurface({ relief: 1.5 })).toThrow(/relief is a layer/);
    expect(() => checkSurface({ worn: { colour: [0, NaN, 0], amount: 1 } })).toThrow(/worn\.colour\[1\]/);
    expect(() => checkSurface({ worn: { colour: [0, 0, 0], amount: -1 } })).toThrow(/worn\.amount/);
    expect(() => checkSurface({})).not.toThrow();
  });
});

describe('a mesh\'s own surface', () => {
  /** What the vertex stage makes of a vertex's twelve bytes. */
  const read = (bytes: Uint8Array, v: number) => {
    const wide = new Uint16Array(bytes.buffer), h = v * 6, b = v * SURFACE_VERTEX_BYTES + 8;
    return [
      (wide[h] / 65535) * 2, (wide[h + 1] / 65535) * 2, (wide[h + 2] / 65535) * 2, wide[h + 3] / 65535,
      (bytes[b] / 255) * 2 - 1, bytes[b + 1] / 255, (bytes[b + 2] / 255) * 2, bytes[b + 3] / 255,
    ];
  };

  it('comes out of its twelve bytes as it went in, and is held to its range', () => {
    const v = [0.5, 1, 1.5, 0.25, -1, 0.5, 1.5, 1], past = [3, -1, 1, 2, 4, 2, 9, -3];
    const bytes = packSurfaceVertices(new Float32Array([...v, ...past]), 2);
    expect(bytes.byteLength).toBe(2 * SURFACE_VERTEX_BYTES);
    read(bytes, 0).forEach((x, k) => expect(x, `float ${k}`).toBeCloseTo(v[k], 2));
    [2, 0, 1, 1, 1, 1, 2, 0].forEach((x, k) => expect(read(bytes, 1)[k], `float ${k}, held`).toBeCloseTo(x, 2));
  });

  it('is plain at every vertex where a mesh has none', () => {
    const bytes = packSurfaceVertices(undefined, 3);
    for (let v = 0; v < 3; v++) read(bytes, v).forEach((x, k) => expect(x, `vertex ${v}, float ${k}`).toBeCloseTo(PLAIN_VERTEX[k], 2));
  });

  it('is refused where it is not a surface for every vertex, as a mesh cut finer after it was made has', () => {
    expect(() => packSurfaceVertices(new Float32Array(SURFACE_VERTEX * 2), 3)).toThrow(/16 for 3 vertices/);
  });

  it('is carried through a merge, a piece with none being plain, and is on no merge of pieces with none', () => {
    const worn = { ...triangle(), surface: new Float32Array(SURFACE_VERTEX * 3).fill(0.5) };
    const both = mergeMeshes([triangle(), worn, triangle()]).surface!;
    expect(both.length).toBe(9 * SURFACE_VERTEX);
    for (const v of [0, 1, 2, 6, 7, 8]) expect([...both.subarray(v * SURFACE_VERTEX, (v + 1) * SURFACE_VERTEX)], `vertex ${v}`).toEqual([...PLAIN_VERTEX]);
    expect(both.subarray(3 * SURFACE_VERTEX, 6 * SURFACE_VERTEX).every((x) => x === 0.5)).toBe(true);
    expect(mergeMeshes([triangle(), triangle()]).surface).toBeUndefined();
  });
});

describe('a relief', () => {
  it('is level where its height is, and leans away from a rise', () => {
    const flat = reliefOf(4, new Float32Array(16).fill(0.5), 1);
    for (let i = 0; i < 16; i++) expect([...flat.data.subarray(i * 4, i * 4 + 4)]).toEqual([128, 128, 128, 128]);
    // a ridge along y at x = 2: left of it the ground rises to the right, so the normal leans left
    const ridge = new Float32Array(64);
    for (let y = 0; y < 8; y++) ridge[y * 8 + 2] = 1;
    const { data } = reliefOf(8, ridge, 0.1);
    expect(data[1 * 4]).toBeLessThan(118);
    expect(data[3 * 4]).toBeGreaterThan(138);
    expect(data[1 * 4 + 1], 'and not along the ridge').toBe(128);
  });

  it('wraps: a rise at one edge slopes the other', () => {
    const h = new Float32Array(64);
    for (let y = 0; y < 8; y++) h[y * 8] = 1;
    const { data } = reliefOf(8, h, 0.1);
    expect(data[7 * 4]).toBeLessThan(118);
  });

  it('is rough in its hollows unless it is told otherwise', () => {
    const h = new Float32Array(16).fill(0.25);
    expect(reliefOf(4, h, 1).data[3]).toBe(191);
    expect(reliefOf(4, h, 1, new Float32Array(16).fill(1)).data[3]).toBe(255);
  });

  it('is refused by name when it cannot be tiled, or be one array with the rest', () => {
    expect(() => reliefOf(6, new Float32Array(36), 1)).toThrow(/power of two/);
    expect(() => reliefOf(2048, new Float32Array(0), 1)).toThrow(/at most 1024/);
    expect(() => reliefOf(4, new Float32Array(9), 1)).toThrow(/16 heights/);
    const four = reliefOf(4, new Float32Array(16), 1), eight = reliefOf(8, new Float32Array(64), 1);
    expect(checkRelief([four, four])).toBe(4);
    expect(() => checkRelief([])).toThrow(/no layers/);
    expect(() => checkRelief([four, eight])).toThrow(/layer 1 is 8 across/);
    expect(() => checkRelief(new Array(RELIEF_LAYERS_MOST + 1).fill(four))).toThrow(/17 layers/);
    expect(() => checkRelief([{ side: 4, data: new Uint8Array(3) }])).toThrow(/3 bytes/);
  });
});

describe('the surfaced build of the scene shader', () => {
  it('is made at every rung of the ladder, with every piece in it once', () => {
    for (const v of LADDER) {
      const text = sceneSource({ ...v, surfaced: true });
      for (const [name, k] of Object.entries(SURFACE_SPLICES)) expect(text.split(k.to).length - 1, `${name} at ${JSON.stringify(v)}`).toBe(1);
    }
  });

  it('is no other build: none of the surface is in the text of a group that has none', () => {
    for (const v of LADDER) for (const kind of [{}, { patterned: true }, { toon: true }, { flowing: true }, { textured: true }, { carded: true }, { swaying: true }])
      expect(sceneSource({ ...v, ...kind })).not.toMatch(/\bsf[A-Z.]|SURFACED|reliefs/);
  });

  it('is refused in a toon look, and as any other kind of group as well', () => {
    expect(() => sceneSource({ surfaced: true, toon: true })).toThrow(/toon/);
    for (const kind of ['patterned', 'flowing', 'textured', 'carded'] as const) expect(() => sceneSource({ surfaced: true, [kind]: true }), kind).toThrow(/surfaced/);
  });

  it('may sway as well: the whole of both, the wind in a third bind group since the second is the surface\'s', () => {
    for (const v of LADDER) {
      const text = sceneSource({ ...v, surfaced: true, swaying: true });
      for (const [name, k] of Object.entries(SURFACE_SPLICES)) expect(text.split(k.to).length - 1, `${name} at ${JSON.stringify(v)}`).toBe(1);
      expect(text).toContain(SWAY_SPLICES.scene.to);
      const bound = [...text.matchAll(/@group\((\d)\) @binding\((\d+)\)/g)].map((m) => `${m[1]}.${m[2]}`);
      expect(new Set(bound).size, 'nothing bound where something else is').toBe(bound.length);
      expect(text).toContain('@group(2) @binding(0) var<uniform> swayWind');
      expect(text).toContain('@group(2) @binding(1) var<uniform> swayGroup');
    }
    // a group that only sways has its wind where it was
    expect(sceneSource({ swaying: true })).toContain('@group(1) @binding(0) var<uniform> swayWind');
  });

  it('hands no more from vertex to fragment than every device allows, which is sixteen', () => {
    const struct = /struct VsOut \{([\s\S]*?)\n\};/.exec(sceneSource({ surfaced: true }))![1];
    const at = [...struct.matchAll(/@location\((\d+)\)/g)].map((m) => +m[1]);
    expect(new Set(at).size, 'each its own').toBe(at.length);
    expect(Math.max(...at)).toBeLessThan(16);
  });
});
