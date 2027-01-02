---
summary: "Use xAI Grok models in OpenClaw"
read_when:
  - You want to use Grok models in OpenClaw
  - You are configuring xAI auth or model ids
title: "xAI"
---

The bundled `xai` plugin runs Grok models. Use Grok OAuth with an eligible SuperGrok or
X Premium subscription, or an xAI API key. OAuth needs no API key or Grok Build app,
though xAI's consent screen may show Grok Build.

## Setup

```bash
# New install
openclaw onboard --install-daemon --auth-choice xai-oauth
# Existing install
openclaw models auth login --provider xai --method oauth
openclaw models auth login --provider xai --method api-key   # or set XAI_API_KEY
```

OAuth uses a URL and short code you finish in any browser, so it works on a VPS or over
SSH. With no primary model, setup selects `xai/grok-4.7`. An existing primary model and
fallbacks are kept; switch with `openclaw models set xai/grok-4.7`.

The same credential also powers `web_search` (provider id `grok`), `x_search`,
`code_execution`, speech, transcription, and image and video generation. A key in
`plugins.entries.xai.config.webSearch.apiKey` is a fallback for the model provider.

With OAuth, `openclaw status --usage`, `/status`, and the Control UI usage cards show
SuperGrok quota and reset time, or "Included usage omitted" when xAI does not report it.
API credits are billed separately and not shown there.

## OAuth troubleshooting

- **xAI still uses the API-key endpoint or catalog, or `--thinking` rejects a listed
  effort:** run the OAuth login again. Your primary model and fallbacks are kept.
- **Grok is not the default after sign-in:** run `openclaw models set xai/grok-4.7`.
- **Inspect saved profiles:** `openclaw models auth list --provider xai` and
  `openclaw models status`.
- **Account not eligible:** xAI decides who can use OAuth. Use an API key or check your
  subscription with xAI.
- **`xai: OAuth profile "..." could not be resolved` in the Gateway log:** the sign-in
  expired or was revoked. Run the command the warning prints on the Gateway host.
  OAuth-only models stay unavailable until then.

`xai/auto` is retired. Run `openclaw doctor --fix` to replace it with `xai/grok-4.7` in
config and sessions. Doctor keeps account pins, fallbacks, and custom endpoints, and
reports pinned sessions it cannot move.

To manage a Grok subscription token yourself, set `models.providers.xai.auth` to
`"token"` and `models.providers.xai.baseUrl` to `https://cli-chat-proxy.grok.com/v1`.
OAuth login refreshes tokens automatically.

## Built-in catalog

| Family         | Model ids                                                    | Thinking levels                            |
| -------------- | ------------------------------------------------------------ | ------------------------------------------ |
| Grok 5 Beta    | `grok-5-beta`                                                | `low`, `medium` (default), `high`, `max`   |
| Grok 4.7       | `grok-4.7` (alias: `grok-4.7-latest`)                        | `low`, `medium`, `high` (default), `xhigh` |
| Grok 4.6       | `grok-4.6`                                                   | `low`, `medium`, `high` (default), `xhigh` |
| Grok 4.5       | `grok-4.5` (aliases: `grok-4.5-latest`, `grok-build-latest`) | `low`, `medium`, `high` (default)          |
| Grok Build 0.1 | `grok-build-0.1`                                             | No effort control                          |
| Grok 4.3       | `grok-4.3` (aliases: `grok-4.3-latest`, `grok-latest`)       | `none`, `low` (default), `medium`, `high`  |
| Grok 4.20      | `grok-4.20-0309-reasoning`, `grok-4.20-0309-non-reasoning`   | No effort control                          |

- [Grok 5 Beta](https://docs.grok.com/developers/grok-5-beta) appears in the picker only when xAI lists it for the selected account. Setting `xai/grok-5-beta` directly does not grant beta access. The global Responses API supports 576k context and 128k output. Rates double at 256k prompt tokens. [Grok Build](https://docs.grok.com/build/agents-window/models/grok-5-beta) defaults to 256k context and requires the larger window for `max`.
- Reasoning cannot be turned off on Grok 4.5 and later. On models without effort control, `off` does not disable reasoning.
- With OAuth, models and thinking levels come from your account's listing.
- Newer releases such as `grok-4.8` work without an OpenClaw update; variants such as `-fast` get no effort control.
- Above 200k tokens, xAI doubles Grok 4.5, 4.6, and 4.7 rates; OpenClaw's catalog shows the lower rates. An alias priced at zero means the price is unknown. See xAI's [models](https://docs.x.ai/developers/models) and [pricing](https://docs.x.ai/developers/pricing).
- Your own model rows in config are kept. `models.mode: "replace"` still adds the rows above.

## Feature coverage

| xAI capability           | OpenClaw surface                                    |
| ------------------------ | --------------------------------------------------- |
| Chat / Responses         | `xai/<model>`                                       |
| Context compaction       | `/compact` and automatic compaction                 |
| Web search               | `web_search` provider `grok`                        |
| X search                 | `x_search`                                          |
| Code execution           | `code_execution`                                    |
| Images, videos           | `image_generate`, `video_generate`                  |
| Text-to-speech           | `tts.provider: "xai"`, batch or streaming           |
| Speech-to-text           | `tools.media.audio`                                 |
| Streaming speech-to-text | Voice Call `streaming.provider: "xai"`              |
| Realtime voice           | `talk.realtime.provider: "xai"`, gateway-relay only |
| Files / batches          | Generic model API compatibility only                |

Animated GIF input is sent as a JPEG of its first frame.

### Legacy fast-mode compatibility

On these older models, `/fast on` or
`agents.defaults.models["xai/<model>"].params.fastMode: true` switches the model:

| Source model            | Fast-mode target   |
| ----------------------- | ------------------ |
| `grok-3`                | `grok-3-fast`      |
| `grok-3-mini`           | `grok-3-mini-fast` |
| `grok-4`, `grok-4-0709` | `grok-4-fast`      |

### Legacy compatibility and moving aliases

Older ids in existing configs still resolve, with unknown pricing:

| Retired ids                                                          | Current behavior                 |
| -------------------------------------------------------------------- | -------------------------------- |
| `grok-4-1-fast-reasoning`, `grok-4-fast-reasoning`, `grok-4-0709`    | Grok 4.3 with `low` reasoning    |
| `grok-4-1-fast-non-reasoning`, `grok-4-fast-non-reasoning`, `grok-3` | Grok 4.3 with reasoning disabled |
| `grok-code-fast-1`, `grok-code-fast`, `grok-code-fast-1-0825`        | Grok Build 0.1                   |
| `grok-imagine-image-pro`                                             | Grok Imagine Image Quality       |

`openclaw doctor --fix` updates saved xAI tool defaults, the retired image id, and stale
catalog rows. It does not pin Grok 4.20 `beta-latest` aliases to a dated snapshot.

## Features

<Warning>
`x_search` and `code_execution` run on xAI's servers. xAI bills $5 per 1,000 tool calls, plus the model's input and output tokens.

| Active model provider | Tool availability when `enabled` is unset                                                                       |
| --------------------- | --------------------------------------------------------------------------------------------------------------- |
| xAI                   | Both tools                                                                                                      |
| Another provider      | Only `x_search`, with Grok OAuth sign-in; those searches use the subscription and never fall back to an API key |
| Missing or unresolved | Neither                                                                                                         |

Set `enabled: true` for a tool to use it with another provider, or `enabled: false` to turn it off everywhere. xAI auth is always required.
</Warning>

<AccordionGroup>
  <Accordion title="Web search">
    ```bash
    openclaw config set tools.web.search.provider grok
    ```

    Web search uses xAI OAuth first, then `XAI_API_KEY` or a plugin web-search key. Set
    a custom endpoint in `plugins.entries.xai.config.webSearch.baseUrl`.

  </Accordion>

  <Accordion title="Video generation">
    ```json5
    {
      agents: {
        defaults: {
          mediaModels: { video: { primary: "xai/grok-imagine-video" } },
        },
      },
    }
    ```

    |               | `xai/grok-imagine-video` (default)                                          | `xai/grok-imagine-video-1.5`                  |
    | ------------- | --------------------------------------------------------------------------- | --------------------------------------------- |
    | Modes         | Text, first-frame image, reference images, remote video edit and extension | Text or one first-frame image                 |
    | Resolution    | `480P` (default), `720P`                                                    | `480P` (default), `720P`, `1080P`             |
    | Duration      | 1-15 s; 1-10 s with reference images; 2-10 s for extension                 | 1-15 s                                        |

    - Aspect ratios for text and reference images: `1:1`, `16:9` (default), `9:16`,
      `4:3`, `3:4`, `3:2`, `2:3`, `21:9`, `5:2`. First-frame, edit, and extend requests
      keep the source's ratio; edit and extend also keep its resolution.
    - For reference images, set `imageRoles` to `reference_image` on every image, up to 7.
    - Video edit and extend need remote `http(s)` URLs; local video files are not accepted.
      Local images are.
    - The default timeout is 600 seconds. Change it with `video_generate.timeoutMs` or
      `agents.defaults.mediaModels.video.timeoutMs`.
    - Other accepted 1.5 ids: `grok-imagine-video-1.5-preview`,
      `grok-imagine-video-1.5-2026-05-30`, and `grok-imagine-video-1.5-lite` (its
      `1080P` is upscaled from 720p).

    See [Video Generation](/tools/video-generation) and xAI's
    [generation guide](https://docs.grok.com/developers/model-capabilities/video/generation).

  </Accordion>

  <Accordion title="Image generation">
    ```json5
    {
      agents: {
        defaults: {
          mediaModels: { image: { primary: "xai/grok-imagine-image" } },
        },
      },
    }
    ```

    - Models: `xai/grok-imagine-image` (default), `xai/grok-imagine-image-2.0`,
      `xai/grok-imagine-image-quality`. Other `xai/` image ids are passed to xAI.
    - Modes: text-to-image, or edit with one `image` or up to three `images`.
    - Aspect ratios: `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `2:1`,
      `1:2`, `19.5:9`, `9:19.5`, `20:9`, `9:20`.
    - Resolutions: `1K`, `2K`. Count: up to 4 images.
    - The default timeout is 600 seconds. Change it with `image_generate.timeoutMs` or
      `agents.defaults.mediaModels.image.timeoutMs`.
    - For a private image endpoint, set `models.providers.xai.baseUrl` and
      `models.providers.xai.request.allowPrivateNetwork: true`.
    - xAI's `quality`, `mask`, `user`, and `auto` aspect ratio are not available.

  </Accordion>

  <Accordion title="Text-to-speech">
    ```json5
    {
      tts: {
        provider: "xai",
        providers: { xai: { voiceId: "eve" } },
      },
    }
    ```

    - Voices: `eve` (default), or list them with `openclaw infer tts voices --provider xai`.
      Custom voice IDs work. Offline, the list is `ara`, `eve`, `leo`, `rex`, `sal`.
    - Formats: `mp3`, `wav`, `pcm`, `mulaw`, `alaw`. Voice notes use MP3, not Opus.
    - Language: a BCP-47 code or `auto`. Speed can be overridden.
    - Streaming works only on the native `api.x.ai` host, not with a custom `baseUrl`.
      Its `timeoutMs` is an idle timeout.

  </Accordion>

  <Accordion title="Speech-to-text">
    ```json5
    {
      tools: {
        media: {
          models: [{ type: "provider", provider: "xai", capabilities: ["audio"] }],
          audio: { enabled: true },
        },
      },
    }
    ```

    Used for inbound audio, including Discord voice channels. xAI chooses the model.
    Prompt hints are ignored. Empty transcripts go to your configured fallback.

  </Accordion>

  <Accordion title="Streaming speech-to-text">
    For live Voice Call audio:

    ```json5
    {
      plugins: {
        entries: {
          "voice-call": {
            config: {
              streaming: {
                enabled: true,
                provider: "xai",
                providers: {
                  xai: {
                    apiKey: "${XAI_API_KEY}",
                    endpointingMs: 800,
                    language: "en",
                  },
                },
              },
            },
          },
        },
      },
    }
    ```

    | Key under `plugins.entries.voice-call.config.streaming.providers.xai` | Default                              |
    | --------------------------------------------------------------------- | ------------------------------------ |
    | `apiKey`, `baseUrl`, `language`                                       |                                      |
    | `encoding`                                                            | `mulaw`; also `pcm`, `alaw`          |
    | `sampleRate`                                                          | `8000`                               |
    | `endpointingMs`                                                       | `800`                                |
    | `interimResults`                                                      | enabled                              |

  </Accordion>

  <Accordion title="Realtime voice (Talk)">
    ```json5
    {
      talk: {
        realtime: {
          provider: "xai",
          mode: "realtime",
          transport: "gateway-relay",
          brain: "agent-consult",
          providers: {
            xai: {
              model: "grok-voice-latest",
              voice: "eve",
              // Opt in only if provider-side session replay is acceptable.
              sessionResumption: false,
            },
          },
        },
      },
      env: { vars: { XAI_API_KEY: "xai-..." } },
    }
    ```

    - Works on iOS, Android, and the Control UI with OAuth or `XAI_API_KEY`. Browser
      WebRTC is not supported.
    - Defaults: model `grok-voice-latest`, voice `eve`. Audio is PCM16 24 kHz or G.711
      µ-law 8 kHz.
    - Keys: `apiKey`, `baseUrl`, `model`, `voice`, `vadThreshold`, `silenceDurationMs`,
      `prefixPaddingMs`, `reasoningEffort` (`high` or `none`), `sessionResumption`. Voice
      Call reads them from `plugins.entries.voice-call.config.realtime.providers.xai`.
    - `sessionResumption` (default `false`) asks xAI to keep session state so a reconnect
      continues the conversation. When off, an interrupted session stops.
    - Use `consultRouting: "provider-direct"`. Forced transcript routing and turning off
      interruption are not supported.

  </Accordion>

  <Accordion title="x_search configuration">
    Set these under `plugins.entries.xai.config.xSearch`, for example
    `openclaw config set plugins.entries.xai.config.xSearch.inlineCitations true`:

    | Key               | Type    | Default               | Description                           |
    | ----------------- | ------- | --------------------- | ------------------------------------- |
    | `enabled`         | boolean | See [Features](#features) | Turn the tool on or off           |
    | `model`           | string  | `grok-4.7`            | Model for searches                    |
    | `baseUrl`         | string  | Web-search `baseUrl`  | xAI Responses base URL                |
    | `inlineCitations` | boolean | -                     | Include inline citations              |
    | `maxTurns`        | number  | -                     | Maximum conversation turns            |
    | `timeoutSeconds`  | number  | `60`                  | Request timeout                       |
    | `cacheTtlMinutes` | number  | `15`                  | Cache time-to-live                    |

  </Accordion>

  <Accordion title="Code execution configuration">
    Code runs in xAI's remote sandbox, not through local [`exec`](/tools/exec). Set these
    under `plugins.entries.xai.config.codeExecution`:

    | Key              | Type    | Default                   | Description                |
    | ---------------- | ------- | ------------------------- | -------------------------- |
    | `enabled`        | boolean | See [Features](#features) | Turn the tool on or off    |
    | `model`          | string  | `grok-4.7`                | Model for code execution   |
    | `maxTurns`       | number  | -                         | Maximum conversation turns |
    | `timeoutSeconds` | number  | `60`                      | Request timeout            |

  </Accordion>

  <Accordion title="Known limits">
    - xAI multi-agent models are not available because they
      [do not accept client-side tools](https://docs.x.ai/developers/model-capabilities/text/multi-agent#limitations).
    - Tool-call streaming is on by default. To turn it off, set
      `agents.defaults.models["xai/<model>"].params.tool_stream` to `false`.

  </Accordion>
</AccordionGroup>

## Related

- [Model selection](/concepts/model-providers)
- [Video generation](/tools/video-generation)
- [All providers](/providers/index)
- [Troubleshooting](/help/troubleshooting)
