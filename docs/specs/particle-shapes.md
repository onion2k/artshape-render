# Particle shapes

A particle is a soft, camera-facing disc. At a leaf's size on a lake that
reads as a russet fleck, and a petal as a pink dot. A game may now ask for a
leaf or a petal instead, with nothing changed for a game that does not.

## What is asked for

- `Emit.shape`: `'disc'` (the default), `'leaf'` or `'petal'`.
- `Emit.tumble`: the most a particle turns, in turns a second (default
  `TUMBLE_DEFAULT`, a quarter of a turn). Each particle draws its own rate
  between half of it and all of it, either way round, and its own starting
  angle, from its slot's hash in the emit pass, so no two are alike and
  nothing is remembered. A disc has no tumble.

## How it is drawn

The vertex stage turns the quad's corner coordinate into the shape's own
frame: turned by the particle's angle (its phase plus its spin times its
age) and folded, the across axis scaled between 0.35 and 1 by a slower
cosine of the same hash, so a leaf turns edge-on and back as it falls. The
fragment stage measures a signed distance to the shape in that frame (a
vesica for the leaf; a disc on a point, notched at the top, for the petal)
and softens its edge over a fixed share of the quad, in place of the disc's
long smoothstep. Both shapes fit within the unit circle, so no corner clips.

## What costs nothing

A particle whose shape is the disc takes the old path in both stages: the
corner coordinate unturned, `length(uv)` and the same smoothstep, so its
pixels are the ones they were (held by `particlefog-golden.json` and
`wind-golden.json`, unchanged). The cost to a disc is the struct a fifth larger
in every read, a flat varying and a branch on it: measured on `perf:gpu`'s
`standard fire` (13,800 live), 3.14 ms before and 3.31 after on apple/metal-3,
two runs each, about 0.17 ms per fourteen thousand live particles.

## Layout

The particle grows from five vec4s to six (`PARTICLE_STRIDE` 24: shape,
spin, phase, a spare) and the emitter from six to seven (`EMITTER_STRIDE`
28: shape, tumble, two spares). The hash's seeds are the slot's and the
burst's, not the stride's, so where every particle's chance is drawn from
does not move.

## Tests

- `particles.test.ts`, `wash.test.ts`: the strides, the shape codes, the
  packing of a shape and a tumble and of neither (a disc, no tumble).
- `shapes.gpu.test.ts`: a leaf and a petal are longer than they are wide
  and a disc is not (the lit pixels' principal axes); a leaf tumbles (its
  axis turns between frames) and one asked for no tumble does not; a petal
  is notched where a leaf is pointed; a leaf fall's pixels held to
  `shapes-golden.json` on this adapter, with a frame under
  `VITE_FRAME_DIR` to look at.
