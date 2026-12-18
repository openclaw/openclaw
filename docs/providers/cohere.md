---
summary: "Cohere setup (auth + model selection)"
title: "Cohere"
read_when:
  - You want to use Cohere with OpenClaw
  - You need the Cohere API key env var or CLI auth choice
---

[Cohere](https://cohere.com) serves OpenAI-compatible inference through its
Compatibility API. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Cohere-specific values are below.

| Property        | Value                                    |
| --------------- | ---------------------------------------- |
| Provider id     | `cohere`                                 |
| Package         | `@openclaw/cohere-provider`              |
| Auth env var    | `COHERE_API_KEY`                         |
| Onboarding flag | `--auth-choice cohere-api-key`           |
| Direct CLI flag | `--cohere-api-key <key>`                 |
| API             | OpenAI-compatible (`openai-completions`) |
| Base URL        | `https://api.cohere.ai/compatibility/v1` |
| Default model   | `cohere/command-a-plus-05-2026`          |
| Context window  | 128,000 tokens                           |

Onboarding sets Cohere as primary only when no primary model is configured. It
keeps your model entries and leaves catalog rows to discovery; with
`models.mode: "replace"` it also writes the built-in catalog, because that mode
skips discovery.

## Models

| Model ref                            | Visibility | Input       | Context | Max output | Notes                                         |
| ------------------------------------ | ---------- | ----------- | ------- | ---------- | --------------------------------------------- |
| `cohere/command-a-plus-05-2026`      | visible    | text, image | 128,000 | 64,000     | Default; flagship agentic and reasoning model |
| `cohere/command-a-03-2025`           | hidden     | text        | 256,000 | 8,000      | Previous generation; replaced by Command A+   |
| `cohere/command-a-reasoning-08-2025` | hidden     | text        | 256,000 | 32,000     | Previous generation; replaced by Command A+   |
| `cohere/command-a-vision-07-2025`    | hidden     | text, image | 128,000 | 8,000      | Previous generation; replaced by Command A+   |
| `cohere/north-mini-code-1-0`         | visible    | text        | 256,000 | 64,000     | Agentic coding; reasoning; free limits        |

Reasoning models use the two Compatibility API modes: **off** maps to `none`
and every enabled thinking level maps to `high`. Command A Vision has no tool
use, so agent tools stay disabled for it.
