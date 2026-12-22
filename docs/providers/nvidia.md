---
summary: "Use NVIDIA's OpenAI-compatible API in OpenClaw"
read_when:
  - You want to use open models in OpenClaw for free
  - You need NVIDIA_API_KEY setup
  - You want to use Nemotron 3 Ultra through NVIDIA
title: "NVIDIA"
---

NVIDIA serves open models for free through an OpenAI-compatible API. Follow
[OpenAI-compatible providers](/providers/openai-compatible) for auth and
config; NVIDIA-specific values are below. Create an API key at
[build.nvidia.com](https://build.nvidia.com/settings/api-keys).

| Property        | Value                                      |
| --------------- | ------------------------------------------ |
| Provider id     | `nvidia`                                   |
| Plugin          | bundled                                    |
| Auth env var    | `NVIDIA_API_KEY` (`nvapi-...`)             |
| Onboarding flag | `--auth-choice nvidia-api-key`             |
| Direct CLI flag | `--nvidia-api-key <key>`                   |
| API             | OpenAI-compatible (`openai-completions`)   |
| Base URL        | `https://integrate.api.nvidia.com/v1`      |
| Default model   | `nvidia/nvidia/nemotron-3-ultra-550b-a55b` |

The provider auto-enables when `NVIDIA_API_KEY` is set or a key was stored
during onboarding.

<Warning>
`--nvidia-api-key` lands the key in shell history and `ps` output. Prefer the
`NVIDIA_API_KEY` environment variable when possible.
</Warning>

## Models

The bundled rows provide known chat metadata and an offline fallback. Costs are
`0` because NVIDIA offers free API access for these models; check
[build.nvidia.com](https://build.nvidia.com/) for availability and rate limits.

| Model ref                                       | Name                       | Context   | Max output |
| ----------------------------------------------- | -------------------------- | --------- | ---------- |
| `nvidia/nvidia/nemotron-3-ultra-550b-a55b`      | Nemotron 3 Ultra 550B      | 1,048,576 | 8,192      |
| `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b`  | Nemotron 3.5 Lightning 30B | 1,048,576 | 16,384     |
| `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` | Nemotron 3.5 Super VL      | 1,048,576 | 8,192      |
| `nvidia/moonshotai/kimi-k2.6`                   | Kimi K2.6                  | 262,144   | 65,536     |

- **Nemotron 3 Ultra** (default): 550B total / 55B active reasoning model for
  long-context agentic work. The bundled row sends
  `chat_template_kwargs: { enable_thinking: false, force_nonempty_content: true }`
  so chat output stays in the visible answer.
- **Nemotron 3.5 Lightning**: smaller 30B total / 3B active text-only reasoning
  model. Selectable when the live inventory lists it, even if it is absent from
  the featured feed.
- **Nemotron 3.5 Super VL**: vision-language model for text, image, and video
  input. Pair it with Ultra by setting it as the image model; OpenClaw uses
  `imageModel` when the primary model cannot accept images:

```json5
{
  agents: {
    defaults: {
      model: { primary: "nvidia/nvidia/nemotron-3-ultra-550b-a55b" },
      imageModel: { primary: "nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b" },
    },
  },
}
```

Retired models are not in the bundled rows, and existing configurations are not
rewritten. If a configured model was retired, select an active one from
`openclaw models list --provider nvidia`.

## Live catalog

With an NVIDIA key configured, setup and model selection check
`https://integrate.api.nvidia.com/v1/models` for available ids (cached for 30
seconds). The public
`https://assets.ngc.nvidia.com/products/api-catalog/featured-models.json` feed
supplies ranking and token limits (cached for 24 hours) and also leads
NVIDIA's [recommended models](/concepts/recommended-models#provider-featured-lists).
Featured models appear first while the inventory still lists them; other
available bundled chat models follow. A fresh inventory can restore a model
that NVIDIA has republished.

- The inventory includes embeddings and other non-chat endpoints without
  capability metadata, so OpenClaw offers only models with bundled chat
  metadata or valid featured metadata. It does not guess capabilities from
  names. Unknown ids can still be configured explicitly.
- Exact bundled metadata keeps reasoning and image capabilities that the
  featured feed omits.
- Both public fetches use fixed HTTPS hosts and send no credentials.
- A failed inventory or featured request marks discovery unavailable and keeps
  the last successful catalog for the same provider config and credentials.
  Failed featured metadata cannot remove discovered models. A successful empty
  inventory clears discovered models, even if the featured feed fails.
- Without NVIDIA auth, browsing uses the bundled catalog without fetching.

## Nemotron 3 Ultra reasoning

NVIDIA's Ultra sample request uses `chat_template_kwargs.enable_thinking` and
`reasoning_budget`. To opt into reasoning output, set per-model params:

```json5
{
  agents: {
    defaults: {
      models: {
        "nvidia/nvidia/nemotron-3-ultra-550b-a55b": {
          params: {
            chat_template_kwargs: { enable_thinking: true },
            extra_body: { reasoning_budget: 16384 },
          },
        },
      },
    },
  },
}
```

`params.chat_template_kwargs` merges into any `chat_template_kwargs` already on
the request. `params.extra_body` is the final request-body override and
overwrites colliding keys, so use it only for fields NVIDIA documents for the
endpoint.

## Slow custom models

Some NVIDIA-hosted custom models take longer than the default ~120s model idle
watchdog to emit a first chunk. Raise `timeoutSeconds` on the provider entry
instead of the agent runtime timeout; it covers provider HTTP requests and
raises the idle/stream watchdog ceiling for that provider. The provider id
below is a name you choose; model refs must use the same prefix:

```json5
{
  models: {
    providers: {
      "custom-integrate-api-nvidia-com": {
        baseUrl: "https://integrate.api.nvidia.com/v1",
        api: "openai-completions",
        apiKey: "NVIDIA_API_KEY",
        timeoutSeconds: 300,
        models: [{ id: "meta/llama-3.1-70b-instruct", name: "Llama 3.1 70B Instruct" }],
      },
    },
  },
  agents: {
    defaults: {
      models: {
        "custom-integrate-api-nvidia-com/meta/llama-3.1-70b-instruct": {
          params: { thinking: "off" },
        },
      },
    },
  },
}
```
