import { describe, expect, it } from 'vitest';
import { COURSE_STRIDE, FLOW_CRUST, FLOW_DRIFT, FLOW_RIPPLE, FLOW_WATER, checkCourse, isFlowKind, packCourse, packFlow, usesFlow } from '../flow';
import { PATTERN_STRIDE } from '../renderer';

describe('a flowing placement\'s eight floats', () => {
  it('are kind, scale, speed and glow, then the second colour and a spare, in the stride the vertex layout reads', () => {
    expect(PATTERN_STRIDE).toBe(8);
    const out = new Float32Array(16).fill(-1);
    packFlow(out, PATTERN_STRIDE, { kind: FLOW_CRUST, scale: 0.5, speed: 3, glow: 2, second: [1, 0.25, 0.125] });
    expect([...out.subarray(0, 8)]).toEqual([-1, -1, -1, -1, -1, -1, -1, -1]);
    expect([...out.subarray(8, 16)]).toEqual([6, 0.5, 3, 2, 1, 0.25, 0.125, 0]);
  });

  it('give a glow of nought when none is named', () => {
    const out = packFlow(new Float32Array(8), 0, { kind: FLOW_RIPPLE, scale: 1, speed: 1, second: [1, 1, 1] });
    expect(out[3]).toBe(0);
  });

  it('name the four kinds five, six, seven and eight', () => {
    expect([FLOW_RIPPLE, FLOW_CRUST, FLOW_DRIFT, FLOW_WATER]).toEqual([5, 6, 7, 8]);
    expect(isFlowKind(FLOW_WATER)).toBe(true);
    for (const k of [0, 1, 2, 3, 4]) expect(isFlowKind(k)).toBe(false);
    for (const k of [5, 6, 7, 9]) expect(isFlowKind(k)).toBe(true);
  });

  it('are what says a group is flowing: any placement of kind five or more, and none of the old kinds', () => {
    const p = new Float32Array(PATTERN_STRIDE * 3);
    expect(usesFlow(undefined, PATTERN_STRIDE)).toBe(false);
    expect(usesFlow(p, PATTERN_STRIDE)).toBe(false);
    p[0] = 4; p[PATTERN_STRIDE] = 1;
    expect(usesFlow(p, PATTERN_STRIDE)).toBe(false);
    p[PATTERN_STRIDE * 2] = 5;
    expect(usesFlow(p, PATTERN_STRIDE)).toBe(true);
  });

  it('say a group of open water is flowing, and pack its steepness in the glow and its sky\'s tint in the second colour', () => {
    const p = new Float32Array(PATTERN_STRIDE * 2);
    packFlow(p, PATTERN_STRIDE, { kind: FLOW_WATER, scale: 0.4, speed: 1.5, glow: 0.3, second: [0.5, 0.7, 1] });
    expect(usesFlow(p, PATTERN_STRIDE)).toBe(true);
    expect([...p.subarray(PATTERN_STRIDE)]).toEqual([8, Math.fround(0.4), 1.5, Math.fround(0.3), 0.5, Math.fround(0.7), 1, 0]);
  });
});

describe('a course', () => {
  /** Three vertices' worth, each number its own, so that a float out of place shows. */
  const course = () => ({
    place: new Float32Array([1, 2, 3, 4, 5, 6]),
    heading: new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, -1]),
  });

  it('is packed five floats a vertex: the place and then the heading, in the vertices\' own order', () => {
    expect(COURSE_STRIDE).toBe(5);
    expect([...packCourse(course(), 3)]).toEqual([1, 2, 1, 0, 0, 3, 4, 0, 1, 0, 5, 6, 0, 0, -1]);
  });

  it('is taken for a mesh whose vertices it has two and three floats apiece for, on a group that flows', () => {
    expect(() => checkCourse(course(), { vertices: 3, flows: true, clear: false })).not.toThrow();
  });

  it('is refused by name on a group with no flow kind, and on clear water', () => {
    expect(() => checkCourse(course(), { vertices: 3, flows: false, clear: false })).toThrow(/course.*no flow kind/);
    expect(() => checkCourse(course(), { vertices: 3, flows: true, clear: true })).toThrow(/course.*clear water/);
  });

  it('is refused where either array is the wrong length for the mesh, short or long, and says both figures', () => {
    for (const n of [4, 8]) expect(() => checkCourse({ ...course(), place: new Float32Array(n) }, { vertices: 3, flows: true, clear: false }))
      .toThrow(new RegExp(`course.*place.*${n} floats.*3 vertices`));
    for (const n of [6, 12]) expect(() => checkCourse({ ...course(), heading: new Float32Array(n) }, { vertices: 3, flows: true, clear: false }))
      .toThrow(new RegExp(`course.*heading.*${n} floats.*3 vertices`));
  });
});
