---
summary: "LongCat API setup for LongCat-2.0"
title: "LongCat"
read_when:
  - You want to use LongCat-2.0 with OpenClaw
  - You need the LongCat API key or model limits
---

[LongCat](https://longcat.ai) provides a hosted API for LongCat-2.0, a
reasoning model built for coding and agentic workloads. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; LongCat-specific values are below. Create a key on the
[LongCat API Keys](https://longcat.chat/platform/api_keys) page.

| Property        | Value                              |
| --------------- | ---------------------------------- |
| Provider id     | `longcat`                          |
| Package         | `@openclaw/longcat-provider`       |
| Auth env var    | `LONGCAT_API_KEY`                  |
| Onboarding flag | `--auth-choice longcat-api-key`    |
| Direct CLI flag | `--longcat-api-key <key>`          |
| API             | OpenAI-compatible Chat Completions |
| Base URL        | `https://api.longcat.chat/openai`  |
| Model           | `longcat/LongCat-2.0`              |
| Context         | 1,048,576 tokens                   |
| Max output      | 131,072 tokens                     |
| Input           | Text                               |

Onboarding adds the hosted catalog and selects `longcat/LongCat-2.0` when no
primary model is already configured.

## Reasoning

LongCat has binary thinking control. Enabled thinking levels map to
`thinking: { type: "enabled" }` and `/think off` maps to
`thinking: { type: "disabled" }`. OpenClaw removes `reasoning_effort` from
LongCat requests. LongCat returns reasoning in `reasoning_content`, and
OpenClaw preserves that field when replaying assistant tool-call turns.

## Pricing

The built-in catalog uses LongCat's pay-as-you-go list prices in USD per
million tokens: $0.75 uncached input, $0.015 cached input, and $2.95 output.
The [pricing page](https://longcat.chat/platform/docs/pricing/long-cat-2.0) and
your billing records are authoritative.

## Self-hosted LongCat-2.0

The `longcat` provider targets the hosted API only. For the
[open weights](https://huggingface.co/meituan-longcat/LongCat-2.0), serve the
model through [vLLM](/providers/vllm) or [SGLang](/providers/sglang) and keep
the runtime's exact model id in that provider's catalog. Do not route a local
deployment through `longcat/LongCat-2.0`.

## Troubleshooting

- `402`: the account has insufficient token quota.
- `429`: the API key hit a rate limit. Check
  [LongCat usage](https://longcat.chat/platform/usage) and retry after the
  backoff window.
- Model missing: run `openclaw plugins list` and confirm the `longcat` plugin
  is enabled.
