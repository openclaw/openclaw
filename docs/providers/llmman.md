---
summary: "Run OpenClaw with llmman (local models, hosted providers, and hybrid local + hosted routing)"
read_when:
  - You want to run OpenClaw against local GGUF or safetensors models through llmman
  - You want hybrid inference that keeps small requests local and overflows large ones to a hosted model
  - You need llmman setup, configuration, vision, or troubleshooting guidance
title: "llmman"
---

[llmman](https://github.com/llmmanorg/llmman) pulls models as OCI artifacts from
any registry or Hugging Face and serves them through upstream engines:
`llama-server` for GGUF, `vllm` or `mlx-lm` for safetensors. One daemon exposes
Ollama-, OpenAI-, and Anthropic-compatible APIs and can forward requests to
hosted providers. OpenClaw uses the `openai-completions` adapter on `/v1`.

| Mode              | What it uses                                                                                          |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| Local only        | `llmman serve` on the Gateway host or LAN, serving pulled models such as `qwen3.8`                    |
| Hybrid            | One `llmman.hybrid/<local>,<provider>/<model>` ref; llmman picks the local or hosted side per request |
| Hosted via llmman | `llmman.provider/<provider>/<model>` refs; llmman forwards to a hosted provider                       |

| Property         | Value                                                                         |
| ---------------- | ----------------------------------------------------------------------------- |
| Provider id      | `llmman` (bundled; manual config: `models.providers.llmman`)                  |
| API              | OpenAI-compatible (`api: "openai-completions"`)                               |
| Default base URL | `http://127.0.0.1:17434/v1`                                                   |
| Auth             | none on loopback; off loopback a key is required, sent as the `apiKey` bearer |
| Reference model  | `qwen3.8` (Qwen3.8 27B, vision-capable, 262,144-token native context)         |

This page was verified against [llmman v0.1.334](https://github.com/llmmanorg/llmman/releases/tag/v0.1.334);
authentication behavior reflects [v0.1.552](https://github.com/llmmanorg/llmman/releases/tag/v0.1.552).

## Auth rules

- **Loopback, no keys configured:** llmman needs no key. OpenClaw still needs a
  non-empty `apiKey` on the provider entry. This page uses
  `LLMMAN_API_KEY=llmman-local` with `apiKey: "${LLMMAN_API_KEY}"`; a literal
  `apiKey: "llmman-local"` also works.
- **`LLMMAN_API_KEYS` set:** llmman enforces it on every bind, including
  loopback. Set OpenClaw's `LLMMAN_API_KEY` to that key; `llmman-local` gets a `401`.
- **Bound off loopback:** llmman 0.1.386+ refuses to start without
  `LLMMAN_API_KEYS`. Never use `LLMMAN_AUTH=off` on a public interface.
- **Hybrid and hosted refs:** llmman forwards OpenClaw's bearer to the hosted
  provider as its API key, except the literal placeholder `llmman`, which tells
  the daemon to use its own key. See [Hosted-provider key](#hosted-provider-key).
- **Env substitution:** `${LLMMAN_API_KEY}` resolves from the Gateway process
  environment or `~/.openclaw/.env`. If it is missing, OpenClaw logs a config
  warning and treats the provider as unavailable. See [Environment](/help/environment).

## Getting started

In the Control UI, you can pick **llmman** under **Models** → **Add provider**
and enter `llmman-local` (or a key from `LLMMAN_API_KEYS`). For a server on
another host, use the manual config below.

<Steps>
  <Step title="Install llmman">
    ```bash
    curl -fsSL https://llmmanorg.github.io/install.sh | sh   # Linux, macOS
    brew install llmmanorg/tap/llmman                         # Homebrew
    ```

    Windows: `irm https://llmmanorg.github.io/install.ps1 | iex` or `winget install llmmanorg.llmman`. Also: `cargo binstall llmman`.

  </Step>
  <Step title="Pull a model and start the server">
    ```bash
    llmman pull qwen3.8
    llmman serve
    ```

    Bare names such as `qwen3.8` resolve to `docker.io/ai/<name>:latest`, `owner/repo` to `hf.co/owner/repo`, and full references (`ghcr.io/...`, `hf.co/...`) are used as-is.

    `llmman serve` listens on `127.0.0.1:17434` (an optional model argument preloads it), loads a model on its first request, and unloads it after five idle minutes. GPU acceleration is auto-detected. Tune the daemon with `LLMMAN_HOST`, `LLMMAN_CONTEXT_LENGTH`, and `LLMMAN_KEEP_ALIVE` (see [Advanced configuration](#advanced-configuration)).

    llmman uses up to 262,144 tokens of context, capped to the model's trained context. `llmman ps` shows the context a loaded model got; keep OpenClaw's `contextWindow` at or below it.

  </Step>
  <Step title="Verify the server">
    ```bash
    curl http://127.0.0.1:17434/api/version
    curl http://127.0.0.1:17434/v1/models
    llmman ps
    ```

    There is no `/health` route. `/v1/models` lists ids such as `docker.io/ai/qwen3.8:latest`; requests can use that form or the short name.

  </Step>
  <Step title="Set the marker credential">
    Add to `~/.openclaw/.env` (or export in the Gateway's shell):

    ```bash
    LLMMAN_API_KEY=llmman-local
    ```

  </Step>
  <Step title="Add the provider and select the model">
    Add the config below, then:

    ```bash
    openclaw models list --provider llmman
    openclaw models set llmman/qwen3.8
    ```

  </Step>
</Steps>

`llmman launch openclaw --model qwen3.8` bootstraps a first-run install with
non-interactive onboarding. It applies only when no `openclaw.json` exists.

## Full config example

```json5
{
  agents: {
    defaults: {
      model: { primary: "llmman/qwen3.8" },
      models: {
        "llmman/qwen3.8": { alias: "Qwen3.8 (llmman)" },
      },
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

`models.mode: "merge"` keeps hosted providers available as fallbacks.
`timeoutSeconds` covers connection, headers, and body streaming for this
provider's requests, giving cold model loads room. Prefer it over raising the
agent runtime timeout.

## Model discovery

With a saved key and no `models.providers.llmman` entry, OpenClaw discovers
models from `http://127.0.0.1:17434/v1/models`. Display names drop
`docker.io/ai/` and `:latest`; ids are unchanged. A `models.providers.llmman`
entry takes precedence: only its declared models are used, unless
`agents.defaults.models` also has `"llmman/*": {}`. Declare models with a
provider-local `id` (no `llmman/` prefix).

If discovery fails, OpenClaw keeps the last successful list. A successful empty
response clears it.

| Behavior     | Detail                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Model ids    | Short (`qwen3.8`, `qwen3.5:9b`), Hugging Face (`unsloth/Qwen3.5-0.8B-GGUF`), or fully qualified (`docker.io/ai/qwen3.8:latest`)             |
| Default tag  | `:latest` when omitted                                                                                                                      |
| Capabilities | `llmman show <model>` reports `vision` when a companion `mmproj` projector is present; mark such models `input: ["text", "image"]`          |
| Reasoning    | Set `reasoning: true` for thinking models such as Qwen3.8; llmman returns thinking as `reasoning_content`                                   |
| Context      | `llmman show <model>` prints the trained context; `llmman ps` prints the running context                                                    |
| Costs        | All `0`; the hosted half of a hybrid or `llmman.provider/...` ref is billed by that provider (`llmman list --provider openai` shows prices) |

```bash
llmman list
llmman show qwen3.8
llmman pull qwen3.5:9b
openclaw models list --provider llmman
```

### Find a model that fits this machine

`llmman search` (0.1.509 and newer) searches Docker Hub and Hugging Face and shows a `FIT` for each row: the share of this machine's GPU memory, or RAM with no GPU, that the model's default download takes.

```bash
llmman search qwen3 -n 2
```

```text
NAME                                 PULLS     LIKES    UPDATED         FIT
docker.io/ai/qwen3                   951.8K    224      3 months ago    16%
docker.io/ai/qwen3.5                 902.6K    11       2 weeks ago     70%
hf.co/Qwen/Qwen3-4B-Instruct-2507    17.2M     1058     1 year ago      25%
hf.co/Qwen/Qwen3-14B                 13.2M     551      1 year ago      90%
```

Green is up to 60%, yellow up to 90%, red above, and `-` is unknown. `FIT` counts weights only, so leave room for the KV cache at your `LLMMAN_CONTEXT_LENGTH`. Names are fully qualified: paste one into `llmman pull`. `--registry docker` or `--registry hf` searches one registry.

### Pull a model from the Control UI

Administrators can pull models from **Settings > Models** → **Pull a model**. The
Gateway asks its configured llmman or Ollama server to download the model, so
it lands on that server's storage.

1. Choose the server (llmman is preselected when both or neither are configured).
2. Type a model ref, such as `qwen3.8`, `gemma4:e4b` or `hf.co/org/model`.
3. Press **Pull**.

The Gateway uses `models.providers.llmman.baseUrl` or
`models.providers.ollama.baseUrl`, otherwise `http://127.0.0.1:17434` or
`http://127.0.0.1:11434` (a trailing `/v1` is dropped). The pull sends no API
key; if the server requires one, run `llmman pull` on the host. Leaving the
Models page keeps the pull running; it does not resume after a disconnect.

- **llmman:** **Stop watching** (or disconnecting) stops progress reporting, but
  llmman may keep downloading. Check `llmman list` for the result.
- **Ollama:** **Cancel** (or disconnecting) stops the download.

After a successful pull, the model appears in the pickers.

### Smoke tests

These skip tools, memory, and session context:

```bash
LLMMAN_API_KEY=llmman-local \
  openclaw infer model run \
    --local \
    --model llmman/qwen3.8 \
    --prompt "Reply with exactly: pong" \
    --json

LLMMAN_API_KEY=llmman-local \
  openclaw infer model run \
    --local \
    --model llmman/gemma4:e4b \
    --prompt "Describe this image in one sentence." \
    --file ./photo.jpg \
    --json
```

`--file` accepts PNG, JPEG, or WebP. A full agent turn with tools is the real test:

```bash
openclaw agent --local --session-id llmman-smoke \
  --message "Read the file ./README.md with a tool and summarize it in one sentence."
```

If smoke tests pass but agent turns fail, see [Troubleshooting](#troubleshooting).

## Hybrid inference

llmman can pair a local and a hosted model under one name and choose a side per
request. The ref is `llmman.hybrid/<local>,<provider>/<model>`:

```text
llmman.hybrid/qwen3.8,openai/gpt-5.6-luna
```

Which side serves a request:

1. **`x-llmman-route: local` or `cloud`** header wins. Other values return `400`.
2. **Size.** A body larger than the local budget goes hosted. The budget is 4
   bytes per token of `LLMMAN_CONTEXT_LENGTH` (`1048576` bytes when unset);
   `LLMMAN_HYBRID_LOCAL_BYTES` sets it directly. `LLMMAN_HYBRID_LOCAL_BYTES=0`
   disables the size rule, as does `LLMMAN_CONTEXT_LENGTH=0` unless a positive
   `LLMMAN_HYBRID_LOCAL_BYTES` supplies a budget.
3. **Otherwise, local.**

If the local backend refuses a request as too large, llmman resends it to the
hosted side (except when pinned `local`). The daemon logs the side and reason for
every request.

### Hosted-provider key

<Tabs>
  <Tab title="OpenClaw presents the key (recommended)">
    Set the llmman provider's `apiKey` to the hosted provider's key. llmman forwards it per request and does not store it.

    ```bash
    # ~/.openclaw/.env
    LLMMAN_API_KEY=sk-...   # your OpenAI API key
    ```

  </Tab>
  <Tab title="llmman holds the key">
    Give the daemon its own key (`OPENAI_API_KEY` in its environment also works and overrides the config file):

    ```bash
    llmman config set providers.openai.api_key sk-...
    llmman serve
    ```

    ```bash
    # ~/.openclaw/.env
    LLMMAN_API_KEY=llmman
    ```

    The placeholder must be exactly `llmman`. llmman spends its own key only for loopback callers, so the daemon and Gateway must share a host.

  </Tab>
</Tabs>

### Hybrid config

```json5
{
  agents: {
    defaults: {
      model: { primary: "llmman/llmman.hybrid/qwen3.8,openai/gpt-5.6-luna" },
      models: {
        "llmman/llmman.hybrid/qwen3.8,openai/gpt-5.6-luna": { alias: "Qwen3.8 + Luna" },
        "llmman/qwen3.8": { alias: "Qwen3.8 local" },
      },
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
        models: [
          {
            id: "llmman.hybrid/qwen3.8,openai/gpt-5.6-luna",
            name: "Qwen3.8 + GPT-5.6 Luna (hybrid)",
            reasoning: true,
            input: ["text", "image"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 65536,
            maxTokens: 8192,
          },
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

Set `LLMMAN_CONTEXT_LENGTH=65536` in the daemon's environment to match. The
byte budget is fixed at daemon startup; OpenClaw's `contextWindow` does not
change it. Set the pair's `contextWindow` to the local model's context so most
turns stay local, or to the hosted window for fewer compactions and more hosted
traffic.

### Pinning a side

Provider-level `headers` apply to every request, so a second provider on the
same base URL can force one side:

```json5
{
  models: {
    providers: {
      llmman: {
        baseUrl: "http://127.0.0.1:17434/v1",
        apiKey: "${LLMMAN_API_KEY}",
        api: "openai-completions",
        models: [
          {
            id: "llmman.hybrid/qwen3.8,openai/gpt-5.6-luna",
            name: "Hybrid",
            input: ["text", "image"],
          },
        ],
      },
      "llmman-cloud": {
        baseUrl: "http://127.0.0.1:17434/v1",
        apiKey: "${LLMMAN_API_KEY}",
        api: "openai-completions",
        headers: { "x-llmman-route": "cloud" },
        models: [
          {
            id: "llmman.hybrid/qwen3.8,openai/gpt-5.6-luna",
            name: "Hybrid (hosted)",
            input: ["text", "image"],
          },
        ],
      },
    },
  },
  agents: {
    defaults: {
      model: {
        primary: "llmman/llmman.hybrid/qwen3.8,openai/gpt-5.6-luna",
        fallbacks: ["llmman-cloud/llmman.hybrid/qwen3.8,openai/gpt-5.6-luna"],
      },
    },
  },
}
```

Use `/model llmman-cloud/...` for a hosted turn, or
`headers: { "x-llmman-route": "local" }` for an entry that never leaves the machine.

### Hybrid versus OpenClaw fallbacks

| Mechanism                         | Decides                    | Switches on                                                    |
| --------------------------------- | -------------------------- | -------------------------------------------------------------- |
| llmman hybrid pair                | Per request, inside llmman | Request size versus local context, or an explicit route header |
| `agents.defaults.model.fallbacks` | Per turn, inside OpenClaw  | Provider errors, timeouts, rate limits, auth failures          |

They compose. Add a direct hosted fallback for when llmman is down:

```json5
{
  agents: {
    defaults: {
      model: {
        primary: "llmman/llmman.hybrid/qwen3.8,openai/gpt-5.6-luna",
        fallbacks: ["openai/gpt-5.6-luna"],
      },
    },
  },
}
```

### Hosted models through llmman

`llmman.provider/<provider>/<model>` forwards to a hosted provider with no local half:

```json5
{
  models: {
    providers: {
      llmman: {
        baseUrl: "http://127.0.0.1:17434/v1",
        apiKey: "${LLMMAN_API_KEY}",
        api: "openai-completions",
        models: [
          { id: "qwen3.8", name: "Qwen3.8 (llmman)", reasoning: true, input: ["text", "image"] },
          {
            id: "llmman.provider/openai/gpt-5.6-luna",
            name: "GPT-5.6 Luna via llmman",
            reasoning: true,
            input: ["text", "image"],
          },
        ],
      },
    },
  },
}
```

The hosted catalog comes from [models.dev](https://models.dev). `llmman providers`
shows which providers have a key; `llmman list --provider openai` lists models
and prices. For direct access, use the [OpenAI](/providers/openai) provider.

## Vision and image description

Models with a companion `mmproj` projector, such as `qwen3.8` and `gemma4:e4b`,
are vision-capable (`llmman show <model>` logs `found companion mmproj file`).
Mark them `input: ["text", "image"]`; OpenClaw rejects image requests for
models that are not.

```bash
llmman pull gemma4:e4b
openclaw infer image describe --file ./photo.jpg --model llmman/gemma4:e4b --json
```

`--model` must be a full `<provider/model>` ref. To make a llmman model the
default image-understanding model:

```json5
{
  agents: {
    defaults: {
      imageModel: {
        primary: "llmman/gemma4:e4b",
      },
    },
  },
  models: {
    providers: {
      llmman: {
        baseUrl: "http://127.0.0.1:17434/v1",
        apiKey: "${LLMMAN_API_KEY}",
        api: "openai-completions",
        models: [{ id: "gemma4:e4b", name: "Gemma 4 E4B (llmman)", input: ["text", "image"] }],
      },
    },
  },
  tools: {
    media: {
      image: {
        timeoutSeconds: 180,
      },
    },
  },
}
```

## Configuration

<Tabs>
  <Tab title="LAN llmman host">
    Start the server on the GPU box with `LLMMAN_HOST=0.0.0.0` and `LLMMAN_API_KEYS=<key>` (optionally `LLMMAN_CONTEXT_LENGTH=65536`), then set OpenClaw's `LLMMAN_API_KEY` to the same key:

    ```json5
    {
      models: {
        providers: {
          llmman: {
            baseUrl: "http://gpu-box.local:17434/v1",
            apiKey: "${LLMMAN_API_KEY}",
            api: "openai-completions",
            timeoutSeconds: 420,
            models: [
              {
                id: "qwen3.8",
                name: "Qwen3.8 (gpu-box)",
                reasoning: true,
                input: ["text", "image"],
                contextWindow: 65536,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
    }
    ```

    From Docker, use `http://host.docker.internal:17434/v1`; see [Docker networking](/install/docker/networking-and-storage#host-local-providers). Do not use "llmman holds the key" with a remote daemon.

  </Tab>

  <Tab title="On-demand startup">
    OpenClaw starts llmman when a `llmman/...` model is requested. `idleStopMs: 0` keeps it running until OpenClaw exits; a positive value stops it after that many idle milliseconds:

    ```json5
    {
      models: {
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
                contextWindow: 65536,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
    }
    ```

    `command` must be absolute (`which llmman`). `healthUrl` must be `/v1/models` or `/api/version`. See [Local model services](/gateway/local-model-services).

  </Tab>

  <Tab title="Small local profile">
    Custom `openai-completions` providers use [Tool Search](/tools/tool-search) automatically; `tools.toolSearch.mode` pins it. Cap context with `LLMMAN_CONTEXT_LENGTH=32768` on the daemon:

    ```json5
    {
      agents: {
        defaults: {
          model: { primary: "llmman/qwen3.8" },
        },
      },
      tools: {
        toolSearch: { mode: "tools" },
      },
      models: {
        providers: {
          llmman: {
            baseUrl: "http://127.0.0.1:17434/v1",
            apiKey: "${LLMMAN_API_KEY}",
            api: "openai-completions",
            models: [
              {
                id: "qwen3.8",
                name: "Qwen3.8 (llmman)",
                reasoning: true,
                input: ["text", "image"],
                contextWindow: 32768,
                contextTokens: 32768,
                maxTokens: 4096,
              },
            ],
          },
        },
      },
    }
    ```

    `compat.supportsTools: false` disables tools entirely; use it only when the model reliably fails on tool schemas. Prefer `tools.profile` or a per-agent tool policy for a narrower agent.

  </Tab>

  <Tab title="Multiple hosts">
    ```json5
    {
      models: {
        providers: {
          "llmman-fast": {
            baseUrl: "http://mini.local:17434/v1",
            apiKey: "${LLMMAN_API_KEY}",
            api: "openai-completions",
            models: [{ id: "qwen3.5:9b", name: "qwen3.5:9b", input: ["text"], contextWindow: 32768 }],
          },
          "llmman-large": {
            baseUrl: "http://gpu-box.local:17434/v1",
            apiKey: "${LLMMAN_API_KEY}",
            api: "openai-completions",
            timeoutSeconds: 420,
            models: [{ id: "qwen3.8", name: "qwen3.8", reasoning: true, input: ["text", "image"], contextWindow: 131072 }],
          },
        },
      },
      agents: {
        defaults: {
          model: {
            primary: "llmman-fast/qwen3.5:9b",
            fallbacks: ["llmman-large/qwen3.8"],
          },
        },
      },
    }
    ```

    Alternatively, `llmman config set aggregation.peers <host>,<host>` (or `LLMMAN_PEERS`) makes one daemon forward to peers behind a single endpoint.

  </Tab>

  <Tab title="Hugging Face or private registry">
    Pull with the full reference and use the same string as the model id:

    ```bash
    llmman pull hf.co/unsloth/Qwen3.5-0.8B-GGUF
    llmman pull ghcr.io/myorg/private-model:v1
    ```

    ```json5
    {
      models: {
        providers: {
          llmman: {
            baseUrl: "http://127.0.0.1:17434/v1",
            apiKey: "${LLMMAN_API_KEY}",
            api: "openai-completions",
            models: [
              { id: "hf.co/unsloth/Qwen3.5-0.8B-GGUF", name: "Qwen3.5 0.8B", input: ["text"] },
              { id: "ghcr.io/myorg/private-model:v1", name: "Private model", input: ["text"] },
            ],
          },
        },
      },
    }
    ```

    The agent ref is then `llmman/hf.co/unsloth/Qwen3.5-0.8B-GGUF`. Run `llmman login <registry>` first for private registries.

  </Tab>
</Tabs>

## Advanced configuration

<AccordionGroup>
  <Accordion title="Daemon environment variables">
    | Variable                    | Meaning                                                                                              |
    | --------------------------- | ---------------------------------------------------------------------------------------------------- |
    | `LLMMAN_HOST`               | Bind address (default `127.0.0.1:17434`)                                                             |
    | `LLMMAN_API_KEYS`           | Accepted keys; required off loopback                                                                 |
    | `LLMMAN_CONTEXT_LENGTH`     | Server context. GGUF: `--ctx-size`, `0` = trained context. vLLM: `--max-model-len`. Not used by `mlx_lm.server` |
    | `LLMMAN_NUM_PARALLEL`       | Parallel slots; multiplies `--ctx-size` so each slot keeps the full context                         |
    | `LLMMAN_HYBRID_LOCAL_BYTES` | Hybrid size budget in bytes; `0` disables the size rule                                              |
    | `LLMMAN_KEEP_ALIVE`         | Idle unload timer (default `5m`); `0` unloads after each request                                    |
    | `LLMMAN_MAX_LOADED_MODELS`  | Cap on loaded models; idle ones are evicted LRU, busy ones return `503`                              |
    | `LLMMAN_MAX_QUEUE`          | Pending-request cap before `503` (default `512`)                                                     |
    | `LLMMAN_LOAD_TIMEOUT`       | Load stall timeout (default `10m`)                                                                   |
    | `LLMMAN_LLM_LIBRARY`        | Backend: `cpu`, `cuda`, `cuda13`, `rocm`, `vulkan`, or `metal`                                       |
    | `LLMMAN_FLASH_ATTENTION`    | `on`, `off`, or `auto`                                                                               |
    | `LLMMAN_KV_CACHE_TYPE`      | `f16`, `q8_0`, or `q4_0`                                                                             |
    | `LLMMAN_SCHED_SPREAD`       | Split layers across GPUs                                                                             |
    | `LLMMAN_IGPU_ENABLE`        | Count integrated GPUs                                                                                |
    | `LLMMAN_PEERS`              | Peer daemons for aggregation                                                                         |
    | `LLMMAN_DEBUG`              | `1` prints the GPU check result                                                                      |

    When `LLMMAN_CONTEXT_LENGTH` is unset for GGUF, llmman uses `262144` or the trained context if smaller, and on out-of-memory halves it down to 16,384. On Linux, `llmman serve --ociman docker|podman` runs `llama-server` from `ghcr.io/ggml-org/llama.cpp` images. `llmman ps` shows loaded models; `llmman stop <model>` unloads one.

    In OpenClaw, `contextWindow` declares the model window and `contextTokens` caps active input; keep both at or below the server context.

  </Accordion>

  <Accordion title="Thinking control">
    Qwen3.8 thinks by default. To turn thinking off for agent turns:

    ```json5
    {
      agents: {
        defaults: {
          models: {
            "llmman/qwen3.8": {
              params: {
                chat_template_kwargs: { enable_thinking: false },
              },
            },
          },
        },
      },
    }
    ```

    For per-run or session control, declare the thinking format instead:

    ```json5
    {
      models: {
        providers: {
          llmman: {
            baseUrl: "http://127.0.0.1:17434/v1",
            models: [
              {
                id: "qwen3.8",
                name: "Qwen3.8 (llmman)",
                reasoning: true,
                input: ["text", "image"],
                compat: { thinkingFormat: "qwen-chat-template" },
              },
            ],
          },
        },
      },
    }
    ```

    Then `--thinking off`, `/think off`, and `openclaw infer model run --local --model llmman/qwen3.8 --thinking off --prompt "Reply with exactly: pong" --json` map to `chat_template_kwargs.enable_thinking`:

    ```bash
    openclaw agent --agent main --session-key thinking-demo --model llmman/qwen3.8 --thinking off --message "Reply with exactly: pong"
    ```

    Do not combine a fixed `enable_thinking` param with per-run control; the fixed param wins. Use Qwen controls on a hybrid ref only if both backends accept them.

  </Accordion>

  <Accordion title="Memory embeddings">
    llmman serves `/v1/embeddings` for GGUF embedding models:

    ```bash
    llmman pull embeddinggemma
    ```

    ```json5
    {
      memory: {
        search: {
          provider: "openai-compatible",
          model: "embeddinggemma",
          remote: {
            baseUrl: "http://127.0.0.1:17434/v1",
            apiKey: "${LLMMAN_API_KEY}",
          },
        },
      },
    }
    ```

    llmman also serves `/api/embed`, so an existing `ollama` memory provider works with a new `remote.baseUrl` (no `/v1`). Run `openclaw memory index --force` after switching. Ollama's `nomic-embed-text` and `bge-m3` are `nomic-embed-text-v1.5` and `hf.co/ggml-org/bge-m3-Q8_0-GGUF` here:

    ```json5
    {
      memory: {
        search: {
          provider: "ollama",
          model: "embeddinggemma",
          remote: { baseUrl: "http://127.0.0.1:17434" },
        },
      },
    }
    ```

    Embedding memory grows with context and parallel slots. On a small host, run a separate embedding daemon with a lower `LLMMAN_CONTEXT_LENGTH` (for example `2048` or `8192`) and `LLMMAN_NUM_PARALLEL=1`. See [Memory config](/reference/memory-config#remote-endpoint-config).

  </Accordion>

  <Accordion title="Ollama-compatible API">
    llmman also implements `/api/chat`, `/api/tags`, `/api/show`, and `/api/ps`. To use the native route from OpenClaw, keep a custom provider id (not `ollama`, whose discovery marks every llmman model `compat.supportsTools: false`), set `api: "ollama"`, omit `/v1`, and list models explicitly:

    ```json5
    {
      models: {
        providers: {
          llmman: {
            baseUrl: "http://127.0.0.1:17434",
            apiKey: "${LLMMAN_API_KEY}",
            api: "ollama",
            models: [
              {
                id: "qwen3.8",
                name: "Qwen3.8 (llmman)",
                reasoning: true,
                input: ["text", "image"],
                contextWindow: 65536,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Compat flags">
    llmman forwards content and tool schemas unchanged, so compatibility depends on the engine and model:

    - `messages[].content: invalid type: sequence, expected a string` → set `compat.requiresStringContent: true` on the model.
    - `400 JSON schema conversion failed` → `llama-server` could not compile a tool schema. Update OpenClaw, disable the offending third-party tool or MCP server for that agent, and use `compat.supportsTools: false` only as a last resort.

    ```json5
    {
      models: {
        providers: {
          llmman: {
            baseUrl: "http://127.0.0.1:17434/v1",
            models: [
              {
                id: "qwen3.8",
                name: "qwen3.8",
                compat: {
                  requiresStringContent: true,
                },
              },
            ],
          },
        },
      },
    }
    ```

    OpenClaw treats llmman as a proxy route: no `service_tier`, Responses `store`, prompt-cache hints, or attribution headers, and `compat.supportsDeveloperRole` is `false`. Add vendor fields with `agents.defaults.models["llmman/<model>"].params.extra_body`.

  </Accordion>
</AccordionGroup>

## Troubleshooting

<AccordionGroup>
  <Accordion title="curl /v1/models fails">
    `llmman serve` is not running or not reachable. If you set `LLMMAN_HOST`, update OpenClaw's `baseUrl` and `healthUrl`. If `curl` works but OpenClaw does not, check whether the Gateway runs on another machine, container, or service account.
  </Accordion>

  <Accordion title="Provider unavailable or secrets could not be resolved">
    `models.providers.llmman.apiKey: *** env var "LLMMAN_API_KEY"` means the variable has no value. Add `LLMMAN_API_KEY=llmman-local` to `~/.openclaw/.env`, or use the literal `"llmman-local"`.
  </Accordion>

  <Accordion title="Unknown model">
    The model is not pulled, or the id does not match. Compare with `llmman list`.
  </Accordion>

  <Accordion title="Cold model times out">
    Raise `models.providers.llmman.timeoutSeconds`, warm the model with `openclaw infer model run`, or raise `LLMMAN_KEEP_ALIVE`.
  </Accordion>

  <Accordion title="Hybrid request fails with no API key for provider">
    OpenClaw sent a marker (`llmman-local`) instead of a real key, the daemon has no key for the `llmman` placeholder, or the daemon is off loopback. See [Hosted-provider key](#hosted-provider-key).
  </Accordion>

  <Accordion title="Hybrid requests never go hosted (or always do)">
    Check the daemon log for the side and reason. Lower `LLMMAN_HYBRID_LOCAL_BYTES` to overflow sooner or raise it to stay local, or [pin a side](#pinning-a-side).
  </Accordion>

  <Accordion title="Direct /v1/chat/completions calls pass but openclaw infer model run fails">
    Both checks are tool-free, so `compat.supportsTools` does not matter. Compare base URL, model id, `LLMMAN_API_KEY`, and the request payloads.
  </Accordion>

  <Accordion title="Model run passes but a normal agent turn fails">
    Agent turns add a larger prompt and tool schemas. For `400 JSON schema conversion failed`, see Compat flags above. Otherwise enable [Tool Search](/tools/tool-search) and check the server's context. See [Smaller or stricter backends](/gateway/local-models#smaller-or-stricter-backends).
  </Accordion>

  <Accordion title="llama-server crashes on larger agent turns">
    Lower `LLMMAN_CONTEXT_LENGTH`, set `LLMMAN_KV_CACHE_TYPE=q8_0`, or switch backend or model.
  </Accordion>

  <Accordion title="Model outputs tool JSON as text">
    Confirm the chat template supports tool calling and requests reach `/v1/chat/completions`. If the model calls tools only when forced, set `params.extra_body.tool_choice: "required"` ([Local models](/gateway/local-models#other-openai-compatible-local-proxies)).
  </Accordion>
</AccordionGroup>

## Related

<CardGroup cols={2}>
  <Card title="Local models" href="/gateway/local-models" icon="server">
    Running OpenClaw against local model servers.
  </Card>
  <Card title="Local model services" href="/gateway/local-model-services" icon="play">
    Starting local model servers on demand for configured providers.
  </Card>
  <Card title="Inference CLI" href="/cli/infer" icon="terminal">
    `openclaw infer model run` and the other one-shot checks used on this page.
  </Card>
  <Card title="Gateway troubleshooting" href="/gateway/troubleshooting#local-openai-compatible-backend-passes-direct-probes-but-agent-runs-fail" icon="wrench">
    Debugging local OpenAI-compatible backends that pass checks but fail agent runs.
  </Card>
</CardGroup>
