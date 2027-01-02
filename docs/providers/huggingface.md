---
summary: "Hugging Face Inference setup (auth + model selection)"
read_when:
  - You want to use Hugging Face Inference with OpenClaw
  - You need the HF token env var or CLI auth choice
title: "Hugging Face (inference)"
---

[Hugging Face Inference Providers](https://huggingface.co/docs/inference-providers)
exposes an OpenAI-compatible chat completions router in front of many hosted
models under one token. OpenClaw uses the **chat completions endpoint only**;
for text-to-image, embeddings, or speech use the
[HF inference clients](https://huggingface.co/docs/api-inference/quicktour)
directly. Follow [OpenAI-compatible providers](/providers/openai-compatible)
for auth and config; Hugging Face-specific values are below.

| Property        | Value                                                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Provider id     | `huggingface`                                                                                                               |
| Plugin          | bundled (enabled by default, no install step)                                                                               |
| Auth env var    | `HUGGINGFACE_HUB_TOKEN` or `HF_TOKEN` (fine-grained token); `HUGGINGFACE_HUB_TOKEN` wins if both are set                    |
| Onboarding flag | `--auth-choice huggingface-api-key`                                                                                         |
| Direct CLI flag | `--huggingface-api-key <key>`                                                                                               |
| API             | OpenAI-compatible (`https://router.huggingface.co/v1`)                                                                      |
| Default model   | `huggingface/deepseek-ai/DeepSeek-V4.1-Flash`                                                                               |
| Billing         | Single HF token; [pricing](https://huggingface.co/docs/inference-providers/pricing) follows provider rates with a free tier |

<Warning>
Create the token at
[Hugging Face Settings Tokens](https://huggingface.co/settings/tokens/new?ownUserPermissions=inference.serverless.write&tokenType=fineGrained)
with the **Make calls to Inference Providers** permission enabled, or API
requests are rejected.
</Warning>

During interactive onboarding, the **Default Hugging Face model** dropdown
loads from the Inference API when your token is valid; otherwise it shows the
built-in catalog. The choice is saved as `agents.defaults.model.primary`.
The dropdown and `openclaw models list` may not show the default model until the
live list is loaded and includes it. You can still use it: set the full ref with the command below.

## Models

Model refs use the form `huggingface/<org>/<model>` (Hub-style ids). Built-in
catalog:

| Model         | Ref (prefix with `huggingface/`) |
| ------------- | -------------------------------- |
| DeepSeek V3.1 | `deepseek-ai/DeepSeek-V3.1`      |
| GPT-OSS 120B  | `openai/gpt-oss-120b`            |

Earlier releases set up `huggingface/deepseek-ai/DeepSeek-R1`. As of December 2026,
the Inference Providers model list no longer includes it. If your config still uses it,
switch to the current default. If you use a model allowlist, first add the full ref to
`agents.defaults.modelPolicy.allow`, or to `agents.entries.*.modelPolicy.allow` if that
agent has its own list. With `models.mode: "replace"`, first add
`deepseek-ai/DeepSeek-V4.1-Flash` to `models.providers.huggingface.models`.

```bash
openclaw models set huggingface/deepseek-ai/DeepSeek-V4.1-Flash
```

This changes the default for agents without their own model. If an agent sets
`agents.entries.<id>.model`, change that too. If it also lists fallbacks, set
`agents.entries.<id>.model.primary` instead:

```bash
openclaw config set agents.entries.<id>.model huggingface/deepseek-ai/DeepSeek-V4.1-Flash
```

`openclaw models set` may warn that this model is not in the local catalog. The choice is still
saved. To see the model in the live list, run
`openclaw models list --refresh --provider huggingface`.

With a configured key, OpenClaw also discovers models from
`https://router.huggingface.co/v1/models` at onboarding and Gateway startup.
Without a key, only the built-in catalog is available.

Disable discovery without removing the provider:

```bash
openclaw config set plugins.entries.huggingface.config.discovery.enabled false
```

Your entries in `models.providers.huggingface.models` are kept, including custom
`name`, `alias`, and model options.

## Policy suffixes

Append `:fastest` or `:cheapest` to any model id. Hugging Face's router picks the
matching inference provider. Set your default provider order in
[Inference Provider settings](https://hf.co/settings/inference-providers). Add
each variant as its own entry to give it a distinct alias:

```json5
{
  agents: {
    defaults: {
      model: {
        primary: "huggingface/deepseek-ai/DeepSeek-V4.1-Flash",
        fallbacks: ["huggingface/openai/gpt-oss-120b"],
      },
      models: {
        "huggingface/deepseek-ai/DeepSeek-V4.1-Flash": {
          alias: "Hugging Face DeepSeek V4.1 Flash",
        },
        "huggingface/deepseek-ai/DeepSeek-V4.1-Flash:cheapest": {
          alias: "Hugging Face DeepSeek V4.1 Flash (cheapest)",
        },
        "huggingface/deepseek-ai/DeepSeek-V4.1-Flash:fastest": {
          alias: "Hugging Face DeepSeek V4.1 Flash (fastest)",
        },
        "huggingface/openai/gpt-oss-120b": { alias: "GPT-OSS 120B" },
      },
    },
  },
}
```
