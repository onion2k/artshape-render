import { describe, expect, it } from 'vitest';
import { MeshDistance } from '../nearest';
import { box, cylinder, scatter, sdBox, sdCylinder, sdSphere, sphere } from './nearest-solids';

const worst = (field: MeshDistance, exact: (x: number, y: number, z: number) => number, span: number) => {
  let out = 0;
  for (const [x, y, z] of scatter(3000, span)) {
    field.nearest(x, y, z);
    out = Math.max(out, Math.abs(field.distance - exact(x, y, z)));
    // the point it names is as far off as it says
    expect(Math.hypot(x - field.px, y - field.py, z - field.pz)).toBeCloseTo(Math.abs(field.distance), 9);
  }
  return out;
};

describe('MeshDistance: the distances of solids it can be held to', () => {
  it('a sphere, inside and out', () => {
    const f = new MeshDistance(sphere(5));
    expect(worst(f, sdSphere(5), 9)).toBeLessThan(0.003);
    f.nearest(0, 8, 0);
    expect([f.nx, f.ny, f.nz].map((v) => Math.round(v * 100) / 100 + 0)).toEqual([0, 1, 0]);
  });

  it('a box: faces, edges and corners, inside and out', () => {
    const f = new MeshDistance(box(3, 2, 1));
    expect(worst(f, sdBox(3, 2, 1), 6)).toBeLessThan(1e-6);
    // just off each corner and edge, both sides, where a facet's own normal gives the wrong sign
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
      for (const e of [-0.05, 0.05]) {
        const points = [[sx * (3 + e), sy * (2 + e), sz * (1 + e)], [sx * (3 + e), sy * (2 + e), sz * 0.3], [sx * 1, sy * (2 + e), sz * (1 + e)]];
        for (const [x, y, z] of points) {
          f.nearest(x, y, z);
          expect(f.distance).toBeCloseTo(sdBox(3, 2, 1)(x, y, z), 6);
        }
      }
    }
  });

  it('a cylinder, inside and out', () => {
    const f = new MeshDistance(cylinder(2, 6));
    expect(worst(f, sdCylinder(2, 6), 9)).toBeLessThan(0.002);
  });

  it('gives the same answer started from any triangle', () => {
    const f = new MeshDistance(sphere(5, 48, 24));
    for (const [x, y, z] of scatter(200, 9)) {
      f.nearest(x, y, z);
      const d = f.distance;
      f.nearest(x, y, z, 7);
      expect(f.distance).toBe(d);
    }
  });

  it('knows the gauge of a sphere, a box and a cylinder', () => {
    expect(new MeshDistance(sphere(5)).gauge).toBeCloseTo((2 * 5) / 3, 2);
    expect(new MeshDistance(box(3, 2, 1)).gauge).toBeCloseTo((2 * 48) / 88, 6);
    expect(new MeshDistance(cylinder(2, 6)).gauge).toBeCloseTo((2 * 12) / (12 + 2), 2);
  });

  it('says nothing is there where nothing is within the distance asked for', () => {
    const f = new MeshDistance(sphere(5, 48, 24));
    f.nearest(9, 0, 0, -1, 3);
    expect(f.distance).toBe(Infinity);
    f.nearest(9, 0, 0, -1, 5);
    expect(f.distance).toBeCloseTo(4, 2);
    // a hint further off than what is asked for is not an answer
    f.nearest(9, 0, 0, f.triangle, 3);
    expect(f.distance).toBe(Infinity);
  });

  it('counts its lookups', () => {
    const f = new MeshDistance(box(1, 1, 1));
    f.nearest(0, 0, 0); f.nearest(2, 0, 0);
    expect(f.lookups).toBe(2);
  });
});
