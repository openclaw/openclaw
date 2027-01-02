---
summary: "Volcano Engine setup (Doubao models, coding endpoints, and Seed Speech TTS)"
title: "Volcengine (Doubao)"
read_when:
  - You want to use Volcano Engine or Doubao models with OpenClaw
  - You need the Volcengine API key setup
  - You want to use Volcengine Speech text-to-speech
---

The official Volcengine plugin gives access to Doubao and third-party models on
Volcano Engine, with separate endpoints for general and coding work. It also
provides text-to-speech. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Volcengine-specific values are below.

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

One API key configures both providers. Onboarding sets
`volcengine-plan/ark-code-latest` as the default model.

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

The catalog is static; OpenClaw does not discover other models.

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

| Field under `tts.providers.volcengine` | Environment variable                                     | Notes                                                                         |
| -------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `apiKey`                               | `VOLCENGINE_TTS_API_KEY`, `BYTEPLUS_SEED_SPEECH_API_KEY` | Seed Speech API key                                                           |
| `voice`                                | `VOLCENGINE_TTS_VOICE`                                   |                                                                               |
| `speedRatio`                           |                                                          | 0.2-3.0                                                                       |
| `emotion`                              |                                                          | Also `!emotion=<value>` inline, when voice-setting overrides are allowed      |
| `resourceId`                           | `VOLCENGINE_TTS_RESOURCE_ID`                             | Default `seed-tts-1.0`. Use `seed-tts-2.0` if your project has TTS 2.0 access |
| `appKey`                               | `VOLCENGINE_TTS_APP_KEY`                                 |                                                                               |
| `baseUrl`                              | `VOLCENGINE_TTS_BASE_URL`                                |                                                                               |
| `cluster`                              | `VOLCENGINE_TTS_CLUSTER`                                 | Legacy AppID/token auth                                                       |

A config field takes precedence over its environment variable.

`bytedance` and `doubao` also work as provider names. Voice notes use `ogg_opus`;
other audio attachments use `mp3`.

Legacy AppID/token auth works for older Speech Console
applications. Set `appId` and `token` under `tts.providers.volcengine`, or:

```bash
export VOLCENGINE_TTS_APPID="speech_app_id"
export VOLCENGINE_TTS_TOKEN="speech_access_token"
export VOLCENGINE_TTS_CLUSTER="volcano_tts"
```

On a managed Gateway, make every model and TTS variable visible to the service
process. See [Environment variables](/help/environment).
