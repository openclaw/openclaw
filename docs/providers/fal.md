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

The default model is `fal/fal-ai/flux/dev`. Other fal image model ids also work and behave like Flux.

| Capability     | Value                                                                                   |
| -------------- | --------------------------------------------------------------------------------------- |
| Max images     | 4 per request; Krea 2: 1 per request                                                    |
| Size overrides | `1024x1024`, `1024x1536`, `1536x1024`, `1024x1792`, `1792x1024`                         |
| Aspect ratio   | Supported everywhere except Flux image-to-image                                         |
| Resolution     | `1K`, `2K`, `4K` (per-model limits below)                                               |
| Output format  | `png` (default) or `jpeg`. GPT Image 2.5 also supports `webp`. Krea 2 ignores overrides |

Edits with reference images have per-model limits:

| Model family              | Model ref after `fal/`                                | Max reference images |
| ------------------------- | ----------------------------------------------------- | -------------------- |
| Flux and other fal models | `fal-ai/flux/dev` (default)                           | 1                    |
| GPT Image 2.5             | `openai/gpt-image-2.5/{flare,sunburst}/text-to-image` | 16                   |
| Older GPT Image           | `openai/gpt-image-*`                                  | 10                   |
| Grok Imagine              | `xai/grok-imagine-image`                              | 3                    |
| Nano Banana (legacy)      | `fal-ai/nano-banana`                                  | 3                    |
| Nano Banana 2             | `fal-ai/nano-banana-*`                                | 14                   |
| Nano Banana 2 Lite        | `google/nano-banana-2-lite`                           | 14                   |
| Krea 2                    | `krea/v2/{medium,large}/text-to-image`                | 10 style references  |

Size and shape limits:

- **Flux edits** reject `size`, `aspectRatio`, and `resolution`.
- **GPT Image 2 edits** combine an explicit `resolution` and `aspectRatio` into
  nearby dimensions within [fal’s size limits](https://fal.ai/learn/devs/gpt-image-2-5-vs-gpt-image-2)
  (checked 2026-12-31). Resolution tiers are hints, not exact pixel dimensions.
  Choosing only an aspect ratio keeps the usual preset sizing.
- **Nano Banana 2** also accepts `4:1`, `1:4`, `8:1`, and `1:8`. For
  `fal-ai/nano-banana-2` and its `/edit` endpoint, `size` selects the closest native
  aspect ratio rather than a pixel-size preset: `1080x1350` selects `4:5`. An
  explicit `aspectRatio` takes precedence. `size=auto` does not force an aspect
  ratio, and a size hint does not guarantee exact output pixels.
- **Grok Imagine** accepts ratios such as `2:1`, `20:9`, and `19.5:9`, and only `1K` or `2K`.
- **Legacy Nano Banana** and **Nano Banana 2 Lite** reject `resolution`.

### GPT Image 2.5

Select either variant:

- `fal/openai/gpt-image-2.5/flare/text-to-image`
- `fal/openai/gpt-image-2.5/sunburst/text-to-image`

References use the matching `/edit` model. You can also select
`fal/openai/gpt-image-2.5/flare/edit` or `fal/openai/gpt-image-2.5/sunburst/edit`
directly.

| Option        | Values                                                                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `quality`     | `low`, `medium`, `high` (default), `xhigh`, `max`, `auto`                                                                                        |
| `background`  | `transparent` (with `png` or `webp` output), `opaque`, `auto`                                                                                    |
| `size`        | `auto`, or dimensions such as `1536x864`: divisible by 16, edges up to 3840 pixels, 655,360-8,294,400 total pixels, aspect ratio from 1:3 to 3:1 |
| `aspectRatio` | Converted to valid dimensions, for example `3:2` becomes `1536x1024`                                                                             |
| `resolution`  | Not supported                                                                                                                                    |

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

- `fal/krea/v2/medium/text-to-image`: faster; illustration, anime, painting, and artistic styles
- `fal/krea/v2/large/text-to-image`: slower; photoreal, raw texture, film grain, and detailed looks

`fal.creativity` accepts `raw`, `low`, `medium` (default), and `high`. Use
`aspectRatio` to set the shape. OpenClaw maps `size` to the closest supported
ratio. Krea 2 does not support `resolution` or `outputFormat`. If you request
an output format, OpenClaw reports the ignored setting and generates the image
in Krea's default format.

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

The default model is `fal/fal-ai/minimax/video-01-live`. Jobs time out after 20 minutes by default.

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

    Use a `text-to-video` model for a prompt alone. The
    `image-to-video` models need one starting image. For a video reference,
    choose a Seedance `reference-to-video` model. OpenClaw skips models that do not fit
    and tries the next configured fallback.

    HeyGen accepts only a prompt; it rejects reference images. MiniMax Live accepts a prompt
    and one optional reference image. Both ignore other settings, including `durationSeconds`.

    OpenClaw picks the nearest supported duration and reports settings that it ignored:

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

    Custom models that are not listed here receive `size`, `aspectRatio`, `resolution`, and
    `durationSeconds` unchecked.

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

| Model                                      | Formats  | Duration      | Lyrics | Instrumental |
| ------------------------------------------ | -------- | ------------- | ------ | ------------ |
| `fal/fal-ai/minimax-music/v2.6` (default)  | mp3, wav | Automatic     | Yes    | Yes          |
| `fal/fal-ai/ace-step/prompt-to-audio`      | wav      | 5–240 seconds | No     | Yes          |
| `fal/fal-ai/stable-audio-25/text-to-audio` | wav      | 1–190 seconds | No     | No           |

MiniMax does not accept lyrics and instrumental mode in the same request, and rejects
`durationSeconds`. The `music_generate` tool accepts whole seconds only.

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

If you use a custom relay, it must return public audio URLs. Private or internal URLs are
rejected; return a short-lived signed HTTPS URL on a public host instead.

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
