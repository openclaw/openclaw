---
summary: "Use xAI Grok models in OpenClaw"
read_when:
  - You want to use Grok models in OpenClaw
  - You are configuring xAI auth or model ids
title: "xAI"
---

OpenClaw ships a bundled `xai` provider plugin for Grok models. The
recommended path is Grok OAuth with an eligible SuperGrok or X Premium
subscription. Only Grok requests go to xAI's API.

OAuth does not require an xAI API key or the Grok Build app, though xAI's
consent screen may show Grok Build.

## Setup

<Steps>
  <Step title="New install">
    Run onboarding with daemon install, then pick xAI/Grok OAuth at the
    model/auth step:

    ```bash
    openclaw onboard --install-daemon
    ```

    On a VPS or over SSH, select xAI OAuth directly. It uses device-code
    verification (a URL and short code you finish in any local browser), not a
    localhost callback:

    ```bash
    openclaw onboard --install-daemon --auth-choice xai-oauth
    ```

  </Step>
  <Step title="Existing install">
    Sign in to xAI without rerunning full onboarding:

    ```bash
    openclaw models auth login --provider xai --method oauth
    ```

    With no primary model, OAuth setup selects `xai/grok-4.7`. An existing
    primary model and fallbacks are kept; switch explicitly with
    `openclaw models set xai/grok-4.7`.

  </Step>
  <Step title="API-key path">
    API-key setup works for xAI Console keys and for media surfaces that need
    key-backed provider config. It uses the same Grok 4.7 default:

    ```bash
    openclaw models auth login --provider xai --method api-key
    export XAI_API_KEY=xai-...
    ```

  </Step>
  <Step title="Pick a model">
    ```json5
    {
      agents: { defaults: { model: { primary: "xai/grok-4.7" } } },
    }
    ```
  </Step>
</Steps>

<Note>
OpenClaw uses the xAI Responses API. The same OAuth or API-key credential also
powers `web_search` (provider id `grok`), `x_search`, `code_execution`,
speech/transcription, and xAI image/video generation. A key stored under
`plugins.entries.xai.config.webSearch.apiKey` is also a fallback for the model
provider.
</Note>

`openclaw status --usage`, `/status`, and the Control UI usage cards show
SuperGrok quota and reset time when xAI is signed in with OAuth. If xAI omits
included-usage fields for a valid billing period, OpenClaw shows "Included
usage omitted". Pay-as-you-go counters and API-key-only setups are not shown as
SuperGrok quota, because xAI Console API credits are billed separately.

## OAuth troubleshooting

- If xAI still uses the API-key endpoint or catalog after OAuth, or the picker
  shows effort levels that `--thinking` rejects, rerun
  `openclaw models auth login --provider xai --method oauth`. This refreshes
  the subscription catalog and route and keeps your primary model and fallbacks.
- If sign-in succeeds but Grok is not the default model, run
  `openclaw models set xai/grok-4.7`.
- With OAuth, thinking levels follow the reasoning efforts your account's model
  listing reports. `off` is offered only when a model can turn reasoning off.
- Inspect saved xAI auth profiles:

  ```bash
  openclaw models auth list --provider xai
  openclaw models status
  ```

- xAI decides which accounts can receive OAuth API tokens. If an account is
  not eligible, use the API-key path or check the subscription with xAI.
- `xai: OAuth profile "..." could not be resolved` in the Gateway log means
  credential preparation failed, for example an expired or revoked refresh
  token. An existing API key can still supply the API catalog, but OAuth-only
  models stay unavailable. Run the sign-in command the warning prints, on the
  Gateway host.

`xai/auto` is retired on the native xAI API and Grok subscription routes. Run
`openclaw doctor --fix` to replace affected config and session selections with
`xai/grok-4.7`, or pick a concrete model. Doctor keeps account pins, fallbacks,
and custom endpoints, and reports pinned sessions it cannot move.

For a manually managed Grok subscription token, set `models.providers.xai.auth`
to `"token"` and `models.providers.xai.baseUrl` to
`https://cli-chat-proxy.grok.com/v1`. Discovery then uses the subscription
catalog. Tokens with the default xAI API endpoint use the API catalog. Prefer
OAuth login for automatic token refresh.

## Built-in catalog

Selectable ids in model pickers. The plugin still resolves older Grok 3,
Grok 4, Grok 4 Fast, Grok 4.1 Fast, and Grok Code ids for existing configs;
see [legacy compatibility and moving aliases](#legacy-compatibility-and-moving-aliases).

| Family         | Model ids                                                    |
| -------------- | ------------------------------------------------------------ |
| Grok 4.7       | `grok-4.7` (alias: `grok-4.7-latest`)                        |
| Grok 4.6       | `grok-4.6`                                                   |
| Grok 4.5       | `grok-4.5` (aliases: `grok-4.5-latest`, `grok-build-latest`) |
| Grok Build 0.1 | `grok-build-0.1`                                             |
| Grok 4.3       | `grok-4.3` (aliases: `grok-4.3-latest`, `grok-latest`)       |
| Grok 4.20      | `grok-4.20-0309-reasoning`, `grok-4.20-0309-non-reasoning`   |

<Tip>
OAuth and API-key setup use `xai/grok-4.7` as the curated default.
Grok 4.6, Grok 4.5, `grok-build-0.1`, Grok 4.3, and both dated
Grok 4.20 variants remain selectable.
</Tip>

Explicit model rows in config are kept, and `models.mode: "replace"` still
receives the curated rows. OAuth login uses your account's catalog.

Catalog context and cost metadata follow xAI's
[model pages](https://docs.x.ai/developers/models) and
[pricing page](https://docs.x.ai/developers/pricing). Above xAI's 200k-token
long-context threshold, Grok 4.5, 4.6, and 4.7 input, cached-input, and output
rates double; OpenClaw's catalog records the short-context rates. The
`grok-build-latest` alias stays pinned to Grok 4.5, while xAI's current
[Grok Build](https://docs.x.ai/build/overview) agent uses Grok 4.7. Supported
aliases outside the curated list record pricing as zero, meaning unknown.

Thinking levels follow xAI's
[release rule](https://docs.x.ai/developers/model-capabilities/text/reasoning).
Grok 4.5 and later accept `low`, `medium`, and `high`; Grok 4.6 and later add
`xhigh`. The default is `high`, and reasoning cannot be turned off. Newer
release ids such as `grok-4.8`, their `-latest` alias, or dated snapshots get
these levels and image input automatically. Variant ids such as `-fast` keep
reasoning effort off.

## Feature coverage

| xAI capability             | OpenClaw surface                        | Status                                               |
| -------------------------- | --------------------------------------- | ---------------------------------------------------- |
| Chat / Responses           | `xai/<model>` model provider            | Yes                                                  |
| Context compaction         | `/compact` and threshold compaction     | Yes (OpenClaw checkpoint)                            |
| Server-side web search     | `web_search` provider `grok`            | Yes                                                  |
| Server-side X search       | `x_search` tool                         | Yes                                                  |
| Server-side code execution | `code_execution` tool                   | Yes                                                  |
| Images                     | `image_generate`                        | Yes                                                  |
| Videos                     | `video_generate`                        | Yes                                                  |
| Batch text-to-speech       | `tts.provider: "xai"` / `tts`           | Yes                                                  |
| Streaming TTS              | `textToSpeechStream`                    | Yes via `wss://api.x.ai/v1/tts` (not realtime voice) |
| Batch speech-to-text       | `tools.media.audio` media understanding | Yes                                                  |
| Streaming speech-to-text   | Voice Call `streaming.provider: "xai"`  | Yes                                                  |
| Realtime voice             | Talk `talk.realtime.provider: "xai"`    | Yes; gateway-relay for native Talk nodes             |
| Files / batches            | Generic model API compatibility only    | Not a first-class OpenClaw tool                      |

Inline GIF vision input is sent to xAI as a first-frame JPEG; PNG, JPEG, and
WebP keep their formats.

### Legacy fast-mode compatibility

For older xAI models, `/fast on` or
`agents.defaults.models["xai/<model>"].params.fastMode: true` rewrites the model
as follows. Use current models for new configurations.

| Source model  | Fast-mode target   |
| ------------- | ------------------ |
| `grok-3`      | `grok-3-fast`      |
| `grok-3-mini` | `grok-3-mini-fast` |
| `grok-4`      | `grok-4-fast`      |
| `grok-4-0709` | `grok-4-fast`      |

### Legacy compatibility and moving aliases

Older aliases normalize as follows:

| Legacy alias                                                  | Normalized id    |
| ------------------------------------------------------------- | ---------------- |
| `grok-code-fast-1`, `grok-code-fast`, `grok-code-fast-1-0825` | `grok-build-0.1` |

Other Grok 4.20 aliases and the global `grok-latest` alias are sent to xAI
verbatim. xAI retired these ids; existing configurations map as follows, with
unknown pricing:

| Retired ids                                                          | Current behavior                 |
| -------------------------------------------------------------------- | -------------------------------- |
| `grok-4-1-fast-reasoning`, `grok-4-fast-reasoning`, `grok-4-0709`    | Grok 4.3 with `low` reasoning    |
| `grok-4-1-fast-non-reasoning`, `grok-4-fast-non-reasoning`, `grok-3` | Grok 4.3 with reasoning disabled |
| `grok-code-fast-1`                                                   | Grok Build 0.1                   |
| `grok-imagine-image-pro`                                             | Grok Imagine Image Quality       |

`openclaw doctor --fix` updates persisted xAI server-tool defaults and the
retired quality image slug, removes stale generated catalog rows, and repairs
stale context metadata on active 4.20 rows. It does not pin active 4.20
`beta-latest` aliases to a dated snapshot.

## Features

`web_search`, `x_search`, and `code_execution` use Grok 4.7 unless a tool model
is set; the Grok 4.3 examples below are overrides.

<Warning>
  `x_search` and `code_execution` run on xAI's servers. xAI bills $5 per 1,000
  tool calls, plus the model's input and output tokens. With each tool's
  `enabled` setting omitted, OpenClaw exposes it only for an active xAI model.
  A known non-xAI model provider requires an explicit per-tool `enabled: true`,
  except that Grok OAuth sign-in exposes `x_search` without it: those searches
  use only the OAuth subscription credential and never fall back to an API key.
  A missing or unresolved provider blocks the request. xAI auth is always
  required, and `enabled: false` disables the tool for every provider.
</Warning>

<AccordionGroup>
  <Accordion title="Web search">
    The bundled `grok` web-search provider prefers xAI OAuth, then falls back
    to `XAI_API_KEY` or a plugin web-search key:

    ```bash
    openclaw models auth login --provider xai --method oauth
    openclaw config set tools.web.search.provider grok
    ```

  </Accordion>

  <Accordion title="Video generation">
    The bundled `xai` plugin registers video generation through the shared
    `video_generate` tool.

    - Default model: `xai/grok-imagine-video`
    - Additional model: `xai/grok-imagine-video-1.5`
    - Classic modes: text-to-video, image-to-video, reference-image generation,
      remote video edit, and remote video extension
    - Video 1.5 modes: text-to-video or image-to-video with one first-frame image
    - Text-to-video and classic reference-image generation accept `1:1`, `16:9`,
      `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `21:9`, and `5:2` (default `16:9`).
    - When animating a first-frame image, classic and Video 1.5 always use the
      source image's aspect ratio. `video_generate` reports a requested
      `aspectRatio` as ignored.
    - Resolutions: classic `480P`/`720P`; Video 1.5 also supports `1080P`; all
      generation modes default to `480P`
    - Duration: 1-15 seconds for generation/image-to-video, 1-10 seconds when
      using classic `reference_image` roles, 2-10 seconds for classic extension
    - Reference-image generation: set `imageRoles` to `reference_image` for
      every supplied image; xAI accepts up to 7 such images
    - Video edit/extend inherit the input video's aspect ratio and resolution;
      those operations do not accept geometry overrides
    - Default operation timeout: 600 seconds unless `video_generate.timeoutMs`
      or `agents.defaults.mediaModels.video.timeoutMs` is set

    <Warning>
    Local video buffers are not accepted. Use remote `http(s)` URLs for video
    edit/extend inputs. Image-to-video accepts local image buffers because
    OpenClaw encodes those as data URLs for xAI.
    </Warning>

    Video 1.5 also accepts the `grok-imagine-video-1.5-preview` and
    `grok-imagine-video-1.5-2026-05-30` identifiers, forwarded unchanged.
    Prompt-only Video 1.5 supports native `1080P`.
    `grok-imagine-video-1.5-lite` uses the same validation; its `1080P` output
    is upscaled from 720p. See xAI's
    [generation guide](https://docs.grok.com/developers/model-capabilities/video/generation)
    and [capability specification](https://docs.grok.com/developers/model-capabilities/video/overview#capabilities-and-specifications).

    To use xAI as the default video provider:

    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            video: {
              primary: "xai/grok-imagine-video",
            },
          },
        },
      },
    }
    ```

    <Note>
    See [Video Generation](/tools/video-generation) for shared tool
    parameters, provider selection, and failover behavior.
    </Note>

  </Accordion>

  <Accordion title="Image generation">
    The bundled `xai` plugin registers image generation through the shared
    `image_generate` tool.

    - Default image model: `xai/grok-imagine-image`
    - Additional models: `xai/grok-imagine-image-2.0`, `xai/grok-imagine-image-quality`
    - Modes: text-to-image and reference-image edit
    - Reference inputs: one `image` or up to three `images`
    - Aspect ratios: `1:1`, `16:9`, `9:16`, `4:3`, `3:4`, `3:2`, `2:3`, `2:1`,
      `1:2`, `19.5:9`, `9:19.5`, `20:9`, `9:20`
    - Resolutions: `1K`, `2K`
    - Count: up to 4 images
    - Default operation timeout: 600 seconds unless `image_generate.timeoutMs`
      or `agents.defaults.mediaModels.image.timeoutMs` is set

    Local reference images are sent as data URLs; remote `http(s)` references
    pass through unchanged.

    For a private image endpoint, set `models.providers.xai.baseUrl` and
    `models.providers.xai.request.allowPrivateNetwork: true`; private endpoints
    are blocked without that opt-in.

    Provider-qualified image model IDs pass through to xAI, including IDs not in
    OpenClaw's catalog. An unknown bare model override fails instead of
    selecting the default.

    To use xAI as the default image provider:

    ```json5
    {
      agents: {
        defaults: {
          mediaModels: {
            image: {
              primary: "xai/grok-imagine-image",
            },
          },
        },
      },
    }
    ```

    xAI's native `quality`, `mask`, `user`, and `auto` aspect ratio are not
    exposed through `image_generate`.

  </Accordion>

  <Accordion title="Text-to-speech">
    The bundled `xai` plugin registers text-to-speech through the shared `tts`
    provider surface.

    - Voices: authenticated live catalog from xAI; list it with
      `openclaw infer tts voices --provider xai`
    - Offline fallback voices: `ara`, `eve`, `leo`, `rex`, `sal`
    - Default voice: `eve`
    - Account custom voice IDs are forwarded even when they are absent from the
      built-in catalog response
    - Formats: `mp3`, `wav`, `pcm`, `mulaw`, `alaw`
    - Language: BCP-47 code or `auto`
    - Speed: provider-native speed override
    - Native Opus voice-note format is not supported

    To use xAI as the default TTS provider:

    ```json5
    {
      tts: {
        provider: "xai",
        providers: {
          xai: {
            voiceId: "eve",
            // Optional: lock speech to one stored xAI auth profile.
            // profileId: "xai:subscription",
          },
        },
      },
    }
    ```

    Set `profileId` to route TTS through one stored xAI auth profile. A pinned
    profile is fail-closed and does not fall back to `apiKey` or `XAI_API_KEY`.

    <Note>
    Buffered synthesis uses `/v1/tts`, voice discovery uses `/v1/tts/voices`,
    and streaming uses `wss://api.x.ai/v1/tts` and only the native `api.x.ai` host, so custom `baseUrl` values are rejected
    there. Voice-note targets use MP3. The stream applies an idle `timeoutMs`
    that resets on every audio chunk. Streaming TTS is separate from realtime
    voice. See xAI's [Streaming TTS API](https://docs.x.ai/developers/rest-api-reference/inference/voice).
    </Note>

  </Accordion>

  <Accordion title="Speech-to-text">
    The bundled `xai` plugin registers batch speech-to-text through OpenClaw's
    media-understanding transcription surface.

    - Endpoint: xAI REST `/v1/stt`
    - Input path: multipart audio file upload
    - Model selection: xAI chooses the transcription model internally; the
      endpoint has no model selector
    - Used wherever inbound audio transcription reads `tools.media.audio`,
      including Discord voice-channel segments and channel audio attachments

    To force xAI for inbound audio transcription:

    ```json5
    {
      tools: {
        media: {
          models: [
            {
              type: "provider",
              provider: "xai",
              capabilities: ["audio"],
            },
          ],
          audio: {
            enabled: true,
          },
        },
      },
    }
    ```

    Only the audio file and language are forwarded; prompt hints are ignored.
    Empty transcripts fall through to any configured fallback.

  </Accordion>

  <Accordion title="Streaming speech-to-text">
    The bundled `xai` plugin also registers a realtime transcription provider
    for live voice-call audio.

    - Endpoint: xAI WebSocket `wss://api.x.ai/v1/stt`
    - Default encoding: `mulaw`
    - Default sample rate: `8000`
    - Default endpointing: `800ms`
    - Interim transcripts: enabled by default

    Twilio's G.711 mu-law frames are forwarded without transcoding:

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

    Provider-owned config lives under
    `plugins.entries.voice-call.config.streaming.providers.xai`. Supported
    keys are `apiKey`, `baseUrl`, `sampleRate`, `encoding` (`pcm`, `mulaw`, or
    `alaw`), `interimResults`, `endpointingMs`, and `language`.

    <Note>
    This streaming provider is for Voice Call's realtime transcription path.
    Discord voice records short segments and uses the batch
    `tools.media.audio` transcription path instead.
    </Note>

  </Accordion>

  <Accordion title="Realtime voice (Talk)">
    The bundled `xai` plugin registers Grok Voice Agent realtime sessions for
    Talk mode through the shared `registerRealtimeVoiceProvider` contract.

    - Endpoint: `wss://api.x.ai/v1/realtime?model=<voice-model>`
    - Default model: `grok-voice-latest`
    - Default voice: `eve`
    - Transport: `gateway-relay` (iOS, Android, and Control UI relay paths)
    - Audio: PCM16 24 kHz or G.711 µ-law 8 kHz
    - Barge-in: xAI server VAD interrupts the response; OpenClaw clears queued playback
      and truncates unplayed provider history

    Configure Talk on the Gateway:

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
              // Optional: lock realtime voice to one stored xAI auth profile.
              // profileId: "xai:subscription",
              // Opt in only if provider-side session replay is acceptable.
              sessionResumption: false,
            },
          },
        },
      },
      env: { vars: { XAI_API_KEY: "xai-..." } },
    }
    ```

    Provider-owned config also resolves from
    `plugins.entries.voice-call.config.realtime.providers.xai` when Voice Call
    or shared realtime selectors reuse the same provider map. Supported keys are
    `apiKey`, `profileId`, `baseUrl`, `model`, `voice`, `vadThreshold`,
    `silenceDurationMs`, `prefixPaddingMs`, `reasoningEffort`, and
    `sessionResumption`. A pinned `profileId` is fail-closed and does not fall
    back to `apiKey` or `XAI_API_KEY`.
    `reasoningEffort` accepts only `high` or `none`, matching the xAI Voice Agent API.

    Use `consultRouting: "provider-direct"`; forced transcript routing and
    disabling input-audio interruption are not supported. xAI OAuth or
    `XAI_API_KEY` can authenticate. Browser-owned WebRTC is not supported; use
    gateway-relay Talk.

    `sessionResumption` (default `false`) asks xAI to retain session state so a
    reconnect resumes the same conversation. When disabled, an interrupted socket
    stops instead of starting a fresh conversation.

  </Accordion>

  <Accordion title="x_search configuration">
    The bundled xAI plugin exposes `x_search` as an OpenClaw tool for
    searching X (formerly Twitter) content via Grok.

    Config path: `plugins.entries.xai.config.xSearch`

    | Key               | Type    | Default                   | Description                                      |
    | ----------------- | ------- | ------------------------- | ------------------------------------------------ |
    | `enabled`         | boolean | Automatic for xAI models and Grok OAuth | Disable, or opt in to API-key billing for a known non-xAI provider |
    | `model`           | string  | `grok-4.7`                | Model used for x_search requests                 |
    | `baseUrl`         | string  | -                         | xAI Responses base URL override                  |
    | `inlineCitations` | boolean | -                         | Include inline citations in results              |
    | `maxTurns`        | number  | -                         | Maximum conversation turns                       |
    | `timeoutSeconds`  | number  | `60`                      | Request timeout in seconds                       |
    | `cacheTtlMinutes` | number  | `15`                      | Cache time-to-live in minutes                    |

    ```json5
    {
      plugins: {
        entries: {
          xai: {
            config: {
              xSearch: {
                enabled: true,
                model: "grok-4.3",
                baseUrl: "https://api.x.ai/v1",
                inlineCitations: true,
              },
            },
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Code execution configuration">
    The bundled xAI plugin exposes `code_execution` as an OpenClaw tool for
    remote code execution in xAI's sandbox environment.

    Config path: `plugins.entries.xai.config.codeExecution`

    | Key              | Type    | Default                  | Description                                      |
    | ---------------- | ------- | ------------------------ | ------------------------------------------------ |
    | `enabled`        | boolean | Automatic for xAI models | Disable, or opt in for a known non-xAI provider |
    | `model`          | string  | `grok-4.7`               | Model used for code execution requests           |
    | `maxTurns`       | number  | -                        | Maximum conversation turns                       |
    | `timeoutSeconds` | number  | `60`                     | Request timeout in seconds                       |

    <Note>
    This is remote xAI sandbox execution, not local [`exec`](/tools/exec).
    </Note>

    ```json5
    {
      plugins: {
        entries: {
          xai: {
            config: {
              codeExecution: {
                enabled: true,
                model: "grok-4.3",
              },
            },
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Known limits">
    - OpenClaw does not expose the xAI multi-agent models, because they do not
      accept the client-side tools OpenClaw's agent loop uses. See the
      [xAI multi-agent limitations](https://docs.x.ai/developers/model-capabilities/text/multi-agent#limitations).
    - Realtime voice supports gateway-relay Talk only.
    - Image `quality`, `mask`, and extra native aspect ratios are not exposed.
    - Files and batches are available only through generic API compatibility.
  </Accordion>

  <Accordion title="Advanced notes">
    - Native xAI requests default `tool_stream: true`. Set
      `agents.defaults.models["xai/<model>"].params.tool_stream` to `false`
      to disable it.
    - Reasoning effort: Grok 4.7 and 4.6 support `low`, `medium`, `high`, and
      `xhigh` (default `high`); Grok 4.5 supports `low`, `medium`, and `high`
      (default `high`); Grok 4.3 supports `none`, `low`, `medium`, and `high`
      (default `low`). Other reasoning models have no effort control; for them
      `off` omits the effort override but does not disable native reasoning.
    - On compatibility routes (including Grok OAuth), tool-result images are
      sent as a labeled user image message after the tool results.
    - Grok `web_search` reads `plugins.entries.xai.config.webSearch.baseUrl`.
      `x_search` reads `plugins.entries.xai.config.xSearch.baseUrl`, then
      falls back to the web-search base URL.
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Video generation" href="/tools/video-generation" icon="video">
    Shared video tool parameters and provider selection.
  </Card>
  <Card title="All providers" href="/providers/index" icon="grid-2">
    The broader provider overview.
  </Card>
  <Card title="Troubleshooting" href="/help/troubleshooting" icon="wrench">
    Common issues and fixes.
  </Card>
</CardGroup>
