---
name: image-resize-exact-dimensions
description: When resizing images to exact pixel dimensions, preserve aspect ratio where possible, select an available tool, and verify output.
---

# Resize an image to exact dimensions

1. Locate and inspect the intended source, and when adapting existing cover art, preserve its original motif and dark visual style while replacing artist credits or metadata text with the exact requested title and artist; remove superseded credits, BPM, and key rather than leaving them visible.
2. Prefer an installed image library or command-line tool; if none is available, use a temporary script with a standard-library decoder/encoder only when the source format is supported, rather than installing system packages or modifying workspace dependencies.
3. Resize to the requested dimensions with high-quality resampling, preserving aspect ratio when the requested shape permits; if exact dimensions require cropping or distortion, ask which tradeoff the user wants before proceeding.
4. Save a separate output in the requested location or a clear workspace artifact path, leaving the original unchanged.
5. Reopen or parse the output and verify its dimensions and file readability before delivering it; report any upscale when relevant.

## Standing preferences

- Preserve the original and avoid changing the image content beyond the requested resize.
- Verify exact output dimensions rather than relying on the resize command alone.
