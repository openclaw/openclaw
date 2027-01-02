---
summary: "Connect Ghost as a custom OpenAI-compatible provider"
title: "Ghost"
read_when:
  - You want to use Ghost with OpenClaw
  - You need the Ghost base URL or model ids
---

[Ghost](https://thesapientdirective.com/ghost/api/docs/) by The Sapient Directive
serves uncensored and abliterated open-weight models through an OpenAI-compatible
API, billed per token. Configure it with OpenClaw's existing custom-provider
support and the `openai-completions` API. Vendor-side policies apply to every
request.

| Property    | Value                                    |
| ----------- | ---------------------------------------- |
| Provider id | `ghost` (custom)                         |
| Auth        | Ghost API key                            |
| API         | `openai-completions`                     |
| Base URL    | `https://api.thesapientdirective.com/v1` |
| Model ref   | `ghost/ghost-x2`                         |

## Setup

Create an API key on the [Ghost API page](https://thesapientdirective.com/ghost/api/)
and export it:

```bash
export GHOST_API_KEY="example-ghost-key-not-real"
```

Run non-interactive onboarding with the custom provider flags:

```bash
openclaw onboard --non-interactive --accept-risk \
  --auth-choice custom-api-key \
  --custom-base-url https://api.thesapientdirective.com/v1 \
  --custom-api-key "$GHOST_API_KEY" \
  --custom-model-id ghost-x2 \
  --custom-provider-id ghost
```

Keep the `/v1` suffix in the base URL. Omit `--custom-model-id` to save the
models discovered from `/v1/models` instead. See
[custom provider onboarding](/start/wizard-cli-automation) for the other flags.

Test the model with one local turn:

```bash
openclaw agent --local --agent main -m "Reply with the word ready"
```

## Models

The model id is sent to Ghost unchanged. A few examples:

| Model id                         | Context |
| -------------------------------- | ------- |
| `ghost-x2`                       | 256K    |
| `glm-5-3-uncensored`             | 1M      |
| `deepseek-v4-1-flash-uncensored` | 256K    |
| `kimi-k3-1-pro-uncensored`       | 256K    |

See the [Ghost model list](https://thesapientdirective.com/ghost/api/index.md)
for every model id with its current prices. Set `contextWindow` and `maxTokens`
on a model entry under `models.providers.ghost.models` to match the model you
use; OpenClaw uses the context window when deciding when to compact a session.

## Troubleshooting

| Symptom | Check                                                            |
| ------- | ---------------------------------------------------------------- |
| `401`   | Confirm the key, then run onboarding again.                      |
| `402`   | The account balance is empty. Add credit on the Ghost site.      |
| `404`   | Keep `/v1` at the end of the base URL and use an exact model id. |

See [Model providers](/concepts/model-providers) for custom-provider configuration
and [Models](/concepts/models) for model selection.
