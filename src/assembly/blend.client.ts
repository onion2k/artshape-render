/**
 * The blender, off the main thread.
 *
 * The worker is made here rather than by the page, because `new URL(...,
 * import.meta.url)` resolves against the file it is written in: written in an
 * application, it would look for the worker beside the application's own
 * sources and not find it. The types come through as types only, so importing
 * this does not pull the worker's module in.
 */

import type { Assembly } from './assembly';
import { blendRequest, withBlend } from './blend';
import type { BlendMessage, BlendResponse } from './blend.worker';
import type { Mesh } from '../mesh/types';

export type { BlendMessage, BlendResponse } from './blend.worker';

export interface Blender {
  /** The blended assembly, or null if a newer ask overtook this one. Never rejects because it was overtaken. */
  ask(assembly: Assembly, strength: number, metal: string): Promise<Assembly | null>;
  /** Forget what is in hand: its answer comes back null. */
  drop(): void;
  dispose(): void;
}

interface Pending {
  token: number;
  assembly: Assembly;
  resolve(out: Assembly | null): void;
  reject(error: Error): void;
}

export function createBlender(): Blender {
  const worker = new Worker(new URL('./blend.worker.ts', import.meta.url), { type: 'module' });
  /** The number of every mesh the worker holds. */
  const held = new Map<Mesh, number>();
  let meshes = 0;
  let token = 0;
  let pending: Pending | null = null;
  let disposed = false;

  const post = (message: BlendMessage) => worker.postMessage(message);
  /** Give what is in hand its answer, and hold nothing. */
  const settle = (out: Assembly | null) => {
    pending?.resolve(out);
    pending = null;
  };
  const fail = (message: string) => {
    pending?.reject(new Error(message));
    pending = null;
  };

  worker.onmessage = (e: MessageEvent<BlendResponse>) => {
    // an answer to an older edit is nobody's
    if (!pending || e.data.token !== pending.token) return;
    if (e.data.answer) settle(withBlend(pending.assembly, e.data.answer));
    else fail(e.data.error ?? 'the blend failed');
  };
  worker.onerror = (e) => fail(e.message || 'the blend worker failed');

  return {
    ask(assembly, strength, metal) {
      settle(null);
      if (disposed) return Promise.resolve(null);
      const request = blendRequest(assembly, strength, metal);
      const fresh: Array<{ id: number; mesh: Mesh }> = [];
      const ids = request.meshes.map((mesh) => {
        let id = held.get(mesh);
        if (id === undefined) {
          held.set(mesh, id = ++meshes);
          fresh.push({ id, mesh });
        }
        return id;
      });
      const wanted = new Set(request.meshes);
      const forget: number[] = [];
      for (const [mesh, id] of held) if (!wanted.has(mesh)) { forget.push(id); held.delete(mesh); }
      token++;
      const out = new Promise<Assembly | null>((resolve, reject) => { pending = { token, assembly, resolve, reject }; });
      post({
        type: 'ask', token, meshes: fresh, forget, strength,
        placements: request.placements.map((p) => ({ ...p, mesh: ids[p.mesh] })),
      });
      return out;
    },
    drop() {
      if (disposed || !pending) return;
      settle(null);
      post({ type: 'drop' });
    },
    dispose() {
      disposed = true;
      settle(null);
      worker.terminate();
    },
  };
}
