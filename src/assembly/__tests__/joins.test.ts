import { describe, expect, it } from 'vitest';
import { casting, findJoins, solid, type Join, type Solid } from '../joins';
import { identity, multiply, reflection, rotationAbout, translation, uniformScale, type Mat4 } from '../../geom/transform';
import { cylinder, scatter, sdCylinder, sdSphere, sphere } from '../../mesh/__tests__/nearest-solids';
import { disc } from '../../parts/panel';
import { pearl } from '../../parts/pearl';
import { gem } from '../../parts/gem';
import { meshBounds, type Part } from '../../parts/types';
import type { Mesh } from '../../mesh/types';

const at = (x: number, y = 0, z = 0) => translation([x, y, z]);
const each = (join: Join) => Array.from({ length: join.count }, (_, i) => Array.from(join.points.subarray(i * 4, i * 4 + 4)));
const asPart = (mesh: Mesh, extra: Partial<Part> = {}): Part => ({ name: 'p', mesh, bounds: meshBounds(mesh), anchors: [], ...extra });
/** Two crossing spheres, the second as the part says, placed as `casting` has it. */
const pair = (second: Part, metal = 'gold'): Solid[] => [
  solid(sphere(4, 48, 24), identity(), { metal: 'gold' }),
  solid(second.mesh, at(5), { metal, casts: casting(second, metal) }),
];

describe('findJoins: which parts cross, where, and how squarely', () => {
  it('finds the crease of two crossing cylinders on the curve where it is', () => {
    const solids = [
      solid(cylinder(3, 10, 96), identity(), { metal: 'gold' }),
      solid(cylinder(2, 10, 96), rotationAbout([0, 1, 0], Math.PI / 2), { metal: 'gold' }),
    ];
    const joins = findJoins(solids, 1);
    expect(joins).toHaveLength(1);
    const [join] = joins;
    // 2 · sqrt(gauge · gauge), the gauge of a capped cylinder being r·length / (length + r)
    expect(join.width).toBeCloseTo(2 * Math.sqrt((3 * 20) / 23 * ((2 * 20) / 22)), 1);
    const side = (x: number, y: number, z: number) => sdCylinder(2, 10)(-z, y, x);
    for (const [x, y, z] of each(join)) {
      expect(Math.abs(sdCylinder(3, 10)(x, y, z))).toBeLessThan(0.05 * join.width);
      expect(Math.abs(side(x, y, z))).toBeLessThan(0.05 * join.width);
    }
    // the thin one goes right through, so there is crease on both sides of the thick one
    expect(each(join).some(([x]) => x > 2)).toBe(true);
    expect(each(join).some(([x]) => x < -2)).toBe(true);
  });

  it('says how squarely, as the surfaces cross: by the angle between them', () => {
    // two spheres: the angle between them is the same all round their circle of crossing
    for (const d of [3, 5, 6.5]) {
      const solids = [solid(sphere(4), identity(), { metal: 'gold' }), solid(sphere(3), at(d), { metal: 'gold' })];
      const [join] = findJoins(solids, 1);
      const cos = (16 + 9 - d * d) / (2 * 4 * 3);
      const q0 = Math.min(1, (1 - cos) / 0.9);
      const q = q0 * q0 * (3 - 2 * q0);
      for (const [, , , sq] of each(join)) expect(Math.abs(sq - q)).toBeLessThan(0.025);
      // at the crease the width is the pair's own, times how squarely
      const x = (d * d + 16 - 9) / (2 * d);
      expect(join.widthAt(x, Math.sqrt(16 - x * x), 0) / join.width).toBeCloseTo(q, 1);
      expect(join.widthAt(x + 3 * join.width, 0, 0)).toBe(0);
    }
  });

  it('gives surfaces that only graze no width to blend over', () => {
    const solids = [solid(sphere(4, 96, 48), identity(), { metal: 'gold' }), solid(sphere(4, 96, 48), at(0.2), { metal: 'gold' })];
    const [join] = findJoins(solids, 1);
    for (const [, , , sq] of each(join)) expect(sq).toBeLessThan(0.02);
  });

  it('has a cheap bound on its width that is never less than it', () => {
    const [join] = findJoins([solid(cylinder(3, 10, 96), identity(), { metal: 'gold' }), solid(sphere(2), at(3.5), { metal: 'gold' })], 1);
    let felt = 0;
    for (const [x, y, z] of scatter(4000, 3 * join.width)) {
      const w = join.widthAt(x + 3, y, z);
      if (w > 0) felt++;
      expect(join.widthBound(x + 3, y, z)).toBeGreaterThanOrEqual(w);
    }
    expect(felt).toBeGreaterThan(200);
    expect(join.widthBound(3 + 6 * join.width, 0, 0)).toBe(0);
  });

  it('scales its width with the strength', () => {
    const solids = pair(asPart(sphere(4, 48, 24)));
    expect(findJoins(solids, 0.5)[0].width).toBeCloseTo(findJoins(solids, 1)[0].width / 2, 9);
  });

  it('joins nothing that only touches, or lies apart, or is wholly inside', () => {
    for (const [r, d] of [[4, 8.5], [1, 0]]) {
      expect(findJoins([solid(sphere(4), identity(), { metal: 'gold' }), solid(sphere(r), at(d), { metal: 'gold' })], 1)).toEqual([]);
    }
  });

  it('makes nothing of a crossing hidden inside a third part', () => {
    // spokes through the middle of a hub: they cross each other in the heart of
    // it, where nothing is seen, and its surface further out, where it is
    const spoke = (turn: number) => solid(cylinder(0.5, 8, 24), multiply(rotationAbout([0, 0, 1], turn), rotationAbout([0, 1, 0], Math.PI / 2)), { metal: 'gold' });
    const spokes = [spoke(0), spoke(Math.PI / 2)];
    expect(findJoins(spokes, 1)).toHaveLength(1);
    for (const metal of ['gold', 'silver']) {
      const joins = findJoins([...spokes, solid(sphere(4), identity(), { metal })], 1);
      expect(joins.some((j) => j.b < 2)).toBe(false);
      expect(joins).toHaveLength(metal === 'gold' ? 2 : 0);
    }
    // in a hub too small to hide it the crossing is as it was
    expect(findJoins([...spokes, solid(sphere(0.9), identity(), { metal: 'gold' })], 1).some((j) => j.b < 2)).toBe(true);
    // and half in one, the half that shows is kept
    const [half] = findJoins([...spokes, solid(sphere(4), at(0, 0, -4), { metal: 'gold' })], 1);
    expect([half.a, half.b]).toEqual([0, 1]);
    expect(half.count).toBeGreaterThan(0);
    expect(half.count).toBeLessThan(findJoins(spokes, 1)[0].count);
  });

  it('joins parts of one metal, and not of two', () => {
    const second = asPart(sphere(4, 48, 24));
    expect(findJoins(pair(second), 1)).toHaveLength(1);
    expect(findJoins(pair(second, 'silver'), 1)).toEqual([]);
  });

  it('joins no stone, pearl, glass, light, wholly enamelled part or solder', () => {
    const mesh = sphere(4, 48, 24);
    const enamelled = { ...mesh, enamel: new Float32Array(mesh.positions.length / 3).fill(1) };
    const no: Array<[Part, string]> = [
      [gem({ width: 8 }), 'diamond'],
      [gem({ width: 8 }), 'gold'],
      [pearl({ radius: 4 }), 'white pearl'],
      [asPart(mesh), 'red neon'],
      [asPart(mesh), 'white plastic'],
      [asPart(mesh), 'oak'],
      [asPart(mesh, { glow: 2 }), 'gold'],
      [asPart(enamelled, { enamel: 'cobalt' }), 'gold'],
      [asPart(mesh, { name: 'solder' }), 'gold'],
    ];
    for (const [part, metal] of no) expect(casting(part, metal), `${part.name} in ${metal}`).toBe(false);
    expect(casting(asPart(mesh), 'rose gold')).toBe(true);
    // one enamelled face of a part does not stop the rest of it casting
    const half = { ...mesh, enamel: enamelled.enamel.map((_, i) => (i % 2)) };
    expect(casting(asPart(half, { enamel: 'cobalt' }), 'gold')).toBe(true);
    for (const [part, metal] of no) expect(findJoins(pair(part, metal), 1)).toEqual([]);
  });

  it('makes no join of a crossing on an enamelled face', () => {
    const mesh = sphere(4, 96, 48);
    const enamel = new Float32Array(mesh.positions.length / 3);
    // the half of it that faces the other is glazed
    for (let i = 0; i < enamel.length; i++) enamel[i] = mesh.positions[i * 3] < 0 ? 1 : 0;
    const glazed = asPart({ ...mesh, enamel }, { enamel: 'cobalt' });
    expect(findJoins(pair(glazed), 1)).toEqual([]);
    expect(findJoins(pair(asPart(mesh)), 1)).toHaveLength(1);
  });

  it('joins two thin sheets near an anchor, and not where they only graze', () => {
    const a = disc({ radius: 10, thickness: 1 });
    const upright = (x: number) => multiply(at(x), rotationAbout([0, 1, 0], Math.PI / 2));
    const sheets = (x: number) => [
      solid(a.mesh, identity(), { metal: 'gold', anchors: a.anchors.map((n) => n.position) }),
      solid(a.mesh, upright(x), { metal: 'gold', anchors: [] }),
    ];
    expect(findJoins(sheets(0), 1)).toHaveLength(1);
    expect(findJoins(sheets(8), 1)).toEqual([]);
    // where one of them is no sheet, the anchors do not come into it
    const rod = [sheets(8)[0], solid(cylinder(1, 5, 48), at(8), { metal: 'gold' })];
    expect(findJoins(rod, 1)).toHaveLength(1);
  });

  it('puts the crease of a mirrored and a scaled part where they are', () => {
    const mirrored: Mat4 = multiply(reflection([1, 0, 0]), at(-6, 1, 0));
    const scaled: Mat4 = multiply(at(0, 0, 0), uniformScale(2));
    const solids = [solid(sphere(4), mirrored, { metal: 'gold' }), solid(sphere(2), scaled, { metal: 'gold' })];
    const [join] = findJoins(solids, 1);
    expect(join.width).toBeCloseTo(2 * Math.sqrt((8 / 3) * (8 / 3)), 2);
    for (const [x, y, z, q] of each(join)) {
      expect(Math.abs(sdSphere(4)(x - 6, y - 1, z))).toBeLessThan(0.3);
      expect(Math.abs(sdSphere(4)(x, y, z))).toBeLessThan(0.3);
      // both normals are the outward ones: cos = (16 + 16 - 37) / 32
      const q0 = Math.min(1, (1 - (32 - 37) / 32) / 0.9);
      expect(q).toBeCloseTo(q0 * q0 * (3 - 2 * q0), 2);
    }
  });
});
