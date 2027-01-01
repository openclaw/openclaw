---
summary: "OpenAI text-to-speech, transcription, and realtime voice settings and auth"
read_when:
  - You are configuring OpenAI text-to-speech or transcription
  - You are setting up realtime voice for Talk, Voice Call, or Discord
  - You need the auth order for a specific realtime route
title: "OpenAI voice and speech"
sidebarTitle: "Voice and speech"
---

## Voice and speech

<AccordionGroup>
  <Accordion title="Speech synthesis (TTS)">
    | Setting      | Config path                                            | Default                          |
    | ------------- | --------------------------------------------------------- | ----------------------------------- |
    | Model        | `tts.providers.openai.model`                  | `gpt-realtime-2.1-mini` for new OpenAI setups, `gpt-4o-mini-tts` for older configurations without a model |
    | Voice        | `tts.providers.openai.speakerVoice`           | `coral`                          |
    | Speed        | `tts.providers.openai.speed`                  | (unset)                          |
    | Instructions | `tts.providers.openai.instructions`           | (unset, `gpt-4o-mini-tts` family and Realtime Mini)  |
    | Format       | `tts.providers.openai.responseFormat`         | `opus` for voice notes, `mp3` for files |
    | API key      | `tts.providers.openai.apiKey`                 | Falls back to `OPENAI_API_KEY`   |
    | Base URL     | `tts.providers.openai.baseUrl`                | `https://api.openai.com/v1`      |
    | Extra body   | `tts.providers.openai.extraBody` / `extra_body` | (unset)                        |

    For `gpt-realtime-2.1-mini`, see [Realtime Mini setup, voices, and narration limits](/tools/tts/configuration#openai-realtime-mini).

    Speech API models: `gpt-4o-mini-tts`, `gpt-4o-mini-tts-2025-12-15`, `tts-1`,
    `tts-1-hd`. Available voices: `alloy`, `ash`, `ballad`, `cedar`, `coral`,
    `echo`, `fable`, `marin`, `onyx`, `nova`, `sage`, `shimmer`, `verse`.

    In Talk with `tts-1` or `tts-1-hd`, the voices Ballad, Cedar, Marin, and Verse use
    `gpt-4o-mini-tts` instead.

    `extraBody` adds fields to the speech request, for compatible endpoints that need
    keys such as `lang`.

    ```json5
    {
      tts: {
        providers: {
          openai: { model: "gpt-4o-mini-tts", speakerVoice: "coral" },
        },
      },
    }
    ```

    `OPENAI_TTS_BASE_URL` changes the TTS base URL without affecting chat. TTS needs a
    Platform API key.

  </Accordion>

  <Accordion title="Speech-to-text">
    OpenAI can transcribe voice messages, channel audio attachments, and Discord voice
    through `tools.media.audio`. It uses the selected API-key or ChatGPT OAuth profile.
    Custom endpoints need an API key. To use a separate key for audio, see
    [Audio and voice notes](/nodes/audio#openai-transcription-alongside-chatgpt%2Fcodex-oauth).

    The default model is `gpt-transcribe`. To always use OpenAI for incoming audio:

    ```json5
    {
      tools: {
        media: {
          models: [
            {
              type: "provider",
              provider: "openai",
              model: "gpt-transcribe",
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

  </Accordion>

  <Accordion title="Realtime transcription">
    These settings apply to streaming transcription in Voice Call:

    | Setting          | Config path                                                          | Default |
    | ----------------- | ----------------------------------------------------------------------- | --------- |
    | Model            | `plugins.entries.voice-call.config.streaming.providers.openai.model` | `gpt-4o-transcribe` |
    | Language         | `...openai.language`                                                 | (unset) |
    | Prompt           | `...openai.prompt`                                                   | (unset) |
    | Silence duration | `...openai.silenceDurationMs`                                        | `800`   |
    | VAD threshold    | `...openai.vadThreshold`                                             | `0.5`   |
    | Auth             | `...openai.apiKey`, `OPENAI_API_KEY`, or `openai` API-key profile    | Platform API key required |

  </Accordion>

  <Accordion title="Realtime voice">
    These settings apply to realtime voice in Voice Call:

    | Setting                               | Config path                                                              | Default             |
    | --------------------------------------- | ---------------------------------------------------------------------------- | ---------------------- |
    | Model                                  | `plugins.entries.voice-call.config.realtime.providers.openai.model`     | `gpt-realtime-2.1`  |
    | Voice                                  | `...openai.voice`                                                       | `alloy`             |
    | Temperature (Azure deployment bridge)  | `...openai.temperature`                                                 | `0.8`               |
    | VAD threshold                          | `...openai.vadThreshold`                                                | `0.5`                |
    | Silence duration                       | `...openai.silenceDurationMs`                                           | `500`                |
    | Prefix padding                         | `...openai.prefixPaddingMs`                                             | `300`                |
    | Reasoning effort                       | `...openai.reasoningEffort`                                             | (unset)              |
    | Auth                                   | `openai` auth profile, `...openai.apiKey`, or `OPENAI_API_KEY` | GPT-Live API: Platform required; Codex GPT-Live: OAuth first; ordinary GA browser: Platform first |

    Available built-in Realtime voices for `gpt-realtime-2.1`: `alloy`, `ash`,
    `ballad`, `coral`, `echo`, `sage`, `shimmer`, `verse`, `marin`, `cedar`.
    OpenAI recommends `marin` and `cedar`. TTS-only voices such as `fable`, `nova`, and
    `onyx` do not work here. For lower cost, use `gpt-realtime-2.1-mini`.

    If a GA Realtime voice is unsupported, the Gateway logs the requested voice and the
    voice it will use. An unsupported browser override falls back to the configured
    voice if supported, or the Realtime profile default otherwise. An unset voice uses
    that default without a warning.
    You cannot change the voice after a session starts.

    #### Custom Realtime endpoints

    To use an OpenAI Realtime-compatible server, set
    `talk.realtime.providers.openai.baseUrl` to its full WebSocket endpoint and select
    `gateway-relay`. Keep `provider: "openai"`:

    ```json5
    {
      talk: {
        realtime: {
          provider: "openai",
          transport: "gateway-relay",
          model: "your-realtime-model",
          providers: {
            openai: {
              apiKey: "${REALTIME_API_KEY}",
              baseUrl: "wss://voice.example.com/custom/realtime?realtime=true",
            },
          },
        },
      },
    }
    ```

    The default is `wss://api.openai.com/v1/realtime`. Give the complete path, not only
    `/v1`. URLs with embedded credentials or fragments are rejected. OpenClaw adds the
    `model` query parameter.

    You can also set `baseUrl` in the Voice Call realtime provider block. It does not
    change chat, transcription, or TTS. You cannot combine it with browser WebRTC, GPT-Live, or
    Azure settings.

    #### Gateway-controlled Realtime call cleanup

    When a session ends, OpenClaw asks OpenAI to hang up the call and retries twice. If
    the log shows `cleanup INCOMPLETE`, the call may still be running at OpenAI. These
    calls count against the limit of eight sessions, or two per Gateway client. Restarting
    the Gateway does not prove that the call ended.

    #### GA Realtime browser authentication

    Browser Talk tries Platform keys first: `talk.realtime.providers.openai.apiKey`, an
    `openai` API-key profile, then `OPENAI_API_KEY`. If you have none, it uses your ChatGPT OAuth
    profile. If a configured key does not work, the session fails.

    Gateway relay, iOS, Voice Call, and Discord need a Platform key for GA Realtime.

    #### GPT-Live API

    GPT-Live handles the spoken conversation and gives tasks to your OpenClaw agent. It
    can listen while it speaks. Interrupting its speech does not cancel the agent's work.

    Talk uses GPT-Live when you do not configure a model:

    | Credential | Model | Voice |
    | --- | --- | --- |
    | Platform API key (wins if you have both) | `gpt-live-1` | `marin` |
    | ChatGPT sign-in only | `gpt-live-1-codex` | `cove` |

    Requests that need video or forced agent replies use `gpt-realtime-2.1` instead.
    Discord, Voice Call, and Azure keep their own defaults, but you can set a GPT-Live
    model for Discord and Voice Call.

    For live camera video, use `gpt-live-1.2` with a client that sends a WebRTC video
    track. The Control UI camera sends snapshots and needs `gpt-realtime-2.1`. GPT-Live
    through Gateway relay is audio only.

    The public [GPT-Live API](https://developers.openai.com/api/docs/guides/live) models,
    `gpt-live-1` and `gpt-live-1.2`, need a Platform API key with access to the model. To
    select one:

    ```json5
    {
      talk: {
        realtime: {
          provider: "openai",
          model: "gpt-live-1",
          speakerVoice: "marin",
          transport: "webrtc",
        },
      },
    }
    ```

    Your key stays on the Gateway. Use `transport: "gateway-relay"` to send audio through
    the Gateway instead of WebRTC.

    Supported voices are `alloy`, `ash`,
    `ballad`, `beacon`, `bossa`, `cedar`, `cinder`, `coral`, `delta`, `echo`,
    `gleam`, `marin`, `meridian`, `quartz`, `ripple`, `sage`, `shimmer`, `stone`,
    `tempo`, `verse`, `vesper`, and `willow`. Other values fall back to `marin`.

    #### Released GPT-Live browser and Gateway relay authentication

    ChatGPT sign-in supports `gpt-live-1-codex` and `gpt-live-1.1-codex` only.
    There is no `gpt-live-1.2-codex` ChatGPT sign-in route, and `gpt-live-1.2`
    requires a Platform API key. `gpt-live-1-codex` uses your ChatGPT
    subscription first, then a Platform key if you have no working sign-in.
    `gpt-live-1.1-codex` needs ChatGPT sign-in and does not use a key. To sign
    in, run `openclaw models auth login --provider openai`.

    Supported voices are `cove` (default), `arbor`, `breeze`, `ember`, `juniper`,
    `maple`, `sol`, `spruce`, `vale`, `aube`, `bubbie`, `haetsal`, `hanul`, `himari`, `leher`, `miko`, `neer`, `porto`, `rindo`, `rio`, `rivage`, `selva`, `sonna`, `tinta`, and `viola`.

    | Client | Model key | Voice key |
    | --- | --- | --- |
    | Discord | `channels.discord.voice.realtime.model` | `channels.discord.voice.realtime.speakerVoice` |
    | Voice Call | `plugins.entries.voice-call.config.realtime.providers.openai.model` | `voice` in the same block |

    With any GPT-Live model, Discord rejects `requireWakeName: true` and
    `consultPolicy: "always"`. Voice Call rejects `realtime.consultPolicy: "always"`, and
    does not offer `openclaw_end_call` or custom `realtime.tools`. See
    [GPT-Live in Discord](/channels/discord/voice-channels#gpt-live-in-discord)
    and [GPT-Live in Voice Call](/plugins/voice-call/realtime-and-streaming#gpt-live).

    #### Unlisted and private realtime transport paths

    If OpenAI gave your account a private realtime model, set `talk.realtime.model` to its
    name, in **Settings → Talk** or in config. It needs a Platform API key from the same
    project; ChatGPT sign-in does not work. The voices are `marin` (default) and `cedar`.

    If you see "OpenAI realtime browser session broker is unavailable", add `openai` to
    your `plugins.allow` list.

    ```json5
    {
      talk: {
        realtime: {
          provider: "openai",
          model: "<account-issued-realtime-model>",
          transport: "webrtc",
        },
      },
    }
    ```

    Set `transport: "gateway-relay"` to send audio through the Gateway. Private models
    also work in Discord and Voice Call. Android Talk does not support them.

    `403 Voice session access denied` can mean that the voice is wrong or that the key
    and model belong to different projects.

    #### Azure OpenAI Realtime deployments

    Set your Azure deployments on the Voice Call realtime provider:

    ```json5
    {
      plugins: {
        entries: {
          "voice-call": {
            config: {
              realtime: {
                providers: {
                  openai: {
                    azureEndpoint: "https://<resource>.openai.azure.com/openai",
                    azureDeployment: "<realtime-deployment>",
                    apiKey: "<azure-resource-key>",
                    inputTranscriptionModel: "<transcription-deployment>",
                  },
                },
              },
            },
          },
        },
      },
    }
    ```

    `inputTranscriptionModel` must name a transcription deployment on the same Azure
    resource. The default is `whisper-1`.

    Leave `azureApiVersion` unset. If you set it, OpenClaw uses Azure's deprecated Preview
    API.

  </Accordion>
</AccordionGroup>
