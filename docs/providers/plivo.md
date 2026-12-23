---
summary: "Use Plivo Text-to-Speech (Koyal) in OpenClaw"
read_when:
  - You want Plivo for text-to-speech
  - You need Plivo auth, voice, language, or directive token configuration
title: "Plivo"
---

[Plivo Text-to-Speech](https://plivo.com/docs/models/text-to-speech/overview) (Koyal) is a text-to-speech provider for OpenClaw. It speaks English (US, UK, Indian and Australian) and Hindi, Bengali, Tamil, Telugu, Marathi, Gujarati and Kannada. It renders standard audio replies (WAV), MP3 for voice-note targets, and 8 kHz μ-law audio for telephony.

| Property      | Value                                                |
| ------------- | ---------------------------------------------------- |
| Provider id   | `plivo`                                              |
| Auth          | `PLIVO_AUTH_ID` + `PLIVO_AUTH_TOKEN`, or config keys |
| Endpoint      | `https://api.plivo.com/v1/Account/{auth_id}/TTS/`    |
| Model         | `koyal-v1`                                           |
| Default voice | `Hailey`, American English (`lC7qzMoRE7SSjaNCVeff`)  |

## Install plugin

```bash
openclaw plugins install @openclaw/plivo-tts
```

Installation applies to a running Gateway automatically; otherwise it takes effect
on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Setup

Copy your Auth ID and Auth Token from the [Plivo console](https://cx.plivo.com), then expose them with env vars or config keys. Config takes precedence over the env vars.

<Tabs>
  <Tab title="Env vars">
    ```bash
    export PLIVO_AUTH_ID="<your-plivo-auth-id>"
    export PLIVO_AUTH_TOKEN="<your-plivo-auth-token>"
    ```
  </Tab>

  <Tab title="Config keys">
    ```json5
    {
      tts: {
        auto: "always",
        provider: "plivo",
        providers: {
          plivo: {
            authId: "${PLIVO_AUTH_ID}",
            apiKey: "${PLIVO_AUTH_TOKEN}", // your Plivo Auth Token
          },
        },
      },
    }
    ```
  </Tab>
</Tabs>

## Config

```json5
{
  tts: {
    auto: "always",
    provider: "plivo",
    providers: {
      plivo: {
        voiceId: "lC7qzMoRE7SSjaNCVeff",
        language: "en-US",
        pace: 1.0,
      },
    },
  },
}
```

| Key                            | Type   | Description                                                                                                      |
| ------------------------------ | ------ | ---------------------------------------------------------------------------------------------------------------- |
| `tts.providers.plivo.authId`   | string | Plivo Auth ID. Falls back to `PLIVO_AUTH_ID`.                                                                    |
| `tts.providers.plivo.apiKey`   | string | Plivo Auth Token. Supports `${ENV}` and secret refs. Falls back to `PLIVO_AUTH_TOKEN`.                           |
| `tts.providers.plivo.voiceId`  | string | Default voice. See [Plivo voices](https://plivo.com/docs/models/text-to-speech/concepts/voices) for the catalog. |
| `tts.providers.plivo.language` | string | `auto`, `en-US`, `en-GB`, `en-IN`, `en-AU`, `hi`, `bn`, `ta`, `te`, `mr`, `gu` or `kn`. Leave it out for `auto`. |
| `tts.providers.plivo.pace`     | number | Speaking speed from `0.7` to `1.2`. Default `1.0`.                                                               |

## Output formats

| Target     | Format                         |
| ---------- | ------------------------------ |
| Audio file | WAV, 16-bit PCM, 24 kHz        |
| Voice note | MP3, 44.1 kHz (no Opus output) |
| Telephony  | Raw μ-law, 8 kHz               |

[Voice Call](/plugins/voice-call) can play this telephony audio without resampling on Twilio calls with `streaming.enabled`. Calls carried by Plivo do not use it: they speak through Plivo's own `<Speak>` voices, or through the realtime provider's voice when `realtime.enabled` is set.

## Directives

Switch voice for one reply with a directive token: `voice`, `voice_id`, `voiceid`, `plivo_voice` or `plivovoice`.
