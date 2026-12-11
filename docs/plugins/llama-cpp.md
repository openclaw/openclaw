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

The `llama-cpp` plugin provides one `llama-cpp` model provider. OpenClaw can
manage a local `llama-server` or connect to one that you operate. Both choices
use `llama-cpp/<model>` references and the OpenAI-compatible transport.

The plugin ships with OpenClaw. Choose llama.cpp in onboarding:

```bash
openclaw onboard
```

## Llama.app catalog and inference

The same plugin supplies the separate `llama-app` provider for
[Llama](https://llama.app). A connection can use its default API endpoint:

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
`llama-app/<server-model-id>`, preserving slashes and quantization suffixes.
Keyless local servers need no placeholder key in saved configuration.
`LLAMA_APP_API_KEY` or the provider's normal API-key and header SecretRefs
support protected endpoints without reusing llama.cpp credentials.

This connection does not replace `models.providers.llama-cpp`, adopt its
managed process, or change an existing default. Catalog refresh is passive:
it never downloads, loads, wakes, or unloads models. The app remains responsible
for the server and inference-triggered model loading. Run it on the Gateway
host or use an endpoint the Gateway can reach.

### Set up the app connection

Fresh automatic setup prefers a usable model served by the Llama desktop app
on the Gateway host. A standalone llama-server on the same port keeps its
llama.cpp identity. For remote, forwarded, or externally managed servers,
choose **Llama** explicitly to use the app connection. Existing configured models, saved sign-ins and supported
cloud credentials retain their earlier priority. This preference never installs
Llama or replaces a configured default.

Choose **Llama** in provider setup. On a fresh machine, first get the app from
[llama.app](https://llama.app/), choose and download a model inside Llama, and
keep the app open. OpenClaw's setup explains this handoff; it does not install
the app, choose a download on your behalf, or adopt the app's cache or process.
If the server is unavailable or has no usable models, setup stays incomplete
and names what to do before retrying.

Guided detection is passive and preparation rechecks the exact selected model.
The app may load a cold model when the subsequent inference probe runs. A
successful tool-free setup probe does not qualify tools or vision.
Normal merge-mode setup saves connection facts, not a snapshot of discovered
model rows; authored overrides survive. Explicit model-catalog replace mode
continues to seed the catalog through the shared connection policy.

The endpoint must be reachable **from the Gateway**, not just the desktop app.
In particular, Windows-host loopback and a WSL Gateway's loopback are not the
same network location. Use an authenticated, reachable endpoint where required;
setup does not change firewall, proxy, or WSL networking settings.

## Choose server ownership

| Setup choice          | Process owner                 | Local embeddings |
| --------------------- | ----------------------------- | ---------------- |
| Managed local server  | OpenClaw                      | Yes              |
| Existing llama-server | You or an external supervisor | No               |

`models.providers.llama-cpp.localService` is the ownership discriminator. If
it exists, OpenClaw manages the process. Without it, `baseUrl` identifies an
existing endpoint. Switching choices rewrites ownership-specific state on the
same provider. It never creates another provider namespace.

Managed llama.cpp uses the plugin's non-secret authentication marker. An older
`apiKey` SecretRef stays in your configuration but is inactive for this managed
transport. Explicit headers and request credentials still resolve normally.
Other managed providers retain their own authentication rules; `localService`
alone does not make an authored API key optional.

## Managed local server

The managed loopback server does not need an API key. Fresh setup leaves `apiKey`
unset; the provider supplies its non-secret authentication marker at runtime.
Existing configured credentials are preserved for Doctor and explicit secret
migration, and external servers retain their own authentication requirements.

Choose **Managed local server** when OpenClaw should install, start, and stop
the server. Setup reads the **Gateway host's** hardware and recommends a model
from its available memory, GPU capability, and free disk space. A browser
connected to a remote Gateway installs and runs the model on that Gateway,
not on the browser's computer.

Review the named host, execution backend, model, and download size, then confirm
the download. Setup verifies pinned model files and the llama.cpp build,
prepares a loopback endpoint, and checks inference before saving the new
default. Guided activation also asks the model to read a temporary file through
an OpenClaw tool and return its contents. The tool check uses an isolated
workspace without your agent's bootstrap instructions. A plain text reply alone
does not pass that check. Each verification check has a 90-second deadline.
Changing `agents.defaults.timeoutSeconds` does not extend setup verification.
Failures identify whether the response check or tool-use check timed out.

If the configured server executable is missing from OpenClaw's current managed
installation, chat and local embeddings restore the same verified build before
starting it. Custom server paths and installations from older releases still
require manual repair or rerunning setup.

On macOS, stopping a chat during orphaned managed-server recovery waits for
process cleanup. Other pending chats can continue recovery with their own
requests; cleanup failures still stop preparation and report the error.

Managed local models automatically use structured [Tool Search](/tools/tool-search)
unless you have explicitly configured it. Optional capabilities remain available.
Their schemas load as needed, reducing the input the model must process before
replying. Setup does not enable lean mode. Normal chats still
include your agent's instructions. On CPU-only hosts, the first reply can take
several minutes even after setup verification succeeds.

### Model recommendations

Setup prefers these text-only recipes as memory permits. Each uses a 65,536-token
context and supports tools:

| Model                   | Chat download | Minimum host memory         |
| ----------------------- | ------------- | --------------------------- |
| Qwen3.5 4B Q4_K_M       | About 2.7 GB  | 8 GiB                       |
| Qwen3.5 9B Q4_K_M       | About 5.7 GB  | 16 GiB                      |
| Gemma 4 12B IT Q4_K_M   | About 7.1 GB  | 24 GiB and GPU acceleration |
| Muse Glimmer 30B Q4_K_M | About 16.8 GB | 32 GiB and GPU acceleration |
| Qwen3.8 27B UD-Q4_K_M   | About 16.5 GB | 32 GiB and GPU acceleration |

Qwen3.8 is the first recommendation when its memory budget fits. Muse has a
smaller context-cache budget and can fit a 24 GiB NVIDIA card where Qwen3.8
does not. CPU recommendations stop at Qwen3.5 9B. Gemma 4 E2B, E4B, and 26B A4B
remain in the catalog for existing routes and cached downloads. The recommendation
order is a product default, not a claim that one model wins every task.

These are selection floors, not guaranteed fit or speed. Setup reserves memory
for the operating system, context cache, runtime, and default embedding model. It accounts
for current memory pressure and container memory limits, and may recommend a
smaller model when RAM, GPU memory, or disk space is limited. Separate NVIDIA
cards are not added together to assume a model will fit. Existing Gemma 4 E4B
configurations and cached custom models remain supported.

The chat download also includes your configured local embedding model, or
EmbeddingGemma 2 by default (about 0.3 GB, text-only). Leave additional disk space for the
runtime and download staging. Setup checks this before offering a recommended model.
When the cache and runtime use independent volumes, setup checks each volume's
free space separately. Shared storage pools and volumes whose independence cannot
be established use a combined reserve.
Custom embedding models may need more memory and disk space than these budgets.

When memory search has no authored settings, the first managed-server confirmation
also offers to enable local memory search with that downloaded model. Accepting it
saves the local embedding selection after chat verification succeeds. It does not
change an existing shared or per-agent memory choice, or enable local memory when
a managed server is already configured. Setup does not rebuild memory indexes.

Before measuring free space, setup removes managed download and extraction
leftovers that have not been modified for more than ten minutes. In the model cache,
this preflight checks only partials for built-in chat, embedding, and media artifacts.
A custom download checks partials for its own destination when it starts; a shared
cache is not swept by a generic filename suffix. Recent files
are left alone so another active download can continue. Interrupted downloads
restart from the beginning; they are not resumed. Cleanup failures produce a
warning without stopping setup.

### Execution backends

| Gateway host                                         | Managed backend           |
| ---------------------------------------------------- | ------------------------- |
| macOS on Apple silicon                               | Metal with unified memory |
| macOS on Intel                                       | CPU                       |
| Linux x64 or arm64                                   | CPU                       |
| Windows x64 with a supported NVIDIA GPU              | CUDA 12.4                 |
| Windows x64 without supported CUDA, or Windows arm64 | CPU                       |

The verified Windows CUDA build requires NVIDIA driver 551.78 or newer and
compute capability 5.0 or newer. Setup checks the driver and installed runtime's
device discovery. When an NVIDIA GPU has no compatible managed CUDA build,
setup explains the limitation and names CPU execution in the confirmation.
For other acceleration backends, run a compatible server yourself and choose
**Existing llama-server**.

On Linux, llmman can serve on an NVIDIA (CUDA, llmman 0.1.694 or newer), AMD
(ROCm), or Vulkan GPU. It downloads a matching `llama-server` and checks it
against the release digest. Stop any running llmman daemon, then start
`llmman serve --runtime bin` before running `llmman pull`. Pulling first can
start a daemon with the default runtime. Follow the
[llmman provider setup](/providers/llmman#getting-started) to connect OpenClaw.

Runtime validation allows up to two minutes per executable version check so
macOS security assessment and Metal initialization can finish after installation
or when reusing a runtime. Setup remains cancellable during validation.

The verified macOS builds require macOS 13.3 or later, and setup stops before
downloading on older releases. To keep managed chat and local embeddings there,
[configure a compatible build](/plugins/llama-cpp#use-your-own-llama-server-build) instead.

Managed Linux builds require glibc 2.34 or later on x64 and 2.38 or later on
arm64. They also load OpenMP (`libgomp1` on Debian/Ubuntu) and OpenSSL 3
(`libssl3t64` or `libssl3` on Debian/Ubuntu) from the system. Minimal server
installs may not include `libgomp1`; install it on the Gateway host with your
system package manager before managed setup. On a fresh install, setup reports
a missing library only after downloading the runtime.

If no recommendation fits, setup explains whether to free memory, free disk
space, or fix cache-directory permissions. Cancelling or failing guided
verification leaves the previous default model selected. A setup candidate has
its own server preset, so verification does not rewrite an existing managed
server's preset. Downloaded files may remain cached for a retry. Setup verifies and reuses cached
recommendations, and charges disk space only for missing model and runtime files.

Managed router presets retain configured chat models in a fixed order and
remove model sections outside that inventory. Chat and embedding preparation
update their owned settings while preserving the header, `[*]` defaults,
comments, and additional options on retained models. Embedding-only setup uses
a fresh preset.

On Linux, when `llama-server --list-devices` for `localService.command` lists a
CUDA device and its `--help` lists `--load-mode` (llama.cpp b10105 and later),
every chat, OCR and vision model section gets `load-mode = dio`. OpenClaw runs
both commands only for an absolute command path, with the service's
`localService.cwd` and its environment (the Gateway's environment plus
`localService.env`), so a GPU hidden from the service gives no default.
llama.cpp then reads the GGUF with direct I/O instead of memory-mapping it.
Measured with a CUDA build of llama.cpp b10809, a 16.5 GB model that was not in
the page cache loaded in 4.2-4.4 seconds instead of 17.0 (33.6 GB: 5.2 instead
of 34.8). With the file already cached, it took 4.2-4.3 seconds instead of 3.4
(33.6 GB: 5.5 instead of 5.6). Direct I/O bypasses the page cache, so every reload reads the
file from disk again. If the file cannot be opened with direct I/O, or a read
fails with `EFAULT` or `EINVAL`, llama.cpp continues with buffered reads. The
managed builds, CPU or CUDA, keep llama.cpp's default, as do Windows and macOS:
the speed-up was measured only on your own CUDA server, and with the b10809 CPU
build direct I/O was not faster and cached loads were slower.
The embedding section is never changed.

No request waits for the two commands. The Gateway starts them in the
background when it starts, and again when a configuration reload changes
`localService` or the provider's models, for the configured
`localService.command`. A preset
update (before each chat or media request to the managed router, on a memory
embedding refresh and during setup) only looks up the answer the Gateway
already has. When it has none, the update starts the commands in the background
if they are not running and leaves the line as it is: a model section that has
`load-mode = dio` keeps it, and a section without it, new or retained, gets
none. The answer itself changes no file and reloads no router.

Adding the line to a model section changes the preset. A running router would
reload it, and llama.cpp would then stop that model's instance, also one that
is loading or generating, so a request using it would fail. OpenClaw therefore
adds the line to a section that is already in the preset only in a preset
update made while no router can be using that preset file: before this Gateway
process has prepared a router for the file (under any path that leads to it),
or while the Gateway manages no local model service at all, so none is
starting, running or serving a request. That is normally the first update
after the Gateway starts, which is written before the router is started.
Otherwise a yes leaves the existing sections exactly as they are, and only a
model section that the update itself creates gets the line (creating a section
is a preset change with or without the default). If the first request arrives
before the commands have answered, the running router keeps llama.cpp's default
for the existing sections. The line is then written by the first preset update
after the Gateway's local model services have stopped (the router stops when
idle after `localService.idleStopMs`) or after a Gateway restart, if the
commands have answered by then. Removing the line is not delayed: a no or
your own load mode removes it on the next preset update.

The Gateway reuses a successful answer, CUDA or not, until the binary's path,
modification time or size, or the service's working directory or environment
changes, and starts over after a Gateway restart: an existing line stays while
the answer is unknown again. A GPU that disappears is therefore noticed after
a restart, not on the next preset update. A failed or timed-out probe (15
seconds per command) gives no answer, so the line also stays as it is, and the
first preset update a minute or more later starts the commands again. A command
file that is missing, for example while it is being replaced, or that changes
between the two commands, also gives no answer.

OpenClaw writes the line as `load-mode = dio # OpenClaw default` (llama.cpp
ignores the comment) and owns only that exact line in a model section: it adds
it, as described above, or removes it on a preset update once it has the
answer. Every other `load-mode` line is yours, including a plain
`load-mode = dio` that you wrote before this default existed: OpenClaw keeps it and
adds no line of its own. It removes its line when the answer above is no or,
with or without an answer, when you choose a load mode anywhere else: another
load
setting in the model's section or in `[*]` (`load-mode` or `lm`, `mlock`,
`mmap`, `no-mmap`, `dio`, `direct-io`, `ndio`, `no-direct-io`, or the
`LLAMA_ARG_LOAD_MODE`, `LLAMA_ARG_MLOCK`, `LLAMA_ARG_MMAP`, `LLAMA_ARG_NO_MMAP`,
`LLAMA_ARG_DIO` and `LLAMA_ARG_NO_DIO` keys), the matching options in
`localService.args`, or those variables in the service environment. Only
`load-mode`, `lm` and `LLAMA_ARG_LOAD_MODE` exist in llama.cpp b10875 and later,
including the pinned release; the other names belong to older builds. To keep
mmap, set `load-mode = mmap` in `[*]` for every model or in the model's section
for one model. Deleting the OpenClaw line is not enough: the next
preset update that has a yes while no router can be using the file adds it
again.

A load mode in llama.cpp's own `config.ini` also counts as your choice, because
a preset line would override it. OpenClaw reads `/etc/llama.cpp/config.ini` and
`llama.cpp/config.ini` under the service's `XDG_CONFIG_HOME` (or `~/.config`)
together with the two commands. One of the load settings above, before the
first section or in `[default]` or `[*]`, makes the answer a no. A file that
exists but cannot be read gives no answer. After a file is added, changed or
removed, the next preset update starts the commands again.

Managed embeddings default to one server slot (`parallel = 1`), a 2,048-token
context, and a 2,048-token physical batch (`ubatch-size`). Memory indexing reserves
four positions for tokenizer overhead and the server's context boundary. These defaults also apply to custom
GGUFs and legacy EmbeddingGemma cache paths. One slot bounds llama.cpp's large
embedding output buffer to one input; the context bound avoids reserving a custom
model's full training context for short memory chunks.

`memory.search.outputDimensionality` truncates local embedding vectors before
L2 normalization, preserving the requested size in the index identity. Use a
GGUF model that supports dimensionality reduction. Without this setting, vectors
retain their native size; requesting a larger size than the model returns fails.
If an existing index contains native-size vectors despite a smaller configured
size, rebuild it with `openclaw memory index --force --agent <id>`.

Existing context, batch, and slot settings in the embedding section, `[*]`, or
the managed service's arguments or environment remain authoritative. OpenClaw adds
the context bound only when no slot count or per-slot context is configured,
because llama.cpp can divide total context across slots. If you choose a different
slot count, size its context too. Long queries or direct embedding requests may
need larger native capacity settings on models that support them.
Missing defaults are added on the next managed preset preparation.

### Set up only local embeddings

When `memory.search.provider` is `local` and chat setup cannot proceed or is
declined, OpenClaw offers a separate embedding-only setup. It installs only the
managed server and the configured embedding model after explicit consent. It
does not add a llama.cpp chat model or change the current chat model. Setup discovery remains
read-only and never installs or downloads anything.

If no recommended chat model fits your memory budget, enable local memory
search and retry setup to get the embedding-only offer (about 0.3 GB for the
default embedding model):

```bash
openclaw config set memory.search.provider local
openclaw models auth login --provider llama-cpp --method local
```

If you use `--profile`, use the same profile for both commands.

If the llama.cpp provider has any configured chat models, embedding-only setup
leaves it unchanged. Move any chat routes to another provider and remove those
model entries before retrying. An existing external llama.cpp server config
must also be removed before OpenClaw can manage embeddings.

### Use your own llama-server build

Guided setup checks the verified installation, not the path in `localService.command`.
To have OpenClaw start your own build on demand, configure the whole provider
entry at once, not just the executable path.

Use a build that supports router presets (`--models-preset`) and reloading them
with `GET /models?reload=1`. Replace the paths with absolute paths on the Gateway
host. Choose a free loopback port and a new, writable preset path. Set
`contextTokens` to a context size your model and host can handle; OpenClaw uses
it for both chat and the server preset.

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

Save the example as a JSON5 file and apply it with `openclaw config patch --file <file>`.
Test chat with `openclaw infer model run --model llama-cpp/my-model --prompt "Hello"`.
For local memory embeddings, set `memory.search.provider` to `local` and
`memory.search.local.modelPath` to your embedding GGUF's absolute path, then run
`openclaw memory status --deep`. Neither route needs another managed setup run.
If you start the server yourself instead, choose [Existing llama-server](/plugins/llama-cpp#existing-llama-server) for chat.

### Use another managed GGUF

Add a model under `models.providers.llama-cpp.models`, select its
`llama-cpp/<id>` reference, and run managed setup again:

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

`modelPath` accepts local paths, cache-relative filenames, full `hf:` file
URIs, and HTTPS GGUF URLs that publish a SHA-256 response digest. The default
cache is `~/.openclaw/models/llama.cpp`. A configured `modelCacheDir` remains
authoritative for managed setup.
Concurrent chats share pending GGUF verification or download work. Stopping one
chat cancels only that chat's wait; the shared work continues for other chats.

Setup resolves model aliases and account-qualified references to the selected
authored model, and keeps that model even when it is not cached. It shows
the download size from the pinned recipe or source metadata when available and
asks before downloading. Invalid sources produce a model-specific error instead
of a different recommendation. Declining leaves the configured routes unchanged.
The hardware recommendation applies when no managed chat models are configured;
custom models remain subject to the source's checksum and runtime verification.

### Faster replies with a helper model

Some catalog models have a small matching speed-up model that lets them finish
answers faster. When the selected model and this machine qualify, managed setup
first asks to install the model, then says whether the speed-up model is on or
off and offers two choices: turn it on (or keep it on), or leave it off (or turn
it off). The question says that the model then runs on the NVIDIA graphics card
instead of the CPU, what it still needs to download, and how much graphics card
memory the model and helper use together. Answers can be worded slightly
differently from the model running alone.

This is the only place to turn it on or off: run managed setup again and pick
the other choice. In the Control UI, choose **Set up model** for the managed
local server, which stays available while the managed llama.cpp server is
installed. Running it again there, including to repair an install whose model
file is gone, does not change the model your agent uses. Setup tests the model
before saving, so a runtime that cannot load it is not saved. The current choice
is listed first. Both choices take effect when setup finishes, without a manual
restart, and the previous server, with its memory,
stops by itself after 10 idle minutes. Setup keeps your own edits to the managed
preset and removes only the lines it wrote; a line you changed counts as yours.
Turning it off keeps the downloaded files, so turning it back on does not
download them again. If the graphics card runtime or the helper cannot be
installed, setup says so and finishes with the model alone on the CPU.

The initial combination is Muse Glimmer 30B Q4_K_M with its DFlash2 Q4_K_M
helper, on Linux x64 with a single NVIDIA L40S. Turning the helper on also moves
the model to the graphics card with the managed CUDA 12.8 runtime, which needs
NVIDIA driver 570.26 or newer
([CUDA 12.8 release notes](https://docs.nvidia.com/cuda/archive/12.8.0/cuda-toolkit-release-notes/index.html),
checked December 7, 2026). The helper is a 1.65 GB download and the runtime
about 0.81 GB; together, the model and helper use up to 23 GiB of graphics card
memory. With the helper off, the runtime is the same as without this feature:
CPU on Linux. CPU, Metal, Windows, other GPUs, larger contexts, and custom model
files do not offer it. The selected model and context are never reduced to make
the helper fit. Fresh setup recommends a model for the CPU runtime; to get the
question, configure Muse Glimmer 30B as the managed model and run setup again.

With the helper on, the whole model must stay on the graphics card. If it no
longer fits there (for example, the card is busy), OpenClaw turns the helper
off, logs a warning, and answers with the model alone. It stays off until you
turn it back on in setup. Running setup again on a machine that no longer
qualifies says that the helper is now off.

Custom pairs remain available through a separately configured
[existing llama-server](/plugins/llama-cpp#existing-llama-server). OpenClaw does
not guess compatibility from nearby filenames.

## Managed local OCR and vision

Run this on the Gateway host:

```bash
openclaw models auth login --provider llama-cpp --method local-media
```

Setup recommends separate OCR and vision recipes from the Gateway's hardware,
current available memory, supported runtime backend, and free disk. It shows the
host, backend, model and projector downloads, memory budget, rejected candidates,
and degraded modes before asking permission. No download occurs before consent.

The initial automatic media setup scope is **Linux x64 with CPU execution**. Other
managed backends remain available for chat and embeddings, but automatic OCR and
vision activation on those hosts waits for matching end-to-end verification.
Use a Linux x64 Gateway for this setup, or configure another image provider.
Updating OpenClaw never activates these routes; setup requires explicit consent.

The curated recipes use pinned repository revisions, sizes and SHA-256 checksums
for **both** the model and multimodal projector. The existing managed installer
verifies the llama.cpp runtime. Setup then runs two real images through the
registered image provider: transcription of `OPENCLAW OCR 4827`, and a question
about a red square above a blue circle, with no text in the second image.
Both checks must pass before configuration is saved. Cancellation or failure
retains the previous configuration and removes the candidate preset. Verified
downloads remain cached for retry.

| Role   | Recipe               | Model + projector download | Model memory budget |
| ------ | -------------------- | -------------------------- | ------------------- |
| OCR    | GLM-OCR Q8_0         | About 1.43 GB              | 4 GiB               |
| Vision | SmolVLM2 2.2B Q4_K_M | About 1.71 GB              | 5 GiB               |

A complete pair needs at least 6 GiB host RAM, sufficient **available** memory
after headroom, and disk for missing files plus runtime staging. These are
eligibility floors, not guarantees of speed or accuracy. Only one router model
is resident at a time, including existing chat and embedding models. Switching
tasks can incur model-loading latency. No additional model process manager is
installed.

### Choose the image task

The `local_image` tool accepts a local path or `media://` reference and an explicit
task:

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

Omitting `task` selects vision. OCR transcribes visible text; it does not replace
visual interpretation of photographs, charts, maps or interfaces. The tool maps
the typed task to the installed model and uses the same registered provider as
normal image understanding. Prompt keywords never select the route. Local file
permissions, input limits, cancellation and output limits still apply. The tool
is unavailable in sandboxes because it requires the host's local file access.

Setup records these selections in `models.providers.llama-cpp.params.mediaModels`,
adds the two image-capable models to the existing inventory, sets an explicit
image route in `tools.media.models`, and selects local vision as
`agents.defaults.imageModel` with no fallbacks. Existing chat defaults, embedding
configuration, model inventory, provider settings and retained preset comments
remain intact. Existing media entries need explicit `capabilities` so setup can
preserve audio/video routes while replacing image routes. External servers and
managed direct-model commands must first be configured as managed routers.
Router command-line limits override model presets. Setup rejects image-token,
context, or parallelism arguments that exceed the media recipes' budgets; lower
those limits or place them in the existing models' individual preset sections.
Compatible lower limits and unrelated router options are preserved.

The CLI can also select the installed OCR route explicitly:

```bash
openclaw infer image describe --file ./receipt.png \
  --model llama-cpp/glm-ocr-q8_0 --timeout-ms 600000 --json
```

### Privacy and limits

The managed image routes use the loopback server without remote fallback.
They reject explicit request proxies and environment proxy routing for that
address. If your host uses an HTTP proxy, include the managed server address in
`NO_PROXY` (for example, `127.0.0.1,::1`) before setup and inference.
Inference never downloads missing models or projectors; rerun setup to repair
the cache. Original media remains available to the normal pipeline. **An existing
cloud chat model can still receive original images under its native-vision
policy.** Local image preprocessing does not change the main chat provider.

The initial models process one image per request, with a 10 MiB input ceiling and
bounded image encoding and output. Dense text may need separate crops. GLM-OCR
does not install document layout detection or PDF rendering. Small vision models
can misinterpret complex diagrams and spatial relationships; setup checks basic
functionality, not general accuracy. Each verification request has a deadline of
up to ten minutes to accommodate CPU inference; a shorter configured image
timeout still applies.

## Existing llama-server

Choose **Existing llama-server** when another terminal, container, service
manager, or machine owns the process.

Setup and guided detection look for a server at `http://127.0.0.1:9931`.
Native llama.cpp builds use port 9931 by default starting with `b11521`.
The official Docker image still listens on port 8080 inside the container.
When OpenClaw runs on the Docker host, publish `-p 127.0.0.1:9931:8080` for
automatic detection, or enter `localhost:8080` if you already publish host port 8080.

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
    endpoint. Enable API-key authentication only when the server or proxy
    requires it.

    The URL prompt accepts HTTP or HTTPS endpoints and host shorthand such as
    `localhost:9931`. Invalid URLs and embedded credentials are rejected inline
    so you can correct the endpoint without restarting setup. For a native build
    before `b11521`, enter `localhost:8080` if it uses its default port.

  </Step>
  <Step title="Select the model">
    ```bash
    openclaw models list --provider llama-cpp
    openclaw models set llama-cpp/my-model
    ```
  </Step>
</Steps>

OpenClaw reads `/health`, `/models` (falling back to `/v1/models`), and
`/props`. Router property checks use `autoload=false`. Discovery never loads,
wakes, unloads, downloads, or reloads models.

Discovery and inference share the provider's private-network request policy.
`models.providers.llama-cpp.request.allowPrivateNetwork: true` permits both to
reach an operator-controlled link-local server, such as a Podman host gateway.
The same opt-in also permits addresses otherwise blocked by the inference
policy, including metadata addresses; use it only for a trusted endpoint.
Setting it to `false` disables private-network and configured-origin trust
for both discovery and inference. Discovery has no separate retry or redirect
exception.

Discovery offers scalar thinking levels only when the server reports effort
support. Without it, a discovered template that directly switches a thinking
marker with `enable_thinking` offers `off` (the default) and `low` (on).
Configured model rows keep their existing controls and defaults.

When both limits are reported, OpenClaw keeps the model's native capacity in
`contextWindow` and the effective serving limit in `contextTokens`.
Native capacity comes from the model row's `context_length` or
`meta.n_ctx_train`; the serving limit comes from generation settings in
`/props` or the loaded row's `meta.n_ctx`. For example, a model can advertise
40,960 tokens while its server slot is configured for 4,096. A cold row reporting
only native capacity does not establish an effective serving limit. Discovered
output budgets respect an observed serving limit; authored context overrides
remain authoritative.

Normal merge-mode setup saves the connection and preserves authored model
overrides; discovered rows stay in the provider-owned runtime catalog. Explicit
replace mode seeds discovered rows through the shared connection policy,
leaving unverified context and tool fields unset. Inference preparation can use
a 128,000-token context fallback and keeps unknown tools disabled, but those
fallbacks are not advertised as catalog facts or saved as model overrides.
After loading a model yourself, refresh its live facts:

```bash
openclaw models list --provider llama-cpp --refresh
```

Refresh fills unset context and tool fields in the runtime catalog from live
`/props`, without changing your explicit overrides or loading other models.
Older setup versions may have saved `contextWindow: 128000`,
`contextTokens: 128000`, and `compat.supportsTools: false` for unloaded models.
If those were generated by setup rather than values you intended to pin, remove
the affected model row from `models.providers.llama-cpp.models`, then refresh
or rerun **Existing llama-server** setup. Load the model first to discover its
actual limits. Rerunning setup alone preserves existing overrides.

Refreshing a configured external server reports authentication rejection or
unavailability when discovery fails. Previously discovered models remain visible
only while their endpoint and credentials are unchanged. A successful empty list
removes discovered rows. Explicit configured models remain. Restore the server or
correct its credentials, then refresh again to recover the live inventory.

### Authentication and endpoint replacement

Existing endpoints support no auth, API keys, SecretRefs, auth profiles, and
explicit authorization headers. An explicit `Authorization` header wins over
ambient API-key discovery unless setup receives a new key. Choosing no API key
removes the default llama.cpp auth profile and stale inline key fields while
preserving an explicit `Authorization` header and unrelated headers. Endpoint
URLs containing a username or password are rejected.

```bash
export LLAMA_SERVER_API_KEY="<API_KEY>"
openclaw onboard
```

When the endpoint changes, setup does not send the old endpoint's environment,
profile, configured key, or header credentials to the replacement. Switching
from managed mode also removes `localService`, managed model/cache parameters,
and the managed request timeout before discovery.

For non-interactive setup:

```bash
openclaw onboard \
  --non-interactive \
  --accept-risk \
  --auth-choice llama-cpp-existing-server \
  --custom-base-url http://127.0.0.1:9931/v1 \
  --custom-model-id my-model
```

Use `--llama-server-api-key <API_KEY>` when a replacement endpoint requires a
new credential. `LLAMA_SERVER_API_KEY` remains available for initial setup and
unchanged endpoints.

### Manual configuration

Guided setup is recommended because it verifies discovery. The minimal manual
shape is:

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

Custom provider IDs may also point at llama-server through the generic
OpenAI-compatible path. They remain custom providers and should declare the
`llamacpp` tool-schema profile explicitly. See [custom provider capability
declarations](/gateway/config-tools#custom-provider-capability-declarations).

## Requests and local embeddings

Both ownership choices use OpenClaw's normal chat, image, streaming, and tool
transport. The llama.cpp compatibility family cleans unsupported tool-schema
constraints. Agent turns and standalone completions also map thinking-off
requests to the server's chat-template flag and adapt JSON Schema requests
for older llama-server builds.

For tool continuations with an unchanged prompt prefix, OpenClaw uses the server's
measured context usage plus newly appended content to budget the next response.
This avoids charging historical reasoning that the chat template discards.
The first request of an attempt, a request with a changed prefix, or a request with
a response schema keeps the conservative payload estimate. Replayed reasoning is
preserved for templates that need it, and genuinely full contexts still trigger
output limits or compaction.

Local memory embeddings require managed mode:

For automated embedding-only setup, configure local memory and explicitly consent
to downloading the embedding model and verified llama.cpp runtime:

This unattended option is not available in v2026.10.5. If your installation
rejects `--llama-cpp-embedding-only`, use the [interactive embedding-only
setup](/plugins/llama-cpp#set-up-only-local-embeddings) instead.

```bash
openclaw config set memory.search.provider local
openclaw onboard --non-interactive --accept-risk \
  --auth-choice llama-cpp --llama-cpp-embedding-only
openclaw memory index --force
openclaw memory status --deep
```

`--llama-cpp-embedding-only` installs only the embedding model (about 0.3 GB by
default) and server runtime. It uses the same setup path as interactive
embedding-only setup and preserves your chat model. It honors an enabled agent's
configured embedding model; agents using local memory must agree on that model.
An existing external server or managed chat route cannot be replaced by this
embedding-only path. Without the consent flag, non-interactive managed setup fails
before downloading anything. Non-interactive managed setup is embedding-only;
managed chat models require interactive setup.

To choose the embedding model explicitly:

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

The default EmbeddingGemma model automatically receives different task prefixes
for search queries and indexed documents. Existing indexes built without these
prefixes rebuild once on the next search or sync, without `--force`. Cached raw
embeddings are not reused. Keyword search remains available during this
format-compatible recovery when the keyword index is usable; switching to a
different embedding model instead pauses all memory search until rebuilding.
Run `openclaw memory status --index` after intentionally changing the embedding
model.

### Upgrading local embeddings

Fresh managed setup selects EmbeddingGemma 2 Q8_0 and saves the selected model
explicitly. It produces 768-dimensional text vectors.
Its text-only download does not include a multimodal projector or enable image,
audio, or video indexing. The operating context and physical batch remain 2,048
tokens to preserve memory budgets and support explicitly configured older models.

Normal OpenClaw updates run Doctor. For an existing managed router using
`--models-preset`, Doctor makes an implicit legacy local-memory selection explicit
as EmbeddingGemma 300M, preserving its embedding space and usable index without a
rebuild. Explicit model selections and per-agent overrides remain authoritative.
This preservation does not depend on the runtime executable path.
For a newly hand-written router configuration, set the EmbeddingGemma 2 URI
explicitly; an implicit selection is conservatively treated as an existing setup.

Doctor keeps the configured executable. An existing 300M index can keep using
its installed `b10809` runtime offline. Direct package/source upgrades should run
`openclaw doctor --fix` before restarting to pin the existing model. Managed
setup verifies a replacement runtime before saving its command.

Services started with a direct `--model` argument instead of a managed
`--models-preset` must set `memory.search.local.modelPath` to the model they
actually load. Without that explicit selection, initialization stops before
downloading or embedding rather than labeling existing vectors as the new default.
To use the managed default, rerun llama.cpp setup; changing `modelPath` alone
does not replace a model selected by custom service arguments.

An explicit `memory.search.local.modelPath`, including the previous 300M model
or its cache path, remains authoritative. To opt into the new model, select the
URI above and update any affected per-agent overrides. For an OpenClaw-managed
runtime, rerun managed setup. If you manage the executable yourself, install a
compatible build at your configured path instead. In the existing preset, the historical
`embeddinggemma-300m-qat-q8_0` section name is a stable router address, not the
embedding index's model identity.

The two models have different vector spaces even though both return 768 numbers.
Old vectors are never relabeled or reused for the new model. After switching,
rebuild each affected agent with `openclaw memory index --force --agent <id>`,
following the [memory CLI's offline maintenance procedure](/cli/memory), then
verify with `openclaw memory status --deep --agent <id>`. A model mismatch pauses
all memory search, including keyword results, until rebuilding finishes. To undo
a switch before rebuilding, restore the previous model. After rebuilding,
restore the previous model and rebuild again. Source notes remain intact.

## Download access and offline hosts

Local inference does not mean setup is offline. Managed setup downloads separate
artifacts on the **Gateway host**:

| Stage                                                                          | Source                                                                  | Existing offline alternative                                                       |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Chat, embeddings, OCR models, and vision projectors                            | Hugging Face model repositories and their download redirects            | Provide local GGUF paths; image models also need their matching local projector    |
| Pinned `llama-server` and CUDA libraries                                       | `ggml-org/llama.cpp` GitHub release assets and their download redirects | [Configure a compatible build](/plugins/llama-cpp#use-your-own-llama-server-build) |
| Windows Visual C++ runtime, when the installed runtime cannot start the server | Microsoft download service                                              | Install the required runtime on the host or provide a working custom server        |

Access to a repository page alone does not prove access to its redirected model
or release download. Check each failing stage from the Gateway host, including
redirect destinations. Regional availability varies; OpenClaw does not automatically
select a regional mirror or disable TLS or checksum verification.

For operator-managed routing, use the existing [Network Proxy](/security/network-proxy)
controls and [proxy validation](/cli/proxy#validate). Configure them for the Gateway
process, not only the browser or a separate terminal. The managed proxy's default
loopback policy keeps the local server direct; for environment-only proxy routing,
keep it in `NO_PROXY` as described above. A Hugging Face route does not replace
GitHub or Microsoft access.

For a host without download access, transfer models and a working `llama-server`
from a trusted connected machine, then use the existing local paths or choose
**Existing llama-server**. Verify the files against their publisher's checksums
before configuring them. A cache-relative filename is an explicit local path;
it is not a request to discover a remote model. Recommended model caches retain
pinned checksums. Custom `hf:` sources still need their upstream integrity
metadata after a process restart; use explicit local paths when preparing a
fully offline host.

ONNX model setup has its own artifacts and local export controls; see
[ONNX](/plugins/onnx). A local GGUF or a working llama.cpp runtime does not satisfy
an ONNX model download.

## Troubleshooting

- Managed setup: run `openclaw doctor` and `openclaw memory status --deep`.
- Check `/health`, `/models`, and `/props`. Managed status requires healthy endpoints and no model-load error. HTTP 503 means loading; missing optional `/metrics` is harmless.
- No tools: use a tool-capable Jinja template (`/props`:
  `chat_template_caps.supports_tool_calls: true`).
- Managed Linux builds require glibc 2.34 on x64 or 2.38 on arm64. Windows
  builds require the Microsoft Visual C++ 2015-2022 Redistributable.
- If a Linux upgrade removes a shared library, setup and embedding diagnostics
  name the missing library and its runtime package. For `libssl.so.3` or
  `libcrypto.so.3`, install OpenSSL 3 (`libssl3t64` or `libssl3` on Debian/Ubuntu);
  for `libgomp.so.1`, install OpenMP (`libgomp1` on Debian/Ubuntu). OpenSSL 4 does
  not replace OpenSSL 3 for the pinned build. Restore the missing runtime, rerun
  llama.cpp setup, then verify with `openclaw memory status --deep` and retry
  `openclaw memory index --force`. Re-downloading the same build does not supply
  system libraries; existing memory indexes are preserved while embeddings are
  unavailable.
- A model that replies to a simple prompt but fails the setup tool check is
  not selected as the default. Retry after reviewing its tool support or choose
  another model.
- Platforms without a verified managed build should use an existing server.
- For compaction or memory-flush timeouts, see [Local models troubleshooting](/gateway/local-models#troubleshooting).
- Managed embedding server keeps exiting or is OOM-killed: serve embeddings
  from an external [llmman](/providers/llmman#advanced-configuration) daemon
  instead. It relaunches a dead backend on the next request, and the Gateway
  manages no child process.

OpenClaw does not auto-select ROCm, SYCL, OpenVINO, or Vulkan archives.

## Related

- [Local model services](/gateway/local-model-services)
- [Model providers](/concepts/model-providers)
- [LM Studio](/providers/lmstudio)
- [Llama Cpp plugin reference](/plugins/reference/llama-cpp) — manifest and config reference for the managed and external llama.cpp servers
