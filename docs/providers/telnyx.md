---
summary: "Telnyx setup for OpenAI-compatible AI inference"
title: "Telnyx"
read_when:
  - You want to run Telnyx-hosted models in OpenClaw
  - You want one OpenAI-compatible API for Telnyx AI inference
---

[Telnyx AI inference](https://developers.telnyx.com/docs/inference/getting-started)
provides hosted, OpenAI-compatible access to open-weight models plus proxied
frontier routes. The vendor-maintained external
[`@telnyx/openclaw-provider`](https://github.com/team-telnyx/openclaw-telnyx-provider)
plugin supplies the runtime; OpenClaw carries its catalog and onboarding
metadata. Follow [OpenAI-compatible providers](/providers/openai-compatible)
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

With usable auth, the plugin fetches the authenticated `/models` endpoint,
caches the result for five minutes, and merges those rows over the bundled
catalog, so the list follows every model enabled for your Telnyx account. New Telnyx models appear without a plugin release, including proxied
frontier routes such as `telnyx/openai/gpt-5.x`,
`telnyx/anthropic/claude-haiku-4-5`, and `telnyx/google/gemini-2.5-flash`.
Without auth, it stays offline and uses the bundled fallback below, which
holds the models available when that plugin release was built. Refresh
with `openclaw models list --refresh --provider telnyx`.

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

All bundled models support tool calling and reasoning. The `openai/*` and
`anthropic/*` ids are Telnyx-proxied frontier routes; the rest are
Telnyx-hosted open-weight models. Streaming usage is reported on the final
chunk. The authenticated live catalog is authoritative: it refreshes model ids,
context limits, output limits, and pricing while keeping model-specific
transport policy.
