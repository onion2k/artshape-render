/**
 * How long a table of groups the tracer is built with. The table is a
 * uniform, so its length is in the shader's source: each length is another
 * pipeline to compile, and they go up in steps so that a piece that grew a
 * little does not compile again.
 */
import { describe, expect, it } from 'vitest';
import { groupCapacity, traceSource, TRACE_WGSL } from '../tracer';

describe('the length of the tracer’s group table', () => {
  it('is 256 up to 256 groups, doubles past it, and stops at what a uniform binding holds', () => {
    expect(groupCapacity(1)).toBe(256);
    expect(groupCapacity(256)).toBe(256);
    expect(groupCapacity(257)).toBe(512);
    expect(groupCapacity(512)).toBe(512);
    expect(groupCapacity(513)).toBe(1024);
    expect(groupCapacity(4096)).toBe(4096);
    // 65,536 bytes, the default limit of one binding, at 16 bytes a group
    expect(4096 * 16).toBe(65536);
  });

  it('refuses past the last step, giving the limit and what was asked', () => {
    expect(() => groupCapacity(4097)).toThrow('the path tracer takes at most 4096 groups, and this piece has 4097');
  });

  it('is the only thing a larger build changes', () => {
    expect(traceSource({ groups: 256 })).toBe(TRACE_WGSL);
    expect(traceSource({ groups: 1024 })).toBe(TRACE_WGSL.replace('array<vec4u, 256>', 'array<vec4u, 1024>'));
    expect(traceSource({ groups: 1024 })).not.toBe(TRACE_WGSL);
  });
});
