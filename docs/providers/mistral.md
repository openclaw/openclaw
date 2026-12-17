---
summary: "Use Mistral models and Voxtral transcription with OpenClaw"
read_when:
  - You want to use Mistral models in OpenClaw
  - You want Voxtral realtime transcription for Voice Call
  - You need Mistral API key onboarding and model refs
title: "Mistral"
---

The official external `mistral` plugin registers four contracts: chat completions,
media understanding (Voxtral batch transcription), realtime STT for Voice Call
(Voxtral Realtime), and memory embeddings (`mistral-embed`).

| Property         | Value                                       |
| ---------------- | ------------------------------------------- |
| Provider id      | `mistral`                                   |
| Plugin           | `@openclaw/mistral-provider`                |
| Auth env var     | `MISTRAL_API_KEY`                           |
| Onboarding flag  | `--auth-choice mistral-api-key`             |
| Direct CLI flag  | `--mistral-api-key <key>`                   |
| API              | OpenAI-compatible (`openai-completions`)    |
| Base URL         | `https://api.mistral.ai/v1`                 |
| Default model    | `mistral/mistral-large-latest`              |
| Embedding model  | `mistral-embed`                             |
| Voxtral batch    | `voxtral-mini-latest` (audio transcription) |
| Voxtral realtime | `voxtral-mini-transcribe-realtime-2602`     |

## Getting started

<Steps>
  <Step title="Install the plugin">
    ```bash
    openclaw plugins install @openclaw/mistral-provider
    ```

    Installation applies to a running Gateway automatically; otherwise it takes effect
    on the next startup. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

  </Step>
  <Step title="Get your API key">
    Create an API key in the [Mistral Console](https://console.mistral.ai/).
  </Step>
  <Step title="Run onboarding">
    ```bash
    openclaw onboard --auth-choice mistral-api-key
    ```

    Or pass the key directly:

    ```bash
    openclaw onboard --mistral-api-key "$MISTRAL_API_KEY"
    ```

  </Step>
  <Step title="Set a default model">
    ```json5
    {
      env: { vars: { MISTRAL_API_KEY: "sk-..." } },
      agents: { defaults: { model: { primary: "mistral/mistral-large-latest" } } },
    }
    ```
  </Step>
  <Step title="Verify the model is available">
    ```bash
    openclaw models list --provider mistral
    ```
  </Step>
</Steps>

## Built-in LLM catalog

These tables show the models the plugin ships metadata for, not every model you can use.
After you sign in, OpenClaw asks Mistral which models your API key can access.
Your picker can include additional models or omit models that your key cannot access.
Use the `mistral/` prefix for models served by Mistral, even if another company built them.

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

Mistral also hosts these third-party models. Use your Mistral API key and
[Mistral's prices](https://docs.mistral.ai/inference/pricing) for these routes.

| Model ref                          | Input       | Context   | OpenClaw output cap | Notes                                    |
| ---------------------------------- | ----------- | --------- | ------------------- | ---------------------------------------- |
| `mistral/zai-glm-5-4`              | text, image | 1,048,576 | 16,384              | Z.ai GLM 5.4                             |
| `mistral/zai-glm-5-3`              | text        | 1,048,576 | 16,384              | Z.ai GLM 5.3                             |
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

Use Voxtral for batch audio transcription through the media understanding pipeline:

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

<Tip>
The media transcription path uses `/v1/audio/transcriptions`. The default audio model for Mistral is `voxtral-mini-latest`.
</Tip>

## Control UI dictation

To use Voxtral Realtime 3 for live text in the composer, configure a Mistral API key
through a saved auth profile or `MISTRAL_API_KEY`, then set:

```json5
{
  talk: { transcription: { provider: "mistral" } },
  agents: { defaults: { voiceModel: "mistral/voxtral-mini-transcribe-realtime-3-0" } },
}
```

Without a model preference or override, Mistral streaming still uses
`voxtral-mini-transcribe-realtime-2602`. Dictation does not require Voice Call.

## Voice Call streaming STT

The `mistral` plugin registers Voxtral Realtime as a Voice Call streaming STT provider.

| Setting      | Config path                                                            | Default                                                              |
| ------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------- |
| API key      | `plugins.entries.voice-call.config.streaming.providers.mistral.apiKey` | Falls back to `MISTRAL_API_KEY`, then a saved `mistral` auth profile |
| Model        | `...mistral.model`                                                     | `voxtral-mini-transcribe-realtime-2602`                              |
| Encoding     | `...mistral.encoding`                                                  | `pcm_mulaw`                                                          |
| Sample rate  | `...mistral.sampleRate`                                                | `8000`                                                               |
| Target delay | `...mistral.targetStreamingDelayMs`                                    | `800`                                                                |

The saved auth profile is used only when Mistral is the named provider, for example
`streaming.provider: "mistral"`. Automatic selection counts only the config and
environment keys.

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

<Note>
OpenClaw defaults Mistral realtime STT to `pcm_mulaw` at 8 kHz so Voice Call can forward Twilio media frames directly. Use `encoding: "pcm_s16le"` and a matching `sampleRate` only if your upstream stream is already raw PCM.
</Note>

## Advanced configuration

<AccordionGroup>
  <Accordion title="Adjustable reasoning">
    Mistral 5 Flash and Nano always reason. Choose **low**, **high** (default), or
    **max**. OpenClaw omits `temperature` because Mistral controls it through
    `reasoning_effort`, including for automatic session titles.

    [Mistral Large 4](https://docs.mistral.ai/inference/conversations/reasoning#mistral-large-4-reasoning-effort)
    always reasons. Choose **low**, **medium**, or **high** (default). OpenClaw sends
    the selected value as `reasoning_effort`. Use **low** to minimize reasoning;
    Large 4 does not accept `none`.

    For [GLM 5.3, GLM 5.3 Flash, and GLM 5.4](https://docs.mistral.ai/inference/conversations/reasoning),
    choose **low**, **high** (OpenClaw default), or **max**. These models do not accept `none`.

    For DeepSeek V4.1 Flash 1017, choose **off**, **low**, **high** (OpenClaw default),
    **xhigh**, or **max**. OpenClaw sends `none` for **off**.

    Update the Mistral plugin to use the new controls. A catalog refresh alone is not enough.

    Mistral Small 4 and Medium 3.5 default to **off**. For these models, OpenClaw
    sends `none` for **off** or **minimal** and `high` for all other thinking levels.

    <Warning>
    Avoid combining Medium 3.5 reasoning mode with `temperature: 0`. The Mistral HTTP API has been reported to reject `reasoning_effort="high"` plus `temperature: 0` with a 400 response. Leave temperature unset, or turn thinking off/minimal so OpenClaw sends `reasoning_effort: "none"` before you set a low temperature.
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

    Other Mistral reasoning models, such as a model your account lists that this plugin
    does not ship metadata for, use the effort metadata on their model row:
    `compat.reasoningEffortMap`, `thinkingLevelMap`, or `compat.supportedReasoningEfforts`.
    A reasoning model whose row declares none of these sends no `reasoning_effort`.
    Set `compat.supportsReasoningEffort: true` on that model to send the selected level unchanged.

    To override an effort, set `compat.reasoningEffortMap` on that model in
    `openclaw.json`. For example, `{"low": "none"}` sends `none` for **low** on
    `mistral-small-latest`. On a model this
    plugin ships, a partial map changes only the levels it lists; other levels keep the
    shipped effort. For example, after upgrading, a DeepSeek V4.1 Flash map containing only
    `{"off": "none"}` still sends `none` for **off**, but the model defaults to **high**.
    Use `/think off` for the session or set
    `agents.defaults.models["mistral/deepseek-v4-1-flash-1017"].params.thinking` to `"off"` for this model.

    If you also list `compat.supportedReasoningEfforts`, the transport uses that list to clamp unmapped levels. Otherwise, on unbundled models, a level the map leaves out uses the effort of the next
    level up that the map lists (for **xhigh** and **max**, the next level down first). If the
    map lists no level above **off** and there is no accepted effort list, OpenClaw runs that model with thinking off. Set `compat.supportsReasoningEffort: false` to send no effort parameter
    for that model at all.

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

  <Accordion title="Auth and base URL">
    - Mistral auth uses `MISTRAL_API_KEY` (Bearer header).
    - Provider base URL defaults to `https://api.mistral.ai/v1` and accepts the standard OpenAI-compatible chat-completions request shape.
    - Onboarding default model is `mistral/mistral-large-latest`.
    - Override the base URL under `models.providers.mistral.baseUrl` only when Mistral explicitly publishes a regional endpoint you need.

  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="Media understanding" href="/nodes/media-understanding" icon="microphone">
    Audio transcription setup and provider selection.
  </Card>
</CardGroup>
