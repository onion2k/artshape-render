/**
 * What this machine can draw, measured rather than assumed.
 *
 * Every budget in the renderer is a constant chosen on one desktop; a laptop
 * with an integrated GPU draws the same frame ten times slower and, until it
 * was measured, drew it at the same size. The viewer times a few frames of the
 * real scene once it is on screen and writes the answer down here as a cost
 * per megapixel; from that comes the internal scale it opens at and a word
 * for the page to offer as a default. The verdict is kept in localStorage
 * against the adapter's name, so the next visit opens at the right size
 * before the first frame rather than after the first stall.
 *
 * Nothing here touches the GPU: the viewer does the drawing and the fencing,
 * and this file does the arithmetic, so the arithmetic can be tested.
 */

/** How the frame was measured, and what was made of it. */
export interface Verdict {
  /** The adapter it was measured on: `AdapterInfo.key`. */
  key: string;
  /** Milliseconds of GPU time per million pixels drawn, in draft, at rest. */
  msPerMpx: number;
  /** The internal scale the viewer settled on, saved so it opens there. */
  scale: number;
  /** How many rungs of the ladder it had taken; absent in a verdict from before there was one. */
  rung?: number;
  /** When, epoch milliseconds. */
  at: number;
}

/**
 * A page's word for how much to ask of the machine. `fast` is for the laptop
 * that has just been measured slow: fewer triangles and fewer pixels, in
 * draft. `balanced` is draft at the catalogue's working detail. `fine` is
 * final quality at full detail, for looking rather than working, and is only
 * ever chosen, never suggested.
 */
export type Tier = 'fast' | 'balanced' | 'fine';

export const TIERS: Record<Tier, { quality: 'draft' | 'final'; detail: number; renderScale: number }> = {
  fast: { quality: 'draft', detail: 0.35, renderScale: 0.7 },
  balanced: { quality: 'draft', detail: 0.5, renderScale: 1 },
  fine: { quality: 'final', detail: 1, renderScale: 1 },
};

/**
 * Above this a draft frame at a laptop screen's pixels takes longer than a
 * tick even at the adaptive scale's floor, and it is time to draw fewer
 * triangles as well as fewer pixels. A desktop GPU measures under ten.
 */
export const SLOW_MS_PER_MPX = 40;

export function tierFor(msPerMpx: number): Tier {
  return msPerMpx > SLOW_MS_PER_MPX ? 'fast' : 'balanced';
}

/**
 * The internal scale to open at: the one that brings a frame of `mpx`
 * megapixels, at the measured cost, inside the same budget the frame pacer
 * holds a moving frame to — a tick and a half — and never below its floor.
 */
export function startingScale(msPerMpx: number, mpx: number, tickMs: number, floor = 0.5): number {
  if (!(msPerMpx > 0) || !(mpx > 0)) return 1;
  const budget = tickMs * 1.5 + 6;
  const scale = Math.sqrt(budget / (msPerMpx * mpx));
  return Math.min(1, Math.max(floor, scale));
}

/** The middle value: one frame carrying a bake does not decide the verdict. */
export function median(xs: number[]): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const KEY = 'artshape.gpu';
/** A verdict older than this is measured again from scratch rather than trusted. */
export const VERDICT_TTL = 30 * 24 * 3600 * 1000;

type Shelf = Record<string, Verdict>;

function read(): Shelf {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    return typeof parsed === 'object' && parsed ? parsed : {};
  } catch {
    return {};
  }
}

export const verdicts = {
  /** The verdict for an adapter, if one was written and is not stale. */
  load(key: string, now = Date.now()): Verdict | null {
    const v = read()[key];
    if (!v || typeof v.msPerMpx !== 'number' || typeof v.scale !== 'number') return null;
    if (!(now - v.at < VERDICT_TTL)) return null;
    return v;
  },
  save(v: Verdict) {
    try {
      const shelf = read();
      shelf[v.key] = v;
      localStorage.setItem(KEY, JSON.stringify(shelf));
    } catch { /* storage full or unavailable: measured again next visit */ }
  },
  clear() {
    try { localStorage.removeItem(KEY); } catch { /* as above */ }
  },
};

/**
 * What a frame can give up, in order, once the internal scale has reached
 * its floor and the frame is still too slow. Each rung is a saving the
 * measurements put a number on: the supersample is four times the pixels of
 * a final frame at rest; the table met exactly in a glossy face is 3.9
 * ms/Mpx and falls back to the probe's own reading of it, the gentlest loss
 * for the money on this list; the soft shadows' taps are 4.7 ms/Mpx, close
 * to half of what a pixel costs on a set of gold and enamel (14.9 ms/Mpx
 * with the key, 8.5 without); the contact pass is one more pass over every
 * triangle; and the detail, last, is the triangles themselves, which a page
 * has to rebuild the scene to change.
 *
 * The two middle figures were measured in September 2026 by cutting each out
 * of the shader and drawing a screen-filling slab: 11.5 ms/Mpx stock, 7.6
 * without the reflection, 2.9 without the shadow filter as well. Two
 * features were three quarters of the frame, and neither is the material.
 */
export const RUNGS = ['supersample', 'reflection', 'shadows', 'contact', 'detail'] as const;
export type Rung = (typeof RUNGS)[number];

/** What the renderer is asked to spend, given how many rungs have been taken. */
export interface Economy {
  /** Whether a final frame at rest may supersample. */
  supersample: boolean;
  /**
   * Whether a glossy face meets the table exactly, by a ray, or takes the
   * probe's reading of it. Off, the reflected table's edge sits where the
   * probe's parallax puts it rather than where it is — which is what every
   * reflection did before the table was made geometry, and a smaller loss
   * than the number it saves suggests.
   */
  reflection: boolean;
  /** The soft shadows' taps, as a fraction of the full count. */
  shadowTaps: number;
  /** Whether the contact occlusion is drawn. */
  contact: boolean;
  /** What a page should multiply its tessellation detail by. */
  detail: number;
}

export function economyAt(rung: number): Economy {
  return {
    supersample: rung < 1,
    reflection: rung < 2,
    shadowTaps: rung < 3 ? 1 : 0.25,
    contact: rung < 4,
    detail: rung < 5 ? 1 : 0.7,
  };
}

/**
 * The ladder: the internal scale first, down to a floor, and then the rungs;
 * back up the same way, rungs first and scale last, but slower.
 *
 * Going down is quick, since a slow frame is felt at once. Coming up is
 * guarded twice: a rung is only given back after the scale has stood at full
 * for a while, and after a hold that doubles every time a rung is taken, so
 * a machine on the edge between two rungs settles on the lower one rather
 * than flickering between them. Taking or giving back a rung sets the scale
 * to the middle and lets the frames say where it belongs after that.
 */
export class Ladder {
  static readonly FLOOR = 0.35;
  /** The scale set on a rung change, for the frames to correct from. */
  static readonly RESET = 0.7;
  /** How long the scale must have stood at full before a rung is given back. */
  static readonly FULL_FOR = 1500;

  scale = 1;
  rung = 0;
  private hold = 2000;
  private holdUntil = 0;
  /** When the scale reached full, or -1 while it is below. */
  private fullSince = -1;

  constructor(scale = 1, rung = 0) {
    this.scale = Math.min(1, Math.max(Ladder.FLOOR, scale));
    this.rung = Math.min(RUNGS.length, Math.max(0, Math.round(rung)));
  }

  get economy(): Economy { return economyAt(this.rung); }

  /**
   * A frame missed its budget by `over` (its time over the budget, > 1).
   * Returns what moved: the scale, a rung, or nothing when the bottom is
   * reached.
   */
  slower(now: number, over: number): 'scale' | 'rung' | null {
    this.fullSince = -1;
    if (this.scale > Ladder.FLOOR) {
      // by how far the frame is over, so a very slow frame drops straight down
      this.scale = Math.max(Ladder.FLOOR, this.scale * Math.max(0.5, Math.sqrt(1 / Math.max(over, 1))));
      return 'scale';
    }
    if (this.rung >= RUNGS.length) return null;
    this.rung++;
    this.scale = Ladder.RESET;
    this.holdUntil = now + this.hold;
    this.hold = Math.min(this.hold * 2, 64_000);
    return 'rung';
  }

  /** A frame had headroom. Returns what moved, or nothing when there is nothing to give back. */
  faster(now: number): 'scale' | 'rung' | null {
    if (this.scale < 1) {
      this.scale = Math.min(1, this.scale / 0.85);
      if (this.scale === 1) this.fullSince = now;
      return 'scale';
    }
    if (this.fullSince < 0) this.fullSince = now;
    if (this.rung === 0 || now < this.holdUntil || now - this.fullSince < Ladder.FULL_FOR) return null;
    this.rung--;
    this.scale = Ladder.RESET;
    this.fullSince = -1;
    return 'rung';
  }
}

/** What a view at rest is drawn at: the ladder's place in it, where the ladder is for a view that moves. */
export interface Stand {
  /** The internal scale, 1 being every pixel the quality and the page allow. */
  scale: number;
  /** Whether it is supersampled. */
  supersample: boolean;
  /** Whether every rung of the ladder is given back for it, or it goes without what a moving frame goes without. */
  whole: boolean;
}

/**
 * The view at rest: when it is, and what one frame of it may be drawn at.
 *
 * The ladder finds what a machine can draw sixty times a second. A view that
 * is still is drawn once, and has a quarter of a second to be; held to the
 * ladder it stayed as soft as the last orbit left it, or the last bake, whose
 * frames were timed as if they were the piece's own. So once nothing has
 * stirred for a moment the frame is drawn as well as that quarter second
 * allows: whole and supersampled, or whole without, or as large as fits, and
 * never softer than it moves.
 *
 * What a frame costs is learned from the ones drawn at rest, and is guessed
 * from the machine's verdict before the first. One that ran over is not taken
 * back, since it is drawn and paid for: the next is smaller.
 */
export class Rest {
  /** Milliseconds nothing must have stirred for: long enough that a hand between two turns of the wheel is not made to wait on a large frame. */
  static readonly AFTER = 150;
  /**
   * What a cost learned earlier is worth beside the latest, which it is held
   * to at the least: a frame that looks a little cheaper without the
   * supersample does not bring it back, only to be found dearer with it, and
   * a view that is truly cheap has it back within a few.
   */
  static readonly FADE = 0.85;
  /** And the most it is worth, in the latest's own: past this it was a moment when something else had the GPU, and not the piece. */
  static readonly DOUBT = 1.35;

  resting = false;
  private stirredAt = -Infinity;
  /** Milliseconds a megapixel, learned: of a frame with everything given back, and of one without what the ladder has taken. */
  private whole: number | null = null;
  private cut: number | null = null;

  /** Something moved, or changed, or is still being baked. Returns whether the view was at rest until now. */
  stir(now: number): boolean {
    this.stirredAt = now;
    const was = this.resting;
    this.resting = false;
    return was;
  }
  /** Whether the view has been still for long enough to be drawn at rest, and is not yet. */
  due(now: number): boolean { return !this.resting && now - this.stirredAt >= Rest.AFTER; }
  settle() { this.resting = true; }

  /** A frame at rest took `ms` over `mpx` million pixels, whole or not. */
  learn(ms: number, mpx: number, whole: boolean) {
    if (!(ms > 0) || !(mpx > 0)) return;
    const cost = ms / mpx;
    const was = (this.whole ?? 0) * Rest.FADE;
    if (whole) this.whole = Math.max(cost, Math.min(was, cost * Rest.DOUBT));
    else {
      this.cut = cost;
      // a cut-down frame is never dearer than a whole one, so what it cost is
      // the least the whole one can: a slow machine is not tried again and
      // again with a frame it cannot draw
      if (this.whole !== null) this.whole = Math.max(cost, was);
    }
  }
  /** Another piece, or another quality: what the last one cost says nothing of it. */
  forget() { this.whole = null; this.cut = null; }
  /** Whether a frame of this piece at rest has been timed. */
  get known() { return this.whole !== null || this.cut !== null; }

  /**
   * What to stand at: `mpx` million pixels at full scale, supersampled if it
   * `mayOversample`, on a machine measured at `verdict` ms/Mpx if it has been,
   * whose moving frames are at `scale`, in `budget` milliseconds.
   */
  stand(mpx: number, mayOversample: boolean, verdict: number | null, work: { scale: number; budget: number }): Stand {
    const cost = this.whole ?? this.cut ?? verdict;
    if (cost !== null) {
      if (mayOversample && cost * mpx * 4 <= work.budget) return { scale: 1, supersample: true, whole: true };
      if (cost * mpx <= work.budget) return { scale: 1, supersample: false, whole: true };
    }
    const cut = this.cut ?? cost;
    const fits = cut === null ? work.scale : Math.sqrt(work.budget / (cut * mpx));
    return { scale: Math.min(1, Math.max(work.scale, fits)), supersample: false, whole: false };
  }
}

/**
 * When a view at rest is given to the tracer, when what it has is worth
 * showing, and when to stop waiting for it.
 *
 * The frame a still view stands at is the raster path's best, and a trace is a
 * better one only once it has settled: its first samples are a snow of dots.
 * So nothing of it is shown until it has `SHOWN`, and then it comes in over the
 * frame it takes the place of, since the two are the same view lit by two
 * different reckonings and one cut to the other is a flash.
 *
 * And a machine that would take a quarter of a minute to get that far is not
 * asked to. It would be running flat out for a picture nobody has waited for.
 */
export class StillTrace {
  /** Milliseconds the still frame stands before the tracer is given the view: a hand that has let go to look often goes on. */
  static readonly AFTER = 300;
  /** Samples a trace has before any of it is shown. */
  static readonly SHOWN = 64;
  /** Milliseconds it takes to come in. */
  static readonly FADE = 350;
  /** Milliseconds before how fast it is going is thought to say anything. */
  static readonly TRIAL = 2500;
  /** The longest the first of it may take to be ready to show, in milliseconds. */
  static readonly PATIENCE = 15_000;

  private begunAt = 0;
  private shownAt = 0;
  /** Whether this piece has been found too slow to trace here. */
  gaveUp = false;

  /** Whether to begin: `standingSince` is when the still frame was drawn, 0 where it has not been. */
  due(now: number, standingSince: number): boolean {
    return !this.gaveUp && standingSince > 0 && now - standingSince >= StillTrace.AFTER;
  }
  begin(now: number) { this.begunAt = now; this.shownAt = 0; }
  /** Whether, with `samples` taken so far, the first sight of it is too far off to wait for. */
  hopeless(now: number, samples: number): boolean {
    const spent = now - this.begunAt;
    if (this.shownAt || samples >= StillTrace.SHOWN || spent < StillTrace.TRIAL) return false;
    return (spent * StillTrace.SHOWN) / Math.max(samples, 0.5) > StillTrace.PATIENCE;
  }
  giveUp() { this.gaveUp = true; }
  /** Another piece, another quality or another size: what the last one took says nothing of it. */
  forget() { this.gaveUp = false; }

  /** How much of the still frame is over a trace shown now: all of it the first time it is asked, and none once the trace is in. */
  covered(now: number): number {
    if (!this.shownAt) this.shownAt = now;
    return Math.max(0, 1 - (now - this.shownAt) / StillTrace.FADE);
  }
}

/** Pixels one dispatch of the tracer takes, and all a frame of it does unless it is given more. */
export const TRACE_BAND = 1_500_000;

/**
 * How much of a still view to trace in a frame: one band to begin with, which
 * is all it ever was, then more for as long as the GPU keeps up.
 *
 * It is found by trying, since a frame's time does not say how much more would
 * fit. A GPU with little to do runs slower to save power: on an M4 Pro one band
 * and two bands a frame both came back in about a tick, at a third and at two
 * thirds of what it could do, and scaled from that time the trace came down
 * instead of up. What does say it is a frame coming back late, which happens
 * all at once when there is more than fits and the frames queue behind each
 * other. So it is raised while they are on time, and brought down when one is
 * not, to a little under what was too much.
 */
export class TracePace {
  /** What a raise multiplies by, after so many frames on time in a row. */
  static readonly RAISE = 1.3;
  static readonly RAISE_AFTER = 3;
  /** What is kept of an amount that was late: enough off that the frames queued behind it are worked through. */
  static readonly DROP = 0.75;
  /** How near what was too much it may go again. */
  static readonly UNDER = 0.9;
  /** Frames on time before what was too much is thought a little less so: whatever else had the GPU may be done with it. */
  static readonly FORGET_AFTER = 120;

  /** Pixels the next frame may trace, for `Renderer.tracePixels`; null for one band. */
  pixels: number | null = null;
  private tooMuch = Infinity;
  private onTime = 0;
  private sinceLate = 0;
  /** How late the last late frame was, until one is on time again. */
  private lateBy = 0;

  reset() { this.pixels = null; this.tooMuch = Infinity; this.onTime = 0; this.sinceLate = 0; this.lateBy = 0; }

  /** How long a frame may take to come back before it is late: as long as the ladder gives a frame of a run. */
  static late(tickMs: number) { return tickMs * 1.5 + 6; }

  /** A frame that traced `traced` pixels came back after `ms`, in a picture whose one band is `band`. */
  timed(ms: number, traced: number, tickMs: number, band: number) {
    if (!(ms > 0) || !(traced > 0)) return;
    if (ms > TracePace.late(tickMs)) {
      // less late than the last: it only waited for the queue that one was
      // brought down for, and says nothing against the amount it carried
      const draining = ms < this.lateBy;
      this.lateBy = ms;
      if (draining) return;
      this.onTime = this.sinceLate = 0;
      // late at one band, it was not made so by anything added
      if (this.pixels === null) return;
      this.tooMuch = Math.min(this.tooMuch, traced);
      this.take(traced * TracePace.DROP, band);
      return;
    }
    this.lateBy = 0;
    if (++this.sinceLate >= TracePace.FORGET_AFTER) { this.sinceLate = 0; this.tooMuch *= TracePace.RAISE; }
    if (++this.onTime < TracePace.RAISE_AFTER) return;
    this.onTime = 0;
    // what it did take, where it was let take less than it was asked
    const now = Math.min(this.pixels ?? band, Math.max(traced, band));
    this.take(Math.max(now, Math.min(now * TracePace.RAISE, this.tooMuch * TracePace.UNDER)), band);
  }
  private take(pixels: number, band: number) { this.pixels = pixels > band ? pixels : null; }
}

/**
 * How far this machine is from the one the budgets were chosen on, from
 * the verdict: 1 is the desktop (the Mac mini measures 6–17 ms/Mpx across
 * the catalogue), 64 the most a budget is divided by. A software renderer
 * measures in the thousands and gets the floor of everything.
 */
export const REFERENCE_MS_PER_MPX = 10;
export function slownessOf(msPerMpx: number): number {
  if (!(msPerMpx > 0)) return 1;
  return Math.min(64, Math.max(1, msPerMpx / REFERENCE_MS_PER_MPX));
}

/**
 * What the bakes may spend, given how slow the machine is. The bakes are
 * not frames: they run once a scene or a light changes, and on a slow
 * machine they are what stands between the page and its first frame, and
 * what a chunk of them takes is what a driver's watchdog measures (two
 * seconds on Windows, and the device is lost). Counts and sizes come down
 * by the square root of the slowness, so a machine sixteen times slower
 * bakes a quarter of the directions at half the size — a sixteenth of the
 * work; a chunk's triangle budget comes down by the whole of it, so a
 * chunk takes the same time everywhere.
 */
export interface Budgets {
  /** Directions of the occlusion bake, in draft and in final. */
  occlusionDirections: { draft: number; full: number };
  /** The occlusion bake's depth map, in draft and in final. */
  occlusionDepth: { draft: number; full: number };
  /** Triangle-draws per submitted chunk of the occlusion bake. */
  triangleBudget: number;
  /** The reflection probe's face, a power of two. */
  probeSize: number;
  /** Bounces the probe is drawn with: two sees the piece in the piece. */
  probeBounces: number;
  /** The baked environment's face, a power of two: its prefiltered mips are the costliest bake there is on a slow machine. */
  envSize: number;
  /** The key light's shadow map, a power of two. */
  keyShadow: number;
}

/** The desktop's budgets: what every constant in the renderer was chosen as. */
export const FULL_BUDGETS: Budgets = {
  occlusionDirections: { draft: 64, full: 256 },
  occlusionDepth: { draft: 1024, full: 2048 },
  triangleBudget: 12_000_000,
  probeSize: 256,
  probeBounces: 2,
  envSize: 512,
  keyShadow: 2048,
};

/** The nearest power of two at or below `n`, never below `floor`. */
function pow2Below(n: number, floor: number): number {
  return Math.max(floor, 2 ** Math.floor(Math.log2(Math.max(n, 1))));
}

export function budgetsFor(slowness: number): Budgets {
  const s = Math.min(64, Math.max(1, slowness));
  const scale = 1 / Math.sqrt(s);
  const f = FULL_BUDGETS;
  return {
    occlusionDirections: { draft: Math.max(16, Math.round(f.occlusionDirections.draft * scale)), full: Math.max(64, Math.round(f.occlusionDirections.full * scale)) },
    occlusionDepth: { draft: pow2Below(f.occlusionDepth.draft * scale, 256), full: pow2Below(f.occlusionDepth.full * scale, 512) },
    triangleBudget: Math.max(500_000, Math.round(f.triangleBudget / s)),
    probeSize: pow2Below(f.probeSize * scale, 64),
    probeBounces: s >= 4 ? 1 : 2,
    envSize: pow2Below(f.envSize * scale, 128),
    keyShadow: pow2Below(f.keyShadow * scale, 512),
  };
}
