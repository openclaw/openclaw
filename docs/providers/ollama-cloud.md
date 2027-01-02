---
summary: "Use Ollama Cloud directly with OpenClaw"
read_when:
  - You want to use hosted Ollama models without a local Ollama server
  - You need the ollama-cloud provider id, key, or endpoint
title: "Ollama Cloud"
---

Ollama Cloud is Ollama's hosted model API. The `ollama-cloud` provider calls
`https://ollama.com` directly, so you do not need a local Ollama server. For local
models, or local and cloud models through one host, see [Ollama](/providers/ollama).

## Setup

Follow [Ollama's API key instructions](https://docs.ollama.com/api/authentication#api-keys), then run:

```bash
openclaw onboard --auth-choice ollama-cloud
```

Or set:

```bash
export OLLAMA_API_KEY="<your-ollama-cloud-api-key>" # pragma: allowlist secret
```

Non-interactive onboarding accepts the key directly:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice ollama-cloud --ollama-cloud-api-key "<key>"
```

Onboarding selects the first recommended Ollama Cloud model your key can use, or
`ollama-cloud/minimax-m3` if it cannot check. With a custom
`models.providers.ollama-cloud.baseUrl`, it selects the first model you configured.

`ollama-local` is a placeholder for local Ollama, not a hosted API key. Setup
rejects it.

## Defaults

| Property | Value                     |
| -------- | ------------------------- |
| Provider | `ollama-cloud`            |
| Base URL | `https://ollama.com`      |
| Env var  | `OLLAMA_API_KEY`          |
| API      | Ollama native `/api/chat` |

If you need `/v1/chat/completions`, use an
[OpenAI-compatible provider](/providers/openai-compatible) instead.

## Models

The provider requires an API key. With a key, OpenClaw lists the current hosted models:

```bash
openclaw models list --provider ollama-cloud
openclaw models set ollama-cloud/kimi-k2.6
```

Hosted ids include `deepseek-v4-pro`, `glm-5.2`, `gpt-oss:20b`, `kimi-k3`, and
`minimax-m3`. They can differ from local pull names.

Ollama retired `minimax-m2.7`, `mistral-large-3:675b`, and `nemotron-3-nano:30b` on
2026-11-09. A config that still names one fails on `https://ollama.com`. Switch with
`openclaw models set`.

## Context pruning

With `agents.defaults.contextPruning.mode: "cache-ttl"`, the `ollama-cloud` provider can
prune old tool results after `ttl` passes since the last request, using the same
thresholds as other eligible routes. See [session pruning](/concepts/session-pruning).

## Troubleshooting

- `Ollama Cloud requires an API key` or `Set OLLAMA_API_KEY`: provide a real cloud
  API key, not `ollama-local`.
- Unknown model: run `openclaw models list --provider ollama-cloud` and copy the
  hosted model id exactly.
- Tool calls shown as raw JSON on a custom host: remove `/v1` from the base URL.

## Related

- [Ollama](/providers/ollama)
- [Model providers](/concepts/model-providers)
- [All providers](/providers/index)
