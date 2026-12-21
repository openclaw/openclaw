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
| Default model   | `huggingface/deepseek-ai/DeepSeek-R1`                                                                                       |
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

## Models

Model refs use the form `huggingface/<org>/<model>` (Hub-style ids). Built-in
catalog:

| Model         | Ref (prefix with `huggingface/`) |
| ------------- | -------------------------------- |
| DeepSeek R1   | `deepseek-ai/DeepSeek-R1`        |
| DeepSeek V3.1 | `deepseek-ai/DeepSeek-V3.1`      |
| GPT-OSS 120B  | `openai/gpt-oss-120b`            |

With a configured key, OpenClaw also discovers models from
`GET https://router.huggingface.co/v1/models` (Bearer
`HUGGINGFACE_HUB_TOKEN` or `HF_TOKEN`) at onboarding and Gateway startup.
Matching built-in models supply metadata such as context window and cost.
Discovered models use the API's `name`, `title`, or `display_name`; otherwise
OpenClaw derives a name from the id (`deepseek-ai/DeepSeek-R1` becomes
"DeepSeek R1"). Failed discovery produces a catalog failure outcome; a
successful empty response stays empty. Without a key, the static catalog stays
available and discovery does not run.

Disable discovery without removing the provider:

```bash
openclaw config set plugins.entries.huggingface.config.discovery.enabled false
```

Existing entries in `models.providers.huggingface.models` are kept on config
merge, so custom `name`, `alias`, or model options persist across restarts.

## Policy suffixes

Append `:fastest` or `:cheapest` to any model id. These are HF router
conventions: OpenClaw sends the suffix verbatim and HF's router picks the
matching inference provider. Set your default provider order in
[Inference Provider settings](https://hf.co/settings/inference-providers). Add
each variant as its own entry to give it a distinct alias:

```json5
{
  agents: {
    defaults: {
      model: {
        primary: "huggingface/deepseek-ai/DeepSeek-R1",
        fallbacks: ["huggingface/openai/gpt-oss-120b"],
      },
      models: {
        "huggingface/deepseek-ai/DeepSeek-R1": { alias: "DeepSeek R1" },
        "huggingface/deepseek-ai/DeepSeek-R1:cheapest": { alias: "DeepSeek R1 (cheapest)" },
        "huggingface/deepseek-ai/DeepSeek-R1:fastest": { alias: "DeepSeek R1 (fastest)" },
        "huggingface/openai/gpt-oss-120b": { alias: "GPT-OSS 120B" },
      },
    },
  },
}
```
