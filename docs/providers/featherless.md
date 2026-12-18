---
summary: "Featherless AI setup, model selection, and tool calling"
title: "Featherless AI"
read_when:
  - You want to use Featherless AI with OpenClaw
  - You need the Featherless API key env var or model ref format
---

[Featherless AI](https://featherless.ai) serves open models through an
OpenAI-compatible API. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Featherless-specific values are below.

| Property        | Value                                    |
| --------------- | ---------------------------------------- |
| Provider id     | `featherless`                            |
| Package         | `@openclaw/featherless-provider`         |
| Auth env var    | `FEATHERLESS_API_KEY`                    |
| Onboarding flag | `--auth-choice featherless-api-key`      |
| Direct CLI flag | `--featherless-api-key <key>`            |
| API             | OpenAI-compatible (`openai-completions`) |
| Base URL        | `https://api.featherless.ai/v1`          |
| Default model   | `featherless/Qwen/Qwen3-32B`             |

## Models

The default, `Qwen/Qwen3-32B`, supports native tool calling. OpenClaw sets a
32,768-token context, a 4,096-token output limit, and Qwen thinking controls.
Catalog costs use Featherless request pricing: $0.102 input and $0.493 output
per million tokens, no cache rates. Subscription plans stay flat-rate.

The catalog is not the full Featherless index. Other ids, such as
`featherless/moonshotai/Kimi-K2-Instruct`, work with the exact case-sensitive
id. They default to text-only, non-reasoning, a 4,096-token context, and a
1,024-token output limit. Add an
[explicit model entry](/providers/openai-compatible#override-the-base-url-or-model-metadata)
to set other metadata.

If tool calls come back as text, pick a model family that Featherless
documents for native function calling, such as Qwen 3.
