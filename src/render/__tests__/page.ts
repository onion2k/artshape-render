/**
 * A page with a viewer on it, for the tests of what a viewer does by itself.
 *
 * What a frame takes is said by the test and not by the machine: the suite's
 * other files are on the same GPU, and a frame timed beside them says as much
 * of them as of itself. And a wait is a wait for something to be so, counted in
 * the browser's own ticks, since the viewer does its work in those.
 */
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { compile } from '../../dsl/index';
import { groupByMesh } from '../../assembly/groups';
import { Viewer, type Quality, type ViewerOptions } from '../viewer';
import { sketches } from './fixtures';

/** The window, in CSS pixels and in the device's: the test browser has one to one. */
export const W = 320, H = 240;
export const FULL = W * H;

/** Call inside a `describe`: a fresh window for each test, and nothing kept from the last. */
export function page() {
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

  const sketch = () => compile(sketches.rosette).sketch!.assembly;
  const pieces = () => groupByMesh(sketch());
  /** What every frame timed takes from now on, whatever it does; and the last did. */
  function taking(v: Viewer, ms: number) { v['fence'] = () => Promise.resolve(ms); v['restMs'] = ms; }
  async function open(quality: Quality, opts: ViewerOptions = {}, ms: number | null = 5): Promise<Viewer> {
    const v = viewer = await Viewer.create(host, undefined, opts);
    if (ms !== null) taking(v, ms);
    await v.renderer.ready;
    v.setQuality(quality);
    v.setInstanced(pieces());
    v.frameBounds(sketch().bounds());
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
  return { tick, until, open, still, taking, pieces, host: () => host };
}
