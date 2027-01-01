---
summary: "Fireworks setup (auth + model selection)"
title: "Fireworks"
read_when:
  - You want to use Fireworks with OpenClaw
  - You need the Fireworks API key env var or default model id
  - You are debugging Kimi thinking-off behavior on Fireworks
---

[Fireworks](https://fireworks.ai) exposes open-weight and routed models through
an OpenAI-compatible API. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Fireworks-specific values are below.

| Property        | Value                                               |
| --------------- | --------------------------------------------------- |
| Provider id     | `fireworks` (alias: `fireworks-ai`)                 |
| Package         | `@openclaw/fireworks-provider`                      |
| Auth env var    | `FIREWORKS_API_KEY`                                 |
| Onboarding flag | `--auth-choice fireworks-api-key`                   |
| Direct CLI flag | `--fireworks-api-key <key>`                         |
| API             | OpenAI-compatible (`openai-completions`)            |
| Base URL        | `https://api.fireworks.ai/inference/v1`             |
| Default model   | `fireworks/accounts/fireworks/routers/glm-5p3-fast` |
| Default alias   | `GLM 5.3 Fast`                                      |

Onboarding sets the
[Fire Pass](https://docs.fireworks.ai/firepass) GLM 5.3 Fast router as the
default model.

## Built-in catalog

| Model ref                                           | Name         | Input | Context | Max output | Thinking     |
| --------------------------------------------------- | ------------ | ----- | ------- | ---------- | ------------ |
| `fireworks/accounts/fireworks/routers/glm-5p3-fast` | GLM 5.3 Fast | text  | 256,000 | 256,000    | On (default) |

OpenClaw limits context and output to 256,000 tokens; Fireworks documents a larger
[native context window](https://fireworks.ai/models/fireworks/glm-5p3). Costs use the
[Fast pricing](https://docs.fireworks.ai/serverless/pricing), not the standard rate.

## Custom model ids

Any Fireworks model or router id works. Prefix the exact id with `fireworks/`:

- Router model: `fireworks/accounts/fireworks/routers/glm-5p3-fast`
- Direct model: `fireworks/accounts/fireworks/models/<model-name>`

GLM ids are text-only; other custom ids accept text and images. For a model with
different capabilities, add a custom model entry with its supported input types.

## Kimi thinking is forced off

On Fireworks, Kimi's reasoning can leak into the visible reply, so OpenClaw offers only
the `off` thinking level for Kimi. For Kimi reasoning, use
[Moonshot](/providers/moonshot) instead.

## Prompt caching

Fireworks enables [prefix caching](https://docs.fireworks.ai/guides/prompt-caching)
automatically. When preparing an embedded agent session for the native Fireworks
endpoint, OpenClaw derives a hashed cache key for that session and model route.
An explicit cache key takes precedence. `cacheRetention: "none"` stops the hint
but not the cache.
