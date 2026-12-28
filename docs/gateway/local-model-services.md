---
summary: "Start local model servers on demand before OpenClaw model and embedding requests"
read_when:
  - You want OpenClaw to start a local model server only when its model or embedding provider is selected
  - You run ds4, llmman, vLLM, llama.cpp, MLX, or another OpenAI-compatible local server
  - You need to control cold start, readiness, and idle shutdown for local providers
title: "Local model services"
---

OpenClaw can start a local model server when a request needs it, and stop it when it is idle. Set `models.providers.<id>.localService` on the provider.

## How it works

1. A chat or embedding request selects the provider.
2. OpenClaw checks `healthUrl`. If a server already answers, OpenClaw uses it, even if something else started it.
3. Otherwise, OpenClaw runs `command` and waits up to `readyTimeoutMs`.
4. If you set `idleStopMs`, OpenClaw stops the server after that much idle time. It stops only servers it started, and never during a request.

The server runs as a child process of OpenClaw. OpenClaw does not install a system service for it.

If the server fails to start or crashes during a reply, the error shows its exit code and its last output, with secrets removed. OpenClaw does not restart it again in the same turn, but it can use a [fallback model](/concepts/model-failover). For embeddings, see `openclaw memory status --deep`. A hung server is replaced after the requests that use it time out.

## Managed llama.cpp

The [llama.cpp plugin](/plugins/llama-cpp) writes this config for you, for both chat and local embeddings. Run its setup on each Gateway host. Do not copy the generated command to another machine.

If the Gateway crashed and its old llama.cpp server still runs, startup can report the PID. Stop that process and retry. On Apple silicon Macs, OpenClaw usually cleans it up by itself.

## Config shape

```json5
{
  models: {
    providers: {
      local: {
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKey: "local-model",
        api: "openai-completions",
        timeoutSeconds: 300,
        localService: {
          command: "/absolute/path/to/server",
          args: ["--host", "127.0.0.1", "--port", "8000"],
          cwd: "/absolute/path/to/working-dir",
          env: { LOCAL_MODEL_CACHE: "/absolute/path/to/cache" },
          healthUrl: "http://127.0.0.1:8000/v1/models",
          readyTimeoutMs: 180000,
          idleStopMs: 0,
        },
        models: [
          {
            id: "my-local-model",
            name: "My Local Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 131072,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

Set `timeoutSeconds` on the provider, not in `localService`, so that slow starts and long replies do not time out. Set `healthUrl` if your server does not answer at `/models` under the base URL.

### Authenticated readiness checks

If `healthUrl` needs the API key from `apiKey` or a saved profile, keep it on the same scheme, host, and port as `baseUrl`. For example, with the config above, use `http://127.0.0.1:8000/v1/models` if the server supports it, or proxy the check through that origin.

If readiness must stay on another port or host, configure a limited credential in `models.providers.<id>.headers` or, for chat, `models.providers.<id>.request.headers` or `models.providers.<id>.request.auth` (custom header or explicit bearer). Both servers receive that header, so trust both endpoints. OpenClaw compares the final name and value against provider configuration at dispatch, including SecretRef values. It does not forward model-only headers, caller overrides, or implicit API keys to a separate origin.

The configured health check keeps representation headers such as `Content-Type` but omits POST framing (`Content-Length` and `Transfer-Encoding`). If a separate check returns HTTP 401 or 403 after OpenClaw withheld an implicit key, OpenClaw checks `/models` under `baseUrl` with that key.

A proxy can serve a static model list while its backend is down. When discovery succeeds without having signaled the outage, OpenClaw also checks the pending chat or OpenAI-compatible embedding path with a bodyless `HEAD`. A refused connection or HTTP 502, 503 or 504 starts the service and waits for it to respond. Neither API check follows redirects. Unsupported discovery or `HEAD` does not prevent inference, and OpenClaw does not replay the POST.

If the proxy answers both checks itself, use a backend-aware `healthUrl` on the API origin or a limited readiness credential. OpenClaw cannot infer backend health from proxy-generated responses alone.

## Fields

| Field            | Required | Description                                                                                                                          |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `command`        | yes      | Absolute executable path. `PATH` is not searched.                                                                                    |
| `args`           | no       | Process arguments. They are not run through a shell.                                                                                 |
| `cwd`            | no       | Working directory for the process.                                                                                                   |
| `env`            | no       | Extra environment variables for the process.                                                                                         |
| `healthUrl`      | no       | Readiness URL. Defaults to `baseUrl` with `/models` appended (`http://127.0.0.1:8000/v1` becomes `http://127.0.0.1:8000/v1/models`). |
| `readyTimeoutMs` | no       | How long to wait for the server to start. Default: `120000`. Also applies when `memory_search` starts it.                            |
| `idleStopMs`     | no       | Idle shutdown delay for an OpenClaw-started process. `0` or omitted keeps it alive until OpenClaw exits.                             |

## llmman example

```json5
{
  agents: {
    defaults: {
      model: { primary: "llmman/qwen3.8" },
    },
  },
  models: {
    mode: "merge",
    providers: {
      llmman: {
        baseUrl: "http://127.0.0.1:17434/v1",
        apiKey: "${LLMMAN_API_KEY}",
        api: "openai-completions",
        timeoutSeconds: 300,
        localService: {
          command: "/opt/homebrew/bin/llmman",
          args: ["serve"],
          env: { LLMMAN_CONTEXT_LENGTH: "65536" },
          healthUrl: "http://127.0.0.1:17434/v1/models",
          readyTimeoutMs: 180000,
          idleStopMs: 0,
        },
        models: [
          {
            id: "qwen3.8",
            name: "Qwen3.8 (llmman)",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 65536,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

Use the path from `which llmman` as `command`, and set `LLMMAN_API_KEY=llmman-local` in `~/.openclaw/.env`. llmman has no `/health` route, so use `/v1/models` as `healthUrl`. Keep it on the default `127.0.0.1`; on any other address it needs `LLMMAN_API_KEYS`. See [llmman](/providers/llmman) for the full setup.

## ds4 example

```json5
{
  models: {
    providers: {
      ds4: {
        baseUrl: "http://127.0.0.1:18000/v1",
        apiKey: "ds4-local",
        api: "openai-completions",
        timeoutSeconds: 300,
        localService: {
          command: "<DS4_DIR>/ds4-server",
          args: [
            "--model",
            "<DS4_DIR>/ds4flash.gguf",
            "--host",
            "127.0.0.1",
            "--port",
            "18000",
            "--ctx",
            "32768",
            "--tokens",
            "128",
          ],
          cwd: "<DS4_DIR>",
          healthUrl: "http://127.0.0.1:18000/v1/models",
          readyTimeoutMs: 300000,
          idleStopMs: 0,
        },
        models: [],
      },
    },
  },
}
```

Full setup, context sizing, and verification commands: [ds4](/providers/ds4).

## Related

<CardGroup cols={2}>
  <Card title="Local models" href="/gateway/local-models" icon="server">
    Local model setup, provider choices, and safety guidance.
  </Card>
  <Card title="llmman" href="/providers/llmman" icon="cpu">
    Local models, hybrid local + hosted routing, and on-demand startup with llmman.
  </Card>
</CardGroup>
