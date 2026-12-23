/**
 * Sway: a group of placements that bends in the renderer's own wind, foot still and top most, each at its own phase.
 * The grass bends in the wind and the trees beside it stood dead still, which was the stillest thing in the picture;
 * a game asks for it on a group (`GameGroup.sway`) and the vertex stage does the rest, in the colour pass and in every
 * pass that makes a shadow or a contact shade of the group, so they move together.
 *
 * The bend is a sum written once here and once as WGSL built from the same constants, so the shader cannot drift from
 * what a test under node holds it to; `sway.gpu.test.ts` holds the shader's to this on a device. Without it the bend
 * would live in a shader string alone, where the only test is a picture. The gust it is made of is the grass's own:
 * `gust` in `grass.ts` and `groundNoise` in WGSL, spliced from the one place each is said.
 *
 * Nothing here is asked for by a game that gives no group a `sway`: nothing is built, nothing is bound, and every
 * shader that existed is the text it was. See `docs/specs/group-sway.md`.
 */

import { GUST_BASE, GUST_OCTAVE, GUST_SHIFT_U, GUST_SHIFT_V, gust, type Wind } from './grass';

/**
 * What a group asks for to sway, all in the mesh's own units (a placement's scale carries them into the world, so one
 * mesh instanced at any size bends in proportion to it); a mesh's height is its own z.
 */
export interface GroupSway {
  /** How far the top bends in a wind of strength one at a gust's peak. At least nought; nought is no sway. */
  strength: number;
  /** The height below which nothing moves: a trunk's foot. Default nought, the placement's own origin. */
  from?: number;
  /** The height at which it bends in full. Above `from`. */
  height: number;
}

/**
 * The steady lean and what a gust adds to it, as shares of the bend: the grass's own split (`bend` in `grass.ts`),
 * so the gust is nought to one and the bend is a quarter to all of its strength. The grass's quick flutter is not in
 * it: a tree's top does not shiver.
 */
export const SWAY_LEAN = 0.25;
export const SWAY_GUST = 0.75;
/** The most of its strength, times the wind's, that any vertex is ever moved: the lean and a gust at its peak. */
export const SWAY_BOUND = SWAY_LEAN + SWAY_GUST;

/** Floats the wind and the clock take in their uniform: direction, strength and gust size, then gust speed, time and two spares. */
export const SWAY_WIND_FLOATS = 8;
/** Floats a group's three numbers take in theirs: strength, from, height and a spare. */
export const SWAY_GROUP_FLOATS = 4;

/**
 * A group that asks for what it cannot have is refused here, where it is handed over, rather than drawn wrong. The
 * words name the number and what it is.
 */
export function checkSway(sway: GroupSway): void {
  if (!sway || typeof sway !== 'object') throw new Error(`a group's sway is { strength, from?, height }, and this one is ${String(sway)}`);
  const { strength, height } = sway;
  const from = sway.from ?? 0;
  if (!Number.isFinite(strength) || strength < 0) throw new Error(`a group's sway strength is a length of nought or more, and this one's is ${strength}`);
  if (!Number.isFinite(from) || from < 0) throw new Error(`a group's sway starts at a height of nought or more, and this one's starts at ${sway.from}`);
  if (!Number.isFinite(height) || !(height > from)) throw new Error(`a group's sway bends in full at a height above where it starts (${from}), and this one's is ${height}`);
}

/**
 * How much of the bend a vertex `h` above its placement's origin has: nought at and below `from`, one at and above
 * `height`, and the square of the share of the way up between, so a foot does not move, a crown does, and the middle
 * goes gently.
 */
export function swayWeight(sway: GroupSway, h: number): number {
  const from = sway.from ?? 0;
  const t = Math.min(1, Math.max(0, (h - from) / Math.max(sway.height - from, 1e-6)));
  return t * t;
}

/**
 * How far the wind moves a vertex `h` above a placement whose origin is at (originX, originY), along the ground, in
 * the mesh's own units: along the wind's direction, the steady lean and the gust on top, the gust the grass's own read
 * at the placement's origin (so a tree bends as one thing and a neighbour a gust's size away is at another phase),
 * times the weight at `h`. Nought, exactly, in a wind of no strength (or a backward one, which the grass's shader
 * does not bend in either), at a group of no strength, and at or below `from`. `swayShift` in `SWAY_WGSL` is its WGSL.
 */
export function swayAt(sway: GroupSway, wind: Wind, time: number, originX: number, originY: number, h: number): [number, number] {
  if (!(wind.strength > 0) || !(sway.strength > 0)) return [0, 0];
  const weight = swayWeight(sway, h);
  if (weight === 0) return [0, 0];
  const l = Math.hypot(wind.direction[0], wind.direction[1]);
  const dx = l > 0 ? wind.direction[0] / l : 1, dy = l > 0 ? wind.direction[1] / l : 0;
  const amount = sway.strength * weight * wind.strength * (SWAY_LEAN + SWAY_GUST * gust(originX, originY, wind, time));
  return [dx * amount, dy * amount];
}

/**
 * The most any vertex of a swaying group can move, in the mesh's own units, in a wind of `windStrength`: what a game
 * grows the box it fits the sun's shadow map to by (times its placements' scale), since the renderer holds no bounds
 * of a group, and the box is the game's.
 */
export function swayReach(sway: GroupSway, windStrength: number): number {
  return sway.strength > 0 && windStrength > 0 ? sway.strength * windStrength * SWAY_BOUND : 0;
}

/**
 * The wind and the clock as the uniform reads them: the direction made a unit (along +x for none, as the grass's),
 * the strength, the gust's size (no smaller than a hair, since it divides) and speed, and the game's time.
 */
export function packSwayWind(out: Float32Array, wind: Wind, time: number): void {
  const l = Math.hypot(wind.direction[0], wind.direction[1]);
  out.fill(0);
  out.set([l > 0 ? wind.direction[0] / l : 1, l > 0 ? wind.direction[1] / l : 0, wind.strength, Math.max(wind.gustSize, 1e-6)], 0);
  out.set([wind.gustSpeed, time], 4);
}

/** A group's three numbers as the uniform reads them. */
export function packSwayGroup(out: Float32Array, sway: GroupSway): void {
  out.fill(0);
  out.set([sway.strength, sway.from ?? 0, sway.height], 0);
}

/** A number as WGSL writes a float literal. */
const num = (n: number) => (Number.isInteger(n) ? n.toFixed(1) : String(n));

/**
 * The sum as WGSL, a pure function of what it is handed, after `GRASS_HASH_WGSL` and `GROUND_NOISE_WGSL`, which it
 * calls. `shape` is the group's strength, from and height; `wind` the direction, strength and gust size; `clock` the
 * gust's speed and the time (as `packSwayWind` and `packSwayGroup` lay them out); `origin` the placement's world x and
 * y and `h` the vertex's height in the mesh. `swayGust` is `gust` in `grass.ts`.
 */
export const SWAY_WGSL = `
fn swayGust(p: vec2f, dir: vec2f, size: f32, speed: f32, time: f32) -> f32 {
  let u = (dot(p, dir) - speed * time) / size;
  let v = dot(p, vec2f(-dir.y, dir.x)) / size;
  return ${num(GUST_BASE)} * groundNoise(vec2f(u, v)) + ${num(GUST_OCTAVE)} * groundNoise(vec2f(2.0 * u + ${num(GUST_SHIFT_U)}, 2.0 * v + ${num(GUST_SHIFT_V)}));
}
fn swayShift(shape: vec3f, wind: vec4f, clock: vec2f, origin: vec2f, h: f32) -> vec2f {
  if (wind.z <= 0.0 || shape.x <= 0.0) { return vec2f(0.0); }
  let t = clamp((h - shape.y) / max(shape.z - shape.y, 0.000001), 0.0, 1.0);
  if (t <= 0.0) { return vec2f(0.0); }
  let amount = shape.x * t * t * wind.z * (${num(SWAY_LEAN)} + ${num(SWAY_GUST)} * swayGust(origin, wind.xy, wind.w, clock.x, clock.y));
  return wind.xy * amount;
}
`;

/**
 * What a build that sways reads, in a second bind group (the vertex stage's): the wind and the clock, written once a
 * frame, and the group's three numbers, written once; and `swayPlace`, which moves a vertex already placed in the
 * world by `swayShift`, times the length of the placement's up axis so that a scaled placement bends scaled. The
 * placement's origin is its matrix's fourth column and the vertex's height is the mesh's own z.
 */
export const SWAY_BINDINGS_WGSL = `
struct SwayWind { wind: vec4f, clock: vec4f };
struct SwayGroup { shape: vec4f };
@group(1) @binding(0) var<uniform> swayWind: SwayWind;
@group(1) @binding(1) var<uniform> swayGroup: SwayGroup;
fn swayPlace(world: vec4f, position: vec3f, m2: vec4f, m3: vec4f) -> vec4f {
  let shift = swayShift(swayGroup.shape.xyz, swayWind.wind, swayWind.clock.xy, m3.xy, position.z);
  return vec4f(world.xy + shift * length(m2.xyz), world.z, world.w);
}
`;

/** The same read from the third bind group, for the made surface's own swaying build, whose second is the surface's. */
export const SWAY_BINDINGS_THIRD_WGSL = SWAY_BINDINGS_WGSL.replaceAll('@group(1)', '@group(2)');

/** Where the scene shader's vertex stage and the depth pass's put the placement into the world, and what they put there. */
export const SWAY_SPLICES = {
  scene: {
    from: '  let world = model * vec4f(position, 1.0);\n',
    to: '  let world = swayPlace(model * vec4f(position, 1.0), position, m2, m3);\n',
  },
  depth: {
    from: '  return viewProj * (model * vec4f(position, 1.0));\n',
    to: '  return viewProj * swayPlace(model * vec4f(position, 1.0), position, m2, m3);\n',
  },
};
