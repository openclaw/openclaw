---
name: artwork-scoped-iteration
description: Iterate rendered artwork under 'change only X' briefs: script re-render, pixel proofs of confinement and zone-luma targets, version backups.
---

# Scoped artwork iteration with pixel proofs

Goal: revise a scripted renderer's output (cover/artwork) under a brief that changes only one element ("nur TEXT", "nur Bottomline", a pivot) and reports numeric self-proofs before delivery. Success = the requested change is present, everything outside the edited zone is pixel-identical to the approved baseline, and every reported number is measured from the delivered file.

## Render and baseline discipline

- Keep the artwork as a reproducible script (Pillow/numpy in a Docker image); each iteration re-renders the whole image from the script, never patches pixels of the delivered file.
- Before overwriting outputs, copy the current approved file to a comparison baseline (e.g. /tmp/prev.png) and, on a direction pivot, keep a named backup copy of the superseded version in the artifacts dir.
- When orchestrated via n8n (webhook → SSH render → readback), follow the n8n provisioning skill for activation and execution pinning; the proofs below run on the finished artifact, not mid-write.

## Compositing and arc typography mechanics (Pillow)

- Composite RGBA glyph/stamp tiles via `Image.alpha_composite` with one full-size transparent layer per tile. `canvas.paste(tile, pos, tile)` uses the tile's own alpha as blend mask a second time (effective alpha ≈ α²), rendering ink far lighter than the specified alpha; `paste(tile, pos)` without mask copies alpha correctly but a later tile's transparent padding erases earlier glyphs wherever tile boxes overlap.
- For curved/arc text, center each glyph inside its rotation tile using the font bbox (`getbbox`), not a fixed pen offset: an off-center glyph's offset rotates into tangential displacement and overprints neighbours at the arc ends. Cap per-glyph rotation (≈±30°) or narrow the arc span so end glyphs stay readable; place glyphs by an arc-length cursor (cumulative advance + fixed gap), not by proportional span alone.
- Prove title/artist legibility by machine read: classify each isolated post-rotation glyph tile (ink bbox normalized to a fixed square) against same-font templates rotated by the same angle (IoU). Crops taken from the finished image include neighbour slivers and misread narrow glyphs; keep zoom crops of the first/last glyph of each arc as the visual proof and store decoded strings + match flag in the proof JSON.

## Graded variant sets from one photograph

When the brief is "make N looks from this photo" (e.g. classic B/W, noir, split-tone, poster) rather than one scoped edit, there is no baseline to diff against: each variant is judged on its own legibility and on the set reading as distinct.

- The stock `python:3.12-slim` image ships neither Pillow nor numpy; a bare `python script.py` fails with `ModuleNotFoundError: No module named 'numpy'`. Install and run in one step: `docker run --rm -v "$PWD":/w python:3.12-slim bash -c "pip install --quiet --root-user-action=ignore pillow numpy && python /w/make_bw.py"`. Fix all seeds so a parameter tweak re-renders reproducibly instead of resampling noise and grain.
- Build each look from named stages (luminance mix, tone curve, tint, texture, grain, vignette) so one parameter can be retuned without disturbing the others; keep the script beside the outputs.
- Inspect every variant at full size for crushed shadows, clipped highlights on the face, and grain that reads as artefacts — then inspect the contact sheet. A hard-contrast variant (poster/urban) that looks punchy at 100 % commonly collapses to a near-black block at thumbnail scale; the fix is a midtone lift (gamma ≈0.80 instead of ≈0.92, texture kept as a separate additive layer, slightly weaker vignette), not less contrast in the blacks.
- A split-tone/detone that looks "flat" or filter-like needs more tint separation between shadows and highlights, applied as a two-segment gradient (shadow colour → neutral mid → highlight colour) rather than a global warm/cool wash.
- Confirm the crops and the sheet are generated from the finished variant, not from the pre-grade image, and state each file's pixel dimensions in the report.

## Figure-in-scene composition (source figure into a new environment)

When the brief asks for a cutout figure placed into a new scene ("Figur gross", real space, one light source), the cutout and the framing decide whether the result reads as art or as a collage.

- Cut the figure from a dark, high-contrast source with a high-pass mask (luma minus a heavily blurred copy of the luma). Size the alpha core to the **whole body height**, not the head/torso: an ellipse half-height around 0.30 of the canvas keeps only the upper body, the legs and lower torso fade out, and the figure reads as a floating bust. Use a half-height near 0.50 with a wide feather and let the mask's own luminance decide where the silhouette actually ends.
- Anchor the figure to the ground with an explicit `base_frac` (feet/horizon line) instead of the image centre, then derive the contact shadow from that point so the shadow grows away from the light. Centre-anchoring leaves the figure hovering above its own shadow.
- Treat a stated figure height (e.g. 65-80 % of image height) as relative to the canvas: the identical composite occupies much less of a wide crop. Recompose for each output format instead of scaling the square into 16:9, and report the measured share per format (square ~72-74 %, 16:9 ~59 % in a verified run) rather than quoting the square value for all files.
- A single flat ground colour ending in a hard horizon line is the strongest collage tell. Give the ground a perspective cue at the right scale - tiles converging on a vanishing point, or a crack/grain polyline network whose segments shrink and desaturate with distance - and soften the horizon with a haze band. Separate depth planes with their own haze strength, and darken/blur the foreground, so the figure sits in the middle ground.
- A scene that meets the checklist can still be weak; name the weakest one and why (e.g. a dark hall where the figure's own outline merges with the arches) instead of reporting all scenes as equally finished.

## Confinement proof for "change only X"

- Measure old↔new on the full image: Pearson correlation and mean absolute difference outside the edited zone (zone box plus a margin covering glow/blur spill). Accept only corr ≈ 1.0 and diff ≈ 0.0 there; also report max diff outside the zone to show the edit is confined.
- For text-content changes, prove the string without OCR: ink bounding box (columns/rows above local background + threshold) width and the column-profile glyph-cluster count must match the intended text (e.g. 4 clusters for "SVEN"); a longer old string shows a wider box and more clusters. Confirm legibility with one visual inspection.
- Report zone metrics (mean luma, ink pixels) before/after from the same fixed zone boxes; define boxes once and reuse them for both measurements.

## Zone-luma targets vs alpha floors

- A zone's mean luma = constant background contribution C + ink contribution T. When a brief demands both an alpha range (e.g. 0.70–0.78) and a zone-mean reduction (e.g. −20…−30 %), solve C and T from two renders at known alphas: the achievable reduction at the alpha floor is T·(1−floor)/(C+T). A bright constant background (glow, underlying layer) caps the reduction — more alpha cut within the range cannot reach the target.
- When capped, use element colour as the second lever inside the same scoped element (darker tint of the same hue) instead of breaking the alpha range or touching the background. State the reason and the measured deltas in the report.
- Defaults that read as "integrated, not pasted": alpha ≈ 0.70, glow cut ~50–80 %, 1–2 px soft-edge blur on the text layer, and alpha modulated by local background luma (±8–16 %) so type breathes with the image.

## IP-clean pivots

- When source material carries unknown or third-party rights, replace it: transform the source beyond recognition (mirror fold, warp, tunnel blur, shadow inversion, ghosting) and generate replacement layers procedurally (reaction-diffusion, flow fields) rather than reusing the asset.
- Prove distance to every original with pHash Hamming distance (32×32 DCT, 8×8 low-frequency block, median threshold; typical duplicate threshold ≤10, aim well above) plus structural correlation on downsampled grayscale (aim low, e.g. <0.35), and state both per original. A first transformation pass can stay close (pHash ≈20, corr ≈0.3) while preserving the original's global luminance layout or left-right symmetry; break symmetry (asymmetric ghosts, swirl/vortex warp) and offset/rotate bright masses out of their original positions, then re-measure before delivering.
- pHash distance tracks the coarse luminance layout, not perceived abstraction: deleting or dimming a bright layer can move the hash closer to an original, and guessed layout shifts can worsen it. When a scoped edit misses the distance gate, search instead of guess-rendering: on a downscaled proxy (~600 px, hash-equivalent after LANCZOS to 32×32), sweep smooth luminance transforms — a Gaussian horizontal band at mid height (placed so free title zones and dark bottom depth survive), horizontal tilt ±0.2–0.45, mirror, gamma — rank candidates by Hamming distance to each original and require a few bits of margin above every gate already at proxy stage (full-resolution hashing can drop ~2 bits versus the proxy; a candidate sitting exactly at the gate failed full-res verification), confirm the winner at full resolution, then bake it into the renderer as a grade step before constructs/text so composition and legibility stay intact. When one reference stays stubborn across sweeps, print the 8×8 bit match-map between candidate and that reference: the matching coefficients show which coarse structure they share (e.g. central bright blob vs mid-height band), and the fix is a layout element flipping exactly those regions (threshold band, off-centre light column), not further tone guessing.
- Post-hoc luminance/tone/mirror sweeps on the finished PNG cap out when the gate is strict: they cannot move the coarse bright-mass position, so the sweep can peak below target (measured max ≈26 against a ≥30 gate) no matter how many tone combinations are tried. When the proxy sweep caps below the gate, move the search into the renderer's composition parameters — bright-layer horizontal offset, vortex/mask centre x, mid-height dark band — render a few full candidates with those parameters (script accepts an override JSON), proxy-measure each against every reference, and bake the winning values as defaults; keep title-zone and ground-depth constraints inside the parameter choices. Structural parameter changes are the lever that moves coarse layout (verified ≈20→32 in one pass); tone sweeps only refine it.
- Keep text/branding rules from the prior approved version unless the brief changes them; back up the superseded version under a descriptive name.

## Metadata stages when a distributor rejects artwork

- Rejection rounds may demand metadata hygiene rather than new pixels; deliver both stages as separate file pairs so the owner can switch immediately. Stage "clean": re-save PNG/JPG with Pillow after clearing `img.info` and passing no exif/icc (drops EXIF/IPTC/XMP/IRB/comments/software/dates); write *_CLEAN files and keep the originals.
- Stage "fresh metadata" (plan B): set only self-authored fields with exiftool — `-IPTC:ObjectName`/`-XMP-dc:Title` (work title), `-IPTC:By-line`/`-XMP-dc:Creator` (artist), `-IPTC:Credit`/`-XMP-dc:Description` (project credit/alias), `-IPTC:CopyrightNotice`/`-XMP-dc:Rights` (rights holder), `-IPTC:DateCreated=YYYYMMDD` and `-XMP-xmp:CreateDate=<today>`; delete tool fields with `-Software= -EXIF:Software= -XMP-xmp:CreatorTool=` so no software/Adobe tag remains. Omit Source/Software when the brief allows.
- Prove with exiftool dumps before/after using `-G1 -s --File:all --System:all` (embedded fields only): filesystem FileModifyDate otherwise pollutes a "no date" check. Clean pass = no EXIF/IPTC/XMP/Photoshop/Software/Date/Comment lines; fresh pass = exactly the intended fields plus image-natural ones. Keep the dumps and a JSON proof beside the artifacts.
- Put exiftool in the render image (apt `libimage-exiftool-perl`) so one n8n execution can run render → clean → fresh-meta → readback; the readback node prints sizes, dimensions, dumps and distance metrics as the acceptance evidence.
