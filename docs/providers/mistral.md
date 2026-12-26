---
summary: "Use Mistral models and Voxtral transcription with OpenClaw"
read_when:
  - You want to use Mistral models in OpenClaw
  - You want Voxtral realtime transcription for Voice Call
  - You need Mistral API key onboarding and model refs
title: "Mistral"
---

The external `mistral` plugin provides chat models, audio transcription (Voxtral),
realtime speech-to-text for Voice Call, and memory embeddings.

| Property         | Value                                       |
| ---------------- | ------------------------------------------- |
| Provider id      | `mistral`                                   |
| Package          | `@openclaw/mistral-provider`                |
| Auth env var     | `MISTRAL_API_KEY` (Bearer header)           |
| Onboarding flag  | `--auth-choice mistral-api-key`             |
| Direct CLI flag  | `--mistral-api-key <key>`                   |
| API              | OpenAI-compatible (`openai-completions`)    |
| Base URL         | `https://api.mistral.ai/v1`                 |
| Default model    | `mistral/mistral-large-latest`              |
| Embedding model  | `mistral-embed`                             |
| Voxtral batch    | `voxtral-mini-latest` (audio transcription) |
| Voxtral realtime | `voxtral-mini-transcribe-realtime-2602`     |

Follow [OpenAI-compatible providers](/providers/openai-compatible) for install,
auth, and config. Create an API key in the
[Mistral Console](https://console.mistral.ai/). Change
`models.providers.mistral.baseUrl` only if you need a regional endpoint.

## Built-in LLM catalog

The tables show models with built-in metadata. After you sign in, the picker lists
the models your API key can access, so it can show more or fewer.

Refresh and list your account's models:

```bash
openclaw models list --refresh --provider mistral
```

| Model ref                      | Input       | Context   | OpenClaw output cap | Notes                                 |
| ------------------------------ | ----------- | --------- | ------------------- | ------------------------------------- |
| `mistral/mistral-5-flash`      | text, image | 1,048,576 | 16,384              | Also `mistral-5-0-flash`              |
| `mistral/mistral-5-nano`       | text, image | 1,048,576 | 16,384              | Also `mistral-5-0-nano`               |
| `mistral/mistral-large-latest` | text, image | 1,048,576 | 16,384              | Default; Mistral Large 4              |
| `mistral/mistral-large-4`      | text, image | 1,048,576 | 16,384              | Mistral Large 4                       |
| `mistral/mistral-large-4-0`    | text, image | 1,048,576 | 16,384              | Mistral Large 4.0                     |
| `mistral/mistral-small-latest` | text, image | 262,144   | 16,384              | Mistral Small 4 latest                |
| `mistral/mistral-small-2603`   | text, image | 262,144   | 16,384              | Mistral Small 4 pinned                |
| `mistral/mistral-medium-3-5`   | text, image | 262,144   | 8,192               | Deprecated; retires April 30, 2027    |
| `mistral/codestral-latest`     | text        | 128,000   | 4,096               | Deprecated; retires December 31, 2026 |
| `mistral/ministral-3b-latest`  | text, image | 131,072   | 16,384              | Ministral 3 3B (latest)               |
| `mistral/ministral-3b-2512`    | text, image | 131,072   | 16,384              | Ministral 3 3B (2512)                 |
| `mistral/ministral-8b-latest`  | text, image | 262,144   | 16,384              | Ministral 3 8B (latest)               |
| `mistral/ministral-8b-2512`    | text, image | 262,144   | 16,384              | Ministral 3 8B (2512)                 |
| `mistral/ministral-14b-latest` | text, image | 262,144   | 16,384              | Ministral 3 14B (latest)              |
| `mistral/ministral-14b-2512`   | text, image | 262,144   | 16,384              | Ministral 3 14B (2512)                |

Mistral also hosts these third-party models. They use your Mistral API key and
[Mistral's prices](https://docs.mistral.ai/inference/pricing).

| Model ref                          | Input       | Context   | OpenClaw output cap | Notes                                    |
| ---------------------------------- | ----------- | --------- | ------------------- | ---------------------------------------- |
| `mistral/zai-glm-5-4`              | text, image | 1,048,576 | 16,384              | Z.ai GLM 5.4                             |
| `mistral/zai-glm-5-3`              | text        | 1,048,576 | 16,384              | Z.ai GLM 5.3                             |
| `mistral/zai-glm-5`                | text        | 1,048,576 | 16,384              | Z.ai GLM 5.3 alias                       |
| `mistral/zai-glm-latest`           | text        | 1,048,576 | 16,384              | Z.ai GLM 5.3 latest alias                |
| `mistral/glm-5-latest`             | text        | 1,048,576 | 16,384              | Z.ai GLM 5.3 if listed by your account   |
| `mistral/glm-5-latest-short`       | text        | 1,048,576 | 16,384              | Z.ai GLM 5.3 if listed by your account   |
| `mistral/zai-glm-5-3-flash`        | text, image | 1,048,576 | 16,384              | Z.ai GLM 5.3 Flash                       |
| `mistral/deepseek-v4-1-flash-1017` | text, image | 1,048,576 | 16,384              | DeepSeek V4.1 Flash 1017; public preview |

[Mistral](https://docs.mistral.ai/models) has retired Medium 3.1 (`mistral-medium-2508`)
and Devstral 2 (`devstral-medium-latest`). Switch existing chat configurations to
`mistral/mistral-large-latest`.

Smoke-test a model without starting the Gateway:

```bash
openclaw infer model run --local \
  --model mistral/mistral-large-latest \
  --prompt "Reply with exactly: mistral-ok" \
  --json
```

## Audio transcription (Voxtral)

Mistral schedules both Voxtral defaults below for retirement on April 30, 2027.
See the [Voxtral 3 migration guide](https://docs.mistral.ai/studio/audio/migrate-from-voxtral-2) for changes to realtime sessions.

Voxtral transcribes audio through [media understanding](/nodes/media-understanding):

```json5
{
  tools: {
    media: {
      models: [{ provider: "mistral", model: "voxtral-mini-latest", capabilities: ["audio"] }],
      audio: {
        enabled: true,
      },
    },
  },
}
```

## Control UI dictation

To use Voxtral Realtime 3 for live text in the composer, configure a Mistral API
key, then set:

```json5
{
  talk: { transcription: { provider: "mistral" } },
  agents: { defaults: { voiceModel: "mistral/voxtral-mini-transcribe-realtime-3-0" } },
}
```

Without `voiceModel`, dictation uses `voxtral-mini-transcribe-realtime-2602`. It
does not require Voice Call.

## Voice Call streaming STT

Voxtral Realtime can transcribe calls for Voice Call:

| Setting      | Config path                                                            | Default                                                              |
| ------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------- |
| API key      | `plugins.entries.voice-call.config.streaming.providers.mistral.apiKey` | Falls back to `MISTRAL_API_KEY`, then a saved `mistral` auth profile |
| Model        | `...mistral.model`                                                     | `voxtral-mini-transcribe-realtime-2602`                              |
| Encoding     | `...mistral.encoding`                                                  | `pcm_mulaw`                                                          |
| Sample rate  | `...mistral.sampleRate`                                                | `8000`                                                               |
| Target delay | `...mistral.targetStreamingDelayMs`                                    | `800`                                                                |

OpenClaw uses the saved auth profile only when you name Mistral, as in
`streaming.provider: "mistral"`.

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        config: {
          streaming: {
            enabled: true,
            provider: "mistral",
            providers: {
              mistral: {
                apiKey: "${MISTRAL_API_KEY}",
                targetStreamingDelayMs: 800,
              },
            },
          },
        },
      },
    },
  },
}
```

The defaults match Twilio audio. Use `encoding: "pcm_s16le"` and a matching
`sampleRate` only if your upstream stream is raw PCM.

## Advanced configuration

<AccordionGroup>
  <Accordion title="Adjustable reasoning">
    | Model                                 | Thinking levels                       | Default |
    | ------------------------------------- | ------------------------------------- | ------- |
    | Mistral 5 Flash and Nano              | `low`, `high`, `max`                  | `high`  |
    | Mistral Large 4                       | `low`, `medium`, `high`               | `high`  |
    | GLM 5.3, GLM 5.3 Flash, and GLM 5.4   | `low`, `high`, `max`                  | `high`  |
    | DeepSeek V4.1 Flash 1017              | `off`, `low`, `high`, `xhigh`, `max`  | `high`  |
    | Mistral Small 4 and Medium 3.5        | `off` or `high`; `minimal` counts as `off` | `off` |

    Models without `off` always reason. Mistral 5 Flash and Nano ignore `temperature`.

    <Warning>
    Do not combine Medium 3.5 reasoning with `temperature: 0`. Mistral can reject the request with a 400 error. Leave temperature unset, or turn thinking off.
    </Warning>

    To use medium effort on Large 4:

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "mistral/mistral-large-latest" },
          models: {
            "mistral/mistral-large-latest": {
              params: { thinking: "medium" },
            },
          },
        },
      },
    }
    ```

    To change what a level sends, set `compat.reasoningEffortMap` on that model in
    `openclaw.json`. For example, `{"low": "none"}` sends `none` for **low** on
    `mistral-small-latest`. Levels you leave out keep the built-in effort.

    For models without built-in metadata, set one of these on the model entry:

    | Key | Effect |
    | --- | --- |
    | `compat.supportsReasoningEffort: true` | Sends the selected level unchanged. `false` never sends an effort. |
    | `compat.supportedReasoningEfforts` | Lists the efforts the model accepts. Other levels use the nearest one. |
    | `compat.reasoningEffortMap` or `thinkingLevelMap` | Maps each thinking level to an effort. |

    Without any of these, OpenClaw sends no `reasoning_effort`.

  </Accordion>

  <Accordion title="Memory embeddings">
    Mistral can serve memory embeddings via `/v1/embeddings` (default model: `mistral-embed`):

    ```json5
    {
      memory: {
        search: { provider: "mistral" },
      },
    }
    ```

  </Accordion>

</AccordionGroup>
