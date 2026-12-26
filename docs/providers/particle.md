---
summary: "Use Particle-1 with an API key in OpenClaw"
title: "Particle"
read_when:
  - You want to use Particle-1 with OpenClaw
  - You need Particle authentication or reasoning settings
---

[Particle](https://particle.ai) serves Particle-1 through an OpenAI-compatible API.
Follow [OpenAI-compatible providers](/providers/openai-compatible) to install and
configure it with these values:

| Property        | Value                                    |
| --------------- | ---------------------------------------- |
| Provider id     | `particle`                               |
| Package         | `@openclaw/particle-provider`            |
| Auth env var    | `PARTICLE_API_KEY`                       |
| Onboarding flag | `--auth-choice particle-api-key`         |
| Direct CLI flag | `--particle-api-key <key>`               |
| API             | OpenAI-compatible (`openai-completions`) |
| Base URL        | `https://api.particle.ai/v1`             |
| Default model   | `particle/particle-ai/particle-1`        |

Create an API key at [platform.particle.ai](https://platform.particle.ai).
The key needs the `inference` scope and a positive credit balance, unless Particle gives
it free access.

## Particle-1

You can type the short alias `particle-1` instead of the full model ref.

- **Input and output:** text and image input, text output, reasoning, and function tools.
- **Limits:** 1,048,576-token context window and up to 131,072 output tokens.
- **Price per million tokens:** $0.25 input, $0.03 cached input, and $1.00 output.
  Reasoning tokens count as output. See
  [Particle billing](https://docs.particle.ai/usage-billing) for current prices.

## Reasoning and caching

Particle-1 uses high reasoning by default. OpenClaw [thinking levels](/tools/thinking)
map to Particle's [reasoning controls](https://docs.particle.ai/reasoning):

| OpenClaw level            | Particle effort            |
| ------------------------- | -------------------------- |
| `off`                     | `reasoning_effort: "none"` |
| `minimal`, `low`          | low                        |
| `medium`, `high`, `xhigh` | high                       |
| `max`                     | max                        |

## Supported API surface

The model picker lists every chat model on your Particle account, such as
`deepseek-ai/deepseek-v41-flash-1017` and `z-ai/glm-5.3-flash`. The limits, prices, and
thinking levels on this page apply only to Particle-1.

Mid-turn steering, file uploads, and Particle's hosted web search are not supported.

Particle accepts JSON mode but does not guarantee that output matches a schema. Do not
rely on strict JSON Schema enforcement.

Official references: [Quickstart](https://docs.particle.ai/quickstart),
[Authentication](https://docs.particle.ai/authentication),
[Chat Completions](https://docs.particle.ai/chat-completions).
