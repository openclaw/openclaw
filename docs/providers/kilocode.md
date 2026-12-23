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

With `models.mode: "replace"`, onboarding writes the built-in catalog to your
config, because that mode skips discovery.

## Models

`kilocode/kilo-auto/balanced` is Kilo Gateway's balanced smart-routing tier. Kilo
Gateway decides which upstream model serves each request.

At startup OpenClaw lists the models from Kilo Gateway. Use any of them as
`kilocode/<upstream-id>`, for example `kilocode/anthropic/claude-sonnet-4` or
`kilocode/openai/gpt-5.5`. Run `/models kilocode` to see the list.

If the list is unavailable, check that your key is valid and your Kilo account
has the models enabled.

## Request behavior

Requests send an `X-KILOCODE-FEATURE` header (default `openclaw`). Override it
with the `KILOCODE_FEATURE` env var.

<Warning>
`kilocode/kilo-auto/balanced` and `x-ai/*` refs do not receive your reasoning
effort. Use a concrete model ref such as `kilocode/anthropic/claude-sonnet-4`
if you need reasoning control.
</Warning>
