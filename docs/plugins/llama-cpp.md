---
summary: "Run GGUF chat with managed or existing llama.cpp servers and managed local embeddings"
read_when:
  - You want OpenClaw to install and manage a local llama.cpp server
  - You want a local model recommendation for your Gateway hardware
  - You want OpenClaw to connect to an existing llama-server
  - You want memory search embeddings from a local GGUF model
  - You are configuring memory.search.provider = "local"
title: "llama.cpp Provider"
sidebarTitle: "llama.cpp Provider"
---

The bundled `llama-cpp` plugin runs local GGUF models. OpenClaw can manage a local
`llama-server` or connect to one that you operate. Both use `llama-cpp/<model>`
references. Choose llama.cpp in onboarding:

```bash
openclaw onboard
```

## Llama.app catalog and inference

The same plugin supplies the separate `llama-app` provider for
[Llama](https://llama.app). It uses the app's default API endpoint:

```json5
{
  models: {
    providers: {
      "llama-app": {
        baseUrl: "http://127.0.0.1:9931/v1",
        api: "openai-completions",
        models: [],
      },
    },
  },
}
```

The running app supplies its model list. References use
`llama-app/<server-model-id>`, including slashes and quantization suffixes. A local
server without a key needs no placeholder. For protected endpoints, use
`LLAMA_APP_API_KEY` or the provider's API-key and header SecretRefs.

This connection is separate from `models.providers.llama-cpp`. Listing models
never downloads, loads, or unloads them.

### Set up the app connection

1. Get the app from [llama.app](https://llama.app/), download a model in it, and
   keep the app open. OpenClaw does not install the app or choose a model.
2. Choose **Llama** in provider setup.

On a fresh install, setup prefers existing configured models, saved sign-ins, and
cloud credentials, then a model served by the Llama app on the Gateway host. For
remote or forwarded servers, choose **Llama** explicitly.

The endpoint must be reachable **from the Gateway**. A WSL Gateway cannot use the
Windows host's loopback address, and setup does not change firewall, proxy, or WSL
networking.

## Choose server ownership

| Setup choice          | Process owner                 | Local embeddings |
| --------------------- | ----------------------------- | ---------------- |
| Managed local server  | OpenClaw                      | Yes              |
| Existing llama-server | You or an external supervisor | No               |

If `models.providers.llama-cpp.localService` exists, OpenClaw manages the process.
Without it, `baseUrl` identifies an existing endpoint.

## Managed local server

Choose **Managed local server** when OpenClaw should install, start, and stop the
server. The model runs on the **Gateway host**, not on the computer running your
browser. The server needs no API key.

Review the host, backend, model, and download size, then confirm. Setup checks a
reply and a tool call before it saves the new default. Each check has a 90-second
deadline. If setup is cancelled or fails, your previous default model stays
selected and finished downloads are kept.

If the managed server executable goes missing, OpenClaw restores it. For a custom
server path or an installation from an older release, repair it yourself or run
setup again.

Managed local models use structured [Tool Search](/tools/tool-search) unless you
configured it. On CPU-only hosts, the first reply can take several minutes.

### Model recommendations

Setup recommends one of these text-only models from the Gateway's memory, GPU, and
free disk. Each uses a 65,536-token context and supports tools:

| Model                   | Chat download | Minimum host memory         |
| ----------------------- | ------------- | --------------------------- |
| Qwen3.5 4B Q4_K_M       | About 2.7 GB  | 8 GiB                       |
| Qwen3.5 9B Q4_K_M       | About 5.7 GB  | 16 GiB                      |
| Gemma 4 12B IT Q4_K_M   | About 7.1 GB  | 24 GiB and GPU acceleration |
| Muse Glimmer 30B Q4_K_M | About 16.8 GB | 32 GiB and GPU acceleration |
| Qwen3.8 27B UD-Q4_K_M   | About 16.5 GB | 32 GiB and GPU acceleration |

- These are minimums, not guaranteed fit or speed. Setup may recommend a smaller
  model when memory or disk is limited. Memory on separate NVIDIA cards is not
  added together.
- Qwen3.8 is recommended first when it fits. CPU recommendations stop at
  Qwen3.5 9B.
- The download also includes your configured local embedding model, or
  EmbeddingGemma 2 by default (about 0.3 GB, text-only). Leave extra disk space for
  the runtime.

If memory search has no settings yet, setup also offers to enable local memory
search. Interrupted downloads restart from the beginning.

### Execution backends

| Gateway host                                         | Managed backend           |
| ---------------------------------------------------- | ------------------------- |
| macOS on Apple silicon                               | Metal with unified memory |
| macOS on Intel                                       | CPU                       |
| Linux x64 or arm64                                   | CPU                       |
| Windows x64 with a supported NVIDIA GPU              | CUDA 12.4                 |
| Windows x64 without supported CUDA, or Windows arm64 | CPU                       |

| Platform     | Requirements for managed builds                                                                                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS        | 13.3 or later. On older releases, [use your own build](/plugins/llama-cpp#use-your-own-llama-server-build).                                                                             |
| Linux        | glibc 2.34 or later on x64, 2.38 or later on arm64. Install OpenMP (`libgomp1` on Debian/Ubuntu) and OpenSSL 3 (`libssl3t64` or `libssl3`) before setup; minimal servers may lack them. |
| Windows CUDA | NVIDIA driver 551.78 or newer and compute capability 5.0 or newer.                                                                                                                      |

If an NVIDIA GPU has no compatible managed build, setup uses the CPU and says so.
For ROCm, SYCL, OpenVINO, Vulkan, or other acceleration, run a compatible server
yourself and choose **Existing llama-server**.

On Linux, [llmman](/providers/llmman#getting-started) can serve on an NVIDIA, AMD,
or Vulkan GPU.

### Managed embedding settings

Managed embeddings default to one server slot (`parallel = 1`), a 2,048-token
context, and a 2,048-token physical batch (`ubatch-size`). Your own settings in the
preset's embedding section, `[*]`, or the service's arguments or environment take
precedence. If you change the slot count, size the context too, because llama.cpp
can divide it across slots.

Running setup again keeps your comments and extra options for configured models, but
removes preset sections for models that are no longer configured.

`memory.search.outputDimensionality` shortens local embedding vectors. Use a GGUF
model that supports dimensionality reduction. If the index still holds full-size
vectors, rebuild it with `openclaw memory index --force --agent <id>`.

### Set up only local embeddings

Use this when no chat model fits or you do not want one. It installs only the
managed server and the configured embedding model (about 0.3 GB by default) after
you agree, and does not change your chat model:

```bash
openclaw config set memory.search.provider local
openclaw models auth login --provider llama-cpp --method local
```

If you use `--profile`, use the same profile for both commands.

If the llama.cpp provider already has chat models or an external server config,
remove those entries (and move chat routes to another provider) before retrying.

For unattended setup, agree to the download with a flag:

```bash
openclaw config set memory.search.provider local
openclaw onboard --non-interactive --accept-risk \
  --auth-choice llama-cpp --llama-cpp-embedding-only
openclaw memory index --force
openclaw memory status --deep
```

This flag is not available in v2026.10.5; use the interactive commands there.
Agents that use local memory must agree on one embedding model. Managed chat models
always need interactive setup.

### Use your own llama-server build

To have OpenClaw start your own build, configure the whole provider entry, not just
the executable path. The build must support router presets (`--models-preset`) and
reloading them with `GET /models?reload=1`. Use absolute paths on the Gateway host,
a free loopback port, and a new, writable preset path. Set `contextTokens` to a size
your model and host can handle.

```json5
{
  models: {
    providers: {
      "llama-cpp": {
        baseUrl: "http://127.0.0.1:19432/v1",
        api: "openai-completions",
        localService: {
          command: "/path/to/llama-server",
          args: [
            "--host",
            "127.0.0.1",
            "--port",
            "19432",
            "--models-preset",
            "/path/to/models.ini",
          ],
          healthUrl: "http://127.0.0.1:19432/health",
        },
        models: [
          {
            id: "my-model",
            name: "My model",
            contextTokens: 32768,
            maxTokens: 1024,
            params: { modelPath: "/path/to/chat.gguf" },
          },
        ],
      },
    },
  },
}
```

Save it as a JSON5 file, then apply and test it:

```bash
openclaw config patch --file <file>
openclaw infer model run --model llama-cpp/my-model --prompt "Hello"
```

For embeddings, set `memory.search.provider` to `local` and
`memory.search.local.modelPath` to your embedding GGUF's absolute path, then run
`openclaw memory status --deep`. You do not need to run managed setup.

For custom Linux CUDA builds with `--load-mode`, OpenClaw defaults to direct I/O for
chat, OCR, and vision. If cached reloads are slow, set `load-mode = mmap` in the
preset's `[*]` section.

### Use another managed GGUF

Add a model under `models.providers.llama-cpp.models`, select its `llama-cpp/<id>`
reference, and run managed setup again:

```json5
{
  id: "my-local-model",
  name: "My local GGUF",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65536,
  maxTokens: 2048,
  params: {
    modelPath: "~/Models/my-model.Q4_K_M.gguf",
    contextSize: 65536,
  },
  compat: { supportsTools: true },
}
```

`modelPath` accepts local paths, cache-relative filenames, full `hf:` file URIs, and
HTTPS GGUF URLs that publish a SHA-256 response digest. The default cache is
`~/.openclaw/models/llama.cpp`; `modelCacheDir` overrides it. Setup keeps your
selected model, shows the download size when known, and asks before downloading.

### Faster replies with a helper model

Some models have a small matching helper that speeds up answers. The current pair is
Muse Glimmer 30B Q4_K_M with its DFlash2 Q4_K_M helper, on Linux x64 with a single
NVIDIA L40S.

| Requirement          | Value                                                                                                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Driver               | NVIDIA 570.26 or newer, for the managed CUDA 12.8 runtime ([release notes](https://docs.nvidia.com/cuda/archive/12.8.0/cuda-toolkit-release-notes/index.html), checked December 7, 2026) |
| Download             | Helper 1.65 GB, runtime about 0.81 GB                                                                                                                                                    |
| Graphics card memory | Up to 23 GiB for the model and helper together                                                                                                                                           |

Configure Muse Glimmer 30B as the managed model and run managed setup; it then asks
whether to turn the helper on. To change the choice, run setup again, or choose
**Set up model** for the managed local server in the Control UI. Turning it on also
moves the model from the CPU to the graphics card. Answers can be worded slightly
differently.

If the model no longer fits on the graphics card, OpenClaw turns the helper off and
logs a warning. It stays off until you turn it on in setup. Other pairs need your own
[existing llama-server](/plugins/llama-cpp#existing-llama-server).

## Managed local OCR and vision

Automatic media setup needs a **Linux x64 Gateway with CPU execution**. On other
hosts, configure another image provider. Run this on the Gateway host:

```bash
openclaw models auth login --provider llama-cpp --method local-media
```

Setup shows the host, backend, downloads, and memory budget, and asks before it
downloads anything. It saves the configuration only when one OCR and one vision check
pass.

| Role   | Recipe               | Model + projector download | Model memory budget |
| ------ | -------------------- | -------------------------- | ------------------- |
| OCR    | GLM-OCR Q8_0         | About 1.43 GB              | 4 GiB               |
| Vision | SmolVLM2 2.2B Q4_K_M | About 1.71 GB              | 5 GiB               |

Both together need at least 6 GiB host RAM, enough **available** memory, and disk
space for missing files. Only one model is loaded at a time, including chat and
embedding models, so switching tasks can add loading time.

### Choose the image task

The `local_image` tool accepts a local path or `media://` reference and a task.
Omitting `task` selects vision:

```json
{ "path": "./receipt.png", "task": "ocr" }
```

```json
{
  "path": "./diagram.png",
  "task": "vision",
  "prompt": "Explain the relationship between these shapes."
}
```

OCR transcribes visible text. Use vision for photographs, charts, maps, or
interfaces. The tool is unavailable in sandboxes.

Setup adds an image route in `tools.media.models` and sets local vision as
`agents.defaults.imageModel` with no fallbacks. Chat and embedding settings stay
intact. Before you run it:

- Give existing media entries explicit `capabilities`, so setup keeps audio and
  video routes when it replaces image routes.
- If you customized the managed server's arguments, it must use router mode, and
  image-token, context, or parallel settings must fit the budgets above.

To select the OCR route from the CLI:

```bash
openclaw infer image describe --file ./receipt.png \
  --model llama-cpp/glm-ocr-q8_0 --timeout-ms 600000 --json
```

### Privacy and limits

<Warning>
The local image routes have no remote fallback, but **an existing cloud chat model
can still receive original images under its native-vision policy.** Local image
processing does not change the main chat provider.
</Warning>

- If the host uses an HTTP proxy, add the managed server address to `NO_PROXY` (for
  example, `127.0.0.1,::1`) before setup.
- Inference never downloads missing models. Rerun setup to repair the cache.
- One image per request, up to 10 MiB. Crop dense text. There is no PDF rendering or
  document layout detection.
- Small vision models can misread complex diagrams and spatial relationships. Setup
  checks basic function, not accuracy.

## Existing llama-server

Choose **Existing llama-server** when another terminal, container, service manager,
or machine owns the process. Setup looks for a server at `http://127.0.0.1:9931`,
the llama.cpp default since `b11521`. Older builds and the official Docker image
listen on port 8080: enter `localhost:8080`, or publish the container with
`-p 127.0.0.1:9931:8080`.

<Steps>
  <Step title="Start llama-server">
    Give the model a stable alias:

    ```bash
    llama-server \
      --model /path/to/model.gguf \
      --alias my-model \
      --host 127.0.0.1 \
      --port 9931
    ```

  </Step>
  <Step title="Configure OpenClaw">
    Run `openclaw onboard`, choose **Existing llama-server**, and enter the
    endpoint, as a URL or as a host such as `localhost:9931`. Enable API-key
    authentication only when the server or proxy requires it.

  </Step>
  <Step title="Select the model">
    ```bash
    openclaw models list --provider llama-cpp
    openclaw models set llama-cpp/my-model
    ```
  </Step>
</Steps>

Listing models never loads, unloads, or downloads them. After you load a model
yourself, refresh its context and tool facts:

```bash
openclaw models list --provider llama-cpp --refresh
```

Refresh keeps your explicit overrides. Until a model is loaded, OpenClaw can assume
128,000 tokens and no tool support.

If a loaded model still shows those values and you did not set them, remove its row
from `models.providers.llama-cpp.models`, then refresh. Rerunning setup alone keeps
them.

Thinking levels appear only when the server reports effort support. Without it, a
template that supports `enable_thinking` offers `off` (the default) and `low` (on).

`models.providers.llama-cpp.request.allowPrivateNetwork: true` lets discovery and
inference reach a link-local server, such as a Podman host gateway. It also permits
other blocked addresses, including metadata addresses, so use it only for a trusted
endpoint. `false` disables private-network trust for both.

### Authentication and endpoint replacement

Existing endpoints support no auth, API keys, SecretRefs, auth profiles, and explicit
authorization headers. An explicit `Authorization` header wins over a discovered API
key. Endpoint URLs with a username or password are rejected. For initial setup:

```bash
export LLAMA_SERVER_API_KEY="<API_KEY>"
openclaw onboard
```

When the endpoint changes, setup does not send the old endpoint's credentials to the
new one. Supply a new key if it needs one, with `--llama-server-api-key <API_KEY>` in
non-interactive setup:

```bash
openclaw onboard \
  --non-interactive \
  --accept-risk \
  --auth-choice llama-cpp-existing-server \
  --custom-base-url http://127.0.0.1:9931/v1 \
  --custom-model-id my-model
```

### Manual configuration

Guided setup is recommended because it verifies discovery. The minimal manual shape is:

```json5
{
  models: {
    mode: "merge",
    providers: {
      "llama-cpp": {
        baseUrl: "http://127.0.0.1:9931/v1",
        api: "openai-completions",
        request: { allowPrivateNetwork: true },
        models: [],
      },
    },
  },
}
```

A custom provider ID can also point at llama-server. Declare the `llamacpp`
tool-schema profile explicitly; see
[custom provider capability declarations](/gateway/config-tools#custom-provider-capability-declarations).

## Requests and local embeddings

Chat, images, streaming, and tools work the same for both ownership choices. Local
memory embeddings require managed mode; see
[Set up only local embeddings](#set-up-only-local-embeddings). To choose the
embedding model explicitly:

```json5
{
  memory: {
    search: {
      provider: "local",
      local: {
        modelPath: "hf:ggml-org/embeddinggemma-2-GGUF/embeddinggemma-2-Q8_0.gguf",
      },
    },
  },
}
```

After you change the embedding model, run `openclaw memory status --index`. Memory
search, including keyword search, pauses until the index is rebuilt.

### Upgrading local embeddings

EmbeddingGemma 2 Q8_0 (768 dimensions) defaults to text only, including partial mode.
For [media](/reference/memory-config#multimodal-memory) (verified 555 MB CPU projector),
use managed loopback (`openclaw models auth login --provider llama-cpp --method local`),
`memory.search.multimodal.enabled: true` and `allowPartial: false`.

Move global model, projector (`--mmproj-url`, `LLAMA_ARG_MMPROJ_URL`) and GPU
(`--device`, `--mmproj-device`) overrides into chat presets. Keep vector settings
shared and original `pooling` identical. After changing them, restart the router,
[reset each affected index](/cli/memory#memory-reset), then reindex. `--force` can reuse cached vectors.

Without `memory.search.local.modelPath`, existing and hand-written routers assume
EmbeddingGemma 300M. Direct `--model` services require the loaded model's path
(text only). After direct package or source upgrades, run `openclaw doctor --fix`
before restarting.

To switch from 300M to EmbeddingGemma 2:

1. Set `memory.search.local.modelPath` and per-agent overrides to the URI above.
2. Rerun managed setup or install a compatible custom executable.
   Keep the `embeddinggemma-300m-qat-q8_0` preset section name.
3. [Rebuild offline](/cli/memory) with `openclaw memory index --force --agent <id>` per agent.
4. Verify with `openclaw memory status --deep --agent <id>`.

The vectors are incompatible. Search pauses during rebuilds; source notes remain
unchanged. To roll back, restore the previous model and rebuild any converted indexes.

## Download access and offline hosts

Managed setup downloads these files on the **Gateway host**:

| Stage                                                                          | Source                                                                  | Offline alternative                                                                |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Chat, embeddings, OCR models, and vision projectors                            | Hugging Face model repositories and their download redirects            | Provide local GGUF paths; image models also need their matching local projector    |
| Pinned `llama-server` and CUDA libraries                                       | `ggml-org/llama.cpp` GitHub release assets and their download redirects | [Configure a compatible build](/plugins/llama-cpp#use-your-own-llama-server-build) |
| Windows Visual C++ runtime, when the installed runtime cannot start the server | Microsoft download service                                              | Install the required runtime on the host or provide a working custom server        |

Check each failing download from the Gateway host, including redirect destinations.
OpenClaw does not select a mirror or disable TLS or checksum verification. To route
downloads through a proxy, configure the [Network Proxy](/security/network-proxy) for
the Gateway process and [validate it](/cli/proxy#validate).

For a host without download access, transfer the models and a working `llama-server`
from a trusted machine, verify the publisher's checksums, then use local paths or
**Existing llama-server**. Use explicit local paths rather than `hf:` sources, which
need upstream metadata after a restart.

[ONNX](/plugins/onnx) models have their own downloads.

## Troubleshooting

- **Managed setup:** run `openclaw doctor` and `openclaw memory status --deep`.
- **Server health:** check `/health`, `/models`, and `/props`. HTTP 503 means loading.
- **No tools:** use a tool-capable Jinja template (`/props`:
  `chat_template_caps.supports_tool_calls: true`).
- **Windows:** managed builds require the Microsoft Visual C++ 2015-2022
  Redistributable.
- **Missing Linux library:** for `libssl.so.3` or `libcrypto.so.3`, install OpenSSL 3
  (`libssl3t64` or `libssl3`); OpenSSL 4 does not replace it. For `libgomp.so.1`,
  install `libgomp1`. Then rerun llama.cpp setup, run `openclaw memory status --deep`,
  and retry `openclaw memory index --force`. Existing indexes are preserved.
- **The setup tool check fails:** retry after reviewing the model's tool support, or
  choose another model.
- **Compaction or memory-flush timeouts:** see
  [Local models troubleshooting](/gateway/local-models#troubleshooting).
- **Embedding server keeps exiting or is OOM-killed:** serve embeddings from an
  external [llmman](/providers/llmman#advanced-configuration) daemon instead.

## Related

- [Local model services](/gateway/local-model-services)
- [Model providers](/concepts/model-providers)
- [LM Studio](/providers/lmstudio)
