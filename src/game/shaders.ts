/**
 * The game path's shaders.
 *
 * Nothing here is shared with `render/shaders.ts`, and that is the finding a
 * spike was built to establish rather than a preference. Measured on a
 * screen the material fills, the still-life shader costs about 11 ms a
 * megapixel — a 1080p frame of it is 22 ms, over a 60 fps budget on a
 * desktop GPU with nothing moving. Three quarters of that is two features a
 * game does not want: the table reflected in every glossy face, and a soft
 * shadow filtered over thirty-six taps. What is left after them, 2.7 ms/Mpx,
 * is still a hundred times what the shading below costs.
 *
 * So: one material model, one directional light, one prefiltered
 * environment tap, and a loop over point lights that cast nothing. A frame
 * of it at 1080p was under a tenth of a millisecond.
 *
 * Everything the ladder can give up is a module constant rather than a
 * uniform, because a branch the compiler cannot fold leaves the code
 * resident and residency is most of what a shader costs here: gating the
 * still-life renderer's table reflection behind a uniform saved nothing at
 * all, where compiling it out saved five milliseconds a megapixel.
 */

import { FOG_PHASE_WGSL, FOG_STRUCT_WGSL } from './fog';
import { COURSE_SPLICES, FLOW_SPLICES, FLOW_WGSL, spliced } from './flow';
import { TEXTURE_SPLICES } from './texture';
import { SURFACE_MATERIAL_WGSL, SURFACE_SPLICES } from './surface';
import { PAINT_UNIFORM_WGSL, PAINT_WGSL } from './paint';
import { CARD_COVERAGE_SPLICES, CARD_SPLICES, DEPTH_CUT_SPLICES } from './cards';
import { CLEAR_FRAGMENT, CLEAR_STRUCT_SPLICE, CLEAR_VERTEX_SPLICES } from './clear';
import { SOFT_TONE_WGSL, TOON_MID, TOON_RAMP_WGSL, TOON_SHADE, TOON_SUN } from './toon';
import { DITHER_WGSL } from './dither';
import { FOCUS_WGSL } from './focus';
import { GRASS_HASH_WGSL, GROUND_NOISE_WGSL } from './grass';
import { SWAY_BINDINGS_THIRD_WGSL, SWAY_BINDINGS_WGSL, SWAY_SPLICES, SWAY_WGSL } from './sway';

/** What a permutation of the scene shader may leave out. */
export interface SceneVariant {
  /**
   * Whether a point light beyond its radius is skipped after one distance
   * test. Exact — a light is faded to nothing at its radius, so the culled
   * and uncelled images are identical — and worth up to 2.8×. There is no
   * reason to turn it off outside a measurement.
   */
  cullLights?: boolean;
  /** Whether point lights are evaluated at all. The ladder's cheapest deep cut. */
  points?: boolean;
  /**
   * Whether the sun and the shadowed spotlights read their maps. Off, the
   * lookups compile out and the maps are never rendered; the sun still has
   * its diffuse term either way.
   */
  shadows?: boolean;
  /**
   * Whether the pattern code is built in: a placement's pattern — its kind,
   * scale and seed, and a second colour — mixed into its albedo, from where
   * the fragment is on the thing itself, so a pattern turns with what it is
   * on. A group with no patterns draws through a build without it, so the
   * field noise it costs is paid only where a pattern is.
   */
  patterned?: boolean;
  /**
   * Whether the painted edge is built in: the mesh's measures (`mesh/paint.ts`, five vec4s a vertex) turned into a
   * stroke of pale paint along its chosen ridges, mixed into the albedo before the light, with the knobs read from a
   * uniform in a bind group of its own (`paint.ts`). Toon only: the experiments were all toon, and it throws with
   * `toon` off. A group with no paint draws through a build without it, so the stroke's cost is paid only where it is.
   */
  painted?: boolean;
  /**
   * Whether it is the build that draws the mirror of clear water's scene (`ClearWater.mirrorScene`): the frame
   * uniform it is given has the view turned over in the water's plane, and the plane's height in `spare1`, under which
   * a fragment is thrown away, since what is under the water is not in its mirror. A build of its own over any other
   * build, so every build that is not asked for it is the text it was, to the byte.
   */
  mirrored?: boolean;
  /**
   * Whether it is shaded as a cartoon is rather than as a real surface:
   * the sun in a few flat bands at the surface's own colour, the sky's light
   * tinted by the colour rather than added grey over it, and a hard small
   * highlight. For a bright, flat, saturated world; a look chooses it.
   */
  toon?: boolean;
  /**
   * Whether the toy finish's highlight, sheen and tinted occlusion are left
   * out, for what is matte and drawn by the million: grass. The highlight
   * and the sheen are nought on anything as rough as a blade anyway, and the
   * tint only greyed the blades at a rail's foot a little less in one picture
   * of ooergolf's rough, where the three, compiled into every blade whether
   * asked for or not, cost a quarter of a millisecond of a two-and-a-half
   * millisecond frame. The toy's smooth light
   * stays in: it costs next to nothing, and a field shaded by the bands
   * beside ground shaded by the ramp would not match.
   */
  matte?: boolean;
  /**
   * Whether the flow kinds (a placement's pattern kinds 5 to 7: ripple,
   * crust and drift) are built in, with their clock, their slope on the
   * normal and their glow. It is a patterned build too, and the only one
   * that has any of it: every other build is the text it was, to the byte, so
   * a game that never asks pays for none of it. Compiled when a group first
   * asks (see `flow.ts`), not up front; it needs the group's own vertex stage.
   */
  flowing?: boolean;
  /**
   * Whether the flowing build follows a course (`flow.ts`, `FlowCourse`): two more vertex attributes, and ripple, crust
   * and drift drawn along the line they describe. A flowing build whether or not `flowing` is said, and compiled only
   * when a group with a course is first handed in.
   */
  coursed?: boolean;
  /**
   * Whether the ground texture is built in: the shared array sampled by the
   * world's x and y, its colour modulating the albedo and its alpha the sun's
   * light before the toon bands are cut. A patterned build too, and the only
   * one that has any of it: every other build is the text it was, to the byte,
   * so a game that never asks pays for none of it. Compiled when a group first
   * asks (see `texture.ts`), not up front; it needs the group's own vertex
   * stage and is not also a flowing build.
   */
  textured?: boolean;
  /**
   * Whether the build is for a card: a flat piece of mesh whose uvs pick a texel of the card array, thrown away where
   * its alpha is under the cut, its back lit as its front is (see `cards.ts`). Not also a flowing or a textured build,
   * and the only one with any of it; compiled when a card group is first handed in, not up front.
   */
  carded?: boolean;
  /**
   * With `carded`, the build for four samples a pixel: no discard, and the sharpened alpha out for alpha to coverage
   * (`CARD_COVERAGE_SPLICES`). The one-sample build, and every build that is not a card, are the text they were.
   */
  coverage?: boolean;
  /**
   * Whether the build is for a group that sways: the placement is moved along the wind, in the world, after the matrix,
   * by `swayPlace` (see `sway.ts`), which reads the wind and the group's numbers from a second bind group. The grass's
   * hash and noise are spliced in beside it. Not also a flowing, textured, carded or painted build, and the only one
   * with any of it, so every other build is the text it was, to the byte; compiled when a swaying group is first handed
   * in, not up front.
   */
  swaying?: boolean;
  /**
   * Whether the build is for a made surface: metal told from paint, a coat, wear and a relief, read from the mesh's own
   * vertices and a second bind group (see `surface.ts`). Physically based only, never patterned, and not also a
   * flowing, textured, carded or painted build; it may sway, the wind then in a third bind group. The only one with any
   * of it, so every other build is the text it was, to the byte. Compiled when a surfaced group is first handed in, not
   * up front, and the half that sways when one that sways is.
   */
  surfaced?: boolean;
}

/** How many spotlights may carry a shadow map at once. */
export const SPOT_SHADOWS = 16;

/**
 * The most any stage writes to the frame, and what every stage that writes
 * or reads the frame is held by. The frame is half floats, which have
 * nothing past 65504, and a mirror-smooth face at the mirror angle to a
 * bright lamp asks for a hundred times that: the highlight's peak goes with
 * the inverse fourth power of the roughness. What a GPU does with a write
 * past the top is its own business. An Apple one holds it at the top. A
 * Direct3D one writes infinity, the bright pass divides that by itself and
 * has not-a-number, the blur spreads it over its kernel, and the tone map
 * makes black of it: a hole the size of the bloom wherever something shiny
 * caught a lamp, on Windows and nowhere else.
 *
 * So what is written is held just under the top, which is what the Apple
 * GPU was doing by itself and is the look the pictures were taken with; and
 * what is read is held again, because additive layers sum in the blend,
 * where no shader can reach, and can still get there. The max comes first:
 * a GPU's max gives back whichever operand is a number, so not-a-number is
 * nothing after it, and the min then has only infinity left to deal with.
 */
export const FINITE_WGSL = `
const HDR_MAX: f32 = 60000.0;
fn finite(c: vec3f) -> vec3f {
  return min(max(c, vec3f(0.0)), vec3f(HDR_MAX));
}
`;

/**
 * The scene shader in four pieces, joined in order: what every stage reads
 * (the frame, the lights, the shadows and what the vertex stage hands on),
 * the vertex stage a group's placements are drawn through, the material's
 * functions, and the fragment stage that lights a surface. Joined, they are
 * the shader as it always was, to the byte. Apart, a thing drawn some other
 * way (a blade of grass, built from where it grows rather than from a mesh)
 * has a vertex stage of its own and is lit by the same fragment stage: the
 * same toon bands, shadows, lights and occlusion, with no second copy of any
 * of them to drift from the first.
 */
const SCENE_HEAD = FINITE_WGSL + `
struct Frame {
  viewProj: mat4x4f,
  camPos: vec3f, exposure: f32,
  sunDir: vec3f, maxLod: f32,
  // How far a point light carries: the distance at which it is down to half,
  // in world units. It used to be a constant of 0.0004 applied to the squared
  // distance, which is a half-distance of fifty — right for a piece of
  // jewellery a few centimetres across and hopeless in an arena measured in
  // metres, where every light was a bright dot with nothing around it.
  sunColour: vec3f, falloffHalf: f32,
  // occlusion is how much of the screen-space occlusion the lights take, and
  // whether there is any to read. It was the look's fallback albedo, which
  // the CPU folds into each placement's material and the shader never read;
  // the layout is fixed at 128 bytes and lightCount's offset is not worth
  // moving. The ambient term scales what the environment contributes, which
  // is everything a scene is lit by before a single point light is added.
  occlusion: vec2f, ambient: f32, lightCount: f32,
  // The toon look's own light, read by the toon build alone and nothing
  // unless the look asks for it: see toonUniform in renderer.ts. shade is
  // what a colour is multiplied by in the deepest band, and shaded is one
  // when there is a shade colour at all; softness is the width the bands'
  // edges are eased over; rim is the rim's colour at its strength, and
  // rimWidth how far in from the edge it reaches, nothing for no rim; sky and
  // ground are the light from above and below, in place of the environment's
  // grey, when hemisphere is one.
  shade: vec3f, softness: f32,
  rim: vec3f, rimWidth: f32,
  sky: vec3f, hemisphere: f32,
  ground: vec3f, shaded: f32,
  // form is how much of the sun's fall-off the top band keeps, against what
  // flat ground takes. The toy finish's four parts follow it, read by the
  // toon build alone and each on unless the look says nought: the
  // highlight's strength, the sheen's, how far the bands are smoothed into
  // one ramp, and how far the occlusion takes the shade's colour. The spares
  // keep the struct a whole number of rows.
  form: f32, gloss: f32, sheen: f32, smoothShading: f32,
  occlusionTint: f32, spare0: f32, spare1: f32, spare2: f32,
};
/**
 * A light: where it is, how far it reaches, what it puts out, and — for a
 * spotlight — which way it faces and how wide its cone is. A light with no
 * cone stores an outer edge of -2, which no cosine can be below, so the cone
 * term folds to one and it throws in every direction as it always did.
 */
struct Point {
  position: vec3f, radius: f32,
  colour: vec3f, intensity: f32,
  direction: vec3f, cosOuter: f32,
  // Three separate f32s and not a vec3f. A vec3f aligns to sixteen bytes, so
  // written as one it would sit at offset 64 rather than 52 and make this
  // struct eighty bytes against the sixteen floats the CPU writes — every
  // light after the first would read the tail of the one before it. Which is
  // exactly what happened, and what it looked like was a truck with one
  // working headlight.
  // shadow is which layer of the spot maps this light's is in, or -1 for
  // none; the CPU writes it into what used to be padding
  cosInner: f32, shadow: f32, _pad1: f32, _pad2: f32,
};
/**
 * The shadow maps' matrices, world to clip. sunParams is the map's texel
 * size, the depth bias, and whether there is a sun map at all; spotParams is
 * the same for the spot layers, with how fast their kernel widens with the
 * distance from the lamp in its last slot. Eight spots is the array's size, not a
 * suggestion: the layers are one texture and the layout is fixed.
 */
struct Shadows {
  sun: mat4x4f,
  sunParams: vec4f,
  spots: array<mat4x4f, SPOT_SLOTS>,
  spotParams: vec4f,
  // x: the soft kernel's own bias, in the spot map's depth — the near plane
  // times the angle one of its texels spans, which is a length and so is the
  // renderer's to compute in the unit the world is in. y: how far apart the
  // sun's softened taps are, in texels, nought for its four sharp ones. z: one
  // when open water takes the sun's shadow. w is spare.
  spotSoft: vec4f,
};

@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var envSpecular: texture_cube<f32>;
@group(0) @binding(2) var envBrdf: texture_2d<f32>;
@group(0) @binding(3) var samp: sampler;
@group(0) @binding(4) var<storage, read> points: array<Point>;
@group(0) @binding(5) var<uniform> shadows: Shadows;
@group(0) @binding(6) var sunShadow: texture_depth_2d;
@group(0) @binding(7) var spotShadow: texture_depth_2d_array;
@group(0) @binding(8) var cmp: sampler_comparison;
// the occlusion at half the frame, 1 in the open; a white texel when there is none
@group(0) @binding(9) var occlusionMap: texture_2d<f32>;

// How much of a light a surface takes as plain matte light, on top of the
// highlight: the same quarter the point lights have always used, so that the
// sun is the same kind of light they are. It was a highlight only, which is
// why a bright day was a bright overcast one — the ground was lit by the
// environment and the sun only glinted off it.
const DIFFUSE: f32 = 0.25;
// Toon shading's bands: the share of the sun a surface takes turned half
// away and in shadow, and how much of the sun and the sky it takes at all,
// since a band at the whole colour is the colour and not a quarter of it.
const TOON_MID: f32 = ${TOON_MID};
const TOON_SHADE: f32 = ${TOON_SHADE};
const TOON_SUN: f32 = ${TOON_SUN};
const TOON_SKY: f32 = 0.5;
// The toy finish's highlight: how wide its lobe is on the smoothest surface
// and on the roughest one that has a highlight at all, the share of the
// lobe's peak its edge is drawn at and how much of the lobe that edge is
// eased over (a spot with an edge a pixel wide read as a sticker, where a
// moulded toy's is clean but soft), how bright the spot inside that edge is
// and the glow round it, and how fast it comes on past the terminator, as a
// share of the sun, so it never shows in a shadow.
const GLOSS_SHARPEST: f32 = 0.08;
const GLOSS_WIDEST: f32 = 0.6;
const GLOSS_EDGE: f32 = 0.45;
const GLOSS_SOFT: f32 = 0.15;
const GLOSS_SPOT: f32 = 0.9;
const GLOSS_GLOW: f32 = 0.4;
const GLOSS_ONSET: f32 = 10.0;
// Geometric specular antialiasing (Tokuyoshi and Kaplanyan, 2019): the lobe
// widened by how far the normal turns across a pixel, so a highlight on a
// thing a few pixels across covers a pixel or two and does not land between
// pixel centres one frame and on one the next; and the most it is widened.
const GLOSS_VARIANCE: f32 = 0.25;
const GLOSS_WIDEN: f32 = 0.18;
// The sheen, the sky in a clear coat: how much of it a surface edge-on to
// the eye takes, and the most of the sky it shows, so the sun's disc in the
// environment is not a second highlight where the sun is not.
const SHEEN: f32 = 0.6;
const SHEEN_MAX: f32 = 1.2;
// A surface this rough starts to lose its gloss and its sheen, and one this
// rough has neither: a lawn, a blade of grass and a stone are matte, and
// flat ground takes exactly what it always took.
const MATTE_FROM: f32 = 0.35;
const MATTE: f32 = 0.8;

// Four compared taps at half-texel offsets, each of which the hardware
// bilinearly compares over four texels: sixteen texels' worth of edge for
// four fetches. Level zero explicitly, because a sample that takes
// derivatives may not be made under a branch and these are all under one.
fn sunLit(uv: vec2f, z: f32) -> f32 {
  let t = shadows.sunParams.x;
  // softened when the look asks: nine compared taps on a square that many texels apart, each itself four texels
  let r = shadows.spotSoft.y;
  if (r > 0.0) {
    var w = 0.0;
    for (var j = -1; j <= 1; j++) {
      for (var i = -1; i <= 1; i++) {
        w += textureSampleCompareLevel(sunShadow, cmp, uv + vec2f(f32(i), f32(j)) * r * t, z);
      }
    }
    return w / 9.0;
  }
  var s = textureSampleCompareLevel(sunShadow, cmp, uv + vec2f(-0.5, -0.5) * t, z);
  s += textureSampleCompareLevel(sunShadow, cmp, uv + vec2f(0.5, -0.5) * t, z);
  s += textureSampleCompareLevel(sunShadow, cmp, uv + vec2f(-0.5, 0.5) * t, z);
  s += textureSampleCompareLevel(sunShadow, cmp, uv + vec2f(0.5, 0.5) * t, z);
  return s * 0.25;
}
// A spot's shadow is read over a disc whose radius grows with how far the
// surface is from the lamp. A lamp is not a point: it is a head some way
// across, and what stands between it and a surface far off throws an edge
// that has spread by the time it lands — a pole as tall as the lamp beside
// it throws a shadow with no end, which as a hard black wedge across a road
// is the one thing a night circuit must not have. The proper answer scales
// the blur by how far the thing casting is from the surface too — the
// still-life path searches the map for that; this scales by the surface
// alone, which blurs a near caster's shadow as much as a far one's. That
// is wrong exactly where the lamp is far from both, and a lamp far from a
// surface has lost most of its light to the falloff by then.
//
// Eight taps on a spiral, turned by a per-pixel angle so that a wide disc
// gives noise where eight fixed taps would give eight steps; each tap is
// itself the hardware's bilinear compare, four texels for one fetch.
fn spotLit(uv: vec2f, layer: i32, z: f32, r: f32, rot: vec2f) -> f32 {
  let t = shadows.spotParams.x * r;
  var s = 0.0;
${[
  [0.2500, 0.0000], [-0.3193, 0.2925], [0.0489, -0.5569], [0.4024, 0.5249],
  [-0.7385, -0.1306], [0.6996, -0.4450], [-0.2340, 0.8705], [-0.4463, -0.8593],
].map(([x, y]) => `  s += textureSampleCompareLevel(spotShadow, cmp, uv + vec2f(${x} * rot.x - ${y} * rot.y, ${x} * rot.y + ${y} * rot.x) * t, layer, z);`).join('\n')}
  return s * 0.125;
}

/** A hash of the pixel's place on screen, as an angle to turn a kernel by. */
fn kernelTurn(pixel: vec2f) -> vec2f {
  let a = 6.2831853 * fract(52.9829189 * fract(0.06711056 * pixel.x + 0.00583715 * pixel.y));
  return vec2f(cos(a), sin(a));
}

struct VsOut {
  @builtin(position) pos: vec4f,
  @location(0) world: vec3f,
  @location(1) normal: vec3f,
  @location(2) albedo: vec3f,
  @location(3) roughness: f32,
  // where on the thing itself, before it is placed: what a pattern is drawn from, so it turns with the thing
  @location(4) local: vec3f,
  @location(5) @interpolate(flat) pattern: vec4f,
  @location(6) @interpolate(flat) second: vec3f,
};

`;

/** The vertex stage of a group: a mesh's vertices, placed by a matrix per placement. */
const SCENE_VERTEX = `@vertex fn vsMain(
  @location(0) position: vec3f, @location(1) normal: vec3f,
  @location(4) m0: vec4f, @location(5) m1: vec4f, @location(6) m2: vec4f, @location(7) m3: vec4f,
  // colour and roughness per placement, in their own instance buffer so that
  // moving a thing and recolouring it are separate writes: a game moves
  // everything every frame and recolours a few things occasionally
  @location(8) material: vec4f,
  // the placement's pattern, kind, scale and seed, and its second colour: all nought where it has none
  @location(9) pattern: vec4f, @location(10) second: vec4f,
) -> VsOut {
  let model = mat4x4f(m0, m1, m2, m3);
  let world = model * vec4f(position, 1.0);
  var out: VsOut;
  out.pos = frame.viewProj * world;
  out.world = world.xyz;
  out.normal = (model * vec4f(normal, 0.0)).xyz;
  out.albedo = material.rgb;
  out.roughness = material.a;
  out.local = position;
  out.pattern = pattern;
  out.second = second.rgb;
  return out;
}

`;

/** What the fragment stage shades with: the pattern field, the Fresnel term and the highlight. */
const SCENE_MATERIAL = `fn cellHash(c: vec3f) -> f32 {
  return fract(sin(dot(c, vec3f(127.1, 311.7, 74.7))) * 43758.5453);
}

/** Value noise, smooth between the corners of a unit lattice: 0 to 1. */
fn valueNoise(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = mix(mix(cellHash(i), cellHash(i + vec3f(1.0, 0.0, 0.0)), u.x),
              mix(cellHash(i + vec3f(0.0, 1.0, 0.0)), cellHash(i + vec3f(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(cellHash(i + vec3f(0.0, 0.0, 1.0)), cellHash(i + vec3f(1.0, 0.0, 1.0)), u.x),
              mix(cellHash(i + vec3f(0.0, 1.0, 1.0)), cellHash(i + vec3f(1.0, 1.0, 1.0)), u.x), u.y);
  return mix(a, b, u.z);
}

/**
 * How much of a pattern's second colour shows at \`local\`: 0 to 1. Kind 1 is
 * a swirl, stripes that twist round the axis as a cat's-eye's do; 2 is bands
 * round the middle; 3 is marbling, thin veins through a turbulence; 4 is
 * speckle. Every kind is worked out and one chosen, and its edge softened by
 * how fast it changes across the pixel, since a derivative is only defined in
 * uniform control flow and a branch on the kind is not: an edge a pixel wide
 * is what keeps a small ball from shimmering.
 */
fn patternMix(local: vec3f, pattern: vec4f) -> f32 {
  let kind = pattern.x;
  let p = local * pattern.y + vec3f(pattern.z * 7.13, pattern.z * 3.71, pattern.z * 5.29);
  let q = local * pattern.y;
  let swirl = sin(atan2(q.y, q.x) * 3.0 + q.z * 4.0 + pattern.z * 6.2831853);
  let bands = sin(q.z * 7.0 + pattern.z * 6.2831853);
  let turb = valueNoise(p * 2.0) * 0.6 + valueNoise(p * 4.0) * 0.3 + valueNoise(p * 8.0) * 0.1;
  let veins = 0.3 - abs(sin((q.x + q.y * 0.6) * 3.0 + turb * 7.0));
  let speckle = valueNoise(p * 9.0) - 0.68;
  var field = select(0.0, swirl, kind > 0.5 && kind < 1.5);
  field = select(field, bands, kind > 1.5 && kind < 2.5);
  field = select(field, veins, kind > 2.5 && kind < 3.5);
  field = select(field, speckle, kind > 3.5);
  let w = max(fwidth(field), 1e-4);
  return select(0.0, smoothstep(-w, w, field), kind > 0.5);
}

/**
 * The toy's highlight: a clean spot the size the roughness gives it, and a
 * glow round it, one at the lobe's peak. The lobe is GGX's, over its own
 * peak so its middle is one whatever its width, widened where the normal
 * turns too fast across a pixel to hold it (see GLOSS_VARIANCE), and its
 * edge eased over GLOSS_SOFT of the lobe, or the pixel the lobe changes
 * across where that is wider, as a band's edge is.
 * Nought on anything matte. Derivatives, so only ever called in uniform
 * control flow.
 */
fn toonGloss(n: vec3f, v: vec3f, l: vec3f, rough: f32) -> f32 {
  let dx = dpdx(n);
  let dy = dpdy(n);
  let widen = min(2.0 * GLOSS_VARIANCE * (dot(dx, dx) + dot(dy, dy)), GLOSS_WIDEN);
  let a = mix(GLOSS_SHARPEST, GLOSS_WIDEST, rough);
  let a2 = clamp(a * a + widen, 1e-5, 1.0);
  // l + v is nought only where the sun is straight behind the surface from the eye, where there is no highlight
  let lv = l + v;
  let h = lv * inverseSqrt(max(dot(lv, lv), 1e-8));
  let ndh = max(dot(n, h), 0.0);
  let d = ndh * ndh * (a2 - 1.0) + 1.0;
  let lobe = a2 * a2 / (d * d);
  let w = max(fwidth(lobe), GLOSS_SOFT);
  let spot = smoothstep(GLOSS_EDGE - w, GLOSS_EDGE + w, lobe);
  return (spot * GLOSS_SPOT + lobe * GLOSS_GLOW) * (1.0 - smoothstep(MATTE_FROM, MATTE, rough));
}
${TOON_RAMP_WGSL}
fn fresnel(f0: vec3f, cosine: f32) -> vec3f {
  return f0 + (vec3f(1.0) - f0) * pow(clamp(1.0 - cosine, 0.0, 1.0), 5.0);
}

/** GGX for one direction, without its Fresnel: the caller applies that. */
fn ggx(n: vec3f, v: vec3f, l: vec3f, ndv: f32, a2: f32, k: f32) -> f32 {
  let h = normalize(l + v);
  let ndl = max(dot(n, l), 0.0);
  let ndh = max(dot(n, h), 0.0);
  let denom = ndh * ndh * (a2 - 1.0) + 1.0;
  let d = a2 / (3.14159265 * denom * denom);
  let g = (ndl / (ndl * (1.0 - k) + k)) * (ndv / (ndv * (1.0 - k) + k));
  return d * g / max(4.0 * ndl * ndv, 1e-4);
}

`;

/** The fragment stage: a surface lit by the sun, the lights, the occlusion and the sky, whatever drew it. */
const SCENE_FRAGMENT = `@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  let n = normalize(in.normal);
  let v = normalize(frame.camPos - in.world);
  let ndv = max(dot(n, v), 1e-4);
  // a roughness of zero is a mirror with no width to its highlight, which
  // sparkles into aliasing; 0.03 is as sharp as is worth drawing
  let rough = clamp(in.roughness, 0.03, 1.0);
  // a pattern mixes the placement's second colour into its first, in the build that has patterns at all
  var f0 = in.albedo;
  if (PATTERNED) {
    f0 = mix(f0, in.second, patternMix(in.local, in.pattern));
  }
  let a = rough * rough;
  let a2 = a * a;
  let k = a * 0.5;
  // one turn for every spot's kernel: a fragment's shadows share a pattern,
  // and its neighbours' differ from it
  let turn = kernelTurn(in.pos.xy);

  // The sun: one direction, a highlight and a quarter of matte, and a shadow
  // read from one orthographic map fitted round whatever box the game named.
  // The still-life renderer filters thirty-six taps a pixel for its soft
  // shadow; this reads four, compared in hardware, and is sharp.
  let l = normalize(frame.sunDir);
  let ndl = max(dot(n, l), 0.0);
  var lit = 1.0;
  if (SHADOWS && shadows.sunParams.z > 0.5 && ndl > 0.0) {
    let sp = shadows.sun * vec4f(in.world, 1.0);
    let uv = vec2f(sp.x, -sp.y) * 0.5 + 0.5;
    if (all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0)) && sp.z >= 0.0 && sp.z <= 1.0) {
      // more bias the more edge-on the surface is to the light, which is
      // where a map's texel spans the most depth
      let slope = sqrt(max(1.0 - ndl * ndl, 0.0)) / max(ndl, 0.05);
      lit = sunLit(uv, sp.z - shadows.sunParams.y * (1.0 + min(slope, 8.0)));
      // a map fitted to the view fades its shadows to the lit toward its edge, so nothing is seen to stop there
      if (shadows.sunParams.w > 0.0) {
        let edge = max(abs(uv.x * 2.0 - 1.0), abs(uv.y * 2.0 - 1.0));
        lit = mix(lit, 1.0, smoothstep(1.0 - shadows.sunParams.w, 1.0, edge));
      }
    }
  }
  let sunSpec = ggx(n, v, l, ndv, a2, k) * fresnel(f0, max(dot(normalize(l + v), v), 0.0));
  var colour = (sunSpec + f0 * DIFFUSE) * frame.sunColour * ndl * lit;
  if (TOON) {
    // the sun in three flat bands, at the surface's own colour and not a quarter of it: full in the light, less
    // turned away, and a floor in shadow that is still the colour and not a grey; and a hard small highlight
    let into = ndl * lit;
    var band = select(select(TOON_SHADE, TOON_MID, into > 0.05), 1.0, into > 0.45);
    var glint = select(0.0, 0.3 * (1.0 - rough), ggx(n, v, l, ndv, a2, k) * into > 2.0);
    // Eased from one band into the next where the look asks, over its width
    // of the sun's share and never over less than that share changes across
    // a pixel, so a band's edge on a curve is a clean line and not a stair;
    // and the glint's edge, a stair of its own, over a pixel. Asked for
    // nothing, the hard steps above, to the bit.
    if (frame.softness > 0.0) {
      let w = 0.5 * max(frame.softness, fwidth(into));
      band = TOON_SHADE + (TOON_MID - TOON_SHADE) * smoothstep(0.05 - w, 0.05 + w, into)
        + (1.0 - TOON_MID) * smoothstep(0.45 - w, 0.45 + w, into);
      let gleam = ggx(n, v, l, ndv, a2, k) * into;
      let g = 0.5 * max(fwidth(gleam), 1e-4);
      glint = 0.3 * (1.0 - rough) * smoothstep(2.0 - g, 2.0 + g, gleam);
    }
    // The top band shaded by the sun a surface takes against what flat
    // ground, facing straight up, takes, so a hill shows its form: never
    // below the band beneath, so the two meet without a step down, and only
    // the top band's share of an eased edge. Asked for nothing, the bands
    // above, to the bit.
    if (frame.form > 0.0) {
      let flat = max(l.z, 0.1);
      let top = clamp(1.0 + frame.form * (into - flat) / flat, TOON_MID, 1.25);
      var inTop = select(0.0, 1.0, into > 0.45);
      if (frame.softness > 0.0) {
        let w = 0.5 * max(frame.softness, fwidth(into));
        inTop = smoothstep(0.45 - w, 0.45 + w, into);
      }
      band = band + (top - 1.0) * inTop;
    }
    // The smooth light: the bands melted into one ramp, as far as the look
    // asks (see toonRamp in toon.ts), which lights flat ground and every
    // shadow exactly as the bands did and shades everything between them
    // by the sun it takes. Asked for nothing, the bands above, to the bit.
    if (frame.smoothShading > 0.0) {
      band = mix(band, toonRamp(into, max(l.z, 0.1), frame.form), frame.smoothShading);
    }
    // the toy's highlight below takes the place of the glint
    if (frame.gloss > 0.0) {
      glint = 0.0;
    }
    colour = f0 * band * frame.sunColour * TOON_SUN + vec3f(glint) * frame.sunColour * TOON_SUN;
    // The shade tinted toward the look's colour rather than only darker, and
    // the more the deeper the band: turned from the sun, or in its shadow.
    if (frame.shaded > 0.5) {
      let tint = mix(vec3f(1.0), frame.shade, (1.0 - band) / (1.0 - TOON_SHADE));
      colour = f0 * tint * frame.sunColour * TOON_SUN + vec3f(glint) * frame.sunColour * TOON_SUN;
    }
    // The highlight a smooth toy has, in the sun's colour and never in its
    // shadow, fading in past the terminator.
    if (!MATTE_ONLY && frame.gloss > 0.0) {
      colour += vec3f(toonGloss(n, v, l, rough) * frame.gloss * min(into * GLOSS_ONSET, 1.0)) * frame.sunColour * TOON_SUN;
    }
  }

  if (POINT_LIGHTS) {
    let count = u32(frame.lightCount);
    for (var i = 0u; i < count; i++) {
      let p = points[i];
      let toLight = p.position - in.world;
      let d2 = dot(toLight, toLight);
      if (CULL_BY_RADIUS && d2 > p.radius * p.radius) { continue; }
      let dist = sqrt(max(d2, 1e-8));
      let pl = toLight / dist;
      let pndl = max(dot(n, pl), 0.0);
      if (pndl <= 0.0) { continue; }
      // Two terms, doing two jobs. The first is the window: it takes the
      // light to nothing exactly at its radius, which is what makes the cull
      // exact. The second is the fall itself, half at falloffHalf and inverse
      // square beyond — the radius says how far a light reaches, this says
      // how it spends the way there.
      let reach = clamp(1.0 - d2 / (p.radius * p.radius), 0.0, 1.0);
      let half = max(frame.falloffHalf, 1e-6);
      let atten = reach * reach / (1.0 + d2 / (half * half));
      // the cone: pl runs from the surface to the light, so the angle to
      // compare against is the one between the light's own aim and the way
      // back to the surface
      let cone = smoothstep(p.cosOuter, p.cosInner, dot(-pl, p.direction));
      if (cone <= 0.0) { continue; }
      // a spotlight with a map of its own reads it the way the sun does
      var plit = 1.0;
      if (SHADOWS && p.shadow >= 0.0) {
        let layer = i32(p.shadow);
        let sp = shadows.spots[layer] * vec4f(in.world, 1.0);
        if (sp.w > 0.0) {
          let ndc = sp.xyz / sp.w;
          let uv = vec2f(ndc.x, -ndc.y) * 0.5 + 0.5;
          if (all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0)) && ndc.z <= 1.0) {
            let slope = sqrt(max(1.0 - pndl * pndl, 0.0)) / max(pndl, 0.05);
            // the disc, in texels: half a texel at the least, which is the
            // hard edge, and out from there with the distance to the lamp —
            // sp.w is that distance, as the clip w of a perspective map is
            let r = max(0.5, sp.w * shadows.spotParams.w);
            // The taps reach r texels across a surface that may be slanted
            // to the lamp, so the depth they read drifts by the slope times
            // the disc's width in world units, or the disc shadows itself.
            // That width is r texels of a map whose texels grow with the
            // distance, and r grows with the distance too, so in world units
            // it goes with the square of the distance — and a perspective
            // map's depth goes with the inverse square, so in the map's own
            // depth the drift is a constant: the slope, the softness, and
            // the near plane times a texel's angle, which is spotSoft.x. Not
            // the map's bias scaled up by r: that number is already a few
            // hundred world units far from a lamp, and r times it threw away
            // every shadow the far lamps cast.
            let bias = shadows.spotParams.y * (1.0 + min(slope, 8.0))
              + min(slope, 8.0) * shadows.spotParams.w * shadows.spotSoft.x;
            plit = spotLit(uv, layer, ndc.z - bias, r, turn);
          }
        }
      }
      let spec = ggx(n, v, pl, ndv, a2, k) * fresnel(f0, max(dot(normalize(pl + v), v), 0.0));
      colour += (spec + f0 * DIFFUSE) * p.colour * p.intensity * pndl * atten * cone * plit;
    }
  }

  // The occlusion: half the frame, so a pixel here is half a texel there. An
  // odd frame's half is rounded up, which puts the far edge a pixel out, and
  // the map is blurred smoother than a pixel. Level zero, as it is read
  // under a branch.
  var occluded = 1.0;
  if (frame.occlusion.y > 0.5) {
    let texel = vec2f(textureDimensions(occlusionMap)) * 2.0;
    occluded = textureSampleLevel(occlusionMap, samp, in.pos.xy / texel, 0.0).r;
  }
  colour *= mix(1.0, occluded, frame.occlusion.x);
  // In toon, with a shade colour, the occlusion darkens toward that colour
  // as the shade does, rather than toward grey: as dark as it was, and its
  // hue going toward the shade's as it deepens, by as much of it as each
  // light takes. It changes what the sums take rather than the sums, which
  // are the same arithmetic as they always were when it is not asked for:
  // written as a branch of its own, the compiler put them together
  // differently and the frame moved in its last bits.
  let tinted = !MATTE_ONLY && TOON && frame.occlusionTint > 0.0 && frame.shaded > 0.5;
  var hueShut = vec3f(1.0);
  if (tinted) {
    let hue = frame.shade / max(max(frame.shade.r, frame.shade.g), max(frame.shade.b, 1e-4));
    hueShut = mix(vec3f(1.0), mix(hue, vec3f(1.0), occluded), frame.occlusionTint);
    colour *= mix(vec3f(1.0), hueShut, frame.occlusion.x);
  }

  // image based: one prefiltered tap and the split-sum lookup
  let r = reflect(-v, n);
  let pre = textureSampleLevel(envSpecular, samp, r, rough * frame.maxLod).rgb;
  let ab = textureSampleLevel(envBrdf, samp, vec2f(ndv, rough), 0.0).rg;
  if (TOON) {
    // the sky's light by its brightness alone, tinted by the surface's colour, where the physically based term adds
    // a grey that washes every colour out; and a gleam of the sky on what is smooth
    let sky = textureSampleLevel(envSpecular, samp, n, frame.maxLod).rgb;
    var around = vec3f(dot(sky, vec3f(0.3333)));
    if (frame.hemisphere > 0.5) {
      // The look's own sky and ground in place of the environment's grey:
      // the light from above in the one and from below in the other, by how
      // far the surface faces up. The world's up is z, as the sky's is. It
      // replaces what the sum below starts from rather than the sum, which
      // is then the same arithmetic as it always was when it is not asked
      // for: written as a branch of its own, the compiler put the sum
      // together differently and the frame moved in its last bits.
      around = mix(frame.ground, frame.sky, n.z * 0.5 + 0.5) / TOON_SKY;
    }
    if (tinted) {
      around = around * hueShut;
    }
    colour += f0 * around * frame.ambient * TOON_SKY * occluded;
    colour += pre * ab.y * (1.0 - rough) * frame.ambient * 0.25 * occluded;
    // The sheen: the sky in a clear coat over a smooth toy, most where the
    // surface turns from the eye and nothing where it faces it, blurred by
    // the roughness and shut out of a crease as the sky's light is. The sky
    // it shows is the reflection already read for the gleam: a second read
    // of the environment was most of what the finish cost.
    if (!MATTE_ONLY && frame.sheen > 0.0) {
      let edge = pow(1.0 - ndv, 4.0);
      colour += min(pre, vec3f(SHEEN_MAX)) * (edge * SHEEN * frame.sheen * (1.0 - smoothstep(MATTE_FROM, MATTE, rough)) * occluded);
    }
    // A rim where the surface turns from the camera, brightest edge-on, so a
    // thing stands off whatever is behind it. It is light from all round, as
    // the sky's is, and so is shut out of a crease as the sky's is.
    if (frame.rimWidth > 0.0) {
      colour += frame.rim * smoothstep(1.0 - frame.rimWidth, 1.0, 1.0 - ndv) * occluded;
    }
  } else {
    colour += pre * (f0 * ab.x + ab.y) * frame.ambient * occluded;
  }

  return vec4f(finite(colour * frame.exposure), 1.0);
}
`;

/** The value noise the painted edge's swell, breaks and marks are cut by: a hash on a lattice, smoothed, stretched to reach both ends. */
const PAINT_NOISE_WGSL = `fn paintHash(p: vec3f) -> f32 { return fract(sin(dot(p, vec3f(127.1, 311.7, 74.7))) * 43758.5453); }
fn paintNoise(p: vec3f) -> f32 {
  let i = floor(p);
  let t = fract(p);
  let u = t * t * (3.0 - 2.0 * t);
  let a = mix(mix(paintHash(i), paintHash(i + vec3f(1.0, 0.0, 0.0)), u.x), mix(paintHash(i + vec3f(0.0, 1.0, 0.0)), paintHash(i + vec3f(1.0, 1.0, 0.0)), u.x), u.y);
  let b = mix(mix(paintHash(i + vec3f(0.0, 0.0, 1.0)), paintHash(i + vec3f(1.0, 0.0, 1.0)), u.x), mix(paintHash(i + vec3f(0.0, 1.0, 1.0)), paintHash(i + vec3f(1.0, 1.0, 1.0)), u.x), u.y);
  return smoothstep(0.25, 0.75, mix(a, b, u.z));
}
`;

/**
 * The scene shader's pieces, as the painted build changes them. The knobs are the uniform `paintU` at group 1,
 * binding 0 (a bind group of its own, made when the first painted group is handed in, so a game that has none has
 * no buffer and no layout for it); the mesh's five vec4s come in at vertex locations 3, 12, 13, 14 and 15; and six
 * varyings go to the fragment stage at locations 7 to 12, the first interpolated (the corner's one-hot, so the
 * barycentrics) and the rest flat. Locations 7 and 8 are the flowing build's and 7 the textured build's, and
 * neither is painted. The normal stays `normalize(in.normal)`: a painted mesh is split, so it is flat already.
 */
export const PAINT_SPLICES = {
  /** The knobs, in a group of their own. */
  bindings: {
    from: '@group(0) @binding(9) var occlusionMap: texture_2d<f32>;\n',
    to: '@group(0) @binding(9) var occlusionMap: texture_2d<f32>;\n@group(1) @binding(0) var<uniform> paintU: PaintUniform;\n',
  },
  /** The barycentrics, each edge's fold, the heights to the edges, the face's id with the quiet flag, the set and the chosen bits, the crowd with the up-shares, and the place along the ridgeline. */
  struct: {
    from: '  @location(6) @interpolate(flat) second: vec3f,\n',
    to: `  @location(6) @interpolate(flat) second: vec3f,
  @location(7) bary: vec3f,
  @location(8) @interpolate(flat) angles: vec3f,
  @location(9) @interpolate(flat) heights: vec3f,
  @location(10) @interpolate(flat) paintMeta: vec4f,
  @location(11) @interpolate(flat) crowd: vec3f,
  @location(12) @interpolate(flat) along: vec3f,
`,
  },
  input: {
    from: '  @location(9) pattern: vec4f, @location(10) second: vec4f,\n',
    to: `  @location(9) pattern: vec4f, @location(10) second: vec4f,
  // the mesh's measures, five vec4s a vertex (mesh/paint.ts has the layout): folds and the corner; heights and the face's low z; the face's high z, id, quiet and set; crowds and chosen bits; places along
  @location(3) paint0: vec4f, @location(12) paint1: vec4f, @location(13) paint2: vec4f, @location(14) paint3: vec4f, @location(15) paint4: vec4f,
`,
  },
  vertex: {
    from: '  out.second = second.rgb;\n',
    to: `  out.second = second.rgb;
  let paintCorner = paint0.w;
  out.bary = vec3f(select(0.0, 1.0, paintCorner < 0.5), select(0.0, 1.0, paintCorner > 0.5 && paintCorner < 1.5), select(0.0, 1.0, paintCorner > 1.5));
  out.angles = paint0.xyz;
  // the heights are the mesh's own units, so the placement's scale brings them to the world's
  out.heights = paint1.xyz * length(m0.xyz);
  // the face's id moved by where the placement stands, so two placements of one mesh differ in their facets
  out.paintMeta = vec4f(fract(paint2.y * 0.6180339 + dot(m3.xyz, vec3f(0.1031, 0.1137, 0.0973))), paint2.z, paint2.w, paint3.w);
  out.crowd = paint3.xyz;
  out.along = paint4.xyz;
`,
  },
  /**
   * The measure, after the normal and before anything branches (the derivatives want uniform control flow): the
   * band round each edge from the barycentrics and the heights, its width from the facet and the pixel's footprint,
   * the gate and the up-share, the chosen bits, the breaks, the crowd fade, the place along the ridgeline and the
   * mark, and the lip's amount. Everything a quiet mesh has is multiplied by `psLive`, nought for it.
   */
  measure: {
    from: '  let n = normalize(in.normal);\n',
    to: `  let n = normalize(in.normal);
  let psSet = u32(in.paintMeta.z + 0.5);
  let ps = paintU.sets[psSet];
  let psLive = 1.0 - in.paintMeta.y;
  let psD = in.bary * in.heights;
  // a pixel's footprint in each distance, the same on a diagonal edge as on a straight one, as fwidth's is not
  let psFoot = max(vec3f(length(vec2f(dpdx(psD.x), dpdy(psD.x))), length(vec2f(dpdx(psD.y), dpdy(psD.y))), length(vec2f(dpdx(psD.z), dpdy(psD.z)))), vec3f(1e-6));
  let psFacet = min(min(in.heights.x, in.heights.y), in.heights.z);
  let psFacetPx = min(min(in.heights.x / psFoot.x, in.heights.y / psFoot.y), in.heights.z / psFoot.z);
  let psSwell = 1.0 + ps.swell * (paintNoise(in.world / max(ps.swellScale, 1e-4)) * 2.0 - 1.0);
  let psWidth = vec3f(
    paintWidth(ps.width * psSwell, ps.widthFacet * psSwell, ps.widthPx, ps.shareCap, psFacet, psFoot.x),
    paintWidth(ps.width * psSwell, ps.widthFacet * psSwell, ps.widthPx, ps.shareCap, psFacet, psFoot.y),
    paintWidth(ps.width * psSwell, ps.widthFacet * psSwell, ps.widthPx, ps.shareCap, psFacet, psFoot.z));
  let psBand = vec3f(paintBand(psD.x, psWidth.x, psFoot.x, ps.edgeAa), paintBand(psD.y, psWidth.y, psFoot.y, ps.edgeAa), paintBand(psD.z, psWidth.z, psFoot.z, ps.edgeAa));
  let psFeather = vec3f(1.0) - smoothstep(psWidth, psWidth * (1.0 + ps.featherWidth), psD);
  let psBands = max(psBand, ps.feather * psFeather * psFeather);
  // each edge's up-share rides in the fraction of its corner's crowd, as (share + 1) / 4
  let psUpShare = fract(in.crowd) * 4.0 - vec3f(1.0);
  let psStrength = vec3f(
    paintStrength(in.angles.x, ps.gate, ps.ramp, psUpShare.x, ps.ridgeUp),
    paintStrength(in.angles.y, ps.gate, ps.ramp, psUpShare.y, ps.ridgeUp),
    paintStrength(in.angles.z, ps.gate, ps.ramp, psUpShare.z, ps.ridgeUp));
  let psBits = u32(in.paintMeta.w + 0.5);
  let psPicked = vec3f(f32(psBits & 1u), f32((psBits >> 1u) & 1u), f32((psBits >> 2u) & 1u));
  // breaks only where asked: a chain under ridgelines is one stroke, and 'broken' at nought is that
  let psBreakN = paintNoise(in.world / max(ps.brokenScale, 1e-4));
  let psBreak = select(1.0, select(1.0 - ps.broken * psBreakN, smoothstep(ps.broken * (1.0 - ps.taper) - 1e-4, ps.broken + (1.0 - ps.broken) * ps.taper, psBreakN), ps.taper > 0.0), ps.broken > 0.0);
  // the distance to corner i is the larger of the distances to the two edges that meet there: nought only at the corner
  let psDV = vec3f(max(psD.y, psD.z), max(psD.x, psD.z), max(psD.x, psD.y));
  let psCrowd = vec3f(
    paintCrowdFade(in.crowd.x, psDV.x, ps.fadeReach, psFacet, ps.vertexFade),
    paintCrowdFade(in.crowd.y, psDV.y, ps.fadeReach, psFacet, ps.vertexFade),
    paintCrowdFade(in.crowd.z, psDV.z, ps.fadeReach, psFacet, ps.vertexFade));
  let psCoverage = psBands * psStrength * psPicked;
  let psConvex = max(max(psCoverage.x, psCoverage.y), psCoverage.z) * psBreak * min(min(psCrowd.x, psCrowd.y), psCrowd.z);
  let psDown = smoothstep(vec3f(ps.gate), vec3f(ps.gate + max(ps.ramp, PAINT_TINY)), -in.angles);
  let psConcave = max(max(psBand.x * psDown.x, psBand.y * psDown.y), psBand.z * psDown.z);
  // the place along the nearest edge's ridgeline, from its two corners' places by the barycentrics
  let psAlong3 = vec3f(
    mix(in.along.y, in.along.z, in.bary.z / max(in.bary.y + in.bary.z, 1e-6)),
    mix(in.along.z, in.along.x, in.bary.x / max(in.bary.z + in.bary.x, 1e-6)),
    mix(in.along.x, in.along.y, in.bary.y / max(in.bary.x + in.bary.y, 1e-6)));
  let psAlong = select(select(psAlong3.z, psAlong3.y, psD.y <= psD.z), psAlong3.x, psD.x <= min(psD.y, psD.z));
  let psMarkN = paintNoise(in.world / max(ps.markScale, 1e-4) + vec3f(41.3, 7.9, 23.1));
  let psMarkK = mix(psMarkN * 2.0 - 1.0, 1.0 - 2.0 * psAlong, ps.markAlong);
  let psLit = paintLit(dot(n, normalize(frame.sunDir)), n.z, ps.sun, ps.up, ps.upPow, ps.litCut);
  let psAmount = clamp(psConvex * paintFade(psFacetPx, ps.fadePx) * ps.light * psLive * psLit, 0.0, 1.0);
`,
  },
  /**
   * The albedo with the lip mixed in, before the light and before any pattern mixes its second colour in: the lip is
   * its own absolute colour, leaning toward `markHueColour` at the stroke's head and the rock's own at its tail, its
   * value by `paintMark`; the crease darkens the albedo; the facet's value moves it a step a face.
   */
  albedo: {
    from: '  var f0 = in.albedo;\n',
    to: `  let psFacetK = in.paintMeta.x;
  let psBase = in.albedo * (1.0 + ps.facet * psLive * (2.0 * paintHash(vec3f(psFacetK * 17.3, 0.71, psFacetK * 3.1)) - 1.0));
  var psLip = mix(ps.lightColour, ps.markHueColour, 0.5 * ps.markHue * max(psMarkK, 0.0));
  psLip = mix(psLip, psBase, 0.5 * ps.markHue * max(-psMarkK, 0.0));
  psLip = clamp(psLip * paintMark(psAlong, psMarkN, ps.markValue, ps.markEnd, ps.markAlong), vec3f(0.0), vec3f(1.0));
  var f0 = mix(paintLip(psBase, psLip, psAmount), psBase * ps.darkFactor, clamp(psConcave * paintFade(psFacetPx, ps.fadePx) * ps.dark * psLive, 0.0, 1.0));
`,
  },
};

/**
 * The mirrored build's clip, put at the top of the fragment stage's body whatever header the stage has been given by the
 * other builds (the carded one's takes the facing): nothing under the water's plane gets past it, before anything is
 * shaded or sampled.
 */
const MIRROR_CLIP = '  if (in.world.z < frame.spare1) { discard; }\n';
function clipped(fragment: string): string {
  const at = fragment.indexOf('fn fsMain(');
  const open = at < 0 ? -1 : fragment.indexOf('{\n', at);
  if (open < 0) throw new Error('the mirrored build cannot be made: the scene shader no longer has a fragment stage to clip');
  return fragment.slice(0, open + 2) + MIRROR_CLIP + fragment.slice(open + 2);
}

export function sceneSource(variant: SceneVariant = {}): string {
  return sceneWith(SCENE_VERTEX, variant);
}

/**
 * The scene shader with `vertex` in place of a group's vertex stage: any
 * vertex stage that fills in a `VsOut` is lit as a group is, in the same
 * build. `sceneSource` is this with a group's own.
 */
export function sceneWith(vertex: string, { cullLights = true, points = true, shadows = true, patterned = false, toon = false, matte = false, flowing = false, coursed = false, textured = false, carded = false, coverage = false, painted = false, mirrored = false, swaying = false, surfaced = false }: SceneVariant = {}): string {
  if (coursed) flowing = true;
  let head = SCENE_HEAD, stage = vertex, material = SCENE_MATERIAL, fragment = SCENE_FRAGMENT;
  let flow = '';
  if (flowing) {
    // the flowing build is the patterned build with the flow's pieces put in: the tangents the slope turns the normal by, the kinds' fields, and the glow after the lights
    if (!vertex.includes(FLOW_SPLICES.vertex.from)) throw new Error('the flowing build needs the group\'s own vertex stage, which has the tangents to give it');
    patterned = true;
    head = spliced(head, FLOW_SPLICES.struct.from, FLOW_SPLICES.struct.to);
    stage = spliced(stage, FLOW_SPLICES.vertex.from, FLOW_SPLICES.vertex.to);
    material += FLOW_WGSL;
    fragment = spliced(spliced(spliced(fragment, FLOW_SPLICES.normal.from, FLOW_SPLICES.normal.to), FLOW_SPLICES.albedo.from, FLOW_SPLICES.albedo.to), FLOW_SPLICES.glow.from, FLOW_SPLICES.glow.to);
    flow = 'const FLOWING: bool = true;\n';
  }
  if (coursed) {
    // the coursed build is the flowing build with the course's place and heading given to the vertex stage and handed on
    const k = COURSE_SPLICES;
    head = spliced(head, k.struct.from, k.struct.to, 'coursed');
    stage = spliced(spliced(stage, k.input.from, k.input.to, 'coursed'), k.vertex.from, k.vertex.to, 'coursed');
    flow += 'const COURSED: bool = true;\n';
  }
  if (textured) {
    // the textured build is the patterned build with the ground texture's pieces put in: the array and its sampler, the placement's four floats, the sample and the two ways it is used
    if (flowing) throw new Error('the textured build cannot also be the flowing build: a surface that flows is not ground that is textured');
    if (!vertex.includes(TEXTURE_SPLICES.input.from)) throw new Error('the textured build needs the group\'s own vertex stage, which has the placement\'s texture to give it');
    patterned = true;
    const t = TEXTURE_SPLICES;
    head = spliced(spliced(head, t.bindings.from, t.bindings.to, 'textured'), t.struct.from, t.struct.to, 'textured');
    stage = spliced(spliced(stage, t.input.from, t.input.to, 'textured'), t.vertex.from, t.vertex.to, 'textured');
    fragment = spliced(spliced(fragment, t.albedo.from, t.albedo.to, 'textured'), t.shade.from, t.shade.to, 'textured');
    flow = 'const TEXTURED: bool = true;\n';
  }
  if (coverage && !carded) throw new Error('the coverage build is a carded build: nothing else has an alpha to turn into coverage');
  if (carded) {
    // the carded build puts in the card array, the uv and the cut: the sample comes first in the fragment stage, then the discard
    if (flowing) throw new Error('the carded build cannot also be the flowing build: a card is not a surface that flows');
    if (textured) throw new Error('the carded build cannot also be the textured build: a card is not ground that is textured');
    if (!vertex.includes(CARD_SPLICES.input.from)) throw new Error('the carded build needs the group\'s own vertex stage, which has the placement to give the card to');
    const c = CARD_SPLICES;
    head = spliced(spliced(head, c.bindings.from, c.bindings.to, 'carded'), c.struct.from, c.struct.to, 'carded');
    stage = spliced(spliced(stage, c.input.from, c.input.to, 'carded'), c.vertex.from, c.vertex.to, 'carded');
    if (coverage) {
      const k = CARD_COVERAGE_SPLICES;
      fragment = spliced(spliced(fragment, k.fragment.from, k.fragment.to, 'carded coverage'), k.result.from, k.result.to, 'carded coverage');
    } else fragment = spliced(fragment, c.fragment.from, c.fragment.to, 'carded');
    flow = 'const CARDED: bool = true;\n';
  }
  if (painted) {
    // the painted build is the plain or patterned build with the paint's pieces put in, toon only
    if (!toon) throw new Error('the painted build is a toon build: the paint was settled in a toon look, and a physically based look draws a painted group plain');
    if (flowing || textured || carded) throw new Error('the painted build cannot also be the flowing, textured or carded build: it takes the vertex locations and varyings they use');
    if (!vertex.includes(PAINT_SPLICES.input.from)) throw new Error('the painted build needs the group\'s own vertex stage, which has the placement to give the paint to');
    const k = PAINT_SPLICES;
    head = spliced(spliced(head, k.bindings.from, k.bindings.to, 'painted'), k.struct.from, k.struct.to, 'painted');
    stage = spliced(spliced(stage, k.input.from, k.input.to, 'painted'), k.vertex.from, k.vertex.to, 'painted');
    material += PAINT_UNIFORM_WGSL + PAINT_WGSL + PAINT_NOISE_WGSL;
    fragment = spliced(spliced(fragment, k.measure.from, k.measure.to, 'painted'), k.albedo.from, k.albedo.to, 'painted');
    flow = 'const PAINTED: bool = true;\n';
  }
  if (swaying) {
    // the swaying build is the plain or patterned build with the placement moved by the wind where it is put into the world
    if (flowing || textured || carded || painted) throw new Error('the swaying build cannot also be the flowing, textured, carded or painted build: each is a build of its own and none is needed with sway');
    if (!vertex.includes(SWAY_SPLICES.scene.from)) throw new Error('the swaying build needs the group\'s own vertex stage, which puts the placement into the world for it to move');
    stage = spliced(stage, SWAY_SPLICES.scene.from, SWAY_SPLICES.scene.to, 'swaying');
    material += GRASS_HASH_WGSL + GROUND_NOISE_WGSL + SWAY_WGSL + (surfaced ? SWAY_BINDINGS_THIRD_WGSL : SWAY_BINDINGS_WGSL);
    flow += 'const SWAYING: bool = true;\n';
  }
  if (surfaced) {
    // the surfaced build is the plain build, or the swaying one, with the surface's pieces put in, each where the scene shader would have used its one colour
    if (toon) throw new Error('the surfaced build is a physically based build: a toon look draws a surfaced group plain');
    if (patterned || flowing || textured || carded || painted) throw new Error('the surfaced build cannot also be the patterned, flowing, textured, carded or painted build: it takes the vertex locations and varyings they use');
    if (!vertex.includes(SURFACE_SPLICES.input.from)) throw new Error('the surfaced build needs the group\'s own vertex stage, which has the mesh\'s surface to give it');
    const k = SURFACE_SPLICES;
    const put = (text: string, ...ats: { from: string; to: string }[]) => ats.reduce((t, a) => spliced(t, a.from, a.to, 'surfaced'), text);
    head = put(head, k.bindings, k.struct);
    stage = put(stage, k.input, k.vertex);
    material += SURFACE_MATERIAL_WGSL;
    fragment = put(fragment, k.normal, k.rough, k.albedo, k.sun, k.round, k.gather, k.points, k.shut, k.sky, k.glow);
    flow += 'const SURFACED: bool = true;\n';
  }
  if (mirrored) {
    fragment = clipped(fragment);
    flow += 'const MIRRORED: bool = true;\n';
  }
  return `const CULL_BY_RADIUS: bool = ${cullLights};\nconst POINT_LIGHTS: bool = ${points};\n`
    + `const SHADOWS: bool = ${shadows};\nconst PATTERNED: bool = ${patterned};\nconst TOON: bool = ${toon};\nconst MATTE_ONLY: bool = ${matte};\n`
    + `const SPOT_SLOTS: u32 = ${SPOT_SHADOWS}u;\n` + flow + head + stage + material + fragment;
}

/**
 * The clear pass's shader: the scene shader's head and a group's own vertex stage, with the flowing build's tangents
 * in both, the flow's WGSL for the waves, and clear water's fragment stage (`clear.ts`), which reads what is under the
 * water from bindings of its own in a second group. Its own text, so no build of the scene shader changes by a byte.
 */
export function clearSource(shadows = true): string {
  const head = spliced(
    spliced(SCENE_HEAD, FLOW_SPLICES.struct.from, FLOW_SPLICES.struct.to, 'clear'),
    CLEAR_STRUCT_SPLICE.from,
    CLEAR_STRUCT_SPLICE.to,
    'clear swell',
  );
  const stage = CLEAR_VERTEX_SPLICES.reduce(
    (text, s) => spliced(text, s.from, s.to, 'clear waves'),
    spliced(SCENE_VERTEX, FLOW_SPLICES.vertex.from, FLOW_SPLICES.vertex.to, 'clear'),
  );
  return `const CULL_BY_RADIUS: bool = true;\nconst POINT_LIGHTS: bool = false;\n`
    + `const SHADOWS: bool = ${shadows};\nconst PATTERNED: bool = true;\nconst TOON: bool = true;\nconst MATTE_ONLY: bool = false;\n`
    + `const SPOT_SLOTS: u32 = ${SPOT_SHADOWS}u;\nconst CLEAR: bool = true;\n` + head + stage + FLOW_WGSL + CLEAR_FRAGMENT;
}

/**
 * The depth pass a shadow map is rendered with: the same instanced
 * placements, the same vertex layout for position and matrix, and nothing
 * else — no normals, no material, no fragment stage. One matrix in.
 */
export const DEPTH_WGSL = `
@group(0) @binding(0) var<uniform> viewProj: mat4x4f;
@vertex fn vsMain(
  @location(0) position: vec3f,
  @location(4) m0: vec4f, @location(5) m1: vec4f, @location(6) m2: vec4f, @location(7) m3: vec4f,
) -> @builtin(position) vec4f {
  let model = mat4x4f(m0, m1, m2, m3);
  return viewProj * (model * vec4f(position, 1.0));
}
`;

/**
 * The depth pass for a group that sways: `DEPTH_WGSL` with the placement moved by the wind where it is put into the world,
 * exactly as the swaying scene build moves it (`SWAY_SPLICES`), so a shadow and a contact shade bend with the tree.
 */
export const DEPTH_SWAY_WGSL = spliced(DEPTH_WGSL, SWAY_SPLICES.depth.from, SWAY_SPLICES.depth.to, 'swaying depth') + GRASS_HASH_WGSL + GROUND_NOISE_WGSL + SWAY_WGSL + SWAY_BINDINGS_WGSL;

/**
 * The depth pass for a card group: `DEPTH_WGSL` with the card's uv, layer and cut, and a fragment stage that throws
 * away what the carded colour build does (`DEPTH_CUT_SPLICES`, in `cards.ts`).
 */
export const DEPTH_CUT_WGSL = Object.values(DEPTH_CUT_SPLICES).reduce((text, s) => spliced(text, s.from, s.to, 'card depth'), DEPTH_WGSL);

/**
 * Effects: explosions, muzzle flashes, the bright things a game draws over
 * everything else. Additive, depth-tested but never depth-writing, so no
 * layer rejects another and the overdraw is real.
 *
 * A screen-filling layer costs 0.045 ms through this and 0.147 ms through a
 * shader doing the material's work — so effects get their own stage, and it
 * is worth about three times its own weight.
 */
export const EFFECT_WGSL = FINITE_WGSL + `
/**
 * A global tint over the whole batch, for a ladder that wants to fade them,
 * and the viewport's aspect — a quad square in clip space is an ellipse on a
 * wide screen, and a glow has to be round.
 */
struct Effect { tint: vec3f, aspect: f32 };
/**
 * One layer: where its middle is in clip space, how big, how bright, what
 * colour, and how hard its edge is. Colour is per quad rather than per batch
 * so that a white muzzle flash, a cyan trail and an orange explosion are one
 * draw — the first game built on this needed all three in the same frame.
 */
struct Quad { centre: vec2f, size: f32, brightness: f32, colour: vec3f, sharp: f32 };
@group(0) @binding(0) var<uniform> fx: Effect;
@group(0) @binding(1) var<storage, read> quads: array<Quad>;

struct Out {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
  @location(1) tint: vec3f,
  @location(2) sharp: f32,
};

@vertex fn vsMain(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> Out {
  var corners = array<vec2f, 6>(
    vec2f(-1.0, -1.0), vec2f(1.0, -1.0), vec2f(-1.0, 1.0),
    vec2f(-1.0, 1.0), vec2f(1.0, -1.0), vec2f(1.0, 1.0),
  );
  let q = quads[i];
  let p = corners[v];
  var out: Out;
  out.pos = vec4f(q.centre + p * q.size * vec2f(1.0 / max(fx.aspect, 1e-3), 1.0), 0.0, 1.0);
  out.uv = p;
  out.tint = q.colour * q.brightness;
  out.sharp = max(q.sharp, 0.05);
  return out;
}

@fragment fn fsMain(in: Out) -> @location(0) vec4f {
  // sharp = 1 is the plain fade; higher pulls the light into a hot core.
  // One less the step up, not a step from one down to nought: the same
  // curve, and a smoothstep with its edges the wrong way round is whatever
  // the compiler makes of it.
  let a = pow(1.0 - smoothstep(0.0, 1.0, length(in.uv)), in.sharp);
  let c = finite(fx.tint * in.tint * a);
  return vec4f(c, a);
}
`;

/**
 * The post chain, and the composite that ends it.
 *
 * Three fragment passes over one fullscreen triangle. The bright pass reads
 * the HDR frame at a quarter of its size, keeps what is over a threshold
 * with a soft knee under it, and writes a quarter-size bloom texture; two
 * blur passes take that texture back and forth through a nine-tap Gaussian,
 * once across and once down; and the composite adds the blurred bloom back
 * onto the frame, tonemaps, darkens the corners and adds grain. Quarter
 * size, because bloom is by definition soft and a blur at full size is
 * sixteen times the work for an edge nobody can see.
 *
 * The composite is the same tonemap the renderer always had, with the
 * bloom added before it — so a light that is clipped white in the frame
 * spills a colour, which is what bloom is for — and the vignette and the
 * grain after it, on the displayable value, where they are meant to be
 * seen.
 */
const POST_VERT = `
struct VsOut { @builtin(position) pos: vec4f, @location(0) uv: vec2f };
@vertex fn vsMain(@builtin(vertex_index) i: u32) -> VsOut {
  let p = vec2f(f32((i << 1u) & 2u), f32(i & 2u));
  var out: VsOut;
  out.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}
`;

/**
 * The knobs: bloom strength, the luminance it starts at, how soft the start
 * is, how dark the corners go, how much grain, the time the grain rolls on,
 * and the source's texel size for the bright pass to sample around.
 */
const POST_STRUCT = `
struct Post { bloom: f32, threshold: f32, knee: f32, vignette: f32, grain: f32, time: f32, texelX: f32, texelY: f32, tone: f32, dither: f32, _p1: f32, _p2: f32 };
`;

export const BRIGHT_WGSL = POST_VERT + POST_STRUCT + FINITE_WGSL + `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> post: Post;

@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  // four bilinear taps a half-texel out from the middle of the quarter-size
  // pixel: a 4x4 box of the source for four fetches
  let t = vec2f(post.texelX, post.texelY);
  // each held as it is read: one tap of infinity would otherwise be the
  // whole sum, and the weight below is infinity over infinity
  var c = finite(textureSample(src, samp, in.uv + vec2f(-1.0, -1.0) * t).rgb);
  c += finite(textureSample(src, samp, in.uv + vec2f(1.0, -1.0) * t).rgb);
  c += finite(textureSample(src, samp, in.uv + vec2f(-1.0, 1.0) * t).rgb);
  c += finite(textureSample(src, samp, in.uv + vec2f(1.0, 1.0) * t).rgb);
  c *= 0.25;
  // a soft knee under the threshold, so a light does not switch on its bloom
  // as it crosses a line
  let lum = dot(c, vec3f(0.2126, 0.7152, 0.0722));
  let knee = max(post.knee, 1e-3);
  let soft = clamp(lum - post.threshold + knee, 0.0, 2.0 * knee);
  let w = max(lum - post.threshold, soft * soft / (4.0 * knee)) / max(lum, 1e-4);
  return vec4f(c * max(w, 0.0), 1.0);
}
`;

/** Direction and texel size: one buffer for across, one for down. */
export const BLUR_WGSL = POST_VERT + `
struct Blur { dir: vec2f, texel: vec2f };
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> blur: Blur;

@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  // nine taps of a Gaussian with sigma about two texels, bilinear so each
  // tap is really two
  let step = blur.dir * blur.texel;
  var c = textureSample(src, samp, in.uv).rgb * 0.2270;
  let w = array<f32, 4>(0.1945, 0.1216, 0.0541, 0.0162);
  for (var i = 1; i <= 4; i++) {
    let o = step * f32(i) * 1.5;
    c += textureSample(src, samp, in.uv + o).rgb * w[i - 1];
    c += textureSample(src, samp, in.uv - o).rgb * w[i - 1];
  }
  return vec4f(c, 1.0);
}
`;

/**
 * Fog with a volume: the view ray marched, the sun's shadow map sampled at
 * every step, the result written half-size and blended over the frame.
 *
 * The ray is built from the camera's basis so that its view-space z is
 * exactly -1, which makes the march parameter the same view depth the depth
 * buffer holds: a step is a step toward the surface, and where the surface
 * is, the march stops. The start of the march is dithered per pixel and per
 * frame, because twenty-four even steps through a shaft of light is
 * twenty-four visible bands, and the same twenty-four started at a random
 * offset is noise that a half-size texture and a bilinear upsample turn back
 * into smoke.
 *
 * Output is scattered light in rgb and transmittance in alpha, which is
 * exactly what a `one`/`src-alpha` blend wants: the frame is multiplied by
 * what got through and the scattered light is added on top.
 */
export const FOG_WGSL = POST_VERT + FINITE_WGSL + `
const CONE_SLOTS: u32 = ${SPOT_SHADOWS}u;
/**
 * How many lamps one ray may carry through its march.
 *
 * The cones are tested once per ray against the whole ray rather than once
 * per step, and only the survivors go into the march: sixteen tests up front
 * instead of sixteen at every one of twenty-eight steps. That is the
 * difference between the cones costing 3.1 ms a frame and costing a quarter
 * of one — the shadow samples were never the expense, the arithmetic of
 * asking sixteen lamps twenty-eight times whether they were near was.
 *
 * Eight of them, and which eight matters. The lamps handed in are the ones
 * nearest the *truck*, which for a ray that passes near the truck is very
 * nearly all of them — so taking the first eight would drop lamps the ray
 * goes straight through in favour of lamps it merely passes. Each is scored
 * by how far into its reach the ray comes, and a better one displaces the
 * worst.
 */
const CONE_LIVE: i32 = 8;
${FOG_STRUCT_WGSL}/**
 * A light that throws a cone through the mist: where it is, which way it
 * points, how wide, what colour, and the map it casts by. Its own shadow
 * matrix travels with it rather than being looked up in the scene's Shadows
 * block, so the fog pass needs one buffer for the lot and knows nothing
 * about how the scene numbers its lights.
 */
struct Cone {
  view: mat4x4f,
  position: vec3f, radius: f32,
  direction: vec3f, cosOuter: f32,
  colour: vec3f, cosInner: f32,
  layer: f32, _p0: f32, _p1: f32, _p2: f32,
};

@group(0) @binding(0) var depthTex: texture_depth_2d;
@group(0) @binding(1) var sunShadow: texture_depth_2d;
@group(0) @binding(2) var cmp: sampler_comparison;
@group(0) @binding(3) var<uniform> fog: Fog;
@group(0) @binding(4) var<uniform> cones: array<Cone, CONE_SLOTS>;
@group(0) @binding(5) var spotShadow: texture_depth_2d_array;

${FOG_PHASE_WGSL}
/**
 * Where along the reach the fog starts tapering off, as a fraction of it.
 * The last third, which at the arena's nine thousand is three thousand units
 * of gradient — long enough that the eye reads it as the mist thinning with
 * distance rather than as the end of anything.
 */
const REACH_FADE: f32 = 0.66;

/** A hash of the pixel and the frame: the march's starting offset. */
fn dither(p: vec3f) -> f32 {
  var q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yzx + 33.33);
  return fract((q.x + q.y) * q.z);
}

@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  // this pass is half size; the depth it reads is not
  let dims = vec2i(textureDimensions(depthTex));
  let coord = min(vec2i(in.pos.xy) * 2, dims - vec2i(1));
  let z = textureLoad(depthTex, coord, 0);

  let ndc = vec2f(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0);
  let vx = (ndc.x + 2.0 * fog.lens.x) * fog.tanHalf * fog.aspect;
  let vy = (ndc.y + 2.0 * fog.lens.y) * fog.tanHalf;
  // view-space z of -1, so t is the view depth the buffer above is in
  let ray = fog.right * vx + fog.up * vy - fog.back;
  let span = length(ray);
  let dir = ray / span;

  // the projection in camera.ts, undone; at a cleared depth of one this is
  // the far plane, which is why nothing drawn needs no special case
  let surface = fog.near / max(1.0 + z * (fog.near - fog.far) / fog.far, 1e-6);
  // how far the march would go if nothing stopped it, and where it does stop
  let far = fog.march.x / span;
  let end = min(surface, far);
  let steps = i32(fog.lens.z);
  let dt = end / f32(steps);
  let segment = dt * span;
  let start = dither(vec3f(in.pos.xy, fog.when.x));
  let p = phase(dot(dir, fog.sunDir), fog.lens.w);

  // Which lamps this ray could pass through the light of at all: the
  // closest the ray ever comes to each, against that lamp's reach.
  let count = i32(fog.when.y);
  var near: array<i32, CONE_LIVE>;
  var nearScore: array<f32, CONE_LIVE>;
  var nearCount = 0;
  let endWorld = end * span;
  for (var c = 0; c < count; c++) {
    let w = cones[c].position - fog.camPos;
    let tc = clamp(dot(w, dir), 0.0, endWorld);
    let off = w - dir * tc;
    let d2 = dot(off, off);
    let r2 = cones[c].radius * cones[c].radius;
    if (d2 > r2) { continue; }
    // nought where the ray runs through the lamp, one where it grazes the
    // edge of its reach and the lamp has nothing left to give
    let score = d2 / r2;
    if (nearCount < CONE_LIVE) {
      near[nearCount] = c; nearScore[nearCount] = score; nearCount = nearCount + 1;
    } else {
      var worst = 0;
      var worstScore = nearScore[0];
      for (var j = 1; j < CONE_LIVE; j++) {
        if (nearScore[j] > worstScore) { worstScore = nearScore[j]; worst = j; }
      }
      if (score < worstScore) { near[worst] = c; nearScore[worst] = score; }
    }
  }

  var through = 1.0;
  var scattered = vec3f(0.0);
  for (var i = 0; i < steps; i++) {
    let t = (f32(i) + start) * dt;
    let at = fog.camPos + ray * t;
    // exponential over the height, flat below the base: a layer that lies
    // in the hollows and thins out over the hills
    var density = fog.density * exp(-max(at.z - fog.base, 0.0) / fog.height);
    // A march that runs out of reach rather than running into something has
    // to taper, or the fog stops dead at a fixed distance from the eye —
    // and the set of points a fixed distance from the eye is a sphere,
    // which is an arc ruled across the frame, straight enough over a narrow
    // view to look like somebody drew it. Ramp the density down over the
    // last of the reach. A ray that meets a surface first never gets far
    // enough along to notice, and two neighbouring rays, one stopped by a
    // surface and one not, taper by nearly the same amount — so this softens
    // the end of the march without putting an edge where the two kinds meet.
    density *= 1.0 - smoothstep(REACH_FADE, 1.0, t / far);
    if (density > 1e-9) {
      var lit = 1.0;
      if (fog.march.w > 0.5) {
        let sp = fog.sun * vec4f(at, 1.0);
        let uv = vec2f(sp.x, -sp.y) * 0.5 + 0.5;
        // outside the map is lit: the box the sun map covers is not the world
        if (all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0)) && sp.z >= 0.0 && sp.z <= 1.0) {
          lit = textureSampleCompareLevel(sunShadow, cmp, uv, sp.z - fog.march.z);
        }
      }
      // What the lamps put into the air here. Each is the scene's own fall
      // and cone, so a beam in the mist ends where the beam on the road
      // ends, and each reads its own shadow map, so the cone is cut by
      // whatever stands in it — which is the difference between a light with
      // a shaft and a light with a smudge round it. Only the lamps this ray
      // was found to pass near are in the loop at all.
      var lamps = vec3f(0.0);
      let half = max(fog.when.z, 1e-6);
      for (var k = 0; k < nearCount; k++) {
        let L = cones[near[k]];
        let toLight = L.position - at;
        let d2 = dot(toLight, toLight);
        if (d2 > L.radius * L.radius) { continue; }
        let dist = sqrt(max(d2, 1e-8));
        let pl = toLight / dist;
        let cone = smoothstep(L.cosOuter, L.cosInner, dot(-pl, L.direction));
        if (cone <= 0.0) { continue; }
        let window = clamp(1.0 - d2 / (L.radius * L.radius), 0.0, 1.0);
        let atten = window * window / (1.0 + d2 / (half * half));
        var seen = 1.0;
        let sp = L.view * vec4f(at, 1.0);
        if (sp.w > 0.0) {
          let ndc = sp.xyz / sp.w;
          let uv = vec2f(ndc.x, -ndc.y) * 0.5 + 0.5;
          if (all(uv >= vec2f(0.0)) && all(uv <= vec2f(1.0)) && ndc.z <= 1.0 && ndc.z >= 0.0) {
            seen = textureSampleCompareLevel(spotShadow, cmp, uv, i32(L.layer), ndc.z - fog.when.w);
          }
        }
        lamps += L.colour * (atten * cone * seen * phase(dot(dir, pl), fog.lens.w));
      }
      let light = fog.colour * (fog.march.y + fog.sunColour * lit * p + lamps * fog.lamps.x);
      let taken = 1.0 - exp(-density * segment);
      scattered += through * taken * light;
      through *= 1.0 - taken;
    }
  }
  return vec4f(finite(scattered), through);
}
`;

/**
 * The fog's march over a multisampled depth, for a frame drawn with four
 * samples a pixel: the same march reading each pixel's first sample, since a
 * depth cannot be resolved and the march is at half the frame, where one
 * sample is as good as four. The load takes a sample where the plain march's
 * takes a level, and it is sample nought for level nought, so only the
 * declaration differs; and it is derived here and not written twice, so the
 * two cannot drift apart.
 */
export const FOG_MSAA_WGSL = multisampledFog(FOG_WGSL);

/** The march with its depth declared multisampled; throws if the declaration is not where it was. */
export function multisampledFog(source: string): string {
  const plain = 'var depthTex: texture_depth_2d;';
  if (!source.includes(plain)) throw new Error('the fog no longer declares its depth as it did, so its multisampled build cannot be made from it');
  return source.replace(plain, 'var depthTex: texture_depth_multisampled_2d;');
}

/**
 * The multisampled scene depth made one sample a pixel, for the particles and
 * sprites that are drawn after the fog and so after the samples are gone: a
 * depth cannot be resolved by the pass, so a pass of its own writes the
 * nearest of a pixel's four samples as that pixel's depth. The nearest, so
 * that smoke behind a hill is hidden along the hill's edge, where a pixel is
 * part hill, rather than showing through a rim of it; a puff in front of the
 * hill is in front of every sample and is not touched by the choice. The
 * count is the renderer's `SAMPLES`, handed in since this file cannot see it.
 */
export const depthResolveSource = (samples: number) => POST_VERT + `
@group(0) @binding(0) var depthTex: texture_depth_multisampled_2d;
@fragment fn fsMain(in: VsOut) -> @builtin(frag_depth) f32 {
  let at = vec2i(in.pos.xy);
  var nearest = textureLoad(depthTex, at, 0);
  for (var s = 1; s < ${samples}; s++) { nearest = min(nearest, textureLoad(depthTex, at, s)); }
  return nearest;
}
`;

/**
 * Antialiasing after the fact, for a machine that cannot afford four samples
 * a pixel: FXAA 3.11, Timothy Lottes' fast approximate antialiasing, at its
 * default quality (preset 12, five steps along an edge), over the
 * finished frame as it is shown. It finds where the contrast between a pixel
 * and its neighbours says an edge runs, which way, and how far along it the
 * edge ends, and reads the frame again that far across the edge: a stair
 * becomes a ramp. It sees only the picture, so it also softens a little of
 * what is sharp on purpose, such as a toon band's edge or text drawn into the
 * frame; four samples a pixel smooth only where geometry covers part of one.
 *
 * On the value as shown, after the tone map and the gamma, because that is
 * where a contrast is the one the eye sees; and after the grain, which is
 * well under its thresholds and is left as it was. A pixel with no edge
 * through it is loaded, not sampled, and so given back to the bit.
 */
export const FXAA_WGSL = POST_VERT + `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;

// How much of a pixel's own contrast with its neighbours, a line too thin to
// have an edge to follow, is smoothed; the contrast, as a share of the
// brightest neighbour, under which a pixel is left alone; and the least
// contrast that is ever an edge, so the dark is not searched for noise.
const SUBPIX: f32 = 0.75;
const EDGE_THRESHOLD: f32 = 0.166;
const EDGE_THRESHOLD_MIN: f32 = 0.0833;
// how far each step of the search along an edge goes, in pixels
const STEPS = array<f32, 5>(1.0, 1.5, 2.0, 4.0, 12.0);

fn luma(c: vec3f) -> f32 { return dot(c, vec3f(0.299, 0.587, 0.114)); }
fn lumaAt(uv: vec2f) -> f32 { return luma(textureSampleLevel(src, samp, uv, 0.0).rgb); }

@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  let texel = 1.0 / vec2f(textureDimensions(src));
  let centre = textureLoad(src, vec2i(in.pos.xy), 0);
  let uv = in.pos.xy * texel;
  let lumaM = luma(centre.rgb);
  let lumaS = lumaAt(uv + vec2f(0.0, texel.y));
  let lumaE = lumaAt(uv + vec2f(texel.x, 0.0));
  let lumaN = lumaAt(uv - vec2f(0.0, texel.y));
  let lumaW = lumaAt(uv - vec2f(texel.x, 0.0));
  let rangeMax = max(max(lumaN, lumaW), max(lumaE, max(lumaS, lumaM)));
  let rangeMin = min(min(lumaN, lumaW), min(lumaE, min(lumaS, lumaM)));
  let range = rangeMax - rangeMin;
  if (range < max(EDGE_THRESHOLD_MIN, rangeMax * EDGE_THRESHOLD)) { return centre; }

  let lumaNW = lumaAt(uv + vec2f(-texel.x, -texel.y));
  let lumaSE = lumaAt(uv + vec2f(texel.x, texel.y));
  let lumaNE = lumaAt(uv + vec2f(texel.x, -texel.y));
  let lumaSW = lumaAt(uv + vec2f(-texel.x, texel.y));
  // which way the edge runs: across, where the rows differ most, or down
  let lumaNS = lumaN + lumaS;
  let lumaWE = lumaW + lumaE;
  let edgeHorz = abs(-2.0 * lumaW + lumaNW + lumaSW) + abs(-2.0 * lumaM + lumaNS) * 2.0 + abs(-2.0 * lumaE + lumaNE + lumaSE);
  let edgeVert = abs(-2.0 * lumaS + lumaSW + lumaSE) + abs(-2.0 * lumaM + lumaWE) * 2.0 + abs(-2.0 * lumaN + lumaNW + lumaNE);
  let horzSpan = edgeHorz >= edgeVert;
  // the neighbour across the edge on each side, and which side it is on
  let lN = select(lumaW, lumaN, horzSpan);
  let lS = select(lumaE, lumaS, horzSpan);
  let gradientN = lN - lumaM;
  let gradientS = lS - lumaM;
  let pairN = abs(gradientN) >= abs(gradientS);
  let gradient = max(abs(gradientN), abs(gradientS));
  var lengthSign = select(texel.x, texel.y, horzSpan);
  if (pairN) { lengthSign = -lengthSign; }
  let lumaNN = select(lS + lumaM, lN + lumaM, pairN);
  // how much the pixel stands out from all eight, for a line too thin to follow
  let subpixB = ((lumaNS + lumaWE) * 2.0 + lumaNW + lumaSW + lumaNE + lumaSE) * (1.0 / 12.0) - lumaM;
  let subpixC = clamp(abs(subpixB) / range, 0.0, 1.0);
  let subpixF = (-2.0 * subpixC + 3.0) * subpixC * subpixC;

  // along the edge each way, half a pixel across it, until the contrast says it has ended
  var posB = uv;
  if (horzSpan) { posB.y += lengthSign * 0.5; } else { posB.x += lengthSign * 0.5; }
  let offNP = select(vec2f(0.0, texel.y), vec2f(texel.x, 0.0), horzSpan);
  var posN = posB - offNP * STEPS[0];
  var posP = posB + offNP * STEPS[0];
  let gradientScaled = gradient * 0.25;
  let lumaMLTZero = lumaM - lumaNN * 0.5 < 0.0;
  var lumaEndN = lumaAt(posN) - lumaNN * 0.5;
  var lumaEndP = lumaAt(posP) - lumaNN * 0.5;
  var doneN = abs(lumaEndN) >= gradientScaled;
  var doneP = abs(lumaEndP) >= gradientScaled;
  if (!doneN) { posN -= offNP * STEPS[1]; }
  if (!doneP) { posP += offNP * STEPS[1]; }
  for (var i = 2; i < 5; i++) {
    if (doneN && doneP) { break; }
    if (!doneN) { lumaEndN = lumaAt(posN) - lumaNN * 0.5; }
    if (!doneP) { lumaEndP = lumaAt(posP) - lumaNN * 0.5; }
    doneN = abs(lumaEndN) >= gradientScaled;
    doneP = abs(lumaEndP) >= gradientScaled;
    if (!doneN) { posN -= offNP * STEPS[i]; }
    if (!doneP) { posP += offNP * STEPS[i]; }
  }

  // the nearer end of the edge says how far across it to read, if the edge
  // there goes the way this pixel's does; the subpixel term, if it says more
  let dstN = select(uv.x - posN.x, uv.y - posN.y, !horzSpan);
  let dstP = select(posP.x - uv.x, posP.y - uv.y, !horzSpan);
  let directionN = dstN < dstP;
  let goodSpan = select((lumaEndP < 0.0) != lumaMLTZero, (lumaEndN < 0.0) != lumaMLTZero, directionN);
  let pixelOffset = 0.5 - min(dstN, dstP) / (dstP + dstN);
  let offset = max(select(0.0, pixelOffset, goodSpan), subpixF * subpixF * SUBPIX);
  var p = uv;
  if (horzSpan) { p.y += offset * lengthSign; } else { p.x += offset * lengthSign; }
  return vec4f(textureSampleLevel(src, samp, p, 0.0).rgb, 1.0);
}
`;

/** The half-size fog, read back up to the frame's size and blended over it. */
export const FOG_BLEND_WGSL = POST_VERT + `
@group(0) @binding(0) var fogTex: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  return textureSample(fogTex, samp, in.uv);
}
`;

/** Tonemap one source to the canvas, with the bloom, the vignette and the grain. */
export const COMPOSITE_WGSL = POST_VERT + POST_STRUCT + FINITE_WGSL + SOFT_TONE_WGSL + DITHER_WGSL + `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var bloom: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var<uniform> post: Post;

fn hash(p: vec2f) -> f32 {
  let h = dot(p, vec2f(127.1, 311.7));
  return fract(sin(h) * 43758.5453);
}

@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  // held before the tone map: infinity over infinity and one is not a
  // number, and showed as black where it should have been the whitest thing
  // in the frame
  var c = finite(textureLoad(src, vec2i(in.pos.xy), 0).rgb);
  c += finite(textureSample(bloom, samp, in.uv).rgb) * post.bloom;
  // the filmic curve, which holds a bright colour short of white and pulls it toward grey as it goes; or the colour
  // straight, held at white, for a flat bright world whose colours are what was chosen
  var m = c / (c + vec3f(1.0));
  if (post.tone > 0.5) {
    m = min(c, vec3f(1.0));
  }
  // or straight with a shoulder, which keeps a bright colour's hue where the clamp turns it (see softTone in toon.ts)
  if (post.tone > 1.5) {
    m = softTone(c);
  }
  // the corners: the distance from the middle, over the half-diagonal, so a
  // corner is one whatever the frame's shape
  let r = length(in.uv - vec2f(0.5)) / 0.7071;
  m *= 1.0 - post.vignette * smoothstep(0.35, 1.05, r);
  var d = pow(clamp(m, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
  // grain, on the displayed value, rolling with the time so it does not sit
  // still on the screen; strongest in the midtones and nothing in the black
  // and the white, like film. Added under the gamma it lifted every black
  // pixel it landed on to a grey, and a night sky was a grey haze.
  let g = hash(in.pos.xy + vec2f(post.time * 60.0, post.time * 37.0)) - 0.5;
  let l = dot(d, vec3f(0.2126, 0.7152, 0.0722));
  d += vec3f(g * post.grain * 4.0 * l * (1.0 - l));
  // the dither, a step or so of the screen's eight bits from the pixel alone, so a gentle gradient is not drawn in bands
  // (dither.ts); with none asked the branch is skipped and the value is what it was
  if (post.dither > 0.0) {
    d += vec3f(post.dither * ditherAt(vec2u(in.pos.xy)) / DITHER_STEPS);
  }
  return vec4f(clamp(d, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;

/**
 * The focus (focus.ts), in three passes over the frame before the post chain sees it, so the bloom, the tone, the
 * vignette and the grain are laid on what the lens blurred, as they would be on a photograph.
 *
 * The first takes the frame to half its size and each half-size pixel's circle of confusion with it, in alpha: the
 * circle of the nearest of four of the frame's pixels, so a thing in front keeps its own circle at its edge, and the
 * mean of those of the four whose circles are within a half-size pixel of it.
 */
/**
 * The scene's depth as the focus reads it, at binding 1: at one sample a pixel the frame's own; at several the
 * multisampled depth the scene pass drew, and the nearest of a pixel's samples, as `depthResolveSource` takes, so a
 * pixel that is part sharp thing and part blurred background is the sharp thing's and keeps the edge its samples drew.
 */
function focusDepthRead(samples: number): string {
  if (samples <= 1) return `
@group(0) @binding(1) var depthTex: texture_depth_2d;
fn depthAt(at: vec2i) -> f32 { return textureLoad(depthTex, at, 0); }
fn depthSpan(at: vec2i) -> vec2f { let z = textureLoad(depthTex, at, 0); return vec2f(z, z); }
`;
  return `
@group(0) @binding(1) var depthTex: texture_depth_multisampled_2d;
fn depthAt(at: vec2i) -> f32 {
  var nearest = textureLoad(depthTex, at, 0);
  for (var s = 1; s < ${samples}; s++) { nearest = min(nearest, textureLoad(depthTex, at, s)); }
  return nearest;
}
fn depthSpan(at: vec2i) -> vec2f {
  var span = vec2f(textureLoad(depthTex, at, 0));
  for (var s = 1; s < ${samples}; s++) {
    let z = textureLoad(depthTex, at, s);
    span = vec2f(min(span.x, z), max(span.y, z));
  }
  return span;
}
`;
}

export const focusDownSource = (samples: number) => POST_VERT + FINITE_WGSL + focusDepthRead(samples) + `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var<uniform> focus: Focus;
` + FOCUS_WGSL + `
@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  let at = vec2i(in.pos.xy) * 2;
  let last = vec2i(textureDimensions(depthTex)) - 1;
  // each pixel's circle at its nearest sample and at its furthest, which at one sample are the same
  var furthest: array<f32, 4>;
  var nearest = 1e30;
  for (var k = 0; k < 4; k++) {
    let span = depthSpan(min(at + vec2i(k & 1, k >> 1), last));
    nearest = min(nearest, coc(focusDepth(span.x)));
    furthest[k] = coc(focusDepth(span.y));
  }
  // the colour of those of the four wholly about as near as the nearest: a half-size pixel across a near thing's edge
  // is the near thing's, and not part what is behind it, which the near thing's blur would carry in as a lighter band;
  // at four samples a pixel the edge's own pixels are part each, and are left out too. With none of the four wholly
  // near, the half-size pixel is what is behind: the nearest circle of their furthest samples, and all four's colour.
  var c = vec3f(0.0);
  var all = vec3f(0.0);
  var n = 0.0;
  var behind = 1e30;
  for (var k = 0; k < 4; k++) {
    let colour = finite(textureLoad(src, min(at + vec2i(k & 1, k >> 1), last), 0).rgb);
    all += colour;
    behind = min(behind, furthest[k]);
    if (furthest[k] <= nearest + 1.0) {
      c += colour;
      n += 1.0;
    }
  }
  if (n == 0.0) { return vec4f(all * 0.25, behind); }
  return vec4f(c / n, nearest);
}
`;
export const FOCUS_DOWN_WGSL = focusDownSource(1);

/**
 * How far something blurred in front reaches, for the gather to know where to look for it: the most any near pixel's
 * circle is, over every half-size pixel within the largest circle, at a quarter of the frame's size. Two passes, across
 * and then down, so a square of the largest circle is a row and a column of reads and not their product.
 */
export const FOCUS_REACH_ACROSS_WGSL = POST_VERT + `
@group(0) @binding(0) var half: texture_2d<f32>;
@group(0) @binding(1) var<uniform> focus: Focus;
` + FOCUS_WGSL + `
@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  let q = vec2i(in.pos.xy);
  let r = i32(ceil(focus.radius));
  let last = vec2i(textureDimensions(half)) - 1;
  var m = 0.0;
  for (var x = 2 * q.x - r; x <= 2 * q.x + 1 + r; x++) {
    m = max(m, -textureLoad(half, vec2i(clamp(x, 0, last.x), min(q.y, last.y)), 0).a);
  }
  return vec4f(m, 0.0, 0.0, 1.0);
}
`;
export const FOCUS_REACH_DOWN_WGSL = POST_VERT + `
@group(0) @binding(0) var across: texture_2d<f32>;
@group(0) @binding(1) var<uniform> focus: Focus;
` + FOCUS_WGSL + `
@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  let q = vec2i(in.pos.xy);
  let r = i32(ceil(focus.radius));
  let last = vec2i(textureDimensions(across)) - 1;
  var m = 0.0;
  for (var y = 2 * q.y - r; y <= 2 * q.y + 1 + r; y++) {
    m = max(m, textureLoad(across, vec2i(min(q.x, last.x), clamp(y, 0, last.y)), 0).r);
  }
  return vec4f(m, 0.0, 0.0, 1.0);
}
`;

/**
 * The second gathers at half size, as a lens scatters, into two layers. Each tap counts where its own circle reaches
 * this pixel.
 *
 * The first layer is each pixel blurred by its own circle among what it can see. A pixel behind the focus takes what
 * is behind it within its own circle, and what is in front of it but not nearer than the focus by its own circle, so a
 * sharp thing does not bleed into a blurred background; a pixel nearer than the focus takes only what is about as near
 * as itself, never what is behind it, which drew a lighter band inside a near thing's edge.
 *
 * The second is what is nearer than the focus spread over everything, as through a lens a blurred thing in front
 * spreads over what is behind it, sharp or not. It looks over the reach the passes above found, takes each near tap
 * that reaches this pixel, and says how much of the pixel it covers: the share of taps that reach it against the share
 * a near thing as blurred would fill, so the share is a half at a near thing's edge and falls smoothly to nothing a
 * circle out, whatever the reach. Its alpha eases from nothing there to whole a little under the half, so the near
 * thing is opaque to its edge (what is behind it there is not in the frame to be shown) and its blur is spread over
 * what is behind it. It is written with its colour multiplied by its alpha, for the blend's
 * bilinear read to be fair across its edge.
 */
export const FOCUS_GATHER_WGSL = POST_VERT + `
@group(0) @binding(0) var half: texture_2d<f32>;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var<uniform> focus: Focus;
@group(0) @binding(3) var reach: texture_2d<f32>;
` + FOCUS_WGSL + `
// a tap is a whole half-size pixel, never two read together, which would make a circle and a colour that are neither's
fn tap(p: vec2f, last: vec2i) -> vec4f {
  return textureLoad(half, clamp(vec2i(floor(p)), vec2i(0), last), 0);
}
// the share of a near thing's circle covering a pixel at which the near layer is opaque: a little under the half it
// covers at its edge, so the layer is whole up to the edge and eases out to nothing a circle beyond it
const NEAR_OPAQUE: f32 = 0.35;
struct Layers { @location(0) far: vec4f, @location(1) near: vec4f };
@fragment fn fsMain(in: VsOut) -> Layers {
  let last = vec2i(textureDimensions(half)) - 1;
  let centre = textureLoad(half, vec2i(in.pos.xy), 0);
  let r0 = centre.a;
  let own = abs(r0);
  var sum = centre.rgb;
  var weight = 1.0;
  // a circle under half a half-size pixel is the pixel itself, and its taps would all read it
  if (own >= 0.5) {
    for (var i = 0; i < FOCUS_TAPS; i++) {
      let o = OWN_TAPS[i] * own;
      let s = tap(in.pos.xy + o, last);
      var size = 0.0;
      if (r0 < 0.0) {
        if (s.a <= 0.5 * r0) { size = -s.a; }
      } else if (s.a > r0) {
        size = own;
      } else {
        size = max(s.a, 0.0);
      }
      let w = clamp(size - length(o) + 1.0, 0.0, 1.0);
      sum += s.rgb * w;
      weight += w;
    }
  }
  var out: Layers;
  // the circle goes out with the first layer, for the blend to weigh its four half-size pixels by
  out.far = vec4f(sum / weight, r0);
  out.near = vec4f(0.0);
  let far = textureSampleLevel(reach, samp, in.uv, 0.0).r;
  if (far >= 1.0) {
    var nsum = vec3f(0.0);
    var nw = 0.0;
    var nr = 0.0;
    for (var i = 0; i < FOCUS_TAPS; i++) {
      let o = OWN_TAPS[i] * far;
      let s = tap(in.pos.xy + o, last);
      let n = -s.a;
      if (n >= 1.0) {
        let w = clamp(n - length(o) + 1.0, 0.0, 1.0);
        nsum += s.rgb * w;
        nw += w;
        nr += n * w;
      }
    }
    if (nw > 0.0) {
      let n = nr / nw;
      let filled = f32(FOCUS_TAPS) * min(pow((n + 0.5) / far, 2.0), 1.0);
      let a = smoothstep(0.0, NEAR_OPAQUE, nw / max(filled, 1.0));
      out.near = vec4f(nsum / nw * a, a);
    }
  }
  return out;
}
`;

/**
 * The third lays the two layers over the sharp frame at full size: the first by each pixel's own circle from its own
 * depth, so the edge of a sharp thing stays as sharp as the frame drew it, and the near layer over all of it by its
 * alpha. The four half-size pixels of the first layer round a pixel are weighted by how near their circles are to its
 * own as well as by how near they are, so a blurred background beside a sharp thing is not darkened by the half-size
 * pixels the sharp thing covers; the near layer is read bilinear, since it is meant to spread.
 */
export const focusBlendSource = (samples: number) => POST_VERT + FINITE_WGSL + focusDepthRead(samples) + `
@group(0) @binding(0) var blurred: texture_2d<f32>;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var<uniform> focus: Focus;
@group(0) @binding(4) var nearTex: texture_2d<f32>;
` + FOCUS_WGSL + `
@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {
  let c = coc(focusDepth(depthAt(vec2i(in.pos.xy))));
  let own = smoothstep(0.25, 1.0, abs(c));
  let h = in.pos.xy * 0.5 - 0.5;
  let base = floor(h);
  let f = h - base;
  let last = vec2i(textureDimensions(blurred)) - 1;
  var sum = vec3f(0.0);
  var weight = 0.0;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let at = clamp(vec2i(base) + o, vec2i(0), last);
    let near = select(1.0 - f, f, vec2<bool>(o == vec2i(1)));
    let b = textureLoad(blurred, at, 0);
    let w = near.x * near.y / (0.1 + abs(b.a - c));
    sum += b.rgb * w;
    weight += w;
  }
  let far = sum / max(weight, 1e-6);
  let near = textureSample(nearTex, samp, in.uv);
  // the frame is kept by (1 - own)(1 - near), the first layer laid on by own under the near, the near on top
  let a = 1.0 - (1.0 - own) * (1.0 - near.a);
  return vec4f(finite((far * own * (1.0 - near.a) + near.rgb) / max(a, 1e-4)), a);
}
`;
export const FOCUS_BLEND_WGSL = focusBlendSource(1);

