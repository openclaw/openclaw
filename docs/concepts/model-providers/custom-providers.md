---
summary: "Providers configured through models.providers: custom endpoints, base URLs, and local inference servers."
read_when:
  - You are configuring a provider through models.providers
  - You are pointing OpenClaw at a custom base URL or proxy
  - You are running llama.cpp, LM Studio, Ollama, vLLM, or SGLang
title: "Custom providers and local runtimes"
---

## Providers via `models.providers` (custom/base URL)

Use `models.providers` to add a **custom** provider or an OpenAI- or Anthropic-compatible proxy. Provider plugins already have a model list, so add an entry for one only to change its base URL, headers, or models.

For each custom model, add a `models.providers.<provider>.models[]` row with an `id` and `name`. If the model accepts images, set `input: ["text", "image"]`. Otherwise it gets only a text reference to an attached image.

`agents.defaults.models["provider/model"]` holds aliases and settings. It does not add a model or restrict choices. To restrict choices, use `agents.defaults.modelPolicy.allow`.

For a server without authentication, set `auth: "none"`. This is needed for tailnet and VPN hosts. Loopback and private LAN addresses are detected automatically:

```json5
{
  agents: {
    defaults: { model: { primary: "my-studio/qwen3.8" } },
  },
  models: {
    providers: {
      "my-studio": {
        baseUrl: "https://studio.example.ts.net/v1",
        api: "openai-completions",
        auth: "none",
        models: [{ id: "qwen3.8", name: "Qwen3.8" }],
      },
    },
  },
}
```

`auth: "none"` works only with `openai-completions`, and wins over any saved or configured key. Other endpoints without authentication need a placeholder key.

In onboarding, leave the API key blank and confirm no authentication. In non-interactive mode, use `--custom-no-auth` with `--custom-base-url` and `--custom-model-id`.

To refresh the model list while the Gateway runs, use `openclaw models list --provider my-studio --refresh`. Do this again if you load different weights under the same model ID.

### Moonshot AI (Kimi)

Install `@openclaw/moonshot-provider` before onboarding. Add an explicit `models.providers.moonshot` entry only when you need to override the base URL or model metadata:

- Provider: `moonshot`
- Auth: `MOONSHOT_API_KEY`
- Example model: `moonshot/kimi-k3`
- CLI: `openclaw onboard --auth-choice moonshot-api-key` or `openclaw onboard --auth-choice moonshot-api-key-cn`

Kimi model IDs:

[//]: # "moonshot-kimi-k2-model-refs:start"

- `moonshot/kimi-k2.6`
- `moonshot/kimi-k3`
- `moonshot/kimi-k2.7-code`
- `moonshot/kimi-k2.7-code-highspeed`
- `moonshot/kimi-k2.5`

[//]: # "moonshot-kimi-k2-model-refs:end"

```json5
{
  agents: {
    defaults: { model: { primary: "moonshot/kimi-k3" } },
  },
  models: {
    mode: "merge",
    providers: {
      moonshot: {
        baseUrl: "https://api.moonshot.ai/v1",
        apiKey: "${MOONSHOT_API_KEY}",
        api: "openai-completions",
        models: [{ id: "kimi-k3", name: "Kimi K3" }],
      },
    },
  },
}
```

See [Moonshot AI (Kimi + Kimi Coding)](/providers/moonshot) for the full setup guide.

### Kimi Coding

Kimi Coding uses Moonshot AI's Anthropic-compatible endpoint:

- Provider: `kimi`
- Auth: `KIMI_API_KEY`
- Kimi K3: `kimi/k3` (up to 1M, tier-gated) or `kimi/k3-256k` (256K, lower quota use)
- Kimi K2.8 Preview: `kimi/kimi-for-coding`
- Kimi K2.7 Code HighSpeed: `kimi/kimi-for-coding-highspeed`

```json5
{
  env: { vars: { KIMI_API_KEY: "sk-..." } },
  agents: {
    defaults: { model: { primary: "kimi/kimi-for-coding" } },
  },
}
```

Kimi K3 and K2.8 Preview use adaptive thinking:

| `--thinking`                 | Effort |
| ---------------------------- | ------ |
| `minimal`, `low`             | Low    |
| `medium`, `high`, `adaptive` | High   |
| `xhigh`, `max`               | Max    |

K3 costs $3 per million input tokens, $15 per million output tokens, and $0.30 per million cached input tokens. The older IDs `kimi/kimi-code`, `kimi/k2p5`, and `kimi/k3[1m]` still work.

### Volcano Engine (Doubao)

Volcano Engine (火山引擎) provides access to Doubao and other models in China.

- Provider: `volcengine` (coding: `volcengine-plan`)
- Auth: `VOLCANO_ENGINE_API_KEY`
- Example model: `volcengine-plan/ark-code-latest`
- CLI: `openclaw onboard --auth-choice volcengine-api-key`

```json5
{
  agents: {
    defaults: { model: { primary: "volcengine-plan/ark-code-latest" } },
  },
}
```

Onboarding selects a coding model. The general `volcengine/*` models are available too.

<Tabs>
  <Tab title="Standard models">
    - `volcengine/doubao-seed-evolving` (Doubao Seed Evolving)
    - `volcengine/doubao-seed-2-1-pro-260628` (Doubao Seed 2.1 Pro)
    - `volcengine/doubao-seed-2-1-turbo-260628` (Doubao Seed 2.1 Turbo)
    - `volcengine/glm-5-2-260617` (GLM 5.2)
    - `volcengine/deepseek-v4-pro-260425` (DeepSeek V4 Pro)
    - `volcengine/deepseek-v4-flash-260425` (DeepSeek V4 Flash)

  </Tab>
  <Tab title="Coding models (volcengine-plan)">
    - `volcengine-plan/ark-code-latest` (Ark Coding Plan)
    - `volcengine-plan/doubao-seed-2.1-turbo` (Doubao Seed 2.1 Turbo)
    - `volcengine-plan/glm-5.2` (GLM 5.2)
    - `volcengine-plan/deepseek-v4-pro` (DeepSeek V4 Pro)
    - `volcengine-plan/deepseek-v4-flash` (DeepSeek V4 Flash)

  </Tab>
</Tabs>

### BytePlus (International)

BytePlus ARK gives international users access to Volcano Engine models.

- Plugin: `@openclaw/byteplus-provider`
- Provider: `byteplus` (coding: `byteplus-plan`)
- Auth: `BYTEPLUS_API_KEY`
- Example model: `byteplus-plan/ark-code-latest`
- CLI: `openclaw onboard --auth-choice byteplus-api-key`

Install the official plugin:

```bash
openclaw plugins install @openclaw/byteplus-provider
```

```json5
{
  agents: {
    defaults: { model: { primary: "byteplus-plan/ark-code-latest" } },
  },
}
```

Onboarding selects a coding model. The general `byteplus/*` models are available too.

<Tabs>
  <Tab title="Standard models">
    - `byteplus/dola-seed-2-1-turbo-260628` (Dola Seed 2.1 Turbo)
    - `byteplus/seed-2-0-code-preview-260328` (Seed 2.0 Code Preview)
    - `byteplus/glm-5-2-260617` (GLM 5.2)
    - `byteplus/deepseek-v4-pro-260425` (DeepSeek V4 Pro)
    - `byteplus/deepseek-v4-flash-260425` (DeepSeek V4 Flash)

  </Tab>
  <Tab title="Coding models (byteplus-plan)">
    - `byteplus-plan/ark-code-latest` (Ark Coding Plan)
    - `byteplus-plan/kimi-k2.5` (Kimi K2.5 Coding)

  </Tab>
</Tabs>

### Synthetic

Synthetic provides Anthropic-compatible models behind the `synthetic` provider:

- Provider: `synthetic`
- Auth: `SYNTHETIC_API_KEY`
- Example model: `synthetic/hf:MiniMaxAI/MiniMax-M3`
- CLI: `openclaw onboard --auth-choice synthetic-api-key`

```json5
{
  agents: {
    defaults: { model: { primary: "synthetic/hf:MiniMaxAI/MiniMax-M3" } },
  },
  models: {
    mode: "merge",
    providers: {
      synthetic: {
        baseUrl: "https://api.synthetic.new/anthropic",
        apiKey: "${SYNTHETIC_API_KEY}",
        api: "anthropic-messages",
        models: [{ id: "hf:MiniMaxAI/MiniMax-M3", name: "MiniMax M3" }],
      },
    },
  },
}
```

### MiniMax

MiniMax uses its own endpoints:

- MiniMax OAuth (Global): `--auth-choice minimax-global-oauth`
- MiniMax OAuth (CN): `--auth-choice minimax-cn-oauth`
- MiniMax API key (Global): `--auth-choice minimax-global-api`
- MiniMax API key (CN): `--auth-choice minimax-cn-api`
- Auth: `MINIMAX_API_KEY` for `minimax`; `MINIMAX_OAUTH_TOKEN` or `MINIMAX_API_KEY` for `minimax-portal`

See [MiniMax](/providers/minimax) for setup and models.

- The default chat model is `minimax/MiniMax-M3`. Images are generated with `minimax/image-01` or `minimax-portal/image-01` and understood with `MiniMax-VL-01`.
- Thinking is off by default for M2.x and adaptive for M3.x.
- `/fast on` changes `MiniMax-M2.7` to `MiniMax-M2.7-highspeed`.

### Inference.net

[Inference.net](https://inference.net) exposes hosted open-weight models through OpenAI-compatible Chat Completions (`https://api.inference.net/v1`) and Anthropic-compatible Messages (`https://api.inference.net/v1/messages`) endpoints, with automatic prompt caching (up to 90% savings on cached input tokens) and Zero Data Retention (ZDR) by default.

- Provider: `inference-net` (`api: "openai-completions"`, or `api: "anthropic-messages"` with `authHeader: true`)
- Auth: `INFERENCE_API_KEY`
- Endpoints: `https://api.inference.net/v1` (OpenAI-compatible) or `https://api.inference.net` with `api: "anthropic-messages"` and `authHeader: true` (the Anthropic adapter appends `/v1/messages` and requires `Authorization: Bearer` instead of `x-api-key`)
- Live model catalog: [https://inference.net/models.json](https://inference.net/models.json)

```json5
{
  agents: {
    defaults: { model: { primary: "inference-net/moonshotai/kimi-k3.1-pro" } },
  },
  models: {
    mode: "merge",
    providers: {
      "inference-net": {
        baseUrl: "https://api.inference.net/v1",
        apiKey: "${INFERENCE_API_KEY}",
        api: "openai-completions",
        models: [
          {
            id: "moonshotai/kimi-k3.1-pro",
            name: "Kimi K3.1 Pro",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 1048576,
            maxTokens: 1048576,
          },
          {
            id: "kimi-k3.1-pro-cyber",
            name: "Kimi K3.1 Pro Cyber",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 1048576,
            maxTokens: 1048576,
          },
          {
            id: "deepseek-v4.1-flash",
            name: "DeepSeek V4.1 Flash",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 1040000,
            maxTokens: 393216,
          },
          {
            id: "deepseek-v4.1-flash-1017-cyber",
            name: "DeepSeek V4.1 Flash 1017 Cyber",
            reasoning: true,
            input: ["text", "image"],
            contextWindow: 1040000,
            maxTokens: 393216,
          },
          {
            id: "glm-5.3",
            name: "GLM-5.3",
            reasoning: true,
            input: ["text"],
            contextWindow: 1048576,
            maxTokens: 943718,
          },
        ],
      },
    },
  },
}
```

### llama.cpp

The bundled `llama-cpp` plugin runs local models. OpenClaw can install and manage a `llama-server` for you, or connect to one that you run. Model refs look like `llama-cpp/<model>`. See [llama.cpp](/plugins/llama-cpp).

### llmman

llmman is a local server that pulls models as OCI artifacts. It can pair a local model with a hosted one under one model ID:

- Provider: `llmman` (bundled plugin; `api: "openai-completions"`)
- Auth: none on loopback, so set `LLMMAN_API_KEY=llmman-local`; off loopback, set it to the daemon's key. Use `apiKey: "${LLMMAN_API_KEY}"`
- Default base URL: `http://127.0.0.1:17434/v1`
- Example model: `llmman/qwen3.8`
- Hybrid example: `llmman/llmman.hybrid/qwen3.8,openai/gpt-5.6-luna`

```bash
llmman pull qwen3.8
llmman serve
```

```json5
{
  agents: {
    defaults: { model: { primary: "llmman/qwen3.8" } },
  },
  models: {
    providers: {
      llmman: {
        baseUrl: "http://127.0.0.1:17434/v1",
        apiKey: "${LLMMAN_API_KEY}",
        api: "openai-completions",
        models: [
          { id: "qwen3.8", name: "Qwen3.8 (llmman)", reasoning: true, input: ["text", "image"] },
        ],
      },
    },
  },
}
```

See [llmman](/providers/llmman) for setup, hybrid routing, vision, and troubleshooting.

### LM Studio

LM Studio is a bundled provider plugin:

- Provider: `lmstudio`
- Auth: `LM_API_TOKEN`
- Default inference base URL: `http://localhost:1234/v1`

To configure it without `openclaw onboard`, set `LM_API_TOKEN`. If LM Studio authentication is on, use your LM Studio API token. If it is off (the default), use this placeholder:

```bash
export LM_API_TOKEN="lmstudio-local"
```

If the Gateway runs as a service, put `LM_API_TOKEN` in `~/.openclaw/.env` and restart the Gateway.

Then set a model (replace with one of the IDs returned by `http://localhost:1234/api/v1/models`):

```json5
{
  agents: {
    defaults: { model: { primary: "lmstudio/openai/gpt-oss-20b" } },
  },
}
```

OpenClaw loads the model for you. To let LM Studio handle loading, TTL, and auto-evict instead, set `models.providers.lmstudio.params.preload: false`. See [LM Studio](/providers/lmstudio).

### Ollama

Ollama is a bundled provider plugin:

- Provider: `ollama`
- Auth: None required (local server)
- Example model: `ollama/llama3.3`
- Installation: [https://ollama.com/download](https://ollama.com/download)

```bash
# Install Ollama, then pull a model:
ollama pull llama3.3
```

```json5
{
  agents: {
    defaults: { model: { primary: "ollama/llama3.3" } },
  },
}
```

Set `OLLAMA_API_KEY` to detect Ollama at `http://127.0.0.1:11434`. You can also choose it in `openclaw onboard`. See [Ollama](/providers/ollama) for cloud mode and custom setup.

### vLLM

vLLM is a bundled provider plugin for self-hosted OpenAI-compatible servers:

- Provider: `vllm`
- Auth: Optional (depends on your server)
- Default base URL: `http://127.0.0.1:8000/v1`

To turn on local auto-discovery (any value works if your server does not check keys):

```bash
export VLLM_API_KEY="vllm-local"
```

Then set a model (replace with one of the IDs returned by `/v1/models`):

```json5
{
  agents: {
    defaults: { model: { primary: "vllm/your-model-id" } },
  },
}
```

See [vLLM](/providers/vllm).

### SGLang

SGLang is a bundled provider plugin for self-hosted OpenAI-compatible servers:

- Provider: `sglang`
- Auth: Optional (depends on your server)
- Default base URL: `http://127.0.0.1:30000/v1`

To turn on local auto-discovery (any value works if your server does not check keys):

```bash
export SGLANG_API_KEY="sglang-local"
```

Then set a model (replace with one of the IDs returned by `/v1/models`):

```json5
{
  agents: {
    defaults: { model: { primary: "sglang/your-model-id" } },
  },
}
```

See [SGLang](/providers/sglang).

### Local proxies (LM Studio, vLLM, LiteLLM, etc.)

Example (OpenAI-compatible):

```json5
{
  agents: {
    defaults: {
      model: { primary: "lmstudio/my-local-model" },
      models: { "lmstudio/my-local-model": { alias: "Local" } },
    },
  },
  models: {
    providers: {
      lmstudio: {
        baseUrl: "http://localhost:1234/v1",
        apiKey: "${LM_API_TOKEN}",
        api: "openai-completions",
        timeoutSeconds: 300,
        models: [
          {
            id: "my-local-model",
            name: "Local Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200000,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

<a id="default-optional-fields" />

### Model fields and defaults

Set values that match your server's limits. When you leave a field out, OpenClaw uses:

| Field           | Default                                                                                                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `reasoning`     | `false`, but reasoning that the server streams is still kept. See [reasoning](#reasoning-on-custom-endpoints)                                          |
| `input`         | `["text"]`                                                                                                                                             |
| `cost`          | `{ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }`                                                                                                 |
| `contextWindow` | Unset. OpenClaw assumes 200,000 tokens when it cannot find the real size                                                                               |
| `maxTokens`     | The provider's `maxTokens`, otherwise `32768`. With a window below 65,536 tokens, half of the window, but at least `8192` unless the window is smaller |

<a id="proxy-route-shaping-rules" />

### Requests to custom endpoints

An endpoint is custom when its host is not the provider's own, such as `api.openai.com` or `api.anthropic.com`. If `baseUrl` is empty, an OpenAI provider uses `api.openai.com`.

- **`openai-completions`:** OpenClaw never sends the `developer` role, even with `compat.supportsDeveloperRole: true`. It also leaves out OpenAI-only fields: `service_tier`, `store`, prompt-cache hints, and attribution headers.
- **`anthropic-messages`:** OpenClaw does not send its default Anthropic beta headers. If your proxy needs some, set `models.providers.<id>.headers["anthropic-beta"]`.
- **Extra request fields:** use `agents.defaults.models["provider/model"].params.extra_body` (or `extraBody`).
- **vLLM chat templates:** use `agents.defaults.models["provider/model"].params.chat_template_kwargs`. For `vllm/nemotron-3-*` with thinking off, OpenClaw sends `enable_thinking: false` and `force_nonempty_content: true`.
- **Code Mode:** it is not preferred automatically on a custom endpoint. After you test it there, set `compat.codeMode: "preferred"`.
- **Other `compat` fields:** see [custom provider capabilities](/gateway/config-tools#custom-provider-capability-declarations).

#### Reasoning on custom endpoints

| Setting on the model                                       | Effect                                                                                                                                                                            |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reasoning: true`                                          | Sends `reasoning_effort` when thinking is on. Returns earlier reasoning to the server. `/think off` leaves the server's own default in effect                                     |
| `reasoning` not set                                        | Keeps streamed reasoning and returns it to the same model, but does not send `reasoning_effort`. If the server rejects it with a 400, OpenClaw sends the request again without it |
| `reasoning: false`                                         | Discards streamed reasoning, except for DeepSeek V4, Kimi K2/K3, and MiMo models, which need it returned                                                                          |
| `compat.supportsReasoningEffort: false`                    | Never sends `reasoning_effort`. Use this if the server rejects that field                                                                                                         |
| `compat.requiresReasoningContentOnAssistantMessages: true` | Returns reasoning as `reasoning_content`. Use this only if the server requires that field                                                                                         |

Reasoning stays hidden in channels unless you turn its display on. After a model switch, saved reasoning is passed to the next model as ordinary text. For effort levels, see [custom endpoint thinking](/tools/thinking#custom-openai-compatible-endpoints).

#### Timeouts

For slow local models or remote hosts, set `models.providers.<id>.timeoutSeconds`. It covers the connection, headers, and the whole response. Without it, OpenClaw waits 10 seconds to connect. It then waits for the first response 120 seconds on cloud endpoints and 300 seconds on local ones.

If `agents.defaults.timeoutSeconds` or a run's timeout is lower, raise that too. A provider timeout cannot extend it.

#### Private network access

Model requests can always reach the exact `scheme://host:port` in your configured `baseUrl`, including loopback, LAN, and tailnet hosts. Other private, loopback, link-local, and metadata addresses, and other ports, are blocked.

| `models.providers.<id>.request.allowPrivateNetwork` | Effect                                                        |
| --------------------------------------------------- | ------------------------------------------------------------- |
| Not set                                             | Only the configured `baseUrl` origin                          |
| `true`                                              | Also allows other private addresses and ports                 |
| `false`                                             | Turns off access to the `baseUrl` origin too if it is private |

Fake-IP DNS answers from Surge, Clash, and sing-box (`198.18.0.0/15` and `fc00::/7`) are accepted for the `baseUrl` host.

## Related

- [Official provider plugins](/concepts/model-providers/official-provider-plugins)
- [Local models](/gateway/local-models)
- [Models](/concepts/models)
