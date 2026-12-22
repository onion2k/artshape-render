import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FULL_BUDGETS, Ladder, RUNGS, economyAt, SLOW_MS_PER_MPX, TIERS, VERDICT_TTL, budgetsFor, median, slownessOf, startingScale, tierFor, verdicts, Rest, StillTrace, TracePace, TRACE_BAND,
} from '../calibrate';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(key: string) { return this.map.has(key) ? this.map.get(key)! : null; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  removeItem(key: string) { this.map.delete(key); }
  setItem(key: string, value: string) { this.map.set(key, value); }
}

beforeEach(() => vi.stubGlobal('localStorage', new MemoryStorage()));
afterEach(() => vi.unstubAllGlobals());

describe('startingScale', () => {
  it('opens at full size on a machine with headroom', () => {
    // a desktop: 6 ms a megapixel, a 1.4 Mpx frame, a 60 Hz panel
    expect(startingScale(6, 1.4, 16.7)).toBe(1);
  });

  it('comes down on a slow machine, to the size that fits a tick and a half', () => {
    // an integrated GPU at 80 ms a megapixel: 112 ms a frame at full size
    const s = startingScale(80, 1.4, 16.7);
    expect(s).toBeLessThan(1);
    expect(s).toBeGreaterThanOrEqual(0.5);
    // the frame it opens at is inside the budget
    expect(80 * 1.4 * s * s).toBeLessThanOrEqual(16.7 * 1.5 + 6 + 1e-9);
  });

  it('never goes below the floor, however slow', () => {
    expect(startingScale(1000, 4, 16.7)).toBe(0.5);
    expect(startingScale(1000, 4, 16.7, 0.35)).toBe(0.35);
  });

  it('is full size when nothing was measured', () => {
    expect(startingScale(0, 1.4, 16.7)).toBe(1);
    expect(startingScale(NaN, 1.4, 16.7)).toBe(1);
    expect(startingScale(20, 0, 16.7)).toBe(1);
  });

  it('gives a 120 Hz panel less room, since its tick is shorter', () => {
    expect(startingScale(40, 1.4, 8.3)).toBeLessThan(startingScale(40, 1.4, 16.7));
  });
});

describe('tierFor', () => {
  it('suggests balanced for a desktop and fast for a slow laptop, never fine', () => {
    expect(tierFor(5)).toBe('balanced');
    expect(tierFor(SLOW_MS_PER_MPX)).toBe('balanced');
    expect(tierFor(SLOW_MS_PER_MPX + 1)).toBe('fast');
    expect(tierFor(500)).toBe('fast');
  });

  it('orders the tiers by what they ask', () => {
    expect(TIERS.fast.detail).toBeLessThan(TIERS.balanced.detail);
    expect(TIERS.balanced.detail).toBeLessThan(TIERS.fine.detail);
    expect(TIERS.fast.renderScale).toBeLessThan(TIERS.balanced.renderScale);
    expect(TIERS.fine.quality).toBe('final');
    expect(TIERS.fast.quality).toBe('draft');
  });
});

describe('median', () => {
  it('is the middle value, unmoved by one slow frame', () => {
    expect(median([5, 300, 6])).toBe(6);
    expect(median([4, 8])).toBe(6);
    expect(median([7])).toBe(7);
    expect(median([])).toBeNaN();
  });
});

describe('verdicts', () => {
  const v = { key: 'intel/gen-12lp', msPerMpx: 70, scale: 0.6, at: 1_000_000 };

  it('keeps a verdict against its adapter and gives it back', () => {
    verdicts.save(v);
    expect(verdicts.load('intel/gen-12lp', v.at + 1000)).toEqual(v);
    expect(verdicts.load('apple/m2', v.at + 1000)).toBeNull();
  });

  it('keeps one verdict per adapter', () => {
    verdicts.save(v);
    verdicts.save({ ...v, key: 'apple/m2', msPerMpx: 4, scale: 1 });
    verdicts.save({ ...v, scale: 0.7 });
    expect(verdicts.load('intel/gen-12lp', v.at + 1)!.scale).toBe(0.7);
    expect(verdicts.load('apple/m2', v.at + 1)!.msPerMpx).toBe(4);
  });

  it('forgets a verdict older than its shelf life', () => {
    verdicts.save(v);
    expect(verdicts.load(v.key, v.at + VERDICT_TTL - 1)).not.toBeNull();
    expect(verdicts.load(v.key, v.at + VERDICT_TTL)).toBeNull();
  });

  it('is empty when the shelf is missing, malformed, or unavailable', () => {
    expect(verdicts.load(v.key)).toBeNull();
    localStorage.setItem('artshape.gpu', '{not json');
    expect(verdicts.load(v.key)).toBeNull();
    localStorage.setItem('artshape.gpu', JSON.stringify({ [v.key]: { key: v.key, at: Date.now() } }));
    expect(verdicts.load(v.key)).toBeNull();
    vi.stubGlobal('localStorage', undefined);
    expect(verdicts.load(v.key)).toBeNull();
    expect(() => verdicts.save(v)).not.toThrow();
  });

  it('can be cleared', () => {
    verdicts.save(v);
    verdicts.clear();
    expect(verdicts.load(v.key, v.at + 1)).toBeNull();
  });
});

describe('rungs', () => {
  it('gives up the supersample, then the reflected table, then the shadow filter', () => {
    expect([...RUNGS]).toEqual(['supersample', 'reflection', 'shadows', 'contact', 'detail']);
    // cheapest loss for the money first, and every rung strictly cheaper than the last
    expect(economyAt(0)).toEqual({ supersample: true, reflection: true, shadowTaps: 1, contact: true, detail: 1 });
    expect(economyAt(RUNGS.length)).toEqual({ supersample: false, reflection: false, shadowTaps: 0.25, contact: false, detail: 0.7 });
  });

  it('never turns something back on as it goes down', () => {
    let last = economyAt(0);
    for (let r = 1; r <= RUNGS.length; r++) {
      const next = economyAt(r);
      expect(Number(next.supersample)).toBeLessThanOrEqual(Number(last.supersample));
      expect(Number(next.reflection)).toBeLessThanOrEqual(Number(last.reflection));
      expect(next.shadowTaps).toBeLessThanOrEqual(last.shadowTaps);
      expect(Number(next.contact)).toBeLessThanOrEqual(Number(last.contact));
      expect(next.detail).toBeLessThanOrEqual(last.detail);
      last = next;
    }
  });
});

describe('Ladder', () => {
  const { FLOOR, RESET, FULL_FOR } = Ladder;

  it('comes down through the scale first, to the floor', () => {
    const l = new Ladder();
    expect(l.slower(0, 4)).toBe('scale');
    expect(l.scale).toBeCloseTo(0.5);
    expect(l.rung).toBe(0);
    expect(l.slower(400, 1.2)).toBe('scale');
    expect(l.scale).toBeLessThan(0.5);
    for (let t = 800; l.scale > FLOOR; t += 400) l.slower(t, 2);
    expect(l.scale).toBe(FLOOR);
    expect(l.rung).toBe(0);
  });

  it('then takes the rungs in order, resetting the scale to the middle each time', () => {
    const l = new Ladder(FLOOR);
    expect(l.slower(0, 2)).toBe('rung');
    expect(l.rung).toBe(1);
    expect(l.scale).toBe(RESET);
    expect(l.economy).toEqual({ supersample: false, reflection: true, shadowTaps: 1, contact: true, detail: 1 });
    l.scale = FLOOR;
    l.slower(1000, 2);
    // the table met by a ray goes before the shadow filter: it saves nearly
    // as much and falls back to the probe's reading rather than to nothing
    expect(l.economy.reflection).toBe(false);
    expect(l.economy.shadowTaps).toBe(1);
    l.scale = FLOOR;
    l.slower(2000, 2);
    expect(l.economy.shadowTaps).toBe(0.25);
    l.scale = FLOOR;
    l.slower(3000, 2);
    expect(l.economy.contact).toBe(false);
    l.scale = FLOOR;
    expect(l.slower(4000, 2)).toBe('rung');
    expect(l.economy.detail).toBe(0.7);
    expect(l.rung).toBe(RUNGS.length);
    l.scale = FLOOR;
    // the bottom: nothing more to give
    expect(l.slower(5000, 2)).toBeNull();
  });

  it('comes back up through the scale to full before it gives a rung back', () => {
    const l = new Ladder(FLOOR, 1);
    let t = 0;
    while (l.scale < 1) { expect(l.faster(t)).toBe('scale'); t += 300; }
    expect(l.rung).toBe(1);
    // at full, but not for long enough
    expect(l.faster(t + 100)).toBeNull();
    expect(l.faster(t + FULL_FOR + 1)).toBe('rung');
    expect(l.rung).toBe(0);
    expect(l.scale).toBe(RESET);
    // nothing above the top
    l.scale = 1;
    expect(l.faster(t + 2 * FULL_FOR + 10_000)).toBeNull();
  });

  it('holds a rung it has just taken, for twice as long each time', () => {
    const l = new Ladder(FLOOR);
    l.slower(0, 2);                  // rung 1 at t=0, held 2 s
    l.scale = 1; l.faster(0);        // full from t=0
    expect(l.faster(FULL_FOR + 1)).toBeNull();       // inside the hold
    expect(l.faster(2001)).toBe('rung');            // past it, and full long enough
    l.scale = FLOOR;
    l.slower(2100, 2);               // taken again: held 4 s now
    l.scale = 1; l.faster(2100);
    expect(l.faster(2100 + 2500)).toBeNull();
    expect(l.faster(2100 + 4001)).toBe('rung');
  });

  it('starts where a kept verdict left it, within bounds', () => {
    expect(new Ladder(0.1, 99)).toMatchObject({ scale: FLOOR, rung: RUNGS.length });
    expect(new Ladder(2, -1)).toMatchObject({ scale: 1, rung: 0 });
  });
});

describe('budgets', () => {
  it('is the desktop at a desktop verdict', () => {
    expect(slownessOf(8)).toBe(1);
    expect(budgetsFor(slownessOf(8))).toEqual(FULL_BUDGETS);
    expect(slownessOf(NaN)).toBe(1);
  });

  it('comes down by the square root for counts and sizes, and by the whole for a chunk', () => {
    // sixteen times slower: a quarter of the directions, half the size, a sixteenth of a chunk
    const b = budgetsFor(16);
    expect(b.occlusionDirections).toEqual({ draft: 16, full: 64 });
    expect(b.occlusionDepth).toEqual({ draft: 256, full: 512 });
    expect(b.triangleBudget).toBe(750_000);
    expect(b.probeSize).toBe(64);
    expect(b.probeBounces).toBe(1);
    expect(b.envSize).toBe(128);
    expect(b.keyShadow).toBe(512);
  });

  it('keeps floors under everything, however slow', () => {
    const b = budgetsFor(slownessOf(4000));
    expect(slownessOf(4000)).toBe(64);
    expect(b.occlusionDirections).toEqual({ draft: 16, full: 64 });
    expect(b.occlusionDepth).toEqual({ draft: 256, full: 512 });
    expect(b.triangleBudget).toBe(500_000);
    expect(b.probeSize).toBe(64);
    expect(b.envSize).toBe(128);
    expect(b.keyShadow).toBe(512);
  });

  it('keeps the second bounce until the machine is four times off', () => {
    expect(budgetsFor(3).probeBounces).toBe(2);
    expect(budgetsFor(4).probeBounces).toBe(1);
    // and sizes are powers of two on the way down
    expect(budgetsFor(2).probeSize).toBe(128);
    expect(budgetsFor(2).occlusionDepth.full).toBe(1024);
  });
});

describe('the view at rest', () => {
  const BUDGET = 250;
  const work = (scale: number) => ({ scale, budget: BUDGET });

  it('is settled a moment after the last thing that stirred it, and not before', () => {
    const rest = new Rest();
    rest.stir(1000);
    expect(rest.due(1000 + Rest.AFTER - 1)).toBe(false);
    expect(rest.due(1000 + Rest.AFTER)).toBe(true);
    // stirred again meanwhile, it waits again from there
    rest.stir(1100);
    expect(rest.due(1000 + Rest.AFTER)).toBe(false);
    rest.settle();
    expect(rest.resting).toBe(true);
    expect(rest.due(5000)).toBe(false);
    // and says, once, that it was resting and is not
    expect(rest.stir(5000)).toBe(true);
    expect(rest.stir(5001)).toBe(false);
    expect(rest.resting).toBe(false);
  });

  it('stands at full with the supersample where that fits, whatever the ladder is at', () => {
    const rest = new Rest();
    // ten milliseconds a megapixel over a 3.26 Mpx screen: 130 ms supersampled
    expect(rest.stand(3.26, true, 10, work(0.35))).toEqual({ scale: 1, supersample: true, whole: true });
    // draft and a trace have no supersample to give
    expect(rest.stand(3.26, false, 10, work(0.35))).toEqual({ scale: 1, supersample: false, whole: true });
  });

  it('gives the supersample up before it gives up a pixel', () => {
    const rest = new Rest();
    // 24 ms/Mpx: 313 ms supersampled and 78 without
    expect(rest.stand(3.26, true, 24, work(0.35))).toEqual({ scale: 1, supersample: false, whole: true });
  });

  it('on a machine that cannot draw it whole, stands at the largest scale that fits, and never softer than it moves', () => {
    const rest = new Rest();
    const slow = rest.stand(3.26, true, 200, work(0.35));
    expect(slow.whole).toBe(false);
    expect(slow.supersample).toBe(false);
    expect(slow.scale).toBeCloseTo(Math.sqrt(BUDGET / (200 * 3.26)), 6);
    expect(rest.stand(3.26, true, 3000, work(0.35)).scale).toBe(0.35);
    expect(rest.stand(3.26, true, 3000, work(0.8)).scale).toBe(0.8);
  });

  it('on a machine nothing is known of, starts where it moves and climbs from what that took', () => {
    const rest = new Rest();
    expect(rest.stand(3.26, true, null, work(0.5))).toEqual({ scale: 0.5, supersample: false, whole: false });
    rest.learn(12, 0.8, false);
    expect(rest.stand(3.26, true, null, work(0.5))).toEqual({ scale: 1, supersample: true, whole: true });
  });

  it('goes by what a frame at rest took over what the machine was measured at', () => {
    const rest = new Rest();
    expect(rest.stand(3.26, true, 10, work(1)).supersample).toBe(true);
    // the piece turned out to cost more than twice the verdict
    rest.learn(312, 13.04, true);
    expect(rest.stand(3.26, true, 10, work(1))).toEqual({ scale: 1, supersample: false, whole: true });
  });

  it('does not go back and forth over a cost near the edge, and does try again when it has fallen well away', () => {
    const rest = new Rest();
    rest.learn(312, 13.04, true); // 23.9 ms/Mpx
    // a frame without the supersample looks a little cheaper: not enough to climb on
    rest.learn(60, 3.26, true); // 18.4
    expect(rest.stand(3.26, true, 10, work(1)).supersample).toBe(false);
    // and a view that is cheap, time after time, gets it back
    for (let i = 0; i < 4; i++) rest.learn(30, 3.26, true);
    expect(rest.stand(3.26, true, 10, work(1)).supersample).toBe(true);
  });

  it('makes one more frame of a moment when something else had the GPU, not a dozen', () => {
    const rest = new Rest();
    rest.learn(72, 13.04, true);
    rest.learn(900, 13.04, true); // twelve times what it takes
    expect(rest.stand(3.26, true, 10, work(1)).supersample).toBe(false);
    // the next at rest, without the supersample, is as quick as ever: there was nothing wrong
    rest.learn(18, 3.26, true);
    expect(rest.stand(3.26, true, 10, work(1)).supersample).toBe(true);
  });

  it('never climbs to a whole frame on a machine whose cut-down one is too slow for it, however long it waits', () => {
    const rest = new Rest();
    rest.learn(9000, 3.26, true);
    for (let i = 0; i < 200; i++) rest.learn(1100, 0.4, false); // 2750 ms/Mpx, a software renderer
    expect(rest.stand(3.26, true, 10, work(0.35)).whole).toBe(false);
  });

  it('forgets a piece when the piece is changed', () => {
    const rest = new Rest();
    rest.learn(312, 13.04, true);
    rest.forget();
    expect(rest.stand(3.26, true, 10, work(1)).supersample).toBe(true);
  });

  it('makes nothing of a time or a size that is none', () => {
    const rest = new Rest();
    for (const [ms, mpx] of [[NaN, 1], [0, 1], [5, 0], [-1, 1], [5, NaN]]) rest.learn(ms, mpx, true);
    expect(rest.stand(3.26, true, 10, work(1)).supersample).toBe(true);
    // a pane with no size yet is not a reason to divide by it
    expect(rest.stand(0, true, 10, work(0.5)).scale).toBe(1);
  });
});

describe('the pace of a trace', () => {
  const TICK = 16.7;
  /**
   * A GPU as the M4 Pro was measured: with room to spare it slows its clock and
   * a frame comes back after about a tick whatever was in it; past what it can
   * do, each frame waits for what the last ones left over. The pace hears of a
   * frame only when it has come back, and nothing is sent while one is overdue,
   * as the viewer has it. Returns what each tick traced, and the longest a
   * frame took to come back.
   */
  function run(pace: TracePace, room: number, band: number, ticks: number, half = 0.9) {
    const traced: number[] = [];
    let backlog = 0, worst = 0;
    let out: { at: number; ms: number; pixels: number } | null = null;
    for (let t = 0; t < ticks; t++) {
      if (out && t * TICK >= out.at) { pace.timed(out.ms, out.pixels, TICK, band); out = null; }
      const held: boolean = out !== null && pace.pixels !== null && t * TICK - (out.at - out.ms) > TracePace.late(TICK);
      const pixels: number = held ? 0 : pace.pixels ?? band;
      backlog = Math.max(0, backlog + pixels - room);
      const ms = TICK * half + 2 + (backlog / room) * TICK;
      worst = Math.max(worst, ms);
      if (!out && !held) out = { at: t * TICK + ms, ms, pixels };
      traced.push(pixels);
    }
    return { traced, worst, mean: (from: number) => traced.slice(from).reduce((a, b) => a + b, 0) / (ticks - from) };
  }

  it('starts at one band, and comes to most of what the machine can do within a second', () => {
    const pace = new TracePace();
    expect(pace.pixels).toBeNull();
    // the ring: 226 million pixels a second, 3.77 a tick
    const got = run(pace, 3.77e6, TRACE_BAND, 600);
    expect(got.traced[0]).toBe(TRACE_BAND);
    expect(got.mean(60)).toBeGreaterThan(3.77e6 * 0.8);
    expect(got.mean(60)).toBeLessThan(3.77e6);
  });

  it('is not fooled by a machine that takes a tick over whatever it is given', () => {
    // chess, whose frames came back in just over a tick at one band as at two: scaled from that, it stayed at one
    const got = run(new TracePace(), 3.1e6, TRACE_BAND, 600, 1.2);
    expect(got.mean(60)).toBeGreaterThan(3.1e6 * 0.8);
  });

  it('never leaves the frames queueing for long', () => {
    for (const room of [1.6e6, 2.2e6, 3.1e6, 3.77e6, 9e6]) {
      const pace = new TracePace();
      run(pace, room, TRACE_BAND, 120);
      // found, it is kept to: a retry now and then, noticed within a few ticks, and never far behind
      const got = run(pace, room, TRACE_BAND, 1200);
      expect(got.worst).toBeLessThan(TICK * 6);
      expect(got.traced.filter((p) => p > room).length).toBeLessThan(1200 * 0.15);
    }
  });

  it('stays at the one band it always took on a machine that has no room for more', () => {
    const pace = new TracePace();
    for (const p of run(pace, TRACE_BAND / 8, TRACE_BAND, 60).traced.slice(20)) expect(p).toBe(TRACE_BAND);
    expect(pace.pixels).toBeNull();
  });

  it('comes down at once for a frame that is late, and not back to what made it so', () => {
    const pace = new TracePace();
    run(pace, 9e6, TRACE_BAND, 200);
    const was = pace.pixels!;
    pace.timed(80, was, TICK, TRACE_BAND);
    expect(pace.pixels).toBeCloseTo(was * TracePace.DROP);
    // the next was already queued behind it, and is not held against the less it carried
    pace.timed(50, pace.pixels!, TICK, TRACE_BAND);
    expect(pace.pixels).toBeCloseTo(was * TracePace.DROP);
    // but one that is later still is
    pace.timed(70, pace.pixels!, TICK, TRACE_BAND);
    expect(pace.pixels).toBeCloseTo(was * TracePace.DROP ** 2);
    pace.reset();
    pace.pixels = was;
    pace.timed(80, was, TICK, TRACE_BAND);
    for (let i = 0; i < 100; i++) pace.timed(17, pace.pixels!, TICK, TRACE_BAND);
    expect(pace.pixels).toBeLessThanOrEqual(was * TracePace.UNDER + 1);
    // and in time it is let try again
    for (let i = 0; i < 400; i++) pace.timed(17, pace.pixels!, TICK, TRACE_BAND);
    expect(pace.pixels).toBeGreaterThan(was);
  });

  it('makes no ceiling of a frame that was late at one band, which nothing was added to', () => {
    // the first frames after a piece is changed: whatever is left of building it is on the GPU too
    const pace = new TracePace();
    for (const ms of [185, 42, 33, 37]) pace.timed(ms, TRACE_BAND, TICK, TRACE_BAND);
    expect(pace.pixels).toBeNull();
    expect(run(pace, 3.77e6, TRACE_BAND, 120).mean(60)).toBeGreaterThan(3.77e6 * 0.75);
  });

  it('takes several samples a frame in a window whose whole picture is less than a band', () => {
    const picture = 240_000;
    const got = run(new TracePace(), 2.3e6, picture, 600);
    expect(got.traced[0]).toBe(picture);
    expect(got.mean(120)).toBeGreaterThan(picture * 7);
  });

  it('asks for little more than a frame was let take, where the bands a frame may have run out first', () => {
    const pace = new TracePace();
    for (let i = 0; i < 600; i++) pace.timed(10, Math.min(pace.pixels ?? 9000, 32 * 9000), TICK, 9000);
    expect(pace.pixels).toBeLessThanOrEqual(32 * 9000 * TracePace.RAISE);
  });

  it('starts again at one band, and makes nothing of a time that is none', () => {
    const pace = new TracePace();
    run(pace, 3.77e6, TRACE_BAND, 60);
    const was = pace.pixels;
    for (const ms of [0, -1, NaN]) pace.timed(ms, TRACE_BAND, TICK, TRACE_BAND);
    pace.timed(5, 0, TICK, TRACE_BAND);
    expect(pace.pixels).toBe(was);
    pace.reset();
    expect(pace.pixels).toBeNull();
  });
});

describe('the trace of a still view', () => {
  const { AFTER, SHOWN, FADE, TRIAL, PATIENCE } = StillTrace;

  it('waits for the still frame to have stood a moment, and for there to be one', () => {
    const t = new StillTrace();
    expect(t.due(1e6, 0)).toBe(false);
    expect(t.due(1000 + AFTER - 1, 1000)).toBe(false);
    expect(t.due(1000 + AFTER, 1000)).toBe(true);
  });

  it('comes in over the frame it takes the place of, from none of it to all', () => {
    const t = new StillTrace();
    t.begin(1000);
    expect(t.covered(5000)).toBe(1);
    expect(t.covered(5000 + FADE / 2)).toBeCloseTo(0.5);
    expect(t.covered(5000 + FADE)).toBe(0);
    expect(t.covered(5000 + FADE * 10)).toBe(0);
    // and again for the next
    t.begin(9000);
    expect(t.covered(9500)).toBe(1);
  });

  it('is given up where the picture would be too long coming, and not tried again for the same piece', () => {
    const t = new StillTrace();
    t.begin(0);
    // a slow machine says nothing until it has had a fair trial
    expect(t.hopeless(TRIAL - 1, 0)).toBe(false);
    expect(t.hopeless(TRIAL, 0)).toBe(true);
    t.giveUp();
    expect(t.due(1e6, 1)).toBe(false);
    t.forget();
    expect(t.due(1e6, 1)).toBe(true);
  });

  it('goes on where the picture will be there within its patience', () => {
    const t = new StillTrace();
    t.begin(0);
    const rate = (seconds: number) => SHOWN / seconds;
    expect(t.hopeless(TRIAL, (rate(PATIENCE / 1000 / 2) * TRIAL) / 1000)).toBe(false);
    expect(t.hopeless(TRIAL, (rate((PATIENCE / 1000) * 2) * TRIAL) / 1000)).toBe(true);
    // one already shown is never taken away for being slow to be better
    t.covered(TRIAL);
    expect(t.hopeless(1e6, 3)).toBe(false);
  });
});
