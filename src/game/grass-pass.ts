/**
 * Grass, grown and drawn on the GPU.
 *
 * A GameGroup of blades was measured before this was written: a million
 * five-triangle blades cost 7.8 ms a frame on an M4 Pro at 1280x800, and
 * half of it was the sun's shadow map and the occlusion's depth prepass,
 * which draw every group again; and a group has no way to thin with
 * distance, nor to bend. So grass is its own pass. Each frame the CPU picks
 * the chunks of the field the camera can see (`visibleChunks`), a compute
 * pass grows every blade in them from the seed and the mask, keeps those in
 * view and kept at their distance, and appends each to a list of fixed
 * capacity; and two indirect draws put a blade on each entry, five
 * triangles near and one far. The blades never come back to the CPU.
 *
 * A blade is lit by the scene's own fragment stage (`sceneWith`), so toon
 * bands, the sun's shadow, the lights, the occlusion and the ambient are
 * the same on grass as on anything else, with no copy of them to drift. A
 * blade is matte, so its build leaves out the toy finish's highlight, sheen
 * and tint (see `SceneVariant.matte`), which cost a field of it more than
 * anything else the finish does. It
 * reads the sun's map and the occlusion but is drawn into neither unless a
 * game asks for its shadows: a blade two pixels tall throws nothing anyone
 * can see, and each costs about as much as the blades themselves. The fog
 * reads its depth like anything's.
 *
 * Nothing here is made until a game first asks for grass, so a game that
 * never does compiles and allocates nothing more than it did.
 */
import { emptyBuffer, shader, type Gpu } from '../gpu/context';
import type { Camera } from '../gpu/camera';
import { sceneWith, type SceneVariant } from './shaders';
import {
  BAND, CAPACITY, CHUNK, GRASS_FLOATS, MAX_BEND, MAX_KINDS, Trample, chunkKinds, frustumPlanes, grassUniform, kindsUniform,
  visibleChunks, type GrassField, type GrassOptions, type Wind,
} from './grass';

/** Chunk entries a frame, at most: a field to the horizon at a quarter unit a cell asks a few thousand. */
export const MAX_CHUNKS = 16384;
/** Bytes a drawn blade takes in the list: where its root is, and its id. */
const BLADE_BYTES = 16;
/** The indirect draws and the counters: near's four words, far's four, the total, the chunk entries, and two spare. */
const COUNTS_WORDS = 12;
const COUNTS_RESET = new Uint32Array([15, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0]);
/** Bytes a chunk entry's tally takes: its near and far counts, and where each run starts. */
const GROUP_BYTES = 16;

/** What a blade's growth and its drawing both read: the frame's uniform and the kinds, and the grass's own hash. */
const GRASS_COMMON = /* wgsl */ `
struct Grass {
  eye: vec3f, near: f32,
  origin: vec2f, cell: f32, mid: f32,
  size: vec2f, chunkSize: f32, far: f32,
  outsideKind: f32, outsideHeight: f32, density: f32, pixel: f32,
  seed: u32, capacity: u32, _s0: u32, _s1: u32,
  wind: vec4f,
  gust: vec4f,
  trample: vec4f,
  trampleSize: vec4f,
  planes: array<vec4f, 6>,
};
/** A kind of grass: root colour and height; tip colour and spread; width, variation, roughness, lean; give and stripes; stripes' shade. */
struct Kind { base: vec4f, tip: vec4f, shape: vec4f, motion: vec4f, extra: vec4f };
const BAND: f32 = ${BAND};
const MAX_BEND: f32 = ${MAX_BEND};

// The particles' hash, and grass.ts's: a blade's chance is read from its place, never from a generator.
fn grassHash(n: u32) -> u32 {
  var x = n * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  return (x >> 22u) ^ x;
}
fn grassUnit(h: u32) -> f32 { return f32(h >> 8u) / 16777216.0; }
/** The share of blades kept at a distance: see keep() in grass.ts. */
fn keepAt(d: f32) -> f32 {
  let base = select((grass.near / d) * (grass.near / d), 1.0, d <= grass.near);
  return base * (1.0 - smoothstep(grass.far * 0.75, grass.far, d)) * grass.density;
}
`;

/**
 * The growth, in an order of its own. Three passes, each a workgroup a chunk
 * entry but the scan: `tally` counts each chunk's near and far blades,
 * `scan` turns the counts into where each chunk's run of blades starts (and
 * sets the draws' counts, held to the capacity in the chunks' order), and
 * `grow` writes each blade at its chunk's start and its rank in the chunk.
 * Appending by one counter as the GPU happened to finish put the blades in
 * a different order every frame, and where two met at one depth the first
 * drawn won, so a few pixels of a still field flickered at four samples a
 * pixel. See bladesIn() in grass.ts for which blades grow.
 */
export const GROW_WGSL = GRASS_COMMON + /* wgsl */ `
@group(0) @binding(0) var<uniform> grass: Grass;
@group(0) @binding(1) var<uniform> kinds: array<Kind, ${MAX_KINDS}>;
@group(0) @binding(2) var<storage, read> chunks: array<vec4i>;
@group(0) @binding(3) var mask: texture_2d<u32>;
@group(0) @binding(4) var heights: texture_2d<f32>;
@group(0) @binding(5) var<storage, read_write> blades: array<vec4u>;
@group(0) @binding(6) var<storage, read_write> counts: array<atomic<u32>, ${COUNTS_WORDS}>;
@group(0) @binding(7) var<storage, read_write> groups: array<vec4u>;

fn bladeKey(cx: i32, cy: i32, kind: u32, a: u32, b: u32) -> u32 {
  var h = grassHash(grass.seed);
  h = grassHash(h + bitcast<u32>(cx));
  h = grassHash(h + bitcast<u32>(cy));
  return grassHash(h + ((kind << 16u) | (a << 8u) | b));
}

/** Whether the i-th blade of a chunk entry grows: 0 not, 1 near, 2 far (one triangle); and its entry in the list. */
struct Blade { side: u32, entry: vec4u };

fn bladeAt(c: vec4i, i: u32) -> Blade {
  var none = Blade(0u, vec4u(0u));
  let n = u32(c.w);
  let kind = u32(c.z);
  let k = kinds[kind];
  let span = f32(256u * n);
  let cols = i32(grass.size.x);
  let rows = i32(grass.size.y);
  let tall = k.base.w * (1.0 + k.tip.w);
  let a = i % n;
  let b = i / n;
  let key = bladeKey(c.x, c.y, kind, a, b);
  let h = grassHash(key);
  // jittered to a 256th of its square, so which cell it lands in is integer arithmetic, as grass.ts has it
  let qa = a * 256u + (h & 255u);
  let qb = b * 256u + ((h >> 8u) & 255u);
  let gx = c.x * ${CHUNK} + i32((qa * ${CHUNK}u) / (256u * n));
  let gy = c.y * ${CHUNK} + i32((qb * ${CHUNK}u) / (256u * n));
  var grows = -1;
  var z = 0.0;
  if (gx >= 0 && gy >= 0 && gx < cols && gy < rows) {
    grows = i32(textureLoad(mask, vec2i(gx, gy), 0).r) - 1;
    z = textureLoad(heights, vec2i(gx, gy), 0).r;
  } else if (grass.outsideKind >= 0.0) {
    grows = i32(grass.outsideKind);
    z = grass.outsideHeight;
  }
  if (grows != i32(kind)) { return none; }
  let x = (f32(c.x) + f32(qa) / span) * grass.chunkSize + grass.origin.x;
  let y = (f32(c.y) + f32(qb) / span) * grass.chunkSize + grass.origin.y;
  let root = vec3f(x, y, z);
  let id = (key & ~7u) | kind;
  let d = distance(root, grass.eye);
  if (grassUnit(grassHash(id + 1u)) >= keepAt(d) * (1.0 + BAND)) { return none; }
  // in view: a sphere round the blade, as tall as it may be, bent any way
  let centre = root + vec3f(0.0, 0.0, tall * 0.5);
  for (var p = 0; p < 6; p++) {
    if (dot(grass.planes[p].xyz, centre) + grass.planes[p].w < -tall) { return none; }
  }
  let entry = vec4u(bitcast<u32>(x), bitcast<u32>(y), bitcast<u32>(z), id);
  // one triangle past the middle distance, the change dithered by the blade so it draws no line across the field
  if (d > grass.mid * (0.95 + 0.1 * grassUnit(grassHash(id + 5u)))) { return Blade(2u, entry); }
  return Blade(1u, entry);
}

var<workgroup> tallied: array<atomic<u32>, 2>;

@compute @workgroup_size(64) fn tally(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) t: u32) {
  if (t == 0u) { atomicStore(&tallied[0], 0u); atomicStore(&tallied[1], 0u); }
  workgroupBarrier();
  let c = chunks[wg.x];
  let n = u32(c.w);
  for (var i = t; i < n * n; i += 64u) {
    let side = bladeAt(c, i).side;
    if (side != 0u) { atomicAdd(&tallied[side - 1u], 1u); }
  }
  workgroupBarrier();
  if (t == 0u) { groups[wg.x] = vec4u(atomicLoad(&tallied[0]), atomicLoad(&tallied[1]), 0u, 0u); }
}

var<workgroup> sums: array<vec2u, 256>;

@compute @workgroup_size(256) fn scan(@builtin(local_invocation_index) t: u32) {
  // each thread a run of the chunk entries, summed, then the runs' sums scanned across the workgroup
  let n = atomicLoad(&counts[9]);
  let per = (n + 255u) / 256u;
  let start = min(t * per, n);
  let end = min(start + per, n);
  var own = vec2u(0u);
  for (var g = start; g < end; g++) { own += groups[g].xy; }
  sums[t] = own;
  workgroupBarrier();
  for (var o = 1u; o < 256u; o *= 2u) {
    var v = sums[t];
    if (t >= o) { v += sums[t - o]; }
    workgroupBarrier();
    sums[t] = v;
    workgroupBarrier();
  }
  var base = vec2u(0u);
  if (t > 0u) { base = sums[t - 1u]; }
  for (var g = start; g < end; g++) {
    let e = groups[g];
    groups[g] = vec4u(e.x, e.y, base.x, base.y);
    base += e.xy;
  }
  if (t == 255u) {
    // the near first, then as many far as there is room for: in the chunks' order, so the same blades every frame
    let near = min(sums[255].x, grass.capacity);
    let far = min(sums[255].y, grass.capacity - near);
    atomicStore(&counts[1], near);
    atomicStore(&counts[5], far);
    atomicStore(&counts[8], near + far);
  }
}

var<workgroup> chunkSide: u32;
var<workgroup> marks: array<u32, 64>;

@compute @workgroup_size(64) fn grow(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) t: u32) {
  let c = chunks[wg.x];
  if (t == 0u) { chunkSide = u32(c.w); }
  // the same for every thread, so the rounds and their barriers are too
  let n = workgroupUniformLoad(&chunkSide);
  let g = groups[wg.x];
  let nearRoom = atomicLoad(&counts[1]);
  let farRoom = atomicLoad(&counts[5]);
  var nearAt = g.z;
  var farAt = g.w;
  let rounds = (n * n + 63u) / 64u;
  for (var r = 0u; r < rounds; r++) {
    let i = r * 64u + t;
    var b = Blade(0u, vec4u(0u));
    if (i < n * n) { b = bladeAt(c, i); }
    // near counted in the low half of a word and far in the high, scanned across the round in six steps
    let own = select(0u, 1u, b.side == 1u) | select(0u, 65536u, b.side == 2u);
    marks[t] = own;
    workgroupBarrier();
    for (var o = 1u; o < 64u; o *= 2u) {
      var v = marks[t];
      if (t >= o) { v += marks[t - o]; }
      workgroupBarrier();
      marks[t] = v;
      workgroupBarrier();
    }
    let before = marks[t] - own;
    let all = marks[63];
    workgroupBarrier();
    let nearBefore = before & 65535u;
    let farBefore = before >> 16u;
    let nearAll = all & 65535u;
    let farAll = all >> 16u;
    if (b.side == 1u && nearAt + nearBefore < nearRoom) { blades[nearAt + nearBefore] = b.entry; }
    if (b.side == 2u && farAt + farBefore < farRoom) { blades[grass.capacity - 1u - (farAt + farBefore)] = b.entry; }
    nearAt += nearAll;
    farAt += farAll;
  }
}
`;

/**
 * A blade's vertex stage: built from its entry in the list, its kind and
 * its hash, bent from its root as an arc of its own length, and handed to
 * the scene's fragment stage as any surface is. FAR draws the far list,
 * which fills from the top of the buffer down, as one triangle.
 */
export const GRASS_VERTEX = GRASS_COMMON + /* wgsl */ `
override FAR: bool = false;
@group(1) @binding(0) var<uniform> grass: Grass;
@group(1) @binding(1) var<uniform> kinds: array<Kind, ${MAX_KINDS}>;
@group(1) @binding(2) var<storage, read> blades: array<vec4u>;
// what the blade is drawn through: the camera's matrix, or the sun's for its shadow
@group(1) @binding(3) var<uniform> through: mat4x4f;
// where the game has pressed it: when, how deep, and which way it lies, a texel each; see Trample in grass.ts
@group(1) @binding(4) var trample: texture_2d<f32>;

// The near blade: three rows and a tip, each row narrower, as fifteen corners of five triangles.
const NEAR_U = array<f32, 15>(0.0, 0.0, 0.4, 0.0, 0.4, 0.4, 0.4, 0.4, 0.75, 0.4, 0.75, 0.75, 0.75, 0.75, 1.0);
const NEAR_ACROSS = array<f32, 15>(-0.5, 0.5, 0.4, -0.5, 0.4, -0.4, -0.4, 0.4, 0.25, -0.4, 0.25, -0.25, -0.25, 0.25, 0.0);
const FAR_U = array<f32, 3>(0.0, 0.0, 1.0);
const FAR_ACROSS = array<f32, 3>(-0.5, 0.5, 0.0);

/** Value noise over the ground, nought to one, as noise2 in grass.ts: patches of grass, and the gusts. */
fn groundNoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = p - i;
  let s = f * f * (3.0 - 2.0 * f);
  let ix = bitcast<u32>(i32(i.x));
  let iy = bitcast<u32>(i32(i.y));
  let a = grassUnit(grassHash(grassHash(ix) + iy));
  let b = grassUnit(grassHash(grassHash(ix + 1u) + iy));
  let c = grassUnit(grassHash(grassHash(ix) + iy + 1u));
  let d = grassUnit(grassHash(grassHash(ix + 1u) + iy + 1u));
  return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

/**
 * How far the wind bends a blade of the give it has, rooted at p, in radians, as
 * bend() in grass.ts: the gust there, carried downwind by the game's time,
 * and a flutter at the blade's own phase. wind is its direction, strength
 * and gust size; gust.xy its gusts' speed and the time.
 */
fn windBend(p: vec2f, give: f32, phase: f32) -> f32 {
  let s = give * grass.wind.z;
  let dir = grass.wind.xy;
  let u = (dot(p, dir) - grass.gust.x * grass.gust.y) / grass.wind.w;
  let v = dot(p, vec2f(-dir.y, dir.x)) / grass.wind.w;
  let g = 0.65 * groundNoise(vec2f(u, v)) + 0.35 * groundNoise(vec2f(2.0 * u + 5.2, 2.0 * v + 1.3));
  return s * (0.25 + 0.75 * g) + 0.1 * s * sin(6.2831853 * (3.0 * grass.gust.y + phase));
}

@vertex fn vsMain(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VsOut {
  var slot = ii;
  if (FAR) { slot = grass.capacity - 1u - ii; }
  let e = blades[slot];
  let root = vec3f(bitcast<f32>(e.x), bitcast<f32>(e.y), bitcast<f32>(e.z));
  let id = e.w;
  let k = kinds[id & 7u];
  let d = max(distance(root, grass.eye), 1e-4);
  let kept = keepAt(d);
  // shrunk to nothing over the band past the kept ranks, so it sinks rather than blinks out; see shrink() and widen()
  let s = clamp((kept * (1.0 + BAND) - grassUnit(grassHash(id + 1u))) / BAND, 0.0, 1.0);
  let height = k.base.w * (1.0 + k.tip.w * (grassUnit(grassHash(id + 2u)) * 2.0 - 1.0)) * s;
  // at least a pixel wide wherever it stands, or a short blade far off shimmers in and out of the pixels
  let width = max(k.shape.x * min(3.0, inverseSqrt(max(kept, 1.0 / 9.0))), d * grass.pixel);
  let yaw = grassUnit(grassHash(id + 3u)) * 6.2831853;
  let side = vec2f(cos(yaw), sin(yaw));
  let facing = vec2f(-side.y, side.x);

  // at rest it leans its own way; mown, each stripe leans the one way and the next the other, and is shaded by it
  var lean = facing * k.shape.w * 1.5707963;
  var shade = 1.0;
  if (k.motion.y > 0.0) {
    let along = vec2f(cos(k.motion.z), sin(k.motion.z));
    let band = floor((dot(root.xy, vec2f(-along.y, along.x)) + k.motion.w) / k.motion.y);
    let odd = band - 2.0 * floor(band * 0.5);
    lean = along * (odd * 2.0 - 1.0) * k.shape.w * 1.5707963;
    shade = 1.0 + (odd - 0.5) * k.extra.x;
  }
  // the wind on top, downwind; nothing when it is still, which is also how the rung that gives it up is told
  var bent = lean;
  if (grass.wind.z > 0.0) {
    bent += grass.wind.xy * windBend(root.xy, k.motion.x, grassUnit(grassHash(id + 6u)));
  }
  // pressed: laid toward the way it was pressed, as flat as it is deep, and darker; the depth worked out from how long ago,
  // so it stands again by itself, and exactly as it was once the recovery is over
  var pressed = 0.0;
  if (grass.trample.w > 0.5) {
    let t = vec2i(floor((root.xy - grass.trample.xy) / grass.trample.z));
    if (all(t >= vec2i(0)) && t.x < i32(grass.trampleSize.x) && t.y < i32(grass.trampleSize.y)) {
      let p = textureLoad(trample, t, 0);
      let age = grass.gust.y - p.x;
      if (p.y > 0.0 && age >= 0.0) {
        pressed = p.y * (1.0 - smoothstep(0.0, grass.gust.w, age));
        bent = mix(bent, p.zw * MAX_BEND, pressed);
      }
    }
  }
  let theta = min(length(bent), MAX_BEND);
  let dir = select(facing, bent / max(length(bent), 1e-6), length(bent) > 1e-6);

  var u: f32;
  var across: f32;
  if (FAR) { u = FAR_U[vi]; across = FAR_ACROSS[vi]; } else { u = NEAR_U[vi]; across = NEAR_ACROSS[vi]; }
  // an arc of the blade's length, turning theta from root to tip: it bends and never stretches
  let up = select(sin(theta * u) / theta, u, theta < 1e-3) * height;
  let reach = select((1.0 - cos(theta * u)) / theta, 0.0, theta < 1e-3) * height;
  let world = root + vec3f(dir * reach + side * across * width, up);
  let tangent = vec3f(dir * sin(theta * u), cos(theta * u));
  var n = normalize(cross(vec3f(side, 0.0), tangent));
  if (dot(n, grass.eye - world) < 0.0) { n = -n; }
  // pulled toward up, so a field shades as one surface in broad bands and not as noise
  n = normalize(mix(n, vec3f(0.0, 0.0, 1.0), 0.6));

  let vary = 1.0 + k.shape.y * (grassUnit(grassHash(id + 4u)) * 2.0 - 1.0);
  let patchy = 1.0 + k.shape.y * (groundNoise(root.xy / 3.0) * 2.0 - 1.0);
  var o: VsOut;
  o.pos = through * vec4f(world, 1.0);
  o.world = world;
  o.normal = n;
  o.albedo = mix(k.base.rgb, k.tip.rgb, pow(u, 0.7)) * vary * patchy * shade * mix(1.0, grass.gust.z, pressed);
  o.roughness = k.shape.z;
  o.local = vec3f(0.0);
  o.pattern = vec4f(0.0);
  o.second = vec3f(0.0);
  return o;
}
`;

/** The scene variants a blade is drawn through: a group's, without the patterns, and always matte. */
type GrassVariant = Required<Omit<SceneVariant, 'patterned' | 'matte' | 'flowing' | 'textured' | 'carded' | 'coverage' | 'painted' | 'mirrored'>>;

function variantKey(v: GrassVariant, far: boolean, samples = 1) {
  return `${v.cullLights ? 'c' : 'n'}${v.points ? 'p' : 's'}${v.shadows ? 'S' : 'f'}${v.toon ? 't' : 'r'}${far ? 'F' : 'N'}${samples > 1 ? `x${samples}` : ''}`;
}

/** Every build of the blades' shader the ladder can step to. */
const GRASS_VARIANTS: GrassVariant[] = [];
for (const toon of [false, true])
  for (const shadows of [true, false])
    for (const points of [true, false])
      for (const cullLights of [true, false]) GRASS_VARIANTS.push({ cullLights, points, shadows, toon });

/** The buffers and textures of one field, made when it is set and destroyed when it is not. */
interface Resources {
  field: GrassField;
  options: GrassOptions;
  capacity: number;
  chunks: ReturnType<typeof chunkKinds>;
  uniform: GPUBuffer;
  kinds: GPUBuffer;
  chunkBuffer: GPUBuffer;
  mask: GPUTexture;
  heights: GPUTexture;
  blades: GPUBuffer;
  counts: GPUBuffer;
  /** Each chunk entry's tally and where its run starts in the list. */
  groups: GPUBuffer;
  camera: GPUBuffer;
  /** Where the game may press, and its texture: a texel of nothing when there is no trample, since the binding must be filled. */
  pressing: Trample | null;
  pressed: GPUTexture;
  grow: GPUBindGroup;
  draw: GPUBindGroup;
  shadow: GPUBindGroup | null;
}

export class GrassPass {
  /** Resolves when every pipeline has compiled; nothing is drawn before. */
  readonly ready: Promise<void>;
  private compiled = false;
  private growLayout: GPUBindGroupLayout;
  private drawLayout: GPUBindGroupLayout;
  private emptyLayout: GPUBindGroupLayout;
  private empty: GPUBindGroup;
  private growPipelines = {} as Record<'tally' | 'scan' | 'grow', GPUComputePipeline>;
  private pipelines = new Map<string, GPURenderPipeline>();
  /** A blade's draw pipeline for a build, near or far, at a count of samples a pixel: kept to make them again at four. */
  private drawPipeline: (v: GrassVariant, far: boolean, samples: number) => GPURenderPipelineDescriptor;
  private msaaBuild: Promise<void> | null = null;
  /** Whether the blades can be drawn into a scene of four samples a pixel. */
  multisampled = false;
  private shadowPipelines: GPURenderPipeline[] = [];
  private res: Resources | null = null;
  private uniformData = new Float32Array(GRASS_FLOATS);
  private chunkData = new Int32Array(MAX_CHUNKS * 4);
  /** The counters as they start a frame, with how many chunk entries it has in the tenth word, for the scan. */
  private countsReset = COUNTS_RESET.slice();
  private planes = new Float32Array(24);
  /** Whether this frame grew any blades, and so whether there is anything to draw. */
  private grown = false;

  constructor(
    private ctx: Gpu,
    sceneLayout: GPUBindGroupLayout,
    colourFormat: GPUTextureFormat,
    depthFormat: GPUTextureFormat,
    shadowFormat: GPUTextureFormat,
  ) {
    const { device } = ctx;
    this.growLayout = device.createBindGroupLayout({
      label: 'grass grow',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'uint' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    this.drawLayout = device.createBindGroupLayout({
      label: 'grass draw',
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
        { binding: 4, visibility: GPUShaderStage.VERTEX, texture: { sampleType: 'unfilterable-float' } },
      ],
    });
    this.emptyLayout = device.createBindGroupLayout({ label: 'grass nothing', entries: [] });
    this.empty = device.createBindGroup({ label: 'grass nothing', layout: this.emptyLayout, entries: [] });

    const waits: Promise<unknown>[] = [];
    const growModule = shader(device, GROW_WGSL, 'grass grow');
    const growLayout = device.createPipelineLayout({ bindGroupLayouts: [this.growLayout] });
    for (const step of ['tally', 'scan', 'grow'] as const)
      waits.push(device.createComputePipelineAsync({
        label: `grass ${step}`, layout: growLayout, compute: { module: growModule, entryPoint: step },
      }).then((p) => { this.growPipelines[step] = p; }));

    // every build the ladder can step to, near and far, compiled up front as the scene's are
    const modules = new Map<string, GPUShaderModule>();
    this.drawPipeline = (v, far, samples) => {
      const module = modules.get(variantKey(v, false))!;
      return {
        label: `grass ${variantKey(v, far, samples)}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [sceneLayout, this.drawLayout] }),
        vertex: { module, entryPoint: 'vsMain', constants: { FAR: far ? 1 : 0 } },
        fragment: { module, entryPoint: 'fsMain', targets: [{ format: colourFormat }] },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: depthFormat, depthWriteEnabled: true, depthCompare: 'less' },
        multisample: { count: samples },
      };
    };
    for (const v of GRASS_VARIANTS) {
      modules.set(variantKey(v, false), shader(device, sceneWith(GRASS_VERTEX, { ...v, patterned: false, matte: true }), `grass ${variantKey(v, false)}`));
      for (const far of [false, true])
        waits.push(device.createRenderPipelineAsync(this.drawPipeline(v, far, 1)).then((p) => { this.pipelines.set(variantKey(v, far), p); }));
    }
    // into the sun's map, when a game asks the blades to cast: the vertex stage alone, biased as the groups' are
    const depthModule = shader(device, sceneWith(GRASS_VERTEX, { shadows: false }), 'grass shadow');
    for (const far of [false, true])
      waits.push(device.createRenderPipelineAsync({
        label: `grass shadow ${far ? 'far' : 'near'}`,
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.emptyLayout, this.drawLayout] }),
        vertex: { module: depthModule, entryPoint: 'vsMain', constants: { FAR: far ? 1 : 0 } },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: shadowFormat, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 2 },
      }).then((p) => { this.shadowPipelines[far ? 1 : 0] = p; }));
    this.ready = Promise.all(waits).then(() => { this.compiled = true; });
  }

  /** Whether there is a field, compiled and set, to draw. */
  get live(): boolean {
    return this.compiled && !!this.res;
  }

  /** Whether the set field's blades cast into the sun's map. */
  get casts(): boolean {
    return !!this.res?.options.shadows;
  }

  /**
   * The field to grow, replacing any other; its buffers are made again.
   * `sunPass` is the buffer holding the sun's matrix, for the blades'
   * shadow. Checked already, by the renderer.
   */
  setField(field: GrassField, options: GrassOptions, sunPass: GPUBuffer) {
    this.clear();
    const { device } = this.ctx;
    const capacity = options.capacity ?? CAPACITY;
    const uniform = device.createBuffer({ label: 'grass', size: GRASS_FLOATS * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const kinds = device.createBuffer({ label: 'grass kinds', size: MAX_KINDS * 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(kinds, 0, kindsUniform(field.kinds) as Float32Array<ArrayBuffer>);
    const chunkBuffer = emptyBuffer(device, MAX_CHUNKS * 16, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST, 'grass chunks');
    const mask = device.createTexture({ label: 'grass mask', size: [field.cols, field.rows], format: 'r8uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: mask }, field.mask as Uint8Array<ArrayBuffer>, { bytesPerRow: field.cols }, [field.cols, field.rows]);
    const heights = device.createTexture({ label: 'grass heights', size: [field.cols, field.rows], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: heights }, field.heights as Float32Array<ArrayBuffer>, { bytesPerRow: field.cols * 4 }, [field.cols, field.rows]);
    const blades = emptyBuffer(device, capacity * BLADE_BYTES, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC, 'grass blades');
    const counts = device.createBuffer({ label: 'grass counts', size: COUNTS_WORDS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC });
    device.queue.writeBuffer(counts, 0, COUNTS_RESET);
    const camera = device.createBuffer({ label: 'grass camera', size: 64, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const groups = emptyBuffer(device, MAX_CHUNKS * GROUP_BYTES, GPUBufferUsage.STORAGE, 'grass groups');
    const pressing = options.trample ? new Trample(options.trample) : null;
    const pressed = device.createTexture({
      label: 'grass trample', size: pressing ? [pressing.rect.cols, pressing.rect.rows] : [1, 1],
      format: 'rgba32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const grow = device.createBindGroup({
      label: 'grass grow', layout: this.growLayout,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: { buffer: kinds } },
        { binding: 2, resource: { buffer: chunkBuffer } },
        { binding: 3, resource: mask.createView() },
        { binding: 4, resource: heights.createView() },
        { binding: 5, resource: { buffer: blades } },
        { binding: 6, resource: { buffer: counts } },
        { binding: 7, resource: { buffer: groups } },
      ],
    });
    const drawWith = (through: GPUBuffer, label: string) => device.createBindGroup({
      label, layout: this.drawLayout,
      entries: [
        { binding: 0, resource: { buffer: uniform } },
        { binding: 1, resource: { buffer: kinds } },
        { binding: 2, resource: { buffer: blades } },
        { binding: 3, resource: { buffer: through, size: 64 } },
        { binding: 4, resource: pressed.createView() },
      ],
    });
    this.res = {
      field, options, capacity, chunks: chunkKinds(field),
      uniform, kinds, chunkBuffer, mask, heights, blades, counts, groups, camera, pressing, pressed,
      grow, draw: drawWith(camera, 'grass draw'), shadow: options.shadows ? drawWith(sunPass, 'grass shadow') : null,
    };
  }

  /** No field: everything it made is destroyed. The pipelines stay, for the next. */
  clear() {
    const r = this.res;
    if (!r) return;
    for (const b of [r.uniform, r.kinds, r.chunkBuffer, r.blades, r.counts, r.groups, r.camera]) b.destroy();
    for (const t of [r.mask, r.heights, r.pressed]) t.destroy();
    this.res = null;
    this.grown = false;
  }

  /**
   * This frame's blades grown into the list: the chunks in view picked on
   * the CPU, the uniform written, the counters set back, and the growth
   * dispatched into `encoder`. Whether there is anything to draw.
   */
  grow(encoder: GPUCommandEncoder, camera: Camera, viewportHeight: number, density: number, wind: Wind, time: number, trample = true): boolean {
    const r = this.res;
    this.grown = false;
    if (!r || !this.compiled || density <= 0) return false;
    const { device } = this.ctx;
    frustumPlanes(camera.viewProjection, this.planes);
    const pixel = (2 * Math.tan((camera.fov * Math.PI) / 360)) / Math.max(1, viewportHeight);
    const far = grassUniform(this.uniformData, r.field, r.options, { eye: camera.position, planes: this.planes, pixel, density, wind, time, trample }, r.capacity)[11];
    const n = visibleChunks(r.field, r.chunks, this.planes, camera.position, far, this.chunkData);
    device.queue.writeBuffer(r.uniform, 0, this.uniformData);
    this.countsReset[9] = n;
    device.queue.writeBuffer(r.counts, 0, this.countsReset);
    device.queue.writeBuffer(r.camera, 0, camera.viewProjection as Float32Array<ArrayBuffer>);
    // what the game pressed since the last frame, as one rectangle of the trample
    const d = r.pressing?.take();
    if (r.pressing && d) {
      const cols = r.pressing.rect.cols;
      device.queue.writeTexture(
        { texture: r.pressed, origin: [d.x0, d.y0] }, r.pressing.data as Float32Array<ArrayBuffer>,
        { offset: (d.y0 * cols + d.x0) * 16, bytesPerRow: cols * 16 }, [d.x1 - d.x0, d.y1 - d.y0],
      );
    }
    if (n) {
      device.queue.writeBuffer(r.chunkBuffer, 0, this.chunkData, 0, n * 4);
      const pass = encoder.beginComputePass({ label: 'grass grow' });
      pass.setBindGroup(0, r.grow);
      pass.setPipeline(this.growPipelines.tally);
      pass.dispatchWorkgroups(n);
      pass.setPipeline(this.growPipelines.scan);
      pass.dispatchWorkgroups(1);
      pass.setPipeline(this.growPipelines.grow);
      pass.dispatchWorkgroups(n);
      pass.end();
    }
    this.grown = n > 0;
    return this.grown;
  }

  /**
   * Every build's draw pipelines at `samples` a pixel, for a scene drawn with
   * that many: made the first time the renderer asks, which is when a look
   * first asks for four, and resolving when they are in. One count besides
   * one is kept: the renderer's four.
   */
  multisample(samples: number): Promise<void> {
    const { device } = this.ctx;
    this.msaaBuild ??= Promise.all(GRASS_VARIANTS.flatMap((v) => [false, true].map((far) =>
      device.createRenderPipelineAsync(this.drawPipeline(v, far, samples)).then((p) => { this.pipelines.set(variantKey(v, far, samples), p); }),
    ))).then(() => { this.multisampled = true; });
    return this.msaaBuild;
  }

  /** The grown blades into the scene pass, lit through `scene`, the scene's own bind group, in the build the ladder is on, at the pass's samples a pixel. */
  draw(pass: GPURenderPassEncoder, scene: GPUBindGroup, variant: SceneVariant, samples = 1) {
    const r = this.res;
    if (!r || !this.grown) return;
    const v: GrassVariant = { cullLights: variant.cullLights !== false, points: variant.points !== false, shadows: variant.shadows !== false, toon: !!variant.toon };
    pass.setBindGroup(0, scene);
    pass.setBindGroup(1, r.draw);
    for (const far of [false, true]) {
      const p = this.pipelines.get(variantKey(v, far, samples));
      if (!p) continue;
      pass.setPipeline(p);
      pass.drawIndirect(r.counts, far ? 16 : 0);
    }
  }

  /** The grown blades into the sun's map, when they cast. */
  drawShadow(pass: GPURenderPassEncoder) {
    const r = this.res;
    if (!r || !this.grown || !r.shadow) return;
    pass.setBindGroup(0, this.empty);
    pass.setBindGroup(1, r.shadow);
    for (const far of [false, true]) {
      pass.setPipeline(this.shadowPipelines[far ? 1 : 0]);
      pass.drawIndirect(r.counts, far ? 16 : 0);
    }
  }

  /** Press the grass down in a disc at (x, y), lying toward (dx, dy), at `time`. False where there is no trample, or off it. */
  press(x: number, y: number, radius: number, dx: number, dy: number, time: number): boolean {
    return this.res?.pressing?.press(x, y, radius, dx, dy, time) ?? false;
  }

  /** Nothing pressed anywhere, for a new hole. */
  clearPresses() {
    this.res?.pressing?.clear();
  }

  /** How many blades the last frame drew, near and far: read back, for a test or a gate. */
  async drawn(): Promise<{ near: number; far: number }> {
    const c = await this.read('counts');
    return c ? { near: c[1], far: c[5] } : { near: 0, far: 0 };
  }

  /** The blades the last frame drew, near and far, each where its root is and its id: read back, for a test. */
  async blades(): Promise<{ near: { x: number; y: number; z: number; id: number }[]; far: { x: number; y: number; z: number; id: number }[] }> {
    const r = this.res;
    const c = await this.read('counts');
    const b = await this.read('blades');
    if (!r || !c || !b) return { near: [], far: [] };
    const f = new Float32Array(b.buffer);
    const at = (i: number) => ({ x: f[i * 4], y: f[i * 4 + 1], z: f[i * 4 + 2], id: b[i * 4 + 3] });
    return {
      near: Array.from({ length: c[1] }, (_, i) => at(i)),
      far: Array.from({ length: c[5] }, (_, i) => at(r.capacity - 1 - i)),
    };
  }

  private async read(which: 'counts' | 'blades'): Promise<Uint32Array | null> {
    const r = this.res;
    if (!r) return null;
    const { device } = this.ctx;
    const src = which === 'counts' ? r.counts : r.blades;
    const out = device.createBuffer({ size: src.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    const enc = device.createCommandEncoder();
    enc.copyBufferToBuffer(src, 0, out, 0, src.size);
    device.queue.submit([enc.finish()]);
    await out.mapAsync(GPUMapMode.READ);
    const data = new Uint32Array(out.getMappedRange().slice(0));
    out.unmap();
    out.destroy();
    return data;
  }

  dispose() {
    this.clear();
  }
}
