/**
 * What a pass can see of a group drawn in spans, held without a device. The box test is checked against a brute force
 * written here from the clip space alone, in the 32-bit floats a GPU works in: a point the GPU would draw is never in a
 * box the test leaves out, at the camera's matrix, a spot's and the sun's, narrow and wide, in millimetres and in tenths
 * of a metre. Joining neighbours into runs, and each refusal of a bad list, are held beside it.
 */
import { describe, expect, it } from 'vitest';
import { Camera } from '../../gpu/camera';
import { boxInFrustum, boxInView, checkSpans, frustumPlanes, runsInView, viewPlanes, type GroupSpans, type Span } from '../frustum';
import { spotShadowMatrix, sunShadowMatrix, type Box } from '../shadows';
import { seeded } from '../../mesh/lowpoly';

const fr = Math.fround;
type V = [number, number, number];

/** Clip coordinate `i` of a point, every step rounded to 32 bits, as a vertex shader has it. */
const clip = (m: Float32Array, i: number, x: number, y: number, z: number) =>
  fr(fr(fr(fr(m[i] * x) + fr(m[4 + i] * y)) + fr(m[8 + i] * z)) + m[12 + i]);

/** Whether the GPU would keep the point: inside every side of the clip volume, depth nought to w. */
function drawn(m: Float32Array, p: V): boolean {
  const [x, y, z] = p.map(fr);
  const w = clip(m, 3, x, y, z);
  const cx = clip(m, 0, x, y, z), cy = clip(m, 1, x, y, z), cz = clip(m, 2, x, y, z);
  return cx >= -w && cx <= w && cy >= -w && cy <= w && cz >= 0 && cz <= w;
}

/** The six sides of the clip volume as planes in the world, inside where positive: [a, b, c, d], not normalised. */
function sides(m: Float32Array): number[][] {
  const row = (i: number) => [m[i], m[4 + i], m[8 + i], m[12 + i]];
  const w = row(3);
  const plus = (i: number, s: number) => row(i).map((v, k) => w[k] + s * v);
  return [plus(0, 1), plus(0, -1), plus(1, 1), plus(1, -1), row(2), plus(2, -1)];
}

const corners = (b: Box): V[] =>
  [0, 1, 2, 3, 4, 5, 6, 7].map((i) => [i & 1 ? b.max[0] : b.min[0], i & 2 ? b.max[1] : b.min[1], i & 4 ? b.max[2] : b.min[2]]);

/**
 * Whether the box is well outside one side of the volume: every corner past it by a hundred-thousandth of the numbers the
 * GPU adds to decide it, the sizes of the two rows' terms, which is a hundred and more of a float's roundings.
 */
function farOut(m: Float32Array, b: Box): boolean {
  const row = (i: number) => [m[i], m[4 + i], m[8 + i], m[12 + i]];
  return sides(m).some((p, side) => {
    const near = side === 4, other = row([0, 0, 1, 1, 2, 2][side]);
    const size = (c: V) => [c[0], c[1], c[2], 1].reduce((n, v, k) => n + (Math.abs(other[k]) + (near ? 0 : Math.abs(row(3)[k]))) * Math.abs(v), 0);
    return corners(b).every((c) => p[0] * c[0] + p[1] * c[1] + p[2] * c[2] + p[3] < -1e-5 * size(c));
  });
}

/** Seeded matrices of every kind a pass is drawn with, in a world `s` units to a tenth of a metre's one. */
function matrices(seed: number, s: number): { name: string; m: Float32Array; centre: V; size: number }[] {
  const rnd = seeded(seed);
  const centre: V = [(rnd() - 0.5) * 200 * s, (rnd() - 0.5) * 200 * s, (rnd() - 0.5) * 10 * s];
  const away = (d: number): V => {
    const a = rnd() * Math.PI * 2, t = 0.2 + rnd() * 1.1;
    return [centre[0] + Math.cos(a) * Math.sin(t) * d * s, centre[1] + Math.sin(a) * Math.sin(t) * d * s, centre[2] + Math.cos(t) * d * s];
  };
  const camera = (name: string, fov: number, aspect: number) => {
    const c = new Camera();
    c.fov = fov; c.aspect = aspect; c.near = 2 * s; c.far = 800 * s;
    c.target = centre;
    c.position = away(20 + rnd() * 100);
    c.update();
    return { name, m: Float32Array.from(c.viewProjection), centre, size: 80 * s };
  };
  const lamp = away(30 + rnd() * 60);
  const spot = new Float32Array(16);
  spotShadowMatrix(spot, lamp, [centre[0] - lamp[0], centre[1] - lamp[1], centre[2] - lamp[2]], 8 + rnd() * 45, 200 * s, 0.2 * s);
  const sun = new Float32Array(16);
  sunShadowMatrix(sun, [rnd() - 0.5, rnd() - 0.5, 0.3 + rnd()], {
    min: [centre[0] - 40 * s, centre[1] - 40 * s, centre[2] - 2 * s],
    max: [centre[0] + 40 * s, centre[1] + 40 * s, centre[2] + 20 * s],
  });
  return [camera('narrow', 12 + rnd() * 10, 0.45), camera('wide', 50 + rnd() * 30, 2.4), { name: 'spot', m: spot, centre, size: 80 * s }, { name: 'sun', m: sun, centre, size: 80 * s }];
}

/** A scale for millimetres (a hundred numbers to the other's one) and one for tenths of a metre. */
const SCALES = [['tenths of a metre', 1], ['millimetres', 100]] as const;

describe('the planes of a view, as the grass has always had them', () => {
  it('are the rows of the matrix added and taken away, normalised, to the bit', () => {
    for (let seed = 1; seed <= 40; seed++)
      for (const { m } of matrices(seed, seed % 2 ? 1 : 100)) {
        const want = new Float32Array(24);
        sides(m).forEach((p, i) => {
          const l = Math.hypot(p[0], p[1], p[2]) || 1;
          want.set([p[0] / l, p[1] / l, p[2] / l, p[3] / l], i * 4);
        });
        expect(frustumPlanes(m)).toEqual(want);
        // and read from the middle of a longer array, as the renderer's shadow matrices are
        const long = new Float32Array(48);
        long.set(m, 20);
        expect(frustumPlanes(long, new Float32Array(24), 20)).toEqual(want);
        // a span's planes are the same six, with the sizes of what made them after
        expect(viewPlanes(long, new Float32Array(48), 20).subarray(0, 24)).toEqual(want);
      }
  });

  it('leave a box out of the grass\'s test with no slack at all', () => {
    const planes = new Float32Array(24);
    planes.set([1, 0, 0, 0]);
    for (let i = 1; i < 6; i++) planes.set([0, 0, 1, 1e9], i * 4);
    expect(boxInFrustum(planes, -2, 0, 0, 0, 1, 1)).toBe(true);
    expect(boxInFrustum(planes, -2, 0, 0, -1e-9, 1, 1)).toBe(false);
  });
});

describe.each(SCALES)('the box test, in %s', (_, s) => {
  it('never leaves out a box holding a point the GPU would draw, and leaves out one well out of view', () => {
    const rnd = seeded(7 * s);
    let kept = 0, left = 0, missed = 0, slack = 0;
    for (let seed = 1; seed <= 40; seed++)
      for (const { m, centre, size } of matrices(seed, s)) {
        const planes = viewPlanes(m);
        for (let n = 0; n < 60; n++) {
          const half = [0, 1, 2].map(() => (0.01 + rnd() * rnd() * 0.3) * size);
          const at = centre.map((c) => c + (rnd() - 0.5) * size * 3);
          const box: Box = { min: at.map((c, k) => c - half[k]) as V, max: at.map((c, k) => c + half[k]) as V };
          let any = false;
          for (let i = 0; i <= 4 && !any; i++)
            for (let j = 0; j <= 4 && !any; j++)
              for (let k = 0; k <= 4 && !any; k++)
                any = drawn(m, [i, j, k].map((t, a) => box.min[a] + ((box.max[a] - box.min[a]) * t) / 4) as V);
          const seen = boxInView(planes, box);
          if (any && !seen) missed++;
          if (farOut(m, box) && seen) slack++;
          if (seen) kept++; else left++;
        }
      }
    expect(missed, 'boxes left out that hold a drawn point').toBe(0);
    expect(slack, 'boxes well outside one side and still kept').toBe(0);
    expect(kept).toBeGreaterThan(2000);
    expect(left).toBeGreaterThan(2000);
  });

  it('keeps a box whose only drawn point is a corner on the edge of the view, where the sums are a rounding apart', () => {
    const rnd = seeded(11 * s);
    let tried = 0, missed = 0;
    for (let seed = 1; seed <= 120; seed++)
      for (const { m, centre, size } of matrices(seed, s)) {
        const planes = viewPlanes(m);
        for (const side of sides(m)) {
          // a drawn point, and from it straight out through one side of the view to the last point still drawn
          let inside: V | null = null;
          for (let n = 0; n < 200 && !inside; n++) {
            const p = centre.map((c) => c + (rnd() - 0.5) * size) as V;
            if (drawn(m, p)) inside = p;
          }
          if (!inside) continue;
          const l = Math.hypot(side[0], side[1], side[2]);
          const out = [0, 1, 2].map((k) => -side[k] / l);
          let lo = 0, hi = size * 40;
          const along = (t: number) => inside.map((c, k) => fr(c + out[k] * t)) as V;
          if (drawn(m, along(hi))) continue;
          for (let i = 0; i < 60; i++) {
            const mid = (lo + hi) / 2;
            if (drawn(m, along(mid))) lo = mid; else hi = mid;
          }
          const corner = along(lo);
          const reach = [0, 1, 2].map(() => (0.01 + rnd() * 0.2) * size);
          const far = corner.map((c, k) => c + (out[k] >= 0 ? reach[k] : -reach[k]));
          const box: Box = { min: corner.map((c, k) => Math.min(c, far[k])) as V, max: corner.map((c, k) => Math.max(c, far[k])) as V };
          tried++;
          if (!boxInView(planes, box)) missed++;
        }
      }
    expect(tried).toBeGreaterThan(1000);
    expect(missed, `of ${tried} boxes touching the view at a corner`).toBe(0);
  });
});

/** A list of spans of these counts, each a box one unit wide at its own place along x. */
function spansOf(counts: number[], at: number[] = counts.map((_, i) => i)): Span[] {
  let first = 0;
  return counts.map((count, i) => {
    const s = { first, count, box: { min: [at[i], 0, 0] as V, max: [at[i] + 0.5, 1, 1] as V } };
    first += count;
    return s;
  });
}

/** Planes that see x from 0 to 10 and everything else. */
function slab(): Float32Array {
  const p = new Float32Array(48);
  p.set([1, 0, 0, 0, -1, 0, 0, 10]);
  for (let i = 2; i < 6; i++) p.set([0, 0, 1, 1e9], i * 4);
  return p;
}

describe('the runs a pass draws', () => {
  const runs = (list: Span[]) => {
    const out = new Int32Array(list.length * 2);
    const n = runsInView(list, slab(), out);
    return [...Array(n)].map((_, i) => [out[i * 2], out[i * 2 + 1]]);
  };

  it('join neighbours in view into one', () => {
    expect(runs(spansOf([3, 4, 5]))).toEqual([[0, 12]]);
  });

  it('are broken by a span out of view, and never join across it', () => {
    expect(runs(spansOf([3, 4, 5, 6], [1, 50, 2, 3]))).toEqual([[0, 3], [7, 11]]);
  });

  it('are none when nothing is in view, and start and end where the view does', () => {
    expect(runs(spansOf([3, 4], [50, 60]))).toEqual([]);
    expect(runs(spansOf([3, 4, 5, 6], [-5, 1, 2, 50]))).toEqual([[3, 9]]);
    expect(runs([])).toEqual([]);
  });
});

describe('a bad list of spans is refused by name', () => {
  const group = { triangles: 12, placements: 1, dynamic: false, sway: false, clear: false };
  const tri = (list: Span[]): GroupSpans => ({ of: 'triangles', list });
  const whole = tri(spansOf([4, 8]));

  it('is not refused when it covers the group once, in order', () => {
    expect(() => checkSpans(whole, group)).not.toThrow();
    expect(() => checkSpans({ of: 'placements', list: spansOf([2, 3]) }, { ...group, placements: 5 })).not.toThrow();
    expect(() => checkSpans({ of: 'placements', list: [] }, { ...group, placements: 0 })).not.toThrow();
  });

  it.each([
    ['on a dynamic group', whole, { ...group, dynamic: true }, /dynamic/],
    ['with sway', whole, { ...group, sway: true }, /sway/],
    ['with clear water', whole, { ...group, clear: true }, /clear water/],
    ['of triangles on more than one placement', whole, { ...group, placements: 2 }, /one placement/],
    ['of neither', { of: 'vertices', list: [] } as unknown as GroupSpans, group, /'triangles' or 'placements'/],
    ['with a gap', tri([spansOf([4, 8])[0], { ...spansOf([4, 8])[1], first: 5, count: 7 }]), group, /gap/],
    ['with an overlap', tri([spansOf([4, 8])[0], { ...spansOf([4, 8])[1], first: 3, count: 9 }]), group, /overlap/],
    ['out of order', tri([...spansOf([4, 8])].reverse()), group, /gap/],
    ['that falls short', tri(spansOf([4, 7])), group, /add up/],
    ['that runs past', tri(spansOf([4, 9])), group, /add up/],
    ['with half a triangle', tri(spansOf([4.5, 7.5])), group, /whole/],
    ['with an empty span', tri(spansOf([0, 12])), group, /whole/],
    ['with a box inside out', tri([{ first: 0, count: 12, box: { min: [1, 0, 0], max: [0, 1, 1] } }]), group, /box/],
    ['with a box of no number', tri([{ first: 0, count: 12, box: { min: [NaN, 0, 0], max: [1, 1, 1] } }]), group, /box/],
  ] as [string, GroupSpans, typeof group, RegExp][])('%s', (_, spans, about, says) => {
    expect(() => checkSpans(spans, about)).toThrow(says);
  });
});
