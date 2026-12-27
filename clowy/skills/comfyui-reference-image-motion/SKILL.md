---
name: comfyui-reference-image-motion
description: When making a short local video from a still, create reference-preserving camera motion and verify frames and encoding.
---

# ComfyUI reference image motion

1. Inspect the supplied image dimensions and available local ComfyUI models before choosing a method, because image-to-video conditioning requires a compatible I2V checkpoint.
2. If no suitable I2V checkpoint is already available or loading one would interrupt active model work, preserve an unchanged local copy of the input and use a deterministic FFmpeg camera move instead of pretending to synthesize facial or body motion.
3. For multi-image vertical promos, build the wrapper as an explicit FFmpeg filtergraph: designate the full-frame background, composite each inset/text/QR layer with intentional opacity and safe margins, keep QR artwork high-contrast and unobscured, and render all requested on-screen copy in the requested language; preserve source images and rerun from stable local copies.
4. Verify wrapper success, output file size, codec, dimensions, frame rate, and duration with FFmpeg/ffprobe; extract a representative frame and inspect that the reference remains recognizable and artifact-free.
5. Document the wrapper and output paths, actual motion performed, and verification in the relevant project note; describe camera movement as such, not as generated subject animation.
