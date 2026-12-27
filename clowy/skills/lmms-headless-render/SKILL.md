---
name: lmms-headless-render
description: Render LMMS .mmp projects headless in Docker (no GUI/audio device); verify non-silent WAV and avoid silent-render traps (plugin names, ticks, envelopes).
---

# LMMS headless render (Docker, render-focus)

Intended result: a WAV rendered from an LMMS project file without GUI or audio device,
proven to contain actual audio. Success = file exists AND ffprobe shows expected
duration/samplerate/channels AND ebur128 integrated loudness is finite (not -70 LUFS /
-inf peak). A render that logs "Done" and writes a correctly-sized WAV can still be
pure silence; never accept file existence alone.

## Runtime

- No official Docker image exists. Build from Debian stable apt `lmms` (reproducible,
  chroot-safe); AppImage needs FUSE/unpack tricks. Add `fluid-soundfont-gm` if SoundFonts
  are wanted (free, on-box); sf2 lands in /usr/share/sounds/sf2/.
- Run headless with `QT_QPA_PLATFORM=offscreen` and `--allowroot` (LMMS refuses root
  without the flag; containers run as root). `xvfb-run` is NOT needed and fails in slim
  images lacking `xauth`.
- CLI (verify against repo src/core/main.cpp): `lmms render <project.mmp> -o out.wav -f wav -s 44100`.
- No ports/exposing needed for rendering; mount project and output dirs as volumes.

## Silent-render traps (each verified to produce silence or failure)

- Instrument plugin names have NO underscore: `tripleoscillator`, `sf2player`
  (not `triple_oscillator` / `sf2_player`). The `<instrument name=...>` and its child
  tag must match the plugin descriptor; a wrong name loads nothing and renders silence.
  Confirm names from the installed plugin .so (grep -a) or repo plugin source.
- Pattern and note positions/lengths are in TICKS (192 ticks/bar at 4/4), not steps:
  `<pattern type="1" pos="0" len="384" steps="16">` for 2 bars; note len 48 = quarter.
- `eldata` needs an `elvol` child (amt=1, sustain=1) or the envelope can mute output.
- Mixer channels use `volume="1"` (0-1 scale), not 0-100.
- When hand-writing .mmp fails, copy structure from the LMMS GitHub repo
  `data/projects/tutorials/*.mmp` or `data/projects/demos/*.mmp` rather than guessing.

## Instrument and automation XML (source-verified v1.2.2)

- `eldata` `fwet` is the filter ENABLE flag (boolean), not a wet amount: `fwet="0"`
  disables the filter entirely, so fcut settings or cutoff automation do nothing.
  Use `fwet="1"` for an active filter; fcut range is 1-14000 Hz.
- tripleoscillator wavetype enum: 0 sine, 1 triangle, 2 saw, 3 square, 4 moog-saw,
  5 exponential, 6 white-noise, 7 user-defined. `finel`/`finer` detune is in cents
  (range -100..100). Two saws at static ±12 cents already produce audible beating
  (Reese movement) without any LFO.
- To automate a knob, the model is serialized as a CHILD element instead of an
  attribute: `<vol id="N" value="45" scale_type="linear"/>` inside its parent, and a
  track `type="6"` holds `<automationpattern pos len prog="0"><time pos value/>...
  <object id="N"/></automationpattern>`. Time values are in model units (instrument
  vol 0-200, fcut Hz, finel cents). Load resolves `<object id>` against the model's
  `id`; keep ids consistent and give the child a sane fallback `value`.

## Rebuild balance: SoundFont drums vs synthesized references

- FluidR3 GM kit (sf2player bank="128") renders audibly but is bass-heavy with weak
  highs: a drums-only test peaked at -4 dBFS while 6-11 kHz RMS was ~-40 dB even at
  note vol 120. In a sub-dominated mix the high-band share collapses to ~0 although
  drums are technically present. When the reference track has bright synthesized
  hats/snare, expect the GM kit to fall short: plan a brighter kit or a synthesized
  hat/snare sample layer, and judge the mix by band shares, not peak/loudness alone.
- Diagnose a bad rebuild cheaply before spending full-track render attempts: render a
  2-bar stem-only project (e.g. drums alone) to separate "instrument silent" from
  "instrument masked by balance", and compute per-band peak/RMS of the raw render
  (FFT band masks) to find which band actually clips.

## Sample round-trip and A/B comparison

- Sample playback: track `type="2"` with `<sampletrack vol="100" pan="0" mixch="0"/>`
  plus `<sampletco pos="0" len="<ticks>" muted="0" src="/container/path.wav"/>`
  (pos/len in ticks; src must resolve inside the container). Verified: a full-track
  sample round-trip reproduces the source's LUFS, true peak and band shares (centroid
  within ~0.1 Hz). Use a round-trip first to prove the render path is clean before
  blaming the engine for a bad rebuild.
- Renders include a release tail beyond the last clip (observed +0.4 s on a 3:42
  sample clip, +2.8 s on a 16-bar loop). For A/B against a source excerpt, trim the
  render to the excerpt length (ffmpeg -t) before comparing loudness/spectrum.
- The MASTER FADER is the head `mastervol`, NOT the mixer Master channel: in headless
  render the head `mastervol` (0-200, 100=unity) sets output level, while the mixer
  Master channel `volume` does NOT attenuate the rendered WAV. Verified: lowering mixer
  Master to 0.15-0.6 left true peak at 0 dBFS (clipping), but head mastervol 100->25
  dropped peak 0.0 -> -10 dBFS. Native instrument defaults run hot, so for headroom set
  head mastervol (e.g. 50 -> ~-5 dBFS raw peak) and let the numpy/ffmpeg master pass
  boost to target LUFS; always check ebur128 true peak after a rebuild render.
- Fixed-window spectral scripts (e.g. 30 s windows) fail on short loops
  (empty-slice/IndexError); use a window shorter than the excerpt (e.g. 8 s) for
  loop-length comparisons.

## Verification sequence

1. Render; capture full stderr (warnings like missing plugins appear there).
2. ffprobe duration/samplerate/channels; duration = bars * 4 * 60/bpm plus release tail.
3. ebur128 integrated + true peak; silence (-70 LUFS / -inf) means instrument/envelope
   problem, not a render-engine problem — fix the .mmp, re-render, re-measure.
4. For SoundFont renders, confirm the sf2 path exists inside the container and the
   plugin name matches; a silent sf2 render is usually the name or src path.
