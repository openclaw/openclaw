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

With a Cerebras key and the default base URL, OpenClaw reads model limits, capabilities, and
prices from [Cerebras's public model list](https://inference-docs.cerebras.ai/api-reference/models/public-models).
A listed model is not proof that your account can use it. A custom `baseUrl` skips discovery.
Cached input tokens are billed at the input price.

If discovery fails, OpenClaw uses `cerebras/gpt-oss-120b` (131,072-token context,
40,960-token max output).

To keep prices current, leave `models.providers.cerebras.models` empty. With
`models.mode: "replace"`, discovery is off and onboarding writes the fallback model into config.

## Prompt caching

OpenClaw sets this up automatically.
See [Cerebras prompt caching](https://inference-docs.cerebras.ai/capabilities/prompt-caching).
