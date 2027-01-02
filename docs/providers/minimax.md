---
summary: "Use MiniMax models in OpenClaw"
read_when:
  - You want MiniMax models in OpenClaw
  - You need MiniMax setup guidance
title: "MiniMax"
---

The bundled `minimax` plugin provides chat, image, music, and video generation, image understanding, speech, and web search.

| Provider ID      | Auth    | Model refs               | Capabilities       |
| ---------------- | ------- | ------------------------ | ------------------ |
| `minimax`        | API key | `minimax/<model>`        | All                |
| `minimax-portal` | OAuth   | `minimax-portal/<model>` | All but web search |

<Tip>
Referral link for MiniMax Coding Plan (10% off): [MiniMax Coding Plan](https://platform.minimax.io/subscribe/coding-plan?code=DbXJTRClnb&source=link)
</Tip>

## Built-in catalog

| Chat model                   | Description                                                              |
| ---------------------------- | ------------------------------------------------------------------------ |
| `MiniMax-M3`                 | Default hosted reasoning model                                           |
| `MiniMax-M4`                 | Adjustable effort, text and image input, 1,000,000-token context         |
| `MiniMax-M3.1-Flash`         | Adjustable effort, text and image input, 1,000,000-token context         |
| `MiniMax-M3.1-Flash-Preview` | Legacy ID for saved configurations. Use `MiniMax-M3.1-Flash` in new ones |

`MiniMax-M3.1-Flash` costs $0.15 input, $0.60 output, and $0.015 cache read per 1M tokens, and also works with Token Plan and MiniMax Code. The Preview ID shows zero cost because MiniMax published no per-token price; it is not free.

MiniMax retired the M2 generation (M2 through M2.7); requests to those IDs return 404.

OpenClaw caps bundled M4 requests at 131,072 output tokens. Lower limits and disabled capabilities reported by your account take precedence.

For `MiniMax-M3.1-Flash` on the MiniMax Anthropic-compatible route, OpenClaw uses the model's output limit, bounded by MiniMax's published 512K maximum (524,288 tokens), when no request limit is set. The bundled default remains 128K (131,072 tokens); smaller model limits and explicit request limits still apply. Thinking is included in this budget, not added on top. Sources checked 2026-12-29: [model limits](https://platform.minimax.io/docs/guides/text-models-matrix.md), [token units](https://platform.minimax.io/docs/m-plan/codex.md), and [thinking accounting](https://platform.minimax.io/docs/api-reference/text-anthropic-api.md). This does not change arbitrary custom-provider IDs.

For international pay-as-you-go API keys, OpenClaw estimates M4 cost at [MiniMax's published USD rates](https://platform.minimax.io/docs/pricing/overview): $0.80 input, $3.10 output, and $0.05 cache read per million tokens. MiniMax does not publish a cache-write rate. Usage without a known rate, including China and subscription accounts, keeps its token counts and shows as unpriced rather than free.

M4, M3.1 Flash, and M3 turn on [Code Mode](/tools/code-mode) automatically unless you configure it. For media models, see [Capabilities](#capabilities).

## Getting started

Run onboarding for your auth method and region:

| Auth                | Region        | Command                                               | API host           |
| ------------------- | ------------- | ----------------------------------------------------- | ------------------ |
| OAuth (Coding Plan) | International | `openclaw onboard --auth-choice minimax-global-oauth` | `api.minimax.io`   |
| OAuth (Coding Plan) | China         | `openclaw onboard --auth-choice minimax-cn-oauth`     | `api.minimaxi.com` |
| API key             | International | `openclaw onboard --auth-choice minimax-global-api`   | `api.minimax.io`   |
| API key             | China         | `openclaw onboard --auth-choice minimax-cn-api`       | `api.minimaxi.com` |

Then check the models and choose one:

```bash
openclaw models list --provider minimax          # API key
openclaw models list --provider minimax-portal   # OAuth
openclaw models set minimax/MiniMax-M3
```

If an OAuth refresh is refused, run `openclaw models auth login --provider minimax-portal` again. This happens for older saved sign-ins, or when `models.providers.minimax-portal.baseUrl` points to the other region.

### Config example

Set `baseUrl` to your region's host:

```json5
{
  env: { vars: { MINIMAX_API_KEY: "sk-..." } },
  agents: { defaults: { model: { primary: "minimax/MiniMax-M3" } } },
  models: {
    mode: "merge",
    providers: {
      minimax: {
        baseUrl: "https://api.minimax.io/anthropic",
        apiKey: "${MINIMAX_API_KEY}",
        api: "anthropic-messages",
        models: [
          {
            id: "MiniMax-M3",
            name: "MiniMax M3",
            reasoning: true,
            input: ["text", "image"],
            compat: { codeMode: "preferred" },
            cost: { input: 0.6, output: 2.4, cacheRead: 0.12, cacheWrite: 0 },
            contextWindow: 1000000,
            maxTokens: 131072,
          },
        ],
      },
    },
  },
}
```

<a id="configure-via-openclaw-configure" />

You can also run `openclaw configure` and choose **Model/auth**.

## Capabilities

Select a media model in `agents.defaults.mediaModels`. With OAuth, use `minimax-portal/` refs, for example `minimax-portal/music-2.6`:

```json5
{
  agents: {
    defaults: {
      mediaModels: {
        image: { primary: "minimax/MiniMax-H3-Image" },
        music: { primary: "minimax/music-2.6" },
        video: { primary: "minimax/MiniMax-Hailuo-2.3" },
      },
    },
  },
}
```

### Image generation

|                  | `image-01`                                                | `MiniMax-H3-Image`, `MiniMax-H3-Image-Highspeed`                                                                                       |
| ---------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Output images    | Up to 9                                                   | Up to 10 (`maxCount`)                                                                                                                  |
| Reference images | 1 per edit                                                | Up to 16 per edit                                                                                                                      |
| `aspectRatio`    | `1:1`, `16:9`, `4:3`, `3:2`, `2:3`, `3:4`, `9:16`, `21:9` | Any integer ratio from `1:3` to `3:1`, or `auto`                                                                                       |
| Size             |                                                           | `resolution` `1K`, `2K`, or `4K` (default), or `size` as `WIDTHxHEIGHT` (655,360–20,000,000 pixels) without `aspectRatio`/`resolution` |
| `outputFormat`   |                                                           | `png`, `jpeg` (default), or `webp`                                                                                                     |

H3 output is capped at 20,000,000 total pixels for `png` and 80,000,000 for `jpeg`/`webp`. H3 requests wait up to 610 seconds by default.

For the China endpoint, set `MINIMAX_API_HOST=https://api.minimax.cn` or
`MINIMAX_API_HOST=https://api.minimaxi.com`. Image generation also uses the
selected provider's `baseUrl` to detect the region. Requests always go to the
dedicated MiniMax image endpoint for that region. See [Image Generation](/tools/image-generation).

### Text-to-speech

| Setting                         | Env var                | Default                       | Description                     |
| ------------------------------- | ---------------------- | ----------------------------- | ------------------------------- |
| `tts.providers.minimax.baseUrl` | `MINIMAX_API_HOST`     | `https://api.minimax.io`      | API host.                       |
| `tts.providers.minimax.model`   | `MINIMAX_TTS_MODEL`    | `speech-2.8-hd`               | TTS model ID.                   |
| `tts.providers.minimax.voiceId` | `MINIMAX_TTS_VOICE_ID` | `English_expressive_narrator` | Voice ID.                       |
| `tts.providers.minimax.speed`   |                        | `1.0`                         | Playback speed, `0.5..2.0`.     |
| `tts.providers.minimax.vol`     |                        | `1.0`                         | Volume, `(0, 10]`.              |
| `tts.providers.minimax.pitch`   |                        | `0`                           | Integer pitch shift, `-12..12`. |

- Models: `speech-2.8-hd`, `speech-2.8-turbo`, `speech-2.6-hd`, `speech-2.6-turbo`, `speech-02-hd`, `speech-02-turbo`, `speech-01-hd`, `speech-01-turbo`.
- Auth order: `tts.providers.minimax.apiKey`, `minimax-portal` profiles, `MINIMAX_OAUTH_TOKEN`, `MINIMAX_CODE_PLAN_KEY`, `MINIMAX_CODING_API_KEY`, then `MINIMAX_API_KEY`.
- Without a TTS host, OpenClaw uses the `minimax-portal` OAuth host if configured.
- Audio is MP3. Voice notes are converted to 48kHz Opus with `ffmpeg`.

### Music generation

- Models: `music-2.6` (default), `music-2.6-free`, `music-3.0`, `music-3.0-free`, `music-cover`, `music-cover-free`
- Controls: `lyrics`, `instrumental`. Output is `mp3`. Check a running job with `action: "status"`.
- Music and video use the host from the provider's `baseUrl`, or `https://api.minimax.io` when it is unset. An invalid URL fails.

<Note>
As of August 20, 2026, MiniMax restricts paid Music API access to existing paying users and has discontinued the free tier (`-free` model IDs remain listed for compatibility).
</Note>

See [Music Generation](/tools/music-generation).

### Video generation

| Model                                                                                                                      | Inputs                                 | `resolution`                      | `duration`                    |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | --------------------------------- | ----------------------------- |
| `MiniMax-Hailuo-2.3` (default), `MiniMax-Hailuo-2.3-Fast`, `MiniMax-Hailuo-02`, `I2V-01-Director`, `I2V-01-live`, `I2V-01` | Text or one image                      | `768P` or `1080P` (Hailuo models) | `6` or `10` s (Hailuo models) |
| `MiniMax-H3`                                                                                                               | Text, first/last frames, or references | `768P` or `2K`                    | `4`–`15` s                    |
| `MiniMax-H3-Highspeed`, `MiniMax-H3-Lite`                                                                                  | Same                                   | `480P` or `768P`                  | `4`–`15` s                    |
| `MiniMax-H3-Max`                                                                                                           | Same                                   | `480P` or `768P`                  | `5`–`15` s                    |

For H3 models:

- Use `first_frame`, `last_frame`, or both; or up to 9 images, 3 videos, and 3 audios (12 total) as `reference_*`. Do not mix the two.
- `aspectRatio` is `16:9`, `9:16`, `1:1`, `4:3`, `3:4`, or `21:9`. It defaults to `16:9` for text, and `adaptive` for references (`16:9` on `MiniMax-H3-Lite`). It is not sent with first/last frames.

Other models ignore `aspectRatio`. See [Video Generation](/tools/video-generation).

### Image understanding

Both providers use `MiniMax-VL-01` for images, and `MiniMax-M3` to extract text from PDFs. PDFs are not converted to images.

### Web search

Web search uses the Token Plan search API with provider ID `minimax`. Set `MINIMAX_CODE_PLAN_KEY` (or `MINIMAX_CODING_API_KEY` / `MINIMAX_OAUTH_TOKEN`). `MINIMAX_API_KEY` works only if it holds a Token Plan credential.

The region comes from `plugins.entries.minimax.config.webSearch.region`, then `MINIMAX_API_HOST`, then the provider base URLs. See [MiniMax Search](/tools/minimax-search).

## Advanced configuration

<AccordionGroup>
  <Accordion title="OpenAI-compatible endpoint">
    `anthropic-messages` with `https://api.minimax.io/anthropic` is preferred. For OpenAI-compatible payloads, set `models.providers.minimax.baseUrl` to `https://api.minimax.io/v1` and `models.providers.minimax.api` to `openai-completions`.
  </Accordion>

  <Accordion title="Thinking defaults">
    | Model family   | Levels                                   | Default    |
    | -------------- | ----------------------------------------- | ---------- |
    | `MiniMax-M3`   | `off`, `adaptive`                        | `adaptive` |
    | `MiniMax-M4`, `MiniMax-M3.1-Flash` | `low`, `medium`, `high`, `xhigh`, `max` | `max` |

    M4 and M3.1 Flash cannot turn thinking off; MiniMax rejects it with HTTP 400. See [MiniMax's Anthropic API contract](https://platform.minimax.io/docs/api-reference/text-anthropic-api).

  </Accordion>

  <Accordion title="Fallback example">
    Use MiniMax M3 as a fallback for another primary model:

    ```json5
    {
      env: { vars: { MINIMAX_API_KEY: "sk-..." } },
      agents: {
        defaults: {
          model: {
            primary: "anthropic/claude-opus-4-6",
            fallbacks: ["minimax/MiniMax-M3"],
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Coding Plan usage details">
    OpenClaw shows remaining Coding Plan quota as `% left`. It needs a coding plan key or stored MiniMax OAuth, and polls `/v1/token_plan/remains` on the host from your provider `baseUrl`. Without a valid base URL, it uses the China host.
  </Accordion>
</AccordionGroup>

<a id="notes" />

## Troubleshooting

<AccordionGroup>
  <Accordion title='"Unknown model: minimax/MiniMax-M3"'>
    The MiniMax provider is usually not configured. Run `openclaw configure` and select a **MiniMax** auth option, or set `MINIMAX_API_KEY` or `MINIMAX_OAUTH_TOKEN`.

    Model IDs are **case-sensitive**. Use `minimax/MiniMax-M3` with an API key and `minimax-portal/MiniMax-M3` with OAuth. Then check with `openclaw models list`.

  </Accordion>
</AccordionGroup>

More help: [Troubleshooting](/help/troubleshooting) and [FAQ](/help/faq).

## Related

- [Model selection](/concepts/model-providers)
- [Image generation](/tools/image-generation)
- [Music generation](/tools/music-generation)
- [Video generation](/tools/video-generation)
- [MiniMax Search](/tools/minimax-search)
