/**
 * The viewer on a page: what it draws at when nothing moves, and how fast a
 * traced picture comes.
 *
 * Both are options a page asks for (`ViewerOptions`), and each is held here
 * beside the viewer that was not asked, which does as it always did: its ladder
 * comes down for the frames a bake makes slow, and stays down until the view is
 * moved; and it traces one band a frame.
 *
 * A slow machine is made of a quick one by telling the viewer its screen ticks
 * a hundred times faster than it does, so that every frame is late. And what a
 * frame takes, where the viewer decides by it, is said by the test: the suite's
 * other files are on the same GPU, and a frame timed beside them says as much of
 * them. Only the last test has the machine's own times.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compile } from '../../dsl/index';
import { groupByMesh } from '../../assembly/groups';
import { Viewer, type Quality, type ViewerOptions } from '../viewer';
import { economyAt } from '../calibrate';
import { sketches } from './fixtures';

const W = 320, H = 240;
const FULL = W * H;

describe('the viewer', () => {
  let host: HTMLElement;
  let viewer: Viewer | null = null;
  const tick = () => new Promise((r) => requestAnimationFrame(r));
  const until = (what: () => boolean) => vi.waitFor(async () => { await tick(); expect(what()).toBe(true); }, { timeout: 10_000, interval: 5 });

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    host.style.width = `${W}px`;
    host.style.height = `${H}px`;
    document.body.appendChild(host);
  });
  afterEach(() => { viewer?.dispose(); viewer = null; host.remove(); localStorage.clear(); });

  const pieces = () => groupByMesh(compile(sketches.rosette).sketch!.assembly);
  /** What every frame timed takes from now on, whatever it does; and the last did. */
  function taking(v: Viewer, ms: number) { v['fence'] = () => Promise.resolve(ms); v['restMs'] = ms; }
  async function open(quality: Quality, opts: ViewerOptions = {}, ms: number | null = 5): Promise<Viewer> {
    const v = viewer = await Viewer.create(host, undefined, opts);
    if (ms !== null) taking(v, ms);
    await v.renderer.ready;
    v.setQuality(quality);
    v.setInstanced(pieces());
    v.frameBounds(compile(sketches.rosette).sketch!.assembly.bounds());
    await still(v);
    return v;
  }
  /** Until every bake is in, and a trace apart, nothing has been drawn for a while. */
  async function still(v: Viewer) {
    let quiet = 0, drawn = v.frameCount;
    await until(() => {
      const traced = v.renderer.tracedPixels > 0;
      quiet = v.renderer.settling || (!traced && v.frameCount !== drawn) ? 0 : quiet + 1;
      drawn = v.frameCount;
      return quiet > 25;
    });
  }
  /** The ladder put where a slow run leaves it, and told to the renderer as a step is. */
  function stepDown(v: Viewer, scale: number, rung: number) {
    const ladder = v['ladder'];
    ladder.scale = scale;
    ladder.rung = rung;
    v['stepped'](performance.now(), 'put there by a test');
  }
  const width = (v: Viewer) => v['ctx'].canvas.width;

  it('left to itself, is as soft at rest as the ladder is, in final as in draft', async () => {
    const v = await open('final');
    stepDown(v, 0.5, 1);
    await still(v);
    expect(width(v)).toBe(W / 2);
    expect(v.renderer.renderPixels).toBe(FULL / 4);
  });

  it('asked to, comes to rest at every pixel, and supersampled in final', async () => {
    const v = await open('final', { sharpAtRest: true });
    stepDown(v, 0.5, 3);
    await still(v);
    expect(width(v)).toBe(W);
    expect(v.renderer.renderPixels).toBe(FULL * 4);
    expect(v.renderer['economy']).toEqual(economyAt(0));
    // the ladder is where it was, for the next time the view moves; the page is told what is on the screen
    expect(v['ladder'].scale).toBe(0.5);
    expect(v.pacing).toMatchObject({ scale: 1, rung: 0 });
    // and it has come to rest: nothing more is drawn
    const drawn = v.frameCount;
    for (let i = 0; i < 20; i++) await tick();
    expect(v.frameCount).toBe(drawn);
  });

  it('is at the ladder while it moves, and at every pixel again once it has stopped', async () => {
    const v = await open('final', { sharpAtRest: true });
    stepDown(v, 0.5, 1);
    await still(v);
    // held where it is put, whatever the frames say of this machine
    v['lastScaleStep'] = performance.now() + 1e6;
    v.setView({ azimuth: v.viewState().azimuth + 1.5 });
    await tick(); await tick();
    expect(v['controls'].moving).toBe(true);
    expect(width(v)).toBe(W / 2);
    expect(v.renderer.renderPixels).toBe(FULL / 4);
    await still(v);
    expect(width(v)).toBe(W);
    expect(v.renderer.renderPixels).toBe(FULL * 4);
  });

  it('keeps the ladder\'s detail at rest, which is the page\'s to rebuild and not a frame\'s to give', async () => {
    const v = await open('draft', { sharpAtRest: true });
    const told = vi.fn();
    v.onDetail = told;
    stepDown(v, 0.7, 5);
    await still(v);
    expect(told.mock.calls).toEqual([[0.7]]);
    expect(v.renderer['economy']).toEqual({ ...economyAt(0), supersample: false, detail: 0.7 });
    expect(v.renderer.renderPixels).toBe(FULL);
  });

  it('goes back to the ladder for a run of changes too dear to draw at rest, and rests after', async () => {
    const v = await open('final', { sharpAtRest: true });
    stepDown(v, 0.5, 1);
    await still(v);
    v['lastScaleStep'] = performance.now() + 1e6;
    taking(v, 90);
    let narrow = 0;
    for (let i = 0; i < 12; i++) { v.setExposure(1 + i / 100); await tick(); if (width(v) === W / 2) narrow++; }
    expect(narrow).toBeGreaterThan(6);
    await still(v);
    expect(width(v)).toBe(W);
    // where one that is cheap is drawn at rest from end to end
    taking(v, 2);
    for (let i = 0; i < 12; i++) { v.setExposure(1 - i / 100); await tick(); expect(width(v)).toBe(W); }
  });

  it('writes down what it stood at once, not once a frame', async () => {
    const v = await open('draft', { sharpAtRest: true });
    for (let i = 0; i < 40; i++) { v.setExposure(1 + i / 100); await tick(); }
    await still(v);
    expect(v.report().split('\n').filter((l) => l.includes('at rest: ')).length).toBeLessThanOrEqual(3);
  });

  /** The piece set again and again on a machine whose every frame is late: the lowest the ladder went. */
  async function baked(v: Viewer): Promise<number> {
    let least = 1;
    for (let n = 0; n < 4; n++) {
      v.setInstanced([]);
      v.setInstanced(pieces());
      await until(() => {
        v['tickMs'] = 0.01;
        v['frameMs'] = 40;
        least = Math.min(least, v['ladder'].scale);
        return !v.renderer.settling && !v.renderer.pending;
      });
    }
    return least;
  }

  it('left to itself, takes a bake\'s frames for the piece\'s own, and steps down', async () => {
    expect(await baked(await open('final'))).toBeLessThan(1);
  });

  it('asked to, does not judge a still view by the frames a bake is landing in', async () => {
    expect(await baked(await open('final', { sharpAtRest: true }))).toBe(1);
  });

  it('measures the machine as it did, and rests again after', async () => {
    const v = await open('final', { sharpAtRest: true });
    host.style.width = '800px';
    host.style.height = '600px';
    await until(() => width(v) === 800);
    await still(v);
    const verdict = await v.calibrate();
    expect(verdict!.msPerMpx).toBeGreaterThan(0);
    await still(v);
    expect(width(v)).toBe(800);
    expect(v.renderer.renderPixels).toBe(800 * 600 * 4);
  });

  it('follows the page\'s size and its render scale while it rests', async () => {
    const v = await open('draft', { sharpAtRest: true });
    stepDown(v, 0.5, 0);
    await still(v);
    host.style.width = '400px';
    await until(() => width(v) === 400);
    v.setRenderScale(0.5);
    await still(v);
    expect(width(v)).toBe(200);
  });

  async function rate(v: Viewer): Promise<{ frames: number; samples: number }> {
    v.renderer.pathTracer!.maxSamples = 1e6;
    v.renderer.pathTracer!.reset();
    v.requestRender();
    const from = v.frameCount;
    for (let i = 0; i < 60; i++) await tick();
    return { frames: v.frameCount - from, samples: v.traceSamples };
  }

  it('left to itself, traces a band a frame', async () => {
    const { frames, samples } = await rate(await open('traced'));
    expect(samples).toBe(frames);
  });

  it('asked to, fills the tick: many samples a frame in a small window, and not one of them lost', async () => {
    const v = await open('traced', { fillTrace: true });
    const { frames, samples } = await rate(v);
    expect(samples).toBeGreaterThan(frames * 3);
    let last = v.traceSamples;
    for (let i = 0; i < 40; i++) { await tick(); expect(v.traceSamples).toBeGreaterThanOrEqual(last); last = v.traceSamples; }
  });

  it('starts a trace again at one band when the view has moved', async () => {
    const v = await open('traced', { fillTrace: true, sharpAtRest: true });
    await rate(v);
    expect(v.renderer.tracePixels).toBeGreaterThan(FULL);
    v.setView({ azimuth: v.viewState().azimuth + 1 });
    await tick(); await tick();
    expect(v.renderer.tracePixels).toBeNull();
    await still(v);
    await until(() => v.traceSamples > 20);
  });

  it('waits at one band while a bake has the GPU, which would pass for all the room there is', async () => {
    const v = await open('traced', { fillTrace: true });
    await rate(v);
    expect(v.renderer.tracePixels).toBeGreaterThan(FULL);
    v.setInstanced([]);
    v.setInstanced(pieces());
    // told apart after, since what is thrown in here is only tried again
    const seen: Array<number | null> = [];
    await until(() => {
      if (v.renderer.settling) seen.push(v.renderer.tracePixels);
      return seen.length > 0 && !v.renderer.settling;
    });
    // the tick the bake ends in may have begun before it did
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.slice(1, -1).filter((p) => p !== null)).toEqual([]);
  });

  it('never leaves a tick with a canvas it has wiped, going to the ladder and back and down it', async () => {
    const v = await open('final', { sharpAtRest: true });
    stepDown(v, 0.5, 0);
    await still(v);
    taking(v, 90);
    const look = new OffscreenCanvas(8, 8).getContext('2d', { willReadFrequently: true })!;
    const widths = new Set<number>();
    let blank = 0, drawn = v.frameCount;
    for (let i = 0; i < 60; i++) {
      // a run for half a second and then a rest, with every frame of the run late enough to step for
      if (i < 30) { v.setExposure(1 + i / 100); v['frameMs'] = 200; }
      await tick();
      widths.add(width(v));
      if (v.frameCount === drawn) continue;
      drawn = v.frameCount;
      look.clearRect(0, 0, 8, 8);
      look.drawImage(v['ctx'].canvas, 0, 0, 8, 8);
      if (look.getImageData(4, 4, 1, 1).data[3] === 0) blank++;
    }
    expect(widths.size).toBeGreaterThan(2);
    expect(blank).toBe(0);
  });

  it('draws at once into a canvas that has a new size, which wiped it, however late the last trace is', async () => {
    const v = await open('traced', { fillTrace: true });
    await rate(v);
    // a frame sent a second ago and not back: more is held until it is
    v['fence'] = () => new Promise(() => {});
    v['fenceBusy'] = true;
    v['traceSentAt'] = performance.now() - 1000;
    await tick();
    const held = v.frameCount;
    for (let i = 0; i < 5; i++) await tick();
    expect(v.frameCount).toBe(held);
    v.setRenderScale(0.5);
    await tick();
    expect(v.frameCount).toBeGreaterThan(held);
  });

  it('comes to rest, and traces no slower than it did, by the machine\'s own times', async () => {
    const v = await open('final', { sharpAtRest: true, fillTrace: true }, null);
    // this small a picture fits whole on any machine the suite is run on, at the least without the supersample
    await until(() => width(v) === W);
    v.setQuality('traced');
    await until(() => v.traceSamples > 0);
    await still(v);
    const { frames, samples } = await rate(v);
    console.info(`a ${W}×${H} window: ${samples} samples in ${frames} frames`);
    expect(samples).toBeGreaterThanOrEqual(frames);
  });
});
