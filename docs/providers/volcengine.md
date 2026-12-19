---
summary: "Volcano Engine setup (Doubao models, coding endpoints, and Seed Speech TTS)"
title: "Volcengine (Doubao)"
read_when:
  - You want to use Volcano Engine or Doubao models with OpenClaw
  - You need the Volcengine API key setup
  - You want to use Volcengine Speech text-to-speech
---

The Volcengine provider gives access to Doubao models and third-party models
hosted on Volcano Engine, with separate endpoints for general and coding
workloads. The same official plugin also registers Volcengine Speech as a TTS
provider. Follow [OpenAI-compatible providers](/providers/openai-compatible)
for install, auth, and config; Volcengine-specific values are below.

| Property        | Value                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------ |
| Provider ids    | `volcengine` (general + TTS), `volcengine-plan` (coding)                                         |
| Package         | `@openclaw/volcengine-provider`                                                                  |
| Model auth      | `VOLCANO_ENGINE_API_KEY`                                                                         |
| TTS auth        | `VOLCENGINE_TTS_API_KEY` or `BYTEPLUS_SEED_SPEECH_API_KEY`                                       |
| Onboarding flag | `--auth-choice volcengine-api-key`                                                               |
| Direct CLI flag | `--volcengine-api-key <key>`                                                                     |
| API             | OpenAI-compatible (`openai-completions`) models, BytePlus Seed Speech TTS                        |
| Base URLs       | `ark.cn-beijing.volces.com/api/v3` (general), `ark.cn-beijing.volces.com/api/coding/v3` (coding) |
| Default model   | `volcengine-plan/ark-code-latest`                                                                |

One API key configures both providers. Onboarding registers both, sets
`volcengine-plan/ark-code-latest` as the default model, and the coding
provider's model picker reuses the general provider's auth (`volcengine-plan`
is an auth alias of `volcengine`). During onboarding or configure model
selection, the picker prefers `volcengine/*` and `volcengine-plan/*` rows; if
those are not loaded yet, it falls back to the unfiltered catalog.

## Built-in catalog

| Model ref                                 | Name                  | Input              | Context   |
| ----------------------------------------- | --------------------- | ------------------ | --------- |
| `volcengine/doubao-seed-evolving`         | Doubao Seed Evolving  | text, image, video | 1,024,000 |
| `volcengine/doubao-seed-2-1-pro-260628`   | Doubao Seed 2.1 Pro   | text, image, video | 256,000   |
| `volcengine/doubao-seed-2-1-turbo-260628` | Doubao Seed 2.1 Turbo | text, image, video | 256,000   |
| `volcengine/glm-5-2-260617`               | GLM 5.2               | text               | 1,024,000 |
| `volcengine/deepseek-v4-pro-260425`       | DeepSeek V4 Pro       | text               | 1,024,000 |
| `volcengine/deepseek-v4-flash-260425`     | DeepSeek V4 Flash     | text               | 1,024,000 |
| `volcengine-plan/ark-code-latest`         | Ark Coding Plan       | text               | 256,000   |
| `volcengine-plan/doubao-seed-2.1-turbo`   | Doubao Seed 2.1 Turbo | text, image, video | 256,000   |
| `volcengine-plan/glm-5.2`                 | GLM 5.2               | text               | 1,024,000 |
| `volcengine-plan/deepseek-v4-pro`         | DeepSeek V4 Pro       | text               | 1,024,000 |
| `volcengine-plan/deepseek-v4-flash`       | DeepSeek V4 Flash     | text               | 1,024,000 |

Both catalogs are static (no `/models` discovery call) and support streamed
usage accounting. Tool schemas for both providers drop `minLength`,
`maxLength`, `minItems`, `maxItems`, `minContains`, and `maxContains`, because
the Volcengine tool-call API rejects them.

A custom `openai-responses` model on an Ark host (`ark.*.volces.com` or `ark.*.bytepluses.com`) replays tool calls and reasoning items with `status: "completed"` when they have none, which Ark requires. Other custom Responses hosts still have replayed `status` stripped.

## Text-to-speech

Volcengine TTS uses the BytePlus Seed Speech HTTP API
(`voice.ap-southeast-1.bytepluses.com`) and needs its own key. In the BytePlus
console, open Seed Speech > Settings > API Keys, copy the API key, then set:

```bash
export VOLCENGINE_TTS_API_KEY="<seed-speech-api-key>"
export VOLCENGINE_TTS_RESOURCE_ID="seed-tts-1.0"
```

<Warning>
`VOLCANO_ENGINE_API_KEY` is for the ModelArk/Doubao model endpoints and is not
a Seed Speech API key. TTS needs a Seed Speech API key from the BytePlus Speech
Console, or a legacy Speech Console AppID/token pair.
</Warning>

```json5
{
  tts: {
    auto: "always",
    provider: "volcengine",
    providers: {
      volcengine: {
        apiKey: "${VOLCENGINE_TTS_API_KEY}",
        voice: "en_female_anna_mars_bigtts",
        speedRatio: 1.0,
      },
    },
  },
}
```

Fields under `tts.providers.volcengine`: `apiKey`, `voice`, `speedRatio`
(0.2-3.0), `emotion`, `cluster`, `resourceId`, `appKey`, and `baseUrl`.
`!emotion=<value>` also works as an inline voice directive when voice-setting
overrides are allowed. Provider aliases `bytedance` and `doubao` resolve to
this speech provider. Voice-note targets get provider-native `ogg_opus`; normal
audio attachments get `mp3`.

The default resource id is `seed-tts-1.0`, which BytePlus grants to new Seed
Speech API keys. If your project has TTS 2.0 entitlement, set
`VOLCENGINE_TTS_RESOURCE_ID=seed-tts-2.0`.

Legacy AppID/token auth works for older Speech Console applications:

```bash
export VOLCENGINE_TTS_APPID="speech_app_id"
export VOLCENGINE_TTS_TOKEN="speech_access_token"
export VOLCENGINE_TTS_CLUSTER="volcano_tts"
```

`VOLCENGINE_TTS_VOICE`, `VOLCENGINE_TTS_APP_KEY`, and `VOLCENGINE_TTS_BASE_URL`
override the matching `tts.providers.volcengine` fields when set. On a managed
Gateway, make every model and TTS env var visible to the service process (see
[Environment variables](/help/environment)).
