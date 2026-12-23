import { describe, expect, it } from 'vitest';
import { Assembly } from '../assembly';
import { MeshDistance } from '../../mesh/nearest';
import { blendParts, blendRequest, type BlendRequest } from '../blend';
import { fromBasis, identity, multiply, rotationAbout, translation } from '../../geom/transform';
import { ring } from '../../pattern/symmetry';
import { line, bow } from '../../geom/curve';
import { wire } from '../../parts/wire';
import { stem } from '../../parts/stem';
import { shank } from '../../parts/ring';
import { setting } from '../../parts/setting';
import { leaf } from '../../parts/leaf';
import { bar, disc } from '../../parts/panel';
import { bead } from '../../parts/fastener';

/**
 * The work a blend does, counted: distance lookups and triangles made. Counts
 * do not vary with how busy the machine is, so a change that makes a blend
 * much dearer, or much coarser, shows here.
 */

/** A band with a setting on its crown. */
function solitaire() {
  const a = new Assembly();
  const band = a.place(shank({ size: 17, width: 2.6, thickness: 1.8, shoulder: 0.55 }));
  a.connect(band.anchor('crown'), setting({ width: 7, style: 'claw', claws: 6, height: 3.2 }), 'seat');
  return a;
}

/** A twig forked twice, the same wire throughout. */
function fork() {
  const twig = wire({ path: bow([0, 0, 0], [14, 0, 0], 1.4), radius: 1, tipScale: 0.8, sections: 24 });
  const a = new Assembly();
  a.place(twig);
  for (const turn of [0.45, -0.45]) a.place(twig, multiply(translation([14, 0, 0]), rotationAbout([0, 0, 1], turn)));
  return a;
}

/** Leaves round a disc they grow from. */
function whorl() {
  const a = new Assembly();
  a.place(disc({ radius: 4, thickness: 1.8, bevel: 0.4 }));
  const blade = leaf({ length: 16, width: 6, thickness: 0.6, shape: 'lanceolate' });
  const one = new Assembly();
  one.place(blade);
  a.repeat(one, ring(5, 2.5));
  return a;
}

/** A pin with a head at each end, turned about in a ring of them: copies of one join many times over. */
function umbel() {
  const stalk = stem({ path: line([0, 0, 0], [9, 0, 0]), radius: 0.5, tipScale: 1, sections: 20, sides: 8 });
  const head = bead({ radius: 1.1 });
  const pin = new Assembly();
  pin.place(head);
  pin.place(stalk);
  pin.place(head, translation([9, 0, 0]));
  const a = new Assembly();
  a.repeat(pin, ring(7, 20));
  return a;
}

/** A cross of two bars on an upright. */
function cross() {
  const a = new Assembly();
  const post = bar({ length: 7, width: 2.2, thickness: 2.2, bevel: 0.35, bore: 0.8 });
  a.place(post, fromBasis([0, 0, 0], [0, 0, 1], [0, 1, 0], [-1, 0, 0]));
  a.place(bar({ length: 4.4, width: 2.2, thickness: 2.2, bevel: 0.35, bore: 0.8 }), identity());
  return a;
}

const count = (request: BlendRequest) => {
  const answer = blendParts(request);
  return { lookups: answer.lookups, triangles: answer.triangles, meshes: answer.meshes.length, of: Array.from(answer.of), answer };
};

const RECORDED: Array<[string, () => Assembly, { lookups: number; triangles: number }]> = [
  ['solitaire', solitaire, { lookups: 44927, triangles: 17922 }],
  ['fork', fork, { lookups: 6662, triangles: 2832 }],
  ['whorl', whorl, { lookups: 33268, triangles: 30122 }],
  ['umbel', umbel, { lookups: 7181, triangles: 3416 }],
  ['cross', cross, { lookups: 34631, triangles: 8198 }],
];

describe('blendParts: the work it does', () => {
  for (const [name, make, recorded] of RECORDED) {
    it(`${name} is within a tenth of what was recorded`, () => {
      const got = count(blendRequest(make(), 1, 'gold'));
      expect(got.meshes).toBeGreaterThan(0);
      for (const key of ['lookups', 'triangles'] as const) {
        expect(got[key], key).toBeGreaterThan(recorded[key] * 0.9);
        expect(got[key], key).toBeLessThan(recorded[key] * 1.1);
      }
    });
  }

  it('works a repeated join out once, and as it would have alone', () => {
    const request = blendRequest(umbel(), 1, 'gold');
    const { of, answer } = count(request);
    // a head, the stalk and the other head; and every other pin is those three again
    expect(answer.meshes).toHaveLength(3);
    for (let i = 3; i < of.length; i++) expect(of[i]).toBe(of[i % 3]);

    // the last pin alone, so that nothing is shared with it
    const last = request.placements.length - 3;
    const alone = blendParts({ ...request, placements: request.placements.slice(last) });
    const one = answer.meshes[of[last + 1]], other = alone.meshes[alone.of[1]];
    // what shows of the stalk: deep in a head two of its facets can be as near
    // as each other, and which is taken is a matter of rounding. So is whether an
    // edge on the very limit is cut, so it is the surfaces that are held together
    const inHead = (x: number, y: number, z: number) => Math.min(Math.hypot(x, y, z), Math.hypot(x - 9, y, z)) < 1.1;
    const surface = new MeshDistance(other);
    let apart = 0, compared = 0;
    for (const v of new Set(one.indices)) {
      const [x, y, z] = one.positions.subarray(v * 3, v * 3 + 3);
      if (inHead(x, y, z)) continue;
      compared++;
      surface.nearest(x, y, z);
      apart = Math.max(apart, Math.abs(surface.distance));
    }
    expect(compared).toBeGreaterThan(100);
    expect(apart).toBeLessThan(0.02);
  });
});
