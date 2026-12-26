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

Costs are `0` because NVIDIA offers free API access for these models. Check
[build.nvidia.com](https://build.nvidia.com/) for availability and rate limits.

| Model ref                                       | Name                       | Context   | Max output |
| ----------------------------------------------- | -------------------------- | --------- | ---------- |
| `nvidia/nvidia/nemotron-3-ultra-550b-a55b`      | Nemotron 3 Ultra 550B      | 1,048,576 | 8,192      |
| `nvidia/nvidia/nemotron-3.5-lightning-30b-a3b`  | Nemotron 3.5 Lightning 30B | 1,048,576 | 16,384     |
| `nvidia/nvidia/nemotron-3.5-super-vl-120b-a12b` | Nemotron 3.5 Super VL      | 1,048,576 | 8,192      |
| `nvidia/moonshotai/kimi-k2.6`                   | Kimi K2.6                  | 262,144   | 65,536     |

- **Nemotron 3 Ultra** (default): 550B total / 55B active reasoning model for
  long-context agentic work. Reasoning is off by default.
- **Nemotron 3.5 Lightning**: smaller 30B total / 3B active text-only reasoning
  model.
- **Nemotron 3.5 Super VL**: vision-language model for text, image, and video
  input. Set it as the image model when your primary model cannot accept images:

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

If NVIDIA retires a model you use, select another one from
`openclaw models list --provider nvidia`.

## Live catalog

With an NVIDIA key, OpenClaw lists the models NVIDIA currently serves, with
NVIDIA's [recommended models](/concepts/recommended-models#provider-featured-lists)
first. It lists only models it knows are chat models. You can still configure other
model ids yourself. Without a key, you see the built-in models only.

## Nemotron 3 Ultra reasoning

To turn on reasoning, set per-model params:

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

`params.extra_body` overrides other request fields, so use it only for fields NVIDIA
documents.

## Slow custom models

Some NVIDIA-hosted models take longer than the default 120 seconds to send a first
chunk. Raise `timeoutSeconds` on the provider entry. The provider id below is a name
you choose; model refs must use the same prefix:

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
