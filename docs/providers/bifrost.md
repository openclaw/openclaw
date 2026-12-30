---
summary: "Connect OpenClaw to a Bifrost OpenAI-compatible model gateway"
title: "Bifrost"
read_when:
  - You want to route OpenClaw through a Bifrost gateway
---

[Bifrost](https://getbifrost.ai) routes requests to upstream models through an
OpenAI-compatible gateway. The bundled plugin connects to an existing gateway;
it does not install Bifrost or manage its upstream credentials. See
[OpenAI-compatible providers](/providers/openai-compatible) for the shared
setup flow.

| Property        | Value                                                     |
| --------------- | --------------------------------------------------------- |
| Provider id     | `bifrost`                                                 |
| Plugin          | bundled                                                   |
| Onboarding flag | `--auth-choice bifrost-api-key`                           |
| Direct CLI flag | `--bifrost-api-key <key>` or `--custom-no-auth`           |
| API             | OpenAI-compatible                                         |
| Base URL        | `http://localhost:8080/openai/v1` (default; your gateway) |

## Setup

```bash
openclaw onboard --auth-choice bifrost-api-key
```

Enter the gateway URL, choose whether it needs a virtual key, and pick a model.
If discovery is unavailable, enter a model ID by hand.

Non-interactive, with a Bifrost virtual key:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice bifrost-api-key \
  --custom-base-url http://localhost:8080/openai/v1 \
  --bifrost-api-key "$BIFROST_VIRTUAL_KEY" \
  --custom-model-id ollama/qwen3:4b
```

- Anonymous gateway: replace the key flag with `--custom-no-auth`.
- Without `--custom-model-id`, setup selects the first discovered model. If none
  is found, pass a model ID or check the gateway.
- The URL must be HTTP or HTTPS. A base ending in `/openai` becomes
  `/openai/v1`.
- Re-running setup replaces the auth settings, including custom auth
  headers. Add advanced headers after setup.

## Model IDs

Keep Bifrost's provider-qualified IDs, including extra slashes: gateway model
`ollama/qwen3:4b` becomes `bifrost/ollama/qwen3:4b`.

```bash
openclaw models list --provider bifrost --refresh --json
openclaw models set bifrost/ollama/qwen3:4b
```

## Authentication

Setup sends a virtual key beginning with `sk-bf-` as `Authorization: Bearer`.
Bifrost accepts these when inference virtual-key enforcement is on (dashboard
auth is separate); the gateway decides which models the key can use.

Older virtual keys without the `sk-bf-` prefix need Bifrost's `x-bf-vk` header,
which standard setup does not send. Set it through
[provider request configuration](/gateway/configuration-reference#models) and
confirm the gateway accepts it.
