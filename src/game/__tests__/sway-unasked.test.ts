import { describe, expect, it } from 'vitest';
import golden from './sway-unasked-golden.json';
import { unaskedDigest } from './unasked-text';

// A game whose groups do not sway (v0.50.0) goes through the builds it went through at v0.49.0. The pixels are held by
// the GPU suite's goldens (`unasked.gpu.test.ts`, `cleargolden.gpu.test.ts`, `cardsgolden.gpu.test.ts`,
// `painted-unasked.gpu.test.ts`, `focusgolden.gpu.test.ts` and the rest), which need a GPU. This is what can be held
// without one: the text of every shader that existed, over every setting of the ladder and the looks and every kind
// of group, and the declarations of the layouts they are made over, each hashed from the code as it stood at v0.49.0
// (`ddf5f6e`) by running `unasked-text.ts` against an archive of that tag. A build whose text is the same, over the same
// layouts, compiles to the same program, so none of it can have moved a pixel. What it cannot hold is the frame's
// order of draws and the pipeline a group is handed, which are the renderer's code and not text: those wait for the
// goldens above, and the hand-back of v0.50.0 says so.
describe('a game whose groups do not sway', () => {
  const now = unaskedDigest();
  const keys = Object.keys(golden);

  it('is held to a good many builds, so a golden that came out empty is not read as a pass', () => {
    // 32 settings of the ladder and the looks, each of five kinds of group (a sixth, painted, in toon only) and the
    // mirror's, and the grass's two, all of them; and the shader module's own strings and the layouts
    expect(keys.length).toBeGreaterThan(400);
    expect(keys.filter((k) => k.startsWith('scene.')).length).toBeGreaterThanOrEqual(390);
    expect(keys.filter((k) => k.startsWith('layout.')).length).toBe(10);
  });

  it('compiles every shader that existed from the text it had at v0.49.0, to the byte', () => {
    const moved = keys.filter((k) => now[k] !== (golden as Record<string, string>)[k]);
    expect(moved).toEqual([]);
  });

  it('is laid out as it was: the vertex buffers and the bind groups the builds are made over', () => {
    for (const k of keys.filter((key) => key.startsWith('layout.'))) {
      expect(now[k], k).not.toBe('missing');
      expect(now[k], k).toBe((golden as Record<string, string>)[k]);
    }
  });
});
