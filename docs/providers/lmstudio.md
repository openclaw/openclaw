---
summary: "Run OpenClaw with LM Studio"
read_when:
  - You want to run OpenClaw with open source models via LM Studio
  - You want to set up and configure LM Studio
title: "LM Studio"
---

LM Studio runs llama.cpp (GGUF) or MLX models locally, as a GUI app or the headless `llmster`
daemon. For install and product docs, see [lmstudio.ai](https://lmstudio.ai/).

## Quick start

<Steps>
  <Step title="Install and start the server">
    Install LM Studio (desktop) or `llmster` (headless), then start the server:

    ```bash
    lms server start --port 1234
    ```

    Or run the headless daemon:

    ```bash
    lms daemon up
    ```

    Before setup, load a model in the app or run `lms load <model>`, even with
    [just-in-time loading](https://lmstudio.ai/docs/developer/core/ttl-and-auto-evict) enabled.

  </Step>
  <Step title="Set an API key if auth is enabled">
    ```bash
    export LM_API_TOKEN="your-lm-studio-api-token"
    ```

    If LM Studio authentication is disabled, leave the API key blank during setup. See
    [LM Studio Authentication](https://lmstudio.ai/docs/developer/core/authentication).

  </Step>
  <Step title="Run onboarding">
    ```bash
    openclaw onboard
    ```

    Choose `LM Studio`, then pick a model at the `Default model` prompt.

    The server URL prompt also accepts host shorthand such as `localhost:1234`.

    Setup offers a loaded model only if LM Studio reports tool training and at least 16K of
    context. It tests the model with a real reply before saving, and never downloads a model.

  </Step>
</Steps>

Change the default model later:

```bash
openclaw models set lmstudio/qwen/qwen3.5-9b
```

LM Studio model keys look like `qwen/qwen3.5-9b`. OpenClaw model refs add the provider:
`lmstudio/qwen/qwen3.5-9b`. Find a model's exact key in the `key` field of:

```bash
curl http://localhost:1234/api/v1/models
```

After installing another model in LM Studio, refresh OpenClaw's model list:

```bash
openclaw models list --provider lmstudio --refresh
```

Refresh adds discovered models and keeps the rows you configured. With
`models.mode: "replace"`, only configured models are listed.

## Non-interactive onboarding

Load your model before running either command:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health --auth-choice lmstudio
```

Or specify the connection details:

```bash
openclaw onboard \
  --non-interactive \
  --accept-risk \
  --skip-health \
  --auth-choice lmstudio \
  --custom-base-url http://localhost:1234/v1 \
  --lmstudio-api-key "$LM_API_TOKEN" \
  --custom-model-id qwen/qwen3.5-9b
```

For `--custom-model-id`, use the loaded model's key without the `lmstudio/` prefix. Pass
`--lmstudio-api-key` (or set `LM_API_TOKEN`) only for authenticated servers. `--custom-api-key` is
also accepted.

Add `--json` for a machine-readable result. A failure exits nonzero, returns a JSON error, and does
not change your provider configuration.

Interactive setup can also prompt for a preferred load context length. It applies to the discovered
models it saves, up to each model's maximum. The default output limit is half of that context, up to
32,768 tokens. For example, a 16K context gets 8K. Your existing `maxTokens` settings are kept.

## Configuration

<a id="thinking-compatibility" />
<a id="streaming-usage-compatibility" />
<a id="gemma-4-tool-call-recovery" />

### Chat transport and thinking

OpenClaw uses LM Studio's [Anthropic-compatible Messages API](https://lmstudio.ai/docs/developer/anthropic-compat/messages)
for chat, including models saved with `api: "openai-completions"`. Your server must provide
`/v1/messages`.

Thinking is either on or off. Every level above `off` turns it on, and LM Studio controls the
reasoning budget. When no level is requested, LM Studio keeps its own default.

Requests with a response schema use
[Chat Completions structured output](https://lmstudio.ai/docs/developer/openai-compat/structured-output)
instead. Set `compat.supportsJsonSchemaResponseFormat: false` on a model to keep them on Messages.

### Explicit configuration

```json5
{
  models: {
    providers: {
      lmstudio: {
        baseUrl: "http://localhost:1234/v1",
        apiKey: "${LM_API_TOKEN}",
        api: "openai-completions",
        models: [
          {
            id: "qwen/qwen3-coder-next",
            name: "Qwen 3 Coder Next",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128000,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

### Model instances and context

OpenClaw loads the model before a request and uses a loaded instance with enough context. Loading
can take up to `models.providers.lmstudio.timeoutSeconds` (default two minutes). Raise it for slow
cold loads.

If a load fails and every loaded instance is too small, OpenClaw reports the model and the context it
needs. Wait for loading to finish in LM Studio and retry, or lower the model's `contextTokens`.

This also applies to embedding models. If your embedding index was built under an instance name
instead of the model key, OpenClaw rebuilds it, so the first search can take longer.

### Disabling preload

To let LM Studio control loading with just-in-time (JIT) loading, idle TTL, and auto-evict, turn
off preloading:

```json5
{
  models: {
    providers: {
      lmstudio: {
        baseUrl: "http://localhost:1234/v1",
        api: "openai-completions",
        params: { preload: false },
        models: [{ id: "qwen/qwen3.5-9b", name: "Qwen 3.5 9B" }],
      },
    },
  },
}
```

With preload off, use the model key for embeddings, not an instance name. Reassigning an instance
name can otherwise mix embeddings from different models.

### LAN or tailnet host

Use the LM Studio host's reachable address, keep `/v1`, and make sure LM Studio is bound beyond
loopback on that machine:

```json5
{
  models: {
    providers: {
      lmstudio: {
        baseUrl: "http://gpu-box.local:1234/v1",
        apiKey: "lmstudio",
        api: "openai-completions",
        models: [{ id: "qwen/qwen3.5-9b", name: "Qwen 3.5 9B" }],
      },
    },
  },
}
```

OpenClaw trusts the configured endpoint, including loopback, LAN, and tailnet hosts, but not
metadata or link-local addresses. Requests to a different private host or port need
`models.providers.<id>.request.allowPrivateNetwork: true`. Set it to `false` to remove the default
trust.

## Troubleshooting

### Context overflow

For guided setup, load a tool-capable model with a context length of at least 32,768 tokens. If
setup asks for more context, reload the model in LM Studio with a larger context length and try again.

When a prompt exceeds the loaded context, OpenClaw
[compacts the session and retries](/concepts/compaction). If a single message is too large, shorten
it or load the model with a larger context.

### Embedding model fails to load on a small host

Memory indexing fails with `Model is unloaded` when LM Studio cannot allocate the embedding model's
context. Set a small `contextTokens` in the model entry:

```json5
{
  models: {
    providers: {
      lmstudio: {
        models: [
          {
            id: "text-embedding-qwen3-embedding-0.6b",
            name: "Qwen3 Embedding 0.6B",
            input: ["text"],
            contextWindow: 32768,
            contextTokens: 1024,
          },
        ],
      },
    },
  },
}
```

Then rebuild the index with `openclaw memory index --force`. Choose a context that also fits your queries. LM Studio can truncate oversized inputs and still return a vector.

To skip LM Studio for embeddings, [llmman](/providers/llmman#advanced-configuration) sizes the
embedding context per daemon with `LLMMAN_CONTEXT_LENGTH`.

### Model discovery failures

If OpenClaw reports an unavailable catalog or rejected authentication, restore the server connection
or correct its credentials, then refresh the model list. Models you configured explicitly stay
available.

### Server answers without an LM Studio model list

Check the base URL. It must point to an LM Studio server that serves the native `/api/v1/models`
endpoint. A sign-in page or an OpenAI-compatible model list does not work. Then rerun setup.

### LM Studio not detected

Make sure LM Studio is running:

```bash
lms server start --port 1234
```

If authentication is enabled, also set `LM_API_TOKEN`. Verify the API is reachable:

```bash
curl http://localhost:1234/api/v1/models
```

### Authentication errors (HTTP 401)

- Check that `LM_API_TOKEN` matches the key configured in LM Studio.
- See [LM Studio Authentication](https://lmstudio.ai/docs/developer/core/authentication).
- If the server does not require authentication, leave the key blank during setup.

## Related

- [Model selection](/concepts/model-providers)
- [Ollama](/providers/ollama)
- [Local models](/gateway/local-models)
