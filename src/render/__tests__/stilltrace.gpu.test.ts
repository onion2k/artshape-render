/**
 * A still view in final, given to the tracer (`ViewerOptions.traceAtRest`).
 *
 * The frame a view comes to rest at is left where it is until the trace is the
 * better picture, and the trace then comes in over it. What could go wrong with
 * that is all at its edges, and is what is held here: a snow of first samples
 * shown; a flash where one is cut to the other; a fade from a frame that was not
 * the one on the screen; a change that waits for the trace, or is not drawn;
 * and a mark or a selection that vanishes because the tracer knows nothing of
 * it.
 */
import { describe, expect, it } from 'vitest';
import type { Viewer, ViewerOptions } from '../viewer';
import { StillTrace } from '../calibrate';
import { FULL, page } from './page';

const STILL: ViewerOptions = { traceAtRest: true, fillTrace: true };

describe('a still view given to the tracer', () => {
  const { tick, until, open, pieces } = page();

  /** What is on the canvas now, small: read in the tick it was drawn in. */
  const small = new OffscreenCanvas(64, 48).getContext('2d', { willReadFrequently: true })!;
  function onCanvas(v: Viewer): Uint8ClampedArray {
    small.clearRect(0, 0, 64, 48);
    small.drawImage(v['ctx'].canvas, 0, 0, 64, 48);
    return small.getImageData(0, 0, 64, 48).data;
  }
  const apart = (a: Uint8ClampedArray, b: Uint8ClampedArray) => { let n = 0; for (let i = 0; i < a.length; i++) n += Math.abs(a[i] - b[i]); return n / a.length; };
  /** Every frame drawn from now on, as it is drawn: whether it was traced and to how many samples, and what it looked like. */
  function watch(v: Viewer) {
    const frames: Array<{ traced: boolean; samples: number; look: Uint8ClampedArray }> = [];
    v.onFrame = () => { frames.push({ traced: v.renderer.tracedPixels > 0, samples: v.traceSamples, look: onCanvas(v) }); };
    return frames;
  }
  const shown = (v: Viewer) => until(() => v.renderer.tracing && v.traceSamples > StillTrace.SHOWN);
  const ticks = async (n: number) => { for (let i = 0; i < n; i++) await tick(); };

  it('is not done unless asked for, however long the view stands', async () => {
    const v = await open('final', { sharpAtRest: true, fillTrace: true });
    await ticks(60);
    expect(v.renderer.tracing).toBe(false);
    expect(v.traceSamples).toBe(0);
  });

  it('leaves the still frame up until the trace is worth seeing, and brings it in over it by steps', async () => {
    const v = await open('final', STILL);
    v.setFilm({ grain: 0 });
    const frames = watch(v);
    await until(() => frames.some((f) => f.traced) && v.renderer.pathTracer!.done);
    const first = frames.findIndex((f) => f.traced);
    const still = frames[first - 1], last = frames[frames.length - 1];
    expect(frames[first].samples).toBeGreaterThanOrEqual(StillTrace.SHOWN);
    expect(frames.slice(first).every((f) => f.traced)).toBe(true);
    // the trace is another picture, and the first sight of it is still mostly the frame it comes in over
    const whole = apart(still.look, last.look);
    expect(whole).toBeGreaterThan(1);
    expect(apart(still.look, frames[first].look)).toBeLessThan(whole * 0.35);
    // and nothing of that frame is left over it at the end: drawn once more with nothing laid on it, it is the same
    v.renderer.pathTracer!.maxSamples += 1;
    v['still']!.covered = () => 0;
    await until(() => frames[frames.length - 1].samples === v.renderer.pathTracer!.maxSamples);
    expect(apart(frames[frames.length - 1].look, last.look)).toBeLessThan(0.05);
  });

  it('is only for final: draft is for working, and traced shows every sample as it always did', async () => {
    const v = await open('draft', STILL);
    await ticks(60);
    expect(v.renderer.tracing).toBe(false);
    v.setQuality('traced');
    const frames = watch(v);
    await until(() => frames.some((f) => f.traced));
    expect(frames.find((f) => f.traced)!.samples).toBeLessThan(StillTrace.SHOWN);
  });

  it('gives the view back at the first change, in the same tick, and takes it again after', async () => {
    const v = await open('final', STILL);
    await shown(v);
    const frames = watch(v);
    v.setExposure(1.4);
    await tick();
    expect(v.renderer.tracing).toBe(false);
    expect(frames[frames.length - 1].traced).toBe(false);
    expect(v.renderer.renderPixels).toBe(FULL * 4);
    await shown(v);
    // moved: at the ladder's, as a view that moves always is
    v.setView({ azimuth: v.viewState().azimuth + 1 });
    await tick(); await tick();
    expect(v.renderer.tracing).toBe(false);
    expect(frames[frames.length - 1].traced).toBe(false);
    expect(v.renderer.renderPixels).toBeLessThanOrEqual(FULL);
    await shown(v);
  });

  it('comes in over the frame that is on the screen, and not one from before the last change', async () => {
    const v = await open('final', STILL);
    await shown(v);
    const frames = watch(v);
    v.renderer['tracer']!.maxSamples += 1;
    await until(() => frames.length > 0);
    const bright = frames[frames.length - 1].look;
    v.setExposure(0.25);
    await until(() => frames.some((f) => !f.traced) && frames[frames.length - 1].traced);
    const first = frames.findIndex((f, i) => f.traced && i > 0 && !frames[i - 1].traced);
    expect(apart(frames[first - 1].look, frames[first].look)).toBeLessThan(4);
    const light = (a: Uint8ClampedArray) => a.reduce((sum, x, i) => (i % 4 === 3 ? sum : sum + x), 0);
    expect(light(frames[first - 1].look), 'the change is what is on the screen').toBeLessThan(light(bright) * 0.75);
  });

  it('leaves alone what a trace does not draw: marks, a selection, the focus helper, a debug view', async () => {
    const v = await open('final', STILL);
    const asked: Array<[string, (on: boolean) => void]> = [
      ['anchors', (on) => v.setAnchors(on ? [{ position: [0, 0, 0], axis: [0, 0, 1], tangent: [1, 0, 0] } as never] : [], 1)],
      ['a selection', (on) => v.setSelection(on ? v.renderer['groups'].map((g) => new Float32Array(g.instanceCount).fill(1)) : null)],
      ['the focus helper', (on) => v.setFocusHelper(on)],
      ['a debug view', (on) => v.setDebug(on ? 1 : 0)],
    ];
    await until(() => v.renderer.tracing);
    for (const [what, set] of asked) {
      set(true);
      await ticks(45);
      expect(v.renderer.tracing, what).toBe(false);
      set(false);
      await until(() => v.renderer.tracing);
    }
  });

  it('stops where the trace would be a long time coming, and stays with the frame it had until the piece is another', async () => {
    const v = await open('final', STILL);
    const still = v['still']!;
    still.hopeless = () => true;
    await until(() => still.gaveUp);
    await ticks(40);
    expect(v.renderer.tracing).toBe(false);
    expect(v.renderer.renderPixels).toBe(FULL * 4);
    delete (still as { hopeless?: unknown }).hopeless;
    // an orbit is the same piece
    v.setView({ azimuth: v.viewState().azimuth + 0.5 });
    await until(() => v['rest']!.resting);
    await ticks(40);
    expect(v.renderer.tracing).toBe(false);
    v.setInstanced(pieces());
    await until(() => v.renderer.tracing);
  });
});
