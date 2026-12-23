---
summary: "Use Xiaomi MiMo pay-as-you-go and Token Plan models with OpenClaw"
read_when:
  - You want Xiaomi MiMo models in OpenClaw
  - You need Xiaomi MiMo auth or Token Plan setup
title: "Xiaomi MiMo"
---

Xiaomi MiMo is the API platform for **MiMo** models. The official external
`xiaomi` plugin registers two OpenAI-compatible text providers plus a speech
(TTS) provider. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Xiaomi-specific values are below.

| Property         | Value                                                                                                                                              |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider ids     | `xiaomi` (pay-as-you-go, `sk-...` keys), `xiaomi-token-plan` (Token Plan, `tp-...` keys)                                                           |
| Package          | `@openclaw/xiaomi-provider`                                                                                                                        |
| Auth env vars    | `XIAOMI_API_KEY`, `XIAOMI_TOKEN_PLAN_API_KEY`                                                                                                      |
| Onboarding flags | `--auth-choice xiaomi-api-key`, `--auth-choice xiaomi-token-plan-cn`, `--auth-choice xiaomi-token-plan-sgp`, `--auth-choice xiaomi-token-plan-ams` |
| Direct CLI flags | `--xiaomi-api-key <key>`, `--xiaomi-token-plan-api-key <key>`                                                                                      |
| API              | OpenAI-compatible chat completions (`openai-completions`)                                                                                          |
| Speech contract  | `speechProviders: ["xiaomi"]`                                                                                                                      |
| Base URLs        | Pay-as-you-go: `https://api.xiaomimimo.com/v1`; Token Plan: `token-plan-{cn,sgp,ams}.xiaomimimo.com/v1`                                            |
| Default models   | `xiaomi/mimo-v2.6-pro`, `xiaomi-token-plan/mimo-v2.6-pro`                                                                                          |
| TTS default      | `mimo-v2.5-tts`, voice `mimo_default`; voicedesign model `mimo-v2.5-tts-voicedesign`                                                               |

Create a pay-as-you-go key in the
[Xiaomi MiMo console](https://platform.xiaomimimo.com/#/console/api-keys), or
open your Token Plan subscription page and copy the regional OpenAI-compatible
base URL plus the matching `tp-...` key. Onboarding validates the key shape and
warns when a `tp-...` key is entered into the pay-as-you-go path, or an
`sk-...` key into the Token Plan path.

The `xiaomi` provider is auto-enabled when `XIAOMI_API_KEY` is set or an auth
profile exists.

## Pay-as-you-go catalog

| Model ref                         | Input       | Context   | Max output | Reasoning | Notes                  |
| --------------------------------- | ----------- | --------- | ---------- | --------- | ---------------------- |
| `xiaomi/mimo-v2.6-pro`            | text, image | 1,048,576 | 131,072    | Yes       | Default flagship       |
| `xiaomi/mimo-v2.6-flash`          | text, image | 1,048,576 | 131,072    | Yes       | Efficient model        |
| `xiaomi/mimo-v2.6-pro-ultraspeed` | text, image | 1,048,576 | 131,072    | Yes       | Up to 20x output speed |
| `xiaomi/mimo-v2.5`                | text, image | 1,048,576 | 131,072    | Yes       | Previous generation    |
| `xiaomi/mimo-v2.5-pro`            | text        | 1,048,576 | 131,072    | Yes       | Previous generation    |

Pricing and compat flags come from the plugin manifest; leave `cost` and
`compat` out of your config to avoid diverging from runtime behavior.

## Token Plan

Choose the auth choice that matches the regional base URL shown in Xiaomi's
subscription UI:

| Auth choice             | Base URL                                   |
| ----------------------- | ------------------------------------------ |
| `xiaomi-token-plan-cn`  | `https://token-plan-cn.xiaomimimo.com/v1`  |
| `xiaomi-token-plan-sgp` | `https://token-plan-sgp.xiaomimimo.com/v1` |
| `xiaomi-token-plan-ams` | `https://token-plan-ams.xiaomimimo.com/v1` |

| Model ref                           | Input       | Context   | Max output | Reasoning | Notes               |
| ----------------------------------- | ----------- | --------- | ---------- | --------- | ------------------- |
| `xiaomi-token-plan/mimo-v2.6-pro`   | text, image | 1,048,576 | 131,072    | Yes       | Default model       |
| `xiaomi-token-plan/mimo-v2.6-flash` | text, image | 1,048,576 | 131,072    | Yes       | Efficient model     |
| `xiaomi-token-plan/mimo-v2.5-pro`   | text        | 1,048,576 | 131,072    | Yes       | Previous generation |
| `xiaomi-token-plan/mimo-v2.5`       | text, image | 1,048,576 | 131,072    | Yes       | Previous generation |

`xiaomi-token-plan` needs a regional base URL and is not offered without one.
Use a Token Plan onboarding choice, or set `baseUrl` in an explicit
`models.providers.xiaomi-token-plan` block:

```json5
{
  models: {
    mode: "merge",
    providers: {
      "xiaomi-token-plan": {
        baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
        api: "openai-completions",
        apiKey: "XIAOMI_TOKEN_PLAN_API_KEY",
      },
    },
  },
}
```

Token Plan setup saves connection settings and aliases without copying
generated catalog rows into your config. Explicit `models.mode: "replace"`
keeps catalog seeding enabled; custom model rows stay intact. Token Plan
charges against a fixed subscription's Credits, so its catalog rows use zero
USD cost.

If Token Plan models do not appear, confirm the onboarding region matches the
subscription page base URL and that the key starts with `tp-`.

## Reasoning models

For MiMo V2.5 and V2.6 text models, use [`/think`](/tools/thinking) to choose
an effort. The default is `high`.

By default, OpenClaw sends MiMo the same `high` hint for `minimal`, `low`,
`medium`, and `high`. For `xhigh` and `max`, OpenClaw sends `max`.
Switching models keeps your saved effort.

If your account allows neither hint, OpenClaw still asks MiMo to reason.
Send `/think off` to disable that mode.

## Text-to-speech

The `xiaomi` plugin also registers Xiaomi MiMo as a speech provider for `tts`.
It calls Xiaomi's chat-completions TTS contract with the text as an `assistant`
message and optional style guidance as a `user` message.

| Property | Value                                    |
| -------- | ---------------------------------------- |
| TTS id   | `xiaomi` (`mimo` alias)                  |
| Auth     | `XIAOMI_API_KEY`                         |
| API      | `POST /v1/chat/completions` with `audio` |
| Default  | `mimo-v2.5-tts`, voice `mimo_default`    |
| Output   | MP3 by default; WAV when configured      |

```json5
{
  tts: {
    auto: "always",
    provider: "xiaomi",
    providers: {
      xiaomi: {
        apiKey: "${XIAOMI_API_KEY}",
        model: "mimo-v2.5-tts",
        speakerVoice: "mimo_default",
        format: "mp3",
        style: "Bright, natural, conversational tone.",
      },
    },
  },
}
```

Built-in voices: `mimo_default`, `default_zh`, `default_en`, `Mia`, `Chloe`,
`Milo`, `Dean`. The preset-voice model `mimo-v2.5-tts` uses `audio.voice`, so
OpenClaw sends `speakerVoice` for that model.

The voicedesign model `mimo-v2.5-tts-voicedesign` generates the voice from a
natural-language style prompt instead of a preset voice id. Set `style` to the
voice description; OpenClaw sends it as the `user` message, sends the spoken
text as the `assistant` message, and omits `audio.voice` for this model.

```json5
{
  tts: {
    provider: "xiaomi",
    providers: {
      xiaomi: {
        model: "mimo-v2.5-tts-voicedesign",
        format: "wav",
        style: "Warm, natural female voice with clear pronunciation.",
      },
    },
  },
}
```

For channels that request a voice-note synthesis target (Discord, Feishu,
Matrix, Telegram, and WhatsApp), OpenClaw transcodes Xiaomi output to 48kHz
mono Opus with `ffmpeg` before delivery.
