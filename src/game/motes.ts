/**
 * Motes: particles with a body. Smoke the lamps light and that frays as it thins, chips and glass that tumble and catch
 * the light, sparks and drops drawn out along their flight.
 *
 * They live in the particles' own pool and are born, moved and drawn with the rest (`particles.ts`). What is here is how
 * one is drawn: the particles' shader with more put into it, compiled the first time a game emits one (or asks,
 * `GameRenderer.askMotes`) and never before, so that a game with none has nothing new and draws as it did. The shapes
 * there were go through the same lines in either build, and come out the same to the pixel.
 *
 * The light is worked out at a mote's corners, from the lamps the light grid has for the place. A puff is wide, so its
 * corners are lit differently, and that is most of what makes it look like a thing in a room. It is the lamps' and the
 * sun's light and not the environment's: smoke where no lamp reaches is black.
 */
import type { Gpu } from '../gpu/context';
import { shader } from '../gpu/context';
import { LIGHT_GRID_WGSL } from './lightgrid';
import { DRAW_WGSL, ownFogged, type ParticleShape } from './particles';

/** The shapes that are motes. */
export const MOTE_SHAPES = ['puff', 'chip', 'shard', 'streak', 'drop'] as const satisfies readonly ParticleShape[];
/** Whether a shape is drawn by the motes' build. */
export const isMote = (shape: ParticleShape | undefined): boolean => shape !== undefined && (MOTE_SHAPES as readonly ParticleShape[]).includes(shape);

/** The side of the noise a puff is torn by, a power of two. */
const NOISE_SIDE = 128;

/** A hash of a cell, 0 to 1. */
function cell(x: number, y: number, k: number): number {
  let h = Math.imul(x + 1, 0x27d4eb2d) ^ Math.imul(y + 1, 0x165667b1) ^ Math.imul(k + 1, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Octaves of value noise, wrapping, `first` cells across the widest, stretched to fill 0 to 1. */
function clouds(side: number, first: number, octaves: number, seed: number): Float32Array {
  const out = new Float32Array(side * side);
  let least = Infinity, most = -Infinity;
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      let v = 0;
      for (let o = 0; o < octaves; o++) {
        const n = first << o, u = (x / side) * n, w = (y / side) * n;
        const i = Math.floor(u), j = Math.floor(w), a = u - i, b = w - j;
        const s = a * a * (3 - 2 * a), t = b * b * (3 - 2 * b);
        const at = (p: number, q: number) => cell(p % n, q % n, seed + o);
        v += ((at(i, j) * (1 - s) + at(i + 1, j) * s) * (1 - t) + (at(i, j + 1) * (1 - s) + at(i + 1, j + 1) * s) * t) / (1 << o);
      }
      out[y * side + x] = v;
      least = Math.min(least, v); most = Math.max(most, v);
    }
  for (let i = 0; i < out.length; i++) out[i] = (out[i] - least) / (most - least);
  return out;
}

/** What a puff is torn and shaded by, wrapping: which way its lumps lean (red and green), how high they stand (blue), and a finer noise (alpha). */
export function moteNoise(side = NOISE_SIDE): Uint8Array<ArrayBuffer> {
  const high = clouds(side, 4, 4, 1), fine = clouds(side, 9, 3, 31);
  const out = new Uint8Array(side * side * 4);
  const at = (x: number, y: number) => high[((y + side) % side) * side + ((x + side) % side)];
  // how steep a lump has to be to lean all the way
  const steep = side / 14;
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const o = (y * side + x) * 4;
      const lean = (d: number) => Math.round(127.5 - 127.5 * Math.max(-1, Math.min(1, d * steep)));
      out[o] = lean(at(x + 1, y) - at(x - 1, y));
      out[o + 1] = lean(at(x, y + 1) - at(x, y - 1));
      out[o + 2] = Math.round(high[y * side + x] * 255);
      out[o + 3] = Math.round(fine[y * side + x] * 255);
    }
  return out;
}

const VARYINGS = /* wgsl */`  @location(5) light: vec3f,
  // where the light comes from, in the eye's own frame, and as long as it comes from one place and not from all round
  @location(6) toward: vec3f,
  // the share of its life gone, a number of its own, how far it has turned (or how long it is for its width), and whether it is lit
  @location(7) @interpolate(flat) mote: vec4f,
  // how far over the floor it dies at, in its own sizes
  @location(8) above: f32,
  // the colour it fades to, and whether it does
  @location(9) @interpolate(flat) to: vec4f,
`;
const LAST_VARYING = '@location(9) @interpolate(flat) to: vec4f';

const HEAD = /* wgsl */`
// the scene's own frame and lamps, as shaders.ts lays them out, as much of them as is read here
struct MoteScene {
  viewProj: mat4x4f,
  camPos: vec3f, exposure: f32,
  sunDir: vec3f, maxLod: f32,
  sunColour: vec3f, falloffHalf: f32,
  occlusion: vec2f, ambient: f32, lightCount: f32,
};
struct MoteLamp {
  position: vec3f, radius: f32,
  colour: vec3f, intensity: f32,
  direction: vec3f, cosOuter: f32,
  cosInner: f32, shadow: f32, pad1: f32, pad2: f32,
};
@group(1) @binding(0) var<uniform> moteScene: MoteScene;
@group(1) @binding(1) var<storage, read> moteLamps: array<MoteLamp>;
@group(1) @binding(2) var<storage, read> lightGrid: array<u32>;
@group(1) @binding(3) var moteNoise: texture_2d<f32>;
@group(1) @binding(4) var moteSampler: sampler;
${LIGHT_GRID_WGSL}
// a quarter of a lamp's light is given back by what is matte, as the scene's own surfaces have it
const MOTE_DIFFUSE: f32 = 0.25;
const TURN: f32 = 6.28318530718;

struct Shone { light: vec3f, toward: vec3f };
/** All the light that comes to a place, and which way it comes. */
fn shoneOn(at: vec3f) -> Shone {
  var light = moteScene.sunColour;
  var toward = normalize(moteScene.sunDir) * dot(light, vec3f(1.0));
  if (moteScene.lightCount > 0.0) {
    let ask = lightsReaching(at);
    let half = max(moteScene.falloffHalf, 1e-6);
    for (var j = ask.x; j < ask.y; j++) {
      let p = moteLamps[lightGrid[j]];
      let to = p.position - at;
      let d2 = dot(to, to);
      if (d2 > p.radius * p.radius) { continue; }
      let dir = to / sqrt(max(d2, 1e-8));
      let reach = 1.0 - d2 / (p.radius * p.radius);
      let came = p.colour * p.intensity * reach * reach / (1.0 + d2 / (half * half)) * smoothstep(p.cosOuter, p.cosInner, dot(-dir, p.direction));
      light += came;
      toward += dir * dot(came, vec3f(1.0));
    }
  }
  toward /= max(dot(light, vec3f(1.0)), 1e-6);
  return Shone(light * moteScene.exposure, vec3f(dot(toward, frame.right), dot(toward, frame.up), dot(toward, cross(frame.right, frame.up))));
}

/** How long a mote is for its width: a spark and a drop are drawn out by how fast they cross the eye's view, a spark the more. */
fn moteLength(p: Particle) -> f32 {
  if (p.shape < 5.5) { return 1.0; }
  let speed = length(vec2f(dot(p.vel, frame.right), dot(p.vel, frame.up)));
  return 1.0 + speed * select(0.028, 0.018, p.shape > 6.5) / max(p.size, 1e-6);
}
/** A corner of a mote's quad: square to the eye, or with its head where it is and its tail where it has been. */
fn moteCorner(p: Particle, c: vec2f) -> vec3f {
  if (p.shape < 5.5) { return p.pos + (frame.right * c.x + frame.up * c.y) * p.size; }
  let v = vec2f(dot(p.vel, frame.right), dot(p.vel, frame.up));
  let speed = length(v);
  let along = select(vec2f(0.0, 1.0), v / max(speed, 1e-6), speed > 1e-4);
  let reach = moteLength(p);
  let q = along * (c.x * reach - (reach - 1.0)) + vec2f(-along.y, along.x) * c.y;
  return p.pos + (frame.right * q.x + frame.up * q.y) * p.size;
}
/** How much of it there is at this share of its life: smoke thins all the way, a spark cools, and what is solid is there until it is nearly gone. */
fn moteFade(shape: f32, t: f32) -> f32 {
  if (shape < 3.5) { return min(1.0, t * 16.0) * (1.0 - t); }
  if (shape > 5.5 && shape < 6.5) { return 1.0 - t; }
  return 1.0 - smoothstep(0.8, 1.0, t);
}
`;

/** What the vertex stage says of a mote, after it has said what it says of any particle. */
const DRESS = /* wgsl */`  if (p.shape > 2.5) {
    let lit = floor(p.spare * 0.5);
    // turned in the fragment, by each shape as it needs, and not folded here as a leaf is
    out.uv = c;
    out.fade = moteFade(p.shape, t);
    // a slot's own number, which a mote keeps for life, where its turn is set again as it lands
    out.mote = vec4f(t, fract(f32(i) * 0.61803399), select(p.phase + p.spin * p.age, moteLength(p), p.shape > 5.5), lit);
    out.above = (world.z - p.floor) / max(p.size, 1e-6);
    out.to = vec4f(p.fade, p.fading);
    if (lit > 0.5) {
      let shone = shoneOn(world);
      out.light = shone.light;
      out.toward = shone.toward;
    }
  }
`;

const BODY = /* wgsl */`
/** A number of a mote's own for each of what is drawn by one. */
fn moteOwn(seed: f32, k: f32) -> f32 { return fract(sin(seed * 91.7 + k * 12.9898) * 43758.5453); }

/** Smoke, dust and flame: a ball of lumps, torn at its edge, the more the thinner it gets. */
fn puffAt(in: VsOut) -> vec4f {
  let r2 = dot(in.uv, in.uv);
  if (r2 >= 1.0) { return vec4f(0.0); }
  let r = sqrt(r2);
  let ca = cos(in.mote.z);
  let sa = sin(in.mote.z);
  let q = vec2f(in.uv.x * ca + in.uv.y * sa, -in.uv.x * sa + in.uv.y * ca);
  let own = vec2f(in.mote.y, fract(in.mote.y * 7.31));
  let n = textureSampleLevel(moteNoise, moteSampler, q * 0.3 + own, 0.0);
  let fine = textureSampleLevel(moteNoise, moteSampler, q * 0.62 - own.yx, 0.0).a;
  let lump = mix(n.b, fine, 0.35);
  // the lumps stand out past the ball's own edge and the hollows come in from it, further as its life goes
  let thick = (1.0 - r) * 1.7 + (lump - 0.5) * 1.5 - in.mote.x * 0.5;
  // and it thins into the floor, or a quad stood on the ground is cut off along a line
  let there = smoothstep(0.05, 0.85, thick) * (1.0 - smoothstep(0.7, 1.0, r)) * smoothstep(0.0, 0.8, in.above) * in.fade;
  var colour = in.colour;
  if (in.mote.w > 0.5) {
    let lean = n.rg * 2.0 - 1.0;
    let ball = normalize(vec3f(in.uv + vec2f(lean.x * ca - lean.y * sa, lean.x * sa + lean.y * ca) * 0.6, sqrt(1.0 - r2) * 0.8 + 0.2));
    // light gets through smoke, so the far side of it is dim and not dark
    let side = 0.5 + 0.5 * dot(ball, in.toward);
    colour *= in.light * MOTE_DIFFUSE * (0.1 + 1.68 * side * side) * (0.55 + 0.8 * lump);
  } else {
    // a flame is hottest where it is thickest, and at its edges is what it will be when it is old
    let old = clamp(in.mote.x + 0.75 - thick * 0.9, 0.0, 1.0);
    if (in.to.a > 0.0) { colour = mix(in.colour, in.to.rgb, old * old * (3.0 - 2.0 * old)); }
    colour *= 0.55 + 0.9 * lump;
  }
  if (in.alpha <= 0.0) { return vec4f(finite(colour * there), 0.0); }
  let a = there * in.alpha;
  return vec4f(finite(colour * a), a);
}

/** Stone and glass: a few straight sides broken into facets, each turned its own way to the light as it tumbles. */
fn chipAt(in: VsOut) -> vec4f {
  let glass = in.shape > 4.5;
  let seed = in.mote.y;
  let ca = cos(in.mote.z);
  let sa = sin(in.mote.z);
  // edge-on and back as it turns
  let fold = mix(0.42, 1.0, 0.5 + 0.5 * cos(in.mote.z * 1.7 + seed * 9.0));
  let q = vec2f((in.uv.x * ca + in.uv.y * sa) / fold, -in.uv.x * sa + in.uv.y * ca);
  let sides = select(5.0, 3.0, glass);
  var d = length(q) - 0.98;
  for (var k = 0.0; k < sides; k += 1.0) {
    let a = (k + 0.6 * moteOwn(seed, k)) * TURN / sides;
    let out = select(0.5 + 0.3 * moteOwn(seed, k + 9.0), 0.24 + 0.2 * moteOwn(seed, k + 9.0), glass);
    d = max(d, dot(q, vec2f(cos(a), sin(a))) - out);
  }
  let there = (1.0 - smoothstep(-0.07, 0.05, d)) * in.fade;
  if (there <= 0.0) { return vec4f(0.0); }
  let peak = (vec2f(moteOwn(seed, 21.0), moteOwn(seed, 22.0)) - 0.5) * 0.5;
  let facet = floor(fract(atan2(q.y - peak.y, q.x - peak.x) / TURN + seed) * 3.0);
  let fa = (facet + 0.5 - seed * 3.0) * TURN / 3.0;
  let lean = vec2f(cos(fa), sin(fa)) * 0.85;
  let n = normalize(vec3f(lean.x * ca - lean.y * sa, lean.x * sa + lean.y * ca, 0.75));
  let rim = smoothstep(-0.2, -0.04, d);
  var solid = in.alpha;
  if (glass) { solid *= mix(0.22, 0.85, rim); }
  var colour = in.colour;
  var glint = vec3f(0.0);
  if (in.mote.w > 0.5) {
    let h = normalize(in.toward + vec3f(0.0, 0.0, 1.0));
    let flash = pow(max(dot(n, h), 0.0), select(24.0, 70.0, glass)) * select(0.12, 1.6, glass);
    glint = in.light * flash * (1.0 - in.mote.x * 0.5);
    colour *= in.light * MOTE_DIFFUSE * (0.2 + 1.1 * max(dot(n, in.toward), 0.0));
  } else {
    // its own light, and its facets still told apart
    colour *= 0.55 + 0.75 * max(dot(n, vec3f(-0.4, 0.5, 0.77)), 0.0) + 0.5 * rim;
  }
  let a = there * solid;
  return vec4f(finite(colour * a + glint * there), a);
}

/** Sparks and drops: drawn out along their flight, a spark to a tail of light and a drop to a tear. */
fn flownAt(in: VsOut) -> vec4f {
  let along = in.uv.x * 0.5 + 0.5;
  // from its head back, in its own widths
  let back = (1.0 - in.uv.x) * in.mote.z;
  // a round head: how wide it is, squared, this far back from its nose
  let nose = 1.0 - min(back, 1.0);
  let round = 1.0 - nose * nose;
  if (in.shape < 6.5) {
    let y = max(1.0 - in.uv.y * in.uv.y / max(round, 1e-3), 0.0);
    let glow = y * y * along * along * in.fade;
    // white hot down the middle
    let colour = in.colour * (glow + 2.2 * glow * glow * glow);
    if (in.alpha <= 0.0) { return vec4f(finite(colour), 0.0); }
    return vec4f(finite(colour * in.alpha), glow * in.alpha);
  }
  let wide = min(sqrt(round), smoothstep(0.0, 0.75, along)) * 0.92;
  let edge = abs(in.uv.y) / max(wide, 1e-3);
  let there = (1.0 - smoothstep(0.82, 1.0, edge)) * smoothstep(0.0, 0.12, along) * in.fade;
  if (there <= 0.0) { return vec4f(0.0); }
  if (in.mote.w < 0.5) {
    // molten: solid, and brightest in the middle
    let a = there * max(in.alpha, 0.0);
    return vec4f(finite(in.colour * (1.25 - 0.85 * edge * edge) * there * select(1.0, in.alpha, in.alpha > 0.0)), a);
  }
  let a = there * in.alpha * mix(0.24, 0.7, edge * edge);
  let spot = vec2f(back - 1.0, in.uv.y - in.toward.y * 0.35);
  let glint = exp(-14.0 * dot(spot, spot)) * 0.9 + 0.1 * edge * edge;
  return vec4f(finite(in.colour * in.light * MOTE_DIFFUSE * 1.1 * a + in.light * glint * there * 0.6), a);
}

fn moteAt(in: VsOut) -> vec4f {
  if (in.shape < 3.5) { return puffAt(in); }
  if (in.shape < 5.5) { return chipAt(in); }
  return flownAt(in);
}
`;

/** The particles' shader with the motes put into it, at the places it is written with; refused, if it is no longer written so. */
function spliced(plain: string): string {
  const put = (text: string, at: string, to: string) => {
    if (text.split(at).length !== 2) throw new Error('the particles\' shader is no longer written as the motes are put into it, so theirs cannot be made from it');
    return text.replace(at, () => to);
  };
  const last = '  @location(4) @interpolate(flat) shape: f32,\n';
  const bound = '@group(0) @binding(1) var<storage, read> particles: array<Particle>;\n';
  const world = '  let world = p.pos + (frame.right * c.x + frame.up * c.y) * p.size;\n';
  const faded = '  out.fade = min(1.0, t * 6.0) * (1.0 - t) * (1.0 - t);\n';
  const tail = '@fragment fn fsMain(in: VsOut) -> @location(0) vec4f {\n';
  let s = put(plain, last, last + VARYINGS);
  s = put(s, bound, bound + HEAD);
  s = put(s, world, world.replace('let world', 'var world') + '  if (p.shape > 2.5) { world = moteCorner(p, c); }\n');
  s = put(s, faded, faded + DRESS);
  return put(s, tail, BODY + tail + '  if (in.shape > 2.5) { return moteAt(in); }\n');
}

export const MOTE_DRAW_WGSL = spliced(DRAW_WGSL);
/** The same made to fog itself, with the fog in a group past the motes' own. */
export const MOTE_OWN_WGSL = ownFogged(MOTE_DRAW_WGSL, LAST_VARYING, 10, false).replace('@group(1) @binding(0) var<uniform> fog', '@group(2) @binding(0) var<uniform> fog');

/** What the motes' build reads besides the particles: made once, when a game first asks. */
export interface MoteSource {
  layout: GPUBindGroupLayout;
  bind: GPUBindGroup;
  /** The shader, plain or made to fog itself. */
  module(own: boolean): GPUShaderModule;
  dispose(): void;
}

/** The noise, and the renderer's own frame, lamps and grid of them, bound for the motes. */
export function moteSource(ctx: Gpu, frame: GPUBuffer, lamps: GPUBuffer, grid: GPUBuffer): MoteSource {
  const { device } = ctx;
  const { VERTEX, FRAGMENT } = GPUShaderStage;
  const layout = device.createBindGroupLayout({
    label: 'motes',
    entries: [
      { binding: 0, visibility: VERTEX, buffer: { type: 'uniform' } },
      { binding: 1, visibility: VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 2, visibility: VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: FRAGMENT, texture: {} },
      { binding: 4, visibility: FRAGMENT, sampler: {} },
    ],
  });
  const noise = device.createTexture({ label: 'mote noise', size: [NOISE_SIDE, NOISE_SIDE], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: noise }, moteNoise(), { bytesPerRow: NOISE_SIDE * 4 }, [NOISE_SIDE, NOISE_SIDE]);
  const bind = device.createBindGroup({
    label: 'motes', layout,
    entries: [
      { binding: 0, resource: { buffer: frame } },
      { binding: 1, resource: { buffer: lamps } },
      { binding: 2, resource: { buffer: grid } },
      { binding: 3, resource: noise.createView() },
      { binding: 4, resource: device.createSampler({ label: 'mote noise', magFilter: 'linear', minFilter: 'linear', addressModeU: 'repeat', addressModeV: 'repeat' }) },
    ],
  });
  const modules: GPUShaderModule[] = [];
  return {
    layout, bind,
    module: (own) => (modules[own ? 1 : 0] ??= shader(device, own ? MOTE_OWN_WGSL : MOTE_DRAW_WGSL, own ? 'motes draw fogged' : 'motes draw')),
    dispose: () => noise.destroy(),
  };
}
