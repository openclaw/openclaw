---
summary: "Cerebras setup (auth + model selection)"
title: "Cerebras"
read_when:
  - You want to use Cerebras with OpenClaw
  - You need the Cerebras API key env var or CLI auth choice
---

[Cerebras](https://www.cerebras.ai) provides high-speed OpenAI-compatible
inference. Follow [OpenAI-compatible providers](/providers/openai-compatible)
for install, auth, and config; Cerebras-specific values are below.

| Property        | Value                                                            |
| --------------- | ---------------------------------------------------------------- |
| Provider id     | `cerebras`                                                       |
| Package         | `@openclaw/cerebras-provider`                                    |
| Auth env var    | `CEREBRAS_API_KEY` ([Cerebras Cloud](https://cloud.cerebras.ai)) |
| Onboarding flag | `--auth-choice cerebras-api-key`                                 |
| Direct CLI flag | `--cerebras-api-key <key>`                                       |
| API             | OpenAI-compatible (`openai-completions`)                         |
| Base URL        | `https://api.cerebras.ai/v1`                                     |
| Default model   | `cerebras/gpt-oss-120b`                                          |

## Discovery and pricing

When Cerebras auth is configured and the base URL is the official one,
OpenClaw reads model limits, capabilities, and prices from
[`GET /public/v1/models`](https://inference-docs.cerebras.ai/api-reference/models/public-models)
without sending your API key, and caches the result for 60 seconds. Cached
input tokens are billed at the input price. A custom `baseUrl` skips discovery.
Without a Cerebras credential, the provider stays inactive; the public listing
does not prove account entitlement.

If discovery fails, OpenClaw uses the bundled offline model,
`cerebras/gpt-oss-120b` (131,072-token context, 40,960-token max output). With
`models.mode: "merge"`, onboarding does not copy discovered rows or prices into
config, so prices stay current; leave `models.providers.cerebras.models` empty
to keep it that way. With `models.mode: "replace"`, discovery is off and
onboarding writes the offline seed into config. Models that Cerebras retires
leave the bundled catalog, but OpenClaw does not rewrite existing explicit
selections.

## Prompt caching

On the native API, OpenClaw sends a stable `prompt_cache_key` per conversation.
See [Cerebras prompt caching](https://inference-docs.cerebras.ai/capabilities/prompt-caching).
