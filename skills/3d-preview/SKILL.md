---
name: 3d-preview
description: Preview a local STL or triangulated OBJ mesh from CAD in an interactive Portal, or render PNG views for chat and Telegram.
metadata: { "openclaw": { "requires": { "bins": ["node"] } } }
---

# 3D preview

1. Select one local binary or ASCII STL or triangulated OBJ (up to 32 MiB and 200,000 triangles). For native CAD, request or use an authorized mesh export. Ignore materials and textures. Choose a **new** output directory under an allowed media root, separate from the source. The viewer includes recoverable mesh geometry, not just pictures.
2. For an interactive request, call `portal` with `action: "open"`, an available port, `path: "/"` and a short title. Use the attached `environmentId` if applicable. In that same environment, run the command below with background `exec`, setting `PORT` to the requested port and `PUBLIC_URL` to the token-free `publicUrl` in the process environment. For still images only, skip the portal, omit `--serve` and run in the foreground.

   ```sh
   node "{baseDir}/scripts/preview.mjs" "$MODEL" "$OUTPUT" --serve
   ```

3. Inspect `preview.png` and `metadata.json`. Dimensions are axis-aligned X × Y × Z extents in **model units**. Use mm or another unit only when confirmed by the source or user. Front looks along +Y, side along −X and top along −Z. Check `front.png`, `side.png` and `top.png` before offering them; an edge-on sheet can disappear.
4. For Control UI, use `screen` with `action: "portal_show"` and the returned `portalId`, or point to **Control UI → Portals**. Verify the model renders and the controls respond in the requesting browser. If blocked or unverified, say so and attach the PNG. Keep bearer launch URLs private. Close the route and stop the specific background process when the user is done.
5. For Telegram, if `message` offers `preview3d` and the portal is ready, use `action: "send"`, `channel: "telegram"`, the requested target and a short caption. Set `preview3d` to `{ portalId, dimensions: "80 × 45 × 20 model units", views: ["front", "side", "top"] }` with the actual ID and measured values. Supply four `attachments` of type `image` with `media` paths in order: `preview.png`, `front.png`, `side.png`, `top.png`. Omit alternate views larger than 1 MiB and their labels. For no alternates, omit `views` and use `media` for the preview. Let Telegram choose supported controls; do not change settings. Without a portal or that action field, send the PNG and dimensions normally. Check the send result before claiming delivery.

Only for an explicitly requested public export, add `--public-base https://example.org/models/part/` using a confirmed public HTTPS directory, never a Portal URL. This writes Open Graph tags including `og:image` to `index.html`; it does not upload or publish anything. Keep the entire output private by default.

The helper generates the page from `{baseDir}/assets/`. To check the CLI with synthetic meshes, run `node --test "{baseDir}/scripts/check-preview.mjs"`.
