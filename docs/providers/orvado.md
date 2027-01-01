---
summary: "Orvado video, image, and LLM generation setup and supported models"
title: "Orvado"
read_when:
  - You want to use Orvado for video, image, or chat model generation
  - You need ORVADO_API_KEY setup or supported Orvado models
---

OpenClaw includes the bundled `orvado` plugin, enabled by default, for
[Orvado](https://orvado.dev) video generation, image generation, and
OpenAI-compatible chat models.

| Property            | Value                           |
| ------------------- | ------------------------------- |
| Provider id         | `orvado`                        |
| Auth env var        | `ORVADO_API_KEY`                |
| Onboarding flag     | `--auth-choice orvado-api-key`  |
| Direct CLI flag     | `--orvado-api-key <key>`        |
| Base URL            | `https://orvado.dev/v1`         |
| Default chat model  | `orvado/gpt-6.1-sol`            |
| Default image model | `orvado/gpt-image-2.6-sunburst` |
| Default video model | `orvado/kling-4.0`              |

## Setup

Run onboarding or set the environment variable:

```bash
openclaw onboard --auth-choice orvado-api-key
```

```bash
export ORVADO_API_KEY="example-orvado-key-not-real"
```

## Video generation

Orvado submits async video tasks to `POST /v1/async/videos` with an
`Idempotency-Key` header and polls `GET /v1/async/videos/{id}` until completion.
Choose a model using its full `orvado/<model>` reference:

| Family             | Model IDs                                                                                                          | Duration (s) | Resolutions                   | Audio toggle |
| ------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------ | ----------------------------- | ------------ |
| Kling 4.0          | `kling-4.0` (default)                                                                                              | 3–30         | `720P`, `1080P`               | Provider-set |
| Kling 4.0 Flash    | `kling-4.0-flash`                                                                                                  | 3–20         | `720P`                        | Provider-set |
| Kling 4.5          | `kling-4.5-preview`, `kling-4.5-multi`                                                                             | 3–15         | `480P`                        | Provider-set |
| Seedance 2.6       | `seedance-2.6`, `dreamina-seedance-2-6-261215`                                                                     | 4–30         | `720P`, `1080P`, `4K`         | Yes          |
| Seedance 2.6 Flash | `seedance-2.6-flash`                                                                                               | 4–30         | `720P`, `1080P`               | Yes          |
| Seedance 2.5       | `seedance-2.5`, `dreamina-seedance-2-5-260628`                                                                     | 4–30         | `480P`, `720P`, `1080P`       | Yes          |
| Seedance 2.0       | `seedance-2.0`, `dreamina-seedance-2-0-260128`                                                                     | 5–15         | `480P`, `720P`, `1080P`, `4K` | Yes          |
| Seedance 2.0 Fast  | `seedance-2.0-fast`, `seedance-2.0-mini`, `dreamina-seedance-2-0-fast-260128`, `dreamina-seedance-2-0-mini-260615` | 4–15         | `480P`, `720P`                | Yes          |
| MAGI-2             | `magi-2`                                                                                                           | 4–30         | `1080P`                       | Yes          |
| Runway Gen-4.5     | `runway-gen-4.5`                                                                                                   | 5 or 10      | `720P`                        | No           |
| Runway Gen-4 Turbo | `runway-gen-4-turbo` (image-to-video only)                                                                         | 2–10         | `720P`                        | No           |

The table lists the cataloged video models. OpenClaw also passes unlisted Orvado
model IDs through unchanged.

Video reference media inputs (`first_frame`, `last_frame`, `reference_image`,
`reference_video`, `reference_audio`) require public `https://` URLs. Local
binary buffers are rejected before submission.

Set the default video model:

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        video: {
          primary: "orvado/kling-4.0",
        },
      },
    },
  },
}
```

Orvado video jobs wait up to ten minutes by default. Change this with
`agents.defaults.mediaModels.video.timeoutMs`.

### Recovering a finished video

Errors from the Orvado provider's video download include the completed task ID.
Use that ID with `GET /v1/async/videos/{id}` (documented in the
[Orvado Video API reference](https://docs.orvado.dev/videos)) to retrieve the
existing output URL instead of starting another generation.

## Image generation

Orvado serves OpenAI-compatible image generation (`POST /v1/images/generations`)
and multipart image editing (`POST /v1/images/edits`) with `response_format: "url"`:

- **GPT Image 2.6**: `gpt-image-2.6-sunburst` (default), `gpt-image-2.6-flare`
- **GPT Image 2.5**: `gpt-image-2.5-sunburst`, `gpt-image-2.5-flare`
- **Nano Banana / Gemini Image**: `nano-banana-3`, `nano-banana-pro`, `nano-banana-2.1`,
  `nano-banana-2`, `nano-banana-2-lite`, `gemini-nano-banana-3`,
  `gemini-nano-banana-2.1`, `gemini-3-pro-image`, `gemini-3.1-flash-image`,
  `gemini-3.1-flash-lite-image`

Nano Banana models accept `aspect_ratio`, `resolution` (`1k`, `2k`, `4k`), and
`output_format: "png"`. GPT Image models accept pixel `size` values such as
`1024x1024`, `1536x1024`, `2048x2048`, and `3840x2160`.

## Chat models

Orvado exposes an OpenAI-compatible chat completions endpoint at
`https://orvado.dev/v1` with frontier models across OpenAI (`gpt-6.1-sol`,
`gpt-6-astra`, `gpt-6.3-astra`), Anthropic (`claude-opus-5-5`,
`claude-sonnet-5-5`), and Google (`gemini-4-neon`, `gemini-4-hydrogen`,
`gemini-3.8-flash`, `gemini-helium`), plus live model discovery from `/v1/models`.

## Related

- [Orvado documentation](https://docs.orvado.dev)
- [Live Orvado pricing feed](https://orvado.dev/v1/pricing)
- [Video generation](/tools/video-generation)
- [Image generation](/tools/image-generation)
- [Provider directory](/providers/index)
