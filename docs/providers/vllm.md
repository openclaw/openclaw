---
summary: "Run OpenClaw with vLLM (OpenAI-compatible local server)"
read_when:
  - You want to run OpenClaw against a local vLLM server
  - You want OpenAI-compatible /v1 endpoints with your own models
title: "vLLM"
---

vLLM serves open-source models through an **OpenAI-compatible** HTTP API. OpenClaw can **auto-discover** the models your server offers.

| Property         | Value                                    |
| ---------------- | ---------------------------------------- |
| Provider ID      | `vllm`                                   |
| API              | `openai-completions` (OpenAI-compatible) |
| Auth             | `VLLM_API_KEY` environment variable      |
| Default base URL | `http://127.0.0.1:8000/v1`               |

## Getting started

<Steps>
  <Step title="Start vLLM with an OpenAI-compatible server">
    Your base URL must expose `/v1` endpoints (`/v1/models`, `/v1/chat/completions`). Start the server with the model you want to serve:

    ```bash
    vllm serve <model-id>
    ```

    See the [vLLM online serving docs](https://docs.vllm.ai/en/latest/serving/online_serving/) for flags. The default base URL is `http://127.0.0.1:8000/v1`.

  </Step>
  <Step title="Set the API key environment variable">
    Any non-empty value works if your server does not enforce auth:

    ```bash
    export VLLM_API_KEY="vllm-local"
    ```

  </Step>
  <Step title="Select a model">
    Replace with one of your vLLM model IDs:

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "vllm/your-model-id" },
        },
      },
    }
    ```

  </Step>
  <Step title="Check available models">
    ```bash
    openclaw models list --refresh --provider vllm
    ```
  </Step>
</Steps>

<Tip>
For non-interactive setup, pass the base URL, key, and model directly:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --mode local \
  --auth-choice vllm \
  --custom-base-url "http://127.0.0.1:8000/v1" \
  --custom-api-key "vllm-local" \
  --custom-model-id "your-model-id"
```

</Tip>

## Model discovery (implicit provider)

When `VLLM_API_KEY` is set (or an auth profile exists) and `models.providers.vllm` is **not** defined, OpenClaw lists the models from `http://127.0.0.1:8000/v1/models`.

If you define `models.providers.vllm`, OpenClaw uses only the models you declare. Add `"vllm/*": {}` to `agents.defaults.models` to also include every model that server advertises:

```json5
{
  agents: {
    defaults: {
      models: {
        "vllm/*": {},
      },
    },
  },
}
```

OpenClaw marks a discovered model as reasoning when it recognizes the ID, for example `deepseek-ai/DeepSeek-V4-Flash` or `Qwen/Qwen3-32B`. Other IDs, including renamed aliases like `yk_deepseek_v4`, start with `reasoning: false`, which disables thinking. To enable it, set `reasoning: true` in `models.providers.vllm.models`.

### Serving context limits

OpenClaw reads the server's `max_model_len` during discovery and never exceeds it, even when you set a larger `contextWindow` or `contextTokens`. Smaller configured limits still apply. A manual provider configuration without `"vllm/*"` does not check the server.

After you change vLLM's serving limit, run `openclaw models list --refresh --provider vllm`. New turns then use the new limit.

## Explicit configuration

Configure the provider explicitly when vLLM runs on a different host or port, needs a real API key, or when you want to set `contextWindow` or `maxTokens`:

```json5
{
  models: {
    providers: {
      vllm: {
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKey: "${VLLM_API_KEY}",
        api: "openai-completions",
        timeoutSeconds: 600, // Optional: allow ten minutes for cold starts
        models: [
          {
            id: "your-model-id",
            name: "Local vLLM Model",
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

## Advanced configuration

### Realtime Talk with vLLM-Omni

Use a named Talk provider entry for a vLLM-Omni Realtime duplex endpoint. You
choose the entry name (here `haru`). This is separate from the vLLM chat provider.

```json5
{
  talk: {
    realtime: {
      provider: "haru", // Change to "openai" to switch providers.
      transport: "gateway-relay",
      providers: {
        openai: { model: "gpt-realtime-2.1" },
        haru: {
          protocol: "vllm-omni-duplex",
          model: "higurashi-ai/Haru-4B",
          baseUrl: "ws://localhost:8000/v1/realtime",
          turnDetection: "none",
          audio: {
            input: { encoding: "pcm_f32le", primeSilenceSamples: 3200 },
          },
        },
      },
    },
  },
}
```

Set the model on each provider entry, because a top-level `talk.realtime.model`
overrides them all. `baseUrl` is the full WebSocket endpoint. If the server
requires a bearer token, set `providers.haru.apiKey`; OpenClaw does not reuse your
OpenAI credentials.

| Setting under the provider entry  | Supported values                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------- |
| `protocol`                        | `vllm-omni-duplex`                                                                  |
| `turnDetection`                   | `none` (default) for model-managed turns, or `server-vad` for servers supporting it |
| `audio.input.encoding`            | `pcm16` (default) or `pcm_f32le`                                                    |
| `audio.input.sampleRateHz`        | 8,000–48,000 Hz; default 24,000                                                     |
| `audio.input.primeSilenceSamples` | Startup silence at the input sample rate; default 0                                 |
| `audio.input.frameSamples`        | Fixed input chunk size, only if your server requires it; 1 sample to 1 second       |
| `audio.output.encoding`           | `pcm16` (default) or `g711_ulaw`                                                    |
| `audio.output.sampleRateHz`       | 8,000–48,000 Hz for PCM16 (default 24,000); 8,000 Hz for μ-law                      |

If you set both, `primeSilenceSamples` must be a multiple of `frameSamples`.

This supports direct spoken conversation only, not agent tools or agent consults.

### Prioritize interactive requests

When interactive and background work share one vLLM engine, enable native
priority scheduling on the server:

```bash
vllm serve <model-id> --scheduling-policy priority
```

Then opt in for that model in OpenClaw:

```json5
{
  agents: {
    defaults: {
      models: {
        "vllm/your-model-id": { params: { priorityScheduling: true } },
      },
    },
  },
}
```

`priorityScheduling` is off by default. Set it on each `vllm/*` model that should
use it; agent-specific model params can override it. Fallback models do not
inherit it.

| Request                                        | Native `priority` |
| ---------------------------------------------- | ----------------: |
| Interactive user turn or manual `/compact`     |            `-100` |
| Delegated or unclassified work                 |               `0` |
| Cron, heartbeat, memory, or helper completions |             `100` |

Lower numbers run first when the server is busy. When enabled, these values
replace any `extraBody.priority` or `extra_body.priority` you set. See the
[vLLM scheduler reference](https://docs.vllm.ai/en/stable/api/vllm/config/scheduler/).

vLLM rejects nonzero priorities without priority scheduling. Before you switch the
server back to its default scheduler, turn off `priorityScheduling` and remove any
nonzero priority overrides.

### Report prompt-cache hits

vLLM reuses cached prompt prefixes by default, but its usage payload reports
cached prompt tokens only when the server runs with:

```bash
vllm serve <model-id> --enable-prompt-tokens-details
```

OpenClaw then maps `usage.prompt_tokens_details.cached_tokens` to `cacheRead`
and reports the uncached remainder as input. Without the flag, `cacheRead`
stays `0` even when vLLM's own prefix-cache metrics show hits. See
[Prompt caching](/reference/prompt-caching).

<AccordionGroup>

  <Accordion title="Qwen thinking controls">
    For Qwen models, set `compat.thinkingFormat: "qwen-chat-template"` on the model entry. `/think` then offers `off` (default) and `on`.

    ```json5
    {
      models: {
        providers: {
          vllm: {
            models: [
              {
                id: "Qwen/Qwen3-8B",
                name: "Qwen3 8B",
                reasoning: true,
                compat: { thinkingFormat: "qwen-chat-template" },
              },
            ],
          },
        },
      },
    }
    ```

    | Key under `compat`          | Use                                                                                                           |
    | --------------------------- | ------------------------------------------------------------------------------------------------------------- |
    | `thinkingFormat`            | `"qwen-chat-template"` sends `chat_template_kwargs.enable_thinking`; `"qwen"` sends a top-level `enable_thinking`, as DashScope expects |
    | `supportedReasoningEfforts` | Effort levels your template accepts, for example `["low", "medium", "xhigh"]`. `/think` then offers them plus `off` |
    | `reasoningEffortMap`        | Maps OpenClaw levels to your template's own names, for example `{ low: "LOW", high: "HIGH" }`. Names are case-sensitive |
    | `supportsReasoningEffort`   | `false` keeps thinking as on or off only                                                                      |

    `params.extra_body` on the model overrides these request values.

  </Accordion>

  <Accordion title="DeepSeek V4 thinking controls">
    For model IDs containing `deepseek-v4` or `deepseek_v4`, set `reasoning: true` on the model entry. `/think` then controls the DeepSeek chat template. The template accepts `low`, `medium`, `high`, `max`, or an integer from 1 to 100. To send an integer, map a level to it, for example `thinkingLevelMap: { medium: "50" }`.

    Your own `chat_template_kwargs` and `params.extra_body` take precedence, as does an explicit Qwen `thinkingFormat`.

  </Accordion>

  <Accordion title="Nemotron 3 thinking controls">
    For Nemotron 3 models (including served-name aliases such as `vllm/yk_nemotron-3-super`) with thinking off, the bundled plugin sends:

    ```json
    {
      "chat_template_kwargs": {
        "enable_thinking": false,
        "force_nonempty_content": true
      }
    }
    ```

    To customize these values, set `chat_template_kwargs` under the model params. If you also set `params.extra_body.chat_template_kwargs`, that value wins because `extra_body` is the last request-body override.

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "vllm/nemotron-3-super": {
              params: {
                chat_template_kwargs: {
                  enable_thinking: false,
                  force_nonempty_content: true,
                },
              },
            },
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Qwen tool calls appear as text">
    The assistant prints raw JSON or XML such as `{"name":"read","arguments":...}`, or tools never run. First confirm that vLLM was started with the right tool-call parser and chat template for the model. vLLM documents `hermes` for Qwen2.5 models and `qwen3_xml` for Qwen3-Coder models.

    Some Qwen/vLLM combinations return structured tool calls only when the request uses `tool_choice: "required"`. Force it per model with `params.extra_body`:

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "vllm/Qwen-Qwen2.5-Coder-32B-Instruct": {
              params: {
                extra_body: {
                  tool_choice: "required",
                },
              },
            },
          },
        },
      },
    }
    ```

    Replace the model id with the exact id from `openclaw models list --provider vllm`, or apply the same override from the CLI:

    ```bash
    openclaw config set agents.defaults.models '{"vllm/Qwen-Qwen2.5-Coder-32B-Instruct":{"params":{"extra_body":{"tool_choice":"required"}}}}' --strict-json --merge
    ```

    This forces a tool call on every turn that has tools, so use it only on a dedicated model entry. Do not apply it to all vLLM models, and do not combine it with a proxy that converts assistant text into executable tool calls.

  </Accordion>

</AccordionGroup>

## Troubleshooting

<AccordionGroup>
  <Accordion title="Slow first response or remote server timeout">
    For large local models or remote hosts, set a request timeout on the provider:

    ```json5
    {
      models: {
        providers: {
          vllm: {
            baseUrl: "http://192.168.1.50:8000/v1",
            apiKey: "${VLLM_API_KEY}",
            api: "openai-completions",
            timeoutSeconds: 600,
            models: [{ id: "your-model-id", name: "Local vLLM Model" }],
          },
        },
      },
    }
    ```

    `timeoutSeconds: 600` allows ten minutes each for connecting, the first event, and gaps between chunks, not for the total duration. The default is 300 seconds for the first event. The gap limit is also 300 seconds, except on loopback, private LAN, tailnet, and `.local` endpoints, which have none. Set `remote: true` on the provider to use the timing for hosted endpoints instead. A lower agent or run timeout still applies.

  </Accordion>

  <Accordion title="Server not reachable">
    Check that the vLLM server is running and accessible:

    ```bash
    curl http://127.0.0.1:8000/v1/models
    ```

    If you see a connection error, verify the host, port, and that vLLM started in OpenAI-compatible server mode.

    OpenClaw allows requests to the exact `models.providers.vllm.baseUrl` origin on loopback, LAN, and Tailscale. Set `models.providers.vllm.request.allowPrivateNetwork: true` only when requests must reach another private origin, or `false` to block private addresses. Metadata and link-local addresses stay blocked unless you opt in.

  </Accordion>

  <Accordion title="Auth errors on requests">
    Set a real `VLLM_API_KEY` that matches your server configuration. If the server does not enforce auth, any non-empty value works.

  </Accordion>

  <Accordion title="No models discovered">
    Auto-discovery requires `VLLM_API_KEY` to be set. If you have defined `models.providers.vllm`, OpenClaw uses only your declared models unless `agents.defaults.models` includes `"vllm/*": {}`.
  </Accordion>

</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Model selection" href="/concepts/model-providers" icon="layers">
    Choosing providers, model refs, and failover behavior.
  </Card>
  <Card title="OpenAI" href="/providers/openai" icon="bolt">
    Native OpenAI provider and OpenAI-compatible route behavior.
  </Card>
  <Card title="OAuth and auth" href="/gateway/authentication" icon="key">
    Auth details and credential reuse rules.
  </Card>
  <Card title="Troubleshooting" href="/help/troubleshooting" icon="wrench">
    Common issues and how to resolve them.
  </Card>
</CardGroup>
