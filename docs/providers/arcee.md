---
summary: "Arcee AI setup (auth + model selection)"
title: "Arcee AI"
read_when:
  - You want to use Arcee AI with OpenClaw
  - You need the API key env var or CLI auth choice
---

[Arcee AI](https://arcee.ai) serves the Apache 2.0 licensed Trinity family of
mixture-of-experts models, directly or through
[OpenRouter](/providers/openrouter). Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Arcee-specific values are below.

| Property      | Direct                                                  | Via OpenRouter                     |
| ------------- | ------------------------------------------------------- | ---------------------------------- |
| Provider id   | `arcee`                                                 | `arcee`                            |
| Package       | `@openclaw/arcee-provider`                              | `@openclaw/arcee-provider`         |
| Auth env var  | `ARCEEAI_API_KEY` ([get a key](https://chat.arcee.ai/)) | `OPENROUTER_API_KEY`               |
| Auth choice   | `--auth-choice arceeai-api-key`                         | `--auth-choice arceeai-openrouter` |
| Direct flag   | `--arceeai-api-key <key>`                               | `--openrouter-api-key <key>`       |
| API           | OpenAI-compatible                                       | OpenAI-compatible                  |
| Base URL      | `https://api.arcee.ai/api/v1`                           | `https://openrouter.ai/api/v1`     |
| Default model | `arcee/trinity-large-thinking`                          | `arcee/trinity-large-thinking`     |

Onboarding saves the connection without adding rows to
`models.providers.arcee.models`; existing rows and aliases stay. With
`models.mode: "replace"`, onboarding also adds the route's catalog defaults,
because that mode disables automatic discovery. The public `applyArceeConfig`
and `applyArceeOpenRouterConfig` helpers add catalog defaults in every mode.

## Models

| Model ref                      | Context | Max output | Cost (in/out per 1M) | Tools | Notes                                    |
| ------------------------------ | ------- | ---------- | -------------------- | ----- | ---------------------------------------- |
| `arcee/trinity-large-thinking` | 256K    | 80K        | $0.25 / $0.90        | No    | Default; extended thinking               |
| `arcee/trinity-large-preview`  | 128K    | 16K        | $0.25 / $1.00        | Yes   | General-purpose; 400B params, 13B active |
| `arcee/trinity-mini`           | 128K    | 80K        | $0.045 / $0.15       | Yes   | Fast and cost-efficient; direct only     |

All models take text input and support streaming and structured output (JSON
mode and JSON schema). Tools are disabled on Trinity Large Thinking.

The OpenRouter route exposes `arcee/trinity-large-preview` and
`arcee/trinity-large-thinking` with the same model refs. OpenClaw sends
OpenRouter's `arcee-ai/*` runtime ids (for example
`arcee-ai/trinity-large-thinking`). OpenRouter does not serve Trinity Mini; use
the direct API for it.
