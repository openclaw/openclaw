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

Model API calls are usage-priced ([pricing](https://www.baseten.co/pricing)).
With `models.mode: "replace"`, onboarding also adds the bundled
catalog, because that mode disables discovery.

## Models

With usable auth, OpenClaw lists every model enabled for your account, with live
limits and pricing. Without auth it uses this bundled list:

| Model ref                                          | Input       | Context | Max output |
| -------------------------------------------------- | ----------- | ------: | ---------: |
| `baseten/deepseek-ai/DeepSeek-V4-Pro-0813`         | text        |  1.048M |       262k |
| `baseten/deepseek-ai/DeepSeek-V4.1-Flash`          | text, image |  1.048M |       262k |
| `baseten/nvidia/NVIDIA-Nemotron-3-Ultra-550B-A55B` | text        |    202k |       202k |
| `baseten/openai/gpt-oss-120b`                      | text        |    128k |       128k |
| `baseten/zai-org/GLM-5.2`                          | text, image |  1.048M |       262k |
| `baseten/zai-org/GLM-5.2-Fast`                     | text, image |  1.048M |       262k |

All bundled models support tool calling and reasoning. If a model you selected
leaves the catalog, choose a replacement; OpenClaw does not redirect it.

## Reasoning

- DeepSeek V4.1 Flash has levels `off`, `low`, `high`, and `max`, and defaults to `high`.
- GLM and Nemotron default to thinking off. Nemotron is off/on; the bundled
  GLM 5.2 models have `off`, `high`, and `max`.
- Other models with native `reasoning_effort` get mapped OpenClaw levels.

See [Baseten reasoning controls](https://docs.baseten.co/inference/model-apis/reasoning)
and [Thinking modes](/tools/thinking).

## Decision models

Base Labs' joey-1, elephant-1, and mammoth-1 run through
Baseten's [System One API](https://docs.baseten.co/reference/inference-api/system-one)
and use your Baseten key. Pick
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
  scores.
- Not supported: image input, sorting, tags, bounding boxes, reasoning toggles.
- The confidence field measures how concentrated the distribution is, not
  correctness. Set thresholds on the selected option's probability. Probabilities
  are estimates, not permission to act.
- [Hosted Decision models](https://docs.baseten.co/inference/model-apis/decision-models)
  have a 16,384-token limit per question, including shared state,
  instructions, and criteria. Oversized requests are rejected.
- OpenClaw does not estimate cost for these models. Check
  [current pricing](https://www.baseten.co/pricing).
- Selecting a decision model lets enabled features and tools send their
  evidence to Baseten.

See [Decision models](/concepts/decision-models).

## Prompt caching

Baseten caches prompts automatically. OpenClaw sends an `x-session-affinity` header
to improve cache reuse; `cacheRetention: "none"` stops the header but not the
cache. See
[Baseten session affinity](https://docs.baseten.co/inference/model-apis/pricing-and-limits#session-affinity).
