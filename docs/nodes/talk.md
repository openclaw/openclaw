---
summary: "Talk mode: continuous speech conversations across local STT/TTS and realtime voice"
read_when:
  - Implementing Talk mode on macOS/iOS/Android
  - Using standalone voice on Apple Watch
  - Changing voice/TTS/interrupt behavior
title: "Talk mode"
---

Talk mode is a continuous voice conversation: it listens, sends what you said to the
agent, and speaks the reply. What runs depends on the client:

| Client                                   | How Talk works                                                                                                                                                                                                                     |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS, iOS, Android (native)             | Device speech recognition, Gateway chat, and `talk.speak` playback. Apple and Android recognition may use network services.                                                                                                        |
| iOS (realtime)                           | WebRTC straight to OpenAI when the config selects `webrtc` or no transport. Other realtime configs use the Gateway relay.                                                                                                          |
| Android (realtime)                       | Gateway relay when `talk.catalog` reports realtime ready. With `gpt-live-1.2`, a WebRTC call with optional camera sharing. Unlisted GPT-Live routes and `stt-tts` mode use native Talk.                                            |
| Apple Watch                              | WebRTC with Opus over UDP, controlled by the Gateway. Unsupported configurations fail with no relay fallback. See [standalone voice setup](/platforms/ios#standalone-voice).                                                       |
| Browser                                  | `talk.client.create` for `webrtc`/`provider-websocket`, or `talk.session.create` for `gateway-relay`. `managed-room` is reserved for Gateway handoff and walkie-talkie rooms.                                                      |
| Transcription only (captions, dictation) | `talk.session.create({ mode: "transcription", transport: "gateway-relay", brain: "none" })`, then `talk.session.appendAudio` and `talk.session.close`. Uploaded voice notes use [media understanding](/nodes/media-understanding). |

Nodes advertise the `talk` capability and the `talk.*` commands they support. The
Watch also has **Talk to Claw**, a separate
[one-turn flow through the iPhone](/platforms/ios#talk-to-claw-with-the-iphone).

While the Gateway is still starting, a turn stays in **Thinking…** and retries. Stop
Talk to cancel it. For replies that are mostly code, Talk speaks a short message
that points you to the screen.

Control UI dictation inserts text after you stop recording. If the final transcript
fails, it keeps the text already received. Canceling, switching drafts, or starting
another voice action discards the pending text.

## Talk documentation pages

This page covers voice directives and the `talk` configuration reference.

| Page                                                                   | Read it when                                                                          |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| [Talk realtime sessions and delegation](/nodes/talk/realtime-sessions) | You are wiring realtime Talk: voice selection, delegation, steering, and transcripts. |
| [Talk session ownership](/nodes/talk/session-ownership)                | You need agent and session resolution, control authority, or close semantics.         |
| [Talk on macOS and the Gateway relay](/nodes/talk/macos-relay)         | You run Talk on macOS or enable the streamed realtime Gateway relay.                  |
| [Talk client UI](/nodes/talk/client-ui)                                | You need the macOS, Apple Watch, or Android client controls and behavior.             |

## Where each section moved

- <a id="choose-a-talk-voice-from-chat" />[Choose a Talk voice from chat](/nodes/talk/realtime-sessions#choose-a-talk-voice-from-chat)
- <a id="session-ownership" />[Session ownership](/nodes/talk/session-ownership#session-ownership)
- <a id="behavior-(macos)" />[Behavior (macOS)](</nodes/talk/macos-relay#behavior-(macos)>)
- <a id="behavior-macos" />[Behavior (macOS)](/nodes/talk/macos-relay#behavior-macos)
- <a id="realtime-talk-over-the-gateway-relay-(macos)" />[Realtime Talk over the Gateway relay (macOS)](</nodes/talk/macos-relay#realtime-talk-over-the-gateway-relay-(macos)>)
- <a id="realtime-talk-over-the-gateway-relay-macos" />[Realtime Talk over the Gateway relay (macOS)](/nodes/talk/macos-relay#realtime-talk-over-the-gateway-relay-macos)
- <a id="when-realtime-cannot-start" />[When realtime cannot start](/nodes/talk/macos-relay#when-realtime-cannot-start)
- <a id="macos-ui" />[macOS UI](/nodes/talk/client-ui#macos-ui)
- <a id="apple-watch-ui" />[Apple Watch UI](/nodes/talk/client-ui#apple-watch-ui)
- <a id="android-ui" />[Android UI](/nodes/talk/client-ui#android-ui)

## Voice directives in replies

The assistant can prefix a reply with a single JSON line to control voice:

```json
{ "voice": "<voice-id>", "once": true }
```

Rules:

- First non-empty line only. The JSON line is stripped before TTS playback.
- Unknown keys are ignored.
- `once: true` changes the voice or model for one reply. Otherwise, Talk keeps the new voice for later replies. On macOS and iOS, Talk also keeps the new model.
- On macOS and iOS, if ElevenLabs rejects a voice or model, Talk keeps the last working one for later replies. Refreshing the same speech provider keeps voice and model overrides. Switching providers clears them.

Supported keys: `voice` / `voice_id` / `voiceId`, `model` / `model_id` / `modelId`, `speed`, `rate` (WPM), `stability`, `similarity`, `style`, `speakerBoost`, `seed`, `normalize`, `lang`, `output_format`, `latency_tier`, `once`.

## Config (`~/.openclaw/openclaw.json`)

Angle-bracket values such as `<elevenlabs-api-key>` are placeholders. Replace them
with your own values.

```json5
{
  talk: {
    provider: "elevenlabs",
    providers: {
      elevenlabs: {
        voiceId: "<elevenlabs-voice-id>",
        modelId: "eleven_v3",
        outputFormat: "mp3_44100_128",
        apiKey: "<elevenlabs-api-key>",
      },
      mlx: {
        modelId: "mlx-community/Soprano-80M-bf16",
        // Fish S2 Pro can also use a local reference voice:
        // referenceAudioPath: "/Users/example/Voices/reference.wav",
        // referenceText: "Exact transcript of the reference clip.",
      },
      system: {},
    },
    speechLocale: "ru-RU",
    silenceTimeoutMs: 1500,
    interruptOnSpeech: true,
    realtime: {
      provider: "openai",
      providers: {
        openai: {
          apiKey: "<openai-api-key>",
          model: "gpt-realtime-2.1",
          speakerVoice: "cedar",
        },
      },
      instructions: "Speak warmly and keep answers brief.",
      mode: "realtime",
      transport: "webrtc",
      brain: "agent-consult",
    },
  },
}
```

`talk.provider` and `talk.realtime.provider` match keys in their `providers` map,
ignoring case and surrounding spaces. If you configure several providers, select one
explicitly.

### GPT-Live models

Select the model in **Settings → Talk** or set `talk.realtime.model`:

| Model                         | Authentication                                  | Voices                                                                                                                                                                                                                                    |
| ----------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gpt-live-1`                  | OpenAI Platform key                             | Default `marin`; see the [voice list](/providers/openai/voice-and-speech)                                                                                                                                                                 |
| `gpt-live-1.2` (camera input) | Platform key with access to the model           | See the [voice list](/providers/openai/voice-and-speech)                                                                                                                                                                                  |
| `gpt-live-1-codex`            | ChatGPT sign-in, falling back to a Platform key | `arbor`, `breeze`, `cove` (default), `ember`, `juniper`, `maple`, `sol`, `spruce`, `vale`, `aube`, `bubbie`, `haetsal`, `hanul`, `himari`, `leher`, `miko`, `neer`, `porto`, `rindo`, `rio`, `rivage`, `selva`, `sonna`, `tinta`, `viola` |
| `gpt-live-1.1-codex`          | ChatGPT sign-in only                            | Same as `gpt-live-1-codex`                                                                                                                                                                                                                |
| Account-issued, unlisted      | Platform key                                    | `marin`, `cedar`                                                                                                                                                                                                                          |

| Client                      | GPT-Live support                                                                                     |
| --------------------------- | ---------------------------------------------------------------------------------------------------- |
| Browser Talk                | WebRTC                                                                                               |
| Gateway-relay Talk          | Audio only                                                                                           |
| Discord realtime voice      | Same models as Talk; see [GPT-Live in Discord](/channels/discord/voice-channels#gpt-live-in-discord) |
| Voice Call and telephony    | Platform key only; see [Voice Call tools](/plugins/voice-call#realtime-voice-conversations)          |
| iOS                         | WebRTC voice; live camera with `gpt-live-1.2`                                                        |
| Apple Watch standalone Talk | Gateway-controlled WebRTC; not yet verified on a physical Watch                                      |
| Android                     | Relay voice; live camera over WebRTC, not yet verified on a physical device                          |

- Camera input needs an iOS or Android build with live camera controls. ChatGPT
  sign-in alone does not grant API access.
- Browser Talk needs the bundled `openai` plugin. If a restrictive `plugins.allow`
  list blocks it, session creation fails with "OpenAI GPT-Live browser session broker
  is unavailable".
- A Gateway allows 8 concurrent GPT-Live sessions, each up to 30 minutes.
- To use the same voice in Talk and Discord, choose the same model and a voice it
  supports. `cove` with `gpt-live-1` falls back to `marin`.
- If a session is rejected, check the selected account, model, and voice.

### OpenAI credentials for browser Talk

For `gpt-realtime-2.1`, `gpt-realtime-2.1-mini`, and `gpt-realtime-2`, browser Talk
uses the first of these it finds:

1. The configured realtime API key
2. An `openai` API-key profile
3. `OPENAI_API_KEY`
4. An OpenClaw ChatGPT OAuth profile, which never reaches the browser

If a configured Platform credential cannot be resolved, the request fails instead of
using OAuth. iOS WebRTC, Gateway relay with these models (including Android), and
direct backend sockets need a Platform key.

### Speech model selection

For `talk.speak`, OpenClaw uses the first of these that is set:

1. The model in the request
2. The Talk provider's model
3. The TTS provider's model
4. The first model supported by that provider in `agents.defaults.voiceModel`
5. The provider's default

### Talk settings

| Key                                      | Default                                     | Notes                                                                                                                                                                                                                                                          |
| ---------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`                                | configured default agent                    | Owns Talk sessions created without an explicit agent-scoped session key.                                                                                                                                                                                       |
| `provider`                               | -                                           | Active Talk TTS provider. Use `elevenlabs`, `mlx`, or `system` for macOS-local playback paths.                                                                                                                                                                 |
| `providers.<id>.voiceId`                 | -                                           | ElevenLabs falls back to `ELEVENLABS_VOICE_ID` / `SAG_VOICE_ID`, or the first available voice with an API key.                                                                                                                                                 |
| `speechLocale`                           | device default                              | BCP 47 locale for Android, iOS, and macOS native speech recognition, plus the iOS system-voice fallback. Apple Speech may use network services; Android also forwards the language component to realtime input transcription.                                  |
| `providers.elevenlabs.modelId`           | `eleven_multilingual_v2`                    |                                                                                                                                                                                                                                                                |
| `providers.mlx.modelId`                  | `mlx-community/Soprano-80M-bf16`            |                                                                                                                                                                                                                                                                |
| `providers.mlx.referenceAudioPath`       | -                                           | Optional client-local reference recording for MLX models that support voice cloning. The path is resolved on the native macOS app host.                                                                                                                        |
| `providers.mlx.referenceText`            | -                                           | Exact transcript of `referenceAudioPath`; Fish S2 Pro uses both values for local voice cloning.                                                                                                                                                                |
| `providers.elevenlabs.apiKey`            | -                                           | Falls back to `ELEVENLABS_API_KEY` (or gateway shell profile if available).                                                                                                                                                                                    |
| `silenceTimeoutMs`                       | `700` ms macOS/Android, `900` ms iOS        | Pause window before Talk sends the transcript.                                                                                                                                                                                                                 |
| `interruptOnSpeech`                      | `true`                                      |                                                                                                                                                                                                                                                                |
| `providers.<id>.outputFormat`            | `pcm_44100` macOS/iOS, `pcm_24000` Android  | Set `mp3_*` to force MP3 streaming.                                                                                                                                                                                                                            |
| `consultThinkingLevel`                   | unset                                       | Thinking level override for the agent run behind realtime `openclaw_agent_consult` calls and split STT/TTS replies.                                                                                                                                            |
| `consultFastMode`                        | unset                                       | Fast-mode override for realtime `openclaw_agent_consult` calls and split STT/TTS replies.                                                                                                                                                                      |
| `realtime.provider`                      | -                                           | `openai` or Google Duplex for browser WebRTC, Google Bidi for provider WebSocket, or a bridge provider for Gateway relay.                                                                                                                                      |
| `realtime.providers.<id>`                | -                                           | Provider-owned realtime config. Browsers receive only ephemeral/constrained session credentials, never a standard API key.                                                                                                                                     |
| `realtime.providers.openai.speakerVoice` | `alloy` for GA; route-specific for GPT-Live | Built-in OpenAI realtime voice id (the older `voice` key still works but is deprecated). GA voices: `alloy`, `ash`, `ballad`, `cedar`, `coral`, `echo`, `marin`, `sage`, `shimmer`, `verse`. GPT-Live uses the route-specific voice families documented above. |
| `realtime.model`                         | provider default                            | Realtime voice model. Overrides `realtime.providers.<id>.model` when both are set — the same precedence `talk.client.create` applies at session time.                                                                                                          |
| `realtime.transport`                     | -                                           | `webrtc`: OpenAI on iOS, browser and Watch, or Google Duplex in the browser. `provider-websocket`: Google Bidi in the browser, relay on iOS. `gateway-relay`: provider audio through the Gateway, including Android.                                           |
| `realtime.brain`                         | -                                           | `agent-consult` routes realtime tool calls through Gateway policy; `direct-tools` is legacy direct-tool compatibility; `none` is for transcription/external orchestration.                                                                                     |
| `realtime.consultRouting`                | -                                           | `provider-direct` preserves the provider's direct reply when it skips `openclaw_agent_consult`; `force-agent-consult` routes finalized user transcripts through OpenClaw instead.                                                                              |
| `realtime.instructions`                  | -                                           | Appends provider-facing system instructions to OpenClaw's built-in realtime prompt.                                                                                                                                                                            |

Realtime Talk reads `talk.realtime`; Voice Call settings do not change it. Doctor
copies inherited Voice Call realtime settings into Talk and keeps explicit Talk
settings. See [Talk realtime migration](/gateway/doctor/config-migrations#talk-realtime-inheritance).

### Transcription provider

Set `talk.transcription.provider` to a streaming provider ID, or to
`media-understanding` to use your configured audio models. With
`media-understanding`, the media model settings apply, not the model in the session
request, and Talk does not fall back to streaming if they are unavailable.

When unset, Talk chooses a provider automatically and can use the Voice Call streaming
provider. For Deepgram, ElevenLabs, Google, and Mistral, automatic selection counts
only config and environment keys. To use a saved auth profile, select the
provider explicitly. This setting does not change Voice Call or voice notes.

### Provider catalog

`talk.catalog` returns provider IDs and aliases, modes, transports, brain strategies,
audio formats, capability flags, and readiness. Clients should read it instead of
keeping their own list.

- `authRoute` is `api-key` or `chatgpt-sign-in` for browser Talk, and is omitted when
  unknown.
- `talk.catalog.transcription` lists streaming transcription providers. When media
  transcription is active, they appear under `streamingProviders` instead of `providers`.
- `speech.ready` covers only the selected speech provider. Native Android Talk does not
  need a realtime provider.

### Gemini Live Duplex 1

In **Settings → Talk**, select Google and `gemini-live-duplex-1`. A supported browser
uses WebRTC automatically. Choose **Tap to talk** and speak first. **Turn camera on**
shares the selected camera with Gemini until you turn it off or stop Talk.

For audio only, you can select `gateway-relay`. Both transports support tools.

For an outbound Voice Call where the other person speaks first, set
`plugins.entries.voice-call.config.realtime.providers.google.model` to
`gemini-live-duplex-1` and run
`openclaw voicecall start --to <number> --mode conversation` without an opening
message. For inbound calls, or outbound calls with an opening message, use
`gemini-live-1`. See
[Google's Duplex guide](https://aistudio.google.com/docs/live-api/duplex).

## Notes

- In browser Talk, **Mute microphone** stops sending your voice without ending the call. Each call starts unmuted.
- Native speech recognition needs the platform's speech and microphone permissions. Realtime Talk on the Watch needs only microphone permission.
- `talk.speak` with ElevenLabs uses the Talk format unless the request sets one. Read Aloud and Chat Listen use `tts.speak` and the standard ElevenLabs MP3 format.
- Android uses local system TTS only when `talk.speak` is unavailable.
- macOS MLX playback uses the bundled `openclaw-mlx-tts` helper, or one on `PATH`. Set `OPENCLAW_MLX_TTS_BIN` to use a custom helper.
- ElevenLabs voice directives: `stability`, `similarity`, and `style` accept `0..1`, and `latency_tier` accepts `0..4`. For `speed`, see the [ElevenLabs voice settings](/tools/tts/field-reference).

## Related

- [Voice wake](/nodes/voicewake)
- [Audio and voice notes](/nodes/audio)
- [Media understanding](/nodes/media-understanding)
- [Google Meet plugin](/plugins/google-meet)
- [Media overview](/tools/media-overview) — how the media tools fit together
