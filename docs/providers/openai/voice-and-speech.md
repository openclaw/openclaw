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
    The bundled `openai` plugin registers speech synthesis for the
    `tts` surface.

    | Setting      | Config path                                            | Default                          |
    | ------------- | --------------------------------------------------------- | ----------------------------------- |
    | Model        | `tts.providers.openai.model`                  | `gpt-4o-mini-tts`                |
    | Voice        | `tts.providers.openai.speakerVoice`           | `coral`                          |
    | Speed        | `tts.providers.openai.speed`                  | (unset)                          |
    | Instructions | `tts.providers.openai.instructions`           | (unset, `gpt-4o-mini-tts` family only)  |
    | Format       | `tts.providers.openai.responseFormat`         | `opus` for voice notes, `mp3` for files |
    | API key      | `tts.providers.openai.apiKey`                 | Falls back to `OPENAI_API_KEY`   |
    | Base URL     | `tts.providers.openai.baseUrl`                | `https://api.openai.com/v1`      |
    | Extra body   | `tts.providers.openai.extraBody` / `extra_body` | (unset)                        |

    Available models: `gpt-4o-mini-tts`, `gpt-4o-mini-tts-2025-12-15`, `tts-1`,
    `tts-1-hd`. Available voices: `alloy`, `ash`, `ballad`, `cedar`, `coral`,
    `echo`, `fable`, `marin`, `onyx`, `nova`, `sage`, `shimmer`, `verse`.

    With Talk on `tts-1` or `tts-1-hd`, Ballad, Cedar, Marin, and Verse use
    `gpt-4o-mini-tts` for that voice; your saved model is unchanged. See
    [OpenAI's voice options](https://developers.openai.com/api/docs/guides/text-to-speech/#voice-options).

    `extraBody` is merged into the `/audio/speech` request JSON after generated
    fields, for compatible endpoints that need keys such as `lang`. Phone calls
    always request `response_format: "pcm"`.

    ```json5
    {
      tts: {
        providers: {
          openai: { model: "gpt-4o-mini-tts", speakerVoice: "coral" },
        },
      },
    }
    ```

    <Note>
    Set `OPENAI_TTS_BASE_URL` to override the TTS base URL without affecting
    chat. OpenAI TTS and GA realtime Voice Call, Gateway relay, and Discord
    sessions require a Platform API key. OAuth-only installs can use GA Realtime
    browser Talk and Codex GPT-Live (including Discord and Voice Call) over a
    ChatGPT subscription.
    </Note>

  </Accordion>

  <Accordion title="Speech-to-text">
    The bundled `openai` plugin registers batch speech-to-text through
    OpenClaw's media-understanding transcription surface.

    Batch transcription can use the selected API-key or ChatGPT OAuth profile
    when the account permits it; access and quota errors do not switch
    credentials. Custom endpoints and request overrides require an API-key
    profile. See [Audio and voice notes](/nodes/audio#openai-transcription-alongside-chatgpt%2Fcodex-oauth)
    to use a separate audio API-key profile.

    - Default model: `gpt-transcribe`. Earlier models such as `gpt-4o-transcribe`
      still work when configured explicitly.
    - Endpoint: OpenAI REST `/v1/audio/transcriptions`
    - Input path: multipart audio file upload
    - Used wherever inbound audio transcription reads `tools.media.audio`,
      including Discord voice-channel segments and channel audio attachments

    To force OpenAI for inbound audio transcription:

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

    Language and prompt hints are forwarded (as a `languages` list for
    `gpt-transcribe`, a single `language` field otherwise).

  </Accordion>

  <Accordion title="Realtime transcription">
    The bundled `openai` plugin registers realtime transcription for the
    Voice Call plugin.

    | Setting          | Config path                                                          | Default |
    | ----------------- | ----------------------------------------------------------------------- | --------- |
    | Model            | `plugins.entries.voice-call.config.streaming.providers.openai.model` | `gpt-4o-transcribe` |
    | Language         | `...openai.language`                                                 | (unset) |
    | Prompt           | `...openai.prompt`                                                   | (unset) |
    | Silence duration | `...openai.silenceDurationMs`                                        | `800`   |
    | VAD threshold    | `...openai.vadThreshold`                                             | `0.5`   |
    | Auth             | `...openai.apiKey`, `OPENAI_API_KEY`, or `openai` API-key profile    | Platform API key required |

    <Note>
    Uses `wss://api.openai.com/v1/realtime` with G.711 u-law (`g711_ulaw` /
    `audio/pcmu`) audio. Discord voice uses the batch `tools.media.audio`
    path instead.
    </Note>

  </Accordion>

  <Accordion title="Realtime voice">
    The bundled `openai` plugin registers realtime voice for the Voice Call
    plugin.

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
    OpenAI recommends `marin` and `cedar`. TTS-only voices such as `fable`,
    `nova`, or `onyx` are not valid here. Set `gpt-realtime-2.1-mini` for the
    smaller, lower-cost variant.

    #### Custom Realtime endpoints

    Set `talk.realtime.providers.openai.baseUrl` to the full WebSocket endpoint
    of an OpenAI Realtime-compatible server, and select `gateway-relay`. Keep
    `provider: "openai"`: a custom URL does not register a new provider.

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

    The default is `wss://api.openai.com/v1/realtime`. Give the complete
    endpoint path, not just `/v1`; path and query are kept, and OpenClaw sets
    the `model` query parameter. `https:`/`http:` become `wss:`/`ws:`. URLs with
    embedded credentials or fragments are rejected. Without an explicit model,
    the GA Realtime default is used rather than GPT-Live.

    The same `baseUrl` works in the Voice Call realtime provider block and does
    not change chat, transcription, or TTS endpoints. The server must speak
    OpenClaw's Realtime session events, audio formats, voices, and tools (no
    DashScope compatibility is implied). Browser WebRTC, GPT-Live, and Azure
    settings cannot be combined with this override and fail instead.

    #### Gateway-controlled Realtime call cleanup

    Ending a Gateway-controlled GA Realtime WebRTC session asks OpenAI to hang
    up the call. If hangup fails, OpenClaw retries after 1 and 5 seconds (30
    seconds per attempt), then logs `cleanup INCOMPLETE`. Unfinished cleanups
    count against the limit of eight sessions globally and two per Gateway
    client until provider connectivity returns. They are held in memory, so a
    Gateway restart does not prove the provider call ended.

    #### GA Realtime browser authentication

    Ordinary GA browser Talk tries Platform auth first in this order: the
    configured realtime key, an `openai` API-key profile, then `OPENAI_API_KEY`.
    With no Platform credential configured, it falls back to the ChatGPT OAuth
    profile through the Gateway, which keeps OAuth server-side. A configured but
    unavailable Platform credential fails instead of falling back.

    Gateway-controlled GA relay, iOS client-owned WebRTC, GA Voice Call, direct
    backend sockets, and GA Discord realtime voice require Platform auth.

    #### GPT-Live API

    Talk and Gateway relay sessions select GPT-Live when no model is configured.
    An OpenAI Platform key, API-key profile, or
    `OPENAI_API_KEY` selects `gpt-live-1` with `marin`; a ChatGPT-only account
    selects `gpt-live-1-codex` with `cove`. A configured Platform credential
    takes precedence over ChatGPT sign-in, including when that credential needs repair.

    For live camera input, use `gpt-live-1.2` with a client that sends a WebRTC
    video track and a Platform key with model access. The Control UI camera
    sends snapshots and requires `gpt-realtime-2.1`. GPT-Live Gateway relay
    remains audio-only. Explicit `gpt-live-1.2` selections use the public Live
    API protocol and voice list, so a configured voice such as `alloy` now
    takes effect instead of falling back to `marin`.

    Without a pinned model, requests needing video or forced
    agent-consult replies use `gpt-realtime-2.1`, and direct tool bridges,
    Discord, Voice Call, and Azure keep their defaults. An explicit GPT-Live
    model in Discord or Voice Call uses the Gateway relay bridge.

    Set `talk.realtime.model` explicitly to `gpt-live-1` for the public
    [GPT-Live API](https://developers.openai.com/api/docs/guides/live). GPT-Live
    handles the spoken conversation while delegated tasks run through your
    configured OpenClaw agent. It can listen while speaking; interrupting speech
    does not itself cancel agent work.

    This model requires an OpenAI Platform API key with model access, selected
    from the configured realtime key, an `openai` API-key profile, or
    `OPENAI_API_KEY`. ChatGPT subscription credentials are not a fallback for
    `gpt-live-1`.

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

    Browser Talk uses Gateway-brokered WebRTC; the Platform key stays on the
    Gateway. Set `transport: "gateway-relay"` for the direct server WebSocket
    path. Discord realtime voice and Voice Call with `gpt-live-1` use the same
    Gateway-owned direct WebSocket bridge and native agent delegation.

    iOS uses the same brokered WebRTC path and shows Live captions.

    The default voice is `marin`. Supported built-in voices are `alloy`, `ash`,
    `ballad`, `beacon`, `bossa`, `brise`, `calandria`, `cedar`, `cinder`,
    `compas`, `coral`, `delta`, `destello`, `echo`, `flitz`, `gleam`, `halo`,
    `harema`, `hornero`, `juni`, `luciernaga`, `marin`, `meridian`, `nira`,
    `noeul`, `nuri`, `pearl`, `quartz`, `ripple`, `sage`, `shida`, `shimmer`,
    `sillage`, `stone`, `tempo`, `verse`, `vesper`, and `willow`. Unsupported
    configured voices fall back to `marin`. Choose the voice before starting a
    session.
    `cove` belongs to `gpt-live-1-codex`; selecting it with the public
    `gpt-live-1` model falls back to `marin`.

    Custom instructions should keep `session.thinking.append` as quiet context
    and `session.commentary.append` as spoken updates. The voice model is told
    to wait for delegated results instead of repeating a request, but this does
    not guarantee single execution. Live transcripts are fragments, not
    completed turns. See OpenAI's
    [session guide](https://developers.openai.com/api/docs/guides/live-conversations).

    #### Released GPT-Live browser and Gateway relay authentication

    The separate Codex GPT-Live model, `gpt-live-1-codex`, retains its ChatGPT
    subscription route. Its browser and Gateway-relay WebRTC try the OpenClaw ChatGPT
    OAuth subscription profile first. When OAuth is unavailable, the Gateway
    falls back to Platform auth in this order: the configured realtime key, an
    `openai` API-key profile, then `OPENAI_API_KEY`. Create the OAuth profile
    with `openclaw models auth login --provider openai`.

    Select `gpt-live-1.1-codex` to request GPT-Live 1.1. It uses the same
    Codex WebRTC route and voices, but requires ChatGPT sign-in. It does not
    fall back to a Platform API key.

    Discord uses this same Gateway-owned WebRTC bridge when
    `channels.discord.voice.realtime.model` is `gpt-live-1-codex`. Set
    `channels.discord.voice.realtime.speakerVoice` to `cove` for the Codex
    default voice. The other supported voices are `arbor`, `breeze`, `ember`,
    `juniper`, `maple`, `sol`, `spruce`, and `vale`. A voice selection is specific
    to its model route, regardless of whether the client is Talk, Discord, or
    Voice Call.

    Voice Call uses this same OAuth-capable bridge when
    `plugins.entries.voice-call.config.realtime.providers.openai.model` is
    `gpt-live-1-codex`; set `voice: "cove"` in that provider block. Carrier
    G.711 mu-law audio is converted to and from the model's 24 kHz PCM.

    GPT-Live owns interruption, so Discord and Voice Call add no speaker-start
    cancellation. Discord `requireWakeName: true` and `consultPolicy: "always"`,
    and Voice Call `realtime.consultPolicy: "always"`, are rejected for
    GPT-Live. Each Discord speaker's delegated work keeps their identity and
    permissions. In Voice Call, `openclaw_end_call` and custom `realtime.tools`
    are unavailable on GPT-Live. See
    [GPT-Live in Discord](/channels/discord/voice-channels#gpt-live-in-discord)
    and [GPT-Live in Voice Call](/plugins/voice-call/realtime-and-streaming#gpt-live).

    Credentials never reach the browser; the Gateway exchanges the SDP. The
    enabled OpenAI plugin starts the broker automatically, and signing in does
    not open the microphone or join Discord voice.

    #### Unlisted and private realtime transport paths

    Set `talk.realtime.model` to your account-issued realtime model value; it is
    not listed in catalogs. These sessions accept `marin` (default) and `cedar`;
    other voices map to `marin`. Credentials stay on the Gateway.

    Unlisted or private browser WebRTC prerequisites, in order:

    1. A Platform API key configured through `talk.realtime.providers.openai.apiKey`,
       an `openai` API-key profile, or `OPENAI_API_KEY`.
    2. `talk.realtime.model` set to the account-issued value — via **Settings →
       Talk** in the Control UI or the config below.
    3. The bundled `openai` plugin registered in full mode. A restrictive
       `plugins.allow` list fails with "OpenAI realtime browser session broker
       is unavailable".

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

    Gateway relay uses the direct bidirectional transport:

    ```json5
    {
      talk: {
        realtime: {
          provider: "openai",
          model: "<account-issued-realtime-model>",
          transport: "gateway-relay",
        },
      },
    }
    ```

    | Consumer | Unlisted/private route status |
    | --- | --- |
    | Browser Talk | Supported with Platform-key client WebRTC and Gateway-owned sideband |
    | Gateway-relay Talk | Supported with direct Platform-key transport |
    | Discord bidirectional voice | Supported with the Platform-key backend WebSocket |
    | Voice Call and telephony | Supported with the Platform-key backend WebSocket |
    | iOS client-owned Talk | Implemented; device live verification pending |
    | Android realtime Talk | Pending an Android device live-proof flip; Android stays on native Talk |

    These rows describe transports, not account entitlement. See the
    [Discord voice policy limits](/channels/discord/voice-channels#voice-channels)
    and [Voice Call tool limits](/plugins/voice-call#realtime-voice-conversations) before
    selecting an unlisted or private route for those consumers.

    <Warning>
    Unlisted or private routes require a Platform API key with access to the
    configured account-issued model. OAuth is not a fallback for them. If
    session creation is rejected, verify that the key and configured model
    belong to the same Platform project.
    </Warning>

    A `403 Voice session access denied` response can also mean an invalid voice.
    Check the model and voice against the lists above, then check that the key
    and model belong to the same Platform project.

    #### Azure OpenAI Realtime deployments

    Configure Azure on the Voice Call realtime provider. The Realtime
    conversation deployment and input-transcription deployment may be different:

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

    Azure Realtime uses the GA WebSocket route
    `/openai/v1/realtime?model=<realtime-deployment>` and sends the GA
    `session.update` payload, authenticated with the Azure `api-key` header.
    Setting `azureApiVersion` uses the deprecated Preview route and payload
    instead (which also sends `temperature`); remove it to use GA.

    `inputTranscriptionModel` selects the Azure deployment used only for input
    transcription. If omitted, Azure defaults to `whisper-1`; the value must
    identify a transcription deployment available on the Azure resource.
    Supports bidirectional tool calling and G.711 u-law audio.

    <Note>
    Realtime voice is selected when the session is created. GA Realtime allows
    most session fields to change later, but the voice cannot be changed after
    the model has emitted audio. GPT-Live fixes its model, voice, audio format,
    and delegation mode at startup.
    </Note>

    <Note>
    Control UI Talk uses browser WebRTC. The public `gpt-live-1` API, direct
    backend sockets, and unlisted or private routes require Platform
    credentials.
    </Note>

  </Accordion>
</AccordionGroup>
