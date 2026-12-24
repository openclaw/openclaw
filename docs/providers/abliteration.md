---
summary: "Abliteration setup, model selection, reasoning, and prompt caching"
title: "Abliteration"
read_when:
  - You want to use Abliteration with OpenClaw
  - You need Abliteration model capabilities or thinking-level mappings
---

[Abliteration](https://abliteration.ai) serves abliterated open-weight models
through an OpenAI-compatible API. Vendor-side policies apply to every request.
Follow [OpenAI-compatible providers](/providers/openai-compatible) for install,
auth, and config; Abliteration-specific values are below.

| Property        | Value                                         |
| --------------- | --------------------------------------------- |
| Provider id     | `abliteration`                                |
| Package         | `@openclaw/abliteration-provider`             |
| Auth env vars   | `ABLITERATION_API_KEY` (primary), `ABLIT_KEY` |
| Onboarding flag | `--auth-choice abliteration-api-key`          |
| Direct CLI flag | `--abliteration-api-key <key>`                |
| API             | OpenAI-compatible (`openai-completions`)      |
| Base URL        | `https://api.abliteration.ai/v1`              |
| Default model   | `abliteration/abliterated-model-large-flash`  |

`ABLIT_KEY` is the variable used in Abliteration's own examples.
`ABLITERATION_API_KEY` takes precedence when both are set.

## Models

New connections start on Abliterated Large Flash. To use Arlen-1, run
`openclaw models set abliteration/arlen-1`. Arlen-1 and both Large Flash models
need an API key from a project in Abliteration's Global region.

[Hosted catalog updates](/concepts/models#hosted-catalog-updates) can add models
between plugin releases. Add other ids under `models.providers.abliteration.models`.

Limits are in tokens. Input and output share the context window, and max output
includes reasoning tokens. Prices are USD per million tokens.

| Model id                           | Context   | Max output | Input       | In / out / cache read |
| ---------------------------------- | --------- | ---------- | ----------- | --------------------- |
| `abliterated-model-large-flash`    | 1,048,576 | 262,144    | Text, image | $1 / $2 / $0.10       |
| `abliterated-model-large-flash-v2` | 1,048,576 | 262,144    | Text, image | $1 / $2 / $0.10       |
| `arlen-1`                          | 1,048,576 | 1,048,576  | Text, image | $3 / $10 / $0.30      |
| `abliterated-model-large-v2`       | 1,000,000 | 999,990    | Text        | $3 / $5 / $0.30       |
| `abliterated-model`                | 262,144   | 262,134    | Text, image | $1 / $3 / $0.10       |
| `abliterated-model-large`          | 1,000,000 | 999,990    | Text        | $3 / $5 / $0.30       |

`abliterated-model-large` is deprecated. See the vendor
[model catalog](https://docs.abliteration.ai/models.md) and
[pricing](https://docs.abliteration.ai/pricing.md).

## Thinking levels

OpenClaw sends the native mode in the Chat Completions `reasoning_effort` field:

| Model                                                        | OpenClaw level → native effort                                                                                               |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Arlen-1, Abliterated Large Flash, Abliterated Large Flash v2 | `off` → `none`, `low` → `low`, `high` → `high`, `max` → `max`                                                                |
| Abliterated Large v2                                         | `off` → `low`, `low` → `low`, `high` → `high`, `max` → `max`                                                                 |
| Abliterated Model                                            | `off` → `none`, `minimal` → `minimal`, `low` → `low`, `medium` → `medium`, `high` → `high`, `xhigh` → `xhigh`, `max` → `max` |
| Abliterated Large                                            | `off` → `none`, `high` → `high`, `max` → `max`                                                                               |

Large v2 cannot disable reasoning: `off`, and any level missing from its map
(such as `medium`), sends `reasoning_effort: "low"`. Reasoning uses the output
budget before the visible answer; if you get no answer or an output-limit stop,
raise the output budget or pick a lower level. See
[Thinking modes](/tools/thinking) and the vendor
[thinking guide](https://docs.abliteration.ai/capabilities/thinking.md).

## Caching, images, and tools

- Prompt caching is automatic and best-effort. OpenClaw sends
  `prompt_cache_key` as a routing hint; a hit is not guaranteed.
  `prompt_cache_retention` is not supported. Requests are stateless (no
  `store`). Streaming usage includes cached input and reasoning tokens when
  reported. See the
  [prompt-caching guide](https://docs.abliteration.ai/capabilities/prompt-caching.md).
- Arlen-1, both Large Flash models, and Abliterated Model accept images. Count
  and size limits depend on your plan. See
  [image limits](https://docs.abliteration.ai/capabilities/images.md).
- Tool calling and structured output through `response_format`
  (`json_object` or `json_schema`) are supported. See the
  [compatibility matrix](https://docs.abliteration.ai/compatibility-matrix.md).
