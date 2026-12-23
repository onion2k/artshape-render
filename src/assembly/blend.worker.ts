/**
 * Blending off the main thread. It takes from a tenth of a second to several,
 * and on the main thread that is time in which the page can neither draw a
 * frame nor take a keystroke.
 *
 * The worker keeps the meshes it has been sent, by number, and what it has
 * made of them, so an edit to one part does not resend or re-index the rest.
 * A newer ask overtakes an older one: the work stops now and then to read its
 * messages, and lets the old one go.
 */

import { blendCache, blendSteps, type BlendAnswer, type BlendRequest } from './blend';
import type { Mesh } from '../mesh/types';

export type BlendMessage =
  | {
    type: 'ask';
    token: number;
    /** The meshes this worker has not been sent, each with its number. */
    meshes: Array<{ id: number; mesh: Mesh }>;
    /** Numbers it may forget. */
    forget: number[];
    /** As a request's, but `mesh` is a mesh's number. */
    placements: BlendRequest['placements'];
    strength: number;
  }
  | { type: 'drop' };

export interface BlendResponse {
  token: number;
  answer?: BlendAnswer;
  error?: string;
}

/** The longest it works without looking to see whether it has been overtaken, in milliseconds. */
const SLICE = 25;

/** Let the messages that have arrived be read. A timer would do, but is held to 4 ms. */
const pause = () => new Promise<void>((done) => {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => { channel.port1.close(); done(); };
  channel.port2.postMessage(null);
});

/** What the worker does with a message: a function of its own, so that it can be run without a worker. */
export function blendHandler(post: (response: BlendResponse) => void): (message: BlendMessage) => Promise<void> {
  const held = new Map<number, Mesh>();
  const cache = blendCache();
  let wanted = 0;

  return async (message) => {
    if (message.type === 'drop') { wanted = 0; return; }
    const { token, strength } = message;
    wanted = token;
    for (const { id, mesh } of message.meshes) held.set(id, mesh);
    for (const id of message.forget) held.delete(id);
    try {
      // the request is taken now, before anything can be forgotten from under it
      const numbers = [...new Set(message.placements.map((p) => p.mesh))];
      const at = new Map(numbers.map((id, i) => [id, i]));
      const request: BlendRequest = {
        strength,
        meshes: numbers.map((id) => held.get(id)!),
        placements: message.placements.map((p) => ({ ...p, mesh: at.get(p.mesh)! })),
      };
      // give way at once: another ask may be waiting behind this one
      await pause();
      const steps = blendSteps(request, cache);
      let since = performance.now();
      for (;;) {
        if (wanted !== token) return;
        const step = steps.next();
        if (step.done) { post({ token, answer: step.value }); return; }
        if (performance.now() - since > SLICE) {
          await pause();
          since = performance.now();
        }
      }
    } catch (error) {
      if (wanted === token) post({ token, error: error instanceof Error ? error.message : String(error) });
    }
  };
}

// in a worker there is somebody to listen to; under node, in a test, there is not
if (typeof addEventListener === 'function' && typeof document === 'undefined') {
  const handle = blendHandler((response) => postMessage(response));
  addEventListener('message', (e: MessageEvent<BlendMessage>) => { void handle(e.data); });
}
