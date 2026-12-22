import { describe, expect, it } from 'vitest';
import { analyseConnectivity, type PlacedMeshes } from '../connectivity';
import { identity, translation } from '../../geom/transform';
import { MeshBuilder } from '../../mesh/types';

/** A closed cube of the given side length, centred at the origin. */
function cube(side: number) {
  const h = side / 2;
  const mb = new MeshBuilder();
  const pts: [number, number, number][] = [
    [-h, -h, -h], [h, -h, -h], [h, h, -h], [-h, h, -h],
    [-h, -h, h], [h, -h, h], [h, h, h], [-h, h, h],
  ];
  for (const [x, y, z] of pts) mb.vertex(x, y, z, 0, 0, 1, 0, 0);
  const faces = [
    [0, 1, 2], [0, 2, 3], // bottom
    [4, 6, 5], [4, 7, 6], // top
    [0, 4, 5], [0, 5, 1], // -y
    [3, 2, 6], [3, 6, 7], // +y
    [0, 3, 7], [0, 7, 4], // -x
    [1, 5, 6], [1, 6, 2], // +x
  ];
  for (const [a, b, c] of faces) mb.triangle(a, b, c);
  return mb.build();
}

function placed(mesh: ReturnType<typeof cube>, matrix = identity()): PlacedMeshes['placements'][number] {
  return { part: { mesh }, matrix };
}

describe('analyseConnectivity: trivial inputs', () => {
  it('an empty assembly has no bodies', () => {
    const r = analyseConnectivity({ placements: [] });
    expect(r.bodies).toBe(0);
    expect(r.floating).toBe(0);
    expect(r.bodyOf).toHaveLength(0);
  });

  it('a single placement is its own body of size 1 — and counts as "floating", by this report\'s own definition', () => {
    // floating means "the only placement in its body", which is trivially
    // true for a lone part with nothing else in the assembly to touch
    const r = analyseConnectivity({ placements: [placed(cube(2))] });
    expect(r.bodies).toBe(1);
    expect(r.floating).toBe(1);
    expect(r.largest).toBe(1);
  });

  it('reports a non-negative timing', () => {
    const r = analyseConnectivity({ placements: [placed(cube(2))] });
    expect(r.ms).toBeGreaterThanOrEqual(0);
  });
});

describe('analyseConnectivity: intersection', () => {
  it('two overlapping cubes are one body', () => {
    const mesh = cube(2);
    const r = analyseConnectivity({
      placements: [placed(mesh), placed(mesh, translation([1, 0, 0]))], // half-overlap
    });
    expect(r.bodies).toBe(1);
    expect(r.floating).toBe(0);
  });

  it('two cubes far apart are two separate, floating bodies', () => {
    const mesh = cube(2);
    const r = analyseConnectivity({
      placements: [placed(mesh), placed(mesh, translation([100, 0, 0]))],
    });
    expect(r.bodies).toBe(2);
    expect(r.floating).toBe(2);
    expect(r.largest).toBe(1);
  });

  it('three cubes in a chain (A touches B, B touches C, A and C do not) are one body', () => {
    const mesh = cube(2);
    const r = analyseConnectivity({
      placements: [
        placed(mesh, translation([0, 0, 0])),
        placed(mesh, translation([1.9, 0, 0])),
        placed(mesh, translation([3.8, 0, 0])),
      ],
    });
    expect(r.bodies).toBe(1);
  });
});

describe('analyseConnectivity: tolerance', () => {
  it('two cubes within tolerance of each other (not touching) still merge', () => {
    const mesh = cube(2);
    // cubes span [-1,1]; a gap of 2.05 leaves a 0.05mm gap, comfortably
    // inside the default 0.1mm tolerance
    const r = analyseConnectivity({
      placements: [placed(mesh), placed(mesh, translation([2.05, 0, 0]))],
    });
    expect(r.bodies).toBe(1);
  });

  it('two cubes well outside tolerance do not merge', () => {
    const mesh = cube(2);
    const r = analyseConnectivity({
      placements: [placed(mesh), placed(mesh, translation([3, 0, 0]))],
    }, { tolerance: 0.1 });
    expect(r.bodies).toBe(2);
  });

  it('a larger explicit tolerance merges a gap the default would not', () => {
    const mesh = cube(2);
    const gapped = { placements: [placed(mesh), placed(mesh, translation([3, 0, 0]))] };
    expect(analyseConnectivity(gapped, { tolerance: 0.1 }).bodies).toBe(2);
    expect(analyseConnectivity(gapped, { tolerance: 1.5 }).bodies).toBe(1);
  });
});

describe('analyseConnectivity: containment', () => {
  it('a small cube fully inside a larger one, with no surface crossing, is one body', () => {
    const outer = cube(10);
    const inner = cube(2); // comfortably inside [-5, 5]
    const r = analyseConnectivity({ placements: [placed(outer), placed(inner)] });
    expect(r.bodies).toBe(1);
    expect(r.floating).toBe(0);
  });

  it('a part is not inside an open surface it stands clear of', () => {
    // A solder fillet is open where it meets the metal, so a ray from a part
    // across the piece can cross it once and read as inside. A blossom's petal
    // was joined to a speck of solder six millimetres away by that.
    const sheet = new MeshBuilder();
    for (const [x, y, z] of [[10, -20, -20], [10, 20, -20], [10, 20, 20], [10, -20, 20]]) sheet.vertex(x, y, z, 1, 0, 0, 0, 0);
    sheet.triangle(0, 1, 2);
    sheet.triangle(0, 2, 3);
    const r = analyseConnectivity({ placements: [placed(cube(2)), placed(sheet.build())] });
    expect(r.bodies).toBe(2);
    expect(r.floating).toBe(2);
  });

  it('a part with no geometry holds nothing and is held by nothing, wherever it falls in the list', () => {
    const empty = new MeshBuilder().build();
    const r = analyseConnectivity({
      placements: [placed(empty), placed(cube(10)), placed(empty), placed(cube(2)), placed(empty)],
    });
    expect(r.bodyOf[3]).toBe(r.bodyOf[1]);
    expect(r.bodies).toBe(4);
    expect(r.floatingPlacements).toEqual([0, 2, 4]);
  });
});

describe('analyseConnectivity: what it costs', () => {
  /** A closed ball of `rings` by twice as many sides: enough triangles for a cost to show. */
  function ball(radius: number, rings: number) {
    const mb = new MeshBuilder();
    const sides = rings * 2;
    const index = (r: number, s: number) => (r === 0 ? 0 : r === rings ? 1 : 2 + (r - 1) * sides + (s % sides));
    mb.vertex(0, 0, radius, 0, 0, 1, 0, 0);
    mb.vertex(0, 0, -radius, 0, 0, -1, 0, 0);
    for (let r = 1; r < rings; r++) for (let s = 0; s < sides; s++) {
      const a = (r / rings) * Math.PI, b = (s / sides) * Math.PI * 2;
      const n = [Math.sin(a) * Math.cos(b), Math.sin(a) * Math.sin(b), Math.cos(a)];
      mb.vertex(n[0] * radius, n[1] * radius, n[2] * radius, n[0], n[1], n[2], 0, 0);
    }
    for (let r = 0; r < rings; r++) for (let s = 0; s < sides; s++) {
      if (r > 0) mb.triangle(index(r, s), index(r + 1, s), index(r, s + 1));
      if (r < rings - 1) mb.triangle(index(r, s + 1), index(r + 1, s), index(r + 1, s + 1));
    }
    return mb.build();
  }

  /** `count` of a mesh on a square lattice of the given pitch. */
  const lattice = (mesh: ReturnType<typeof cube>, count: number, pitch: number): PlacedMeshes => {
    const side = Math.ceil(Math.sqrt(count));
    return { placements: Array.from({ length: count }, (_, i) => placed(mesh, translation([(i % side) * pitch, Math.floor(i / side) * pitch, 0]))) };
  };

  // The limit stands well clear of both sides: on the machine these were written
  // on, 0.1 s and 0.4 s now, and 7.7 s and 6.0 s before either was looked at. A
  // runner several times slower still passes, and either cost put back does not.
  it('parts standing apart are not each looked for among every triangle of the piece', () => {
    const r = analyseConnectivity(lattice(ball(1, 16), 196, 5));
    expect(r.bodies).toBe(196);
    expect(r.ms).toBeLessThan(3000);
  });

  it('parts close but clear of each other are told apart without measuring every pair of triangles', () => {
    const r = analyseConnectivity(lattice(ball(0.5, 24), 36, 1.12));
    expect(r.bodies).toBe(36);
    expect(r.ms).toBeLessThan(3000);
  });
});

describe('analyseConnectivity: bodyOf and floatingPlacements', () => {
  it('bodyOf has one entry per placement, and groups touching placements under the same id', () => {
    const mesh = cube(2);
    const r = analyseConnectivity({
      placements: [
        placed(mesh, translation([0, 0, 0])),
        placed(mesh, translation([1.9, 0, 0])), // touches placement 0
        placed(mesh, translation([100, 0, 0])), // isolated
      ],
    });
    expect(r.bodyOf).toHaveLength(3);
    expect(r.bodyOf[0]).toBe(r.bodyOf[1]);
    expect(r.bodyOf[2]).not.toBe(r.bodyOf[0]);
  });

  it('floatingPlacements lists exactly the indices in a body of size 1', () => {
    const mesh = cube(2);
    const r = analyseConnectivity({
      placements: [
        placed(mesh, translation([0, 0, 0])),
        placed(mesh, translation([1.9, 0, 0])),
        placed(mesh, translation([100, 0, 0])),
      ],
    });
    expect(r.floatingPlacements).toEqual([2]);
  });
});

describe('analyseConnectivity: stride', () => {
  it('a coarser stride still finds an obvious, large overlap', () => {
    const mesh = cube(2);
    const r = analyseConnectivity(
      { placements: [placed(mesh), placed(mesh, translation([0.5, 0, 0]))] },
      { stride: 4 },
    );
    expect(r.bodies).toBe(1);
  });
});
