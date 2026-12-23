/**
 * A made surface: what a group is made of, past one colour and one roughness.
 *
 * The scene shader's own material takes the same share of light as a colour whatever the thing is, which is right for
 * plastic toys and wrong for gold beside paint beside rock. A group with a `surface` is drawn through a build that
 * tells them apart: a metal has no matte light and reflects in its own colour, anything else reflects a little white
 * and is matte in its colour; a coat of lacquer lies over either; an edge can be worn through to what is under the
 * paint; and a relief, a tiling texture of a slope, a height and a roughness, is laid on from three sides so that no
 * mesh has to be unwrapped for it.
 *
 * What differs over one mesh rides on its vertices (`Mesh.surface`, `SURFACE_VERTEX` floats each, packed small on the
 * way to the GPU); what is the same all over a group is its `GroupSurface`. This file holds what is only the surface's:
 * the packing, the refusals by name, the making of a relief from a height, and the WGSL spliced into the scene shader
 * for the surfaced build alone. Every other build is the text it was, to the byte, and a game that never hands over a
 * surface compiles none of it.
 */

import { LIGHT_GRID_WGSL } from './lightgrid';
import { PLAIN_VERTEX, SURFACE_VERTEX } from '../mesh/types';

export { PLAIN_VERTEX, SURFACE_VERTEX };
/** Bytes a vertex once packed: four of sixteen bits, then four of eight. */
export const SURFACE_VERTEX_BYTES = 12;

/** What is the same all over a group. Everything is nought, or none, when left out. */
export interface GroupSurface {
  /** How much of it is metal, 0 to 1. */
  metal?: number;
  /** How strong the clear coat over it is, 0 to 1, and how rough the coat (0.12). */
  coat?: number;
  coatRoughness?: number;
  /** Light it gives out of itself, as a multiple of its colour, where its vertices say so. */
  glow?: number;
  /** Which relief it wears, counted from one; nought for none. */
  relief?: number;
  /** How many times the relief tiles across a unit of the world, how strong its slope is, and how far its height darkens a hollow and its roughness shows. */
  scale?: number;
  slope?: number;
  cavity?: number;
  /**
   * How far what is reflected is lit by what reaches the place, 0 to 1. At nought the environment is as bright on it in
   * the dark as under a lamp, as it is for everything else; at one it is the lamps' own light that it is seen by, so a
   * metal in a black cave is black, and shines as something bright comes near it.
   */
  lit?: number;
  /** Whether the relief is fixed to the thing (`'local'`, for what moves) or to the world, so what abuts is one field. World when left out. */
  space?: 'world' | 'local';
  /** What is under the finish where it is worn: its colour, how much of that is metal, its roughness, and how far the wear goes (0 none, 1 every edge). */
  worn?: { colour: [number, number, number]; metal?: number; roughness?: number; amount: number };
}

/** Floats of a group's uniform. */
export const SURFACE_FLOATS = 16;
export const COAT_ROUGHNESS = 0.12;
/** The most layers of relief, and the largest side of one in texels. */
export const RELIEF_LAYERS_MOST = 16;
export const RELIEF_SIDE_MOST = 1024;

const share = (x: number | undefined, fallback = 0) => Math.min(1, Math.max(0, x ?? fallback));

/** Refuses, by name, a surface with a number that is not one. */
export function checkSurface(s: GroupSurface): void {
  const each: [string, number | undefined][] = [
    ['metal', s.metal], ['coat', s.coat], ['coatRoughness', s.coatRoughness], ['glow', s.glow], ['relief', s.relief], ['scale', s.scale],
    ['slope', s.slope], ['cavity', s.cavity], ['lit', s.lit], ['worn.amount', s.worn?.amount], ['worn.metal', s.worn?.metal], ['worn.roughness', s.worn?.roughness],
    ...(s.worn?.colour ?? []).map((c, i): [string, number] => [`worn.colour[${i}]`, c]),
  ];
  for (const [name, x] of each) if (x !== undefined && !(Number.isFinite(x) && x >= 0)) throw new Error(`a surface's ${name} is a number and not under nought, and this one is ${x}`);
  if (s.relief !== undefined && !Number.isInteger(s.relief)) throw new Error(`a surface's relief is a layer counted from one, and this one is ${s.relief}`);
}

/** A group's surface as its uniform reads it. */
export function packSurface(out: Float32Array, s: GroupSurface): Float32Array {
  const worn = s.worn;
  out.set([
    share(s.metal), share(s.coat), share(s.coatRoughness, COAT_ROUGHNESS), s.glow ?? 0,
    s.relief ?? 0, s.scale ?? 1, s.relief ? (s.slope ?? 1) : 0, s.relief ? (s.cavity ?? 0.5) : 0,
    ...(worn?.colour ?? [0, 0, 0]), share(worn?.amount),
    share(worn?.metal, 1), share(worn?.roughness, 0.4), s.space === 'local' ? 1 : 0, share(s.lit),
  ]);
  return out;
}

/**
 * A mesh's surface floats packed for its vertex buffer, twelve bytes a vertex: the tint halved and the openness in
 * sixteen bits each, then the wear, the metal, the roughness and the glow in eight. With none, every vertex is plain.
 */
export function packSurfaceVertices(surface: Float32Array | undefined, vertices: number): Uint8Array<ArrayBuffer> {
  if (surface && surface.length !== vertices * SURFACE_VERTEX)
    throw new Error(`a surfaced mesh carries ${SURFACE_VERTEX} floats of surface a vertex, and this one has ${surface.length} for ${vertices} vertices`);
  const bytes = new Uint8Array(vertices * SURFACE_VERTEX_BYTES);
  const wide = new Uint16Array(bytes.buffer);
  const w16 = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 65535);
  const w8 = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 255);
  for (let v = 0; v < vertices; v++) {
    const o = v * SURFACE_VERTEX;
    const at = (k: number) => (surface ? surface[o + k] : PLAIN_VERTEX[k]);
    const h = v * 6, b = v * SURFACE_VERTEX_BYTES + 8;
    wide[h] = w16(at(0) / 2); wide[h + 1] = w16(at(1) / 2); wide[h + 2] = w16(at(2) / 2); wide[h + 3] = w16(at(3));
    bytes[b] = w8(at(4) * 0.5 + 0.5); bytes[b + 1] = w8(at(5)); bytes[b + 2] = w8(at(6) / 2); bytes[b + 3] = w8(at(7));
  }
  return bytes;
}

/** One layer of relief: `side` texels square, four bytes each. */
export interface Relief {
  side: number;
  data: Uint8Array<ArrayBuffer>;
}

/**
 * A relief made from a height, `side` square and wrapping at its edges: the slope across x and y in the first two
 * bytes, about their middle; the height in the third; and the roughness in the last, about its middle, where nothing
 * is said of it the height's own (a hollow rougher than a rise). `depth` is how tall a height of one stands against
 * the width of the whole tile, which is what makes a slope of it.
 */
export function reliefOf(side: number, height: Float32Array, depth: number, rough?: Float32Array): Relief {
  if (side < 1 || (side & (side - 1)) !== 0 || side > RELIEF_SIDE_MOST) throw new Error(`a relief is a power of two across and at most ${RELIEF_SIDE_MOST}, and this one is ${side}`);
  if (height.length !== side * side) throw new Error(`a relief ${side} across wants ${side * side} heights, and was given ${height.length}`);
  const data = new Uint8Array(side * side * 4);
  const m = side - 1, rise = (depth * side) / 2;
  const byte = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 255);
  for (let y = 0; y < side; y++) {
    const row = y * side, above = ((y + 1) & m) * side, below = ((y - 1) & m) * side;
    for (let x = 0; x < side; x++) {
      // the slope over two texels, as a rise over a run in widths of the tile
      const dx = (height[row + ((x + 1) & m)] - height[row + ((x - 1) & m)]) * rise, dy = (height[above + x] - height[below + x]) * rise;
      // a root and not `Math.hypot`, which is many times slower, and there are millions of these
      const l = Math.sqrt(dx * dx + dy * dy + 1);
      const o = (row + x) * 4, h = height[row + x];
      data[o] = byte((-dx / l) * 0.5 + 0.5); data[o + 1] = byte((-dy / l) * 0.5 + 0.5);
      data[o + 2] = byte(h); data[o + 3] = byte(rough ? rough[row + x] : 1 - h);
    }
  }
  return { side, data };
}

/** Refuses, by name, reliefs that cannot be one array. Returns the side. */
export function checkRelief(layers: readonly Relief[]): number {
  if (!layers.length) throw new Error('setRelief: no layers; pass null to take the relief away');
  if (layers.length > RELIEF_LAYERS_MOST) throw new Error(`setRelief: ${layers.length} layers, and at most ${RELIEF_LAYERS_MOST} are allowed`);
  const side = layers[0].side;
  layers.forEach((l, i) => {
    if (l.side !== side) throw new Error(`setRelief: layer ${i} is ${l.side} across and layer 0 is ${side}, and every layer must be the same size`);
    if (l.data.length !== side * side * 4) throw new Error(`setRelief: layer ${i} has ${l.data.length} bytes for a side of ${side}`);
  });
  return side;
}

/** The uniforms and the textures, in a bind group of their own (the painted and the swaying builds have a group one too, and no group is both). */
const SURFACE_BINDINGS = `
struct Surface {
  metal: f32, coat: f32, coatRough: f32, glow: f32,
  // the relief: its layer counted from one, its tiles to a unit, how strong its slope is and how far its height and roughness show
  relief: vec4f,
  // what is under the finish: its colour, and how far the wear goes
  worn: vec4f,
  wornMetal: f32, wornRough: f32, isLocal: f32, lit: f32,
};
// what every surface is held to: x, whether reliefs are read at all, which is the ladder's to say
struct SurfaceRungs { relief: f32, a: f32, b: f32, c: f32 };
@group(1) @binding(0) var<uniform> sf: Surface;
@group(1) @binding(1) var reliefs: texture_2d_array<f32>;
@group(1) @binding(2) var reliefSampler: sampler;
@group(1) @binding(3) var<uniform> sfRungs: SurfaceRungs;
// which of the lights reach where (lightgrid.ts)
@group(1) @binding(4) var<storage, read> lightGrid: array<u32>;
`;

/**
 * The relief from three sides: a sample across each axis, weighed by how far the surface faces it, each one's slope
 * added to the normal along its own two axes. The derivatives are the caller's place's own, and the call is under a
 * uniform, so it is in uniform control flow.
 */
const SURFACE_WGSL = `
struct Relieved { n: vec3f, height: f32, rough: f32 };
fn relieved(p: vec3f, n: vec3f, layer: i32, slope: f32) -> Relieved {
  let q = n * n;
  let w = q * q / max(dot(q, q), 1e-5);
  let sx = textureSample(reliefs, reliefSampler, p.yz, layer);
  let sy = textureSample(reliefs, reliefSampler, p.zx, layer);
  let sz = textureSample(reliefs, reliefSampler, p.xy, layer);
  let tx = (sx.xy * 2.0 - 1.0) * w.x;
  let ty = (sy.xy * 2.0 - 1.0) * w.y;
  let tz = (sz.xy * 2.0 - 1.0) * w.z;
  let push = vec3f(ty.y + tz.x, tx.x + tz.y, tx.y + ty.x);
  let s = sx.zw * w.x + sy.zw * w.y + sz.zw * w.z;
  return Relieved(normalize(n + push * slope), s.x, s.y);
}
/** The coat's highlight: GGX with the coat's own narrow lobe, over a Fresnel that is four hundredths face on. */
fn coatSpec(n: vec3f, v: vec3f, l: vec3f, ndv: f32) -> f32 {
  let a = sf.coatRough * sf.coatRough;
  return ggx(n, v, l, ndv, a * a, a * 0.5) * fresnel(vec3f(0.04), max(dot(normalize(l + v), v), 0.0)).x;
}
`;

/** The scene shader's pieces, as the surfaced build changes them: each a place, and what is put there. */
export const SURFACE_SPLICES = {
  bindings: {
    from: '@group(0) @binding(9) var occlusionMap: texture_2d<f32>;\n',
    to: `@group(0) @binding(9) var occlusionMap: texture_2d<f32>;\n${SURFACE_BINDINGS}`,
  },
  struct: {
    from: '  @location(6) @interpolate(flat) second: vec3f,\n',
    to: `  @location(6) @interpolate(flat) second: vec3f,
  @location(7) sfTint: vec4f,
  @location(8) sfMore: vec4f,
  @location(9) sfNormal: vec3f,
  // the thing's own x and y in the world, for a relief that turns with it
  @location(10) @interpolate(flat) sfX: vec3f,
  @location(11) @interpolate(flat) sfY: vec3f,
`,
  },
  input: {
    from: '  @location(9) pattern: vec4f, @location(10) second: vec4f,\n',
    to: `  @location(9) pattern: vec4f, @location(10) second: vec4f,
  // the mesh's own: its tint halved and how open it is; its wear about a half, its metal, its roughness halved and its glow
  @location(3) sfTint: vec4f, @location(12) sfMore: vec4f,
`,
  },
  /** The normal put through the matrix's inverse transpose, so a thing stretched one way is lit as the shape it is; and the vertex's own handed on. */
  vertex: {
    from: '  out.second = second.rgb;\n',
    to: `  out.second = second.rgb;
  out.normal = m0.xyz * (normal.x / dot(m0.xyz, m0.xyz)) + m1.xyz * (normal.y / dot(m1.xyz, m1.xyz)) + m2.xyz * (normal.z / dot(m2.xyz, m2.xyz));
  out.sfTint = vec4f(sfTint.rgb * 2.0, sfTint.a);
  out.sfMore = vec4f(sfMore.x * 2.0 - 1.0, sfMore.y, sfMore.z * 2.0, sfMore.w);
  out.sfNormal = normal;
  out.sfX = normalize(m0.xyz);
  out.sfY = normalize(m1.xyz);
`,
  },
  /** The relief, first, since it takes derivatives: read where the thing is in its own space or the world's, and the normal turned by it. */
  normal: {
    from: '  let n = normalize(in.normal);\n',
    to: `  let sfFlat = normalize(in.normal);
  var sfN = sfFlat;
  var sfHeight = 0.5;
  var sfGrain = 0.5;
  if (sf.relief.x > 0.5 && sfRungs.relief > 0.5) {
    let own = sf.isLocal > 0.5;
    let layer = clamp(i32(sf.relief.x + 0.5) - 1, 0, i32(textureNumLayers(reliefs)) - 1);
    let got = relieved(select(in.world, in.local, own) * sf.relief.y, select(sfFlat, normalize(in.sfNormal), own), layer, sf.relief.z);
    sfN = select(got.n, normalize(in.sfX * got.n.x + in.sfY * got.n.y + cross(in.sfX, in.sfY) * got.n.z), own);
    sfHeight = got.height;
    sfGrain = got.rough;
  }
  let n = sfN;
`,
  },
  /**
   * The roughness: the placement's, by the vertex's factor and the relief's grain, the worn metal's where the finish
   * is through, and then widened by how fast the normal turns across a pixel (Tokuyoshi and Kaplanyan), so that a
   * coin a few pixels across shines steadily and does not spark.
   */
  rough: {
    from: '  let rough = clamp(in.roughness, 0.03, 1.0);\n',
    to: `  // an edge is worn first where the relief stands proud, so the finish goes in chips and not in a stripe
  let sfThrough = sf.worn.a * smoothstep(0.35, 0.75, in.sfMore.x + (sfHeight - 0.5) * 0.9);
  let sfDx = dpdx(n);
  let sfDy = dpdy(n);
  let sfSpread = min(0.5 * (dot(sfDx, sfDx) + dot(sfDy, sfDy)), 0.18);
  let sfRough = clamp(mix(in.roughness * in.sfMore.z * (1.0 + (sfGrain - 0.5) * sf.relief.w), sf.wornRough, sfThrough), 0.05, 1.0);
  let rough = sqrt(sqrt(clamp(sfRough * sfRough * sfRough * sfRough + sfSpread, 0.0, 1.0)));
`,
  },
  /** The colour, split into what it reflects and what it is matte in. */
  albedo: {
    from: '  var f0 = in.albedo;\n',
    to: `  let sfGrime = 1.0 - 0.45 * clamp(-in.sfMore.x, 0.0, 1.0);
  let sfHollow = mix(1.0, 0.45 + 1.1 * sfHeight, sf.relief.w);
  let sfColour = mix(in.albedo * in.sfTint.rgb * sfGrime * sfHollow, sf.worn.rgb, sfThrough);
  let sfMetal = mix(clamp(sf.metal + in.sfMore.y, 0.0, 1.0), sf.wornMetal, sfThrough);
  let sfMatte = sfColour * (1.0 - sfMetal);
  let sfCoat = sf.coat * (1.0 - sfThrough);
  var f0 = mix(vec3f(0.04), sfColour, sfMetal);
  // all the light that comes to the place, whichever way it is turned, for what it reflects to be seen by
  var sfAll = vec3f(0.0);
`,
  },
  sun: {
    from: '  var colour = (sunSpec + f0 * DIFFUSE) * frame.sunColour * ndl * lit;\n',
    to: '  var colour = (sunSpec + sfMatte * DIFFUSE + vec3f(sfCoat * coatSpec(sfFlat, v, l, ndv))) * frame.sunColour * ndl * lit;\n',
  },
  /** The lights the grid has for the place, in the list's order, in place of every light there is. A grid is not emptied when the last light goes, so the count is asked first. */
  round: {
    from: '    for (var i = 0u; i < count; i++) {\n      let p = points[i];\n',
    to: `    var sfAsk = vec2u(0u, count);
    if (CULL_BY_RADIUS && count > 0u) { sfAsk = lightsReaching(in.world); }
    for (var j = sfAsk.x; j < sfAsk.y; j++) {
      var i = j;
      if (CULL_BY_RADIUS) { i = lightGrid[j]; }
      let p = points[i];
`,
  },
  /** What a lamp brings to the place, counted before a surface turned from it is passed over. */
  gather: {
    from: '      let pndl = max(dot(n, pl), 0.0);\n',
    to: `      let pndl = max(dot(n, pl), 0.0);
      if (sf.lit > 0.0) {
        let sfReach = clamp(1.0 - d2 / (p.radius * p.radius), 0.0, 1.0);
        let sfHalf = max(frame.falloffHalf, 1e-6);
        sfAll += p.colour * p.intensity * (0.55 + 0.45 * dot(n, pl)) * sfReach * sfReach / (1.0 + d2 / (sfHalf * sfHalf)) * smoothstep(p.cosOuter, p.cosInner, dot(-pl, p.direction));
      }
`,
  },
  points: {
    from: '      colour += (spec + f0 * DIFFUSE) * p.colour * p.intensity * pndl * atten * cone * plit;\n',
    to: `      var sfSum = spec + sfMatte * DIFFUSE;
      if (sfCoat > 0.0) {
        sfSum += vec3f(sfCoat * coatSpec(sfFlat, v, pl, ndv));
      }
      colour += sfSum * p.colour * p.intensity * pndl * atten * cone * plit;
`,
  },
  /** A crease the mesh knows of takes some of the lamps' light, as well as the sky's below. */
  shut: {
    from: '  colour *= mix(1.0, occluded, frame.occlusion.x);\n',
    to: '  colour *= mix(1.0, occluded, frame.occlusion.x) * mix(0.35, 1.0, in.sfTint.a);\n',
  },
  /** The world around it: the reflection, tinted by a metal; the matte light from all round; and the coat's own sharp reflection. */
  sky: {
    from: '    colour += pre * (f0 * ab.x + ab.y) * frame.ambient * occluded;\n',
    to: `    // held as an eye holds it: what stands in a lamp's full glare reflects a bright world and not a white one
    let sfCame = sfAll + frame.sunColour;
    let sfSeen = sfCame / (1.0 + max(sfCame.r, max(sfCame.g, sfCame.b)) * 0.45);
    let sfOpen = frame.ambient * occluded * in.sfTint.a * mix(vec3f(1.0), sfSeen, sf.lit);
    let sfRound = textureSampleLevel(envSpecular, samp, n, frame.maxLod).rgb;
    colour += (pre * (f0 * ab.x + ab.y) + sfMatte * sfRound) * sfOpen;
    if (sfCoat > 0.0) {
      let sfSheen = textureSampleLevel(envSpecular, samp, reflect(-v, sfFlat), sf.coatRough * frame.maxLod).rgb;
      colour += sfSheen * fresnel(vec3f(0.04), max(dot(sfFlat, v), 0.0)).x * sfCoat * sfOpen;
    }
`,
  },
  glow: {
    from: '  return vec4f(finite(colour * frame.exposure), 1.0);\n}\n',
    to: '  colour += sfColour * sf.glow * in.sfMore.w;\n  return vec4f(finite(colour * frame.exposure), 1.0);\n}\n',
  },
} as const;

/** What the surfaced build's fragment stage calls, after the scene's own material. */
export const SURFACE_MATERIAL_WGSL = SURFACE_WGSL + LIGHT_GRID_WGSL;
