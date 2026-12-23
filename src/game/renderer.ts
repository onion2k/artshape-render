/**
 * A renderer for games with a fixed or slowly-moving camera.
 *
 * The still-life renderer next door draws one piece beautifully and redraws
 * only when something changes. This one draws every frame, and its shape was
 * decided by measurement rather than taste — see the spike's RESULTS.md for
 * the numbers behind each of these:
 *
 * - **Its own material.** The still-life shader costs about 11 ms a
 *   megapixel on the pixels it covers, which is a 22 ms frame at 1080p. This
 *   one was under a tenth of a millisecond for the same coverage.
 * - **Forward, not deferred.** A plain loop over point lights carries three
 *   to five hundred of them before it needs tiles or clusters, which is far
 *   more than an arena wants.
 * - **No culling, no LOD.** Eight thousand movers at nearly five million
 *   triangles cost under three milliseconds. Neither was earning its
 *   complexity. A static group too big to be seen at once is the one
 *   exception, and only when a game hands it over in spans.
 * - **Effects in their own stage.** Additive layers through a shader that
 *   only fades and tints cost a third of what they cost through a material.
 * - **The static half can be kept**, when the arena is heavy and the lights
 *   that reach it do not move. Those two conditions are not independent: a
 *   moving light relights the arena, so keeping the frame and having dynamic
 *   lights on static geometry are alternatives.
 */
import { bufferFrom, emptyBuffer, shader, type Gpu } from '../gpu/context';
import { Camera } from '../gpu/camera';
import type { Mesh as PartMesh } from '../mesh/types';
import { LIGHT_STRIDE, type LightPool } from './lights';
import { gridLights, lightGridLength } from './lightgrid';
import { SKY_FLOATS, SKY_WGSL, packSky, type Sky } from './sky';
import { sunShadowFitted, sunShadowMatrix, spotShadowMatrix, type Box, type SunFit } from './shadows';
import { Particles, type Emit } from './particles';
import { isMote, moteSource } from './motes';
import { WASH_EPSILON_MM, type Wash } from './wash';
import {
  BLUR_WGSL, BRIGHT_WGSL, COMPOSITE_WGSL, DEPTH_CUT_WGSL, DEPTH_SWAY_WGSL, DEPTH_WGSL, EFFECT_WGSL, FOG_BLEND_WGSL, FOG_MSAA_WGSL, FOG_WGSL, FXAA_WGSL, SPOT_SHADOWS, clearSource, depthResolveSource, sceneSource,
  FOCUS_BLEND_WGSL, FOCUS_DOWN_WGSL, FOCUS_GATHER_WGSL, FOCUS_REACH_ACROSS_WGSL, FOCUS_REACH_DOWN_WGSL, focusBlendSource, focusDownSource,
  type SceneVariant,
} from './shaders';
import { FOCUS_FLOATS, focusAsked, packFocus, type Focus } from './focus';
import { CONE_FLOATS, FOG_FLOATS, NO_FOG, fogUniform, noFog, type Fog } from './fog';
import { ContactOcclusion } from '../render/ao';
import { STILL, checkField, type GrassField, type GrassOptions, type Wind } from './grass';
import { GrassPass } from './grass-pass';
import { MAX_GLOSS, MAX_SHEEN } from './toon';
import { COURSE_STRIDE, FLOW_CLEAR, checkCourse, packCourse, usesClear, usesFlow, type FlowCourse } from './flow';
import { CLEAR_FRAME_FLOATS, RING_FLOATS, RING_SLOTS, clearDepthSource, packRings, packClearFrame, resolveClear, type ClearWater } from './clear';
import { GRAVITY_MM } from './waves';
import { checkShoreField, packShoreField, type ShoreField } from './shore';
import { invertInto } from '../geom/transform';
import { SURFACE_FLOATS, SURFACE_VERTEX_BYTES, checkRelief, checkSurface, packSurface, packSurfaceVertices, type GroupSurface, type Relief } from './surface';
import { TEXTURE_STRIDE, checkLayers, mipLevels, usesTexture } from './texture';
import { GROUND_FORMAT, MipBlitter } from './mips';
import { CARD_CUT, CARD_STRIDE, cardLevels, checkCards } from './cards';
import { PAINT_STRIDE } from '../mesh/paint';
import { PAINT_SETS, PAINT_SET_FLOATS, packPaint, type PaintSet } from './paint';
import { checkSpans, runsInView, viewPlanes, type GroupSpans, type Span } from './frustum';
export type { GroupSpans, Span };
import { SWAY_GROUP_FLOATS, SWAY_WIND_FLOATS, checkSway, packSwayGroup, packSwayWind, type GroupSway } from './sway';
export type { GroupSway };

/** A blade the GPU grew this frame: where its root is, and its id. */
export interface DrawnBlade { x: number; y: number; z: number; id: number }

const HDR: GPUTextureFormat = 'rgba16float';
const DEPTH: GPUTextureFormat = 'depth24plus';
/** The shadow maps' format: a depth the comparison sampler can read. */
const SHADOW: GPUTextureFormat = 'depth32float';
const SUN_MAP = 2048;
const SPOT_MAP = 512;
/**
 * Depth bias in the lookups, in clip depth. The sun's map spans the fitted
 * box, so a unit of its depth is the box's whole extent along the light and
 * this is a few millimetres of it; a spot's depth is perspective and packed
 * toward the lamp, so the same number is far more there — see the tests.
 */
const SUN_BIAS = 0.0012;
/** The widest the sun's shadow is softened, in texels of its map: past this the nine taps are far enough apart to be seen as nine. */
export const MAX_SHADOW_SOFTNESS = 3;
/**
 * The fog's own bias into the sun's map, and much smaller than a surface's.
 * A surface needs enough bias not to shadow itself; a point of air needs
 * only enough to clear the map's own quantisation, and the bias is in the
 * map's normalised depth, so on an arena-sized box lit by a low sun it buys
 * a great many world units. At four times SUN_BIAS it was some ninety of
 * them — wider than the trees — and a forest at dawn held a tenth of the
 * light out of the mist instead of half.
 */
const FOG_BIAS = 0.0002;
const SPOT_BIAS = 0.0006;
/**
 * How near a lamp its shadow map starts, in millimetres, and the angle one
 * texel of that map spans — about 0.0075 radians for the 125-degree map a
 * 58-degree cone gets, less for a narrower one, which errs toward a little
 * too much bias. Their product is the soft kernel's bias in the map's own
 * depth, which the shader used to hold as a constant of 0.15: right in
 * millimetres and a hundred and fifty metres out in metres.
 */
const SPOT_NEAR_MM = 20;
const SPOT_TEXEL_ANGLE = 0.0075;
/** The earth's gravity, in millimetres a second squared. */
const EARTH_MM = 9810;

/** One mesh and the placements of it, as the still-life path also takes them. */
export interface GameGroup {
  /**
   * The mesh. One with `paint` (`painted` in `mesh/paint.ts`, `PAINT_STRIDE` floats a vertex) draws a painted edge in a
   * toon look, through a build compiled the first time one is handed in, and plain in any other.
   */
  mesh: PartMesh & { paint?: Float32Array };
  /** Column-major 4×4 per placement. Its length fixes the pool; `count` moves within it. */
  matrices: Float32Array;
  /** How many placements are live, from the first. Left out, all of them. */
  count?: number;
  /**
   * Colour and roughness per placement, four floats each, as `tint` writes
   * them. Left out, every placement takes the group's own `albedo` and
   * `roughness`, or failing those the look's.
   */
  materials?: Float32Array;
  /** The whole group's colour, when the placements do not differ. */
  albedo?: [number, number, number];
  /** The whole group's roughness. 0 is a mirror, 1 is chalk. */
  roughness?: number;
  /**
   * A pattern per placement, `PATTERN_STRIDE` floats each: its kind (1 a
   * swirl, 2 bands, 3 marbling, 4 speckle, 0 none), how many times over the
   * thing's own units it repeats, a seed from 0 to 1 that shifts it, a spare,
   * and then the second colour it mixes in and a spare. Drawn from where on
   * the thing a fragment is, so it turns with the thing. Left out, the group
   * draws through a shader with no pattern code in it at all.
   *
   * Kinds 5 to 7 flow (see `flow.ts`, and `packFlow` for writing one): 5
   * ripple, 6 crust, 7 drift. Their floats read kind, scale (cells to the
   * mesh's own unit), speed (the mesh's own x a second, along +x, by the
   * renderer's `time`), glow (light the surface gives out of itself, nought
   * for none), then the second colour. A group with any is drawn through a
   * build compiled when it is first handed in: `prepare()` says when it is
   * in, and until then such a group is drawn as the speckle of kind 4, from
   * the same floats, still and without glow.
   */
  patterns?: Float32Array;
  /**
   * The line the group's flow follows where the mesh bends (`FlowCourse`, in `flow.ts`): for each vertex, how far along
   * and across it is, and which way the flow goes there. Ripple, crust and drift then run along the line, with their
   * slopes turned by it, instead of along the mesh's +x; placements of other kinds are drawn as without one. It is the
   * mesh's, so every placement of the group shares it. A group with one is drawn through builds compiled when the first
   * is handed in (`prepare()` says when they are in; until then it is drawn as the speckle of kind 4, or, where another
   * group has already brought the flowing builds in, as a flow without a course). Refused with no flow kind, on
   * clear water, with arrays that are not the mesh's length, and, as any flow is, with a texture, a card, paint, sway or
   * a surface. Left out, the group is drawn exactly as it was.
   */
  course?: FlowCourse;
  /**
   * A texture per placement, `TEXTURE_STRIDE` floats each: the layer of the
   * ground texture it wears (counted from one; nought for none), how many
   * times the layer tiles across a unit of the world, how far the layer's
   * colour modulates the albedo, and how far its alpha lights and shades the
   * placement before the toon bands are cut (see `texture.ts`, and
   * `packTexture` for writing one). The layer is sampled by the world's x and
   * y, so ground that abuts is one field with no seam. Left out, the group is
   * drawn exactly as it was. A group with any is drawn through a build
   * compiled when it is first handed in (`prepare()` says when it is in, and
   * until then the group is drawn without its texture); it may also have
   * patterns, and keeps them. It may not have a flow kind among them. The
   * layers themselves are the renderer's, set by `setGroundTexture`.
   */
  texture?: Float32Array;
  /**
   * Makes the group a card: a flat piece of mesh (a leaf, a flower, a blade of weed) whose `mesh.uvs` pick a texel
   * from one layer of the card images (`setCardImages`), and whose fragments are thrown away where that texel's
   * alpha is under `cut`. `layer` counts from one, `cut` is 0 to 1 and defaults to 0.5, and a group wears one image,
   * since a mesh's uvs refer to one. Colour is unchanged: it is still the group's `albedo` or `materials`, and the
   * image's own colour is not read. The mask repeats past a uv of one. The back of a card is lit as its front is
   * (its normal is turned to face the eye), so a leaf is not black from below. The mesh needs two uvs a vertex. It
   * may have patterns, but no flow kind, and no ground `texture`. A group with a card is drawn through a build
   * compiled when it is first handed in (`prepare()` says when it is in, and until then it is drawn as a square,
   * uncut, and casting its square's shadow and darkening the contact occlusion as a square does); a game that has
   * none compiles none. Its shadow, from the sun and from a spot, and the contact occlusion it casts are of what is
   * left after the cut, through two depth builds made with the others.
   */
  card?: { layer: number; cut?: number };
  /**
   * Makes the group sway in the renderer's own wind, the one the grass bends in (`GameRenderer.wind`, read with
   * `GameRenderer.time`): every placement bent along the wind in the world, foot still and top most, by `strength` in
   * the mesh's own units in a wind of strength one at a gust's peak (times the placement's scale), nothing below `from`
   * and the whole of it at `height`, each at the phase of the gust where its origin stands. The same in the colour
   * pass, the sun's and the spots' shadow maps and the occlusion's depth prepass, so a shadow and a contact shade bend
   * with the thing; the normals are left as they are. Left out, or a strength of nought, the group is drawn exactly as
   * it was. A group with `sway` is drawn through builds compiled when it is first handed in (`prepare()` says when they
   * are in, and until then the group is drawn still), and is drawn still while the wind is, and when
   * `economy.wind` is false. It may have `materials`, an `albedo` and patterns that do not flow; with a flow kind, a
   * ground `texture`, a `card` or `paint` it is refused, each being a build of its own. A static group that sways is
   * not in a kept frame, as a flowing one is not. The renderer holds no bounds of a group: a game that fits the sun's
   * shadow to a box grows it by `swayReach`. See `sway.ts`.
   */
  sway?: GroupSway;
  /**
   * Makes the group a made surface: metal told from paint, a clear coat, edges worn through, a glow and a relief from
   * three sides (see `surface.ts`), with what differs over the mesh on its own vertices (`Mesh.surface`). Drawn through
   * a build compiled when the first is handed in (`prepare()` says when it is in, and until then, and in a toon look,
   * it is drawn plain from its albedo and roughness). It may have `materials` or an `albedo`, and nothing else that is
   * a build of its own: with patterns, a `texture`, a `card` or `paint` it is refused. With `sway` it bends as any
   * other group does, through eight builds more, compiled when the first that sways is handed in and drawn still until
   * they are in; in a toon look it stands still, being drawn plain there. The reliefs are the renderer's, set by
   * `setRelief`.
   */
  surface?: GroupSurface;
  /**
   * Whether the group is drawn into the sun's and the spots' shadow maps. True, the default, is as it has always been.
   * False leaves it out of every map, so it casts no shadow, and costs nothing there: it is for scenery too far from
   * the camera for its shadow on the ground to be seen, such as the outer band of a wood, where each hundred trees of
   * cards would otherwise be drawn into the sun's map and every spot's as well as the frame. It still receives
   * shadow, and is drawn in colour as ever.
   */
  shadow?: boolean;
  /**
   * Whether the group is drawn into the contact occlusion's depth prepass. True, the default, is as it has always
   * been. False leaves it out, so it darkens no crease or corner and is not seen by the occlusion at all, which
   * saves a whole extra draw of it; it is for distant scenery whose contact shade is too small to see. It is still
   * drawn in colour, and the clear water still sees it through its depth, since that is the scene pass's own.
   */
  occlusion?: boolean;
  /**
   * The group in parts, each with the box it stands in, so that a pass draws only the parts it can see: the sun's map,
   * each spot's, the occlusion's prepass and the scene pass each test the boxes against their own matrix, and draw
   * neighbours in view as one. The group keeps one set of buffers, so it costs `setStatic` next to nothing; what is in
   * the picture is what it was. It is for a static group too big to be seen all at once, such as a cave's rock.
   *
   * `of` says what `first` and `count` are counted in. `'triangles'` is for one placement: a span is a run of the mesh's
   * indices, so a game lists its triangles a part at a time. `'placements'` is for many: a span is a run of the matrices
   * (and of the materials and patterns beside them), so a game sorts them by part. Boxes are in world units, round
   * everything the span draws where it is placed. The list covers the group exactly once, in order, with no gap and no
   * overlap: for placements that is the live ones, `count` of them (all the pool when `count` is left out), and those
   * past `count` are in no span and are not drawn, as without spans. A static group's count does not move.
   *
   * The kept static frame and the clear water's mirror draw the group whole. Refused on a dynamic group, with `sway` or
   * clear water, for `'triangles'` with more than one placement, and for a list that does not cover the group (see
   * `checkSpans` in `frustum.ts`). Left out, the group is drawn as it always was.
   */
  spans?: GroupSpans;
}

/** Where the frame uniform's clock is: the toon light's first spare, after `toonUniform`'s 32 and the finish's 21. */
const CLOCK_AT = 32 + 21;
/** The bits of a mirror build's mask (`GameRenderer.mirrorMask`): the rungs it is drawn on, the look's, and the kind of group. */
const MIRROR_SHADOWS = 1, MIRROR_POINTS = 2, MIRROR_TOON = 4, MIRROR_PATTERNED = 8, MIRROR_FLOWING = 16, MIRROR_TEXTURED = 32, MIRROR_CARDED = 64, MIRROR_PAINTED = 128, MIRROR_COURSED = 256;

/** Eight floats a placement's pattern: kind, scale, seed and a spare, then the second colour and a spare; a flow kind's seed is its speed and its spare its glow. */
export const PATTERN_STRIDE = 8;

/** Four floats a placement's texture: layer, repeat, albedo strength and shade strength. */
export { TEXTURE_STRIDE };

/** Four floats a placement: colour and roughness, as the shader reads them. */
export const MATERIAL_STRIDE = 4;

/** Floats an effect layer: centre xy, half-size, brightness, colour rgb, sharpness. */
export const EFFECT_STRIDE = 8;

/** How a frame is put together. */
export type FrameMode =
  /** Draw everything every frame. Right when the arena is light, or its lighting moves. */
  | 'redraw'
  /** Keep the static half's colour and depth and copy them back. Right when the arena is heavy and its lighting is still. */
  | 'keep';

export interface Look {
  /**
   * How surfaces are shaded: physically based, as a real surface is, or toon,
   * in a few flat bands at their own colour. Left out, physically based.
   */
  shading?: 'pbr' | 'toon';
  /** What a group that names no colour of its own is given. */
  albedo: [number, number, number];
  /** What a group that names no roughness of its own is given. */
  roughness: number;
  /** Toward the light, not along it. */
  sunDir: [number, number, number];
  sunColour: [number, number, number];
  exposure: number;
  /**
   * How far a point light carries: the distance, in the world's own units,
   * at which it is down to half. Small makes a bright dot with darkness
   * around it; large makes a light that washes a room. It is not the light's
   * radius — the radius is where it stops entirely, this is how it spends
   * the way there.
   */
  falloffHalf: number;
  /**
   * How much the environment contributes. It lights every surface everywhere
   * with no light in the scene at all, so it sets the floor the point lights
   * are added on top of: 1 is a lit room, 0.2 a dark one where the only thing
   * you see by is what is burning.
   */
  ambient: number;
  /**
   * How a spotlight's shadow softens with distance: texels of its map the
   * lookup's disc grows by for every world unit a surface is from the lamp.
   * Zero is a hard edge everywhere. A lamp is a head, not a point, and a
   * thin thing standing far from the surface it shades throws an edge that
   * has spread by the time it lands; at 1/500 a pole 2500 from a lamp
   * shades the road in a smear rather than a wedge. The map is 512 across
   * a cone, so a texel is about 0.008 of the distance: the disc's radius in
   * world units is roughly this times the distance squared times that.
   *
   * It is per world unit, and so the one number in this record that scales
   * the other way: a world in metres wants a thousand times the value a
   * world in millimetres does, because the distances it multiplies are a
   * thousand times smaller.
   */
  spotSoftness: number;
  /**
   * How far the sun's shadow is softened, in texels of its map: its edge read over a square of nine of the hardware's own
   * compared taps that far apart, for an edge as soft as a toy's in a bright sun. Left out, or nought, the four taps at
   * half a texel there always were, and the edge is sharp. At most `MAX_SHADOW_SOFTNESS`.
   */
  shadowSoftness?: number;
  /**
   * Whether open water (`FLOW_WATER`) takes the sun's shadow: its lit body and its glint darkened where the sun's map says
   * something stands between it and the sun, as every other surface is. Left out, or false, open water is lit everywhere,
   * as it was.
   */
  waterShadow?: boolean;
  /**
   * Clear water's settings (`clear.ts`): how far into it a game can see, how its waves bend what is under it, its foam,
   * its glitter and its caustics, for every clear group in the frame. Left out, the defaults, which a game with no clear
   * group never reads.
   */
  clear?: Partial<ClearWater>;
  /**
   * Screen-space ambient occlusion: how dark a crease, a corner or the
   * ground under a thing goes. 1 is the still-life renderer's contact
   * shadow, which is a fifth dark at a right-angled corner once blurred;
   * past 1 is a heavier hand, which a game seen from across a room wants,
   * and the result is held at black. Nothing is no occlusion and none of
   * its passes: a depth pass of everything, the occlusion from that depth
   * at half the frame, and a blur that stops at edges. It darkens the
   * ambient term fully and the lights by `occlusionDirect` of it, so it is
   * worth most where the ambient is doing real work.
   */
  occlusion: number;
  /**
   * How far a surface looks for what shades it, in world units: about the
   * size of the gaps it should darken. The occlusion pass holds it to 48
   * of its half-size pixels on screen, so it stays a contact shadow up close.
   */
  occlusionRadius: number;
  /**
   * How much of the occlusion the direct light takes, 0 to 1. Nothing is
   * the physical answer — occlusion is of the sky, not of a lamp — and a
   * little is a look: the grime in the corners that a lit room still has.
   */
  occlusionDirect: number;
  /**
   * What the frame clears to, before tonemapping. The environment lights the
   * material but is never drawn, so this is the whole of the sky the camera
   * sees past the arena's edge.
   */
  background: [number, number, number];
  /**
   * The sky past everything drawn: a gradient from a horizon colour at the level to a zenith colour overhead, by how high
   * each pixel looks (`sky.ts`). Compiled the first time a look asks for it, which `prepare` waits for, and drawn first in
   * the scene pass. Left out, the frame clears to `background`, as it always did, and nothing of it is compiled.
   */
  sky?: Sky;
  /**
   * How the edges of things are smoothed, so a rail, a string or a pole has
   * no stair steps and a thin thing does not shimmer as the camera moves.
   * Left out, or 'none', neither, as it always was.
   *
   * 'msaa' draws the scene at four samples a pixel, colour and depth, and
   * resolves it before the fog and the post chain see it: everything drawn
   * into the scene (groups, grass, particles, sprites, effect layers, and
   * the static half a kept frame holds) is smoothed where it covers part of
   * a pixel, and nothing inside a surface changes. The fog marches the
   * first sample of each pixel's depth; the occlusion takes its own depth
   * pass at one sample, as it always did, and is blurred at half the frame
   * anyway. It costs the most, in time and in memory: at 1280x800 the
   * multisampled colour and depth are 49 MB, and as much again for a kept
   * frame once `keep` is drawn with it.
   *
   * 'fxaa' smooths the finished frame in one pass instead (see FXAA_WGSL):
   * cheaper, and softer, and it softens a little of what is sharp on purpose.
   *
   * The builds either needs are compiled the first time a frame is asked
   * for with it, never before, so a game that does not ask compiles nothing
   * more; `prepare` compiles them and says when they are in, and until then
   * a frame is drawn with what is. The ladder holds it down with
   * `economy.antialias`.
   *
   * Measured on an M4 Pro at 1280x800, alternated with none in nine rounds
   * on a shared GPU: four samples added 0.14 ms to `perf:gpu`'s standard
   * scene (0.10 to 0.22) and 0.43 ms to its golf field (0.37 to 0.58), whose
   * every blade is drawn into them; FXAA added 0.04 ms and 0.13, more where
   * more of the frame is edges.
   */
  antialias?: Antialias;
  /**
   * Toon only: the width the bands' edges are eased over, as a share of the
   * sun a surface takes (the bands change at 0.05 and 0.45 of it), so a
   * band's edge on a curve is a smooth line and not a stair. It is never
   * eased over less than the share changes across a pixel, and the glint's
   * edge, a stair of its own, is eased over a pixel with it. Held to 0.1,
   * past which a surface in the sun's own shadow would lift off the deepest
   * band. Left out, or nought, the hard steps they always were. A few
   * instructions a pixel, and no cost could be told from the noise: a
   * median under 0.01 ms over nine rounds on the standard scene at 1280x800,
   * the rounds spread about 0.07 either way.
   */
  bandSoftness?: number;
  /**
   * Toon only: what a surface's colour is multiplied by in the deepest shade,
   * turned from the sun or in its shadow, so the shade is a colour of its
   * own and not a darker grey: a cool blue-violet such as [0.5, 0.52, 0.8]
   * for a sunny day. The band between the shade and the light is tinted half
   * as far, and a softened edge by as far as it is eased. Left out, the
   * bands' grey as it always was, which is as if it were [0.6, 0.6, 0.6]. A
   * few instructions a pixel, and no cost could be told from the noise: a
   * median under 0.01 ms over nine rounds on the standard scene at
   * 1280x800, the rounds spread about 0.07 either way.
   */
  shadeColour?: [number, number, number];
  /**
   * Toon only: how bright a rim of light is where a surface turns from the
   * camera, so a thing stands off whatever is behind it. It is added, at
   * `rimColour` times this, and is brightest edge-on, falling to nothing
   * `rimWidth` in. A flat ground seen at a grazing angle is all edge, so it
   * takes the rim too: a width under the ground's own at the game's views
   * keeps it off. Left out, or nought, no rim. A few instructions a pixel,
   * and no cost could be told from the noise: a median under 0.01 ms over
   * nine rounds on the standard scene at 1280x800, the rounds spread about
   * 0.07 either way.
   */
  rim?: number;
  /** The rim's colour. Left out, white. */
  rimColour?: [number, number, number];
  /**
   * How far in from the edge the rim reaches, from nothing to one: the
   * share of the way from edge-on to facing the camera, by the cosine of the
   * angle between them. On a ball, 0.3 is the outer twentieth of its radius
   * and 0.5 the outer seventh. Left out, 0.35.
   */
  rimWidth?: number;
  /**
   * Toon only: the light from above and the light from below, in place of
   * the environment's brightness, which toon takes as a grey. A surface
   * facing straight up takes `skyLight`, one facing straight down
   * `groundLight` (a warm bounce off the grass, say), and one between a mix
   * by how far it faces up; each times the surface's colour and the look's
   * `ambient`. The environment still gives the gleam on what is smooth.
   * Either left out takes the other; both left out, the environment's grey,
   * which is the environment's brightness in that direction halved. A few
   * instructions a pixel, and no cost could be told from the noise: a
   * median under 0.01 ms over nine rounds on the standard scene at 1280x800,
   * the rounds spread about 0.07 either way.
   */
  skyLight?: [number, number, number];
  /** The light from below: see `skyLight`. */
  groundLight?: [number, number, number];
  /**
   * Toon only: how much of the sun's fall-off the top band keeps, so a
   * surface's form shows in it: a slope turned from the sun a little darker
   * than flat ground, one facing it a little brighter, by as much as the sun
   * it takes differs from what flat ground takes, times this. Flat ground,
   * facing straight up, is as it was, and so is everything in the bands
   * below; the top band never falls below the one beneath it, and meets it
   * without a step down. Without it a toon look draws a gentle hill exactly
   * as bright as the flat, since every slope a ball can roll on takes more
   * of a high sun than the top band's edge. Held to three. Left out, or
   * nought, the flat top band it always was. A few instructions a pixel,
   * and no cost could be told from the noise: a median of 0.003 ms on the
   * standard scene and 0.04 on the golf field over nine rounds at
   * 1280x800, the rounds spread from -0.06 to 0.11.
   */
  form?: number;
  /**
   * Toon only, and part of the toy finish, which a toon look is drawn with
   * unless it says otherwise: how glossy a thing is. A clean highlight where
   * the sun glances off a smooth surface, sized by its roughness (a crisp
   * white spot with a glow round it on smooth plastic, a broad soft one on
   * something rougher, and none at all from a roughness of 0.8, so grass, a
   * lawn and stone are matte), in the sun's colour and never in its shadow.
   * Its edge is eased over a pixel, and it is widened where a surface turns
   * too fast across a pixel to hold it, so a small ball's highlight does not
   * sparkle as it rolls. It takes the place of the small hard glint toon had.
   * Left out, 1; up to 2 for a glossier toy; nought, the glint.
   */
  gloss?: number;
  /**
   * Toon only, and part of the toy finish: the sky in a clear coat over a
   * smooth thing, the environment reflected where the surface turns from the
   * eye and nothing where it faces it, blurred by its roughness and none on
   * anything matte. It is what tells plastic from painted card. Left out, 1;
   * up to 2; nought, none.
   */
  sheen?: number;
  /**
   * Toon only, and part of the toy finish: how far the bands melt into one
   * smooth ramp of light, 0 to 1. The ramp lights flat ground facing straight
   * up exactly as the top band did, and anything in the sun's shadow or
   * turned from it exactly as the deepest band did, so a course tuned against
   * the bands keeps its colours; between, it shades a surface by the sun it
   * takes, falling away from flat ground as steeply as `form` asks and never
   * less steeply than a matte surface would, so a ball, a hill and the side
   * of a box each show their shape. See `toonRamp` in toon.ts. Left out, 1;
   * nought, the bands.
   */
  smoothShading?: number;
  /**
   * Toon only, and part of the toy finish: how far the occlusion darkens
   * toward the shade colour rather than toward grey, 0 to 1, so the ground
   * under a thing and the crease where two meet go the cool colour a shade
   * is. It needs a `shadeColour` and some `occlusion`, and does nothing
   * without both. Left out, 1; nought, grey.
   */
  occlusionTint?: number;
  /**
   * Toon only: the knobs of the painted edge, up to `PAINT_SETS` sets, each chosen per mesh by `PaintOptions.set`. A
   * knob a set leaves out, and a set not given, is `PAINT_DEFAULT`'s, so a look that names none paints the settled
   * recipe. Packed into a uniform of its own when it changes, so a game may tune it each frame and nothing
   * recompiles. Read only by a group whose mesh carries `paint`; left out, nothing is made for it.
   */
  paint?: PaintSet[];
}

/**
 * How the edges of things are smoothed: see `Look.antialias`. In the order
 * of their cost, so a ladder that steps down takes the next one along.
 */
export type Antialias = 'none' | 'fxaa' | 'msaa';
const ANTIALIAS: readonly Antialias[] = ['none', 'fxaa', 'msaa'];

/** Samples a pixel when the scene is multisampled: four, which every WebGPU device has for these formats. */
export const SAMPLES = 4;

/**
 * What a particle or a sprite is fogged by. `'behind'`, the default and what
 * the renderer always did, draws them in the scene pass, which writes no depth
 * for them, so the march fogs each pixel they cover to whatever is behind it:
 * a puff in front of open sky is fogged as if it stood at the fog's reach, and
 * one in front of a hill as if it stood on the hill. `'own'` draws them after
 * the fog is laid on the scene, each fragment fogged in its own shader by its
 * own distance along the view ray (`fogAhead` in `fog.ts`). See
 * `GameRenderer.particleFog`.
 */
export type ParticleFog = 'behind' | 'own';

/**
 * The antialiasing a frame is drawn with: what the look asks for, held to
 * what the economy allows. The economy never raises it: a look that asks
 * for none gets none on every rung.
 */
export function antialiasFor(look: Pick<Look, 'antialias'>, economy: Pick<GameEconomy, 'antialias'>): Antialias {
  const asked = Math.max(0, ANTIALIAS.indexOf(look.antialias ?? 'none'));
  const allowed = economy.antialias === undefined ? ANTIALIAS.length - 1 : Math.max(0, ANTIALIAS.indexOf(economy.antialias));
  return ANTIALIAS[Math.min(asked, allowed)];
}

/** Floats the toon look's own light and the toy finish take in the frame's uniform, after the thirty-two it always had. */
export const TOON_FLOATS = 24;
/** The most of the sun's fall-off the top band may keep. */
export const MAX_FORM = 3;
/** The widest the toon bands' edges may be eased over. */
export const MAX_BAND_SOFTNESS = 0.1;
/** How far in the rim reaches when the look does not say. */
export const RIM_WIDTH = 0.35;

/**
 * The toon look's own light and the toy finish, packed as the scene
 * shader's `Frame` reads them after `lightCount`: the shade colour and the
 * bands' softness, the rim's colour at its strength and its width, the
 * sky's light and whether there is a sky and ground at all, and the
 * ground's light and whether there is a shade colour; how much form the top
 * band keeps; then the finish's gloss, sheen, smooth shading and occlusion
 * tint, and three spares. A look that asks for none of the toon light packs
 * noughts for it, and every branch in the shader that reads them is
 * skipped. The finish is the other way about: on unless the look says
 * nought, and a look that says nought of all four is drawn as toon was
 * before it. What is not a number is taken as not asked.
 */
export function toonUniform(out: Float32Array, look: Look, offset = 0): Float32Array {
  const num = (x: number | undefined, fallback: number) => (x !== undefined && Number.isFinite(x) ? x : fallback);
  const colour = (c: [number, number, number] | undefined) => (c && c.every(Number.isFinite) ? c : undefined);
  const shade = colour(look.shadeColour);
  out.set(shade ?? [0, 0, 0], offset);
  out[offset + 3] = Math.min(MAX_BAND_SOFTNESS, Math.max(0, num(look.bandSoftness, 0)));
  const strength = Math.max(0, num(look.rim, 0));
  const width = Math.min(1, Math.max(0, num(look.rimWidth, RIM_WIDTH)));
  const rim = colour(look.rimColour) ?? [1, 1, 1];
  const lit = strength > 0 && width > 0;
  out.set(lit ? [rim[0] * strength, rim[1] * strength, rim[2] * strength] : [0, 0, 0], offset + 4);
  out[offset + 7] = lit ? width : 0;
  const sky = colour(look.skyLight) ?? colour(look.groundLight);
  const ground = colour(look.groundLight) ?? sky;
  out.set(sky ?? [0, 0, 0], offset + 8);
  out[offset + 11] = sky ? 1 : 0;
  out.set(ground ?? [0, 0, 0], offset + 12);
  out[offset + 15] = shade ? 1 : 0;
  out[offset + 16] = Math.min(MAX_FORM, Math.max(0, num(look.form, 0)));
  out[offset + 17] = Math.min(MAX_GLOSS, Math.max(0, num(look.gloss, 1)));
  out[offset + 18] = Math.min(MAX_SHEEN, Math.max(0, num(look.sheen, 1)));
  out[offset + 19] = Math.min(1, Math.max(0, num(look.smoothShading, 1)));
  out[offset + 20] = Math.min(1, Math.max(0, num(look.occlusionTint, 1)));
  out[offset + 21] = out[offset + 22] = out[offset + 23] = 0;
  return out;
}

/**
 * The look's opening settings, with its lengths in millimetres — the unit the
 * library is written in. For a world in anything else, `defaultLook`.
 */
export const DEFAULT_LOOK: Look = {
  albedo: [0.95, 0.93, 0.88],
  roughness: 0.3,
  sunDir: [0.3, -0.4, 0.86],
  sunColour: [1, 0.97, 0.92],
  exposure: 1,
  // fifty units, which is what the constant it replaced worked out at
  falloffHalf: 50,
  ambient: 1,
  spotSoftness: 0,
  occlusion: 0,
  // a hand's width: the gap under a thing and the corner where two meet
  occlusionRadius: 300,
  occlusionDirect: 0.25,
  background: [0.02, 0.02, 0.024],
};

/**
 * `DEFAULT_LOOK` in the caller's units: `mmPerUnit` millimetres to a world
 * unit, as the renderer was given. Only `falloffHalf` is a length, and
 * `spotSoftness` would be per length if it were not nought.
 */
export function defaultLook(mmPerUnit = 1): Look {
  return {
    ...DEFAULT_LOOK,
    falloffHalf: DEFAULT_LOOK.falloffHalf / mmPerUnit,
    occlusionRadius: DEFAULT_LOOK.occlusionRadius / mmPerUnit,
    spotSoftness: DEFAULT_LOOK.spotSoftness * mmPerUnit,
  };
}

/** What the ladder may give up, cheapest loss first. */
export interface GameEconomy extends SceneVariant {
  /** A fraction of the effect layers to draw: 1 all of them, 0 none. */
  effects: number;
  /** Whether the particle pool is simulated and drawn. Off, it is neither. */
  particles?: boolean;
  /**
   * Whether the post chain runs. Off, the frame is tonemapped and nothing
   * else of it: no bloom, vignette or grain. The antialiasing has a rung of
   * its own.
   */
  post?: boolean;
  /** Whether the fog is marched. Off, there is none, whatever its density says. */
  fog?: boolean;
  /** Whether the occlusion is drawn. Off, there is none, whatever the look's strength says. */
  occlusion?: boolean;
  /**
   * The share of the grass's blades drawn: 1 all of them, 0 none and no
   * grass passes. Half keeps the same blades the distance would, so a step
   * down the ladder thins the field and never reshuffles it. Left out, all.
   */
  grass?: number;
  /** Whether surfaced groups wear their reliefs. Off, they are smooth and none is read. Left out, on. */
  relief?: boolean;
  /** Whether the grass bends in the wind. Off, it stands at its lean at rest, and a press still shows. Left out, on. */
  wind?: boolean;
  /**
   * Whether the grass's presses show. Off, it stands as though nothing had pressed it, and the presses are kept, to
   * show again on the next frame with it on: for a still of another moment, whose trample is not the one the grid
   * holds now. Left out, on.
   */
  trample?: boolean;
  /**
   * The most antialiasing the frame may spend (see `Look.antialias`):
   * 'msaa' whatever the look asks, 'fxaa' the cheaper pass in place of four
   * samples a pixel, 'none' neither. It never gives more than the look asks.
   * Left out, whatever the look asks. Both builds stay compiled once asked
   * for, so a step either way is the next frame.
   */
  antialias?: Antialias;
}

/**
 * The post chain's knobs. Bloom is how much of the blurred bright pass is
 * added back; threshold is the luminance, before tonemapping, that it
 * starts at, and knee how softly; vignette is how dark the corners go, 0 to
 * 1; grain is the amplitude of the noise on the displayed value.
 */
export interface Post {
  bloom: number;
  threshold: number;
  knee: number;
  vignette: number;
  grain: number;
  /**
   * How the frame is brought to the screen: the filmic curve, which holds a
   * bright colour short of white, or straight, held at white, for a toon
   * world's chosen colours; or 'soft', straight with a shoulder, which shows
   * a colour as it is up to a knee and eases what is brighter toward white
   * keeping its hue, where the clamp holds each channel at one and a bright
   * orange comes out a flat yellow (see `softTone` in toon.ts). A toy's
   * bright plastic keeps its shape in the light with it. Left out, filmic.
   */
  tone?: 'filmic' | 'clamp' | 'soft';
  /**
   * How much the shown frame is dithered, in steps of the screen's eight bits a channel: noise from -1 to 1 times this,
   * the same at a pixel every frame, added before the frame is rounded to them, so a gradient gentler than a step over
   * many pixels is not drawn as bands (see dither.ts). One takes the bands out; left out, or nought, none, and the frame
   * is the pixels it was. It is the screen's rounding and not an effect, so the post rung does not turn it off.
   */
  dither?: number;
  /**
   * A lens's depth of field (see focus.ts): what is nearer or further than `distance` blurred by how far off it it
   * lies, by a thin lens's circle of confusion, with `band` of depth around it all sharp and `strength` how hard the
   * rest blurs. Laid on the frame after the fog and before the bloom and the tone, as a lens would. Left out, or a
   * strength of nought, no pass runs and nothing is compiled, and the frame is the pixels it was. The first frame
   * that asks compiles its seven pipelines, which `prepare()` waits for; until they are in the frame is drawn sharp. The
   * post rung turns it off.
   */
  focus?: Focus;
}

export const DEFAULT_POST: Post = { bloom: 0.35, threshold: 1.0, knee: 0.5, vignette: 0.3, grain: 0.03 };

/** The focus's near reach, one number a pixel at a quarter of the frame. */
const FOCUS_REACH_FORMAT: GPUTextureFormat = 'r16float';

export const FULL_ECONOMY: GameEconomy = { cullLights: true, points: true, effects: 1, particles: true, post: true, fog: true, occlusion: true };

/** A placement's matrix, the four columns of it, one placement a step. */
const INSTANCE_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: 64, stepMode: 'instance',
  attributes: [4, 5, 6, 7].map((loc, k) => ({ shaderLocation: loc, offset: k * 16, format: 'float32x4' as GPUVertexFormat })),
};
// Material rides in its own instance buffer rather than alongside the
// matrix, so that moving a thing and recolouring it stay separate writes.
// A game moves everything every frame and recolours a handful of things
// when they are hit; one write of sixteen floats a placement is cheap
// where one of twenty, every frame, is a quarter more traffic for nothing.
const MATERIAL_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: 16, stepMode: 'instance',
  attributes: [{ shaderLocation: 8, offset: 0, format: 'float32x4' as GPUVertexFormat }],
};
const PATTERN_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: PATTERN_STRIDE * 4, stepMode: 'instance',
  attributes: [
    { shaderLocation: 9, offset: 0, format: 'float32x4' as GPUVertexFormat },
    { shaderLocation: 10, offset: 16, format: 'float32x4' as GPUVertexFormat },
  ],
};
// The placement's texture rides in an instance buffer of its own, made only for a group that has one and
// read only by the textured build, so every other build's vertex layout is what it was.
const TEXTURE_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: TEXTURE_STRIDE * 4, stepMode: 'instance',
  attributes: [{ shaderLocation: 11, offset: 0, format: 'float32x4' as GPUVertexFormat }],
};
/**
 * The builds of the scene shader that have the ground texture: every rung of
 * the ladder, in both looks, and always patterned (a group that has none has
 * the kind nought). Not made up front: a game that has no textured group
 * never compiles one.
 */
const TEXTURED_VARIANTS: SceneVariant[] = [];
for (const toon of [false, true])
  for (const shadows of [true, false])
    for (const points of [true, false])
      for (const cullLights of [true, false]) TEXTURED_VARIANTS.push({ cullLights, points, shadows, patterned: true, textured: true, toon });
// The painted edge's measures, five vec4s a vertex, ride in a vertex buffer of their own made only for a mesh that has
// them and read only by the painted build, at locations the scene's other layouts leave free (3, and 12 to 15).
const PAINT_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: PAINT_STRIDE * 4, stepMode: 'vertex',
  attributes: [3, 12, 13, 14, 15].map((shaderLocation, i) => ({ shaderLocation, offset: i * 16, format: 'float32x4' as GPUVertexFormat })),
};
/**
 * The builds of the scene shader that carry the painted edge: every rung of the ladder, toon only, with and without
 * patterns (a group that has none takes the plain one). Not made up front: a game that has no painted group never
 * compiles one.
 */
const PAINTED_VARIANTS: SceneVariant[] = [];
for (const patterned of [false, true])
  for (const shadows of [true, false])
    for (const points of [true, false])
      for (const cullLights of [true, false]) PAINTED_VARIANTS.push({ cullLights, points, shadows, patterned, painted: true, toon: true });
// A card's uv rides in a vertex buffer of its own and its layer and cut in an instance buffer of theirs, one pair a
// placement, made only for a card group and read only by the carded build, so every other vertex layout is what it was.
const UV_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: 8, stepMode: 'vertex',
  attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x2' as GPUVertexFormat }],
};
const CARD_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: CARD_STRIDE * 4, stepMode: 'instance',
  attributes: [{ shaderLocation: 11, offset: 0, format: 'float32x2' as GPUVertexFormat }],
};
/**
 * The builds of the scene shader that are cards: every rung of the ladder, in both looks, and always patterned (as
 * the textured builds are, so that a card may wear a pattern and one that does not has the kind nought). Not made up
 * front: a game that has no card group never compiles one.
 */
const CARDED_VARIANTS: SceneVariant[] = [];
for (const toon of [false, true])
  for (const shadows of [true, false])
    for (const points of [true, false])
      for (const cullLights of [true, false]) CARDED_VARIANTS.push({ cullLights, points, shadows, patterned: true, carded: true, toon });
/**
 * The builds of the scene shader that have the flow kinds: every rung of the
 * ladder, in both looks, and always patterned. Not made up front: a game
 * that has no flowing group never compiles one.
 */
const FLOW_VARIANTS: SceneVariant[] = [];
for (const toon of [false, true])
  for (const shadows of [true, false])
    for (const points of [true, false])
      for (const cullLights of [true, false]) FLOW_VARIANTS.push({ cullLights, points, shadows, patterned: true, flowing: true, toon });

/** The flowing builds again, following a course: not made until a group with one is handed in. */
const COURSED_VARIANTS: SceneVariant[] = FLOW_VARIANTS.map((v) => ({ ...v, coursed: true }));
/** A course's buffer, place and heading, at the two vertex locations the flowing build leaves free. */
const COURSE_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: COURSE_STRIDE * 4, stepMode: 'vertex',
  attributes: [
    { shaderLocation: 3, offset: 0, format: 'float32x2' as GPUVertexFormat },
    { shaderLocation: 12, offset: 8, format: 'float32x3' as GPUVertexFormat },
  ],
};

/**
 * The builds of the scene shader that sway, for a group with patterns or without: every rung of the ladder, in both
 * looks. Not made up front: a game that has no swaying group never compiles one, and one whose swaying groups have no
 * patterns never compiles the patterned half.
 */
const SWAY_VARIANTS: SceneVariant[] = [];
for (const patterned of [false, true])
  for (const toon of [false, true])
    for (const shadows of [true, false])
      for (const points of [true, false])
        for (const cullLights of [true, false]) SWAY_VARIANTS.push({ cullLights, points, shadows, patterned, swaying: true, toon });

/** The builds of the scene shader for a made surface: every rung of the ladder, physically based and unpatterned. Not made up front, and those that sway as well not until one does. */
const SURFACED_VARIANTS: SceneVariant[] = [], SURFACED_SWAY_VARIANTS: SceneVariant[] = [];
for (const shadows of [true, false])
  for (const points of [true, false])
    for (const cullLights of [true, false]) {
      SURFACED_VARIANTS.push({ cullLights, points, shadows, surfaced: true });
      SURFACED_SWAY_VARIANTS.push({ cullLights, points, shadows, surfaced: true, swaying: true });
    }
/** A mesh's own surface, packed to twelve bytes a vertex, at locations the scene's other layouts leave free but the painted build's, and no group is both. */
const SURFACE_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: SURFACE_VERTEX_BYTES, stepMode: 'vertex',
  attributes: [
    { shaderLocation: 3, offset: 0, format: 'unorm16x4' as GPUVertexFormat },
    { shaderLocation: 12, offset: 8, format: 'unorm8x4' as GPUVertexFormat },
  ],
};

/** Every build of the scene shader, each with and without patterns and toon shading. */
const SCENE_VARIANTS: SceneVariant[] = [];
for (const toon of [false, true]) {
  for (const patterned of [false, true]) {
    for (const shadows of [true, false]) {
      for (const points of [true, false]) {
        for (const cullLights of [true, false]) SCENE_VARIANTS.push({ cullLights, points, shadows, patterned, toon });
      }
    }
  }
}

interface Uploaded {
  position: GPUBuffer;
  normal: GPUBuffer;
  index: GPUBuffer;
  instance: GPUBuffer;
  material: GPUBuffer;
  /** Every placement's pattern, all nought where the group has none, since every build of the shader reads it. */
  pattern: GPUBuffer;
  /** Whether the group has patterns, and draws through the build with the pattern code in it. */
  patterned: boolean;
  /** Whether any placement's pattern is a flow kind, which the static half redraws every frame and the flowing build draws. */
  flowing: boolean;
  /** A coursed group's place and heading, `COURSE_STRIDE` floats a vertex; none for a group without a course. */
  course: GPUBuffer | null;
  /** Every placement's texture, four floats each, for a group that has any layer named; none for a group that does not, which is drawn by a build that never reads it. */
  texture: GPUBuffer | null;
  /** Whether the group draws through the textured build. */
  textured: boolean;
  /** A painted mesh's measures, `PAINT_STRIDE` floats a vertex; none for a mesh that is not painted. */
  paint: GPUBuffer | null;
  /** A card group's uvs, two floats a vertex; none for a group that is not a card. */
  uv: GPUBuffer | null;
  /** A card group's layer and cut, two floats for each placement; none for a group that is not a card. */
  card: GPUBuffer | null;
  /** Whether the group draws through the carded build. */
  carded: boolean;
  /** Whether the group sways: it asked, with a strength over nought, and is drawn through the swaying builds while the wind blows. */
  swaying: boolean;
  /** A swaying group's three numbers, one uniform of four floats; none for a group that does not sway. */
  sway: GPUBuffer | null;
  /** The second bind group a swaying group is drawn with: the renderer's wind and clock, and its own numbers. */
  swayBind: GPUBindGroup | null;
  /** A surfaced group's vertices' own surface, its uniform and the bind group that holds it with the reliefs; none for any other. */
  surface: { vertices: GPUBuffer; uniform: GPUBuffer; bind: GPUBindGroup } | null;
  /** Whether the group is clear water, drawn in the clear pass and in no opaque pass, shadow map or occlusion. */
  clear: boolean;
  /** Whether the group is drawn into the shadow maps; false is the game's opting it out. */
  casts: boolean;
  /** Whether the group is drawn into the occlusion depth prepass; false is the game's opting it out. */
  occludes: boolean;
  indexCount: number;
  capacity: number;
  count: number;
  /** A spanned group's parts, a copy of the game's own, and where the runs a pass can see are written; none for a group drawn whole. */
  spans: { of: GroupSpans['of']; list: Span[]; runs: Int32Array } | null;
}

export class GameRenderer {
  readonly camera = new Camera();
  /** Resolves when every pipeline has compiled; `frame` draws nothing before. */
  readonly ready: Promise<void>;

  private scenePipelines = new Map<string, GPURenderPipeline>();
  /** The scene shader's builds and their layout, kept to make the multisampled pipelines from when a look first asks for them. */
  private sceneModules = new Map<string, GPUShaderModule>();
  private sceneLayoutPipeline: GPUPipelineLayout;
  private effectModule: GPUShaderModule;
  private effect!: GPURenderPipeline;
  private effectMsaa: GPURenderPipeline | null = null;
  /** The sky's pass, at one sample a pixel and at four, its uniform and its binding: made when a look first asks for a sky. */
  private skyPipeline: GPURenderPipeline | null = null;
  private skyMsaa: GPURenderPipeline | null = null;
  private skyBuild: Promise<unknown> | null = null;
  private skyBuffer: GPUBuffer | null = null;
  private skyBind: GPUBindGroup | null = null;
  private skyData = new Float32Array(SKY_FLOATS);
  /** Whether this frame draws the sky: written once a frame, before the kept half is baked and the scene drawn. */
  private skyOn = false;

  // The antialiasing: how much of it the look has asked for so far (an
  // index into ANTIALIAS), the builds each needs, compiled once when first
  // asked for and never before, and what each draws into, made at the
  // frame's size once its builds are in. The multisampled colour's samples
  // are thrown away once resolved; the depth's are kept for the fog.
  private antialiasAsked = 0;
  private antialiasBuilt: Promise<void> = Promise.resolve();
  private msaaBuild: Promise<void> | null = null;
  /** The flowing builds, made the first time a group with a flow kind is handed in and never before. */
  private flowBuild: Promise<void> | null = null;
  /** The coursed builds, made the first time a group with a course is handed in and never before. */
  private courseBuild: Promise<void> | null = null;
  /** The textured builds, made the first time a group with a texture is handed in and never before. */
  private textureBuild: Promise<void> | null = null;
  /** The carded builds, made the first time a card group is handed in and never before. */
  private cardBuild: Promise<void> | null = null;
  /** The painted builds, made the first time a group whose mesh carries paint is handed in and never before. */
  private paintBuild: Promise<void> | null = null;
  /**
   * The swaying builds, one promise for the groups without patterns and one for those with, each made the first time a
   * group that sways and has (or has not) patterns is handed in, and never before; and the two depth pipelines (the sun's
   * and spots' maps and the occlusion's prepass) that move a placement as they do.
   */
  private swayBuilds: [Promise<void> | null, Promise<void> | null] = [null, null];
  private swayDepthBuild: Promise<void> | null = null;
  /** The second bind group the swaying builds are made over: the wind and the clock, then the group's numbers. All made with the first swaying group. */
  private swayLayout: GPUBindGroupLayout | null = null;
  private swayPipelineLayout: GPUPipelineLayout | null = null;
  private swayDepthPipelineLayout: GPUPipelineLayout | null = null;
  private swayWindBuffer: GPUBuffer | null = null;
  private readonly swayWindData = new Float32Array(SWAY_WIND_FLOATS);
  private swayDepthPipeline: GPURenderPipeline | null = null;
  private swayOcclusionPipeline: GPURenderPipeline | null = null;
  /** The painted builds' second bind group: the knobs, and what holds them. All made with the first painted group. */
  private paintLayout: GPUBindGroupLayout | null = null;
  private paintPipelineLayout: GPUPipelineLayout | null = null;
  private paintBuffer: GPUBuffer | null = null;
  private paintBind: GPUBindGroup | null = null;
  /** The knobs as last written, and the scratch the look's are packed into to be compared with them: no allocation a frame. */
  private readonly paintWritten = new Float32Array(PAINT_SETS * PAINT_SET_FLOATS);
  private readonly paintScratch = new Float32Array(PAINT_SETS * PAINT_SET_FLOATS);
  /** The surfaced builds and their second bind group, made with the first surfaced group; the reliefs a game set, and the flat texel in their place while there are none. */
  private surfaceBuild: Promise<void> | null = null;
  /** The surfaced builds that sway, whose third bind group is the swaying builds' second, and their layout. */
  private surfaceSwayBuild: Promise<void> | null = null;
  private surfaceSwayPipelineLayout: GPUPipelineLayout | null = null;
  private surfaceLayout: GPUBindGroupLayout | null = null;
  private surfacePipelineLayout: GPUPipelineLayout | null = null;
  private surfaceRungs: GPUBuffer | null = null;
  private surfaceReliefOn = -1;
  private reliefTexture: GPUTexture | null = null;
  private reliefSampler: GPUSampler | null = null;
  private fxaaBuild: Promise<void> | null = null;
  private msaaCompiled = false;
  private fxaaCompiled = false;
  private msaaColour: GPUTexture | null = null;
  private msaaDepth: GPUTexture | null = null;
  private msaaKeptColour: GPUTexture | null = null;
  private msaaKeptDepth: GPUTexture | null = null;
  /** Whether the kept frame at four samples a pixel still matches the static half. */
  private keptStaleMsaa = true;
  private fogMsaaLayout: GPUBindGroupLayout | null = null;
  private fogMsaaPipeline: GPURenderPipeline | null = null;
  private fogMsaaBind: GPUBindGroup | null = null;
  private fxaaLayout: GPUBindGroupLayout | null = null;
  private fxaaPipeline: GPURenderPipeline | null = null;
  private fxaaBind: GPUBindGroup | null = null;
  /** The frame as shown, before FXAA reads it: the composite's target when FXAA is on. */
  private shown: GPUTexture | null = null;
  private composite!: GPURenderPipeline;
  private compiled = false;

  private sceneLayout: GPUBindGroupLayout;
  private effectLayout: GPUBindGroupLayout;
  private compositeLayout: GPUBindGroupLayout;
  /** The bloom passes: bright to a quarter-size texture, then a blur each way. */
  private postLayout: GPUBindGroupLayout;
  private bright!: GPURenderPipeline;
  private blur!: GPURenderPipeline;
  private postBuffer: GPUBuffer;
  private postData = new Float32Array(12);
  private blurH: GPUBuffer;
  private blurV: GPUBuffer;
  private postSampler: GPUSampler;
  private bloomA: GPUTexture | null = null;
  private bloomB: GPUTexture | null = null;
  private brightBind: GPUBindGroup | null = null;
  private blurBindA: GPUBindGroup | null = null;
  private blurBindB: GPUBindGroup | null = null;
  private postTime = 0;
  /**
   * The focus's passes, made the first time a post asks for a focus: the frame and its circles to half size (with
   * the scene's depth at one sample and at four), the gather, and the blend back over the frame (at one and at four),
   * and their targets at half the frame's size, made again on a resize.
   */
  private focusBuild: Promise<void> | null = null;
  private focusDownLayout: GPUBindGroupLayout | null = null;
  private focusDownMsaaLayout: GPUBindGroupLayout | null = null;
  private focusBlendLayout: GPUBindGroupLayout | null = null;
  private focusBlendMsaaLayout: GPUBindGroupLayout | null = null;
  private focusGatherLayout: GPUBindGroupLayout | null = null;
  private focusReachLayout: GPUBindGroupLayout | null = null;
  private focusReachAcross: GPURenderPipeline | null = null;
  private focusReachDown: GPURenderPipeline | null = null;
  private focusNear: GPUTexture | null = null;
  private focusAcross: GPUTexture | null = null;
  private focusReach: GPUTexture | null = null;
  private focusReachAcrossBind: GPUBindGroup | null = null;
  private focusReachDownBind: GPUBindGroup | null = null;
  private focusDown: GPURenderPipeline | null = null;
  private focusDownMsaa: GPURenderPipeline | null = null;
  private focusGather: GPURenderPipeline | null = null;
  private focusBlend: GPURenderPipeline | null = null;
  private focusBlendMsaa: GPURenderPipeline | null = null;
  private focusBuffer: GPUBuffer | null = null;
  private readonly focusData = new Float32Array(FOCUS_FLOATS);
  private focusA: GPUTexture | null = null;
  private focusB: GPUTexture | null = null;
  private focusDownBind: GPUBindGroup | null = null;
  private focusDownMsaaBind: GPUBindGroup | null = null;
  private focusGatherBind: GPUBindGroup | null = null;
  private focusBlendBind: GPUBindGroup | null = null;
  private focusBlendMsaaBind: GPUBindGroup | null = null;
  post: Post = { ...DEFAULT_POST };
  /**
   * The volume the frame is seen through. Density at nothing is no fog and
   * no passes; see `fog.ts` for what the rest of it means.
   */
  fog: Fog = { ...NO_FOG };
  /**
   * What fogs the particles and sprites: `'behind'` (the default, drawing
   * exactly as before) or `'own'`.
   *
   * `'own'` is for smoke seen against the sky. A particle writes no depth, so
   * with `'behind'` the march fogs it by what is behind it, which over open sky
   * is the fog's whole reach, and a column of smoke over a hazy island is
   * hazed into the sky. With `'own'` they are drawn after the fog has been laid
   * on the scene and before the bloom and the post chain read it, still tested
   * against the scene's depth, and each fragment is fogged by its own distance
   * from the eye: its colour times what the fog lets through, plus the fog's
   * light in front of it, in its own premultiplied blend.
   *
   * That fog is the march's in closed form and has no maps to read, so it
   * leaves out the sun's shadows and the spot cones, and it does not taper
   * over the last third of the reach as the march does (see `fogAhead`). With
   * the fog off (its rung, or no density) or the particles rung off, nothing
   * changes: with no fog there is nothing to lay on them, and they are drawn in
   * the scene pass as with `'behind'`. The effect layers are not particles and
   * stay in the scene pass, so the march fogs them as ever.
   *
   * At four samples a pixel the particles are still depth-tested against the
   * scene, by a depth resolved from the four (the nearest of them, see
   * `depthResolveSource`) into the frame's own single-sample depth, since the
   * scene pass has been resolved and its samples thrown away by the time the
   * fog is on; they are then drawn into the resolved colour at one sample, so
   * they are not smoothed at their edges, which soft quads do not have.
   *
   * The builds it needs are compiled the first time it is asked for, never
   * before; `prepare` compiles them and says when they are in, and until then
   * a frame is drawn as with `'behind'`.
   */
  particleFog: ParticleFog = 'behind';
  /** The fogged particles' own builds, asked for once, and the depth resolve at four samples that goes with them. */
  private ownBuild: Promise<void> | null = null;
  /**
   * Clear water's pass, built the first time a clear group is handed in (`askClear`): its pipelines, with and without
   * the sun's shadow, the pass before it that makes the opaque depth readable at one sample and four, the copy of the
   * opaque frame it reads what is under the water from, and its uniform. None of it is made for a game with no clear
   * water.
   */
  private clearBuild: Promise<void> | null = null;
  private clearPipelines = new Map<boolean, GPURenderPipeline>();
  private clearDepthPipelines = new Map<number, GPURenderPipeline>();
  private clearDepthLayouts = new Map<number, GPUBindGroupLayout>();
  private clearDepthBinds = new Map<number, GPUBindGroup>();
  private clearLayout: GPUBindGroupLayout | null = null;
  private clearBuffer: GPUBuffer | null = null;
  private clearBind: GPUBindGroup | null = null;
  /** The shore field a game handed over, its texture, and the texel of nought bound in its place while there is none. */
  private shoreField: ShoreField | null = null;
  private shoreTexture: GPUTexture | null = null;
  private noShore: GPUTexture | null = null;
  private shoreSampler: GPUSampler | null = null;
  private opaque: GPUTexture | null = null;
  private opaqueDepth: GPUTexture | null = null;
  /** The clear pass's uniform and the camera's inverse it is packed from, made once and written each frame. */
  private readonly clearFrame = new Float32Array(CLEAR_FRAME_FLOATS);
  /** The splash rings the clear water draws, as `setRings` last took them, and how many. */
  private readonly clearRings = new Float32Array(RING_SLOTS * RING_FLOATS);
  private clearRingCount = 0;
  private readonly clearInverse = new Float32Array(16);
  /**
   * Clear water mirroring the scene (`ClearWater.mirrorScene`), all of it made when it is first asked for and none of it
   * before: the frame uniform with the view turned over in the water's plane and its scene bind group, a half-size frame
   * and depth to draw the opaque groups into, and a build of the scene shader for each kind of group drawn that way
   * (`mirrorMask` says which; at most 256, each made once, and kept for as long as the renderer is). The frame and its depth
   * are let go when the option is turned off, and made again by the next frame that needs them, at half the frame's size
   * as it then is (so after a resize, the first frame remakes them); nothing is made in a frame that has them.
   */
  private mirrorFrameBuffer: GPUBuffer | null = null;
  private mirrorBind: GPUBindGroup | null = null;
  private readonly mirrorData = new Float32Array(32 + TOON_FLOATS);
  private mirrorColour: GPUTexture | null = null;
  private mirrorColourView: GPUTextureView | null = null;
  private mirrorDepthTexture: GPUTexture | null = null;
  private mirrorDepthView: GPUTextureView | null = null;
  private noMirror: GPUTexture | null = null;
  private noMirrorDepth: GPUTexture | null = null;
  private mirrorPipelines = new Map<number, GPURenderPipeline>();
  private mirrorPending = new Set<number>();
  private mirrorBuilds: Promise<void>[] = [];
  private resolveLayout: GPUBindGroupLayout | null = null;
  private resolvePipeline: GPURenderPipeline | null = null;
  private resolveBind: GPUBindGroup | null = null;
  private fogLayout: GPUBindGroupLayout;
  private fogBlendLayout: GPUBindGroupLayout;
  private fogPipeline!: GPURenderPipeline;
  private fogBlendPipeline!: GPURenderPipeline;
  private fogBuffer: GPUBuffer;
  private fogData = new Float32Array(FOG_FLOATS);
  private coneBuffer: GPUBuffer;
  private coneData = new Float32Array(SPOT_SHADOWS * CONE_FLOATS);
  private fogMap: GPUTexture | null = null;
  private fogBind: GPUBindGroup | null = null;
  private fogBlendBind: GPUBindGroup | null = null;
  private sceneBind: GPUBindGroup | null = null;
  /** What the scene bind group was last made from, to make it again when the occlusion's texture is. */
  private environment: { specular: GPUTexture; brdf: GPUTexture } | null = null;
  /**
   * The occlusion: its passes, the depth-only pipeline that draws everything
   * into its depth at render resolution, the camera matrix that pass reads,
   * and a white texel the scene reads in its place when there is none.
   */
  private occlusion: ContactOcclusion;
  private occlusionDepthPipeline!: GPURenderPipeline;
  private occlusionPassBuffer: GPUBuffer;
  private occlusionPassBind: GPUBindGroup;
  private noOcclusion: GPUTexture;
  /** The ground texture the scene binds when a game has set none: one neutral grey texel, which modulates nothing, so a group that asks before the layers are in is drawn as it would be without. */
  private noTexture: GPUTexture;
  private groundSampler: GPUSampler;
  /** The card images the scene binds when a game has set none: one opaque white texel, so a card that asks before the images are in is not cut at all. */
  private noCards: GPUTexture;
  private cardSampler: GPUSampler;
  private cardTexture: GPUTexture | null = null;
  /** The layers a game set, or null; and the pass that makes their mips, made with the first. */
  private groundTexture: GPUTexture | null = null;
  private mipBlitter: MipBlitter | null = null;
  private effectBind: GPUBindGroup | null = null;
  private compositeBind: GPUBindGroup | null = null;

  private frameBuffer: GPUBuffer;
  private frameData = new Float32Array(32 + TOON_FLOATS);
  private lightBuffer: GPUBuffer;
  private effectBuffer: GPUBuffer;
  private quadBuffer: GPUBuffer;
  private sampler: GPUSampler;
  private maxLod = 0;
  /** Tint rgb and the viewport aspect the effect shader rounds its glows by. */
  private effectUniform = new Float32Array([1, 1, 1, 1]);
  private lightCount = 0;

  private colour: GPUTexture | null = null;
  private depth: GPUTexture | null = null;

  // The shadow maps: one for the sun, a stack for the spotlights, a
  // comparison sampler to read them through, the matrices they were
  // rendered with, and a depth-only pipeline to render them.
  private sunMap: GPUTexture;
  private spotMaps: GPUTexture;
  private shadowSampler: GPUSampler;
  private shadowBuffer: GPUBuffer;
  // the sun's matrix and params, a matrix a spot, the spots' params, and the
  // soft kernel's bias — which is a length, so it is computed, not written in
  private shadowData = new Float32Array(16 + 4 + SPOT_SHADOWS * 16 + 4 + 4);
  private depthPipeline!: GPURenderPipeline;
  private depthLayout: GPUBindGroupLayout;
  /**
   * The cut depth passes' layout: `depthLayout`'s one matrix, and the card images and their sampler after it, which is
   * what `DEPTH_CUT_WGSL` declares. Its bind groups are made again with the images, and not before a card group is
   * handed in, since until then there is no pipeline to read them.
   */
  private cutLayout: GPUBindGroupLayout;
  private cutPassBinds: GPUBindGroup[] = [];
  private cutOcclusionBind: GPUBindGroup | null = null;
  /** The cut depth pipelines, made with the carded builds: the shadow maps' and the occlusion prepass's. */
  private cutDepthPipeline: GPURenderPipeline | null = null;
  private cutOcclusionPipeline: GPURenderPipeline | null = null;
  /** One matrix buffer and bind group per pass: the sun's, then a spot's each. */
  private passBuffers: GPUBuffer[] = [];
  private passBinds: GPUBindGroup[] = [];
  private sunBox: Box | null = null;
  /** The spotlights being shadowed this frame: what to render each layer from. */
  private spots: { position: [number, number, number]; direction: [number, number, number]; outer: number; reach: number; colour: [number, number, number]; cosInner: number; cosOuter: number }[] = [];
  private lightScratch = new Float32Array(0);
  /** Which lights reach where, for the made surface: on the GPU, and the words of it here, which are also read as floats. */
  private lightGrid: { buffer: GPUBuffer; words: Uint32Array<ArrayBuffer>; floats: Float32Array } | null = null;
  private keptColour: GPUTexture | null = null;
  private keptDepth: GPUTexture | null = null;
  private width = 0;
  private height = 0;

  private staticGroups: Uploaded[] = [];
  /** The grass, made when a game first asks for it and not before. */
  private grass: GrassPass | null = null;
  /** Whether the grass was grown this frame, and so is drawn in it. */
  private grassGrown = false;
  private dynamicGroups: Uploaded[] = [];
  /** Whether the kept frame still matches the static half. */
  private keptStale = true;

  economy: GameEconomy = { ...FULL_ECONOMY };
  /** The look, opened at `defaultLook(mmPerUnit)` by the constructor. */
  look: Look = { ...DEFAULT_LOOK };
  /**
   * The particles, simulated on the GPU: see `particles.ts`. The game emits
   * into them through `emit` and they are moved and drawn by `frame`.
   * Gravity is in the game's own units a second squared — the renderer has
   * no opinion about what a unit is, and the default is the earth's, put into
   * that unit through `mmPerUnit`.
   */
  readonly particles: Particles;
  /** The earth's, in the caller's units, unless the game says otherwise. */
  gravity: number;
  /**
   * The game's own clock, in seconds, which the grass's wind reads: the
   * game sets it each frame from the time it steps, so a paused game, or a
   * test that sets the same moment twice, draws the same picture. The
   * renderer never reads a clock for it. Nought until it is set.
   */
  time = 0;
  /** The wind the grass bends in, which the game drives. Still until it is set. */
  wind: Wind = { ...STILL };

  /**
   * The clock the grain and the dither roll on, in seconds: each frame runs it on by its `dt`. A game may set it, so a
   * still drawn at one moment (a photograph's page, a replay's frame) has the same grain whenever it is drawn, and set
   * it back after. A clock that is not a number starts again from nought.
   */
  get postClock(): number {
    return this.postTime;
  }
  set postClock(t: number) {
    this.postTime = Number.isFinite(t) ? t : 0;
  }

  /**
   * How many millimetres one world unit is. The world itself — meshes,
   * matrices, camera, lights, emitters — stays in whatever unit the caller
   * works in; this is how the renderer states its own fixed sizes in that
   * unit, and it is the whole of what `render/` learned when it was made a
   * library. Nothing here is fixed in a real size the way a groove or a vein
   * wire is; what needs it is the defaults that carry a length, the floors
   * under the lengths a division needs, and the near plane of a spot's
   * shadow map.
   */
  readonly mmPerUnit: number;

  /** A fixed size, from millimetres into the world's own unit. */
  private mm(millimetres: number) { return millimetres / this.mmPerUnit; }

  constructor(private ctx: Gpu, private lightCapacity = 512, private effectCapacity = 256, particleCapacity = 16384, mmPerUnit = 1) {
    const { device } = ctx;
    this.mmPerUnit = mmPerUnit > 0 ? mmPerUnit : 1;
    this.look = defaultLook(this.mmPerUnit);
    this.fog = noFog(this.mmPerUnit);
    this.gravity = this.mm(EARTH_MM);
    this.particles = new Particles(ctx, particleCapacity, 128, HDR, DEPTH);
    this.particles.washEpsilon = this.mm(WASH_EPSILON_MM);
    this.frameBuffer = device.createBuffer({ label: 'game frame', size: (32 + TOON_FLOATS) * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.lightBuffer = emptyBuffer(device, Math.max(1, lightCapacity) * LIGHT_STRIDE * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, 'point lights');
    this.effectBuffer = device.createBuffer({ label: 'effect', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.effectBuffer, 0, this.effectUniform);
    this.quadBuffer = emptyBuffer(device, Math.max(1, effectCapacity) * EFFECT_STRIDE * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, 'effect quads');
    this.sampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear' });

    // The maps are made once at a fixed size and never resized: a map is
    // sized to what it covers, not to the window. 2048 across an arena
    // twelve metres wide is six millimetres a texel.
    // COPY_SRC so a test can read a map back and see what is in it. A
    // shadow that does not appear has no other symptom, and a map dumped as
    // a picture answers in one run what pixel checks argue about for an hour.
    const mapUsage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC;
    this.sunMap = device.createTexture({ label: 'sun shadow', size: [SUN_MAP, SUN_MAP], format: SHADOW, usage: mapUsage });
    this.spotMaps = device.createTexture({ label: 'spot shadows', size: [SPOT_MAP, SPOT_MAP, SPOT_SHADOWS], format: SHADOW, usage: mapUsage });
    // linear filtering on a comparison sampler is the hardware's own PCF
    this.shadowSampler = device.createSampler({ label: 'shadow compare', compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' });
    this.shadowBuffer = device.createBuffer({ label: 'shadows', size: this.shadowData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.depthLayout = device.createBindGroupLayout({
      label: 'shadow pass',
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } }],
    });
    for (let i = 0; i < 1 + SPOT_SHADOWS; i++) {
      const b = device.createBuffer({ label: `shadow pass ${i}`, size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this.passBuffers.push(b);
      this.passBinds.push(device.createBindGroup({ label: `shadow pass ${i}`, layout: this.depthLayout, entries: [{ binding: 0, resource: { buffer: b } }] }));
    }
    this.cutLayout = device.createBindGroupLayout({
      label: 'shadow pass, cut',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });
    this.occlusion = new ContactOcclusion(ctx, DEPTH);
    this.occlusionPassBuffer = device.createBuffer({ label: 'occlusion depth pass', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.occlusionPassBind = device.createBindGroup({ label: 'occlusion depth pass', layout: this.depthLayout, entries: [{ binding: 0, resource: { buffer: this.occlusionPassBuffer } }] });
    this.noOcclusion = device.createTexture({ label: 'no occlusion', size: [1, 1], format: 'r8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: this.noOcclusion }, new Uint8Array([255]), {}, [1, 1]);
    // mid-grey, not white: the build reads a texel about its mid-grey and doubles it, so this one is the identity (128 of 255, a part in 250 high)
    this.noTexture = device.createTexture({ label: 'no ground texture', size: [1, 1, 1], format: GROUND_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: this.noTexture }, new Uint8Array([128, 128, 128, 128]), {}, [1, 1, 1]);
    this.groundSampler = device.createSampler({ label: 'ground texture', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat', maxAnisotropy: 16 });

    // opaque white, so that a card with no image yet keeps every fragment; the cut is on alpha alone
    this.noCards = device.createTexture({ label: 'no card images', size: [1, 1, 1], format: GROUND_FORMAT, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: this.noCards }, new Uint8Array([255, 255, 255, 255]), {}, [1, 1, 1]);
    // repeat, since the kit's leaf cards tile their uvs past one; the mips come down to a single texel
    this.cardSampler = device.createSampler({ label: 'card images', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' });

    // The bindings past the ground texture's are the cards': a build that does not declare them (all but the carded
    // ones) is given the same layout, which is allowed because the pipeline layout is explicit, not 'auto'.
    this.sceneLayout = device.createBindGroupLayout({
      label: 'game scene',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: 'cube' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'comparison' } },
        { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 10, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
        { binding: 11, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 12, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array' } },
        { binding: 13, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });
    this.effectLayout = device.createBindGroupLayout({
      label: 'game effects',
      entries: [
        // the vertex stage reads the aspect out of it, the fragment the tint
        { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      ],
    });
    this.compositeLayout = device.createBindGroupLayout({
      label: 'game composite',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    this.postLayout = device.createBindGroupLayout({
      label: 'game post',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    this.fogLayout = device.createBindGroupLayout({
      label: 'game fog',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'comparison' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
      ],
    });
    this.fogBlendLayout = device.createBindGroupLayout({
      label: 'game fog blend',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });
    this.fogBuffer = device.createBuffer({ label: 'fog', size: FOG_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.coneBuffer = device.createBuffer({ label: 'fog cones', size: SPOT_SHADOWS * CONE_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.postBuffer = device.createBuffer({ label: 'post', size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.blurH = device.createBuffer({ label: 'blur across', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.blurV = device.createBuffer({ label: 'blur down', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.postSampler = device.createSampler({ label: 'post', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });

    // Every permutation is built up front, each with and without patterns and toon shading.
    // They compile in parallel with each other, and a ladder that had to wait
    // for a compile before it could step would step too late to matter.
    this.sceneLayoutPipeline = device.createPipelineLayout({ bindGroupLayouts: [this.sceneLayout] });
    const waits: Promise<unknown>[] = SCENE_VARIANTS.map((v) => {
      const module = shader(device, sceneSource(v), `game scene ${GameRenderer.key(v)}`);
      this.sceneModules.set(GameRenderer.key(v), module);
      return device.createRenderPipelineAsync(this.sceneDescriptor(v, module, 1))
        .then((p) => { this.scenePipelines.set(GameRenderer.key(v), p); });
    });

    // The depth pass: position and placement in, depth out, nothing else.
    // A slope-scaled bias in the rasteriser rather than in the lookup alone,
    // because the two together are what stop a flat floor shadowing itself
    // in stripes.
    const dp = shader(device, DEPTH_WGSL, 'shadow depth');
    waits.push(device.createRenderPipelineAsync({
      label: 'shadow depth',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.depthLayout] }),
      vertex: {
        module: dp, entryPoint: 'vsMain',
        buffers: [
          { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
          INSTANCE_LAYOUT,
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: SHADOW, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 2 },
    }).then((p) => { this.depthPipeline = p; }));
    // the same pass for the occlusion, into the frame's depth format and with
    // no bias: this depth is looked at, not compared against
    waits.push(device.createRenderPipelineAsync({
      label: 'occlusion depth',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.depthLayout] }),
      vertex: {
        module: dp, entryPoint: 'vsMain',
        buffers: [
          { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
          INSTANCE_LAYOUT,
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'less' },
    }).then((p) => { this.occlusionDepthPipeline = p; }));
    waits.push(this.occlusion.ready);

    this.effectModule = shader(device, EFFECT_WGSL, 'game effects');
    waits.push(device.createRenderPipelineAsync(this.effectDescriptor(1)).then((p) => { this.effect = p; }));

    for (const [label, code, target] of [['game bright', BRIGHT_WGSL, HDR], ['game blur', BLUR_WGSL, HDR]] as const) {
      const m = shader(device, code, label);
      waits.push(device.createRenderPipelineAsync({
        label,
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.postLayout] }),
        vertex: { module: m, entryPoint: 'vsMain' },
        fragment: { module: m, entryPoint: 'fsMain', targets: [{ format: target }] },
        primitive: { topology: 'triangle-list' },
      }).then((p) => { if (label === 'game bright') this.bright = p; else this.blur = p; }));
    }

    const fogModule = shader(device, FOG_WGSL, 'game fog');
    waits.push(device.createRenderPipelineAsync({
      label: 'game fog',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.fogLayout] }),
      vertex: { module: fogModule, entryPoint: 'vsMain' },
      fragment: { module: fogModule, entryPoint: 'fsMain', targets: [{ format: HDR }] },
      primitive: { topology: 'triangle-list' },
    }).then((p) => { this.fogPipeline = p; }));

    // scattered light added, what got through multiplying what is there: the
    // frame is fogged in place, before the bloom reads it, so a lamp in the
    // mist blooms the mist and not the lamp it can no longer see
    const fogBlend = shader(device, FOG_BLEND_WGSL, 'game fog blend');
    waits.push(device.createRenderPipelineAsync({
      label: 'game fog blend',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.fogBlendLayout] }),
      vertex: { module: fogBlend, entryPoint: 'vsMain' },
      fragment: {
        module: fogBlend, entryPoint: 'fsMain',
        targets: [{
          format: HDR,
          blend: {
            color: { srcFactor: 'one', dstFactor: 'src-alpha', operation: 'add' },
            alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
          },
        }],
      },
      primitive: { topology: 'triangle-list' },
    }).then((p) => { this.fogBlendPipeline = p; }));

    const comp = shader(device, COMPOSITE_WGSL, 'game composite');
    waits.push(device.createRenderPipelineAsync({
      label: 'game composite',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.compositeLayout] }),
      vertex: { module: comp, entryPoint: 'vsMain' },
      fragment: { module: comp, entryPoint: 'fsMain', targets: [{ format: ctx.format }] },
      primitive: { topology: 'triangle-list' },
    }).then((p) => { this.composite = p; }));

    waits.push(this.particles.ready);
    this.ready = Promise.all(waits).then(() => { this.compiled = true; });
  }

  private static key(v: SceneVariant, samples = 1) {
    return `${v.cullLights === false ? 'naive' : 'culled'}-${v.points === false ? 'sun' : 'points'}-${v.shadows === false ? 'flat' : 'shadowed'}${v.patterned ? '-patterned' : ''}${v.flowing ? '-flowing' : ''}${v.coursed ? '-coursed' : ''}${v.textured ? '-textured' : ''}${v.carded ? '-carded' : ''}${v.painted ? '-painted' : ''}${v.swaying ? '-swaying' : ''}${v.surfaced ? '-surfaced' : ''}${v.mirrored ? '-mirrored' : ''}${v.toon ? '-toon' : ''}${samples > 1 ? `-x${samples}` : ''}`;
  }

  /** A build of the scene shader as a pipeline, at one sample a pixel or several. */
  private sceneDescriptor(v: SceneVariant, module: GPUShaderModule, samples: number): GPURenderPipelineDescriptor {
    return {
      label: `game scene ${GameRenderer.key(v, samples)}`,
      layout: v.painted ? this.paintPipelineLayout! : v.swaying && v.surfaced ? this.surfaceSwayPipelineLayout! : v.swaying ? this.swayPipelineLayout! : v.surfaced ? this.surfacePipelineLayout! : this.sceneLayoutPipeline,
      vertex: {
        module, entryPoint: 'vsMain',
        buffers: [
          { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
          { arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }] },
          INSTANCE_LAYOUT,
          MATERIAL_LAYOUT,
          PATTERN_LAYOUT,
          ...(v.coursed ? [COURSE_LAYOUT] : []),
          ...(v.textured ? [TEXTURE_LAYOUT] : []),
          ...(v.carded ? [UV_LAYOUT, CARD_LAYOUT] : []),
          ...(v.painted ? [PAINT_LAYOUT] : []),
          ...(v.surfaced ? [SURFACE_LAYOUT] : []),
        ],
      },
      fragment: { module, entryPoint: 'fsMain', targets: [{ format: HDR }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'less' },
      multisample: v.coverage ? { count: samples, alphaToCoverageEnabled: true } : { count: samples },
    };
  }

  /**
   * A card's pipeline at four samples: its own build of the shader, with alpha to coverage in place of the discard.
   * The one-sample pipeline of the same variant shares neither the module nor the setting; the key is the same,
   * for it says the samples, and there is still one pipeline a variant at each count.
   */
  private cardMsaa(v: SceneVariant) {
    const coverage = { ...v, coverage: true };
    const key = GameRenderer.key(v, SAMPLES);
    const module = shader(this.ctx.device, sceneSource(coverage), `game scene ${key}`);
    return this.ctx.device.createRenderPipelineAsync(this.sceneDescriptor(coverage, module, SAMPLES)).then((p) => { this.scenePipelines.set(key, p); });
  }

  /** The effect layers' pipeline, at one sample a pixel or several. */
  private effectDescriptor(samples: number): GPURenderPipelineDescriptor {
    const additive: GPUBlendState = {
      color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    };
    return {
      label: samples > 1 ? `game effects x${samples}` : 'game effects',
      layout: this.ctx.device.createPipelineLayout({ bindGroupLayouts: [this.effectLayout] }),
      vertex: { module: this.effectModule, entryPoint: 'vsMain' },
      fragment: { module: this.effectModule, entryPoint: 'fsMain', targets: [{ format: HDR, blend: additive }] },
      primitive: { topology: 'triangle-list' },
      // tested but never written: no layer may reject another
      depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'less-equal' },
      multisample: { count: samples },
    };
  }

  /**
   * Compiles whatever the look asks for that is not compiled yet, and
   * resolves when it is in: today, the antialiasing's builds, which are
   * made the first time a look asks for them and never before. `frame`
   * starts them itself and draws with what is compiled until they are in,
   * so a game that wants its first frame antialiased awaits this after
   * setting its look, as it awaits `ready`; one that does not is
   * antialiased a few frames in. Four samples a pixel compile everything
   * that draws into the scene again (the scene's builds, the effect layers,
   * the particles, the grass if there is any, and the fog's march), and
   * FXAA compiles one pass; with them in, the ladder steps between them in
   * a frame.
   */
  async prepare(): Promise<void> {
    await this.ready;
    this.askAntialias();
    await this.antialiasBuilt;
    await this.flowBuild;
    await this.courseBuild;
    await this.textureBuild;
    await this.cardBuild;
    await this.paintBuild;
    await this.swayBuilds[0];
    await this.swayBuilds[1];
    await this.swayDepthBuild;
    await this.surfaceBuild;
    await this.surfaceSwayBuild;
    await this.moteBuild;
    this.askOwnFog();
    await this.ownBuild;
    this.askSky();
    await this.skyBuild;
    await this.clearBuild;
    this.askMirror();
    await Promise.all(this.mirrorBuilds);
    this.mirrorBuilds.length = 0;
    this.askFocus();
    await this.focusBuild;
  }

  /**
   * Starts the focus's builds, once, the first time a post asks for a focus: its seven pipelines, its uniform, and its
   * targets once they are in. A game that never asks makes none of it.
   */
  private askFocus() {
    if (this.focusBuild || !focusAsked(this.post.focus)) return;
    const { device } = this.ctx;
    const F = GPUShaderStage.FRAGMENT;
    // the blend reads the near layer too, at 4
    const depthLayout = (label: string, multisampled: boolean, near: boolean) => device.createBindGroupLayout({
      label,
      entries: [
        { binding: 0, visibility: F, texture: {} },
        { binding: 1, visibility: F, texture: { sampleType: 'depth', multisampled } },
        { binding: 2, visibility: F, sampler: {} },
        { binding: 3, visibility: F, buffer: { type: 'uniform' } },
        ...(near ? [{ binding: 4, visibility: F, texture: {} }] : []),
      ],
    });
    this.focusDownLayout = depthLayout('game focus down', false, false);
    this.focusDownMsaaLayout = depthLayout('game focus down x4', true, false);
    this.focusBlendLayout = depthLayout('game focus blend', false, true);
    this.focusBlendMsaaLayout = depthLayout('game focus blend x4', true, true);
    this.focusGatherLayout = device.createBindGroupLayout({
      label: 'game focus gather',
      entries: [
        { binding: 0, visibility: F, texture: {} },
        { binding: 1, visibility: F, sampler: {} },
        { binding: 2, visibility: F, buffer: { type: 'uniform' } },
        { binding: 3, visibility: F, texture: {} },
      ],
    });
    this.focusReachLayout = device.createBindGroupLayout({
      label: 'game focus reach',
      entries: [
        { binding: 0, visibility: F, texture: {} },
        { binding: 1, visibility: F, buffer: { type: 'uniform' } },
      ],
    });
    this.focusBuffer = device.createBuffer({ label: 'game focus', size: FOCUS_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    // the blurred frame laid over the sharp one by its alpha, the frame's own alpha kept
    const over: GPUBlendState = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
    };
    const build = (label: string, code: string, layout: GPUBindGroupLayout, blend?: GPUBlendState, targets = 1, format: GPUTextureFormat = HDR) => {
      const module = shader(device, code, label);
      return device.createRenderPipelineAsync({
        label,
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        vertex: { module, entryPoint: 'vsMain' },
        fragment: { module, entryPoint: 'fsMain', targets: Array.from({ length: targets }, () => ({ format, ...(blend ? { blend } : {}) })) },
        primitive: { topology: 'triangle-list' },
      });
    };
    this.focusBuild = Promise.all([
      build('game focus down', FOCUS_DOWN_WGSL, this.focusDownLayout).then((p) => { this.focusDown = p; }),
      build('game focus down x4', focusDownSource(SAMPLES), this.focusDownMsaaLayout).then((p) => { this.focusDownMsaa = p; }),
      build('game focus reach across', FOCUS_REACH_ACROSS_WGSL, this.focusReachLayout, undefined, 1, FOCUS_REACH_FORMAT).then((p) => { this.focusReachAcross = p; }),
      build('game focus reach down', FOCUS_REACH_DOWN_WGSL, this.focusReachLayout, undefined, 1, FOCUS_REACH_FORMAT).then((p) => { this.focusReachDown = p; }),
      // two layers: each pixel's own blur, and the near field spread over everything
      build('game focus gather', FOCUS_GATHER_WGSL, this.focusGatherLayout, undefined, 2).then((p) => { this.focusGather = p; }),
      build('game focus blend', FOCUS_BLEND_WGSL, this.focusBlendLayout, over).then((p) => { this.focusBlend = p; }),
      build('game focus blend x4', focusBlendSource(SAMPLES), this.focusBlendMsaaLayout, over).then((p) => { this.focusBlendMsaa = p; }),
    ]).then(() => { this.makeFocusTargets(); });
  }

  /**
   * The focus's half-size pair and its bind groups over the frame's colour and depth: made once its builds are in, and
   * again when the frame is resized or its four-sample depth is made again.
   */
  private makeFocusTargets() {
    if (!this.focusGather || !this.focusDownLayout || !this.focusDownMsaaLayout || !this.focusBlendLayout || !this.focusBlendMsaaLayout || !this.focusGatherLayout || !this.focusReachLayout || !this.focusBuffer || !this.width || !this.colour || !this.depth) return;
    const { device } = this.ctx;
    for (const t of [this.focusA, this.focusB, this.focusNear, this.focusAcross, this.focusReach]) t?.destroy();
    const hw = Math.max(1, Math.ceil(this.width / 2)), hh = Math.max(1, Math.ceil(this.height / 2));
    const qw = Math.max(1, Math.ceil(hw / 2)), qh = Math.max(1, Math.ceil(hh / 2));
    const size = [hw, hh];
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    this.focusA = device.createTexture({ label: 'focus a', size, format: HDR, usage });
    this.focusB = device.createTexture({ label: 'focus b', size, format: HDR, usage });
    this.focusNear = device.createTexture({ label: 'focus near', size, format: HDR, usage });
    this.focusAcross = device.createTexture({ label: 'focus reach across', size: [qw, hh], format: FOCUS_REACH_FORMAT, usage });
    this.focusReach = device.createTexture({ label: 'focus reach', size: [qw, qh], format: FOCUS_REACH_FORMAT, usage });
    const reach = (label: string, from: GPUTexture) => device.createBindGroup({
      label, layout: this.focusReachLayout!,
      entries: [{ binding: 0, resource: from.createView() }, { binding: 1, resource: { buffer: this.focusBuffer! } }],
    });
    this.focusReachAcrossBind = reach('game focus reach across', this.focusA);
    this.focusReachDownBind = reach('game focus reach down', this.focusAcross);
    const four = (label: string, layout: GPUBindGroupLayout, tex: GPUTexture, depth: GPUTexture, near?: GPUTexture) => device.createBindGroup({
      label, layout,
      entries: [
        { binding: 0, resource: tex.createView() },
        { binding: 1, resource: depth.createView() },
        { binding: 2, resource: this.postSampler },
        { binding: 3, resource: { buffer: this.focusBuffer! } },
        ...(near ? [{ binding: 4, resource: near.createView() }] : []),
      ],
    });
    this.focusDownBind = four('game focus down', this.focusDownLayout, this.colour, this.depth);
    this.focusBlendBind = four('game focus blend', this.focusBlendLayout, this.focusB, this.depth, this.focusNear);
    this.focusDownMsaaBind = this.msaaDepth ? four('game focus down x4', this.focusDownMsaaLayout, this.colour, this.msaaDepth) : null;
    this.focusBlendMsaaBind = this.msaaDepth ? four('game focus blend x4', this.focusBlendMsaaLayout, this.focusB, this.msaaDepth, this.focusNear) : null;
    this.focusGatherBind = device.createBindGroup({
      label: 'game focus gather', layout: this.focusGatherLayout,
      entries: [
        { binding: 0, resource: this.focusA.createView() },
        { binding: 1, resource: this.postSampler },
        { binding: 2, resource: { buffer: this.focusBuffer } },
        { binding: 3, resource: this.focusReach.createView() },
      ],
    });
  }

  /**
   * Starts clear water's builds, once, the first time a clear group is handed in: the clear pass with the sun's shadow
   * and without, and the pass that makes the opaque depth readable, at one sample a pixel and at four. Its targets are
   * made once they are in, and again on every resize.
   */
  private askClear() {
    if (this.clearBuild) return;
    const { device } = this.ctx;
    this.clearLayout = device.createBindGroupLayout({
      label: 'game clear',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'unfilterable-float' } },
        // the vertex stage reads the waves from it
        { binding: 2, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        // the mirror's depth, which the detail layer reads to keep a near thing's reflection where it meets the water
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
      ],
    });
    this.clearBuffer = device.createBuffer({ label: 'game clear', size: CLEAR_FRAME_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.sceneLayout, this.clearLayout] });
    const surface = (shadowed: boolean) => {
      const module = shader(device, clearSource(shadowed), shadowed ? 'game clear' : 'game clear unshadowed');
      const d = this.sceneDescriptor({ patterned: true }, module, 1);
      return device.createRenderPipelineAsync({ ...d, label: shadowed ? 'game clear' : 'game clear unshadowed', layout })
        .then((p) => { this.clearPipelines.set(shadowed, p); });
    };
    const reader = (samples: number) => {
      const many = samples > 1;
      const l = device.createBindGroupLayout({
        label: `game clear depth x${samples}`,
        entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: many } }],
      });
      this.clearDepthLayouts.set(samples, l);
      const module = shader(device, clearDepthSource(samples), `game clear depth x${samples}`);
      return device.createRenderPipelineAsync({
        label: `game clear depth x${samples}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [l] }),
        vertex: { module, entryPoint: 'vsMain' },
        fragment: { module, entryPoint: 'fsMain', targets: [{ format: 'r32float' }] },
        primitive: { topology: 'triangle-list' },
        // at four samples it writes the nearest of them into the one-sample depth the clear pass tests against
        ...(many ? { depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' as const } } : {}),
      }).then((p) => { this.clearDepthPipelines.set(samples, p); });
    };
    this.clearBuild = Promise.all([surface(true), surface(false), reader(1), reader(SAMPLES)]).then(() => { this.makeClearTargets(); });
  }

  /** Clear water's copy of the opaque frame, its readable depth and their bind groups, at the frame's size: once its builds are in, and on every resize. */
  private makeClearTargets() {
    if (!this.clearLayout || !this.clearBuffer || !this.colour || !this.depth || !this.clearDepthPipelines.size) return;
    const { device } = this.ctx;
    this.opaque?.destroy();
    this.opaqueDepth?.destroy();
    this.opaque = device.createTexture({ label: 'game opaque', size: [this.width, this.height], format: HDR, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.opaqueDepth = device.createTexture({ label: 'game opaque depth', size: [this.width, this.height], format: 'r32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    this.makeClearBind();
    this.clearDepthBinds.clear();
    const one = this.clearDepthLayouts.get(1);
    if (one) this.clearDepthBinds.set(1, device.createBindGroup({ label: 'game clear depth', layout: one, entries: [{ binding: 0, resource: this.depth.createView() }] }));
    const four = this.clearDepthLayouts.get(SAMPLES);
    if (four && this.msaaDepth)
      this.clearDepthBinds.set(SAMPLES, device.createBindGroup({ label: 'game clear depth x4', layout: four, entries: [{ binding: 0, resource: this.msaaDepth.createView() }] }));
  }

  /** Clear water's bind group: the opaque frame and its depth, the uniform, and the shore field or the texel in its place. */
  private makeClearBind() {
    if (!this.clearLayout || !this.clearBuffer || !this.opaque || !this.opaqueDepth) return;
    const { device } = this.ctx;
    this.noShore ??= device.createTexture({ label: 'game no shore', size: [1, 1], format: 'r16float', usage: GPUTextureUsage.TEXTURE_BINDING });
    this.shoreSampler ??= device.createSampler({ label: 'game shore', magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    // a texel of nothing stands where the scene is not mirrored, which the shader never reads then
    this.noMirror ??= device.createTexture({ label: 'game no mirror', size: [1, 1], format: HDR, usage: GPUTextureUsage.TEXTURE_BINDING });
    this.noMirrorDepth ??= device.createTexture({ label: 'game no mirror depth', size: [1, 1], format: DEPTH, usage: GPUTextureUsage.TEXTURE_BINDING });
    this.clearBind = device.createBindGroup({
      label: 'game clear', layout: this.clearLayout,
      entries: [
        { binding: 0, resource: this.opaque.createView() },
        { binding: 1, resource: this.opaqueDepth.createView() },
        { binding: 2, resource: { buffer: this.clearBuffer } },
        { binding: 3, resource: (this.shoreTexture ?? this.noShore).createView() },
        { binding: 4, resource: this.shoreSampler },
        { binding: 5, resource: (this.mirrorColour ?? this.noMirror).createView() },
        { binding: 6, resource: this.shoreSampler },
        { binding: 7, resource: (this.mirrorDepthTexture ?? this.noMirrorDepth).createView() },
      ],
    });
  }

  /**
   * How far each point of the water is from the shore, for clear water's foam lines (`shore.ts`): checked, and made a
   * texture once, replacing any before it. Null takes it away, and the foam is cut by the depth again. A game makes
   * one when its lake is built and hands it over again only when its shores change.
   */
  setShoreField(field: ShoreField | null): void {
    if (field) checkShoreField(field);
    this.shoreTexture?.destroy();
    this.shoreTexture = null;
    this.shoreField = field && { size: field.size, distances: field.distances, min: [...field.min], max: [...field.max] };
    if (field) {
      const { device } = this.ctx;
      this.shoreTexture = device.createTexture({ label: 'game shore field', size: [field.size, field.size], format: 'r16float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      device.queue.writeTexture({ texture: this.shoreTexture }, packShoreField(field), { bytesPerRow: field.size * 2 }, [field.size, field.size]);
    }
    this.makeClearBind();
  }

  /** Whether there is clear water to draw this frame, and everything it is drawn with is in. */
  private get clearOn(): boolean {
    if (!this.clearBind || !this.opaque) return false;
    for (const g of this.staticGroups) if (g.clear && g.count) return true;
    for (const g of this.dynamicGroups) if (g.clear && g.count) return true;
    return false;
  }

  /**
   * Clear water, over the opaque frame the scene pass has just drawn: its depth made readable (and, at four samples,
   * the nearest of them written into the frame's one-sample depth), the frame copied, and the clear groups drawn at
   * one sample into the frame, tested against that depth and writing their own into it.
   */
  private drawClear(encoder: GPUCommandEncoder, samples: number, settings: ClearWater) {
    const depthPipeline = this.clearDepthPipelines.get(samples);
    const depthBind = this.clearDepthBinds.get(samples);
    const surface = this.clearPipelines.get(this.economy.shadows !== false);
    if (!depthPipeline || !depthBind || !surface || !this.sceneBind || !this.clearBind) return;
    const read = encoder.beginRenderPass({
      label: 'game clear depth',
      colorAttachments: [{ view: this.opaqueDepth!.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 1, g: 0, b: 0, a: 0 } }],
      ...(samples > 1 ? { depthStencilAttachment: { view: this.depth!.createView(), depthClearValue: 1, depthLoadOp: 'clear' as const, depthStoreOp: 'store' as const } } : {}),
    });
    read.setPipeline(depthPipeline);
    read.setBindGroup(0, depthBind);
    read.draw(3);
    read.end();
    encoder.copyTextureToTexture({ texture: this.colour! }, { texture: this.opaque! }, [this.width, this.height]);
    if (invertInto(this.clearInverse, this.camera.viewProjection)) {
      packClearFrame(this.clearFrame, this.clearInverse, this.width, this.height, settings, GRAVITY_MM / this.mmPerUnit, this.shoreField, this.clearRings, this.clearRingCount);
      this.ctx.device.queue.writeBuffer(this.clearBuffer!, 0, this.clearFrame);
    }
    const pass = encoder.beginRenderPass({
      label: 'game clear',
      colorAttachments: [{ view: this.colour!.createView(), loadOp: 'load', storeOp: 'store' }],
      depthStencilAttachment: { view: this.depth!.createView(), depthLoadOp: 'load', depthStoreOp: 'store' },
    });
    pass.setPipeline(surface);
    pass.setBindGroup(0, this.sceneBind);
    pass.setBindGroup(1, this.clearBind);
    for (const g of [...this.staticGroups, ...this.dynamicGroups]) {
      if (!g.clear || !g.count) continue;
      pass.setVertexBuffer(0, g.position);
      pass.setVertexBuffer(1, g.normal);
      pass.setVertexBuffer(2, g.instance);
      pass.setVertexBuffer(3, g.material);
      pass.setVertexBuffer(4, g.pattern);
      pass.setIndexBuffer(g.index, 'uint32');
      pass.drawIndexed(g.indexCount, g.count);
    }
    pass.end();
  }

  /**
   * Starts what `particleFog = 'own'` needs, once, the first time it is
   * asked for: the particles' fogged builds, and the pass that makes the
   * multisampled depth one sample a pixel, whose bind group is made as soon
   * as there is a multisampled depth for it to read.
   */
  private askOwnFog() {
    if (this.particleFog !== 'own' || this.ownBuild) return;
    const { device } = this.ctx;
    this.resolveLayout = device.createBindGroupLayout({
      label: 'game depth resolve',
      entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: true } }],
    });
    const module = shader(device, depthResolveSource(SAMPLES), 'game depth resolve');
    this.ownBuild = Promise.all([
      this.particles.ownFog(this.fogBuffer),
      device.createRenderPipelineAsync({
        label: 'game depth resolve',
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.resolveLayout] }),
        vertex: { module, entryPoint: 'vsMain' },
        fragment: { module, entryPoint: 'fsMain', targets: [] },
        primitive: { topology: 'triangle-list' },
        depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'always' },
      }).then((p) => { this.resolvePipeline = p; }),
    ]).then(() => { this.makeResolveBind(); });
  }

  /** Compiles the sky's pass the first time a look asks for one, at one sample a pixel and at four. */
  private askSky() {
    if (!this.look.sky || this.skyBuild) return;
    const { device } = this.ctx;
    const module = shader(device, SKY_WGSL, 'game sky');
    const layout = device.createBindGroupLayout({
      label: 'game sky',
      entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
    });
    this.skyBuffer = device.createBuffer({ label: 'game sky', size: SKY_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.skyBind = device.createBindGroup({ label: 'game sky', layout, entries: [{ binding: 0, resource: { buffer: this.skyBuffer } }] });
    const descriptor = (samples: number): GPURenderPipelineDescriptor => ({
      label: samples > 1 ? `game sky x${samples}` : 'game sky',
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: 'vsMain' },
      fragment: { module, entryPoint: 'fsMain', targets: [{ format: HDR }] },
      primitive: { topology: 'triangle-list' },
      // at the far plane, under everything, writing no depth: the scene is drawn over it as over the clear colour
      depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'always' },
      multisample: { count: samples },
    });
    this.skyBuild = Promise.all([
      device.createRenderPipelineAsync(descriptor(1)).then((p) => { this.skyPipeline = p; }),
      device.createRenderPipelineAsync(descriptor(SAMPLES)).then((p) => { this.skyMsaa = p; }),
    ]);
  }

  /** Whether the sky is drawn this frame, its uniform written if so: asked for, compiled, and the camera's matrix invertible. */
  private writeSky(): boolean {
    const sky = this.look.sky;
    if (!sky || !this.skyPipeline || !this.skyMsaa || !this.skyBuffer) return false;
    if (!packSky(this.skyData, sky, this.camera.viewProjection, this.camera.position, this.width, this.height)) return false;
    this.ctx.device.queue.writeBuffer(this.skyBuffer, 0, this.skyData);
    return true;
  }

  /** The sky, drawn first into a pass at `samples` a pixel, where nothing else has been. */
  private drawSky(pass: GPURenderPassEncoder, samples: number) {
    pass.setPipeline(samples > 1 ? this.skyMsaa! : this.skyPipeline!);
    pass.setBindGroup(0, this.skyBind!);
    pass.draw(3);
  }

  /** The depth resolve's bind group over the multisampled depth, once there are both; made again with the targets on a resize. */
  private makeResolveBind() {
    if (!this.resolveLayout || !this.msaaDepth) return;
    this.resolveBind = this.ctx.device.createBindGroup({
      label: 'game depth resolve', layout: this.resolveLayout,
      entries: [{ binding: 0, resource: this.msaaDepth.createView() }],
    });
  }

  /**
   * Starts the flowing builds, once, the first time a group with a flow
   * kind is handed in: at one sample a pixel, and at four if four samples
   * have been asked for already (if they are asked for later, `compileMsaa`
   * makes these too). Each is made as the others are, from the same
   * descriptor, so a rung of the ladder or a mode of antialiasing has its own.
   */
  private askFlow() {
    this.flowBuild ??= this.compileFlow();
  }

  /** Starts the coursed builds, once, the first time a group with a course is handed in; as `askFlow` does the flowing ones. */
  private askCourse() {
    this.courseBuild ??= this.compileFlow(COURSED_VARIANTS);
  }

  private compileFlow(variants = FLOW_VARIANTS): Promise<void> {
    const { device } = this.ctx;
    const four = this.msaaBuild !== null;
    const waits: Promise<unknown>[] = [];
    for (const v of variants) {
      const key = GameRenderer.key(v);
      const module = shader(device, sceneSource(v), `game scene ${key}`);
      this.sceneModules.set(key, module);
      waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, 1)).then((p) => { this.scenePipelines.set(key, p); }));
      if (four) waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, SAMPLES)).then((p) => { this.scenePipelines.set(GameRenderer.key(v, SAMPLES), p); }));
    }
    return Promise.all(waits).then(() => undefined);
  }

  /** Starts the textured builds, once, the first time a group with a texture is handed in; as `askFlow` does the flowing ones. */
  private askTexture() {
    this.textureBuild ??= this.compileTexture();
  }

  private compileTexture(): Promise<void> {
    const { device } = this.ctx;
    const four = this.msaaBuild !== null;
    const waits: Promise<unknown>[] = [];
    for (const v of TEXTURED_VARIANTS) {
      const key = GameRenderer.key(v);
      const module = shader(device, sceneSource(v), `game scene ${key}`);
      this.sceneModules.set(key, module);
      waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, 1)).then((p) => { this.scenePipelines.set(key, p); }));
      if (four) waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, SAMPLES)).then((p) => { this.scenePipelines.set(GameRenderer.key(v, SAMPLES), p); }));
    }
    // a kept frame baked before the builds were in drew the textured groups plain
    return Promise.all(waits).then(() => { this.keptStale = true; this.keptStaleMsaa = true; });
  }

  /**
   * Starts the painted builds, once, the first time a group whose mesh carries paint is handed in; as `askTexture` does
   * the textured ones. The knobs are a uniform in a bind group of its own, at group 1, made here and not before, so a
   * game that paints nothing has no buffer for them and its pipeline layouts are what they were.
   */
  private askPaint() {
    if (this.paintBuild) return;
    const { device } = this.ctx;
    this.paintLayout = device.createBindGroupLayout({
      label: 'game paint',
      entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
    });
    this.paintPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.sceneLayout, this.paintLayout] });
    this.paintBuffer = device.createBuffer({ label: 'game paint', size: this.paintWritten.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.paintBind = device.createBindGroup({ label: 'game paint', layout: this.paintLayout, entries: [{ binding: 0, resource: { buffer: this.paintBuffer } }] });
    // written once here, so the first frame has knobs whatever the look says; `writePaint` keeps them after it
    packPaint(this.paintWritten, this.look.paint ?? []);
    device.queue.writeBuffer(this.paintBuffer, 0, this.paintWritten);
    this.paintBuild = this.compilePaint();
  }

  private compilePaint(): Promise<void> {
    const { device } = this.ctx;
    const four = this.msaaBuild !== null;
    const waits: Promise<unknown>[] = [];
    for (const v of PAINTED_VARIANTS) {
      const key = GameRenderer.key(v);
      const module = shader(device, sceneSource(v), `game scene ${key}`);
      this.sceneModules.set(key, module);
      waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, 1)).then((p) => { this.scenePipelines.set(key, p); }));
      if (four) waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, SAMPLES)).then((p) => { this.scenePipelines.set(GameRenderer.key(v, SAMPLES), p); }));
    }
    // a kept frame baked before the builds were in drew the painted groups plain
    return Promise.all(waits).then(() => { this.keptStale = true; this.keptStaleMsaa = true; });
  }

  /** The knobs of the look into the uniform, when they are not what was last written. Nothing is made: a scratch packed and compared. */
  private writePaint() {
    if (!this.paintBuffer) return;
    packPaint(this.paintScratch, this.look.paint ?? []);
    const a = this.paintScratch, b = this.paintWritten;
    let same = true;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { same = false; break; }
    if (same) return;
    b.set(a);
    this.ctx.device.queue.writeBuffer(this.paintBuffer, 0, b);
  }

  /**
   * Starts the swaying builds a group needs, once, the first time a group that sways is handed in: the scene shader's
   * (the plain half, or the patterned, whichever the group needs), at one sample a pixel and at four if four have been
   * asked for, and the two depth pipelines. The second bind group is made here and not before, so a game that sways
   * nothing has no buffer for it and its pipeline layouts are what they were. A made surface that sways is drawn through
   * builds of its own, so for one that is all that is made here (`askSurface` first, whose layout they share).
   */
  private askSway(patterned: boolean, surfaced = false) {
    const { device } = this.ctx;
    if (!this.swayLayout) {
      this.swayLayout = device.createBindGroupLayout({
        label: 'game sway',
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
          { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        ],
      });
      this.swayPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.sceneLayout, this.swayLayout] });
      this.swayDepthPipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.depthLayout, this.swayLayout] });
      this.swayWindBuffer = device.createBuffer({ label: 'game sway wind', size: SWAY_WIND_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      // written once here, so the first frame has a wind whatever the game does; `writeSway` keeps it after it
      this.writeSway();
      this.swayDepthBuild = this.compileSwayDepth();
    }
    if (surfaced) {
      this.surfaceSwayPipelineLayout ??= device.createPipelineLayout({ bindGroupLayouts: [this.sceneLayout, this.surfaceLayout!, this.swayLayout] });
      this.surfaceSwayBuild ??= this.compileSurface(SURFACED_SWAY_VARIANTS);
      return;
    }
    const half = patterned ? 1 : 0;
    this.swayBuilds[half] ??= this.compileSway(patterned);
  }

  private compileSway(patterned: boolean): Promise<void> {
    const { device } = this.ctx;
    const four = this.msaaBuild !== null;
    const waits: Promise<unknown>[] = [];
    for (const v of SWAY_VARIANTS) {
      if (v.patterned !== patterned) continue;
      const key = GameRenderer.key(v);
      const module = shader(device, sceneSource(v), `game scene ${key}`);
      this.sceneModules.set(key, module);
      waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, 1)).then((p) => { this.scenePipelines.set(key, p); }));
      if (four) waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, SAMPLES)).then((p) => { this.scenePipelines.set(GameRenderer.key(v, SAMPLES), p); }));
    }
    return Promise.all(waits).then(() => undefined);
  }

  /** The same two depth passes the plain groups have, over the second bind group, with the placement moved as the swaying scene build moves it. */
  private compileSwayDepth(): Promise<void> {
    const { device } = this.ctx;
    const module = shader(device, DEPTH_SWAY_WGSL, 'shadow depth, sway');
    const vertex: GPUVertexState = {
      module, entryPoint: 'vsMain',
      buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }, INSTANCE_LAYOUT],
    };
    const layout = this.swayDepthPipelineLayout!;
    return Promise.all([
      device.createRenderPipelineAsync({
        label: 'shadow depth, sway', layout, vertex,
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: SHADOW, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 2 },
      }).then((p) => { this.swayDepthPipeline = p; }),
      device.createRenderPipelineAsync({
        label: 'occlusion depth, sway', layout, vertex,
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'less' },
      }).then((p) => { this.swayOcclusionPipeline = p; }),
    ]).then(() => undefined);
  }

  /** The wind and the clock into the swaying builds' uniform, once a frame; nothing made, a scratch packed and written. */
  private writeSway() {
    if (!this.swayWindBuffer) return;
    packSwayWind(this.swayWindData, this.economy.wind === false ? STILL : this.wind, this.time);
    this.ctx.device.queue.writeBuffer(this.swayWindBuffer, 0, this.swayWindData);
  }

  /**
   * Whether a group that sways is bent this frame: the wind blows, and the rung that gives the grass's wind up has not
   * given it up. While it does not, such a group is drawn through the builds it would have had without `sway`, so its
   * pixels are the plain group's by construction and the bend costs nothing.
   */
  private get swayLive(): boolean {
    return this.swayWindBuffer !== null && this.economy.wind !== false && this.wind.strength > 0;
  }

  /** Whether this group is bent, where the wind is live: a made surface in a toon look is drawn plain and still, and so are its shadows. */
  private bends(g: Uploaded): boolean {
    return g.swaying && !(g.surface && this.look.shading === 'toon');
  }

  /** Starts the surfaced builds, once, the first time a surfaced group is handed in, and makes what their second bind group holds. */
  private askSurface() {
    if (this.surfaceBuild) return;
    const { device } = this.ctx;
    const F = GPUShaderStage.FRAGMENT;
    this.surfaceLayout = device.createBindGroupLayout({
      label: 'game surface',
      entries: [
        { binding: 0, visibility: F, buffer: { type: 'uniform' } },
        { binding: 1, visibility: F, texture: { viewDimension: '2d-array' } },
        { binding: 2, visibility: F, sampler: {} },
        { binding: 3, visibility: F, buffer: { type: 'uniform' } },
        { binding: 4, visibility: F, buffer: { type: 'read-only-storage' } },
      ],
    });
    this.surfacePipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [this.sceneLayout, this.surfaceLayout] });
    this.surfaceRungs = device.createBuffer({ label: 'game surface rungs', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.reliefSampler = device.createSampler({ label: 'relief', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat', maxAnisotropy: 4 });
    this.writeSurfaceRungs();
    this.askLightGrid();
    this.surfaceBuild = this.compileSurface(SURFACED_VARIANTS);
  }

  /** The grid of the lights, made when the first thing that reads one is asked for: a made surface, or a mote. */
  private askLightGrid(): GPUBuffer {
    if (!this.lightGrid) {
      const words = new Uint32Array(lightGridLength(this.lightCapacity));
      this.lightGrid = { buffer: this.ctx.device.createBuffer({ label: 'game light grid', size: words.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }), words, floats: new Float32Array(words.buffer) };
      // the lights may have been set before there was anything to read a grid of them
      this.writeLightGrid();
    }
    return this.lightGrid.buffer;
  }

  /**
   * Starts the motes' build (`Emit.shape`), once: the first `emit` of one does it, and a game that wants its first
   * burst drawn right asks at boot and awaits `prepare`. Nothing is compiled for them before.
   */
  askMotes() {
    this.moteBuild ??= this.particles.askMotes(() => moteSource(this.ctx, this.frameBuffer, this.lightBuffer, this.askLightGrid()));
  }
  private moteBuild: Promise<void> | null = null;

  private compileSurface(variants: SceneVariant[]): Promise<void> {
    const { device } = this.ctx;
    const four = this.msaaBuild !== null;
    const waits: Promise<unknown>[] = [];
    for (const v of variants) {
      const key = GameRenderer.key(v);
      const module = shader(device, sceneSource(v), `game scene ${key}`);
      this.sceneModules.set(key, module);
      waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, 1)).then((p) => { this.scenePipelines.set(key, p); }));
      if (four) waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, SAMPLES)).then((p) => { this.scenePipelines.set(GameRenderer.key(v, SAMPLES), p); }));
    }
    // a kept frame baked before the builds were in drew the surfaced groups plain
    return Promise.all(waits).then(() => { this.keptStale = true; this.keptStaleMsaa = true; });
  }

  /** Whether reliefs are read at all: the ladder's to say, and none are while none are set. Written when it changes, which a kept frame has to be drawn again for. */
  private writeSurfaceRungs() {
    const on = this.economy.relief === false || !this.reliefTexture ? 0 : 1;
    if (!this.surfaceRungs || on === this.surfaceReliefOn) return;
    this.surfaceReliefOn = on;
    this.keptStale = true;
    this.keptStaleMsaa = true;
    this.ctx.device.queue.writeBuffer(this.surfaceRungs, 0, new Float32Array([on, 0, 0, 0]));
  }

  private surfaceBind(uniform: GPUBuffer): GPUBindGroup {
    return this.ctx.device.createBindGroup({
      label: 'surface', layout: this.surfaceLayout!,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: (this.reliefTexture ?? this.noTexture).createView({ dimension: '2d-array' }) },
        { binding: 2, resource: this.reliefSampler! },
        { binding: 3, resource: { buffer: this.surfaceRungs! } },
        { binding: 4, resource: { buffer: this.lightGrid!.buffer } },
      ],
    });
  }

  /**
   * Sets the reliefs surfaced groups wear (`GroupSurface.relief`, counted from one): square, all one size, a power of
   * two and at most 1024 across, sixteen at the most, or else refused by name. Their mips are drawn here, which flattens
   * a far one to nothing. `null` takes them away, and every surface is smooth. Nothing is compiled but the mips' own pass, the first time.
   */
  setRelief(layers: Relief[] | null) {
    const { device } = this.ctx;
    const old = this.reliefTexture;
    this.reliefTexture = null;
    if (layers) {
      const side = checkRelief(layers), levels = mipLevels(side);
      const texture = device.createTexture({
        label: 'relief', size: [side, side, layers.length], mipLevelCount: levels, format: GROUND_FORMAT,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      layers.forEach((l, layer) => device.queue.writeTexture({ texture, origin: [0, 0, layer] }, l.data, { bytesPerRow: side * 4 }, [side, side, 1]));
      (this.mipBlitter ??= new MipBlitter(device)).generate(texture, layers.length, levels);
      this.reliefTexture = texture;
    }
    for (const groups of [this.staticGroups, this.dynamicGroups]) for (const g of groups) if (g.surface) g.surface.bind = this.surfaceBind(g.surface.uniform);
    this.keptStale = true;
    this.keptStaleMsaa = true;
    old?.destroy();
  }

  /** Starts the carded builds, once, the first time a card group is handed in; as `askTexture` does the textured ones. */
  private askCards() {
    if (this.cardBuild) return;
    this.cardBuild = this.compileCards();
    this.bindCut();
  }

  private compileCards(): Promise<void> {
    const { device } = this.ctx;
    const four = this.msaaBuild !== null;
    const waits: Promise<unknown>[] = [];
    for (const v of CARDED_VARIANTS) {
      const key = GameRenderer.key(v);
      const module = shader(device, sceneSource(v), `game scene ${key}`);
      this.sceneModules.set(key, module);
      waits.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, 1)).then((p) => { this.scenePipelines.set(key, p); }));
      if (four) waits.push(this.cardMsaa(v));
    }
    // The same two depth passes the square groups have, with the cut: the sun's and the spots' maps (the bias and slope
    // of `shadow depth`) and the occlusion's prepass (the frame's depth, no bias, as `occlusion depth`).
    const cut = shader(device, DEPTH_CUT_WGSL, 'shadow depth, cut');
    const buffers = [
      { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' as GPUVertexFormat }] },
      INSTANCE_LAYOUT, UV_LAYOUT, CARD_LAYOUT,
    ];
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.cutLayout] });
    waits.push(device.createRenderPipelineAsync({
      label: 'shadow depth, cut', layout,
      vertex: { module: cut, entryPoint: 'vsMain', buffers },
      fragment: { module: cut, entryPoint: 'fsMain', targets: [] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: SHADOW, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 2 },
    }).then((p) => { this.cutDepthPipeline = p; }));
    waits.push(device.createRenderPipelineAsync({
      label: 'occlusion depth, cut', layout,
      vertex: { module: cut, entryPoint: 'vsMain', buffers },
      fragment: { module: cut, entryPoint: 'fsMain', targets: [] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'less' },
    }).then((p) => { this.cutOcclusionPipeline = p; }));
    // a kept frame baked before the builds were in drew the card groups as squares, and lit by their square shadows
    return Promise.all(waits).then(() => { this.keptStale = true; this.keptStaleMsaa = true; });
  }

  /**
   * The cut depth passes' bind groups: each pass's matrix with the card images as they are now. Made when the carded
   * builds are asked for and again whenever the images are set, so the next shadow and prepass read the new ones.
   */
  private bindCut() {
    if (!this.cardBuild) return;
    const { device } = this.ctx;
    const images = (this.cardTexture ?? this.noCards).createView({ dimension: '2d-array' });
    const bind = (label: string, buffer: GPUBuffer) => device.createBindGroup({
      label, layout: this.cutLayout,
      entries: [{ binding: 0, resource: { buffer } }, { binding: 1, resource: images }, { binding: 2, resource: this.cardSampler }],
    });
    this.cutPassBinds = this.passBuffers.map((b, i) => bind(`shadow pass ${i}, cut`, b));
    this.cutOcclusionBind = bind('occlusion depth pass, cut', this.occlusionPassBuffer);
  }

  /** Starts the builds the look's antialiasing needs, each once; every other time, nothing. */
  private askAntialias() {
    const asked = Math.max(0, ANTIALIAS.indexOf(this.look.antialias ?? 'none'));
    if (asked <= this.antialiasAsked) return;
    this.antialiasAsked = asked;
    // FXAA as well as four samples, since the ladder steps down to it
    const builds = [this.buildFxaa()];
    if (ANTIALIAS[asked] === 'msaa') builds.push(this.buildMsaa());
    this.antialiasBuilt = Promise.all(builds).then(() => undefined);
  }

  /** What this frame is antialiased with: what the look asks, held to the economy's rung and to what has compiled. */
  private get antialiasing(): Antialias {
    const want = antialiasFor(this.look, this.economy);
    const grass = !this.grass?.live || this.grass.multisampled;
    if (want === 'msaa' && this.msaaCompiled && this.msaaColour && grass) return 'msaa';
    if (want !== 'none' && this.fxaaCompiled && this.shown) return 'fxaa';
    return 'none';
  }

  private buildMsaa(): Promise<void> {
    this.msaaBuild ??= this.compileMsaa();
    return this.msaaBuild;
  }

  private async compileMsaa() {
    const { device } = this.ctx;
    // the flowing builds too, if a group has asked for them: their modules are made as soon as it does
    const variants = [...SCENE_VARIANTS, ...(this.flowBuild ? FLOW_VARIANTS : []), ...(this.courseBuild ? COURSED_VARIANTS : []), ...(this.textureBuild ? TEXTURED_VARIANTS : []), ...(this.cardBuild ? CARDED_VARIANTS : []), ...(this.paintBuild ? PAINTED_VARIANTS : []), ...SWAY_VARIANTS.filter((v) => this.swayBuilds[v.patterned ? 1 : 0]), ...(this.surfaceBuild ? SURFACED_VARIANTS : []), ...(this.surfaceSwayBuild ? SURFACED_SWAY_VARIANTS : [])];
    const waits: Promise<unknown>[] = variants.map((v) => v.carded ? this.cardMsaa(v) :
      device.createRenderPipelineAsync(this.sceneDescriptor(v, this.sceneModules.get(GameRenderer.key(v))!, SAMPLES))
        .then((p) => { this.scenePipelines.set(GameRenderer.key(v, SAMPLES), p); }));
    waits.push(device.createRenderPipelineAsync(this.effectDescriptor(SAMPLES)).then((p) => { this.effectMsaa = p; }));
    // the march reads the multisampled depth, which is a binding of another type
    this.fogMsaaLayout = device.createBindGroupLayout({
      label: 'game fog x4',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', multisampled: true } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth' } },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'comparison' } },
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
      ],
    });
    const fog = shader(device, FOG_MSAA_WGSL, 'game fog x4');
    waits.push(device.createRenderPipelineAsync({
      label: 'game fog x4',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.fogMsaaLayout] }),
      vertex: { module: fog, entryPoint: 'vsMain' },
      fragment: { module: fog, entryPoint: 'fsMain', targets: [{ format: HDR }] },
      primitive: { topology: 'triangle-list' },
    }).then((p) => { this.fogMsaaPipeline = p; }));
    waits.push(this.particles.multisample(SAMPLES));
    if (this.grass) waits.push(this.grass.multisample(SAMPLES));
    await Promise.all(waits);
    this.msaaCompiled = true;
    this.makeMsaaTargets();
  }

  private buildFxaa(): Promise<void> {
    this.fxaaBuild ??= this.compileFxaa();
    return this.fxaaBuild;
  }

  private async compileFxaa() {
    const { device } = this.ctx;
    this.fxaaLayout = device.createBindGroupLayout({
      label: 'game fxaa',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: {} },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ],
    });
    const m = shader(device, FXAA_WGSL, 'game fxaa');
    this.fxaaPipeline = await device.createRenderPipelineAsync({
      label: 'game fxaa',
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.fxaaLayout] }),
      vertex: { module: m, entryPoint: 'vsMain' },
      fragment: { module: m, entryPoint: 'fsMain', targets: [{ format: this.ctx.format }] },
      primitive: { topology: 'triangle-list' },
    });
    this.fxaaCompiled = true;
    this.makeFxaaTargets();
  }

  /**
   * The multisampled colour and depth at the frame's size, and the fog's
   * bind group over that depth: made once the builds are in, and again on a
   * resize. A kept frame's pair is dropped with them and made again when
   * `keep` is next drawn.
   */
  private makeMsaaTargets() {
    if (!this.msaaCompiled || !this.width || !this.fogMsaaLayout) return;
    const { device } = this.ctx;
    for (const t of [this.msaaColour, this.msaaDepth, this.msaaKeptColour, this.msaaKeptDepth]) t?.destroy();
    this.msaaKeptColour = this.msaaKeptDepth = null;
    const size = [this.width, this.height];
    // COPY_DST both, so a kept frame can be copied in
    this.msaaColour = device.createTexture({
      label: 'game colour x4', size, format: HDR, sampleCount: SAMPLES,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST,
    });
    this.msaaDepth = device.createTexture({
      label: 'game depth x4', size, format: DEPTH, sampleCount: SAMPLES,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.fogMsaaBind = device.createBindGroup({
      label: 'game fog x4', layout: this.fogMsaaLayout,
      entries: [
        { binding: 0, resource: this.msaaDepth.createView() },
        { binding: 1, resource: this.sunMap.createView() },
        { binding: 2, resource: this.shadowSampler },
        { binding: 3, resource: { buffer: this.fogBuffer } },
        { binding: 4, resource: { buffer: this.coneBuffer } },
        { binding: 5, resource: this.spotMaps.createView({ dimension: '2d-array' }) },
      ],
    });
    this.makeResolveBind();
    this.keptStaleMsaa = true;
    this.makeClearTargets();
    this.makeFocusTargets();
  }

  /** The kept static half at four samples a pixel: made the first time `keep` is drawn with them, since a game that never keeps never needs it. */
  private makeMsaaKept() {
    if (this.msaaKeptColour) return;
    const { device } = this.ctx;
    const size = [this.width, this.height];
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC;
    this.msaaKeptColour = device.createTexture({ label: 'kept colour x4', size, format: HDR, sampleCount: SAMPLES, usage });
    this.msaaKeptDepth = device.createTexture({ label: 'kept depth x4', size, format: DEPTH, sampleCount: SAMPLES, usage });
    this.keptStaleMsaa = true;
  }

  /** What the composite draws into for FXAA to read, at the frame's size, and FXAA's bind group over it. */
  private makeFxaaTargets() {
    if (!this.fxaaCompiled || !this.width || !this.fxaaLayout) return;
    this.shown?.destroy();
    this.shown = this.ctx.device.createTexture({
      label: 'game shown', size: [this.width, this.height], format: this.ctx.format,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.fxaaBind = this.ctx.device.createBindGroup({
      label: 'game fxaa', layout: this.fxaaLayout,
      entries: [
        { binding: 0, resource: this.shown.createView() },
        { binding: 1, resource: this.postSampler },
      ],
    });
  }

  /** The environment the material reads: a prefiltered cube and the split-sum lookup. */
  setEnvironment(specular: GPUTexture, brdf: GPUTexture, mips: number) {
    this.maxLod = mips - 1;
    this.environment = { specular, brdf };
    this.bindScene();
    this.effectBind = this.ctx.device.createBindGroup({
      label: 'game effects',
      layout: this.effectLayout,
      entries: [
        { binding: 0, resource: { buffer: this.effectBuffer } },
        { binding: 1, resource: { buffer: this.quadBuffer } },
      ],
    });
  }

  /**
   * Sets the ground texture: one image a layer, up to eight, all square, all
   * the same size, a power of two and at most 1024 across, or else refused by
   * name. Each layer is copied in, its mips are drawn, and the scene's bind
   * group is made again to hold it, so a group that wears a layer of it
   * (`GameGroup.texture`) draws it from the next frame. Nothing is compiled
   * here: the textured builds are the groups', made when the first is handed
   * in. `null` takes the texture away, and the scene binds its neutral texel.
   *
   * The layers are read as they come: make each bitmap with
   * `createImageBitmap(source, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })`
   * or its alpha, which is a height, will have been folded into its colour.
   * The colour is modulation about mid-grey and the alpha is a height about
   * mid-grey, so both are data and neither is sRGB light.
   */
  setGroundTexture(layers: ImageBitmap[] | null) {
    const { device } = this.ctx;
    const old = this.groundTexture;
    if (layers === null) {
      this.groundTexture = null;
    } else {
      const side = checkLayers(layers);
      const levels = mipLevels(side);
      const texture = device.createTexture({
        label: 'ground texture', size: [side, side, layers.length], mipLevelCount: levels, format: GROUND_FORMAT,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      layers.forEach((source, layer) => {
        device.queue.copyExternalImageToTexture({ source }, { texture, origin: [0, 0, layer], premultipliedAlpha: false }, [side, side]);
      });
      (this.mipBlitter ??= new MipBlitter(device)).generate(texture, layers.length, levels);
      this.groundTexture = texture;
    }
    this.bindScene();
    // a kept frame holds the ground as it was
    this.keptStale = true;
    this.keptStaleMsaa = true;
    old?.destroy();
  }

  /**
   * Sets the card images: one image a layer, up to eight, all square, all the same size, a power of two and at most
   * 1024 across, or else refused by name. Each layer's mips are made here (`cardMips`), and the scene's bind group
   * is made again to hold them, so a group with a `card` that names one of them (`GameGroup.card`, layers counted from
   * one) is cut from the next frame. Nothing is compiled here: the carded builds are the groups', made when the first
   * is handed in. `null` takes the images away, and the scene binds a white texel, which cuts nothing.
   *
   * Only the alpha is read, as a mask. Make each bitmap with
   * `createImageBitmap(source, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })` so that the alpha is as it
   * was drawn and not folded into the colour. The sampler repeats, so a uv past one tiles the mask. The mips keep a
   * leaf's coverage at the default cut (`CARD_CUT`), so a tree does not go bald at a distance.
   */
  setCardImages(layers: ImageBitmap[] | null) {
    const { device } = this.ctx;
    const old = this.cardTexture;
    if (layers === null) {
      this.cardTexture = null;
    } else {
      const side = checkCards(layers);
      const levels = mipLevels(side);
      const texture = device.createTexture({
        label: 'card images', size: [side, side, layers.length], mipLevelCount: levels, format: GROUND_FORMAT,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      this.cardMips(texture, layers, side, levels);
      this.cardTexture = texture;
    }
    this.bindScene();
    this.bindCut();
    // a kept frame holds the cards as they were cut
    this.keptStale = true;
    this.keptStaleMsaa = true;
    old?.destroy();
  }

  /**
   * Writes every level of every card image. Done on the CPU, for the chain keeps a leaf's coverage and that wants the
   * alpha in hand (`cardLevels`): the bitmap is drawn to a canvas and read, the levels are made, and each is written
   * with `writeTexture`. The canvas holds the colour premultiplied, so a texel of low alpha loses colour bits; alpha,
   * which is all the cut reads, comes back exact. The images are at most eight of 1024 across, and the game's are 256.
   */
  private cardMips(texture: GPUTexture, layers: ImageBitmap[], side: number, levels: number) {
    const { device } = this.ctx;
    const canvas = new OffscreenCanvas(side, side);
    const g = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
    if (!g) throw new Error('setCardImages: no 2d canvas to read the images with');
    layers.forEach((source, layer) => {
      g.clearRect(0, 0, side, side);
      g.drawImage(source, 0, 0);
      const read = g.getImageData(0, 0, side, side).data;
      const top = new Uint8Array(read.buffer as ArrayBuffer, read.byteOffset, read.length);
      cardLevels(top, side, CARD_CUT).slice(0, levels).forEach((data, level) => {
        const s = Math.max(1, side >> level);
        device.queue.writeTexture({ texture, mipLevel: level, origin: [0, 0, layer] }, data, { bytesPerRow: s * 4 }, [s, s, 1]);
      });
    });
  }

  /** The scene's bind group: made with the environment, and again whenever the occlusion's texture is. */
  private bindScene() {
    if (!this.environment) return;
    this.sceneBind = this.sceneBindFor(this.frameBuffer, 'game scene');
    if (this.mirrorFrameBuffer) this.mirrorBind = this.sceneBindFor(this.mirrorFrameBuffer, 'game mirror scene');
  }

  /** The scene's bind group over a frame uniform: the camera's own, or the one with the view turned over for the water's mirror. */
  private sceneBindFor(frame: GPUBuffer, label: string): GPUBindGroup {
    const { specular, brdf } = this.environment!;
    return this.ctx.device.createBindGroup({
      label,
      layout: this.sceneLayout,
      entries: [
        { binding: 0, resource: { buffer: frame } },
        { binding: 1, resource: specular.createView({ dimension: 'cube' }) },
        { binding: 2, resource: brdf.createView() },
        { binding: 3, resource: this.sampler },
        { binding: 4, resource: { buffer: this.lightBuffer } },
        { binding: 5, resource: { buffer: this.shadowBuffer } },
        { binding: 6, resource: this.sunMap.createView() },
        { binding: 7, resource: this.spotMaps.createView({ dimension: '2d-array' }) },
        { binding: 8, resource: this.shadowSampler },
        { binding: 9, resource: this.occlusion.view ?? this.noOcclusion.createView() },
        { binding: 10, resource: (this.groundTexture ?? this.noTexture).createView({ dimension: '2d-array' }) },
        { binding: 11, resource: this.groundSampler },
        { binding: 12, resource: (this.cardTexture ?? this.noCards).createView({ dimension: '2d-array' }) },
        { binding: 13, resource: this.cardSampler },
      ],
    });
  }

  private upload(groups: GameGroup[]): Uploaded[] {
    const { device } = this.ctx;
    return groups.map((g) => {
      const capacity = g.matrices.length / 16;
      const textured = usesTexture(g.texture);
      if (textured && usesFlow(g.patterns, PATTERN_STRIDE)) throw new Error('a group cannot have both a texture and a flow kind: a surface that flows is not ground that is textured');
      const carded = !!g.card;
      if (g.card) {
        if (carded && textured) throw new Error('a group cannot have both a card and a ground texture: a card is not ground that is textured');
        if (usesFlow(g.patterns, PATTERN_STRIDE)) throw new Error('a group cannot have both a card and a flow kind: a card is not a surface that flows');
        if (g.mesh.uvs.length !== (g.mesh.positions.length / 3) * 2) throw new Error(`a card group needs two uvs a vertex in its mesh, and its mesh has ${g.mesh.uvs.length} floats of uv for ${g.mesh.positions.length / 3} vertices`);
        if (!Number.isInteger(g.card.layer) || g.card.layer < 1) throw new Error(`a card's layer counts from one, and its layer is ${g.card.layer}`);
        if (g.card.cut !== undefined && !(g.card.cut >= 0 && g.card.cut <= 1.5)) throw new Error(`a card's cut is a number from nought to one, and its cut is ${g.card.cut}`);
      }
      if (g.sway) {
        checkSway(g.sway);
        if (textured || carded || g.mesh.paint || usesFlow(g.patterns, PATTERN_STRIDE)) throw new Error('a group cannot have sway and also a flow kind, a ground texture, a card or paint: each is a build of its own and none is needed with sway');
      }
      const instance = device.createBuffer({
        label: 'instances', size: Math.max(64, capacity * 64),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(instance, 0, g.matrices as Float32Array<ArrayBuffer>);
      const material = device.createBuffer({
        label: 'materials', size: Math.max(16, capacity * 16),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(material, 0, this.materialsFor(g, capacity));
      const pattern = device.createBuffer({
        label: 'patterns', size: Math.max(PATTERN_STRIDE * 4, capacity * PATTERN_STRIDE * 4),
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      let flowing = false,
        clear = false;
      if (g.patterns) {
        const out = new Float32Array(Math.max(PATTERN_STRIDE, capacity * PATTERN_STRIDE));
        out.set(g.patterns.subarray(0, out.length));
        clear = usesClear(out, PATTERN_STRIDE);
        // a clear group is drawn by a pass of its own, which has nothing to say of any other kind
        if (clear)
          for (let i = 0; i < capacity; i++)
            if (Math.abs(out[i * PATTERN_STRIDE] - FLOW_CLEAR) >= 0.5)
              throw new Error('a group with clear water in it is all clear water: its other placements would be drawn by nothing');
        device.queue.writeBuffer(pattern, 0, out);
        flowing = !clear && usesFlow(out, PATTERN_STRIDE);
      }
      const course = g.course ? bufferFrom(device, packCourse(g.course, g.mesh.positions.length / 3), GPUBufferUsage.VERTEX, 'course') : null;
      if (course) this.askCourse();
      else if (flowing) this.askFlow();
      if (clear) this.askClear();
      let texture: GPUBuffer | null = null;
      if (textured) {
        texture = device.createBuffer({
          label: 'textures', size: Math.max(TEXTURE_STRIDE * 4, capacity * TEXTURE_STRIDE * 4),
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
        const out = new Float32Array(Math.max(TEXTURE_STRIDE, capacity * TEXTURE_STRIDE));
        out.set(g.texture!.subarray(0, out.length));
        device.queue.writeBuffer(texture, 0, out);
        this.askTexture();
      }
      let paint: GPUBuffer | null = null;
      if (g.mesh.paint) {
        const vertices = g.mesh.positions.length / 3;
        if (g.mesh.paint.length !== PAINT_STRIDE * vertices) throw new Error(`a painted mesh carries ${PAINT_STRIDE} floats of paint a vertex, and this one has ${g.mesh.paint.length} floats of paint for ${vertices} vertices`);
        if (textured || carded || usesFlow(g.patterns, PATTERN_STRIDE)) throw new Error('a group cannot have both paint and a texture, a card or a flow kind: the painted build takes the vertex locations and varyings they use');
        paint = bufferFrom(device, g.mesh.paint, GPUBufferUsage.VERTEX, 'paint');
        this.askPaint();
      }
      let uv: GPUBuffer | null = null,
        card: GPUBuffer | null = null;
      if (g.card) {
        uv = bufferFrom(device, g.mesh.uvs, GPUBufferUsage.VERTEX, 'uvs');
        card = device.createBuffer({
          label: 'cards', size: Math.max(CARD_STRIDE * 4, capacity * CARD_STRIDE * 4),
          usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
        // a group wears one image, so every placement carries the same pair; written for each so that no build need read a stride of nought
        const out = new Float32Array(Math.max(CARD_STRIDE, capacity * CARD_STRIDE));
        for (let i = 0; i < out.length; i += CARD_STRIDE) { out[i] = g.card.layer; out[i + 1] = g.card.cut ?? CARD_CUT; }
        device.queue.writeBuffer(card, 0, out);
        this.askCards();
      }
      if (g.surface && (g.patterns || textured || carded || g.mesh.paint)) throw new Error('a group cannot have a surface and also patterns, a ground texture, a card or paint: each is a build of its own');
      // a strength of nought is no sway: the group is drawn as one that never asked, and nothing is made for it
      const swaying = !!g.sway && g.sway.strength > 0;
      let sway: GPUBuffer | null = null,
        swayBind: GPUBindGroup | null = null;
      if (swaying) {
        if (g.surface) this.askSurface();
        this.askSway(!!g.patterns, !!g.surface);
        const out = new Float32Array(SWAY_GROUP_FLOATS);
        packSwayGroup(out, g.sway!);
        sway = device.createBuffer({ label: 'sway', size: SWAY_GROUP_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(sway, 0, out);
        swayBind = device.createBindGroup({
          label: 'sway', layout: this.swayLayout!,
          entries: [{ binding: 0, resource: { buffer: this.swayWindBuffer! } }, { binding: 1, resource: { buffer: sway } }],
        });
      }
      let surface: Uploaded['surface'] = null;
      if (g.surface) {
        checkSurface(g.surface);
        this.askSurface();
        const uniform = device.createBuffer({ label: 'surface', size: SURFACE_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(uniform, 0, packSurface(new Float32Array(SURFACE_FLOATS), g.surface) as Float32Array<ArrayBuffer>);
        const packed = packSurfaceVertices(g.mesh.surface, g.mesh.positions.length / 3);
        const vertices = device.createBuffer({ label: 'surface vertices', size: Math.max(SURFACE_VERTEX_BYTES, packed.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(vertices, 0, packed);
        surface = { vertices, uniform, bind: this.surfaceBind(uniform) };
      }
      return {
        position: bufferFrom(device, g.mesh.positions, GPUBufferUsage.VERTEX, 'positions'),
        normal: bufferFrom(device, g.mesh.normals, GPUBufferUsage.VERTEX, 'normals'),
        index: bufferFrom(device, g.mesh.indices, GPUBufferUsage.INDEX, 'indices'),
        instance,
        material,
        pattern,
        patterned: !!g.patterns,
        flowing,
        course,
        texture,
        textured,
        paint,
        uv,
        card,
        carded,
        swaying,
        sway,
        swayBind,
        surface,
        clear,
        casts: g.shadow !== false,
        occludes: g.occlusion !== false,
        indexCount: g.mesh.indices.length,
        capacity,
        count: Math.min(g.count ?? capacity, capacity),
        // copied, as the matrices are, so that the game's list is its own again
        spans: g.spans ? {
          of: g.spans.of,
          list: g.spans.list.map(({ first, count, box }): Span => ({ first, count, box: { min: [...box.min], max: [...box.max] } })),
          runs: new Int32Array(g.spans.list.length * 2),
        } : null,
      };
    });
  }

  /** A group's per-placement material, filled from whatever it named. */
  private materialsFor(g: GameGroup, capacity: number): Float32Array<ArrayBuffer> {
    if (g.materials) {
      const out = new Float32Array(Math.max(4, capacity * MATERIAL_STRIDE));
      out.set(g.materials.subarray(0, out.length));
      return out;
    }
    const [r, gr, b] = g.albedo ?? this.look.albedo;
    const rough = g.roughness ?? this.look.roughness;
    const out = new Float32Array(Math.max(4, capacity * MATERIAL_STRIDE));
    for (let i = 0; i < out.length; i += MATERIAL_STRIDE) out.set([r, gr, b, rough], i);
    return out;
  }

  private static release(groups: Uploaded[]) {
    for (const g of groups) {
      g.position.destroy(); g.normal.destroy(); g.index.destroy();
      g.instance.destroy(); g.material.destroy(); g.pattern.destroy(); g.course?.destroy(); g.texture?.destroy(); g.paint?.destroy(); g.uv?.destroy(); g.card?.destroy(); g.sway?.destroy(); g.surface?.vertices.destroy(); g.surface?.uniform.destroy();
    }
  }

  /** Refuses every group's bad course before anything is let go or made, so a refused call leaves the scene it had. */
  private static checkGroupCourses(groups: GameGroup[]) {
    for (const g of groups) {
      if (!g.course) continue;
      checkCourse(g.course, { vertices: g.mesh.positions.length / 3, flows: usesFlow(g.patterns, PATTERN_STRIDE), clear: usesClear(g.patterns, PATTERN_STRIDE) });
    }
  }

  /** Refuses every group's bad spans before anything is let go or made, so a refused call leaves the scene it had. */
  private static checkGroupSpans(groups: GameGroup[], dynamic: boolean) {
    for (const g of groups) {
      if (!g.spans) continue;
      const capacity = g.matrices.length / 16;
      checkSpans(g.spans, {
        triangles: g.mesh.indices.length / 3, placements: Math.min(g.count ?? capacity, capacity),
        dynamic, sway: !!g.sway, clear: usesClear(g.patterns, PATTERN_STRIDE),
      });
    }
  }

  /** The arena: what does not move. Setting it makes any kept frame stale. */
  setStatic(groups: GameGroup[]) {
    GameRenderer.checkGroupSpans(groups, false);
    GameRenderer.checkGroupCourses(groups);
    GameRenderer.release(this.staticGroups);
    this.staticGroups = this.upload(groups);
    this.keptStale = true;
    this.keptStaleMsaa = true;
  }

  /** The movers. Their pool is fixed here; `move` writes into it afterwards. */
  setDynamic(groups: GameGroup[]) {
    GameRenderer.checkGroupSpans(groups, true);
    GameRenderer.checkGroupCourses(groups);
    GameRenderer.release(this.dynamicGroups);
    this.dynamicGroups = this.upload(groups);
  }

  /**
   * Write one group's matrices and nothing else.
   *
   * This is the whole point of a separate path. The still-life renderer's
   * `moveAll` marks the scene's bounds, its lights, its probe and its
   * shadows stale after every move, which is right for a piece being dragged
   * and costs 1.4 ms a frame at eight thousand placements. This costs 0.1,
   * because the things it would re-derive are the game's to know.
   *
   * One write for the whole pool: writing per placement was measured
   * eighteen times worse.
   */
  move(group: number, matrices: Float32Array, count?: number) {
    const g = this.dynamicGroups[group];
    if (!g) return;
    this.ctx.device.queue.writeBuffer(g.instance, 0, matrices as Float32Array<ArrayBuffer>, 0, Math.min(matrices.length, g.capacity * 16));
    if (count !== undefined) g.count = Math.max(0, Math.min(count, g.capacity));
  }

  /**
   * Write one dynamic group's colours and roughnesses, four floats a
   * placement, without touching where anything is. This is how a thing
   * flashes when it is hit.
   */
  tint(group: number, materials: Float32Array) {
    const g = this.dynamicGroups[group];
    if (!g) return;
    this.ctx.device.queue.writeBuffer(
      g.material, 0, materials as Float32Array<ArrayBuffer>,
      0, Math.min(materials.length, g.capacity * MATERIAL_STRIDE),
    );
  }

  /**
   * The live lights for this frame, and which of them — by index in the
   * pool, at most SPOT_SHADOWS of them, spotlights only — get a shadow map
   * rendered from where they stand. The pool is not touched: the layer each
   * shadowed light reads is written into a copy on its way to the GPU.
   */
  setLights(pool: LightPool, shadowed: number[] = []) {
    this.lightCount = Math.min(pool.count, this.lightCapacity);
    this.spots = [];
    if (!this.lightCount) return;
    const n = this.lightCount * LIGHT_STRIDE;
    if (this.lightScratch.length < n) this.lightScratch = new Float32Array(pool.data.length);
    const d = this.lightScratch;
    d.set(pool.data.subarray(0, n));
    for (let i = 0; i < n; i += LIGHT_STRIDE) d[i + 13] = -1;
    for (const index of shadowed) {
      if (this.spots.length >= SPOT_SHADOWS) break;
      if (index < 0 || index >= this.lightCount) continue;
      const o = index * LIGHT_STRIDE;
      // no cone, no frustum: an all-round light has no one map to render
      if (d[o + 11] <= -1.5) continue;
      d[o + 13] = this.spots.length;
      this.spots.push({
        position: [d[o], d[o + 1], d[o + 2]],
        direction: [d[o + 8], d[o + 9], d[o + 10]],
        outer: (Math.acos(Math.max(-1, Math.min(1, d[o + 11]))) * 180) / Math.PI,
        reach: d[o + 3],
        // and what it takes to throw a cone through the fog: what it puts
        // out, and the cone it puts it out in
        colour: [d[o + 4] * d[o + 7], d[o + 5] * d[o + 7], d[o + 6] * d[o + 7]],
        cosOuter: d[o + 11],
        cosInner: d[o + 12],
      });
    }
    this.ctx.device.queue.writeBuffer(this.lightBuffer, 0, d, 0, n);
    this.writeLightGrid();
  }

  /** The grid of the lights as they stand, where there is something to read it. */
  private writeLightGrid() {
    const g = this.lightGrid;
    if (!g || !this.lightCount) return;
    this.ctx.device.queue.writeBuffer(g.buffer, 0, g.words, 0, gridLights(this.lightScratch, this.lightCount, g.words, g.floats));
  }

  /**
   * Where the sun's shadow map is fitted: a box round everything that may
   * cast or catch one, in world units. Null turns the sun's shadow off; the
   * sun still lights, and still has its diffuse term.
   */
  setSunShadow(box: Box | null, fit?: SunFit & { fade?: number }) {
    this.sunBox = box;
    this.sunFit = fit && Number.isFinite(fit.reach) && fit.reach > 0 ? fit : null;
  }
  /**
   * The map fitted to the view and not the box, when the game asks (`setSunShadow`'s second argument): a square `reach`
   * across over the ground ahead of the camera, its shadows faded out to the lit over the outer `fade` of it (a share of
   * the square's half, a tenth when not said), so nothing is seen to stop at its edge. Null is the whole box, as it was.
   */
  private sunFit: (SunFit & { fade?: number }) | null = null;

  /** The planes of the pass being encoded, for the groups in spans: one array for every pass, since each is done with it before the next. */
  private readonly passPlanes = new Float32Array(48);

  /** The matrices the maps are rendered with, and the lookups read with. */
  private writeShadows() {
    const f = this.shadowData;
    const sun = f.subarray(0, 16);
    const fit = this.sunFit;
    if (this.sunBox && fit)
      sunShadowFitted(sun, this.look.sunDir, this.sunBox, this.camera.position, this.camera.target, fit, SUN_MAP);
    else if (this.sunBox) sunShadowMatrix(sun, this.look.sunDir, this.sunBox);
    else sun.fill(0);
    // texel size, bias in depth units, on, and how much of the square's edge the shadow fades out over (none for the box)
    const fade = fit ? Math.min(1, Math.max(0.001, fit.fade ?? 0.1)) : 0;
    f[16] = 1 / SUN_MAP; f[17] = SUN_BIAS; f[18] = this.sunBox ? 1 : 0; f[19] = this.sunBox ? fade : 0;
    for (let i = 0; i < SPOT_SHADOWS; i++) {
      const m = f.subarray(20 + i * 16, 36 + i * 16);
      const s = this.spots[i];
      if (s) spotShadowMatrix(m, s.position, s.direction, s.outer, s.reach, this.mm(SPOT_NEAR_MM));
      else m.fill(0);
    }
    const tail = 20 + SPOT_SHADOWS * 16;
    f[tail] = 1 / SPOT_MAP; f[tail + 1] = SPOT_BIAS; f[tail + 2] = this.spots.length; f[tail + 3] = this.look.spotSoftness;
    f[tail + 4] = this.mm(SPOT_NEAR_MM) * SPOT_TEXEL_ANGLE;
    // the sun's shadow softened over a wider kernel, in texels, and whether open water takes the sun's shadow: each nought
    // unless the look asks, which reads the map as it always did
    const soft = this.look.shadowSoftness;
    f[tail + 5] = soft !== undefined && Number.isFinite(soft) ? Math.min(MAX_SHADOW_SOFTNESS, Math.max(0, soft)) : 0;
    f[tail + 6] = this.look.waterShadow ? 1 : 0;
    f[tail + 7] = 0;
    const { queue } = this.ctx.device;
    queue.writeBuffer(this.shadowBuffer, 0, f);
    queue.writeBuffer(this.passBuffers[0], 0, f, 0, 16);
    for (let i = 0; i < this.spots.length; i++) queue.writeBuffer(this.passBuffers[1 + i], 0, f, 20 + i * 16, 16);
  }

  /** One shadow map: every group, from one matrix, depth only. */
  private renderShadow(encoder: GPUCommandEncoder, view: GPUTextureView, pass: number, label: string) {
    const rp = encoder.beginRenderPass({
      label,
      colorAttachments: [],
      depthStencilAttachment: { view, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    const cut = this.cutDepthPipeline && this.cutPassBinds[pass];
    // a group that sways casts the shadow of the bent thing while the wind blows, and the still one until its pipeline is in
    const sway = this.swayLive ? this.swayDepthPipeline : null;
    // the pipeline and its bind group set only where they change; a card group is drawn square until its cut build is in
    let on: GPURenderPipeline | null = null;
    // what this map's own matrix can see, for the groups that are drawn in spans
    const planes = viewPlanes(this.shadowData, this.passPlanes, pass === 0 ? 0 : 20 + (pass - 1) * 16);
    for (const groups of [this.staticGroups, this.dynamicGroups]) {
      for (const g of groups) {
        // clear water casts no shadow: the bed under it is lit through it
        // and a group the game has opted out casts none, as distant scenery has no shadow to be seen
        if (!g.count || g.clear || !g.casts) continue;
        const carded = g.carded && !!cut;
        const swayed = !!sway && this.bends(g);
        const want = swayed ? sway! : carded ? this.cutDepthPipeline! : this.depthPipeline;
        if (want !== on) {
          rp.setPipeline(want);
          rp.setBindGroup(0, carded ? this.cutPassBinds[pass] : this.passBinds[pass]);
          on = want;
        }
        if (swayed) rp.setBindGroup(1, g.swayBind!);
        rp.setVertexBuffer(0, g.position);
        rp.setVertexBuffer(1, g.instance);
        if (carded) {
          rp.setVertexBuffer(2, g.uv!);
          rp.setVertexBuffer(3, g.card!);
        }
        rp.setIndexBuffer(g.index, 'uint32');
        this.drawSeen(rp, g, planes);
      }
    }
    if (pass === 0 && this.grassGrown && this.grass?.casts) this.grass.drawShadow(rp);
    rp.end();
  }

  /**
   * The effect layers for this frame, `EFFECT_STRIDE` floats each: centre x
   * and y in clip space, half-size, brightness, colour, and how hard the edge
   * falls off. They are additive and depth-tested but never depth-writing, so
   * the order among them does not matter.
   */
  setEffects(quads: Float32Array<ArrayBuffer>, count: number) {
    this.effectQuads = Math.min(count, this.effectCapacity);
    if (this.effectQuads) this.ctx.device.queue.writeBuffer(this.quadBuffer, 0, quads, 0, this.effectQuads * EFFECT_STRIDE);
  }
  private effectQuads = 0;

  /**
   * The wind: the air's own velocity everywhere, in world units a second,
   * kept until set again. `[0, 0, 0]`, the default, is none, and then the
   * particles are moved exactly as they were before there was one. A
   * particle's drag pulls its velocity toward the wind (and the wash's air
   * where there is one) and not toward nothing, as closely as its gravity
   * lets it follow: smoke rides it, and falling drops hardly feel it. Sprites
   * are the game's, placed by it each frame, and the wind does not touch them.
   * A velocity is a length a second, so it is in the game's own units like
   * every other; a wind set between frames blows from the next.
   */
  setWind(velocity: readonly [number, number, number]) {
    this.particles.setWind(velocity);
  }

  /**
   * The air blowing on the particles from the next frame on, as a rotor's
   * would: a few sources, each pushing what is under it down and out, smoke
   * closely and drops hardly at all. Kept until set again, so a game that sets
   * it once has it every frame; `[]` is none, and with none the particles are
   * drawn exactly as they were. At most `WASH_CAPACITY` are taken: returns
   * false when it had to drop some. In the game's own units. See `wash.ts`.
   */
  setWash(washes: readonly Wash[]): boolean {
    return this.particles.setWash(washes);
  }

  /**
   * The splash rings the clear water draws from now on, `RING_FLOATS` floats each: where something landed (x, y), how
   * long ago in seconds of the game's own clock, and how big, which the game hands over each frame as the ages move on.
   * They are drawn only where `look.clear.ringStrength` asks for them, as ripples in the water's normal, and kept until
   * set again. At most `RING_SLOTS` are taken, and a ring that is not numbers or has no size is refused; says whether
   * all `count` were taken. Nothing is made.
   */
  setRings(data: Float32Array, count: number): boolean {
    this.clearRingCount = packRings(this.clearRings, data, count);
    return this.clearRingCount === Math.max(0, Math.floor(count));
  }

  /** Every particle gone at once, and every burst asked for since the last frame: for a cut to another place. */
  clearParticles() { this.particles.clear(); }

  /** A burst of particles this frame: smoke, spray, sparks. See `particles.ts`. */
  emit(e: Emit): boolean {
    if (isMote(e.shape)) this.askMotes();
    return this.particles.emit(e);
  }

  /**
   * The sprites to draw from now on, `SPRITE_STRIDE` floats each: soft puffs
   * the game places itself, where particles are born and aged on the GPU and
   * move only when a frame is drawn. Drawn with the particles, and with them
   * given up when the ladder turns particles off.
   */
  setSprites(data: Float32Array, count: number) {
    this.particles.setSprites(data, count);
  }

  /** How many sprites a frame may have. */
  get spriteCapacity(): number {
    return this.particles.spriteCapacity;
  }

  /** A tint over every effect layer at once. White leaves them as they are. */
  setEffectTint(colour: [number, number, number]) {
    this.effectUniform.set(colour, 0);
    this.ctx.device.queue.writeBuffer(this.effectBuffer, 0, this.effectUniform);
  }

  /**
   * The frame before the tone map, and the bloom thrown from it, for a test
   * or a capture to read back: half floats both, and what the composite is
   * handed. A half float holds nothing past 65504, and what is written past
   * it is infinity, which the blur then spreads; so what is in these is worth
   * being able to look at. Null before the first `resize`.
   */
  get hdr(): { colour: GPUTexture | null; bloom: GPUTexture | null } {
    return { colour: this.colour, bloom: this.bloomA };
  }

  resize(width: number, height: number) {
    width = Math.max(1, Math.floor(width));
    height = Math.max(1, Math.floor(height));
    if (width === this.width && height === this.height) return;
    this.width = width; this.height = height;
    this.camera.aspect = width / height;
    this.effectUniform[3] = width / height;
    this.ctx.device.queue.writeBuffer(this.effectBuffer, 0, this.effectUniform);
    const { device } = this.ctx;
    for (const t of [this.colour, this.depth, this.keptColour, this.keptDepth]) t?.destroy();
    const both = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    // COPY_SRC so the frame before the tone map can be read back: see `hdr`
    this.colour = device.createTexture({ label: 'game colour', size: [width, height], format: HDR, usage: both | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC });
    // TEXTURE_BINDING because the fog reads it: a march has to know where
    // the scene stopped it
    this.depth = device.createTexture({ label: 'game depth', size: [width, height], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING });
    this.keptColour = device.createTexture({ label: 'kept colour', size: [width, height], format: HDR, usage: both | GPUTextureUsage.COPY_SRC });
    this.keptDepth = device.createTexture({ label: 'kept depth', size: [width, height], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    // The fog, at half the frame each way: enough for something with no
    // edges, a quarter of the marching.
    this.fogMap?.destroy();
    const fw = Math.max(1, Math.ceil(width / 2)), fh = Math.max(1, Math.ceil(height / 2));
    this.fogMap = device.createTexture({ label: 'fog', size: [fw, fh], format: HDR, usage: both });
    this.fogBind = device.createBindGroup({
      label: 'game fog', layout: this.fogLayout,
      entries: [
        { binding: 0, resource: this.depth.createView() },
        { binding: 1, resource: this.sunMap.createView() },
        { binding: 2, resource: this.shadowSampler },
        { binding: 3, resource: { buffer: this.fogBuffer } },
        { binding: 4, resource: { buffer: this.coneBuffer } },
        { binding: 5, resource: this.spotMaps.createView({ dimension: '2d-array' }) },
      ],
    });
    this.fogBlendBind = device.createBindGroup({
      label: 'game fog blend', layout: this.fogBlendLayout,
      entries: [
        { binding: 0, resource: this.fogMap.createView() },
        { binding: 1, resource: this.postSampler },
      ],
    });

    // The bloom textures, a quarter of the frame each way, and every bind
    // group that reads the frame or them: remade with the frame.
    for (const t of [this.bloomA, this.bloomB]) t?.destroy();
    const bw = Math.max(1, Math.ceil(width / 4)), bh = Math.max(1, Math.ceil(height / 4));
    this.bloomA = device.createTexture({ label: 'bloom a', size: [bw, bh], format: HDR, usage: both | GPUTextureUsage.COPY_SRC });
    this.bloomB = device.createTexture({ label: 'bloom b', size: [bw, bh], format: HDR, usage: both });
    device.queue.writeBuffer(this.blurH, 0, new Float32Array([1, 0, 1 / bw, 1 / bh]));
    device.queue.writeBuffer(this.blurV, 0, new Float32Array([0, 1, 1 / bw, 1 / bh]));
    this.brightBind = device.createBindGroup({
      label: 'game bright', layout: this.postLayout,
      entries: [
        { binding: 0, resource: this.colour.createView() },
        { binding: 1, resource: this.postSampler },
        { binding: 2, resource: { buffer: this.postBuffer } },
      ],
    });
    this.blurBindA = device.createBindGroup({
      label: 'game blur across', layout: this.postLayout,
      entries: [
        { binding: 0, resource: this.bloomA.createView() },
        { binding: 1, resource: this.postSampler },
        { binding: 2, resource: { buffer: this.blurH } },
      ],
    });
    this.blurBindB = device.createBindGroup({
      label: 'game blur down', layout: this.postLayout,
      entries: [
        { binding: 0, resource: this.bloomB.createView() },
        { binding: 1, resource: this.postSampler },
        { binding: 2, resource: { buffer: this.blurV } },
      ],
    });
    this.occlusion.resize(width, height);
    this.bindScene();
    this.compositeBind = device.createBindGroup({
      label: 'game composite', layout: this.compositeLayout,
      entries: [
        { binding: 0, resource: this.colour.createView() },
        { binding: 1, resource: this.bloomA.createView() },
        { binding: 2, resource: this.postSampler },
        { binding: 3, resource: { buffer: this.postBuffer } },
      ],
    });
    this.keptStale = true;
    // and the antialiasing's own, if it has been asked for
    this.makeMsaaTargets();
    this.makeFxaaTargets();
    this.makeClearTargets();
    this.makeFocusTargets();
  }

  private writeFrame() {
    const f = this.frameData;
    this.camera.update();
    f.set(this.camera.viewProjection, 0);
    f.set(this.camera.position, 16); f[19] = this.look.exposure;
    f.set(this.look.sunDir, 20); f[23] = this.maxLod;
    f.set(this.look.sunColour, 24); f[27] = this.look.falloffHalf;
    // what used to be the fallback albedo, which the shader never read: how
    // much of the occlusion the lights take, and whether there is any to read
    f[28] = Math.max(0, Math.min(1, this.look.occlusionDirect));
    f[29] = this.occlusionOn ? 1 : 0;
    f[30] = this.look.ambient;
    f[31] = this.economy.points === false ? 0 : this.lightCount;
    toonUniform(f, this.look, 32);
    // the game's clock, in the slot the toon light leaves spare, which the flowing build alone reads
    f[CLOCK_AT] = this.time;
    this.ctx.device.queue.writeBuffer(this.frameBuffer, 0, f);
    this.writePaint();
    this.writeSway();
    this.writeSurfaceRungs();
  }

  private get occlusionOn(): boolean {
    return this.economy.occlusion !== false && this.look.occlusion > 0 && !!this.occlusionDepthPipeline;
  }

  private get clearValue(): GPUColor {
    const [r, g, b] = this.look.background;
    return { r, g, b, a: 1 };
  }

  private scenePipeline(patterned: boolean, samples: number, flowing = false, textured = false, carded = false, painted = false, swaying = false, surfaced = false, coursed = false) {
    return this.scenePipelines.get(GameRenderer.key({ ...this.economy, patterned, flowing, textured, carded, painted, swaying, surfaced, coursed, toon: this.look.shading === 'toon' }, samples));
  }

  /**
   * Draws `groups`: all of them, or only those that flow or only those that
   * do not, which is how a kept static half is split. A group that flows is
   * drawn through the flowing build once it is in, and until then through the
   * patterned one, which draws its kinds from five up as the speckle of four.
   */
  private draw(pass: GPURenderPassEncoder, groups: Uploaded[], planes: Float32Array | null, samples = 1, only?: 'still' | 'flowing') {
    const plain = this.scenePipeline(false, samples);
    const patterned = this.scenePipeline(true, samples);
    if (!plain || !patterned || !this.sceneBind) return;
    const flowing = this.scenePipeline(true, samples, true) ?? patterned;
    // a coursed group follows its line once its build is in, and until then is drawn as a flow without one
    const coursed = this.courseBuild ? this.scenePipeline(true, samples, true, false, false, false, false, false, true) : undefined;
    const textured = this.scenePipeline(true, samples, false, true);
    const carded = this.scenePipeline(true, samples, false, false, true);
    // painted builds are toon only, so in any other look these are not there and a painted group is drawn plain
    const paintedPlain = this.paintBind ? this.scenePipeline(false, samples, false, false, false, true) : undefined;
    const paintedPatterned = this.paintBind ? this.scenePipeline(true, samples, false, false, false, true) : undefined;
    // swaying builds, while the wind blows and until they are in: a group that sways is otherwise drawn as one that does not
    const swayPlain = this.swayLive ? this.scenePipeline(false, samples, false, false, false, false, true) : undefined;
    const swayPatterned = this.swayLive ? this.scenePipeline(true, samples, false, false, false, false, true) : undefined;
    // surfaced builds are physically based only, so in a toon look there are none and a surfaced group is drawn plain
    const surfaced = this.surfaceBuild ? this.scenePipeline(false, samples, false, false, false, false, false, true) : undefined;
    const surfacedSway = this.surfaceSwayBuild && this.swayLive ? this.scenePipeline(false, samples, false, false, false, false, true, true) : undefined;
    pass.setBindGroup(0, this.sceneBind);
    // the pipeline set only where it changes, which for a game's groups, the patterned few among the plain, is rarely
    let on: GPURenderPipeline | null = null;
    for (const g of groups) {
      if (!g.count || g.clear) continue;
      // what flows, and what sways, moves by itself: a kept frame does not hold it
      if (only && (g.flowing || g.swaying) !== (only === 'flowing')) continue;
      const swayWant = g.swaying && !g.surface ? (g.patterned ? swayPatterned : swayPlain) : undefined;
      // a textured group is drawn plain, or as its speckle, until its build is in
      // and a card group is drawn as a square, uncut, until its build is in
      const paintedWant = g.paint ? (g.patterned ? paintedPatterned : paintedPlain) : undefined;
      const surfacedWant = g.surface ? ((g.swaying ? surfacedSway : undefined) ?? surfaced) : undefined;
      const want = surfacedWant ?? swayWant ?? paintedWant ?? (g.course && coursed ? coursed : g.flowing ? flowing : g.textured && textured ? textured : g.carded && carded ? carded : g.patterned ? patterned : plain);
      if (want !== on) {
        pass.setPipeline(want);
        if (paintedWant) pass.setBindGroup(1, this.paintBind!);
        on = want;
      }
      // each swaying group has numbers of its own
      if (swayWant) pass.setBindGroup(1, g.swayBind!);
      if (surfacedWant) pass.setBindGroup(1, g.surface!.bind);
      if (surfacedWant && surfacedWant === surfacedSway) pass.setBindGroup(2, g.swayBind!);
      this.drawGroup(pass, g, surfacedWant ? 'surfaced' : paintedWant ? 'painted' : want === coursed ? 'coursed' : want === textured ? 'textured' : want === carded ? 'carded' : null, planes);
    }
  }

  /**
   * A group's draw in a pass whose matrix has these planes: whole, or, for a group in spans, each run of spans the pass
   * can see. With no planes it is whole, which is what a kept frame and the water's mirror ask.
   */
  private drawSeen(pass: GPURenderPassEncoder, g: Uploaded, planes: Float32Array | null) {
    const spans = g.spans;
    if (!spans || !planes) {
      pass.drawIndexed(g.indexCount, g.count);
      return;
    }
    const { runs } = spans;
    const n = runsInView(spans.list, planes, runs);
    for (let i = 0; i < n * 2; i += 2) {
      if (spans.of === 'triangles') pass.drawIndexed(runs[i + 1] * 3, g.count, runs[i] * 3);
      else pass.drawIndexed(g.indexCount, runs[i + 1], 0, 0, runs[i]);
    }
  }

  /** One group's buffers and its draw, for the build `extra` names (the buffers it reads past the pattern's), shared by the scene pass and the mirror's. */
  private drawGroup(pass: GPURenderPassEncoder, g: Uploaded, extra: 'painted' | 'coursed' | 'textured' | 'carded' | 'surfaced' | null, planes: Float32Array | null) {
    pass.setVertexBuffer(0, g.position);
    pass.setVertexBuffer(1, g.normal);
    pass.setVertexBuffer(2, g.instance);
    pass.setVertexBuffer(3, g.material);
    pass.setVertexBuffer(4, g.pattern);
    if (extra === 'painted') pass.setVertexBuffer(5, g.paint!);
    else if (extra === 'surfaced') pass.setVertexBuffer(5, g.surface!.vertices);
    else if (extra === 'textured') pass.setVertexBuffer(5, g.texture!);
    else if (extra === 'coursed') pass.setVertexBuffer(5, g.course!);
    else if (extra === 'carded') {
      pass.setVertexBuffer(5, g.uv!);
      pass.setVertexBuffer(6, g.card!);
    }
    pass.setIndexBuffer(g.index, 'uint32');
    this.drawSeen(pass, g, planes);
  }

  /**
   * Which build of the scene shader draws a group into the water's mirror, as a number: the rungs the scene pass is on
   * (shadows, point lights), the look's, and the group's kind, which `draw` chooses by too. A painted group in a look that
   * is not toon is drawn plain, as it is there.
   */
  private mirrorMask(g: Uploaded): number {
    const toon = this.look.shading === 'toon';
    let mask = (this.economy.shadows !== false ? MIRROR_SHADOWS : 0) | (this.economy.points !== false ? MIRROR_POINTS : 0) | (toon ? MIRROR_TOON : 0);
    if (g.paint && toon && this.paintBind) mask |= MIRROR_PAINTED | (g.patterned ? MIRROR_PATTERNED : 0);
    else if (g.flowing) mask |= MIRROR_FLOWING | MIRROR_PATTERNED | (g.course ? MIRROR_COURSED : 0);
    else if (g.textured) mask |= MIRROR_TEXTURED | MIRROR_PATTERNED;
    else if (g.carded) mask |= MIRROR_CARDED | MIRROR_PATTERNED;
    else if (g.patterned) mask |= MIRROR_PATTERNED;
    return mask;
  }

  /** The mirror's build for a mask, if it is in; otherwise started, once, for `prepare()` to wait on, and none until it is. */
  private mirrorPipeline(mask: number): GPURenderPipeline | undefined {
    const have = this.mirrorPipelines.get(mask);
    if (have || this.mirrorPending.has(mask)) return have;
    this.mirrorPending.add(mask);
    const v: SceneVariant = {
      shadows: !!(mask & MIRROR_SHADOWS), points: !!(mask & MIRROR_POINTS), toon: !!(mask & MIRROR_TOON), patterned: !!(mask & MIRROR_PATTERNED),
      flowing: !!(mask & MIRROR_FLOWING), textured: !!(mask & MIRROR_TEXTURED), carded: !!(mask & MIRROR_CARDED), painted: !!(mask & MIRROR_PAINTED), coursed: !!(mask & MIRROR_COURSED), mirrored: true,
    };
    const { device } = this.ctx;
    const module = shader(device, sceneSource(v), `game scene ${GameRenderer.key(v)}`);
    this.mirrorBuilds.push(device.createRenderPipelineAsync(this.sceneDescriptor(v, module, 1)).then((p) => { this.mirrorPipelines.set(mask, p); }));
    return undefined;
  }

  /** Starts the mirror's builds for every group the frame has, if the look asks for the scene in the water's mirror. */
  private askMirror() {
    if (this.look.clear?.mirrorScene !== true || !this.clearOn) return;
    for (const g of this.staticGroups) if (g.count && !g.clear) this.mirrorPipeline(this.mirrorMask(g));
    for (const g of this.dynamicGroups) if (g.count && !g.clear) this.mirrorPipeline(this.mirrorMask(g));
  }

  /** The mirror's frame and its depth at half the frame, made if there are none at this size, and the clear pass told where they are. */
  private makeMirrorTargets() {
    const w = Math.max(1, Math.ceil(this.width / 2)), h = Math.max(1, Math.ceil(this.height / 2));
    if (this.mirrorColour && this.mirrorColour.width === w && this.mirrorColour.height === h) return;
    this.releaseMirror(false);
    const { device } = this.ctx;
    this.mirrorColour = device.createTexture({ label: 'game mirror', size: [w, h], format: HDR, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    // kept and readable, so the detail layer can tell how far from the water what the mirror shows is
    this.mirrorDepthTexture = device.createTexture({ label: 'game mirror depth', size: [w, h], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    this.mirrorColourView = this.mirrorColour.createView();
    this.mirrorDepthView = this.mirrorDepthTexture.createView();
    this.makeClearBind();
  }

  /** Lets go of the mirror's frame and depth; and, `rebind`, has the clear pass read the texel of nothing in place of the frame. */
  private releaseMirror(rebind: boolean) {
    this.mirrorColour?.destroy();
    this.mirrorDepthTexture?.destroy();
    this.mirrorColour = this.mirrorDepthTexture = null;
    this.mirrorColourView = this.mirrorDepthView = null;
    if (rebind) this.makeClearBind();
  }

  /**
   * The opaque groups drawn once more into the water's mirror, before the scene pass: the view turned over in the plane at
   * `plane` (the camera's matrix with the world's z reflected in it, and its position too, for what is lit from the eye),
   * and everything under the plane thrown away by the mirrored build's clip, which reads the plane from the frame
   * uniform's second spare. The frame is cleared to nought, so its alpha says where something was drawn. The sky, the
   * grass, the particles and the clear water are not drawn into it, and the occlusion, which is the camera's own, is
   * read by none of it. A group whose build is not in yet is left out until it is.
   */
  private drawMirror(encoder: GPUCommandEncoder, plane: number) {
    const { device } = this.ctx;
    this.makeMirrorTargets();
    if (!this.mirrorFrameBuffer) {
      // COPY_SRC so a test can read back the turned-over view it was given, as the frame before the tone map can be read (`hdr`)
      this.mirrorFrameBuffer = device.createBuffer({ label: 'game mirror frame', size: this.mirrorData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
      this.mirrorBind = this.sceneBindFor(this.mirrorFrameBuffer, 'game mirror scene');
    }
    const f = this.mirrorData, m = this.camera.viewProjection;
    f.set(this.frameData);
    for (let i = 0; i < 4; i++) {
      f[8 + i] = -m[8 + i];
      f[12 + i] = m[12 + i] + 2 * plane * m[8 + i];
    }
    f[18] = 2 * plane - this.camera.position[2];
    f[29] = 0;
    f[CLOCK_AT + 1] = plane;
    device.queue.writeBuffer(this.mirrorFrameBuffer, 0, f);
    const pass = encoder.beginRenderPass({
      label: 'game mirror',
      colorAttachments: [{ view: this.mirrorColourView!, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
      depthStencilAttachment: { view: this.mirrorDepthView!, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    pass.setBindGroup(0, this.mirrorBind!);
    this.mirrorGroups(pass, this.staticGroups);
    this.mirrorGroups(pass, this.dynamicGroups);
    pass.end();
  }

  private mirrorGroups(pass: GPURenderPassEncoder, groups: Uploaded[]) {
    let on: GPURenderPipeline | null = null;
    for (const g of groups) {
      if (!g.count || g.clear) continue;
      const mask = this.mirrorMask(g);
      const want = this.mirrorPipeline(mask);
      if (!want) continue;
      if (want !== on) {
        pass.setPipeline(want);
        if (mask & MIRROR_PAINTED) pass.setBindGroup(1, this.paintBind!);
        on = want;
      }
      // whole, spans or none: the turned-over view sees what the camera's does not
      this.drawGroup(pass, g, mask & MIRROR_PAINTED ? 'painted' : mask & MIRROR_COURSED ? 'coursed' : mask & MIRROR_TEXTURED ? 'textured' : mask & MIRROR_CARDED ? 'carded' : null, null);
    }
  }

  /** Draw the static half once into the kept pair for this many samples a pixel, for `keep` to start from. */
  private bakeKept(encoder: GPUCommandEncoder, samples = 1) {
    const colour = samples > 1 ? this.msaaKeptColour : this.keptColour;
    const depth = samples > 1 ? this.msaaKeptDepth : this.keptDepth;
    if (!colour || !depth) return;
    const pass = encoder.beginRenderPass({
      label: 'game static',
      colorAttachments: [{ view: colour.createView(), loadOp: 'clear', storeOp: 'store', clearValue: this.clearValue }],
      depthStencilAttachment: { view: depth.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
    });
    if (this.skyOn) this.drawSky(pass, samples);
    // a group that flows is not kept: it is drawn again in each frame's scene pass, over what is
    // whole, spans or none: it is baked once and may be looked at for a long while
    this.draw(pass, this.staticGroups, null, samples, 'still');
    pass.end();
    if (samples > 1) this.keptStaleMsaa = false;
    else this.keptStale = false;
  }

  /**
   * One frame into `target`. Returns whether it drew: before the pipelines
   * have compiled, or without an environment, it does not.
   */
  frame(target: GPUTextureView, mode: FrameMode = 'redraw', dt = 1 / 60): boolean {
    const { device } = this.ctx;
    if (!this.compiled || !this.sceneBind || !this.compositeBind || !this.colour || !this.depth) return false;
    this.writeFrame();
    this.skyOn = this.writeSky();
    // what the frame is antialiased with: the look's ask, held to the rung and to what has compiled
    this.askAntialias();
    this.askOwnFog();
    this.askSky();
    this.askFocus();
    const aa = this.antialiasing;
    const samples = aa === 'msaa' ? SAMPLES : 1;
    const multisampled = samples > 1;
    const encoder = device.createCommandEncoder({ label: 'game frame' });

    // The grass grown first: the sun's map may want its blades, and the scene pass does.
    const density = Math.max(0, Math.min(1, this.economy.grass ?? 1));
    const wind = this.economy.wind === false ? STILL : this.wind;
    this.grassGrown = !!this.grass?.live && this.grass.grow(encoder, this.camera, this.height, density, wind, this.time, this.economy.trample !== false);
    // Four samples a pixel are drawn into their own colour and depth and
    // resolved into the frame's colour at the end of the scene pass, which
    // is what everything after it reads; the fog reads their depth.
    const colourView = this.colour.createView();
    const sceneView = multisampled ? this.msaaColour!.createView() : colourView;
    const depthView = (multisampled ? this.msaaDepth! : this.depth).createView();

    // The maps first, so the scene pass can read them. Every frame: the sun
    // moves, the trucks move, and a map of where things were is a shadow of
    // where they are not.
    if (this.economy.shadows !== false && this.depthPipeline) {
      this.writeShadows();
      if (this.sunBox) this.renderShadow(encoder, this.sunMap.createView(), 0, 'sun shadow');
      for (let i = 0; i < this.spots.length; i++) {
        const view = this.spotMaps.createView({ dimension: '2d', baseArrayLayer: i, arrayLayerCount: 1 });
        this.renderShadow(encoder, view, 1 + i, `spot shadow ${i}`);
      }
    }

    // The occlusion, before the scene pass that reads it: everything's depth
    // from the camera, static and dynamic alike whatever the mode, and the
    // occlusion worked out from that.
    if (this.occlusionOn && this.occlusion.depthView) {
      device.queue.writeBuffer(this.occlusionPassBuffer, 0, this.camera.viewProjection as Float32Array<ArrayBuffer>);
      const prepass = encoder.beginRenderPass({
        label: 'occlusion depth',
        colorAttachments: [],
        depthStencilAttachment: { view: this.occlusion.depthView, depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'store' },
      });
      let on: GPURenderPipeline | null = null;
      const sway = this.swayLive ? this.swayOcclusionPipeline : null;
      const planes = viewPlanes(this.camera.viewProjection, this.passPlanes);
      for (const g of [...this.staticGroups, ...this.dynamicGroups]) {
        // clear water darkens no corner of what is under it
        // nor does a group the game has opted out, whose contact shade is too small to be seen
        if (!g.count || g.clear || !g.occludes) continue;
        const carded = g.carded && !!this.cutOcclusionPipeline && !!this.cutOcclusionBind;
        const swayed = !!sway && this.bends(g);
        const want = swayed ? sway! : carded ? this.cutOcclusionPipeline! : this.occlusionDepthPipeline;
        if (want !== on) {
          prepass.setPipeline(want);
          prepass.setBindGroup(0, carded ? this.cutOcclusionBind! : this.occlusionPassBind);
          on = want;
        }
        if (swayed) prepass.setBindGroup(1, g.swayBind!);
        prepass.setVertexBuffer(0, g.position);
        prepass.setVertexBuffer(1, g.instance);
        if (carded) {
          prepass.setVertexBuffer(2, g.uv!);
          prepass.setVertexBuffer(3, g.card!);
        }
        prepass.setIndexBuffer(g.index, 'uint32');
        this.drawSeen(prepass, g, planes);
      }
      prepass.end();
      this.occlusion.radius = this.look.occlusionRadius;
      this.occlusion.strength = this.look.occlusion;
      const { camera } = this;
      this.occlusion.run(encoder, { fovY: (camera.fov * Math.PI) / 180, aspect: camera.aspect, near: camera.near, far: camera.far, shift: camera.shift });
    }

    if (mode === 'keep' && multisampled) {
      // the kept pair at four samples, copied whole into the frame's own
      this.makeMsaaKept();
      if (this.keptStaleMsaa) this.bakeKept(encoder, samples);
      const size = { width: this.width, height: this.height, depthOrArrayLayers: 1 };
      encoder.copyTextureToTexture({ texture: this.msaaKeptColour! }, { texture: this.msaaColour! }, size);
      encoder.copyTextureToTexture({ texture: this.msaaKeptDepth! }, { texture: this.msaaDepth! }, size);
    } else if (mode === 'keep') {
      if (this.keptStale) this.bakeKept(encoder);
      const size = { width: this.width, height: this.height, depthOrArrayLayers: 1 };
      encoder.copyTextureToTexture({ texture: this.keptColour! }, { texture: this.colour }, size);
      encoder.copyTextureToTexture({ texture: this.keptDepth! }, { texture: this.depth }, size);
    }

    // the particles move before the scene is drawn, so what is drawn is
    // where they are now
    const particles = this.economy.particles !== false;
    if (particles) this.particles.simulate(encoder, dt, this.camera, this.gravity);
    // Whether the fog is laid on this frame, and so whether the particles can
    // be drawn after it: with no fog there is nothing to lay on them, and
    // they are drawn in the scene pass as ever.
    const fogOn = this.economy.fog !== false && this.fog.density > 0 && !!this.fogPipeline && !!this.fogBlendPipeline && !!this.fogMap;
    const afterFog = particles && fogOn && this.particleFog === 'own' && this.particles.ownReady && (!multisampled || (!!this.resolveBind && !!this.resolvePipeline));
    // Clear water is drawn after the scene pass, over what it drew; so the particles and the effect layers, which write
    // no depth, are drawn after it too, against the depth with the water in it, or a splash above the water would be
    // drawn under it. And the fog marches over that depth, at one sample, so the air's haze stops at the water.
    const clear = this.clearOn;
    const clearSettings = clear ? resolveClear(this.look.clear, this.mmPerUnit) : null;
    // The water's mirror of the scene, drawn before the scene pass: from the shadow maps the pass above made, and from
    // none of the occlusion, which is the camera's. While it is not asked for, there is no pass and no frame for it.
    if (clearSettings?.mirrorScene) this.drawMirror(encoder, clearSettings.mirrorPlane);
    else if (this.mirrorColour) this.releaseMirror(true);

    const pass = encoder.beginRenderPass({
      label: 'game scene',
      colorAttachments: [multisampled ? {
        view: sceneView,
        resolveTarget: colourView,
        loadOp: mode === 'keep' ? 'load' : 'clear',
        // nothing reads the samples once they are resolved
        storeOp: 'discard',
        clearValue: this.clearValue,
      } : {
        view: colourView,
        loadOp: mode === 'keep' ? 'load' : 'clear',
        storeOp: 'store',
        clearValue: this.clearValue,
      }],
      depthStencilAttachment: {
        view: depthView,
        depthLoadOp: mode === 'keep' ? 'load' : 'clear',
        depthClearValue: 1,
        depthStoreOp: 'store',
      },
    });
    // the sky first, under everything, unless the kept frame already has it
    if (this.skyOn && mode === 'redraw') this.drawSky(pass, samples);
    // a kept frame holds the static half but for what flows, which is drawn over it as the movers are
    const planes = viewPlanes(this.camera.viewProjection, this.passPlanes);
    this.draw(pass, this.staticGroups, planes, samples, mode === 'redraw' ? undefined : 'flowing');
    this.draw(pass, this.dynamicGroups, planes, samples);
    // the grass moves every frame, so it is drawn with the movers and never kept with the static half
    if (this.grassGrown) this.grass!.draw(pass, this.sceneBind, { ...this.economy, toon: this.look.shading === 'toon' }, samples);
    if (particles && !afterFog && !clear) this.particles.draw(pass, samples);
    const layers = Math.round(this.effectQuads * Math.max(0, Math.min(1, this.economy.effects)));
    if (layers && this.effectBind && !clear) {
      pass.setPipeline(multisampled ? this.effectMsaa! : this.effect);
      pass.setBindGroup(0, this.effectBind);
      pass.draw(6, layers);
    }
    pass.end();

    // clear water, over what the scene pass drew, before the fog and the post chain see the frame; then what writes no depth
    if (clear) {
      this.drawClear(encoder, samples, clearSettings!);
      const loose = particles && !afterFog;
      if (loose || (layers && this.effectBind)) {
        const over = encoder.beginRenderPass({
          label: 'game over clear',
          colorAttachments: [{ view: this.colour!.createView(), loadOp: 'load', storeOp: 'store' }],
          depthStencilAttachment: { view: this.depth!.createView(), depthLoadOp: 'load', depthStoreOp: 'store' },
        });
        if (loose) this.particles.draw(over, 1);
        if (layers && this.effectBind) {
          over.setPipeline(this.effect);
          over.setBindGroup(0, this.effectBind);
          over.draw(6, layers);
        }
        over.end();
      }
    }

    // The fog, over the frame, before any of the post chain sees it. It
    // needs the sun's map, which the shadow block above has just drawn, and
    // the depth the scene pass has just written.
    if (fogOn) {
      const shadowed = this.economy.shadows !== false && this.sunBox !== null;
      // The cones: the shadowed spots, each with its own map's matrix, so
      // the march can light the air from them and cut what stands in the
      // way. None of it is written when the game asks for no cones.
      const lit = this.fog.cones > 0 && this.economy.shadows !== false ? this.spots.length : 0;
      for (let i = 0; i < lit; i++) {
        const s = this.spots[i];
        const o = i * CONE_FLOATS;
        this.coneData.set(this.shadowData.subarray(20 + i * 16, 36 + i * 16), o);
        this.coneData.set(s.position, o + 16); this.coneData[o + 19] = s.reach;
        this.coneData.set(s.direction, o + 20); this.coneData[o + 23] = s.cosOuter;
        this.coneData.set(s.colour, o + 24); this.coneData[o + 27] = s.cosInner;
        this.coneData[o + 28] = i;
      }
      if (lit) device.queue.writeBuffer(this.coneBuffer, 0, this.coneData, 0, lit * CONE_FLOATS);
      fogUniform(
        this.fogData, this.fog, this.camera,
        shadowed ? this.shadowData.subarray(0, 16) : null,
        this.look.sunDir, this.look.sunColour, FOG_BIAS, this.postTime,
        lit, this.look.falloffHalf, SPOT_BIAS, 1 / SPOT_MAP,
      );
      device.queue.writeBuffer(this.fogBuffer, 0, this.fogData);
      const march = encoder.beginRenderPass({
        label: 'game fog',
        colorAttachments: [{ view: this.fogMap!.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      });
      // with clear water the frame's one-sample depth is the whole scene's, the water's surface in it, whatever the antialiasing
      const marchMsaa = multisampled && !clear;
      march.setPipeline(marchMsaa ? this.fogMsaaPipeline! : this.fogPipeline);
      march.setBindGroup(0, marchMsaa ? this.fogMsaaBind! : this.fogBind!);
      march.draw(3);
      march.end();

      const over = encoder.beginRenderPass({
        label: 'game fog blend',
        colorAttachments: [{ view: colourView, loadOp: 'load', storeOp: 'store' }],
      });
      over.setPipeline(this.fogBlendPipeline);
      over.setBindGroup(0, this.fogBlendBind!);
      over.draw(3);
      over.end();
    }

    // The particles and sprites, over the fogged scene and before the post
    // chain, each fogged by its own distance. They are tested against the
    // scene's depth: the frame's own where it was drawn at one sample, and at
    // four samples one made from the four, since the scene pass has resolved
    // its colour and thrown the samples away.
    if (afterFog) {
      // with clear water the one-sample depth is already the whole scene's, and resolving it again would lose the water
      if (multisampled && !clear) {
        const resolve = encoder.beginRenderPass({
          label: 'game depth resolve',
          colorAttachments: [],
          depthStencilAttachment: { view: this.depth!.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
        });
        resolve.setPipeline(this.resolvePipeline!);
        resolve.setBindGroup(0, this.resolveBind!);
        resolve.draw(3);
        resolve.end();
      }
      const over = encoder.beginRenderPass({
        label: 'game particles fogged',
        colorAttachments: [{ view: colourView, loadOp: 'load', storeOp: 'store' }],
        depthStencilAttachment: { view: this.depth!.createView(), depthLoadOp: 'load', depthStoreOp: 'store' },
      });
      this.particles.drawOwn(over);
      over.end();
    }

    const doPost = this.economy.post !== false;
    // The focus, over the finished scene and before the post chain, so the bloom and the tone are laid on what the
    // lens blurred. It reads the depth the fog's march does: the four samples' where the scene was drawn into them and
    // there is no clear water, whose pass leaves the whole scene's depth in the frame's own.
    const focus = this.post.focus;
    const focusMsaa = multisampled && !clear;
    if (doPost && focusAsked(focus) && this.focusA && this.focusB && this.focusNear && this.focusAcross && this.focusReach && this.focusGatherBind && (focusMsaa ? this.focusDownMsaaBind : this.focusDownBind)) {
      const { camera } = this;
      packFocus(this.focusData, focus, camera.near, camera.far, this.width, this.height);
      device.queue.writeBuffer(this.focusBuffer!, 0, this.focusData);
      const steps: [GPURenderPipeline, GPUBindGroup, GPUTextureView[], boolean, string][] = [
        [focusMsaa ? this.focusDownMsaa! : this.focusDown!, focusMsaa ? this.focusDownMsaaBind! : this.focusDownBind!, [this.focusA.createView()], true, 'game focus down'],
        [this.focusReachAcross!, this.focusReachAcrossBind!, [this.focusAcross.createView()], true, 'game focus reach across'],
        [this.focusReachDown!, this.focusReachDownBind!, [this.focusReach.createView()], true, 'game focus reach down'],
        [this.focusGather!, this.focusGatherBind, [this.focusB.createView(), this.focusNear.createView()], true, 'game focus gather'],
        [focusMsaa ? this.focusBlendMsaa! : this.focusBlend!, focusMsaa ? this.focusBlendMsaaBind! : this.focusBlendBind!, [colourView], false, 'game focus blend'],
      ];
      for (const [pipeline, bind, views, clears, label] of steps) {
        const rp = encoder.beginRenderPass({
          label,
          colorAttachments: views.map((view) => ({ view, loadOp: clears ? 'clear' as const : 'load' as const, storeOp: 'store' as const, clearValue: { r: 0, g: 0, b: 0, a: 0 } })),
        });
        rp.setPipeline(pipeline);
        rp.setBindGroup(0, bind);
        rp.draw(3);
        rp.end();
      }
    }

    // The post chain. With the rung off, or bloom at nothing, the bloom
    // passes are skipped and the composite is told to add none of it; the
    // vignette and the grain are likewise nothing when the rung is off.
    const bloomOn = doPost && this.post.bloom > 0 && this.bright && this.blur && this.bloomA && this.bloomB;
    this.postTime += dt;
    const pd = this.postData;
    pd[0] = bloomOn ? this.post.bloom : 0; pd[1] = this.post.threshold; pd[2] = this.post.knee;
    pd[3] = doPost ? this.post.vignette : 0; pd[4] = doPost ? this.post.grain : 0; pd[5] = this.postTime;
    pd[6] = 1 / this.width; pd[7] = 1 / this.height; pd[8] = this.post.tone === 'clamp' ? 1 : this.post.tone === 'soft' ? 2 : 0;
    pd[9] = Number.isFinite(this.post.dither) ? Math.max(0, this.post.dither!) : 0;
    device.queue.writeBuffer(this.postBuffer, 0, pd);
    if (bloomOn) {
      const steps: [GPURenderPipeline, GPUBindGroup, GPUTexture, string][] = [
        [this.bright, this.brightBind!, this.bloomA!, 'game bright'],
        [this.blur, this.blurBindA!, this.bloomB!, 'game blur across'],
        [this.blur, this.blurBindB!, this.bloomA!, 'game blur down'],
      ];
      for (const [pipeline, bind, out, label] of steps) {
        const rp = encoder.beginRenderPass({
          label,
          colorAttachments: [{ view: out.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
        });
        rp.setPipeline(pipeline);
        rp.setBindGroup(0, bind);
        rp.draw(3);
        rp.end();
      }
    } else if (this.bloomA) {
      // nothing to add: the composite reads a cleared texture
      const rp = encoder.beginRenderPass({
        label: 'game bloom clear',
        colorAttachments: [{ view: this.bloomA.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      });
      rp.end();
    }

    // With FXAA, the composite draws the frame as shown into a texture of
    // its own, and FXAA draws it again into the target, smoothed.
    const fxaa = aa === 'fxaa';
    const post = encoder.beginRenderPass({
      label: 'game composite',
      colorAttachments: [{ view: fxaa ? this.shown!.createView() : target, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
    });
    post.setPipeline(this.composite);
    post.setBindGroup(0, this.compositeBind);
    post.draw(3);
    post.end();
    if (fxaa) {
      const smooth = encoder.beginRenderPass({
        label: 'game fxaa',
        colorAttachments: [{ view: target, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      });
      smooth.setPipeline(this.fxaaPipeline!);
      smooth.setBindGroup(0, this.fxaaBind!);
      smooth.draw(3);
      smooth.end();
    }

    device.queue.submit([encoder.finish()]);
    return true;
  }

  /**
   * The grass to grow: a field of it (see `grass.ts`), replacing any other,
   * or null for none, which destroys everything the last one made. The
   * first call compiles the grass's pipelines, which a game that never
   * asks for grass never pays for; the promise resolves when they are in,
   * and until then the frame is drawn without it. A field that cannot be
   * what it says throws here.
   */
  async setGrass(field: GrassField | null, options: GrassOptions = {}): Promise<void> {
    if (!field) {
      this.grass?.clear();
      return;
    }
    checkField(field, options);
    this.grass ??= new GrassPass(this.ctx, this.sceneLayout, HDR, DEPTH, SHADOW);
    this.grass.setField(field, options, this.passBuffers[0]);
    await this.grass.ready;
    // drawn into four samples a pixel as well, once a look has asked for them
    if (this.antialiasAsked >= ANTIALIAS.indexOf('msaa')) await this.grass.multisample(SAMPLES);
  }

  /**
   * Press the grass down in a disc of `radius` at (x, y), the blades lying
   * toward (dx, dy), at the renderer's `time`: full inside half the radius,
   * softening to nothing at it, and standing again over the trample's
   * recovery. Nothing is kept but the trample's own fixed grid, so a ball
   * can press every frame for ever. False, and nothing done, where the
   * field has no trample, off it, or past 64 presses in a frame.
   */
  press(x: number, y: number, radius: number, dx: number, dy: number): boolean {
    return this.grass?.press(x, y, radius, dx, dy, this.time) ?? false;
  }

  /** Nothing pressed anywhere, for a new hole: the grass stands as it was. */
  clearPresses() {
    this.grass?.clearPresses();
  }

  /** How many blades of grass the last frame drew, near and far, read back from the GPU: for a test or a gate. */
  async grassDrawn(): Promise<{ near: number; far: number }> {
    return this.grass ? this.grass.drawn() : { near: 0, far: 0 };
  }

  /** The blades of grass the last frame drew, read back from the GPU: for a test. */
  async grassBlades(): Promise<{ near: DrawnBlade[]; far: DrawnBlade[] }> {
    return this.grass ? this.grass.blades() : { near: [], far: [] };
  }

  dispose() {
    GameRenderer.release(this.staticGroups);
    GameRenderer.release(this.dynamicGroups);
    for (const t of [this.colour, this.depth, this.keptColour, this.keptDepth, this.sunMap, this.spotMaps, this.bloomA, this.bloomB, this.fogMap]) t?.destroy();
    for (const t of [this.msaaColour, this.msaaDepth, this.msaaKeptColour, this.msaaKeptDepth, this.shown]) t?.destroy();
    for (const b of [this.frameBuffer, this.lightBuffer, this.effectBuffer, this.quadBuffer, this.shadowBuffer, this.postBuffer, this.blurH, this.blurV, this.fogBuffer, this.coneBuffer, ...this.passBuffers]) b.destroy();
    this.particles.dispose();
    this.grass?.dispose();
    this.occlusion.dispose();
    this.noOcclusion.destroy();
    this.noTexture.destroy();
    this.groundTexture?.destroy();
    this.noCards.destroy();
    this.cardTexture?.destroy();
    this.occlusionPassBuffer.destroy();
    this.skyBuffer?.destroy();
    this.clearBuffer?.destroy();
    this.paintBuffer?.destroy();
    this.swayWindBuffer?.destroy();
    this.surfaceRungs?.destroy();
    this.lightGrid?.buffer.destroy();
    this.reliefTexture?.destroy();
    this.opaque?.destroy();
    this.opaqueDepth?.destroy();
    this.shoreTexture?.destroy();
    this.noShore?.destroy();
    this.mirrorColour?.destroy();
    this.mirrorDepthTexture?.destroy();
    this.mirrorFrameBuffer?.destroy();
    this.noMirror?.destroy();
    this.noMirrorDepth?.destroy();
    for (const t of [this.focusA, this.focusB, this.focusNear, this.focusAcross, this.focusReach]) t?.destroy();
    this.focusBuffer?.destroy();
  }
}
