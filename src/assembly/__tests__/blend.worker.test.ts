import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Assembly } from '../assembly';
import { blendParts, blendRequest } from '../blend';
import { createBlender } from '../blend.client';
import { blendHandler, type BlendMessage, type BlendResponse } from '../blend.worker';
import { identity, translation } from '../../geom/transform';
import { sphere } from '../../mesh/__tests__/nearest-solids';
import { meshBounds, type Part } from '../../parts/types';
import type { Mesh } from '../../mesh/types';

const asPart = (mesh: Mesh): Part => ({ name: 'p', mesh, bounds: meshBounds(mesh), anchors: [] });
const big = asPart(sphere(4, 48, 24)), small = asPart(sphere(2.5, 40, 20)), other = asPart(sphere(3, 40, 20));

function pair(second: Part = small, gap = 5) {
  const a = new Assembly();
  a.place(big, identity());
  a.place(second, translation([gap, 0, 0]));
  return a;
}

/** A Worker that keeps what it is sent, and runs the real handler on it when told to. */
class FakeWorker {
  static made: FakeWorker[] = [];
  sent: BlendMessage[] = [];
  onmessage: ((e: { data: BlendResponse }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  terminated = false;
  replies: BlendResponse[] = [];
  private handle = blendHandler((r) => this.replies.push(structuredClone(r)));
  private done = 0;
  constructor() { FakeWorker.made.push(this); }
  postMessage(m: BlendMessage) { this.sent.push(structuredClone(m)); }
  terminate() { this.terminated = true; }
  /** Hand the handler what has arrived, all at once, as a queue of messages would be. */
  async work() {
    const running = this.sent.slice(this.done).map((m) => this.handle(m));
    this.done = this.sent.length;
    await Promise.all(running);
  }
  deliver(r: BlendResponse) { this.onmessage!({ data: r }); }
  flush() { for (const r of this.replies.splice(0)) this.deliver(r); }
}

beforeEach(() => { FakeWorker.made = []; vi.stubGlobal('Worker', FakeWorker); });
afterEach(() => vi.unstubAllGlobals());

const asked = (w: FakeWorker) => w.sent.filter((m) => m.type === 'ask') as Array<Extract<BlendMessage, { type: 'ask' }>>;

describe('the blend worker', () => {
  it('gives the same answer as blendParts on the same request', async () => {
    const request = blendRequest(pair(), 1, 'gold');
    const got: BlendResponse[] = [];
    await blendHandler((r) => got.push(r))({
      type: 'ask', token: 1, forget: [], strength: 1,
      meshes: request.meshes.map((mesh, id) => ({ id, mesh })), placements: request.placements,
    });
    expect(got).toHaveLength(1);
    const want = blendParts(request);
    expect(got[0].token).toBe(1);
    expect(got[0].answer!.of).toEqual(want.of);
    expect(got[0].answer!.triangles).toBe(want.triangles);
    got[0].answer!.meshes.forEach((m, i) => {
      expect(m.positions).toEqual(want.meshes[i].positions);
      expect(m.normals).toEqual(want.meshes[i].normals);
      expect(m.indices).toEqual(want.meshes[i].indices);
    });
  });

  it('lets go of an ask that a newer one overtakes', async () => {
    // slow enough that it has to give way part way through
    const slow = new Assembly();
    const mesh = sphere(4, 160, 80);
    for (let i = 0; i < 6; i++) slow.place(asPart({ ...mesh }), translation([i * 5, i * 0.1, 0]));
    const request = blendRequest(slow, 1, 'gold');
    const got: BlendResponse[] = [];
    const handle = blendHandler((r) => got.push(r));
    const ask = (token: number, placements = request.placements): BlendMessage => ({
      type: 'ask', token, forget: [], strength: 1, placements,
      meshes: token === 1 ? request.meshes.map((m, id) => ({ id, mesh: m })) : [],
    });
    const first = handle(ask(1));
    const second = handle(ask(2, request.placements.slice(0, 2)));
    await Promise.all([first, second]);
    expect(got.map((r) => r.token)).toEqual([2]);
  });

  it('posts nothing once told to drop what it is doing', async () => {
    const request = blendRequest(pair(), 1, 'gold');
    const got: BlendResponse[] = [];
    const handle = blendHandler((r) => got.push(r));
    const first = handle({ type: 'ask', token: 1, forget: [], strength: 1, meshes: request.meshes.map((mesh, id) => ({ id, mesh })), placements: request.placements });
    handle({ type: 'drop' });
    await first;
    expect(got).toEqual([]);
  });
});

describe('createBlender', () => {
  it('asks its worker and puts the answer into the assembly', async () => {
    const blender = createBlender();
    const a = pair();
    const out = blender.ask(a, 1, 'gold');
    const worker = FakeWorker.made[0];
    await worker.work();
    worker.flush();
    const got = (await out)!;
    expect(got.placements[0].part.mesh).not.toBe(big.mesh);
    expect(got.placements[0].part.mesh.positions.length).toBeGreaterThanOrEqual(big.mesh.positions.length);
    expect(got.placements[1].matrix).toBe(a.placements[1].matrix);
  });

  it('resolves an overtaken ask to null, and gives a late old answer to nobody', async () => {
    const blender = createBlender();
    const first = blender.ask(pair(), 1, 'gold');
    const worker = FakeWorker.made[0];
    // the first answer is on its way back when the second ask is made
    await worker.work();
    const late = worker.replies.splice(0);
    expect(late).toHaveLength(1);
    let second: unknown = 'waiting';
    const promise = blender.ask(pair(other), 1, 'gold').then((a) => (second = a));
    expect(await first).toBeNull();
    for (const r of late) worker.deliver(r);
    await Promise.resolve();
    expect(second).toBe('waiting');
    await worker.work();
    worker.flush();
    await promise;
    expect((second as Assembly).placements[1].part.name).toBe('p');
    expect((second as Assembly).placements[1].part.mesh.positions.length).toBeGreaterThanOrEqual(other.mesh.positions.length);
  });

  it('resolves null when dropped, and tells the worker to let go', async () => {
    const blender = createBlender();
    const out = blender.ask(pair(), 1, 'gold');
    blender.drop();
    expect(await out).toBeNull();
    expect(FakeWorker.made[0].sent.at(-1)).toEqual({ type: 'drop' });
  });

  it('sends a mesh once, and says which to forget', async () => {
    const blender = createBlender();
    blender.ask(pair(), 1, 'gold');
    blender.ask(pair(small, 5.5), 1, 'gold');
    blender.ask(pair(other), 1, 'gold');
    blender.ask(pair(small), 1, 'gold');
    const [one, two, three, four] = asked(FakeWorker.made[0]);
    expect(one.meshes).toHaveLength(2);
    expect(two.meshes).toHaveLength(0);
    expect(two.forget).toEqual([]);
    expect(three.meshes).toHaveLength(1);
    expect(three.forget).toEqual([one.meshes[1].id]);
    // forgotten, so it has to be sent again
    expect(four.meshes).toHaveLength(1);
    expect(four.forget).toEqual([three.meshes[0].id]);
    expect(FakeWorker.made).toHaveLength(1);
  });

  it('says when the worker fails, and stops its worker when disposed', async () => {
    const blender = createBlender();
    const failing = blender.ask(pair(), 1, 'gold');
    FakeWorker.made[0].onerror!({ message: 'out of memory' });
    await expect(failing).rejects.toThrow('out of memory');
    const out = blender.ask(pair(), 1, 'gold');
    blender.dispose();
    expect(await out).toBeNull();
    expect(FakeWorker.made[0].terminated).toBe(true);
  });
});
