---
summary: "Use GMI Cloud's OpenAI-compatible API with OpenClaw"
read_when:
  - You want to run OpenClaw with GMI Cloud models
  - You need the GMI provider id, key, or endpoint
title: "GMI Cloud"
---

[GMI Cloud](https://www.gmicloud.ai/) hosts frontier and open-weight models
(Anthropic, DeepSeek, Google, Moonshot, OpenAI, Z.AI routes) behind one
OpenAI-compatible API, which makes it useful as a fallback provider. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; GMI-specific values are below.

| Property        | Value                                    |
| --------------- | ---------------------------------------- |
| Provider id     | `gmi` (aliases: `gmi-cloud`, `gmicloud`) |
| Package         | `@openclaw/gmi-provider`                 |
| Auth env var    | `GMI_API_KEY`                            |
| Onboarding flag | `--auth-choice gmi-api-key`              |
| Direct CLI flag | `--gmi-api-key <key>`                    |
| API             | OpenAI-compatible (`openai-completions`) |
| Base URL        | `https://api.gmi-serving.com/v1`         |
| Default model   | `gmi/openai/gpt-5.6-sol`                 |

## Models

The catalog seeds common routes. Your account may not have access to all of
them; run `openclaw models list --provider gmi` to check.

| Model ref                          | Input        | Context   | Max output |
| ---------------------------------- | ------------ | --------- | ---------- |
| `gmi/anthropic/claude-sonnet-5`    | text + image | 409,600   | 128,000    |
| `gmi/deepseek-ai/DeepSeek-V4-Pro`  | text         | 1,048,576 | 384,000    |
| `gmi/google/gemini-3.5-flash-lite` | text + image | 1,048,576 | 65,536     |
| `gmi/openai/gpt-5.6-sol`           | text + image | 1,050,000 | 128,000    |
| `gmi/zai-org/GLM-5.2-FP8`          | text         | 1,048,576 | 128,000    |

OpenAI tool turns send `reasoning_effort: "none"` for GPT-5.6 and omit it for
GPT-5.5 and GPT-5.4 mini. Use the direct vendor provider when you need
vendor-native features that GMI does not expose.
