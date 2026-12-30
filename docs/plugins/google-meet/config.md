---
summary: "Google Meet plugin config defaults, overrides, and provider examples"
read_when:
  - You are looking up a Google Meet plugin config key and its default
  - You are pointing Google Meet at a specific realtime or TTS provider
  - You are configuring the Twilio dial plan for Google Meet
title: "Google Meet configuration"
sidebarTitle: "Configuration"
---

Plugin config defaults, optional overrides, and voice-provider examples. Part of the [Google Meet plugin](/plugins/google-meet) guide.

## Config

The common Chrome agent path only needs the plugin enabled, BlackHole, SoX, a realtime provider key, and a configured OpenClaw TTS provider:

```json5
{
  plugins: {
    entries: {
      "google-meet": {
        enabled: true,
        config: {},
      },
    },
  },
}
```

### Defaults

| Key                               | Default                                  | Notes                                                                                                                                                      |
| --------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `defaultTransport`                | `"chrome"`                               |                                                                                                                                                            |
| `defaultMode`                     | `"agent"`                                | `agent`, `bidi`, or `transcribe`                                                                                                                           |
| `chromeNode.node`                 | unset                                    | Node id/name/IP for `chrome-node`; required when more than one capable node may be connected                                                               |
| `chrome.launch`                   | `true`                                   | Launch Chrome for the join; set `false` only when reusing an already-open session                                                                          |
| `chrome.audioBackend`             | `"auto"`                                 | Selects `blackhole-2ch` on macOS or `pipewire-pulse` on Linux; set an explicit backend when a paired Chrome node uses a different OS than the Gateway      |
| `chrome.guestName`                | `"OpenClaw Agent"`                       | Shown on the signed-out Meet guest screen                                                                                                                  |
| `chrome.autoJoin`                 | `true`                                   | Best-effort guest-name fill and Join Now click on `chrome-node`                                                                                            |
| `chrome.reuseExistingTab`         | `true`                                   | Activates an existing Meet tab instead of opening duplicates                                                                                               |
| `chrome.waitForInCallMs`          | `20000`                                  | Wait for the Meet tab to report in-call before the talk-back intro fires                                                                                   |
| `chrome.audioFormat`              | `"pcm16-24khz"`                          | Command-pair audio format; `"g711-ulaw-8khz"` is only for legacy/custom command pairs that emit telephony audio                                            |
| `chrome.audioBufferBytes`         | `4096`                                   | Audio buffer size in bytes, minimum 17. Affects latency                                                                                                    |
| `chrome.audioInputCommand`        | generated native command                 | Your own command for participant audio. By default, OpenClaw captures it from the browser. Uses SoX/CoreAudio on macOS or `parec` on Linux.                |
| `chrome.audioOutputCommand`       | generated native command                 | Plays assistant speech into the virtual microphone. Uses SoX/CoreAudio on macOS or `pacat` on Linux.                                                       |
| `chrome.bargeInInputCommand`      | unset                                    | Optional separate local microphone to detect interruptions, for local Chrome only. Not used by GPT-Live.                                                   |
| `chrome.bargeInRmsThreshold`      | `650`                                    | RMS level counted as human interruption                                                                                                                    |
| `chrome.bargeInPeakThreshold`     | `2500`                                   | Peak level counted as human interruption                                                                                                                   |
| `chrome.bargeInCooldownMs`        | `900`                                    | Minimum delay between repeated interruption clears                                                                                                         |
| `mode` (per-request)              | `"agent"`                                | Talk-back mode; see the [Agent and bidi modes](/plugins/google-meet/tool-and-modes#agent-and-bidi-modes) table                                             |
| `realtime.provider`               | `"openai"`                               | Compatibility fallback used when the scoped fields below are unset                                                                                         |
| `realtime.transcriptionProvider`  | `"openai"`                               | Provider id used by `agent` mode for realtime transcription                                                                                                |
| `realtime.voiceProvider`          | unset                                    | Provider id used by `bidi` mode. Set `"google"` for Gemini Live or `"openai"` for OpenAI realtime voice; pair with `realtime.model` for an explicit model. |
| `realtime.toolPolicy`             | `"safe-read-only"`                       | See [Agent and bidi modes](/plugins/google-meet/tool-and-modes#agent-and-bidi-modes)                                                                       |
| `realtime.instructions`           | brief spoken-reply instructions          | Tells the model to speak briefly and use `openclaw_agent_consult` for deeper answers                                                                       |
| `realtime.introMessage`           | `"Say exactly: I'm here and listening."` | Spoken once when the realtime bridge connects; set to `""` to join silently                                                                                |
| `realtime.agentId`                | `"main"`                                 | OpenClaw agent id used for function-tool consults and native Live delegation.                                                                              |
| `voiceCall.enabled`               | `true`                                   | Delegates the Twilio PSTN call, DTMF, and intro greeting to the Voice Call plugin                                                                          |
| `voiceCall.dtmfDelayMs`           | `12000`                                  | Leading wait before playing a PIN-derived DTMF sequence over Twilio                                                                                        |
| `voiceCall.postDtmfSpeechDelayMs` | `5000`                                   | Delay before requesting the realtime intro greeting after Voice Call starts the Twilio leg                                                                 |

`chrome.audioBridgeCommand` and `chrome.audioBridgeHealthCommand` let an external bridge own the whole local audio path instead of `chrome.audioInputCommand`/`chrome.audioOutputCommand`; see [Notes](/plugins/google-meet#notes) for the constraint on which mode can use them.

If you have an older config with `realtime.provider: "google"`, run `openclaw doctor --fix`. It sets `realtime.voiceProvider: "google"` and `realtime.transcriptionProvider: "openai"` when they are unset.

### Browser meeting creation timeouts

After preparing the tab, OpenClaw can start a URL check for up to 60 seconds,
or longer if `chrome.joinTimeoutMs` exceeds 60,000. This window limits when a
check can **start**, not when it must finish.

Set these limits in milliseconds in the top-level
[timeouts map](/gateway/configuration-reference#operation-timeouts):

- `plugin.google-meet.browser.create-step` limits each browser request
  (default: 10,000). A 45,000 ms check started at 58 seconds can return a URL at
  97 seconds. A 90,000 ms step keeps its full allowance even with a 60-second
  window. The browser node can still limit navigation and in-page evaluation
  separately with `plugin.browser.navigation.max` and `plugin.browser.wait.max`.
- `plugin.google-meet.browser.create` sets a strict deadline from node discovery
  through tab setup and URL retrieval. An in-flight check cannot extend it.
- `plugin.google-meet.gateway.operation` limits the entire Gateway call, including
  joining the meeting. It takes precedence over the automatic wait.

With only a step override, the CLI and tool allow time for discovery, tab
setup, the retry window and the last check, in addition to the normal join
allowance. With a strict create deadline, they add that deadline instead.
With neither override, the normal Gateway wait stays unchanged.

### GPT-Live with Cove

Select `bidi` mode for GPT-Live speech. `agent` mode continues to use realtime
transcription and regular OpenClaw TTS; changing the realtime voice model does
not change that mode's voice.

Sign in on the Gateway host with `openclaw models auth login --provider openai`,
then configure the model and provider:

```json5
{
  plugins: {
    entries: {
      "google-meet": {
        config: {
          defaultMode: "bidi",
          realtime: {
            voiceProvider: "openai",
            model: "gpt-live-1-codex",
            providers: {
              openai: { voice: "cove" },
            },
          },
        },
      },
    },
  },
}
```

Leave `chrome.audioFormat` at its 24 kHz PCM16 default. Remove any
`chrome.audioInputCommand`: GPT-Live does not start with a custom input command.

For the public Platform API route, use `model: "gpt-live-1"` and a supported
voice such as `voice: "marin"`, with an OpenAI API key on the Gateway host.
`cove` belongs to the Codex route. See
[OpenAI voice and speech](/providers/openai/voice-and-speech) for authentication
and model/voice compatibility.

### Optional overrides

```json5
{
  defaults: {
    meeting: "https://meet.google.com/abc-defg-hij",
  },
  browser: {
    defaultProfile: "openclaw",
  },
  chrome: {
    guestName: "OpenClaw Agent",
    waitForInCallMs: 30000,
    bargeInInputCommand: [
      "sox",
      "-q",
      "-t",
      "coreaudio",
      "External Microphone",
      "-r",
      "24000",
      "-c",
      "1",
      "-b",
      "16",
      "-e",
      "signed-integer",
      "-t",
      "raw",
      "-",
    ],
  },
  chromeNode: {
    node: "parallels-macos",
  },
  defaultMode: "agent",
  realtime: {
    provider: "openai",
    transcriptionProvider: "openai",
    voiceProvider: "google",
    model: "gemini-3.1-flash-live-preview",
    agentId: "jay",
    toolPolicy: "owner",
    introMessage: "Say exactly: I'm here.",
    providers: {
      google: {
        speakerVoice: "Kore",
      },
    },
  },
}
```

ElevenLabs for both agent-mode listening and speaking:

```json5
{
  tts: {
    provider: "elevenlabs",
    providers: {
      elevenlabs: {
        modelId: "eleven_v3",
        speakerVoiceId: "pMsXgVXv3BLzUgSXRplE",
      },
    },
  },
  plugins: {
    entries: {
      "google-meet": {
        config: {
          realtime: {
            transcriptionProvider: "elevenlabs",
            providers: {
              elevenlabs: {
                modelId: "scribe_v2_realtime",
                audioFormat: "ulaw_8000",
                sampleRate: 8000,
                commitStrategy: "vad",
              },
            },
          },
        },
      },
    },
  },
}
```

For 8 kHz PCM transcription instead of μ-law, set `audioFormat: "pcm_8000"` and keep `sampleRate: 8000`. This changes what Meet sends to ElevenLabs, not how Chrome captures audio.

The Meet voice comes from `tts.providers.elevenlabs.speakerVoiceId`. On join, logs show `transcriptionProvider=elevenlabs`, and each spoken reply logs `provider=elevenlabs model=eleven_v3 speakerVoiceId=<voiceId>`.

Twilio-only config:

```json5
{
  defaultTransport: "twilio",
  twilio: {
    defaultDialInNumber: "+15551234567",
    defaultPin: "123456",
  },
  voiceCall: {
    gatewayUrl: "ws://127.0.0.1:18789",
  },
}
```

The Twilio transport needs the `voice-call` plugin enabled to place the call.

Set `voiceCall.gatewayUrl` only when Voice Call runs in another Gateway. With a Gateway URL, only
the default agent can join. For other agents, leave it unset and run Google Meet and Voice Call in
the same Gateway.
