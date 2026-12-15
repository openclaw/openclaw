---
name: proof-video
description: Capture and annotate PR screenshots and videos with measured arrows, outlines, alignment guides, spacing brackets, captions, zoom, and speed cues.
---

# Proof video

For **PR screenshots**, start with the shared [visual-proof workflow](../openclaw-pr-maintainer/references/media.md#pr-visual-proof),
then use [annotations](references/annotations.md#screenshot). Capture through the
existing platform workflow; no recorder, video, or ffmpeg setup is needed for
stills. These annotations are PR artifacts, not store/release screenshots.

For Control UI and native video, burn visual narration into MP4, without audio. Keep raw evidence. Never commit media or `.artifacts/` output. Inspect the entire recording for unrelated or private content before attaching the polished MP4 under existing PR authorization.

For added or changed errors, empty states, and loading states, follow the
[state capture gate](../openclaw-pr-maintainer/references/media.md#error-empty-and-loading-states).
Capture every changed state, including real-channel link forms when applicable.
Use stills when they prove the state. Record transitions when motion is the claim.
Copy-only ellipsis removal does not authorize adding loading animation.

## Point out the claim

For target selection, native/web geometry, and inspection, read
[annotations](references/annotations.md).
Both paths use the same SVG geometry renderer. Annotations are composited before
zoom, while narration stays fixed in the viewport. Re-measure and replace marks
after scrolling or layout changes; a cue describes a stationary capture, not a
live element tracker. Clear marks during movement when they would become stale.

## Standalone recording

For Control UI, read [rendering and capture limits](references/rendering.md) first, then the [standalone template and helper API](references/recording.md).

## Render

Read [rendering and capture limits](references/rendering.md) in full before any video capture or render.

## Cue sidecar v1 and native captures

Before native capture or annotation, also read [native captures and cue sidecars](references/native-captures.md).

## Verified capture mode and limitations

Check the [capture limits](references/rendering.md#verified-capture-mode-and-limitations) against the finalized video before attaching it.
