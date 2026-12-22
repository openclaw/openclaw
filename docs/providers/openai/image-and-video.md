---
summary: "Generate and edit images with OpenAI gpt-image"
read_when:
  - You are generating or editing images through the openai provider
  - You need transparent-background image output
title: "OpenAI image generation"
sidebarTitle: "Image generation"
---

## Image generation

The `image_generate` tool can create and edit images with OpenAI. Use an OpenAI API
key or a Codex OAuth profile in OpenClaw. Sign in with ChatGPT (SIWC) and a separate
`codex login` do not work with this tool.

| Capability                | OpenAI API key                     | Codex OAuth                          |
| ------------------------- | ---------------------------------- | ------------------------------------ |
| Model ref                 | `openai/gpt-image-2`               | `openai/gpt-image-2`                 |
| Auth                      | `OPENAI_API_KEY`                   | OpenAI Codex OAuth sign-in           |
| Max images per request    | 4                                  | 4                                    |
| Edit mode                 | Enabled (up to 5 reference images) | Enabled (up to 5 reference images)   |
| Moderation                | `low` or `auto`; generate and edit | `low` or `auto`; generate and edit   |
| Size overrides            | Supported, including 2K/4K sizes   | Supported, including 2K/4K sizes     |
| Aspect ratio / resolution | Not forwarded to OpenAI Images API | Mapped to a supported size when safe |

```json5
{
  agents: {
    defaults: {
      mediaModels: { image: { primary: "openai/gpt-image-2" } },
    },
  },
}
```

See [Image Generation](/tools/image-generation) for shared tool parameters and provider
selection.

`gpt-image-2` is the default. If your config still selects `gpt-image-1` or
`gpt-image-1-mini`, run `openclaw doctor --fix`.

<a id="gpt-image-2.5" />

### GPT Image 2.5 and 2.6

Select one of these models explicitly:

- `openai/gpt-image-2.6-sunburst`: detailed work such as dense text, complex layouts, and consistent multi-step edits.
- `openai/gpt-image-2.6-flare`: fast iteration.
- `openai/gpt-image-2.5-sunburst` and `openai/gpt-image-2.5-flare`.

All four support generation and edits through the OpenAI Images API. Use an API key: access with a
ChatGPT/Codex subscription is not confirmed. The default remains `openai/gpt-image-2`.
OpenClaw does not support the GPT Image 2.6 `complexity` setting, SVG output, or animated GIF output.

Export `OPENAI_API_KEY` and select API-key authentication:

```json5
{
  models: {
    providers: {
      openai: {
        baseUrl: "https://api.openai.com/v1",
        auth: "api-key",
        models: [],
      },
    },
  },
}
```

You need this setting if you also have an OpenAI OAuth profile. The environment
variable alone does not override that profile.

All four models accept `low`, `medium`, `high`, `xhigh`, `max`, or `auto` quality.
Use PNG or WebP for transparent backgrounds. Edits accept up to 5 reference
images through OpenClaw.

```bash
openclaw infer image generate \
  --model openai/gpt-image-2.6-flare \
  --prompt "A simple red circle sticker on a transparent background" \
  --quality low --output-format webp --background transparent --json

openclaw infer image edit \
  --model openai/gpt-image-2.6-sunburst \
  --file /path/to/reference.png \
  --prompt "Keep the shape and change the color to blue" \
  --quality low --size auto --json
```

`size` accepts `auto` or `WIDTHxHEIGHT`. Dimensions must be divisible by 16,
with no edge above 3840 pixels and total pixels between 655,360 and 8,294,400.
The aspect ratio must be between 1:3 and 3:1.

### Other Image Models

GPT Image 1.x uses `1024x1024`, `1536x1024`, or `1024x1536`. OpenClaw maps other sizes
to one of these. OpenAI has retired `dall-e-2` and `dall-e-3`.

For a transparent background, use `openai/gpt-image-1.5` with PNG or WebP output. On
OpenAI's own endpoints, OpenClaw switches transparent `gpt-image-2` requests to
`gpt-image-1.5` for you.

```bash
openclaw infer image generate \
  --model openai/gpt-image-1.5 \
  --output-format png \
  --background transparent \
  --prompt "A simple red circle sticker on a transparent background" \
  --json
```

The same flags work with `openclaw infer image edit`. `--openai-background` is an alias
for `--background`. Use
`--quality low|medium|high|auto` to control quality and cost, and
`--openai-moderation low|auto` to set moderation.

### Choose Codex OAuth or an API key

If you have an `openai` OAuth profile, OpenClaw uses it for images and does not fall
back to `OPENAI_API_KEY`. These requests run on `gpt-6-astra`. If your ChatGPT plan
rejects that model, OpenClaw tries the OpenAI chat models configured for your agent.

To use the Images API instead, configure `models.providers.openai` with an API key,
custom base URL, or Azure endpoint. If that endpoint has a private address on a trusted
LAN, also set `browser.ssrfPolicy.dangerouslyAllowPrivateNetwork: true`. OpenClaw
blocks private image endpoints without it.

### Tool examples

Generate:

```
/tool image_generate model=openai/gpt-image-2 prompt="A polished launch poster for OpenClaw on macOS" size=3840x2160 count=1
```

Generate a transparent PNG:

```
/tool image_generate model=openai/gpt-image-1.5 prompt="A simple red circle sticker on a transparent background" outputFormat=png background=transparent
```

Edit:

```
/tool image_generate model=openai/gpt-image-2 prompt="Preserve the object shape, change the material to translucent glass" image=/path/to/reference.png size=1024x1536
```

OpenAI retired its Sora video API on 2026-09-24; see [Video generation](/tools/video-generation) for supported providers.
