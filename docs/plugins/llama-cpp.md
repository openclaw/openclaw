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
`llama-app/<server-model-id>`, including slashes and quantization suffixes. Local
servers without a key need no placeholder. For protected endpoints, use
`LLAMA_APP_API_KEY` or the provider's API-key and header SecretRefs.

This connection is separate from `models.providers.llama-cpp`. Refreshing the
catalog never downloads, loads, or unloads models.

### Set up the app connection

1. Get the app from [llama.app](https://llama.app/), download a model in it, and
   keep the app open. OpenClaw does not install the app or choose a model.
2. Choose **Llama** in provider setup.

Fresh automatic setup prefers a usable model served by the Llama app on the Gateway
host, after existing configured models, saved sign-ins, and supported cloud
credentials. A standalone llama-server on the same port is treated as llama.cpp.
For remote or forwarded servers, choose **Llama** explicitly.

The endpoint must be reachable **from the Gateway**. Windows-host loopback and a
WSL Gateway's loopback are different network locations. Setup does not change
firewall, proxy, or WSL networking.

A successful setup probe does not prove that tools or vision work.

## Choose server ownership

| Setup choice          | Process owner                 | Local embeddings |
| --------------------- | ----------------------------- | ---------------- |
| Managed local server  | OpenClaw                      | Yes              |
| Existing llama-server | You or an external supervisor | No               |

If `models.providers.llama-cpp.localService` exists, OpenClaw manages the process.
Without it, `baseUrl` identifies an existing endpoint. Switching choices rewrites
these settings on the same provider.

## Managed local server

Choose **Managed local server** when OpenClaw should install, start, and stop the
server. The model is installed and runs on the **Gateway host**, not on the
computer running your browser. The managed loopback server needs no API key; an
existing `apiKey` SecretRef stays in your config but is not used.

Review the host, backend, model, and download size, then confirm. Setup verifies
the pinned files, starts a loopback endpoint, and checks both a reply and a tool
call before it saves the new default. Each check has a 90-second deadline, which
`agents.defaults.timeoutSeconds` does not extend. If setup is cancelled or fails,
your previous default model stays selected and verified downloads stay cached.

If the managed server executable goes missing, chat and local embeddings restore
the same build. Custom server paths and installations from older releases need
manual repair or another setup run.

Managed local models use structured [Tool Search](/tools/tool-search) unless you
configured it explicitly. On CPU-only hosts, the first reply can take several
minutes.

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
  model when memory or disk is limited. Separate NVIDIA cards are not added together.
- Qwen3.8 is the first recommendation when it fits. Muse can fit a 24 GiB NVIDIA
  card where Qwen3.8 does not. CPU recommendations stop at Qwen3.5 9B.
- Existing Gemma 4 E2B, E4B, and 26B A4B configurations keep working.
- The download also includes your configured local embedding model, or EmbeddingGemma 2
  by default (about 0.3 GB, text-only). Leave extra disk space for the runtime and
  staging.

If memory search has no settings yet, the first managed setup also offers to enable
local memory search. It does not change existing memory choices or rebuild indexes.

Interrupted downloads restart from the beginning. Setup removes managed leftovers
older than ten minutes before it measures free space.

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

If an NVIDIA GPU has no compatible managed CUDA build, setup uses the CPU and says so in
the confirmation. OpenClaw does not auto-select ROCm, SYCL, OpenVINO, or Vulkan builds. For other
acceleration, run a compatible server yourself and choose **Existing llama-server**.

On Linux, llmman can serve on an NVIDIA (CUDA, llmman 0.1.694 or newer), AMD (ROCm),
or Vulkan GPU. Stop any running llmman daemon, start `llmman serve --runtime bin`,
then run `llmman pull`. Pulling first can start a daemon with the default runtime.
See [llmman provider setup](/providers/llmman#getting-started).

Runtime validation can take up to two minutes per version check and can be cancelled.

### Direct I/O on your own Linux CUDA build

On Linux, OpenClaw adds `load-mode = dio # OpenClaw default` to chat, OCR and
vision presets when your custom `llama-server` lists a CUDA device and supports
`--load-mode` (b10105 or later). Managed builds and embeddings are unchanged.
On a DGX Spark, a cold 16.5 GB model loaded in 4.2 seconds instead of 17.
Direct I/O rereads disk on every load, so a warm cache can be faster with mmap.

To keep mmap, set `load-mode = mmap` in `[*]`. OpenClaw removes only its marked
line. It respects load-mode and legacy mmap, mlock and direct-I/O options in
model sections, `[*]`, `localService.args`, `localService.env` and llama.cpp's
system and user `config.ini` (global, `[default]` or `[*]`). A read-only preset
stays usable if only the marked line would change.

The Gateway probes `--list-devices` and `--help` in the background, retrying
failures on the next preset update. The cache key includes binary path, size,
modification time, service working directory and environment. CLI setup doesn't
probe. A cold start drops an unverified default. To avoid interrupting requests,
existing sections wait for the router to stop before gaining the default. New
sections can use it immediately.

A path alias or overlapping first requests can still cause a reload. Sections
outside `provider.models` are rebuilt with load settings at the end. An argument
value that looks like a load switch also suppresses the default.

### Managed embedding settings

Managed embeddings default to one server slot (`parallel = 1`), a 2,048-token
context, and a 2,048-token physical batch (`ubatch-size`). Your own context, batch,
and slot settings in the preset's embedding section, `[*]`, or the service's
arguments or environment take precedence. If you change the slot count, size the
context too, because llama.cpp can divide it across slots. Setup keeps your comments
and extra options on retained models, and removes model sections that are no longer
configured.

`memory.search.outputDimensionality` shortens local embedding vectors. Use a GGUF
model that supports dimensionality reduction; asking for more than the model returns
fails. If an index still holds native-size vectors, rebuild it with
`openclaw memory index --force --agent <id>`.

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

This flag is not available in v2026.10.5; use the interactive commands there. It
uses the enabled agents' configured embedding model, and agents that use local
memory must agree on that model. Without the flag, non-interactive managed setup
fails before downloading. Managed chat models always need interactive setup.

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
**Set up model** for the managed local server in the Control UI. Both choices take
effect when setup finishes. Turning it on also moves the model from the CPU to the
graphics card. Answers can be worded slightly differently.

If the model no longer fits on the graphics card, OpenClaw turns the helper off, logs
a warning, and answers with the model alone. It stays off until you turn it on in
setup. Other pairs need your own [existing llama-server](/plugins/llama-cpp#existing-llama-server).

## Managed local OCR and vision

Automatic media setup needs a **Linux x64 Gateway with CPU execution**. On other
hosts, configure another image provider. Run this on the Gateway host:

```bash
openclaw models auth login --provider llama-cpp --method local-media
```

Setup shows the host, backend, downloads, and memory budget, and asks before it
downloads anything. It runs one OCR and one vision check and saves the configuration
only when both pass. Updating OpenClaw never activates these routes.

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

Setup stores its selections in `models.providers.llama-cpp.params.mediaModels`, adds
an image route in `tools.media.models`, and sets local vision as
`agents.defaults.imageModel` with no fallbacks. Chat, embedding, and other provider
settings stay intact. Before you run it:

- Give existing media entries explicit `capabilities`, so setup can keep audio/video
  routes while it replaces image routes.
- Configure external servers and managed direct-model commands as managed routers.
- Lower router arguments for image tokens, context, or parallelism that exceed the
  recipes' budgets, or move them into the individual model sections.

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
the llama.cpp default since `b11521`; older native builds default to port 8080.
The official Docker image listens on port 8080 inside the container: publish
`-p 127.0.0.1:9931:8080`, or enter `localhost:8080` if you already publish host port 8080.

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

OpenClaw reads `/health`, `/models` (or `/v1/models`), and `/props`. Discovery never
loads, unloads, or downloads models. After you load a model yourself, refresh its
context and tool facts:

```bash
openclaw models list --provider llama-cpp --refresh
```

Refresh does not change your explicit overrides. It reports authentication or
availability errors; fix the server or credentials, then refresh again. Until a model
is loaded, OpenClaw can assume 128,000 tokens and no tool support.

Older setup versions may have saved `contextWindow: 128000`,
`contextTokens: 128000`, and `compat.supportsTools: false` for unloaded models. If you
did not set those yourself, remove the model row from
`models.providers.llama-cpp.models`, load the model, then refresh. Rerunning setup
alone keeps them.

| Fact                              | Source                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------- |
| Native capacity (`contextWindow`) | `context_length` or `meta.n_ctx_train`, then `context_window` or `context_size` |
| Serving limit (`contextTokens`)   | `/props` or `meta.n_ctx`                                                        |
| Total parameters                  | `meta.n_params` or `parameterCount`                                             |

Thinking levels appear only when the server reports effort support. Without it, a
template that supports `enable_thinking` offers `off` (the default) and `low` (on).

`models.providers.llama-cpp.request.allowPrivateNetwork: true` lets discovery and
inference reach a link-local server, such as a Podman host gateway. It also permits
other blocked addresses, including metadata addresses, so use it only for a trusted
endpoint. `false` disables private-network trust for both.

### Authentication and endpoint replacement

Existing endpoints support no auth, API keys, SecretRefs, auth profiles, and explicit
authorization headers. An explicit `Authorization` header wins over a discovered API
key unless setup receives a new key. Endpoint URLs with a username or password are
rejected. For initial setup:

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

`merge` mode saves the connection and your overrides. `replace` mode also saves
discovered rows.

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
search, including keyword search, pauses until the index is rebuilt. Indexes built by
older versions without EmbeddingGemma task prefixes rebuild once on their own, and
usable keyword search stays available during that rebuild.

### Upgrading local embeddings

Fresh managed setup selects EmbeddingGemma 2 Q8_0 (768 dimensions, text only). During
an update, Doctor pins an existing setup that never named a model to EmbeddingGemma
300M, so its index keeps working. Explicit and per-agent model choices are kept. If
you upgrade a package or source install directly, run `openclaw doctor --fix` before
restarting.

Set `memory.search.local.modelPath` explicitly in these cases:

- You wrote the router configuration by hand. Without it, the setup counts as an
  existing 300M setup.
- Your service starts with a direct `--model` argument instead of `--models-preset`.
  Use the model the service actually loads; otherwise embeddings do not start.

To switch from 300M to EmbeddingGemma 2:

1. Set `memory.search.local.modelPath` to the URI above, and update per-agent
   overrides.
2. Rerun managed setup, or install a compatible build at your own executable path. The
   preset section name `embeddinggemma-300m-qat-q8_0` stays the same.
3. Rebuild each agent with `openclaw memory index --force --agent <id>`, following the
   [memory CLI's offline maintenance procedure](/cli/memory).
4. Verify with `openclaw memory status --deep --agent <id>`.

The models' vectors are not compatible, and memory search is paused until the rebuild
finishes. To undo, restore the previous model, and rebuild if you already rebuilt.
Source notes are not changed.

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
  A missing `/metrics` is harmless.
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
