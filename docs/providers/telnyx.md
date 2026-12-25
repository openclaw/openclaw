---
summary: "Telnyx setup for OpenAI-compatible AI inference"
title: "Telnyx"
read_when:
  - You want to run Telnyx-hosted models in OpenClaw
  - You want one OpenAI-compatible API for Telnyx AI inference
---

[Telnyx AI inference](https://developers.telnyx.com/docs/inference/getting-started)
provides OpenAI-compatible access to open-weight models and proxied frontier
models. Install the vendor-maintained
[`@telnyx/openclaw-provider`](https://github.com/team-telnyx/openclaw-telnyx-provider)
plugin. Follow [OpenAI-compatible providers](/providers/openai-compatible)
for auth and config; Telnyx-specific values are below.

| Property        | Value                                                            |
| --------------- | ---------------------------------------------------------------- |
| Provider id     | `telnyx`                                                         |
| Plugin          | vendor-maintained external package (`@telnyx/openclaw-provider`) |
| Auth env var    | `TELNYX_API_KEY`                                                 |
| Onboarding flag | `--auth-choice telnyx-api-key`                                   |
| Direct CLI flag | `--telnyx-api-key <key>`                                         |
| API             | OpenAI-compatible (`openai-completions`)                         |
| Base URL        | `https://api.telnyx.com/v2/ai/openai`                            |
| Default model   | `telnyx/moonshotai/Kimi-K3`                                      |

## Install

`@telnyx/openclaw-provider@0.2.0` requires OpenClaw `2026.8.1` or newer. Run
`openclaw update` first if needed, then:

```bash
openclaw plugins install telnyx
openclaw gateway restart
```

Create a key in the
[Telnyx API keys portal](https://portal.telnyx.com/#/app/api-keys). Inference
calls are usage-priced; see the Telnyx inference docs for current models and
rates.

## Models

The default `telnyx/moonshotai/Kimi-K3` supports text and image input, tool
calling, reasoning, a 1M-token context window, and up to 64k output tokens.
Use `/model telnyx/moonshotai/Kimi-K3` to switch an existing chat.

With an API key, OpenClaw lists every model enabled for your Telnyx account,
including new models and proxied routes such as `telnyx/openai/gpt-5.x` and
`telnyx/google/gemini-2.5-flash`. Without one, it shows the built-in list below.
To refresh the list, run
`openclaw models list --refresh --provider telnyx`.

| Model ref                           | Input       | Context | Max output |
| ----------------------------------- | ----------- | ------: | ---------: |
| `telnyx/moonshotai/Kimi-K3`         | text, image |      1M |        64k |
| `telnyx/moonshotai/Kimi-K2.6`       | text, image |    262k |         8k |
| `telnyx/moonshotai/Kimi-K2.5`       | text, image |    256k |         8k |
| `telnyx/zai-org/GLM-5.2`            | text        |      1M |       131k |
| `telnyx/zai-org/GLM-5.1-FP8`        | text        |    202k |         8k |
| `telnyx/MiniMaxAI/MiniMax-M3-MXFP8` | text        |      1M |         8k |
| `telnyx/MiniMaxAI/MiniMax-M2.7`     | text        |    200k |         8k |
| `telnyx/Qwen/Qwen3-235B-A22B`       | text        |     32k |         8k |
| `telnyx/openai/gpt-5.4`             | text        |    400k |         8k |
| `telnyx/openai/gpt-5.4-mini`        | text        |    400k |         8k |
| `telnyx/openai/gpt-5.2`             | text        |    400k |         8k |
| `telnyx/openai/gpt-5.1`             | text        |    400k |         8k |
| `telnyx/openai/gpt-5`               | text        |    400k |         8k |
| `telnyx/anthropic/claude-haiku-4-5` | text        |    400k |         8k |

All these models support tool calling and reasoning. Telnyx proxies the
`openai/*` and `anthropic/*` ids; it hosts the rest. The live list for your
account overrides the limits shown here.
