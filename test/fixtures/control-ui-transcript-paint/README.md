# Transcript paint classifier corpus

These are synthetic 1440×1000 JPEG screenshots rendered by isolated headless
Chrome 159.0.8154.113 at quality 65. No operator screenshots or message history
were used. The frames contain a canvas ruler, snapshot marker, synthetic text,
masked controls, and tiny nonzero ink. Calibration offsets are 0, 8191, and 13979.
`render.html` preserves the canvas renderer. At a 1440×1000 viewport and device
scale factor 1, call `paintCorpusFrame(offset, kind, marker)` and capture a JPEG
at quality 65. Normal frames use offset 100 and marker 2; kinds are `blank`,
`sparse`, `populated`, `masked`, `tiny`, and `invalid-marker`. Calibrations use
`blank` at each calibration offset.

`audits.json` contains explicitly constructed classifier inputs, including
A/B/C/D attribution, held sticky layers with visible and clipped text, missing
snapshots, calibration failure,
direction changes, paired arms, Unicode keys, decimal ties, and exact fraction
means. The unmarked crop includes both fixed control masks. These snapshots are
test data, not renderer
receipts or evidence of a compositor defect. `images.json` maps each input's
numbered sequence to the shared screenshots. `observations.jsonl` deliberately
contains integers larger than JavaScript's safe integer range.

`expected.json` comes from the Python v1 classifier at OpenClaw revision
`4583f998cb87397c4ba478cacf36f962d3badb6a`, script SHA-256
`17f7c6504e66f881b823e2508ba241f9a17c08f87822c2fa28f0456d637bf480`,
using ImageMagick 7.1.2-24 and FFmpeg 8.1.1. All eighteen observation results and
the summary matched the Node port through both real decoders. Only the script
hash differs in that comparison. The portable golden omits the script hash,
source path, and file stat signature; the regression checks those against the
actual script and input files separately, including exact nanosecond integers.
The paired-summary assertion reads each `summary.pairs[].pair` from its original
JSON token, so rounded identifiers cannot hide behind the observation metadata.

The v1 artifacts preserve Python integers, including metadata and nanosecond
stats. The port recovers unsafe JSON integer tokens before a rounded Number can
reach the output.

The filesystem controls use isolated synthetic metadata without JPEGs. They
cover existing and missing output directories, a missing suffix followed by
`..`, aliased input/output refusal (including dangling symlinks), and missing input components. Directory
selection follows native filesystem traversal: POSIX resolves symlinks before
parent components, while Windows normalizes parent components before junction
traversal. The old Python command resolves paths only for the alias guard; reads
and recursive directory creation use the original paths. Canonicalizing a
missing suffix before I/O would incorrectly accept missing input components or
skip creating an intermediate output directory on POSIX.

Run `node scripts/run-vitest.mjs test/scripts/control-ui-transcript-paint-classify.test.ts`.
The native image cases require `magick` and `ffmpeg` on PATH and skip when either
is unavailable. CLI and filesystem controls always run. Keep both native grayscale
pipelines when updating the classifier: calibration uses ImageMagick Gray;
the image sequence uses FFmpeg gray. Regenerate expected results only after
reviewing a deliberate contract change.
