# artshape-render: working on it

A library, not a game: two renderers over one core, shipped as TypeScript
sources that consumers pin by git tag. The README says what it is and
`TESTING.md` how it is tested; this file says how it is changed. The house
rules in `~/.claude/CLAUDE.md` apply too. Where they speak of a game (a test
API on `window`, a fuzzer, a save), this file says what stands in for each
here, or that nothing does.

## Commands

    npm run typecheck   tsc over every source, GPU tests included (~2 s)
    npm test            the node suite: Vitest, src/**/*.test.ts, jsdom where a DOM is wanted (~5 s)
    npm run test:gpu    the GPU suite: src/**/*.gpu.test.ts in the machine's own Chrome, headless,
                        WebGPU on (vitest.browser.config.ts); VITE_FRAME_DIR=dir writes its frames as PNGs
    npm run perf:gpu    the game path's frame timed on this GPU and held to perf-baseline.json (~5 s)
    npm run perf:gpu:update   writes this GPU's figures as its baseline

There is no `check` script, no pre-commit hook, no lint and no formatter.
Until there are:

- **The quick check** is `npm run typecheck && npm test`. It is what CI runs
  on every push and pull request (`.github/workflows/check.yml`).
- **The full check** is the quick check, `npm run test:gpu` and
  `npm run perf:gpu`. It runs only on a machine
  with a real GPU: a runner's only adapter is SwiftShader, some two hundred
  times slower, so it stays local. Run it before committing anything that
  draws.

## Layout

- **`src/game/` is the game path.** It draws every frame, for a game with
  things moving: `renderer.ts` (`GameRenderer`: groups of instanced
  placements, the look, the economy ladder, shadows, occlusion, fog, post),
  `shaders.ts` (every WGSL string, and the scene shader's variants as module
  constants), `toon.ts` (the toon look's sums: the smooth light's ramp and
  the soft tone, in TypeScript and in WGSL built from the same constants),
  `particles.ts` (the GPU particle pool and sprites), `fog.ts`, `lights.ts`
  and `shadows.ts`. Games import from here.
- **`src/render/` is the still-life renderer.** It draws one piece well and
  redraws only on a change (`renderer.ts`, `viewer.ts`, the path tracer,
  environments in `env.ts`). The game path borrows two things from it:
  `bakeEnvironment` from `env.ts`, and `ContactOcclusion` from `ao.ts`.
- **What both share, and what has no picture:** `gpu/` (device, buffers,
  camera), `geom/`, `mesh/` (the generators, `rounded.ts`: a rounded
  box and rounded profile corners, for a toy's moulded edges, and `lowpoly.ts`: flat-faced
  solids for faceted scenery, with `parts/lowpoly.ts` the trees made of them), `parts/`,
  `pattern/`, `assembly/` and `dsl/`. All of it is pure and runs under node.
- **Parts cast into each other** are `mesh/nearest.ts` (the signed distance to
  a mesh), `assembly/joins.ts` (which parts cross, where and how squarely) and
  `assembly/blend.ts` (the shape they share, and the vertices moved onto it),
  with `blend.worker.ts` and `blend.client.ts` to run it off the thread. Its
  figures are at the top of `blend.ts`, each a share of a blend's width. They
  were tuned together, against the exact shape of crossing cylinders and
  spheres (`blend.test.ts`) and by eye, so a change to one is a change to all.
  `blend.counts.test.ts` holds the work it does, in lookups and triangles, to
  a tenth either way. Nothing blends unless a sketch says `joins cast` or a
  page asks, and the game path never does.
- **The thing without its picture.** A renderer's arithmetic lives in pure
  functions beside it and is tested under node. Examples are `fogUniform`
  and `viewDepth` in `fog.ts`, `sunShadowMatrix` in `shadows.ts`,
  `LightPool` in `lights.ts`, `sceneSource` in `shaders.ts`, `toonRamp`
  and `softTone` in `toon.ts`, and `calibrate.ts` for the viewer. The GPU classes take everything as
  arguments or properties and never read a clock: time comes in as `dt`
  on `frame`.
- **Content** is the consumer's. The only content here is the DSL's
  builtins, the part builders and the environments' presets.
- **What persists** is nothing of the game path's. The still-life viewer
  keeps its calibration verdict in `localStorage` (`calibrate.ts`), which
  is its one persisted shape.
- **The public surface** is every file under `src/`, by the `./*` export
  in `package.json`. A consumer can import anything, so a rename anywhere
  is a breaking change to someone.

## Consumers

Pinned by tag, so nothing changes for a game until it moves its pin. What
each pins today:

| Consumer | Pin | Path used |
| --- | --- | --- |
| bearing | v0.22.1 | game |
| ooerfish | v0.49.0 | game |
| ooergolf | v0.45.0 | game |
| snappy | v0.48.0 | game, with grass |
| chopdrop | v0.25.0 | game |
| pushminer | v0.55.0 | game |
| artshape-game-template | v0.22.2 | game |
| coinpush | v0.16.0 | game |
| artshape (the still-life viewer) | v0.54.0 | render (`Viewer`) |
| heist | v0.15.0 | render (`Viewer`) |
| arena, chess, ooerrace | v0.13.0 | game, and render for stills |

A change to the game path must leave a game that does not ask for it
drawing the same frame to the pixel, and boot no slower. Both can be proved
here with a GPU test.

## Model features

What to copy the shape of:

- **Scenery with no colour:** the faceted trees (`parts/lowpoly.ts`, helpers in `mesh/lowpoly.ts`: `at`, `frustum`, `lump`, and `prism`, `block`, `slab`, `rod`, `dome`, `disc`, `annulus`, `tubeIn` for a building, a jetty or a post). A generator
  returns `{ name, parts: { name, mesh }[] }` and the game colours by part name; chance is a `seed`
  through `seeded`, and `height` scales every dimension evenly so one mesh instances at any height.
  `lowpoly.test.ts` beside each holds the exact triangle counts, the seed, the ground and the height.

- **Something a game sees:** the particles. `particles.ts` is a class that
  takes the device and its capacities in its constructor, compiles its
  pipelines off the main thread into a `ready` promise, and has a fixed
  pool that is never resized. The game hands it plain data (`Emit`, a
  sprite array). `GameRenderer` owns one, exposes `emit`, `setSprites` and
  `setWash`, and gates it on the economy (`particles`). Its tests are
  `particles.test.ts`, which holds the layouts, and `particles.gpu.test.ts`
  and `sprites.gpu.test.ts`, which check pixels. Three things a game may ask
  of it, each off by default to the pixel: a **wash** (`wash.ts`: `Wash`,
  `washVelocity`, the packing and the WGSL built from the same constants,
  held equal by `wash.gpu.test.ts`; at most `WASH_CAPACITY` sources, in the
  update pass only, skipped entirely with none set, a floating particle
  following the air and a falling one hardly, told apart by `gravity`) and a
  **fade** (`Emit.fade`, the colour reached at the end of life by a
  smooth-step of age, flagged in the particle's fifth vec4 so that a particle
  with none is not mixed at all) and a **wind** (`setWind`: one velocity for
  the whole air, in the wash's uniform after the washes, `packWind` and
  `airVelocity` in `wash.ts`, `AIR_WGSL` built beside them and held equal by
  `wind.gpu.test.ts`; the update's drag pulls toward it as closely as
  `washFollow` says; sprites are the game's and are not moved by it; with none
  and no wash the update is skipped as before, held by `wind-golden.json`, pixels
  from before the wind). `wash.test.ts` and `wind.test.ts` hold the field, the
  wind and the packings; `perf:gpu` has the `standard fire` scenes (about 12,000 live).
  A fourth, a **shape** (`Emit.shape`, `'disc'` | `'leaf'` | `'petal'`, and
  `Emit.tumble`, v0.49.0; `docs/specs/particle-shapes.md`): the particle grew
  a sixth vec4 (`SHAPE_CODE`, the tumble's spin and phase drawn from the slot's
  hash in the emit pass) and the emitter a seventh; the vertex stage turns and
  folds the corner into the shape's frame and the fragment measures a signed
  distance there, behind a branch on a flat varying, so a disc's sums are the
  ones they were (a disc pays the larger struct: `standard fire`, 13,800 live,
  3.14 ms to 3.31 on apple/metal-3) (`particlefog-golden.json` and `wind-golden.json` unchanged;
  `particlefog.test.ts`'s text hashes of the two shaders moved to v0.49.0's);
  `shapes.gpu.test.ts` holds the silhouettes, the tumble and a fall of each to
  `shapes-golden.json`. A fifth, **`GameRenderer.particleFog`** (`'behind'` by default, the old
  draw to the pixel; `'own'`): the particles and sprites drawn after the fog
  is laid on the scene, each fogged by its own distance by `fogAhead` (`fog.ts`,
  the closed form of the march with no shadows or cones, its WGSL spliced into
  `ownFogged` in `particles.ts` from the same text as the plain shaders), a
  sprite per fragment and a particle per corner; at four samples a pixel they
  are tested against a depth resolved from the four (`depthResolveSource`)
  and drawn into the resolved colour. Built when first asked for (`askOwnFog`,
  `prepare` waits). `particlefog.test.ts` holds the sum against a numeric
  integral and the old shaders' text by hash; `particlefog.gpu.test.ts` holds
  the pixels, against `particlefog-golden.json` (pixels of v0.24.0 for each
  adapter that has them, skipped and said where none are).
- **A pass over the frame with its maths on the CPU:** fog. `fog.ts` holds
  the record (`Fog`, with `noFog(mmPerUnit)` as the default that costs
  nothing) and the packing (`fogUniform`), and the closed form of the march
  without its maps (`opticalDepth`, `fogAhead`, and their WGSL) that fogs the
  particles by their own distance when `particleFog` is `'own'`.
  `fog.test.ts` checks it against the camera's own projection. `fog.gpu.test.ts`, `fogreach.gpu.test.ts`
  and `fogcones.gpu.test.ts` check pixels.
- **An effect a look turns on, with a rung that turns it off:** occlusion.
  It is `look.occlusion` (0 is none and no passes) and `economy.occlusion`,
  and `occlusion.gpu.test.ts` checks that it darkens where it should, and
  does not with the strength at nothing or the rung off.
- **Something a game sees that the GPU grows:** grass. `grass.ts` is the
  thing without its picture (the field, the blades' growth, the thinning,
  the wind, the trample), and `grass-pass.ts` grows and draws it, lit by the
  scene's own fragment stage through `sceneWith`. The WGSL grows the same
  blades as the TypeScript, and a GPU test holds the two equal. The blades
  are listed in an order of their own, not as the GPU finishes them: each
  chunk's are counted (`tally`), the counts scanned into where each chunk's
  run starts (`scan`), and each blade written at its chunk's start and its
  rank in it (`grow`), so a still field draws the same every frame, at four
  samples a pixel too, and the capacity keeps the same blades. It is made
  only when a game first calls `setGrass`. Its tests are `grass.test.ts` and
  `grass.gpu.test.ts`, and its cost is the `golf` scenes in `perf:gpu`.
- **A shader variant:** toon (`SceneVariant.toon`). It is a module constant
  in the WGSL and not a uniform, so every build of the scene shader is
  compiled up front. `toon.gpu.test.ts` holds that a look which says
  nothing draws exactly as before.
- **Builds compiled when first asked for:** antialiasing. `look.antialias`
  asks, `prepare()` compiles and says when it is in, and `economy.antialias`
  is its rung. Four samples a pixel need a pipeline at `SAMPLES` of
  everything drawn into the scene pass, all made in `compileMsaa` (the
  scene's builds, the effect layers, `Particles.multisample`,
  `GrassPass.multisample`, and the fog's march over the multisampled
  depth). `antialias.gpu.test.ts` holds that a look which does not ask
  compiles nothing more, and draws each rung.
- **A finish on by default, with its sums in two languages:** the toy
  finish (`gloss`, `sheen`, `smoothShading`, `occlusionTint`). Each is on
  in a toon look unless it says nought, and nought of all four is toon as
  it was before, which is the anchor its regression tests rest on: every
  test of the bands asks for them by turning the finish off. `toon.ts`
  holds the ramp and the soft tone as sums with their WGSL built from the
  same constants, `toy.test.ts` holds the sums, and `toy.gpu.test.ts`
  holds the shader to them and each part against itself at nought. Grass
  is built without the highlight, sheen and tint (`SceneVariant.matte`):
  code in the scene shader is paid by every blade whether it is asked for
  or not, so time a change to it in a game with a dense field too.
- **Builds compiled when first handed a thing that wants them:** the flow
  kinds. A placement's pattern kind 5, 6, 7 or 8 (`flow.ts`: ripple, crust,
  drift, water) is drawn through `SceneVariant.flowing`, a build made only of
  strings spliced into the scene shader's text, so every other build is the
  text it was to the byte; it is compiled when `setStatic` or `setDynamic` is
  first handed such a group (`askFlow`, sixteen builds, and again at four
  samples if `compileMsaa` has run or runs), and `prepare()` waits for it.
  Its clock is the frame uniform's `spare0`, written from `GameRenderer.time`
  and read by no other build. A static flowing group is not in the kept
  frame: `keep` redraws it each frame over the kept rest. `flow.test.ts`
  holds the packing, the splices and `shaders.test.ts` the "not a word of it
  elsewhere"; `flow.gpu.test.ts` holds that a game that does not ask draws
  the same at any time and compiles nothing, and each kind, the clock, the
  glow and the rest of the checklist; `perf.gpu.test.ts` has its scene.
- **A course for a flow that bends:** `GameGroup.course` (`FlowCourse`, `flow.ts`, v0.56.0: `place`, two floats a vertex, and
  `heading`, three) is the flowing build again with the two spliced into its vertex stage (`COURSE_SPLICES`,
  `SceneVariant.coursed`, locations 3 and 12), so the fragment stage and every other build are the text they were.
  `checkCourse` refuses and `packCourse` interleaves, both pure; the renderer's `checkGroupCourses` runs before anything
  is let go, so a refused call keeps the scene. The vertex stage takes the course for kinds 5 to 7 alone, chosen by the
  placement's kind: water, glow and the old kinds in the same group are drawn as without one. A coursed group asks
  `askCourse` and not `askFlow`. `flow.test.ts`, `shaders.test.ts` and `flow.gpu.test.ts` hold it.
- **A setting of the look read under a uniform:** the toon light
  (`bandSoftness`, `shadeColour`, `rim`, `skyLight`, `form`). A few instructions a
  pixel, so a uniform and not a permutation; `toonUniform` packs a look that
  asks for none of it as noughts, and every branch reading it is skipped.
  `toonlight.gpu.test.ts` holds that each moves only what it says.

- **Settings a game asks for, held to the old pixels when it does not:** v0.28.0's sky (`sky.ts`, `look.sky`: a pass
  compiled when first asked for and drawn first in the scene pass and the kept bake, at one sample and four), the sun's
  map fitted to the view (`sunShadowFitted` in `shadows.ts`, `setSunShadow`'s second argument: a square of `reach`
  over the ground ahead, its light view fixed by the box so it moves only by whole texels, faded to lit at its edge by
  `sunParams.w`), its softness (`look.shadowSoftness`, nine taps, `spotSoft.y`) and open water in its shadow
  (`look.waterShadow`, `spotSoft.z`, spliced into the water's glow only). `unasked.gpu.test.ts` holds a golf-like scene
  (`golfscene.ts`) drawn plain, at four samples, kept and without fog to the hash of v0.27.1's pixels
  (`unasked-golden.json`, written from 7561228 with `VITE_GOLDEN=1`, only ever on the old code); `sky.test.ts`,
  `shadows.test.ts`, `sky.gpu.test.ts` and `shadowfit.gpu.test.ts` hold what each does when asked. The shader text
  hash in `shaders.test.ts` was written again for it: the sun's softening and fade are in every build behind uniforms
  that are nought unless asked.

- **A pass of its own after the scene, reading what it drew:** clear water (`clear.ts`, `FLOW_CLEAR` and
  `FLOW_GLOW` in `flow.ts`, `clearSource` in `shaders.ts`, `askClear`/`drawClear` in `renderer.ts`). A group of
  `FLOW_CLEAR` placements is kept out of every opaque draw, the shadow maps, the occlusion and the kept bake, and drawn
  at one sample after the scene pass: the depth made readable (`clearDepthSource`, the nearest of four written into the
  one-sample depth at four), the frame copied to `opaque`, then the pass, its settings `look.clear` resolved over
  `CLEAR_DEFAULTS_MM` by `resolveClear` and packed by `packClearFrame`. With one in the frame the particles and effect
  layers draw after it and the fog marches at one sample. `clear.test.ts` holds the packing, the kinds and that its
  words are in no scene build; `clear.gpu.test.ts` holds what is under it shown and lost, the foam, the bend and its
  guard, the glitter, the caustics and their shadow, the glow, the order of the particles and the fog, every mode and
  rung, and resize and dispose, with a sheet for choosing by when `VITE_FRAME_DIR` is set; `perf:gpu` has `standard
  clear` and `standard clear msaa`.
- **Clear water's finish (0.30.0), all of it off unless asked:** the swells (`waves.ts`, their sums in TypeScript and
  WGSL from one packing, spliced into the clear pass's vertex stage by `CLEAR_VERTEX_SPLICES` only as an override, so a
  water with none compiles its position as before), the near colour, crests and sparkles (`finishUniform`), and the
  foam lines from a shore field (`shore.ts`, `setShoreField`, bound at 3 and 4 of the clear group with a texel of
  nought while there is none). `cleargolden.gpu.test.ts` holds a water that asks for none of it to v0.29.0's pixel
  hashes (`clear-golden.json`, by adapter, written on the old code with `VITE_GOLDEN=1`); `waves.gpu.test.ts` holds
  the drawn surface to `heightAt` within a pixel; `clearfinish.gpu.test.ts` the near colour, the crests and the
  sparkles' roundness and brightness; `foamlines.gpu.test.ts` the lines' width at two slopes, the gap, the second line
  and a field smaller than the water. `perf:gpu` has `standard clear sheet`, `standard clear waves` and `standard
  clear finish`.
- **Clear water's mirror, three more options, each off by default to the pixel:** `mirrorTint` (the reflected sky multiplied by a
  colour, a flag in the uniform so none does no multiplication), `mirrorNear` (the share the camera keeps where there is a
  near colour, `1 - nearness * (1 - mirrorNear)`) and `mirror` (a multiple of `CLEAR_MIRROR`), packed by `mirrorUniform`
  into the last two vec4s of the clear frame (`CLEAR_MIRROR_FLOATS`, after the shore field, so no earlier offset moved).
  `clear.test.ts` holds the defaults, clamps and packing; `clearmirror.gpu.test.ts` the tint, the kept share and the
  strength, and that nought, one and white are the default's pixels exactly; `cleargolden.gpu.test.ts` is unchanged.
- **Clear water's ripples, three more options, off by default to the pixel:** `ripple` (the colour the body lightens toward on
  the fine waves' slopes, null for none, a flag in the uniform), `rippleAmount` (at a full slope, 0.5) and `rippleCut` (the
  share of a full slope below which nothing lightens, 0.3), where a full slope is `length(slope) / RIPPLE_FULL` (0.6), apart
  from the steepness. Added after the foam's body colour and before the mirror, packed by `rippleUniform` into the last two
  vec4s of the clear frame (`CLEAR_RIPPLE_FLOATS`, after the mirror's, so no earlier offset moved). `clear.test.ts` holds the
  defaults, clamps and packing; `clearripple.gpu.test.ts` the lightening, the texture, the cut, and that no colour and an
  amount of nought are the default's pixels exactly; `cleargolden.gpu.test.ts` is unchanged.
- **Clear water's foam, two more options, off by default to the pixel:** `foamSoft` (the line's edge as a share of its width,
  0.06, at least 0, with the three-quarters-of-a-pixel floor kept, so a line is never aliased; the field's lines and the depth
  band only, not the plain band without a field) and `foamEverywhere` (false; true draws the depth band at full width inside
  the field too, with its rim, where the field rings nothing, so a boat, bobber or rock near the surface is ringed; a thing
  wholly under but nearer than `foamWidth` rings too), packed by `foamUniform` into one vec4 after the ripples
  (`CLEAR_FOAM_FLOATS`, so no earlier offset moved). `clear.test.ts` holds the defaults, clamp and packing;
  `clearfoam.gpu.test.ts` the edge's crispness, the ring round a mound through the surface and the shore's lines left as
  they were; `cleargolden.gpu.test.ts` is unchanged.
- **Clear water's shallows, two more options, drawn as before at their defaults:** `clearKnee` (a depth of path, in world
  units, in which nothing is lost to the deep colour, `exp2(-max(through - knee, 0) / lasts)`, and the same knee off the
  caustics' fade; nought, a millimetre default turned by `mmPerUnit`) and `causticLine` (the caustic line's width as a
  share of a cell, 0.16, the old `CAUSTIC_LINE`, which the WGSL now builds from the default). Packed by `foamUniform` into
  the two free words of `foamOpt`, so no struct grew; the line at its default is packed as nought, which the pass reads
  as `CAUSTIC_LINE`, so a water naming neither is packed word for word as before. `clear.test.ts` holds the defaults,
  refusals, units and packing; `clearshallows.gpu.test.ts` the shallow box its own colour under a knee past its depth
  with the deep box still lost, the caustics' share unfaded under the knee by the fade's own sum, and a row's contrast
  higher at a narrower line; `cleargolden.gpu.test.ts` is unchanged. `perf:gpu` has `standard clear shallows`. See
  `docs/specs/clear-water/shallows.md`.
- **Clear water's detail layer, two more options, drawn as before at their defaults:** `detailPixels` (the layer's cell in
  pixels on the screen, nought for none, at least one) and `detailAmount` (a share of the steepness, one). `clearDetail`
  reads the fine waves twice more at the two powers of two either side of the scale that makes their cell that many pixels,
  blended and divided by the blend's length; the footprint is `clearFootprint`, the rays through the pixel's edges met
  with the still plane (the lens, not `fwidth` over the swell-moved triangles, which facets it); their fade is moved down
  by `DETAIL_FADE`, built from `WAVE_FADE_FROM` and held equal to `flow.ts`'s. Added to the normal and the mirror's read,
  never the height. Two guards keep a thing standing in the water from being smeared beside it: the layer's bend landing
  and its mirror read are each dropped for the fine waves' own where they land on something nearer the surface (the
  mirror's depth, now kept and bound at 7 while the scene is mirrored). Packed into the ripples' two free words only when
  both are over nought. `clear.test.ts` holds the defaults, refusals, packing and the fade's constant;
  `cleardetail.gpu.test.ts` the far water moved, as strong far as near, no jump at a moved edge, the post and the bobber
  unsmeared, and the shimmer, on the lake of `clearlake.ts`; `cleargolden.gpu.test.ts` is unchanged. `perf:gpu` has
  `standard clear detail`. See `docs/specs/clear-water/detail.md`.
- **Clear water's sparkles drifting, one more option, drawn as before at its default:** `sparkleDrift` (a velocity in
  world units a second of the renderer's clock, `[0, 0]` for the lattice pinned where it was). `sparkleStar` takes the
  drift times the clock off the world coordinate before the cell is found and puts it back on the cell's point, so the
  whole lattice is carried and a glint that comes round again at a point comes round somewhere else; nought taken off and
  put back is the coordinate exactly, so there is no branch. Packed by `driftUniform` into a vec4 of its own after the
  foam's options (`CLEAR_DRIFT_FLOATS`, the frame 108 floats), so no earlier offset moved. `clear.test.ts` holds the
  default, refusals, units and packing; `cleardrift.gpu.test.ts` nought drawn as pinned, a star moved a frame on by the
  drift's own projection on a flat sheet and not at all pinned, and the lake filmed five seconds with the near water's
  stars returning in their places pinned and not drifting; `cleargolden.gpu.test.ts` is unchanged. `perf:gpu` has
  `standard clear drift`. See `docs/specs/clear-water/drift.md`.
- **Clear water's sun lane, caustic glow and foam grain, four more options, drawn as before at their defaults:**
  `sunLane` (nought to one) and `sunLaneWidth` (the lobe's power) are a specular lobe toward the true sun on the surface
  with the detail layer's slope, in the sun only and faded as the sun nears the horizon, drawn only where both are over
  nought; `causticGlow` (nought to one) adds the sun's own light along the caustic lines beside the old term, so they
  show on a dark bed; `foamGrain` (nought to one) holes the foam's white with a finer noise, on the shore field's lines
  and the plain band alike. Packed by `extraUniform` into one vec4 after the drift (`CLEAR_EXTRA_FLOATS`, the frame 112
  floats), each block of the frame counted back from its end by name. `clear.test.ts` holds the defaults, refusals,
  units and packing; `clearcrystal2.gpu.test.ts` the lane where the sun's reflection lies and nowhere from a sun behind,
  below the horizon or in shadow, the glow lighting lines on a black bed beside the old term, and the grain holing the
  line and not the water outside it; `cleargolden.gpu.test.ts` is unchanged. `perf:gpu` has `standard clear lane`,
  `standard clear caustic glow` and `standard clear grain`. Chosen from round two's sheet (`crystal-2-experiments.md`);
  see `docs/specs/clear-water/crystal-2.md`.
- **Clear water's splash rings, seven more options and a setter, drawn as before at their defaults:** a game hands over
  up to `RING_SLOTS` (12) rings a frame with `GameRenderer.setRings(data, count)`, each `(x, y, age, size)` with the age
  in seconds of the game's own clock (the renderer reads none), refused by `packRings` where not numbers or of no size;
  `ringStrength` (nought, none) tilts the water's normal by each ring's train of ripples (`clearRings` in the fragment),
  the bend, the light and the mirror alike and never the height; `ringWavelength`, `ringSpeed`, `ringTrain` and
  `ringGrowth` are lengths (millimetres by default), `ringLife` seconds and `ringPixels` the least a wavelength may be on
  the screen. Packed by `ringsUniform` last in the frame (`CLEAR_RINGS_FLOATS`, 56; the frame 168), the count written as
  nought with no strength, so the pass's branch is skipped and every sum is the one it was. `clear.test.ts` holds the
  defaults, refusals, units and packing; `clearrings.gpu.test.ts` the water bent within the train and nowhere outside,
  nothing past a ring's life, before its age or of no size, a far fine ring kept at its least pixels and faded with
  none, the edge of the water, and twelve drawn and the thirteenth not; `cleargolden.gpu.test.ts` is unchanged.
  `perf:gpu` has `standard clear rings`. See `docs/specs/clear-water/rings.md`.

- **Builds compiled when first handed a thing that wants them, cut by an image:** cards (`cards.ts`,
  `GameGroup.card {layer, cut}`, `setCardImages`). `cards.ts` is the pure side: `checkCards` (refusals by name),
  `coverage`/`coverageAlpha` and `cardLevels`, the CPU mips that keep each level's share over the cut, and the
  splices (`CARD_SPLICES`, `DEPTH_CUT_SPLICES`, `CARD_COVERAGE_SPLICES`) spliced into the scene shader's text, so every
  other build is the text it was to the byte. Sixteen carded builds and two cut depth pipelines (sun and spot maps, the
  occlusion prepass) are compiled when `setStatic` or `setDynamic` is first handed a card group (`askCards`,
  `prepare()` waits), and sixteen more at four samples, where the cut is alpha to coverage reading the one nearest mip
  level. A kept static half with cards re-bakes when they land or the images change. `cards.test.ts` holds the
  checks, the mips and the splices; `cards.gpu.test.ts` the colour pass, the pipeline count and the coverage sweeps
  (limits measured: 1 sample 0.434 for a sparse mask and 0.317 for the kit's, 4 samples 5.7% worst to 0.317);
  `cardshadow.gpu.test.ts` the cut shadows and occlusion; `cardsgolden.gpu.test.ts` a game asking for none to
  v0.30.0's hashes (`cards-golden.json`, written on the old code with `VITE_GOLDEN=1`). The fixtures in
  `__tests__/fixtures/` are the kit's alpha masks, base64. `perf:gpu` has `standard cards` and `standard cards msaa`
  (400 bushes of 2,000 cards, 4,000 triangles each).

- **A per-group opt-out of a pass:** `GameGroup.shadow` and `.occlusion` (`passoptout.gpu.test.ts`). Both default to
  true, and a group that says false is skipped in `renderShadow` (the sun and every spot) or in the occlusion prepass
  in `frame()` by a test of the flag on `Uploaded` (`casts`, `occludes`) and in no other pass: the scene pass, the kept
  bake and the clear pass's depth still have it. A new pass that draws group geometry for depth decides which flag it
  honours, and a test says so. `perf:gpu` has `standard cards far`.

- **Scenery with a painted edge, built when first handed one:** `mesh/paint.ts` is the mesh pass (`split`, then
  `painted`: twenty floats a vertex, `PAINT_LAYOUT`, the choices `gate`, `agree` and `ridge`) and is pure, run under
  node; `game/paint.ts` holds the knobs (`PaintSet`, `PAINT_DEFAULT`, `packPaint`) and the sums in TypeScript and as
  WGSL from the same constants. The scene shader gets it through splices (`PAINT_SPLICES` in `shaders.ts`) into the
  `painted` variant, so every other build is the text it was to the byte; sixteen builds (`PAINTED_VARIANTS`) are
  compiled when `setStatic` or `setDynamic` is first handed a group whose mesh has `paint` (`askPaint`, `prepare()`
  waits), its knobs a uniform of their own at bind group 1 and its measures a vertex buffer at locations 3 and 12 to 15.
  Rules it follows: meshes are split, never welded; the sums are said once in each language and a test holds them equal;
  nothing is built for a game that does not ask; toon only, and a physically based look draws a painted group plain.
  `paint.test.ts` (under `mesh/__tests__` for the pass, under `game/__tests__` for the knobs and sums),
  `painted.gpu.test.ts` (each knob, the quiet mesh, the physically based look, the shader against the sums),
  `painted-sheet.gpu.test.ts` (pictures under `VITE_FRAME_DIR`) and `painted-unasked.gpu.test.ts` (a game asking for
  none to v0.37.0's hashes in `painted-golden.json`, written on the old code with `VITE_GOLDEN=1`) hold it; the scenes
  the perf gate and the golden share are in `__tests__/scenes.ts`, and `perf:gpu` has `standard painted`, `shore` and
  `shore painted`.

- **A setting of the post chain, off to the pixel:** the dither (`dither.ts`, `Post.dither`, v0.45.0). The composite writes
  eight bits a channel, and a gradient gentler than a step over many pixels (a long lawn in a gentle light, asked for by
  ooergolf after banding was seen across a fairway on a phone) was drawn as flat bands a step apart; `dither` adds
  triangular noise of that many steps, from the pixel alone (a PCG hash, the same every frame, so a still frame does not
  shimmer and a picture is the same every run), before the rounding. Nought or left out skips the branch, so the frame is
  the bytes it was; the post rung does not turn it off, since it is the screen's rounding and not an effect. Packed into the
  `Post` uniform's spare word after `tone`, so no offset moved. `dither.test.ts` holds the sums (range, mean, a triangle's
  variance, no pattern between neighbours) and the WGSL's constants; `post.gpu.test.ts` holds nought and none the same
  bytes, a flat frame between two steps dithered to its mean within a tenth of a step and no further than a step out, the
  same bytes a frame on, and the rung off.

- **A pass over the frame from its depth, off to the pixel:** the focus (`focus.ts`, `Post.focus`, v0.47.0), a lens's
  depth of field for Snappy's viewfinder. `focus.ts` holds the record (`distance`, `band`, `strength`), `focusAsked`,
  the thin lens's signed circle (`circleOfConfusion`: `|d - D| / d` past half the band, times the strength, held at
  `FOCUS_REACH` of the frame's height), the Vogel taps and `packFocus`, with `FOCUS_WGSL` built from the same constants;
  `shaders.ts` the passes: `focusDownSource` (half size, the nearest circle of four pixels and the colour of those wholly
  as near, so a near thing's edge carries none of what is behind it), the near field's reach at a quarter size
  (`FOCUS_REACH_ACROSS_WGSL`, `FOCUS_REACH_DOWN_WGSL`, a max filter of the largest circle, across then down), the gather
  into two layers (`FOCUS_GATHER_WGSL`: each pixel's own blur among what it can see, and the near field spread over
  everything with an alpha from the share of a near circle covering it, whole at its edge and easing out a circle
  beyond) and `focusBlendSource`, the multisampled builds reading the nearest or the span of the samples. Drawn after
  the fog and the particles drawn after it, before the bloom; it reads the depth the fog's march does. Seven pipelines
  compiled when a post first asks (`askFocus`, `prepare()` waits), its targets made on resize; nothing asked, no
  strength or the `post` rung off, no pass. `focus.test.ts` holds the sums, taps and packing; `focus.gpu.test.ts` the
  board in focus sharp and the others blurred on both sides, a near board filling the frame with a soft edge spread
  outward and no lighter band inside it (Snappy's review found both), the band, the strength, nought and the rung to the
  pixel, four samples, the fog, keep, sizes, dispose and the pipeline count; `focusgolden.gpu.test.ts` a game asking
  for none (and one at no strength) to v0.46.0's hashes (`focus-golden.json`, written on the old code with
  `VITE_GOLDEN=1`, the scene in `focusscene.ts`). `perf:gpu` has `standard focus` and `standard focus msaa`, and holds
  the focus to 0.5 ms over `standard` on the reference adapter.

- **Particles that are lit, land and are drawn out:** the motes (`motes.ts`, `Emit.shape` from `'puff'` on, `Emit.lit`,
  `Emit.bounce`, `askMotes`, v0.55.0). A second build of the particles' draw shader, spliced out of `DRAW_WGSL` so that
  the plain one is the text it was (`particlefog.test.ts` holds it by hash, so the struct's field names stay), compiled
  by the first mote emitted or by `askMotes` (`prepare()` waits), one pipeline a way the pool is drawn (one sample,
  four, and the fogged). Once one has been packed the whole pool goes through it, and the old shapes are the same to the
  pixel in either. It reads the scene's own frame, its lights and their grid (`lightgrid.ts`), once a corner and not once
  a pixel. `motes.test.ts` holds the packing and the splices; `motes.gpu.test.ts` each shape, the light and the dark, the
  landing, every rung, and that a game asking for none compiles none; `perf:gpu` has `standard fire motes`. `clearParticles` forgets the bursts and writes
  nothing: the update and the draw cover the run from the oldest burst known of.

- **A material a group asks for, with numbers of its own and numbers on its mesh:** the made surface (`surface.ts`,
  `GameGroup.surface`, `Mesh.surface`, `setRelief`, v0.55.0). `surface.ts` is the pure side: `checkSurface` and
  `checkRelief` (refusals by name), `packSurface` (the group's sixteen floats), `packSurfaceVertices` (a vertex's eight
  floats in twelve bytes, at locations 3 and 12, which only the painted build uses besides), `reliefOf` (a height made a
  slope, a height and a roughness), and `SURFACE_SPLICES`, spliced into the scene shader's text so that every other
  build is the text it was. The floats a vertex are named in `mesh/types.ts`, since `mergeMeshes` carries them. A second
  bind group (group 1, as the painted's and the sway's) holds the group's uniform, the reliefs, their sampler, the
  rung and the grid of the lights. The grid (`lightgrid.ts`, `gridLights`) says which lights reach each of 24 by 24
  squares over all of them, as numbers in the list's order, so a pixel asks after its own square's and the sums are the
  same to the byte: it is worked out in `setLights` once a surface has been asked for (0.03 ms for 120 lights), and no
  other build reads it. `lightgrid.test.ts` holds that no light that reaches a place is left out, along any two axes;
  `surface.gpu.test.ts` that the picture is the one every light asked in turn gives, whenever the lights were set. One that sways has the sway's group third (`SWAY_BINDINGS_THIRD_WGSL`, `SURFACED_SWAY_VARIANTS`, eight builds
  more, compiled by `askSway` for the first that does and none of the plain swaying ones), and stands still in a toon
  look, its shadows with it (`bends`). `SURFACED_VARIANTS` is eight builds, physically based and unpatterned, compiled
  when `setStatic` or `setDynamic` is first handed a surface (`askSurface`, `prepare()` waits, four samples too if
  asked). With no relief set the rung is off, so that a surface asking for one is smooth to the pixel, and a kept half
  is baked again when that changes. `surface.test.ts` holds the packing, the refusals, the relief, the merge, every rung's
  text and the count of what goes from vertex to fragment (twelve of the sixteen a device must allow);
  `surface.gpu.test.ts` metal against paint, the relief on and off, fixed to the world and to the thing, a stretched
  normal, `lit`, the glow, two groups' numbers, kept against redrawn at one sample and four, toon, the ladder, clear
  water, the pipeline count and the dispose. `perf:gpu` has `standard pbr`, `standard surface` and `standard surface smooth`.
- **A vertex stage a group asks for, with its sum in two languages and its builds made when first handed it:** sway
  (`sway.ts`, `GameGroup.sway`, v0.50.0). `swayAt` is the bend (the placement's origin read for the grass's own
  gust, `gust` in `grass.ts`, on a steady lean; times a weight by height, nought at `from` and one at `height`;
  along the wind and nought in a still wind), `SWAY_WGSL` its WGSL built from the same constants and spliced with the
  grass's hash and noise (`GRASS_HASH_WGSL` and `GROUND_NOISE_WGSL`, which `grass-pass.ts` interpolates, its text
  unmoved), `sway.gpu.test.ts` holding the two equal. It rides in a second bind group (group 1, vertex stage: the
  renderer's wind and clock, written once a frame, and the group's own three numbers, once), so the frame uniform, the
  first bind group and every vertex layout are what they were. `SceneVariant.swaying` is sixteen builds a half
  (with patterns or without, whichever the first group needs) and `DEPTH_SWAY_WGSL` two depth pipelines, compiled
  when `setStatic` or `setDynamic` is first handed such a group (`askSway`, `prepare()` waits, four samples too if
  asked), the splices (`SWAY_SPLICES`) putting `swayPlace` where the placement is put into the world, so every other
  build is the text it was. While the wind blows (`swayLive`) a swaying group takes the swaying build in the colour
  pass, the sun's and spots' maps and the occlusion's prepass; otherwise, and until they are in, the build it would
  have had without `sway`, so a still wind, a strength of nought and `economy.wind` false are its pixels to the bit.
  A swaying static group is in the `'flowing'` half of the kept split and not baked, as a flowing group is. Clear
  water's mirror draws it still. The renderer holds no bounds of a group: `swayReach` is what a game grows its
  sun-shadow box by. `sway.test.ts` holds the sum, the packing and the refusals; `sway-unasked.test.ts` holds, from
  hashes taken from v0.49.0 (`sway-unasked-golden.json`, by `unasked-text.ts` run against an archive of that tag), the
  text of every shader that existed over every setting and kind, and the declarations of the layouts they are made
  over (a node-side stand-in for the pixel goldens, which it does not replace); `shaders.test.ts` the build's words in
  no other build; `sway.gpu.test.ts` the crown moving and not the foot, the sun's and a spot's shadow, the occlusion's
  shade, nought-is-plain, every rung, both looks and each antialiasing mode, a kept frame, a mover, scale and the
  refusals. `perf:gpu` has `standard trees`, `standard sway` and `standard sway still`.

- **A group cut into parts that each pass culls for itself:** spans (`GameGroup.spans`, `frustum.ts`, v0.51.0). The arithmetic
  is pure and run under node: `viewPlanes` (the grass's `frustumPlanes`, and the sizes of the rows added up to make
  each, which the slack is a share of), `boxInView`, `runsInView` (neighbours in view as one draw) and `checkSpans`
  (refusals by name, made by `setStatic` and `setDynamic` before anything is let go). The renderer has one road for a
  group's draw, `drawSeen`, handed the planes of the pass's own matrix, or null to draw whole (the kept bake and the
  water's mirror). A new pass that draws group geometry says which planes it hands over, and `spans.gpu.test.ts` counts
  what it draws. `frustum.test.ts` holds the box test to a brute force in 32-bit floats, at the camera's matrix, a
  spot's and the sun's; `spans.gpu.test.ts` the bytes whole and in spans, and the triangles each pass draws;
  `perf:gpu` has `standard spans`.

## The test API

A library's test API is its own constructors, run headless:

- **A device with no canvas:** `createDevice()` from `gpu/context.ts`.
- **A renderer at a small size:** `new GameRenderer(gpu, lights, effects,
  particles, mmPerUnit)`, then `await renderer.ready`, `setEnvironment`
  (from `bakeEnvironment(gpu, preset, { size, mips })`, awaiting its
  `samples`), `resize`, `setStatic`/`setDynamic`/`setLights`, and the
  camera placed.
- **A frame:** `renderer.frame(target.createView(), mode, dt)` into a
  texture of `gpu.format`. Time moves only by the `dt` each frame is
  handed, so a test steps it exactly.
- **What a look asks to be compiled:** `await renderer.prepare()` after
  setting `look.antialias`, before the frame that should have it. Without
  it the frame is drawn with what has compiled, which depends on when.
- **Reading back:** each GPU test copies the target to a buffer and maps it.
  There is no shared helper yet; `toon.gpu.test.ts` has the usual one, with
  the PNG writer for `VITE_FRAME_DIR`. `renderer.hdr` gives the frame
  before the tone map. `readbackLayer` in `gpu/context.ts` reads one layer
  of a texture.
- **The still-life renderer** has `pending`, which a test waits on until
  bakes have landed. It never counts frames. A traced view is pending until
  it has converged; `settling` says only whether a bake is still to land.
- **The viewer** goes on a page in a GPU test (`viewer.gpu.test.ts`). The
  suite's files share the GPU, so where the viewer decides by what a frame
  took, the test says what it took.

- **Timing a frame:** `perf.gpu.test.ts` times `standardScene()` (a
  ground, four hundred boxes, ooergolf's toon daylight look from its home
  view, at 1280×800) as a median of throughput runs, and `perf.ts` judges
  it. A feature's own scene joins it there.

## Edge-case checklist

For anything new on the game path, say what it does:

- **nothing asked:** a game that never uses it draws the same frame to the
  pixel and compiles nothing new before `ready`
- **units:** a world in millimetres (`mmPerUnit` 1, arena and chess) and
  one in tenths of a metre (100, the golf); every length the feature fixes
  goes through `mm()`
- **the look:** PBR and toon; the `filmic`, `clamp` and `soft` tone maps;
  the toon light asked for and not; the toy finish on, as toon's default,
  and each part at nought, which with all four is v0.21.0's toon
- **cards:** no card (the golden); one card group; cards at one sample and at four; the scene kept (`keep`) and
  redrawn, with the images set after the groups and before; `setCardImages` twice, and `null`; a card with no uvs
  refused; the sun's and a spot's shadow and the occlusion on and off by their rungs, the cut shadow round and the
  rung stepped down and back the same frame; a card seen from its back; a mask drawn small (the mips' coverage); dispose
- **antialiasing:** none, FXAA and four samples a pixel. Anything drawn
  into the scene pass needs a pipeline at `SAMPLES`, made in `compileMsaa`,
  or the pass refuses it; anything reading the scene's depth after it reads
  a multisampled one then, as the fog's march does
- **the economy:** each rung (`shadows`, `points`, `particles`, `post`,
  `fog`, `occlusion`, `effects`, `grass`, `wind`, `antialias`) on and off,
  and the feature's own rung;
  a rung stepped down and back gives the same frame
- **frame modes:** `redraw` and `keep`. A kept static half must not freeze
  something that moves.
- **the passes it reaches:** the sun's shadow map, a spot's, the occlusion
  depth prepass, the scene, the clear pass (which reads the scene's colour and
  depth, and after which the particles, effects and fog are drawn when there
  is clear water), the fog march (which reads depth), bloom, and
  the half-float frame (held by `finite`; see `overflow.gpu.test.ts`)
- **spans:** a new pass that draws group geometry hands `drawSeen` its own matrix's planes, or null where it may see
  what the pass it was culled by does not; a new thing that moves a vertex out of where it was placed (as sway and
  clear water's swells do) is refused by `checkSpans`
- **capacity:** at nothing, at capacity and past it. What is kept is fixed
  at construction, and past capacity it is dropped, never grown.
- **resize:** a size of one pixel, an odd size, and resized mid-run
- **before ready, and without an environment:** `frame` draws nothing and
  says so
- **dispose:** every buffer and texture it made is destroyed
- **time:** the same `dt`s or game time give the same picture. Nothing
  reads a wall clock.
- **devices:** Apple (a write past the half float is held at the top) and
  Direct3D (it becomes infinity), and a browser without a feature it asks
  for (Firefox's WebGPU has differed on bind groups)

## Gates

| Gate | Holds | Baseline | Tolerance |
| --- | --- | --- | --- |
| typecheck | every source compiles, GPU tests included | none | exact |
| node suite | the maths, meshes, parts and DSL, and the game path's arithmetic; 1,577 tests in 95 files with the parts cast together | none | exact |
| GPU suite | pixel properties: it draws, the look, the rungs, fog, shadows, occlusion, overflow, grass, antialiasing, the toon light, the toy finish, particles fogged by their own distance, clear water, its finish, its mirror, its ripples, its foam, its shallows, its detail layer, its sparkles' drift, its sun lane, caustic glow and foam grain, its splash rings, cards, sway, spans, and for the still life the film's grain, the bands a traced frame takes, the viewer at rest, the table's baked light, the clean and the brushed trace, the stones in their settings, the trace shown at rest, the picture to keep and a trace of more than 256 meshes; 616 tests in 68 files with those, and seven in two files skipped unless asked (the perf gate among them), ~70 s on an M4 Pro | none: no golden pictures, but clear water with nothing new asked is held to v0.29.0's pixel hashes (`clear-golden.json`) and a game asking for no cards to v0.30.0's (`cards-golden.json`), and a film that does not say where its grain goes to v0.51.0's (`film-golden.json`) | per test |
| perf:gpu | each scene's frame, by adapter; `standard` was 0.60 ms on an M4 Pro (`apple/metal-3`) | `src/game/__tests__/perf-baseline.json` | ±15% both ways: five runs of the unchanged tree spread 0.59–0.64 ms, and it failed a frame with the occlusion off (40% quicker) and one with four times the fog's steps (51% slower). An adapter with no baseline passes and says so. Run it on a quiet machine: another app on the GPU (an image generator was seen to) moves it 10–30%, and then a change is judged against its parent commit run alternately instead. |

**Missing, and each is a house rule this project does not yet meet:**

- **No performance gate for the still-life renderer, and none in CI.**
  `headroom.gpu.test.ts` prints stage times for the still-life renderer and
  holds none of them. `perf:gpu` holds the game path, on a machine that has
  a baseline, and SwiftShader would say nothing true about it.
- **No look gate.** No picture is held. The GPU tests assert properties of
  pixels, which catch a broken feature but not a changed look.
- **No full-check script, no pre-commit hook, no lint, no formatter.**
- **No leak gate.** Pools are fixed at construction, which is the rule that
  stands in for one, and their sizes are the constructor's arguments.
- **No fuzzer.** A library has no player. The nearest thing is holding a
  feature across the economy's rungs and the frame modes.

## Commits and releases

Commit only when asked, in the house voice. A release is a commit that
moves `package.json`'s version alone (`0.18.0`), tagged `v0.18.0` and
pushed with the tag. Consumers move their pins in their own feature.
