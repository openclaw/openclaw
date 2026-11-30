---
summary: "Use Atlara's open-weight models with an API key in OpenClaw"
title: "Atlara"
read_when:
  - You want to use GLM, DeepSeek, Qwen or other open-weight models through Atlara
  - You need Atlara authentication or model details
---

[Atlara](https://atlara.ai) serves open-weight models through an OpenAI-compatible
Chat Completions API, with streaming and tool calling.

| Property                     | Value                        |
| ---------------------------- | ---------------------------- |
| Provider                     | `atlara`                     |
| Plugin                       | `@openclaw/atlara-provider`  |
| API key environment variable | `ATLARA_API_KEY`             |
| Base URL                     | `https://api.atlara.ai/v1`   |
| API                          | `openai-completions`         |
| Default model                | `atlara/DeepSeek-V4.1-Flash` |

## Setup

1. Sign in at [cloud.atlara.ai](https://cloud.atlara.ai) and create a key under
   **API Keys** in the sidebar.
2. Install the provider plugin:

   ```bash
   openclaw plugins install @openclaw/atlara-provider
   ```

3. Run onboarding:

   ```bash
   openclaw onboard --auth-choice atlara-api-key
   ```

For non-interactive setup with a key already in the environment:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice atlara-api-key \
  --atlara-api-key "$ATLARA_API_KEY"
```

Make the environment variable available to the Gateway process, not just your
interactive shell. See [Environment variables](/help/environment).

Verify configuration and select a model:

```bash
openclaw models list --provider atlara
openclaw models set atlara/DeepSeek-V4.1-Flash
```

## Models

After you sign in, the model picker lists the models enabled for your Atlara
workspace, read live from `GET /v1/models`. The plugin carries curated limits and
prices for these open models with tool calling (USD per million tokens):

| Model ID                            | Input       | Context   | Input price | Output price |
| ----------------------------------- | ----------- | --------- | ----------- | ------------ |
| `GLM-5.3`                           | text        | 1,000,000 | $0.624      | $2.60        |
| `DeepSeek-V4.1-Flash` (default)     | text, image | 1,000,000 | $0.156      | $0.468       |
| `deepseek/deepseek-v4-pro`          | text        | 1,048,576 | $0.4576     | $0.9048      |
| `NVIDIA-Nemotron-3-Ultra-550B-A55B` | text        | 256,000   | $0.52       | $2.288       |
| `qwen3.5:122b`                      | text, image | 262,144   | $0.312      | $1.248       |
| `moonshotai/kimi-k3.1-pro`          | text, image | 1,048,576 | $2.08       | $10.40       |
| `gemma4:26b`                        | text, image | 262,144   | $0.104      | $0.208       |
| `meta-llama/llama-4-maverick`       | text, image | 1,048,576 | $0.156      | $0.624       |

OpenClaw caps output at 32,768 tokens per request for these models. Prices are
catalog estimates, not a live billing report. Limits and prices were checked
against Atlara's public
[model catalogue](https://api.atlara.ai/v1/model-catalogue) (no key needed) on
November 29, 2026.

Atlara's model list carries IDs only and also includes the workspace's image,
audio and embedding models. A listed ID that the table above does not describe
stays out of default pickers, but appears in `all` views and runs when you type or
configure it, for example `openclaw models set atlara/<model-id>`.

## Supported API surface

This integration uses HTTP Chat Completions with SSE streaming and function
tool calling. It does not send reasoning-effort controls, and it does not
integrate Atlara's image, audio or embedding endpoints.

Official references: [API docs](https://cloud.atlara.ai/docs),
[model catalogue](https://api.atlara.ai/v1/model-catalogue).
