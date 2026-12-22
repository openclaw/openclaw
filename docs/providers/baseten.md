---
summary: "Baseten setup for DeepSeek V4.1 Flash and hosted Model APIs"
title: "Baseten"
read_when:
  - You want image input and reasoning through Baseten Model APIs
  - You want one OpenAI-compatible API for Baseten's hosted models
---

[Baseten Model APIs](https://docs.baseten.co/inference/model-apis/overview)
provide hosted, OpenAI-compatible access to frontier models. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Baseten-specific values are below.

| Property        | Value                                                                     |
| --------------- | ------------------------------------------------------------------------- |
| Provider id     | `baseten`                                                                 |
| Package         | `@openclaw/baseten-provider`                                              |
| Auth env var    | `BASETEN_API_KEY` ([get a key](https://app.baseten.co/settings/api_keys)) |
| Onboarding flag | `--auth-choice baseten-api-key`                                           |
| Direct CLI flag | `--baseten-api-key <key>`                                                 |
| API             | OpenAI-compatible (`openai-completions`)                                  |
| Base URL        | `https://inference.baseten.co/v1`                                         |
| Default model   | `baseten/deepseek-ai/DeepSeek-V4.1-Flash`                                 |

Baseten's Basic plan has no monthly platform fee; Model API calls are
usage-priced ([pricing](https://www.baseten.co/pricing)). Onboarding saves the
connection without copying the catalog into config. Existing model rows,
aliases, an explicit primary model, and the saved primary on reconnect stay
unchanged. With `models.mode: "replace"`, onboarding also adds the bundled
catalog, because that mode disables implicit discovery.

## Models

With usable auth, the plugin calls `GET /v1/models` and lists every model
enabled for your account, refreshing ids, context and output limits, and input,
cached-input, and output pricing. Without auth it uses this bundled fallback:

| Model ref                                          | Input       | Context | Max output |
| -------------------------------------------------- | ----------- | ------: | ---------: |
| `baseten/deepseek-ai/DeepSeek-V4-Pro-0813`         | text        |  1.048M |       262k |
| `baseten/deepseek-ai/DeepSeek-V4.1-Flash`          | text, image |  1.048M |       262k |
| `baseten/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B` | text        |    202k |       202k |
| `baseten/openai/gpt-oss-120b`                      | text        |    128k |       128k |
| `baseten/zai-org/GLM-5.2`                          | text, image |  1.048M |       262k |
| `baseten/zai-org/GLM-5.2-Fast`                     | text, image |  1.048M |       262k |

All bundled models support tool calling and reasoning. Explicit selections
(such as `baseten/thinkingmachines/inkling`) are not redirected when a model
leaves the catalog; list the catalog and choose a replacement. Retired fallback
rows do not delete rows you wrote in config.

## Reasoning

- DeepSeek V4.1 Flash (the default; 1,048,576-token context, 262,144 output
  tokens, text and image input, tools): levels `off`, `low`, `high`, `max`,
  native default `high`. `off` sends `reasoning_effort: "none"`. Switch a
  session with `/model baseten/deepseek-ai/DeepSeek-V4.1-Flash -s`.
- Other models with native `reasoning_effort` get mapped OpenClaw levels.
- GLM and Nemotron default to thinking off and use
  `chat_template_args.enable_thinking`. Nemotron is binary off/on; the bundled
  GLM 5.2 rows expose `off`, `high`, and `max`. GLM scalar effort and image
  input need discovery to advertise them; sparse live GLM rows omit them.
- DeepSeek V4 Pro 0813 (and explicitly configured older Pro refs) keep replayed
  reasoning metadata while thinking is on and drop it for explicit `off`. The
  current Pro endpoint gets the required thinking envelope when scalar effort is
  sent. V4.1 Flash and V4 Pro 0813 keep these controls even when live rows omit
  the feature flags.

The same controls apply to agent turns and standalone completions. See
[Baseten reasoning controls](https://docs.baseten.co/inference/model-apis/reasoning)
and [Thinking modes](/tools/thinking).

## Decision models

Base Labs' joey-1 (2B), elephant-1 (9B), and mammoth-1 (27B) run through
Baseten's native [System One API](https://docs.baseten.co/reference/inference-api/system-one)
(`POST /v1/systemone`, not chat completions). They reuse your Baseten key. Pick
one in the **Decision** picker or set the separate role; your primary chat model
is unchanged:

```json5
{
  agents: {
    defaults: {
      decisionModel: "baseten/decision-models/baseten-joey-2b-latest",
    },
  },
}
```

| Model           | Decision model reference                             |
| --------------- | ---------------------------------------------------- |
| joey-1 (2B)     | `baseten/decision-models/baseten-joey-2b-latest`     |
| elephant-1 (9B) | `baseten/decision-models/baseten-elephant-9b-latest` |
| mammoth-1 (27B) | `baseten/decision-models/baseten-mammoth-27b-latest` |

- Supported: Boolean probabilities, multiple-choice questions, ordered rubric
  scores. Structured JSON state and rubric entries are serialized to text.
- Not supported: image input, sorting, tags, bounding boxes, reasoning toggles.
- Responses keep the backend model identity (can differ from the slug),
  per-option probabilities, fractional scores, and reported usage. Baseten
  reports one output token per question.
- The confidence field measures how concentrated the distribution is, not
  correctness; threshold on the selected option's probability. Probabilities
  are estimates, not safety guarantees or permission to act.
- [Hosted Decision models](https://docs.baseten.co/inference/model-apis/decision-models)
  have a 16,384-token limit per question, including shared state,
  instructions, criteria, and formatting. Oversized requests are rejected, not
  truncated. Dedicated deployments can differ.
- The [joey-1 model card](https://huggingface.co/baselabs/joey-1) lists $0.01
  per million input tokens. OpenClaw records reported usage and does not
  estimate cost. Check
  [current pricing](https://www.baseten.co/pricing); prices and `latest`
  aliases change independently of OpenClaw.
- Selecting a decision model lets supported evaluation consumers send their
  evidence to Baseten; it starts no background work. Requires a host and plugin
  release with the Decision V2 interface.

See [Decision models](/concepts/decision-models).

## Prompt caching

On `https://inference.baseten.co/v1`, OpenClaw sends a stable
`x-session-affinity` header (the request cache key, else the session ID) to
improve prefix cache reuse. A configured affinity header wins.
`cacheRetention: "none"` suppresses the generated header but does not disable
Baseten's automatic cache. Custom endpoints keep their configured behavior. See
[Baseten session affinity](https://docs.baseten.co/inference/model-apis/pricing-and-limits#session-affinity).
