/**
 * The focus: a lens's depth of field laid on the frame, so what is nearer or further than the plane in focus is
 * blurred by how far off it it lies, and what is on it stays sharp. A camera game's viewfinder asked for it (Snappy's
 * photo mode), to show what a picture taken now would have in focus.
 *
 * This is the pass without its picture: the record a game hands over (`Focus`, as `Post.focus`), when it is asked for
 * at all, the circle of confusion from a depth, the taps of the gather and the packing the passes read, with the WGSL
 * built from the same constants. The passes are in `shaders.ts` and `renderer.ts`.
 *
 * The circle is a thin lens's. A lens focused at D blurs a point at d by a circle in proportion to |d - D| / d: the
 * far side grows toward a limit as it goes out of sight, the near side without one, and a point at half the distance
 * is exactly as blurred as one at infinity. Here that share is multiplied by the strength and held at one, and one is
 * `FOCUS_REACH` of the frame's height: the largest blur there is, at any size of frame. The band is a depth either
 * side of D that is all in focus, as a lens stopped down has; the share is taken past its edge, so the blur starts
 * from nothing at the band and does not step.
 */
import { viewDepth } from './fog';

/** What a game asks the focus for. Lengths are the world's own units, as the camera's near and far are. */
export interface Focus {
  /** How far from the camera the plane in focus is, along the view: a view depth, as the depth buffer holds. */
  distance: number;
  /** A depth around the plane that is all in focus: half of it nearer, half further. Nought for a plane alone. */
  band: number;
  /**
   * How hard what is off the band blurs: the share of the largest blur that a lens gives a point out of sight, which
   * is the same as it gives a point at half the distance. Nought is none, and no pass runs; one blurs the far
   * distance as much as the pass can; more reaches the largest blur nearer the plane.
   */
  strength: number;
}

/** The largest circle of confusion, as a share of the frame's height: its radius. Twenty pixels at 800. */
export const FOCUS_REACH = 0.025;
/** The gather's taps: over the pixel's own circle for its own blur, and over the near field's reach for what is spread over it from in front. */
export const FOCUS_TAPS = 24;
/** The floats of the focus's uniform. */
export const FOCUS_FLOATS = 12;

/** Whether a focus is asked for: a record whose numbers are all numbers, with a distance and a strength over nought. */
export function focusAsked(f: Focus | null | undefined): f is Focus {
  if (!f) return false;
  const { distance, band, strength } = f;
  return Number.isFinite(distance) && Number.isFinite(band) && Number.isFinite(strength) && distance > 0 && strength > 0;
}

/** The largest circle's radius in pixels of the half-size frame the gather works in, for a frame `height` high. */
export const focusRadius = (height: number) => (FOCUS_REACH * height) / 2;

/**
 * The circle of confusion at view depth `d`, signed: negative nearer than the focus, positive further, nought in the
 * band, and never past `radius` either way. Its sign and size together keep the depth's order, which the gather uses
 * to tell what is in front of a pixel from what is behind it without reading the depth again.
 */
export function circleOfConfusion(d: number, f: Focus, radius: number): number {
  const off = d - f.distance;
  const past = Math.max(Math.abs(off) - Math.max(0, f.band) / 2, 0);
  if (past === 0 || !(f.strength > 0)) return 0;
  const share = Math.min((f.strength * past) / Math.max(d, 1e-6), 1);
  return Math.sign(off) * share * radius;
}

/**
 * `n` taps spread evenly over the unit disc, by the golden angle (Vogel's): the k-th at a radius of the square root
 * of (k + 0.5) / n, so each holds an equal share of the area and none sits at the middle, which the pixel itself is.
 */
export function focusTaps(n: number): [number, number][] {
  const golden = Math.PI * (3 - Math.sqrt(5));
  const out: [number, number][] = [];
  for (let k = 0; k < n; k++) {
    const r = Math.sqrt((k + 0.5) / n);
    out.push([r * Math.cos(k * golden), r * Math.sin(k * golden)]);
  }
  return out;
}

/**
 * The uniform: the distance, half the band, the strength, the largest radius in half-size pixels, the camera's near
 * and far, the frame's texel and the half-size frame's texel. The half size is rounded up, as its textures are.
 */
export function packFocus(out: Float32Array, f: Focus, near: number, far: number, width: number, height: number): Float32Array {
  const hw = Math.max(1, Math.ceil(width / 2)), hh = Math.max(1, Math.ceil(height / 2));
  out[0] = f.distance;
  out[1] = Math.max(0, f.band) / 2;
  out[2] = Math.max(0, f.strength);
  out[3] = focusRadius(height);
  out[4] = near;
  out[5] = far;
  out[6] = 1 / width;
  out[7] = 1 / height;
  out[8] = 1 / hw;
  out[9] = 1 / hh;
  out[10] = 0;
  out[11] = 0;
  return out;
}

/** The view depth the depth buffer's `z` stands for: `viewDepth` in fog.ts, which the WGSL below says again. */
export const focusDepth = (z: number, near: number, far: number) => viewDepth(z, near, far);

const taps = (name: string, n: number) =>
  `const ${name} = array<vec2f, ${n}>(\n${focusTaps(n).map(([x, y]) => `  vec2f(${x.toFixed(6)}, ${y.toFixed(6)})`).join(',\n')}\n);`;

/** The uniform's struct, the view depth, the circle of confusion and the taps, as WGSL from the same constants. */
export const FOCUS_WGSL = `
struct Focus { distance: f32, halfBand: f32, strength: f32, radius: f32, near: f32, far: f32, texelX: f32, texelY: f32, halfX: f32, halfY: f32, _p0: f32, _p1: f32 };
fn focusDepth(z: f32) -> f32 {
  return focus.near / max(1.0 + z * (focus.near - focus.far) / focus.far, 1e-6);
}
fn coc(d: f32) -> f32 {
  let off = d - focus.distance;
  let past = max(abs(off) - focus.halfBand, 0.0);
  let share = min(focus.strength * past / max(d, 1e-6), 1.0);
  return sign(off) * share * focus.radius;
}
const FOCUS_TAPS: i32 = ${FOCUS_TAPS};
${taps('OWN_TAPS', FOCUS_TAPS)}
`;
