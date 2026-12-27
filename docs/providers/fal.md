---
summary: "fal image, video, and music generation setup in OpenClaw"
title: "Fal"
read_when:
  - You want to use fal image generation in OpenClaw
  - You need the FAL_KEY auth flow
  - You want fal defaults for image_generate, video_generate, or music_generate
---

OpenClaw ships a bundled `fal` provider for hosted image, video, and music
generation.

| Property | Value                                                                           |
| -------- | ------------------------------------------------------------------------------- |
| Provider | `fal`                                                                           |
| Auth     | `FAL_KEY` (preferred; `FAL_API_KEY` also works as a fallback)                   |
| API      | fal model endpoints (`https://fal.run`; video jobs use `https://queue.fal.run`) |
| Base URL | Override with `models.providers.fal.baseUrl`                                    |

## Getting started

<Steps>
  <Step title="Get an API key">
    Create a key at [fal.ai/dashboard/keys](https://fal.ai/dashboard/keys).
  </Step>
  <Step title="Set the API key">
    ```bash
    openclaw onboard --auth-choice fal-api-key
    ```

    Non-interactive setups can pass `--fal-api-key <key>` or export `FAL_KEY`.
    Onboarding also sets `fal/fal-ai/flux/dev` as the default image model when
    none is configured.

  </Step>
  <Step title="Set a default image model">
    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            image: {
              primary: "fal/fal-ai/flux/dev",
            },
          },
        },
      },
    }
    ```
  </Step>
</Steps>

## Image generation

The bundled `fal` image-generation provider defaults to
`fal/fal-ai/flux/dev`.

| Capability     | Value                                                                                   |
| -------------- | --------------------------------------------------------------------------------------- |
| Max images     | 4 per request; Krea 2: 1 per request                                                    |
| Size overrides | `1024x1024`, `1024x1536`, `1536x1024`, `1024x1792`, `1792x1024`                         |
| Aspect ratio   | Supported everywhere except Flux image-to-image                                         |
| Resolution     | `1K`, `2K`, `4K` (per-model limits below)                                               |
| Output format  | `png` (default) or `jpeg`. GPT Image 2.5 also supports `webp`. Krea 2 ignores overrides |

Edit requests (reference images via the shared `image` / `images` parameters)
route to a per-model edit endpoint with per-model reference limits:

| Model family              | Model ref after `fal/`                                | Edit endpoint     | Max reference images |
| ------------------------- | ----------------------------------------------------- | ----------------- | -------------------- |
| Flux and other fal models | `fal-ai/flux/dev` (default)                           | `/image-to-image` | 1                    |
| GPT Image 2.5             | `openai/gpt-image-2.5/{flare,sunburst}/text-to-image` | sibling `/edit`   | 16                   |
| Older GPT Image           | `openai/gpt-image-*`                                  | `/edit`           | 10                   |
| Grok Imagine              | `xai/grok-imagine-image`                              | `/edit`           | 3                    |
| Nano Banana (legacy)      | `fal-ai/nano-banana`                                  | `/edit`           | 3                    |
| Nano Banana 2             | `fal-ai/nano-banana-*`                                | `/edit`           | 14                   |
| Nano Banana 2 Lite        | `google/nano-banana-2-lite`                           | `/edit`           | 14                   |
| Krea 2                    | `krea/v2/{medium,large}/text-to-image`                | none (style refs) | 10 style references  |

<Warning>
FLUX dev image-to-image requests reject `size`, `aspectRatio`, and `resolution`
overrides; the edit endpoint has no `image_size` field. Text-to-image geometry
remains supported. GPT
Image and Nano Banana 2 edit requests use fal's `/edit` endpoint and accept
aspect-ratio hints. Nano Banana 2 also accepts extra-native wide/tall ratios
such as `4:1`, `1:4`, `8:1`, and `1:8`; Krea 2 validates its own smaller
aspect-ratio subset. Grok Imagine has its own ratio list (including `2:1`,
`20:9`, `19.5:9`, and their inverses) and only accepts `1K`/`2K` resolutions;
legacy Nano Banana and Nano Banana 2 Lite reject `resolution` overrides.
</Warning>

### GPT Image 2.5

Select either variant:

- `fal/openai/gpt-image-2.5/flare/text-to-image`
- `fal/openai/gpt-image-2.5/sunburst/text-to-image`

References select the sibling `/edit` endpoint. You can also select
`fal/openai/gpt-image-2.5/flare/edit` or `fal/openai/gpt-image-2.5/sunburst/edit`
explicitly.

Both variants support `quality: "low"`, `"medium"`, `"high"`, `"xhigh"`,
`"max"`, or `"auto"`. The fal default is `high`.
They accept `background: "transparent"`, `"opaque"`, or `"auto"`.
For transparency, use `outputFormat: "png"` or `"webp"`.
These controls do not change older fal models.

Use `size: "auto"` or explicit dimensions such as `1536x864`.
Dimensions must be divisible by 16, with no edge above 3840 pixels.
Total pixels must be 655,360-8,294,400, with an aspect ratio from 1:3 to 3:1.
OpenClaw converts aspect-ratio hints to valid dimensions.
For example, `aspectRatio: "3:2"` produces `1536x1024`.
Use `size` to choose exact dimensions. OpenClaw rejects invalid explicit sizes.
These models reject `resolution` overrides. Edits without geometry hints keep
fal's automatic size selection.

```bash
openclaw infer image generate \
  --model fal/openai/gpt-image-2.5/flare/text-to-image \
  --prompt "A simple red circle sticker" \
  --quality low --size 1024x1024 --json

openclaw infer image edit \
  --model fal/openai/gpt-image-2.5/sunburst/edit \
  --file /path/to/reference.png \
  --prompt "Keep the shape and change the color to blue" \
  --quality low --size auto --json
```

### Krea 2

Krea 2 models use fal's native Krea payload schema. OpenClaw sends
`aspect_ratio`, `creativity`, and `image_style_references` instead of the
generic `image_size` / edit-endpoint payload used by Flux. The model refs are:

- `fal/krea/v2/medium/text-to-image`
- `fal/krea/v2/large/text-to-image`

Use Medium for faster expressive illustration, anime, painting, and artistic
styles. Use Large for slower photoreal, raw texture, film grain, and detailed
looks. Krea defaults to `fal.creativity: "medium"`; supported values are
`raw`, `low`, `medium`, and `high`.

Krea 2 exposes aspect ratio, not `image_size`, in fal's request schema. Prefer
`aspectRatio`; OpenClaw maps `size` to the closest supported Krea aspect ratio
and rejects `resolution` for Krea rather than dropping it.

Use `outputFormat: "png"` when you want PNG output from fal models that expose
`output_format`. Outside GPT Image 2.5, fal models do not declare a
transparent-background control in OpenClaw. They report `background` as an
ignored override.
Krea 2 endpoints do not expose an `output_format` request field through fal, so
OpenClaw reports `outputFormat` as ignored and generates the image in Krea's default format.

To use Krea 2 Medium:

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        image: {
          primary: "fal/krea/v2/medium/text-to-image",
        },
      },
    },
  },
}
```

## Video generation

The bundled `fal` video-generation provider defaults to
`fal/fal-ai/minimax/video-01-live`.

| Capability | Value                                                              |
| ---------- | ------------------------------------------------------------------ |
| Modes      | Text-to-video, single-image reference, Seedance reference-to-video |
| Runtime    | Queue-backed submit/status/result flow for long-running jobs       |
| Timeout    | 20 minutes per job by default; status polled every 5 seconds       |

<AccordionGroup>
  <Accordion title="Available video models">
    **MiniMax (default):**

    - `fal/fal-ai/minimax/video-01-live`

    **HeyGen video-agent:**

    - `fal/fal-ai/heygen/v2/video-agent`

    **Kling and Wan:**

    - `fal/fal-ai/kling-video/v2.1/master/text-to-video`
    - `fal/fal-ai/wan/v2.2-a14b/text-to-video`
    - `fal/fal-ai/wan/v2.2-a14b/image-to-video`

    **Seedance:** `fal/bytedance/seedance-<version>/<mode>`, for example
    `fal/bytedance/seedance-2.6/flash/text-to-video`

    - `<version>`: `2.0`, `2.0/fast`, `2.0/mini`, `2.0/us`, `2.5`, `2.5/flash`, `2.5/us`, `2.6`, or `2.6/flash`
    - `<mode>`: `text-to-video`, `image-to-video`, or `reference-to-video`

    Use a listed `text-to-video` endpoint for a prompt alone. The listed
    `image-to-video` endpoints require one starting image. For a video reference,
    choose a Seedance `reference-to-video` endpoint. OpenClaw skips incompatible
    endpoints before submission and tries the next configured fallback.

    HeyGen Video Agent requests send only the prompt. Reference images are
    rejected before a job is submitted: remove the image or choose a video model
    that supports images. The [published fal input schema](https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=fal-ai/heygen/v2/video-agent)
    has no image input (checked December 8, 2026).

    MiniMax Live requests still send the prompt plus an optional single reference
    image. Other overrides for MiniMax Live and HeyGen are not forwarded and appear
    in `ignoredOverrides`, including `durationSeconds`.

    Each listed endpoint has its own controls. OpenClaw selects the nearest
    supported duration and reports the adjustment. Resolution hints are matched
    against each model's choices; hints that cannot be matched are reported as
    ignored. The endpoint schemas below were checked on December 18, 2026.

    | Family | OpenClaw duration choices | Resolutions | Audio toggle |
    | --- | --- | --- | --- |
    | [Kling v2.1 master](https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=fal-ai/kling-video/v2.1/master/text-to-video) | 5 or 10 seconds | Ignored | Ignored |
    | [Wan v2.2 a14b](https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=fal-ai/wan/v2.2-a14b/text-to-video) | Whole seconds from 2 to 10 | `480p`, `580p`, `720p` | Ignored |
    | [Seedance 2.0](https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=bytedance/seedance-2.0/text-to-video), 2.0 US | Whole seconds from 4 to 15 | `480p`, `720p`, `1080p`, `4k` | Supported |
    | [Seedance 2.0 fast](https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=bytedance/seedance-2.0/fast/text-to-video), 2.0 mini | Whole seconds from 4 to 15 | `480p`, `720p` | Supported |
    | [Seedance 2.5](https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=bytedance/seedance-2.5/text-to-video), 2.5 US | Whole seconds from 4 to 30 | `480p`, `720p`, `1080p`, `4k` | Supported |
    | [Seedance 2.5 Flash](https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=bytedance/seedance-2.5/flash/text-to-video) | Whole seconds from 4 to 30 | `480p`, `720p` | Supported |
    | [Seedance 2.6](https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=bytedance/seedance-2.6/text-to-video) | Whole seconds from 4 to 30 | `720p`, `1080p`, `4k` | Supported |
    | [Seedance 2.6 Flash](https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=bytedance/seedance-2.6/flash/text-to-video) | Whole seconds from 4 to 30 | `720p`, `1080p` | Supported |

    Seedance 2.5 and 2.6 `image-to-video` ignore `aspectRatio`.

    Wan duration requests use a nominal frame budget at 16 fps, not a measured
    output duration. Omitting duration keeps the endpoint default.

    No listed endpoint accepts a raw `size`. OpenClaw uses it as an aspect-ratio
    hint when possible; otherwise it reports it as ignored. Unlisted custom
    endpoints preserve forwarding of `size`, `aspectRatio`, `resolution`, and
    `durationSeconds`. Their control schemas are not validated by OpenClaw.

  </Accordion>

  <Accordion title="Seedance 2.0 config example">
    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            video: {
              primary: "fal/bytedance/seedance-2.0/fast/text-to-video",
            },
          },
        },
      },
    }
    ```
  </Accordion>

  <Accordion title="Seedance 2.0 reference-to-video config example">
    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            video: {
              primary: "fal/bytedance/seedance-2.0/fast/reference-to-video",
            },
          },
        },
      },
    }
    ```

    Reference-to-video accepts up to 9 images, 3 videos, and 3 audio references
    through the shared `video_generate` `images`, `videos`, and `audioRefs`
    parameters, with at most 12 total reference files. Audio references require
    at least one image or video reference in the same request.

  </Accordion>

  <Accordion title="HeyGen video-agent config example">
    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            video: {
              primary: "fal/fal-ai/heygen/v2/video-agent",
            },
          },
        },
      },
    }
    ```
  </Accordion>
</AccordionGroup>

## Music generation

The bundled `fal` plugin also registers a music-generation provider for the
shared `music_generate` tool.

Generated audio downloads, including redirects, use public-network destination
checks. Custom relays must return public audio URLs; private or internal asset
URLs are rejected. If your relay serves audio from private storage, return a
short-lived signed HTTPS URL on a public host instead. The downloader does not
forward the fal API key.

| Capability    | Value                                                                                                                         |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Default model | `fal/fal-ai/minimax-music/v2.6`                                                                                               |
| Models        | `fal-ai/minimax-music/v2.6` (mp3, wav), `fal-ai/ace-step/prompt-to-audio` (wav), `fal-ai/stable-audio-25/text-to-audio` (wav) |
| Duration      | MiniMax: automatic; ACE-Step: 5–240 seconds; Stable Audio: integer seconds from 1–190                                         |
| Runtime       | Synchronous request plus generated audio download                                                                             |

The [MiniMax Music 2.6 schema](https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=fal-ai/minimax-music/v2.6) lists MP3 as the default (checked December 2, 2026).

Use fal as the default music provider:

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        music: {
          primary: "fal/fal-ai/minimax-music/v2.6",
        },
      },
    },
  },
}
```

`fal-ai/minimax-music/v2.6` supports explicit lyrics and instrumental mode,
but not both in the same request. ACE-Step and Stable Audio are
prompt-to-audio endpoints; choose them with the `model` override when you want
those model families. ACE-Step rejects explicit lyrics; Stable Audio rejects
both lyrics and instrumental mode.

MiniMax Music 2.6 rejects `durationSeconds`; fal does not document a duration
input for that endpoint. Stable Audio rejects fractional durations and values
outside 1–190 seconds. The SDK and music runtime accept fractional ACE-Step
durations from 5–240 seconds; the `music_generate` tool accepts only integer
seconds. These constraints are checked before submission, without rounding or
clamping.

<Tip>
The tables and accordions above cover the model families the bundled fal
provider special-cases. Other fal image endpoint ids can still be selected as
the image model; they are treated like Flux (generic `image_size` payload, one
reference image via `/image-to-image`).
</Tip>

## Related

<CardGroup cols={2}>
  <Card title="Image generation" href="/tools/image-generation" icon="image">
    Shared image tool parameters and provider selection.
  </Card>
  <Card title="Video generation" href="/tools/video-generation" icon="video">
    Shared video tool parameters and provider selection.
  </Card>
  <Card title="Music generation" href="/tools/music-generation" icon="music">
    Shared music tool parameters and provider selection.
  </Card>
  <Card title="Configuration reference" href="/gateway/config-agents#agent-defaults" icon="gear">
    Agent defaults including image, video, and music model selection.
  </Card>
</CardGroup>
