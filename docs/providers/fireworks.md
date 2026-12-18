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

Onboarding stores the key against the `fireworks` provider and sets the
[Fire Pass](https://docs.fireworks.ai/firepass) GLM 5.3 Fast router as the
default model.

## Built-in catalog

Setup saves connection settings and aliases without copying catalog rows into
your config. Explicit `models.mode: "replace"` keeps catalog seeding enabled;
custom model rows stay intact.

| Model ref                                           | Name         | Input | Context | Max output | Thinking     |
| --------------------------------------------------- | ------------ | ----- | ------- | ---------- | ------------ |
| `fireworks/accounts/fireworks/routers/glm-5p3-fast` | GLM 5.3 Fast | text  | 256,000 | 256,000    | On (default) |

OpenClaw keeps conservative 256,000-token context and output caps for GLM 5.3
Fast. Fireworks documents a larger
[native context window](https://fireworks.ai/models/fireworks/glm-5p3). The
catalog uses the [Fast pricing](https://docs.fireworks.ai/serverless/pricing),
not the standard rate.

## Custom model ids

OpenClaw accepts any Fireworks model or router id at runtime. Prefix the exact
Fireworks id with `fireworks/`; OpenClaw strips the prefix and sends the rest
as the `model` field:

- Router model: `fireworks/accounts/fireworks/routers/glm-5p3-fast`
- Direct model: `fireworks/accounts/fireworks/models/<model-name>`

Dynamic ids use the Fire Pass template. GLM ids are text-only; other dynamic
ids advertise text and image input. For a model with different capabilities,
add a custom model entry with its supported input types.

## Kimi thinking is forced off

Fireworks serves Kimi without a separate reasoning channel, so chain-of-thought
can leak into the visible reply. For every Kimi model id, OpenClaw sends
`thinking: { type: "disabled" }`, strips `reasoning`, `reasoning_effort`, and
`reasoningEffort`, and offers only the `off` thinking level. For Kimi reasoning,
route the model through [Moonshot](/providers/moonshot) instead.

## Prompt caching

Fireworks enables [prefix caching](https://docs.fireworks.ai/guides/prompt-caching)
automatically. On the native endpoint, OpenClaw sends the prompt-cache key or
session id as `prompt_cache_key` so repeated turns can reach the same replica.
`cacheRetention: "none"` suppresses this affinity hint but does not disable
Fireworks' cache.

Cache usage comes from the response body's
`prompt_tokens_details.cached_tokens`. For dedicated deployments that report
caching only in headers, OpenClaw uses `fireworks-cached-prompt-tokens` when
`fireworks-prompt-tokens` matches the body usage. Body counters take
precedence, including an explicit zero. Custom proxy endpoints keep their
configured cache behavior.
