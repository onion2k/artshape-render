# Group sway

The grass bends in the wind and the trees, bushes and flowers beside it
stand dead still, which is the stillest thing in the picture. A game places
its scenery once and the renderer's groups draw it, so the bend has to be the
renderer's. A group may now ask to `sway`: its placements bend in the same
wind the grass does, with nothing changed for a game that does not.

## What is asked for

`GameGroup.sway?: GroupSway`, three numbers:

- `strength`: how far the top bends, in the mesh's own units, in a wind of
  strength one at a gust's peak. At least nought; nought is no sway at all.
- `from`: the height in the mesh, again its own units, below which nothing
  moves. Default nought. A trunk's foot is `from`'s to keep still.
- `height`: the height at which it bends in full. Above `from`.

A mesh's height is its own z, and a placement's scale carries it into the
world, so one tree mesh instanced at any size bends in proportion to it.

A group that asks is refused by name, at `setStatic` and `setDynamic`, if its
numbers are not what they say (a `strength` below nought or not a number, a
`from` below nought, a `height` not above `from`), or if it also has patterns
of a flow kind, a ground `texture`, a `card` or `paint`: each of those is a
build of its own and none is needed with sway yet. It may have `materials` or
an `albedo`, and patterns of the kinds that do not flow.

Its wind and its clock are the renderer's own, `GameRenderer.wind` and
`GameRenderer.time`, which the grass reads. `economy.wind === false` holds it
still, as it holds the grass, and a still wind (a strength of nought) does.

## The sum

`swayAt(sway, wind, time, originX, originY, h)` in `sway.ts` gives the
displacement along the ground, in the mesh's own units, of a vertex `h` above
its placement's origin (the placement's world x and y):

    along the wind × strength × weight(h) × windStrength × (LEAN + GUST × gust(origin, time))

- **The direction** is the wind's, as the grass leans: `Wind.direction`
  normalised, and across it nothing.
- **The weight** is nought at and below `from`, one at and above `height`,
  and the square of the share of the way up between, so a foot does not
  move, a crown does, and the middle goes gently.
- **The gust** is the grass's own (`gust` in `grass.ts`: two octaves of value
  noise over the ground, carried downwind at the gust's speed), read once at
  the placement's origin, so a tree bends as one thing and a neighbour a
  gust's size away is at another phase. `LEAN` (a quarter) is the steady
  lean and `GUST` (three quarters) what the gust adds to it, the grass's
  own split (`bend` in `grass.ts`), so they sum to at most one, `SWAY_BOUND`.
  The grass's quick flutter is not in it: a tree's top does not shiver.
- **Nought, exactly,** in a still wind (a strength of nought or less), at a
  `strength` of nought, and at or below `from`.
- **Never more** than `strength × windStrength × SWAY_BOUND`, which is
  `swayReach`: what a game grows a shadow's box by, since the renderer holds
  no bounds of a group and the box it fits the sun's map to is the game's.

## How it is drawn

The hash and the value noise the gust is made of were the grass's WGSL; they
are now spliced into the grass shader from `grass.ts`, where their
TypeScript twins already were (the grass shader's text is the same to the
byte), and `sway.ts` builds the sum's WGSL, `swayShift`, from the same
constants as `swayAt`, as `wash.ts` does its field. `sway.gpu.test.ts` holds
the two equal at a dozen points on a device.

The bend is applied in the vertex stage, in the world, after the placement
(`swayPlace`): the world position's x and y moved by the sum, times the length
of the placement's up axis, so a scaled placement bends scaled. The normal is
left as it is, the bend being small, and `out.local` is the unbent mesh point,
so patterns stay on the thing. It is the same in every pass that draws the
group: the colour pass, the sun's shadow map, each spot's, and the occlusion's
depth prepass, so a tree's shadow and its contact shade move with it.

The wind and the clock ride in a uniform of their own, written once a frame,
and the group's three numbers in another, written once at upload; both in a
second bind group (group 1, vertex stage), so the frame uniform, the first
bind group and every vertex layout are what they were. A swaying group is
drawn through one of sixteen builds of the scene shader (`SceneVariant.swaying`:
the rungs of the ladder in both looks, with or without patterns, whichever the
first swaying group needs) and two depth pipelines, all compiled when
`setStatic` or `setDynamic` is first handed such a group, and again at four
samples if they have been asked for. `prepare()` says when they are in, and
until then the group is drawn still, as any group is. A static swaying group is
not in the kept frame, as a static flowing one is not: `keep` draws it over the
kept rest each frame.

While the wind is still, or `economy.wind` is false, the group is drawn
through the build it would have had without `sway` and the depth pipeline the
same, so the pixels are the plain group's by construction and the bend costs
nothing. Clear water's mirror of the scene draws a swaying group still.

## What costs nothing

A group with no `sway` is drawn through the builds it was: the text of every
shader that existed is the same to the byte (held by
`sway-unasked.test.ts` against hashes taken from v0.49.0, and by the goldens
that need a GPU), the layouts of the vertex buffers and the first bind group
are the same, and a game that never asks creates no buffer, no bind group
layout and no pipeline for sway.

## Tests

- `sway.test.ts`: the nought cases, along the wind and never across it, the
  bound, determinism, the phase of a placement a gust's size away, the weight's
  curve, the refusals, the packings, and that the WGSL's constants are the
  sum's.
- `sway-unasked.test.ts`: the text and the layouts of what existed, from
  v0.49.0.
- `shaders.test.ts`: the swaying build is a build of its own, with its words
  in no other build.
- `sway.gpu.test.ts`: the WGSL and `swayAt` at a dozen points; a tall thin
  mesh drawn at two times differs in the pixels of its top and not of its
  foot; its shadow differs too; a still wind, a strength of nought and
  `economy.wind` false are the pixels of the same group without `sway`; every
  rung and each antialiasing mode; the occlusion; refusals.
- `perf.gpu.test.ts`: `standard sway`, a few hundred swaying placements
  beside the same scene still.

## As built

- **Files.** `sway.ts` (the sum, `checkSway`, the packings, `SWAY_WGSL`,
  `SWAY_BINDINGS_WGSL`, `SWAY_SPLICES`); `grass.ts` gained the gust's four
  constants and the grass's hash and noise as WGSL (`GRASS_HASH_WGSL`,
  `GROUND_NOISE_WGSL`) which `grass-pass.ts` now interpolates in the places
  the text stood, so the grass shaders are the same to the byte; `shaders.ts`
  gained `SceneVariant.swaying` and `DEPTH_SWAY_WGSL`; `renderer.ts`
  `GameGroup.sway`, `askSway`, `compileSway`, `compileSwayDepth`, `writeSway`
  and `swayLive`.
- **Refusals** (by `checkSway`, at `setStatic` and `setDynamic`): "a group's
  sway strength is a length of nought or more, and this one's is *x*"; "a
  group's sway starts at a height of nought or more, and this one's starts at
  *x*"; "a group's sway bends in full at a height above where it starts (*from*),
  and this one's is *x*"; and, with a flow kind, a ground texture, a card or
  paint: "a group cannot have sway and also a flow kind, a ground texture, a
  card or paint: each is a build of its own and none is needed with sway".
  A strength of nought is let through and is no sway (no builds, no buffers).
- **Where the plan was read one way.** The renderer holds no bounds of a group,
  so there are none to grow: `swayReach` is the most a vertex can move, for the
  game that fits the sun's shadow to a box. The bend is in the mesh's units
  and carried into the world by the placement's up axis, so a scaled
  placement bends scaled. A strength of nought, a still wind and the rung off
  are drawn through the builds the group would have had without `sway` and not
  through the swaying build with nought added, so the pixels are the same by
  construction and not by arithmetic. Clear water's mirror of the scene draws a
  swaying group still. The builds are sixteen a half (with patterns or without)
  and only the half a group needs is compiled.
- **What the node suite holds of "nothing changes for a game that does not
  ask":** `sway-unasked.test.ts` holds the text of every shader that existed
  at v0.49.0 (the scene shader in 416 settings, the grass's, the clear pass's,
  the depth passes and the rest of what `shaders.ts` and `grass-pass.ts`
  export) and the declarations of the vertex buffer and bind group layouts
  to hashes taken from v0.49.0. What it cannot hold, and the pixel goldens
  still must, is the order of draws and which pipeline a group is handed.
- **Cost** (apple/metal-3, M4 Pro, 1280x800, run on the tree at 734344a).
  Under 0.01 ms a frame over four hundred boxes three high: 0.007 ms in each
  of the three runs of `npm run perf:gpu` that passed the gate with nothing
  else known to be on the GPU. `standard sway` read 0.63 ms in all three;
  `standard trees`, the same boxes plain, 0.62, 0.63 and 0.62; and `standard
  sway still`, with the wind off the rung, the same as the plain ones. Five
  more runs on a busier machine read from -0.003 to 0.010, so it is about as
  small as the gate can tell from nothing; a sixth, taken while another
  suite had the GPU, was thrown away. The three scenes have no baseline yet,
  so the gate reports them and does not hold them.
