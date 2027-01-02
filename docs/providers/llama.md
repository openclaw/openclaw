---
summary: "Use local models from the Llama app, llama.cpp's desktop app"
read_when:
  - You want to use the Llama app with OpenClaw
  - You want to run local GGUF models without managing llama-server yourself
title: "Llama"
---

[Llama](https://llama.app) is llama.cpp's desktop app for macOS and Windows. It
downloads GGUF models from Hugging Face and serves them through llama-server at
`http://127.0.0.1:9931/v1`. OpenClaw's `llama-app` provider discovers the models
you have in the app and uses its OpenAI-compatible API.

## Quick start

### Install Llama and download a model

Install Llama from [llama.app](https://llama.app) and download a chat model in
the app. Llama loads a model on its first request and unloads it when idle, so
the app only needs to be running.

OpenClaw's system prompt and tools take about 16K tokens before your first
message. In Llama, give the model a context size of at least 32K.

### Connect OpenClaw

The provider ships with OpenClaw, in the bundled [llama.cpp plugin](/plugins/llama-cpp).

Run `openclaw onboard` and choose **Llama**. Guided setup detects the running
app and offers its models, preferring one already loaded in the app.

To open onboarding with Llama preselected:

```bash
openclaw onboard --auth-choice llama-app
```

Accept the default URL and answer No when asked whether the server requires an
API key.

If setup identifies Llama on the Gateway computer but finds no usable chat
model, leave setup open. If the Gateway runs on this Mac, choose **Choose a model in Llama**
when available. This opens recommendations without starting a download.
You can also open Llama from the menu bar on the Gateway Mac.
Review the model size under **Recommended for your Mac** before you select a
chat model. Selecting a recommendation starts the download. If no recommendation
appears, choose **Browse models**. On Windows, choose a chat model in Llama.

After the download finishes, choose **Check for models** in OpenClaw. Review
the model ID and choose **Use** with the model name, or **Cancel**. The CLI
defaults to **Cancel** at this step. OpenClaw does not start or cancel downloads.

If Llama is still downloading, wait for it to finish before checking again. If
Llama stops responding, reopen it on the Gateway computer and check again.
If access is denied, check the server address and API key before restarting setup.

Model references use the `llama-app/` prefix with the model's ID in the app:

```bash
openclaw models list --provider llama-app
openclaw models set "llama-app/ggml-org/gemma-4-E4B-it-GGUF:Q8_0"
```

OpenClaw lists models live from the app, so models you add in Llama appear
without rerunning setup.

## Non-interactive onboarding

```bash
openclaw onboard \
  --non-interactive \
  --accept-risk \
  --skip-health \
  --auth-choice llama-app \
  --custom-model-id "ggml-org/gemma-4-E4B-it-GGUF:Q8_0"
```

Omit `--custom-model-id` to pick a model automatically. If you changed the port
in Llama's settings, pass `--custom-base-url http://127.0.0.1:<port>/v1`.

## Troubleshooting

- **Llama isn't reachable:** open the Llama app. If you changed its port, update
  `models.providers.llama-app.baseUrl` or rerun setup with the new URL.
- **Context overflow:** increase the model's context size in Llama, then retry.
- **Llama is running but setup offers no model:** download a chat model in Llama,
  then check again in OpenClaw. On macOS, open the Llama menu and choose a chat
  model under **Recommended for your Mac**. You don't need to load it first.

## Related

- [llama.cpp](/plugins/llama-cpp), to run and manage llama-server yourself
- [Local models](/gateway/local-models)
- [Model selection](/concepts/models)
