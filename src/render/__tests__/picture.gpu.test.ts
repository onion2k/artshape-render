/**
 * A picture to keep (`Viewer.picture`): the view, traced at a size of its own.
 *
 * It is made by the renderer that is drawing the page, so half of what is held
 * here is the picture and half is the page: the canvas is not touched while it
 * is made, whatever happens meanwhile, and the view goes on after as if it had
 * not been.
 */
import { describe, expect, it } from 'vitest';
import type { Viewer } from '../viewer';
import { FULL, H, W, page } from './page';

describe('a picture to keep', () => {
  const { tick, until, open, still, host, pieces } = page();

  interface Image { width: number; height: number; data: Uint8ClampedArray }
  /** A picture opened again, at its own size or drawn down to one asked for. */
  async function opened(blob: Blob, width?: number, height?: number): Promise<Image> {
    const bitmap = await createImageBitmap(blob);
    const w = width ?? bitmap.width, h = height ?? bitmap.height;
    const at = new OffscreenCanvas(w, h).getContext('2d', { willReadFrequently: true })!;
    at.imageSmoothingQuality = 'high';
    at.drawImage(bitmap, 0, 0, w, h);
    return { width: bitmap.width, height: bitmap.height, data: at.getImageData(0, 0, w, h).data };
  }
  const apart = (a: Uint8ClampedArray, b: Uint8ClampedArray) => { let n = 0; for (let i = 0; i < a.length; i++) n += Math.abs(a[i] - b[i]); return n / a.length; };
  const screen = new OffscreenCanvas(W, H).getContext('2d', { willReadFrequently: true })!;
  function onScreen(v: Viewer): Uint8ClampedArray {
    screen.clearRect(0, 0, W, H);
    screen.drawImage(v['ctx'].canvas, 0, 0, W, H);
    return screen.getImageData(0, 0, W, H).data;
  }

  it('is the view as the tracer has it, larger, with the shape of the page', async () => {
    const v = await open('draft', { fillTrace: true });
    v.setFilm({ grain: 0 });
    v.setBloom(0);
    const seen: number[] = [];
    const picture = await v.picture({ longEdge: 800, samples: 48, onProgress: (p) => seen.push(p) });
    expect(picture.type).toBe('image/png');
    const large = await opened(picture);
    expect([large.width, large.height]).toEqual([800, 600]);
    // every pixel of it there: a canvas is laid on a page, and a picture on anything
    expect(large.data.every((x, i) => i % 4 !== 3 || x === 255)).toBe(true);
    // told how far it has come, and never that it has gone back
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((p, i) => p >= 0 && p <= 1 && (i === 0 || p >= seen[i - 1]))).toBe(true);
    expect(seen[seen.length - 1]).toBe(1);

    v.setQuality('traced');
    let look: Uint8ClampedArray | null = null;
    v.onFrame = () => { if (v.traceSamples > 200) look ??= onScreen(v); };
    await until(() => look !== null);
    const down = (await opened(picture, W, H)).data;
    expect(apart(down, look!)).toBeLessThan(2);
    // which says something only if a raster frame is further off
    v.setQuality('draft');
    let raster: Uint8ClampedArray | null = null;
    v.onFrame = () => { raster = onScreen(v); };
    await still(v);
    expect(apart(down, raster!)).toBeGreaterThan(apart(down, look!) * 1.5);
  });

  it('leaves the page as it was, while it is made and after', async () => {
    const v = await open('final', { sharpAtRest: true });
    const canvas = v['ctx'].canvas;
    const pixels = FULL * 4;
    await until(() => v.renderer.renderPixels === pixels);
    await still(v);
    // a canvas is read in the tick it was drawn in, or is blank
    let look: Uint8ClampedArray | null = null;
    v.onFrame = () => { look = onScreen(v); };
    v.renderer.requestRender();
    await until(() => look !== null);
    await still(v);
    const was = look!;
    const widths = new Set<number>(), frames = new Set<number>();
    await v.picture({ longEdge: 700, samples: 24, onProgress: () => { widths.add(canvas.width); frames.add(v.frameCount); } });
    // no frame drawn, and the canvas neither sized nor wiped
    expect([...widths]).toEqual([W]);
    expect(frames.size).toBe(1);
    expect(canvas.width).toBe(W);
    look = null;
    await until(() => look !== null);
    await still(v);
    expect(v.renderer.tracing).toBe(false);
    expect(v.renderer.renderPixels).toBe(pixels);
    expect(apart(look!, was)).toBeLessThan(0.5);
  });

  it('is of the piece alone: no marks, no focus helper, and nothing dimmed round a selection', async () => {
    const v = await open('draft');
    const plain = await opened(await v.picture({ longEdge: 400, samples: 8 }));
    v.setAnchors([{ position: [0, 0, 0], axis: [0, 0, 1], tangent: [1, 0, 0] } as never], 5);
    v.setFocusHelper(true);
    v.setDebug(1);
    v.setSelection(v.renderer['groups'].map((g, i) => new Float32Array(g.instanceCount).fill(i ? 0 : 1)));
    await still(v);
    const marked = await opened(await v.picture({ longEdge: 400, samples: 8 }));
    // the same samples of the same view are the same picture
    expect(apart(marked.data, plain.data)).toBeLessThan(0.02);
  });

  it('can be called off, and another asked for after', async () => {
    const v = await open('final', { traceAtRest: true, fillTrace: true });
    const off = new AbortController();
    const picture = v.picture({ longEdge: 1200, samples: 1000, onProgress: (p) => { if (p > 0) off.abort(); }, signal: off.signal });
    await expect(picture).rejects.toMatchObject({ name: 'AbortError' });
    // the view goes back to what it does at rest
    await until(() => v.renderer.tracing);
    expect(v['ctx'].canvas.width).toBe(W);
    const already = AbortSignal.abort();
    await expect(v.picture({ signal: already })).rejects.toMatchObject({ name: 'AbortError' });
    const next = await opened(await v.picture({ longEdge: 400, samples: 4 }));
    expect(next.width).toBe(400);
  });

  it('is one at a time, and of something', async () => {
    const v = await open('draft');
    const first = v.picture({ longEdge: 600, samples: 16 });
    await expect(v.picture({ longEdge: 600, samples: 16 })).rejects.toThrow(/already/);
    expect((await opened(await first)).width).toBe(600);
    v.setInstanced([]);
    await expect(v.picture({ longEdge: 600, samples: 16 })).rejects.toThrow(/nothing/);
  });

  it('keeps its size when the page changes its own, which follows after', async () => {
    const v = await open('draft', { sharpAtRest: true });
    let sized = false;
    const picture = await opened(await v.picture({ longEdge: 800, samples: 40, onProgress: () => {
      if (sized) return;
      sized = true;
      host().style.width = '400px';
      v.setRenderScale(0.5);
    } }));
    expect([picture.width, picture.height]).toEqual([800, 600]);
    await until(() => v['ctx'].canvas.width === 200);
    await still(v);
    expect(v.renderer.renderPixels).toBe(200 * 120);
  });

  it('has in it what was changed while it was being made, and all of it', async () => {
    const v = await open('draft');
    v.setExposure(2);
    await still(v);
    const bright = await opened(await v.picture({ longEdge: 400, samples: 12 }));
    v.setExposure(1);
    await still(v);
    let changed = false;
    const late = await opened(await v.picture({ longEdge: 400, samples: 12, onProgress: (p) => {
      if (changed || p < 0.3) return;
      changed = true;
      v.setExposure(2);
      v.setQuality('final');
    } }));
    expect(changed).toBe(true);
    expect(apart(late.data, bright.data)).toBeLessThan(0.02);
  });

  it('waits for a piece that is still being made ready', async () => {
    const v = await open('draft');
    v.setInstanced([]);
    v.setInstanced(pieces());
    expect(v.renderer.settling || v.renderer.pending).toBe(true);
    const now = await opened(await v.picture({ longEdge: 400, samples: 8 }));
    await still(v);
    const after = await opened(await v.picture({ longEdge: 400, samples: 8 }));
    expect(apart(now.data, after.data)).toBeLessThan(0.02);
    await tick();
  });
});
