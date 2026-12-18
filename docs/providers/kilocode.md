---
summary: "Use Kilo Gateway's unified API to access many models in OpenClaw"
title: "Kilo Gateway"
read_when:
  - You want a single API key for many LLMs
  - You want to run models via Kilo Gateway in OpenClaw
---

Kilo Gateway routes requests to many models behind a single OpenAI-compatible
endpoint and API key. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for install, auth,
and config; Kilo-specific values are below. Create an API key at
[app.kilo.ai](https://app.kilo.ai).

| Property        | Value                              |
| --------------- | ---------------------------------- |
| Provider id     | `kilocode` (alias: `kilo`)         |
| Package         | `@openclaw/kilocode-provider`      |
| Auth env var    | `KILOCODE_API_KEY`                 |
| Onboarding flag | `--auth-choice kilocode-api-key`   |
| Direct CLI flag | `--kilocode-api-key <key>`         |
| API             | OpenAI-compatible                  |
| Base URL        | `https://api.kilo.ai/api/gateway/` |
| Default model   | `kilocode/kilo-auto/balanced`      |

Onboarding preserves your model entries and leaves catalog rows to discovery.
With `models.mode: "replace"`, it also writes the built-in catalog because that
mode skips discovery.

## Models

The default `kilocode/kilo-auto/balanced` is Kilo Gateway's balanced
smart-routing tier. Kilo Gateway decides which upstream model serves each
request. Its static catalog entry is `Auto Balanced`,
`input: ["text", "image"]`, `reasoning: true`, `contextWindow: 1000000`,
`maxTokens: 65536`.

At startup OpenClaw queries `GET https://api.kilo.ai/api/gateway/models` and
combines a nonempty list with the static entry. Any gateway model is
addressable as `kilocode/<upstream-id>` (for example
`kilocode/anthropic/claude-sonnet-4`, `kilocode/openai/gpt-5.5`). Run
`/models kilocode` to see the discovered list.

If discovery fails, OpenClaw reports an unavailable catalog refresh. It does
not substitute static rows or turn an empty response into
`kilocode/kilo-auto/balanced`. Check that your key is valid and your Kilo
account has the models enabled.

## Request behavior

- Kilo Gateway is OpenRouter-compatible, so OpenClaw uses the proxy-style
  request path: no `store`, no OpenAI reasoning-effort payload.
- Gemini-backed refs stay on the proxy-Gemini path: OpenClaw sanitizes Gemini
  thought signatures but does not enable native Gemini replay validation or
  bootstrap rewrites.
- Requests send an `X-KILOCODE-FEATURE` header (default `openclaw`; override
  with the `KILOCODE_FEATURE` env var) and normalize reasoning effort for
  models that support it.

<Warning>
`kilocode/kilo-auto/balanced` and `x-ai/*` refs skip reasoning-effort
injection. Use a concrete model ref such as `kilocode/anthropic/claude-sonnet-4`
if you need reasoning support.
</Warning>
