import { describe, expect, it } from 'vitest';
import { Assembly } from '../assembly';
import { analyseConnectivity } from '../connectivity';
import { blendParts, blendRequest, withBlend, type BlendAnswer } from '../blend';
import { findJoins, solid } from '../joins';
import { identity, multiply, reflection, rotationAbout, transformPoint, translation, uniformScale, invert, type Mat4 } from '../../geom/transform';
import { meshBounds, type Part } from '../../parts/types';
import { catmullRom, line } from '../../geom/curve';
import { wire } from '../../parts/wire';
import { MeshDistance, weldPositions } from '../../mesh/nearest';
import { cylinder, sdCylinder, sphere } from '../../mesh/__tests__/nearest-solids';
import { leaf } from '../../parts/leaf';
import { disc } from '../../parts/panel';
import { stem } from '../../parts/stem';
import { mergeMeshes, type Mesh } from '../../mesh/types';
import type { Vec3 } from '../../geom/types';

const at = (x: number, y = 0, z = 0) => translation([x, y, z]);
const asPart = (mesh: Mesh, extra: Partial<Part> = {}): Part => ({ name: 'p', mesh, bounds: meshBounds(mesh), anchors: [], ...extra });
const build = (...items: Array<[Part, Mat4?]>) => {
  const a = new Assembly();
  for (const [part, m] of items) a.place(part, m ?? identity());
  return a;
};
const blend = (a: Assembly, strength = 1) => {
  const answer = blendParts(blendRequest(a, strength, 'gold'));
  return { answer, out: withBlend(a, answer) };
};
const rad = (degrees: number) => (degrees * Math.PI) / 180;
const smooth = (t: number) => { const c = Math.min(1, Math.max(0, t)); return c * c * (3 - 2 * c); };

// ---- the exact blended shape of two solids, worked out from their own distances and their crease ----

interface Exact {
  K: number;
  d: [(x: number, y: number, z: number) => number, (x: number, y: number, z: number) => number];
  /** Points along the crease with how squarely the two cross there. */
  crease: Array<[number, number, number, number]>;
}

function widthAt(e: Exact, x: number, y: number, z: number): number {
  const R = 2.4 * e.K;
  let near = R * R, w = 0, s = 0;
  for (const [a, b, c, q] of e.crease) {
    const d2 = (a - x) ** 2 + (b - y) ** 2 + (c - z) ** 2;
    if (d2 >= R * R) continue;
    near = Math.min(near, d2);
    // the eighth power, squared three times: this is where these tests spend their time
    const u = 1 - d2 / (R * R), u2 = u * u, u4 = u2 * u2, t = u4 * u4;
    w += t; s += t * q;
  }
  return w ? e.K * (s / w) * (1 - near / (R * R)) ** 2 : 0;
}

function F(e: Exact, x: number, y: number, z: number): number {
  const a = e.d[0](x, y, z), b = e.d[1](x, y, z);
  const k = widthAt(e, x, y, z);
  const u = k > 0 ? Math.max(k - Math.abs(a - b), 0) / k : 0;
  return Math.min(a, b) - (u * u * k) / 4;
}

/** Sphere of radius r1 at the origin and r2 at (gap, 0, 0). */
function spheres(r1: number, r2: number, gap: number): Exact {
  const x0 = (gap * gap + r1 * r1 - r2 * r2) / (2 * gap), rho = Math.sqrt(r1 * r1 - x0 * x0);
  const q = smooth((1 - (r1 * r1 + r2 * r2 - gap * gap) / (2 * r1 * r2)) / 0.9);
  return {
    K: 2 * Math.sqrt((2 * r1) / 3 * ((2 * r2) / 3)),
    d: [(x, y, z) => Math.hypot(x, y, z) - r1, (x, y, z) => Math.hypot(x - gap, y, z) - r2],
    crease: Array.from({ length: 720 }, (_, i) => {
      const a = (i / 720) * Math.PI * 2;
      return [x0, rho * Math.cos(a), rho * Math.sin(a), q];
    }),
  };
}

/** A cylinder of radius r1 about Z and one of r2 about X, both from -h to h. */
function cylinders(r1: number, r2: number, h: number): Exact {
  const crease: Exact['crease'] = [];
  for (const side of [-1, 1]) {
    for (let i = 0; i < 720; i++) {
      const b = (i / 720) * Math.PI * 2;
      const y = r2 * Math.cos(b), z = r2 * Math.sin(b), x = side * Math.sqrt(r1 * r1 - y * y);
      crease.push([x, y, z, smooth((1 - (y * y) / (r1 * r2)) / 0.9)]);
    }
  }
  const gauge = (r: number) => (r * 2 * h) / (2 * h + r);
  const one = sdCylinder(r1, h), two = sdCylinder(r2, h);
  return { K: 2 * Math.sqrt(gauge(r1) * gauge(r2)), d: [one, (x, y, z) => two(-z, y, x)], crease };
}

const lying = rotationAbout([0, 1, 0], Math.PI / 2);

const cases = () => [
  {
    name: 'crossing spheres of two sizes',
    exact: spheres(4, 2.5, 5),
    assembly: build([asPart(sphere(4, 64, 32))], [asPart(sphere(2.5, 56, 28)), at(5)]),
  },
  {
    name: 'crossing cylinders of two sizes, coarse enough to be cut',
    exact: cylinders(3, 2, 10),
    assembly: build([asPart(cylinder(3, 10, 96, 6))], [asPart(cylinder(2, 10, 80, 6)), lying]),
  },
];

/** Each placement's mesh in the world, with its matrix, and which of the two solids it is. */
const worldOf = (p: { part: Part; matrix: Mat4 }, i: number): Vec3 =>
  transformPoint(p.matrix, [p.part.mesh.positions[i * 3], p.part.mesh.positions[i * 3 + 1], p.part.mesh.positions[i * 3 + 2]]);

/** The vertices whose position the blend changed, or made. */
function changed(was: Mesh, now: Mesh): number[] {
  const out: number[] = [];
  const n = was.positions.length / 3;
  const had = new Set<string>();
  for (let i = 0; i < n; i++) had.add(`${was.positions[i * 3]},${was.positions[i * 3 + 1]},${was.positions[i * 3 + 2]}`);
  for (let i = 0; i < now.positions.length / 3; i++) {
    if (i < n) {
      if ([0, 1, 2].some((k) => now.positions[i * 3 + k] !== was.positions[i * 3 + k])) out.push(i);
    } else if (!had.has(`${now.positions[i * 3]},${now.positions[i * 3 + 1]},${now.positions[i * 3 + 2]}`)) out.push(i);
  }
  return out;
}

/** Whether the shape above a point that is inside it is drawn by the other part, so that the point is not seen. */
function coveredByOther(exact: Exact, other: { part: Part; matrix: Mat4 }, inside: Vec3, toExact: (p: Vec3) => Vec3): boolean {
  let p = inside;
  for (let it = 0; it < 30; it++) {
    const f = F(exact, ...p);
    if (Math.abs(f) < 1e-5) break;
    const g = [0, 1, 2].map((k) => {
      const u = [...p] as Vec3, v = [...p] as Vec3;
      u[k] += 1e-4; v[k] -= 1e-4;
      return (F(exact, ...u) - F(exact, ...v)) / 2e-4;
    });
    const gg = Math.max(g[0] ** 2 + g[1] ** 2 + g[2] ** 2, 0.05);
    p = p.map((v, k) => v - (0.9 * f * g[k]) / gg) as Vec3;
  }
  // in the other part's mesh, which may stand elsewhere than the exact solids do
  const mesh = other.part.mesh, at = new Float32Array(mesh.positions.length);
  let field = seenBy.get(mesh);
  if (!field) {
    for (let i = 0; i < at.length; i += 3) at.set(toExact(worldOf(other, i / 3)), i);
    seenBy.set(mesh, field = new MeshDistance({ ...mesh, positions: at }));
  }
  field.nearest(...p);
  return Math.abs(field.distance) < 0.02 * exact.K;
}
const seenBy = new WeakMap<Mesh, MeshDistance>();

function onTheExactShape(exact: Exact, before: Assembly, after: Assembly, toExact: (p: Vec3) => Vec3 = (p) => p, scale = 1) {
  let outside = 0, worst = 0;
  for (let side = 0; side < 2; side++) {
    const was = before.placements[side].part.mesh, now = after.placements[side].part.mesh;
    // the midpoints the cutting made that were not moved lie on a chord, as the faceting does
    const moved = changed(was, now).filter((i) => i < was.positions.length / 3
      || Math.abs(exact.d[side](...toExact(worldOf(after.placements[side], i)))) > 0.02 * scale);
    for (const i of moved) {
      const p = toExact(worldOf(after.placements[side], i));
      if (exact.d[side](...p) > exact.d[1 - side](...p) + 0.01) continue;   // under the other
      if (F(exact, ...p) < -0.005 * exact.K && coveredByOther(exact, after.placements[1 - side], p, toExact)) continue;
      outside++;
      worst = Math.max(worst, Math.abs(F(exact, ...p)) / exact.K);
    }
  }
  return { outside, worst };
}

/** Points where the two parts meet on the exact shape: on the blended surface, and as near one as the other. */
function seam(e: Exact, from: Array<[number, number, number, number]>, n: number): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 0; i < n; i++) {
    let p: Vec3 = from[Math.floor((i / n) * from.length)].slice(0, 3) as Vec3;
    for (let it = 0; it < 60; it++) {
      // Newton on both: F = 0 and the distances equal
      const f = [F(e, ...p), e.d[0](...p) - e.d[1](...p)];
      if (Math.abs(f[0]) < 1e-9 && Math.abs(f[1]) < 1e-9) break;
      const g = [F, (x: Exact, a: number, b: number, c: number) => x.d[0](a, b, c) - x.d[1](a, b, c)].map((fn) => [0, 1, 2].map((k) => {
        const q = [...p] as Vec3; q[k] += 1e-4;
        const r = [...p] as Vec3; r[k] -= 1e-4;
        return (fn(e, ...q) - fn(e, ...r)) / 2e-4;
      }));
      const aa = g[0].reduce((s, v) => s + v * v, 0), bb = g[1].reduce((s, v) => s + v * v, 0), ab = g[0].reduce((s, v, k) => s + v * g[1][k], 0);
      const det = aa * bb - ab * ab;
      const l = (f[0] * bb - f[1] * ab) / det, m = (f[1] * aa - f[0] * ab) / det;
      p = p.map((v, k) => v - 0.8 * (l * g[0][k] + m * g[1][k])) as Vec3;
    }
    out.push(p);
  }
  return out;
}

describe('blendParts: criterion 3, the exact blended shape', () => {
  for (const c of cases()) {
    it(c.name, () => {
      const { out } = blend(c.assembly);
      const { outside, worst } = onTheExactShape(c.exact, c.assembly, out);
      expect(outside).toBeGreaterThan(200);
      expect(worst).toBeLessThan(0.02);
    });
  }

  it('the same for a part mirrored and scaled', () => {
    const big = multiply(reflection([0, 1, 0]), uniformScale(2));
    const a = build([asPart(sphere(2, 64, 32)), big], [asPart(sphere(2.5, 56, 28)), at(5)]);
    const exact = spheres(4, 2.5, 5);
    const { out } = blend(a);
    const { outside, worst } = onTheExactShape(exact, a, out);
    expect(outside).toBeGreaterThan(200);
    expect(worst).toBeLessThan(0.02);
  });

  it('builds the fillet it should, and not merely none', () => {
    const c = cases()[0];
    const { out } = blend(c.assembly);
    let most = 0;
    for (const i of changed(c.assembly.placements[0].part.mesh, out.placements[0].part.mesh)) {
      const p = worldOf(out.placements[0], i);
      most = Math.max(most, Math.min(c.exact.d[0](...p), c.exact.d[1](...p)));
    }
    expect(most).toBeGreaterThan(0.15 * c.exact.K);
  });
});

/** A cylinder of radius r1 about Z and one of r2, no wider, crossing it at `angle`: two narrow wedges and two wide. */
function leaning(r1: number, r2: number, h: number, angle: number): Exact {
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const crease: Exact['crease'] = [];
  for (const side of [-1, 1]) {
    for (let i = 0; i < 180; i++) {
      const b = (i / 180) * Math.PI * 2, y = r2 * Math.cos(b), across = r2 * Math.sin(b);
      const x = side * Math.sqrt(r1 * r1 - y * y), along = (x - across * cos) / sin;
      crease.push([x, y, along * cos - across * sin, smooth((1 - (x * across * cos + y * y) / (r1 * r2)) / 0.9)]);
    }
  }
  const gauge = (r: number) => (r * 2 * h) / (2 * h + r);
  const upright = sdCylinder(r1, h), other = sdCylinder(r2, h);
  return {
    K: 2 * Math.sqrt(gauge(r1) * gauge(r2)),
    d: [upright, (x, y, z) => other(x * cos - z * sin, y, x * sin + z * cos)],
    crease,
  };
}

describe('blendParts: the blended shape is covered, and not only touched', () => {
  // Where two surfaces close on each other in a narrow wedge, a point sent
  // straight out from one runs into the other before it is on the blended
  // shape. Every vertex that is out can be exactly right and the bottom of the
  // wedge still be a ragged notch, so this asks the shape and not the vertices.
  for (const degrees of [30, 50, 90]) {
    it(`by two wires crossing at ${degrees} degrees`, () => {
      const angle = (degrees * Math.PI) / 180;
      const e = leaning(2, 1.6, 12, angle);
      const { out } = blend(build(
        [asPart(cylinder(2, 12, 96, 24))],
        [asPart(cylinder(1.6, 12, 80, 24)), rotationAbout([0, 1, 0], angle)],
      ));
      const sides = out.placements.map((p) => ({ field: new MeshDistance(p.part.mesh), inverse: invert(p.matrix)! }));
      // points all about the join, each brought onto the exact shape down its slope
      let asked = 0;
      const off: number[] = [];
      for (let i = 0; i < 4000; i++) {
        const [a, b, c, q] = e.crease[(i * 77) % e.crease.length];
        const spread = (n: number) => ((((i + 1) * n) % 1) - 0.5) * 1.6 * e.K;
        let p: Vec3 = [a + spread(0.7548776662), b + spread(0.5698402910), c + spread(0.3819660113)];
        if (!q || Math.min(e.d[0](...p), e.d[1](...p)) < 0) continue;
        let f = 1;
        for (let it = 0; it < 40 && Math.abs(f) > 1e-5; it++) {
          f = F(e, ...p);
          const g = [0, 1, 2].map((k) => {
            const u = [...p] as Vec3, v = [...p] as Vec3;
            u[k] += 1e-4; v[k] -= 1e-4;
            return (F(e, ...u) - F(e, ...v)) / 2e-4;
          });
          const gg = Math.max(g[0] ** 2 + g[1] ** 2 + g[2] ** 2, 0.05);
          p = p.map((v, k) => v - (0.9 * f * g[k]) / gg) as Vec3;
        }
        // in the fillet, clear of both solids as they were
        if (Math.abs(f) > 1e-4 || Math.min(e.d[0](...p), e.d[1](...p)) < 0.02 * e.K) continue;
        asked++;
        // how far to the nearer surface: a mesh that folds under itself has no inside to sign it by
        off.push(Math.min(...sides.map((s) => {
          s.field.nearest(...transformPoint(s.inverse, p));
          return Math.abs(s.field.distance);
        })) / e.K);
      }
      expect(asked).toBeGreaterThan(500);
      off.sort((x, y) => x - y);
      expect(off[off.length - 1]).toBeLessThan(0.035);

      // and nothing stands out of it: no corner, and no middle of a face
      let proud = 0;
      for (const p of out.placements) {
        const I = p.part.mesh.indices;
        for (let t = 0; t < I.length; t += 3) {
          const [a, b, c] = [worldOf(p, I[t]), worldOf(p, I[t + 1]), worldOf(p, I[t + 2])];
          for (const q of [a, [0, 1, 2].map((k) => (a[k] + b[k] + c[k]) / 3) as Vec3]) {
            if (Math.min(e.d[0](...q), e.d[1](...q)) > 0.005 * e.K) proud = Math.max(proud, F(e, ...q) / e.K);
          }
        }
      }
      expect(proud).toBeLessThan(0.03);
    });
  }
});

describe('blendParts: criterion 4, the seam', () => {
  for (const c of cases()) {
    it(`${c.name}: no gap, and the two sides face the same way to within 5 degrees`, () => {
      const { out } = blend(c.assembly);
      const sides = out.placements.map((p) => ({
        field: new MeshDistance(p.part.mesh), inverse: invert(p.matrix)!, matrix: p.matrix,
      }));
      const e = c.exact;
      let gap = 0, angle = 0;
      for (const p of seam(e, e.crease.filter(([x]) => x > 0), 90)) {
        expect(Math.abs(F(e, ...p))).toBeLessThan(1e-6);
        const normals = sides.map((s) => {
          s.field.nearest(...transformPoint(s.inverse, p));
          gap = Math.max(gap, Math.abs(s.field.distance) / e.K);
          const n = [s.field.nx, s.field.ny, s.field.nz];
          const w = [0, 1, 2].map((i) => s.matrix[i] * n[0] + s.matrix[4 + i] * n[1] + s.matrix[8 + i] * n[2]);
          const l = Math.hypot(...w);
          return w.map((v) => v / l);
        });
        const cos = normals[0].reduce((s, v, k) => s + v * normals[1][k], 0);
        angle = Math.max(angle, (Math.acos(Math.min(1, cos)) * 180) / Math.PI);
      }
      expect(gap).toBeLessThan(0.02);
      expect(angle).toBeLessThan(5);
    });
  }
});

describe('blendParts: the same however the parts are listed', () => {
  it('three parts at one join give the same meshes in every order', () => {
    const items: Array<[Part, Mat4]> = [
      [asPart(cylinder(1.5, 8, 48, 8)), identity()],
      [asPart(cylinder(1.2, 8, 40, 8)), lying],
      [asPart(sphere(2, 48, 24)), at(0.8, 1.2, 0.5)],
    ];
    const results = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map((order) => {
      const { out } = blend(build(...order.map((i) => items[i])));
      return items.map((_, i) => out.placements[order.indexOf(i)].part.mesh);
    });
    expect(changed(items[2][0].mesh, results[0][2]).length).toBeGreaterThan(20);
    for (const r of results.slice(1)) {
      for (let i = 0; i < 3; i++) {
        expect(r[i].positions).toEqual(results[0][i].positions);
        expect(r[i].normals).toEqual(results[0][i].normals);
        expect(r[i].indices).toEqual(results[0][i].indices);
      }
    }
  });
});

describe('blendParts: criterion 5 and 6, what is left alone', () => {
  const dressed = (mesh: Mesh): Mesh => {
    const n = mesh.positions.length / 3;
    mesh.engrave = new Float32Array(n * 2).map((_, i) => i * 0.01);
    mesh.enamel = new Float32Array(n).map((_, i) => (mesh.positions[i * 3] > 2.5 && mesh.positions[i * 3 + 2] > 0 ? 1 : 0));
    mesh.uvSpan = [0, 0, 3, 4];
    mesh.engravePeriod = 12;
    return mesh;
  };

  it('beyond a blend\'s reach keeps position, normal, uv, engrave and enamel bit for bit', () => {
    const one = dressed(cylinder(3, 30, 48, 60));
    const two = cylinder(2, 30, 40, 60);
    const a = build([asPart(one, { enamel: 'cobalt' })], [asPart(two), lying]);
    const { out, answer } = blend(a);
    const now = out.placements[0].part.mesh;
    const e = cylinders(3, 2, 30);
    let far = 0, fixed = 0;
    for (let i = 0; i < one.positions.length / 3; i++) {
      const p = worldOf(a.placements[0], i);
      const beyond = e.crease.every(([x, y, z]) => Math.hypot(p[0] - x, p[1] - y, p[2] - z) > 2.4 * e.K + 0.5);
      const glazed = one.enamel![i] === 1;
      if (beyond) far++;
      if (glazed) fixed++;
      if (!beyond && !glazed) continue;
      for (const [key, w] of [['positions', 3], ['uvs', 2], ['engrave', 2], ['enamel', 1]] as const) {
        for (let k = 0; k < w; k++) expect(now[key]![i * w + k]).toBe(one[key]![i * w + k]);
      }
      if (beyond) for (let k = 0; k < 3; k++) expect(now.normals[i * 3 + k]).toBe(one.normals[i * 3 + k]);
    }
    expect(far).toBeGreaterThan(100);
    expect(fixed).toBeGreaterThan(100);
    expect(now.uvSpan).toEqual([0, 0, 3, 4]);
    expect(now.engravePeriod).toBe(12);
    expect(changed(one, now).length).toBeGreaterThan(20);
    expect(answer.meshes.every((m) => m.engrave ? m.engrave.length === m.positions.length / 3 * 2 : true)).toBe(true);
  });

  it('never moves an enamelled vertex, and lets no crack open round it', () => {
    const one = sphere(4, 48, 24);
    one.enamel = new Float32Array(one.positions.length / 3).map((_, i) => (one.positions[i * 3 + 2] > 0 ? 1 : 0));
    const a = build([asPart(one, { enamel: 'cobalt' })], [asPart(sphere(2.5, 40, 20)), at(5)]);
    const { out } = blend(a);
    const now = out.placements[0].part.mesh;
    expect(changed(one, now).length).toBeGreaterThan(20);
    for (let i = 0; i < one.positions.length / 3; i++) {
      if (one.enamel[i] === 1) for (let k = 0; k < 3; k++) expect(now.positions[i * 3 + k]).toBe(one.positions[i * 3 + k]);
    }
    expectNoCrack(now);
  });

  it('leaves two metals, stones and pearls as they were', () => {
    for (const second of [
      asPart(sphere(2.5), { material: { metal: 'silver' } }),
      asPart(sphere(2.5), { solderable: false }),
      asPart(sphere(2.5), { material: { metal: 'white pearl' } }),
    ]) {
      const { answer, out } = blend(build([asPart(sphere(4))], [second, at(5)]));
      expect(Array.from(answer.of)).toEqual([-1, -1]);
      expect(out.placements[1].part).toBe(second);
    }
  });

  it('does no harm with a part wholly inside another', () => {
    const { answer } = blend(build([asPart(sphere(4))], [asPart(sphere(1)), at(0.5)]));
    expect(Array.from(answer.of)).toEqual([-1, -1]);
  });

  it('does not swell parts that run side by side', () => {
    const a = build([asPart(cylinder(2, 40, 48, 80))], [asPart(cylinder(2, 40.01, 48, 80)), at(0.3)]);
    const { out } = blend(a);
    let most = 0;
    for (let side = 0; side < 2; side++) {
      for (let i = 0; i < out.placements[side].part.mesh.positions.length / 3; i++) {
        const [x, y, z] = worldOf(out.placements[side], i);
        // away from the ends, where the two caps cross squarely and are rightly blended
        if (Math.abs(z) < 8) most = Math.max(most, Math.min(sdCylinder(2, 40)(x, y, z), sdCylinder(2, 40.01)(x - 0.3, y, z)));
      }
    }
    expect(most).toBeLessThan(0.02);
  });
});

/** Every edge between welded points is used by two triangles, as it was in the closed mesh it came from. */
function expectNoCrack(mesh: Mesh) {
  const { of } = weldPositions(mesh.positions);
  const uses = new Map<string, number>();
  for (let t = 0; t < mesh.indices.length; t += 3) {
    for (let k = 0; k < 3; k++) {
      const a = of[mesh.indices[t + k]], b = of[mesh.indices[t + ((k + 1) % 3)]];
      expect(a).not.toBe(b);
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      uses.set(key, (uses.get(key) ?? 0) + 1);
    }
  }
  let odd = 0;
  for (const n of uses.values()) if (n !== 2) odd++;
  expect(odd).toBe(0);
}

function expectSound(mesh: Mesh) {
  for (const array of [mesh.positions, mesh.normals, mesh.uvs, mesh.engrave ?? mesh.uvs]) {
    expect(array.every(Number.isFinite)).toBe(true);
  }
  const p = mesh.positions;
  let flat = 0;
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const [a, b, c] = [mesh.indices[t] * 3, mesh.indices[t + 1] * 3, mesh.indices[t + 2] * 3];
    const u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]];
    const v = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    if (Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) < 1e-10) flat++;
  }
  expect(flat).toBe(0);
  for (let i = 0; i < mesh.normals.length; i += 3) {
    const l = Math.hypot(mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2]);
    if (l > 1e-6) expect(l).toBeCloseTo(1, 3);
  }
}

describe('blendParts: how finely it is cut', () => {
  it('draws no turn of the fillet with one long edge, and leaves long what hardly turns', () => {
    const rod = (a: Vec3, b: Vec3) => wire({ path: line(a, b), radius: 2, tipScale: 1, sections: 5, sides: 24 });
    const was = build([rod([-12, 0, 0], [12, 0, 0])], [rod([0, 0, 0], [0, 12, 0])]);
    const { out } = blend(was);
    const [join] = findJoins(was.placements.map((p) => solid(p.part.mesh, p.matrix, { metal: 'gold' })), 1);
    let turned = 0, long = 0;
    out.placements.forEach((p, i) => {
      const { positions: P, normals: N, indices: I } = p.part.mesh, before = was.placements[i].part.mesh.positions;
      // on the fillet: a vertex that was cut for it, or has moved
      const moved = (v: number) => v * 3 >= before.length || [0, 1, 2].some((k) => Math.abs(P[v * 3 + k] - before[v * 3 + k]) > 1e-3);
      const other = solid(was.placements[1 - i].part.mesh, was.placements[1 - i].matrix);
      const outside = (v: number) => { other.field.nearest(...transformPoint(other.inverse, worldOf(p, v))); return other.field.distance > 0.05; };
      for (let t = 0; t < I.length; t += 3) for (let k = 0; k < 3; k++) {
        const a = I[t + k], b = I[t + ((k + 1) % 3)];
        if (!moved(a) || !moved(b) || !outside(a) || !outside(b)) continue;
        const length = Math.hypot(P[a * 3] - P[b * 3], P[a * 3 + 1] - P[b * 3 + 1], P[a * 3 + 2] - P[b * 3 + 2]);
        if (length < 0.36 * join.width) continue;
        long++;
        if (N[a * 3] * N[b * 3] + N[a * 3 + 1] * N[b * 3 + 1] + N[a * 3 + 2] * N[b * 3 + 2] < Math.cos(rad(14))) turned++;
      }
    });
    expect(turned).toBe(0);
    expect(long).toBeGreaterThan(20);
  });
});

describe('blendParts: no crack, no NaN, no flat triangle', () => {
  for (const c of cases()) {
    it(c.name, () => {
      const { out, answer } = blend(c.assembly);
      for (const p of out.placements) { expectNoCrack(p.part.mesh); expectSound(p.part.mesh); }
      expect(answer.triangles).toBe(answer.meshes.reduce((n, m) => n + m.indices.length / 3, 0));
      expect(answer.lookups).toBeGreaterThan(100);
      expect(answer.of.length).toBe(c.assembly.placements.length);
    });
  }

  it('cuts where the blend is, to a quarter of its width', () => {
    const c = cases()[1];
    const { out } = blend(c.assembly);
    const was = c.assembly.placements[0].part.mesh, now = out.placements[0].part.mesh;
    expect(now.indices.length).toBeGreaterThan(was.indices.length);
    // round the thin cylinder's crease nothing longer than a quarter of the width is left
    let longest = 0;
    for (let t = 0; t < now.indices.length; t += 3) {
      for (let k = 0; k < 3; k++) {
        const a = worldOf(out.placements[0], now.indices[t + k]), b = worldOf(out.placements[0], now.indices[t + ((k + 1) % 3)]);
        if (Math.hypot((a[0] + b[0]) / 2 - 3, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2 - 2) < 0.5) longest = Math.max(longest, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
      }
    }
    expect(longest).toBeLessThan(c.exact.K / 3);
  });
});

describe('blendParts: a part made of several surfaces', () => {
  // a claw setting is a ring and its claws in one mesh, and they run through each other
  const turned = (mesh: Mesh, m: Mat4): Mesh => {
    const positions = new Float32Array(mesh.positions.length), normals = new Float32Array(mesh.normals.length);
    for (let i = 0; i < positions.length; i += 3) {
      positions.set(transformPoint(m, [mesh.positions[i], mesh.positions[i + 1], mesh.positions[i + 2]]), i);
      normals.set(transformPoint(m, [mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2]]), i);
    }
    return { ...mesh, positions, normals };
  };
  const one = cylinder(3, 10, 48, 12), two = turned(cylinder(2, 10, 40, 12), lying);

  it('is blended where they cross, as two parts would be', () => {
    const apart = blend(build([asPart(one)], [asPart(two)])).out;
    const { out, answer } = blend(build([asPart(mergeMeshes([one, two]))]));
    expect(answer.meshes).toHaveLength(1);
    // corner by corner, since a vertex no face uses is not carried over
    const corners = (mesh: Mesh, of: 'positions' | 'normals') =>
      Array.from(mesh.indices).flatMap((v) => [0, 1, 2].map((k) => mesh[of][v * 3 + k]));
    const both = mergeMeshes(apart.placements.map((p) => p.part.mesh)), whole = out.placements[0].part.mesh;
    expect(corners(whole, 'positions')).toEqual(corners(both, 'positions'));
    expect(corners(whole, 'normals')).toEqual(corners(both, 'normals'));
  });

  it('and keeps what the whole mesh said of itself', () => {
    const whole = { ...mergeMeshes([one, two]), uvSpan: [0, 0, 4, 5] as [number, number, number, number], engravePeriod: 7 };
    const mesh = blend(build([asPart(whole)])).out.placements[0].part.mesh;
    expect(mesh.uvSpan).toEqual([0, 0, 4, 5]);
    expect(mesh.engravePeriod).toBe(7);
  });

  it('is left alone where they do not', () => {
    const links = mergeMeshes([one, turned(one, at(20))]);
    expect(Array.from(blend(build([asPart(links)])).answer.of)).toEqual([-1]);
  });
});

describe('blendParts: in a crowd', () => {
  it('puts every part on the one shape they all make, however near and far they come', () => {
    // pins standing apart all over a ball: going round it each one comes into
    // reach and goes out of it again, and there is no wedge for a point to hide in
    const pins = Array.from({ length: 12 }, (_, i): [Part, Mat4] => {
      const down = 1 - (2 * i + 1) / 12;
      return [
        wire({ path: line([0, 0, 0], [6, 0, 0]), radius: 0.3 + 0.04 * (i % 4), sections: 30, sides: 12 }),
        multiply(rotationAbout([0, 0, 1], i * 2.39996), rotationAbout([0, 1, 0], -Math.asin(down))),
      ];
    });
    const plain = build([asPart(sphere(3, 48, 24))], ...pins);
    const { out } = blend(plain);

    // the shape, folded here from every part there is and with nothing left out:
    // the rounding of the wires' ends is deep in the ball, and does not matter
    const solids = plain.placements.map((p) => solid(p.part.mesh, p.matrix, { metal: 'gold' }));
    const joins = findJoins(solids, 1), widest = Math.max(...joins.map((j) => j.width));
    const shape = (p: Vec3) => {
      const near = solids.map((S, i) => {
        S.field.nearest(...transformPoint(S.inverse, p));
        return { i, d: S.field.distance };
      }).sort((a, b) => a.d - b.d);
      let value = near[0].d;
      for (let n = 1; n < near.length; n++) {
        let k = 0;
        for (const j of joins) {
          const other = j.a === near[n].i ? j.b : j.b === near[n].i ? j.a : -1;
          if (near.slice(0, n).some((e) => e.i === other)) k = Math.max(k, j.widthAt(...p));
        }
        const gap = near[n].d - value;
        if (gap >= k) continue;
        const u = (k - Math.abs(gap)) / k;
        value = Math.min(value, near[n].d) - (u * u * k) / 4;
      }
      return { value, nearest: near[0].i, clear: near[1].d - near[0].d };
    };
    let checked = 0, off = 0;
    out.placements.forEach((p, i) => {
      for (let v = 0; v < p.part.mesh.positions.length / 3; v += 3) {
        const at = worldOf(p, v);
        if (Math.hypot(...at) < 2.9 || Math.hypot(...at) > 5) continue;
        const { value, nearest, clear } = shape(at);
        if (nearest !== i || clear < 0.02 * widest) continue;   // gone under a neighbour, or about to
        if (clear < 0.5 * widest) checked++;                    // near enough to one to be blended with it
        off = Math.max(off, Math.abs(value));
      }
    });
    expect(checked).toBeGreaterThan(300);
    expect(off / widest).toBeLessThan(0.02);
  });
});

describe('blendParts: beside a thin leaf', () => {
  it('stays a mesh, though the leaf passes out of reach between one place and the next', () => {
    // a daisy's stalk and a leaf of it, as they stand in one of the catalogue's bouquets
    const stalk = stem({ path: catmullRom([[0, 0, 0.2], [0.5, 0, -18], [-0.5, 0, -36], [0.8, 0, -54]]), radius: 1.4, tipScale: 0.6, nodes: 3 });
    const blade = leaf({ length: 18, width: 6, thickness: 0.5, shape: 'spatulate', teeth: 14, cup: rad(24), curl: rad(34), enamel: 'moss' });
    const { answer } = blend(build(
      [stalk, new Float32Array([0.42091, -0.51978, -0.60222, 0, 0.69943, 0.56639, 0, 0, 0.37899, -0.46801, 0.66883, 0, 24.92109, -30.77498, -3.6, 1])],
      [blade, new Float32Array([0.53223, -0.65725, -0.30782, 0, 0.69943, 0.56639, 0, 0, 0.19372, -0.23922, 0.84572, 0, 14.51988, -17.93056, -22.62836, 1])],
    ));
    expect(answer.meshes.length).toBeGreaterThan(0);
    for (const mesh of answer.meshes) {
      expect(mesh.positions.every(Number.isFinite)).toBe(true);
      expect(mesh.normals.every(Number.isFinite)).toBe(true);
    }
  });
});

describe('blendParts: a surface that has gone under its neighbour', () => {
  it('is clear of it, so that the two are not drawn in patches', () => {
    // two wires of nearly one size leaving one place at a slight angle, as the
    // twigs of a fork do: for a long way each lies a hair under the other
    const angle = 0.2;
    const { out } = blend(build(
      [asPart(cylinder(1, 6, 48, 24)), at(0, 0, 6)],
      [asPart(cylinder(1.01, 6, 48, 24)), multiply(rotationAbout([0, 1, 0], angle), at(0, 0, 6))],
    ));
    const sides = out.placements.map((p) => ({ field: new MeshDistance(p.part.mesh), inverse: invert(p.matrix)! }));
    // of the faces near enough the other surface to be drawn through it, how much area lies along it?
    let patched = 0, total = 0;
    out.placements.forEach((p, side) => {
      const I = p.part.mesh.indices, other = sides[1 - side];
      for (let t = 0; t < I.length; t += 3) {
        const [a, b, c] = [worldOf(p, I[t]), worldOf(p, I[t + 1]), worldOf(p, I[t + 2])];
        const u = b.map((v, k) => v - a[k]), v = c.map((w, k) => w - a[k]);
        const area = Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]) / 2;
        const q = [0, 1, 2].map((k) => (a[k] + b[k] + c[k]) / 3) as Vec3;
        if (q[2] < 0.5 || q[2] > 8) continue;
        total += area;
        other.field.nearest(...transformPoint(other.inverse, q));
        if (Math.abs(other.field.distance) < 0.004) patched += area;
      }
    });
    expect(patched / total).toBeLessThan(0.03);
  });
});

describe('blendParts: the ends of a wire', () => {
  const rod = () => wire({ path: line([0, 0, 0], [12, 0, 0]), radius: 1, tipScale: 1, sections: 24, sides: 16 });
  const reach = (mesh: Mesh) => { const b = meshBounds(mesh); return [b.min[0], b.max[0]]; };

  it('rounds the end buried in another part, and leaves the free end flat', () => {
    const a = build([asPart(sphere(2.5, 48, 24))], [rod()]);
    const { out } = blend(a);
    const [lo, hi] = reach(out.placements[1].part.mesh);
    expect(lo).toBeLessThan(-0.9);
    expect(lo).toBeGreaterThan(-1.3);
    expect(hi).toBeCloseTo(12, 5);
    const rounded = out.placements[1].part.mesh;
    expectSound(rounded);
    expectNoCrack(rounded);
    // the dome is wound as the wall is: every face of it looks the way its normals do
    const P = rounded.positions, I = rounded.indices;
    let inward = 0;
    for (let t = 0; t < I.length; t += 3) {
      const [a, b, c] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3];
      const u = [0, 1, 2].map((k) => P[b + k] - P[a + k]), v = [0, 1, 2].map((k) => P[c + k] - P[a + k]);
      const n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
      if ([0, 1, 2].reduce((s, k) => s + n[k] * (rounded.normals[a + k] + rounded.normals[b + k] + rounded.normals[c + k]), 0) < 0) inward++;
    }
    expect(inward).toBe(0);
  });

  it('rounds the tip too where that is the end buried', () => {
    const a = build([asPart(sphere(2.5, 48, 24)), at(12)], [rod()]);
    const [lo, hi] = reach(blend(a).out.placements[1].part.mesh);
    expect(lo).toBeCloseTo(0, 5);
    expect(hi).toBeGreaterThan(12.9);
  });

  it('draws back an end whose dome would come out on the other side', () => {
    // a stalk through a flower's floor, its end flush with the top of it, a hair out, or some way under
    for (const short of [-0.02, 0, 0.05, 0.5]) {
      const upright = multiply(at(0, 0, 0.9 - short), rotationAbout([0, 1, 0], Math.PI / 2));
      const { out } = blend(build([disc({ radius: 5, thickness: 1.8 })], [rod(), upright]));
      // the floor swells a little over it, being thinner than the blend is wide, and the other end is where it was
      expect(out.bounds().max[2]).toBeLessThan(0.9 + 0.15);
      expect(out.bounds().max[2]).toBeGreaterThan(0.9 - 0.01);
      expect(out.bounds().min[2]).toBeCloseTo(0.9 - short - 12, 4);
      expectSound(out.placements[1].part.mesh);
    }
  });

  it('draws back that end alone, where the wire comes round to the same height again', () => {
    // a hook: held in a floor at one end, and standing higher than the floor at the other
    const hook = wire({ path: catmullRom([[0, 0, 0.9], [0, 0, -6], [6, 0, -10], [12, 0, -6], [12, 0, 6]]), radius: 1, tipScale: 1, sections: 60, sides: 16 });
    const { out } = blend(build([disc({ radius: 5, thickness: 1.8 })], [hook]));
    const beyond = (mesh: Mesh) => {
      const found = new Set<string>();
      for (let i = 0; i < mesh.positions.length; i += 3) if (mesh.positions[i] > 9) found.add([0, 1, 2].map((k) => mesh.positions[i + k].toFixed(4)).join(' '));
      return found;
    };
    expect(beyond(hook.mesh).size).toBeGreaterThan(200);
    expect(beyond(out.placements[1].part.mesh)).toEqual(beyond(hook.mesh));
    expect(out.placements[0].part.mesh.positions.every(Number.isFinite)).toBe(true);
  });

  it('leaves a wire that nothing holds as it was', () => {
    const { answer } = blend(build([asPart(sphere(2.5)), at(40)], [rod()]));
    expect(Array.from(answer.of)).toEqual([-1, -1]);
  });
});

describe('blendParts: criterion 7, bodies', () => {
  it('never adds to the number of separate bodies', () => {
    const fork = () => {
      const twig = wire({ path: line([0, 0, 0], [8, 0, 0]), radius: 0.8, tipScale: 0.8, sections: 16, sides: 10 });
      const a = new Assembly();
      a.place(twig);
      for (const turn of [0.5, -0.5]) a.place(twig, multiply(at(8), rotationAbout([0, 0, 1], turn)));
      return a;
    };
    for (const a of [...cases().map((c) => c.assembly), fork(), build([asPart(sphere(4))], [asPart(sphere(1)), at(20)])]) {
      const before = analyseConnectivity(a).bodies;
      expect(analyseConnectivity(blend(a).out).bodies).toBeLessThanOrEqual(before);
    }
  });
});

describe('withBlend and blendRequest', () => {
  it('keeps placements, matrices, anchors and origins, and shares a new part where the old was shared', () => {
    const rod = wire({ path: line([0, 0, 0], [12, 0, 0]), radius: 1, tipScale: 1, sections: 24, sides: 16 });
    const hub = asPart(sphere(2.5, 48, 24));
    const a = new Assembly('x');
    for (const y of [0, 40]) {
      a.place(hub, at(0, y), { start: 1, end: 2 });
      a.place(rod, at(0, y));
    }
    const request = blendRequest(a, 1, 'silver');
    expect(request.meshes).toHaveLength(2);
    expect(request.placements[0].metal).toBe('silver');
    expect(request.placements[1].ends).toHaveLength(2);
    expect(request.placements[0].ends).toHaveLength(0);
    expect(request.placements[1].anchors).toEqual(a.placements[1].anchors.map((n) => n.position));
    const answer: BlendAnswer = blendParts(request);
    const out = withBlend(a, answer);
    expect(out.name).toBe('x');
    expect(answer.of[0]).toBe(answer.of[2]);
    expect(answer.of[1]).toBe(answer.of[3]);
    expect(out.placements[0].part).toBe(out.placements[2].part);
    expect(out.placements[0].part).not.toBe(hub);
    out.placements.forEach((p, i) => {
      expect(p.matrix).toBe(a.placements[i].matrix);
      expect(p.anchors).toEqual(a.placements[i].anchors);
      expect(p.origins).toEqual(a.placements[i].origins);
    });
    expect(out.placements[1].anchor('tip').position).toEqual([12, 0, 0]);
  });
});
