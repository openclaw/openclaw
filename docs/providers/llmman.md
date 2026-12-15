---
summary: "Run OpenClaw with llmman (local models, hosted providers, and hybrid local + hosted routing)"
read_when:
  - You want to run OpenClaw against local GGUF or safetensors models through llmman
  - You want hybrid inference that keeps small requests local and overflows large ones to a hosted model
  - You need llmman setup, configuration, vision, or troubleshooting guidance
title: "llmman"
---

[llmman](https://github.com/llmmanorg/llmman) pulls models as OCI artifacts from
any registry or Hugging Face and serves them through unmodified upstream
engines: `llama-server` for GGUF, `vllm` or `mlx-lm` for safetensors. One
daemon exposes Ollama-, OpenAI-, and Anthropic-compatible APIs and can also
forward requests to hosted providers. OpenClaw talks to it through the generic
`openai-completions` adapter on `/v1`.

Three modes are supported:

| Mode              | What it uses                                                                                                     |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| Local only        | `llmman serve` on the Gateway host or LAN, serving pulled models such as `qwen3.8`                               |
| Hybrid            | One `llmman.hybrid/<local>,<provider>/<model>` ref; llmman picks the local or hosted side per request            |
| Hosted via llmman | `llmman.provider/<provider>/<model>` refs; llmman forwards to a hosted provider while keeping one local endpoint |

| Property         | Value                                                                         |
| ---------------- | ----------------------------------------------------------------------------- |
| Provider id      | `llmman` (bundled; manual config: `models.providers.llmman`)                  |
| API              | OpenAI-compatible (`api: "openai-completions"`)                               |
| Default base URL | `http://127.0.0.1:17434/v1`                                                   |
| Auth             | none on loopback; off loopback a key is required, sent as the `apiKey` bearer |
| Reference model  | `qwen3.8` (Qwen3.8 27B, vision-capable, 262,144-token native context)         |

<Warning>
On loopback with no keys configured, `llmman serve` needs no key. Bound anywhere else, llmman 0.1.386+ refuses to start without `LLMMAN_API_KEYS`. Never use `LLMMAN_AUTH=off` on a public interface.
</Warning>

<Info>
Version scope: this page is verified against [llmman v0.1.334](https://github.com/llmmanorg/llmman/releases/tag/v0.1.334), commit [`22b6d73`](https://github.com/llmmanorg/llmman/commit/22b6d7330e1b0882401e83e35fe592817eb7c816). Model names, hybrid routing, vision, and tool calling on this page were exercised against that build with `qwen3.8`. Authentication behavior (key enforcement off loopback and with configured keys) reflects [llmman v0.1.552](https://github.com/llmmanorg/llmman/releases/tag/v0.1.552).
</Info>

## Auth rules

<AccordionGroup>
  <Accordion title="Local llmman needs no key by default">
    With no keys configured, a loopback `llmman serve` does not require credentials; once `LLMMAN_API_KEYS` is set, llmman enforces it on every bind, loopback included, so set OpenClaw's `apiKey` to that key. OpenClaw still needs a non-empty `apiKey` on the provider entry so the provider counts as configured. This page uses `LLMMAN_API_KEY=llmman-local` with `apiKey: "${LLMMAN_API_KEY}"`, mirroring the `OLLAMA_API_KEY=ollama-local` convention. A literal `apiKey: "llmman-local"` works too.
  </Accordion>
  <Accordion title="The bearer matters for hybrid and hosted refs">
    For `llmman.hybrid/...` and `llmman.provider/...` refs, llmman forwards the bearer OpenClaw presents to the hosted provider as that provider's API key. The one exception is the literal placeholder `llmman`, which tells the daemon to use its own key. See [Hybrid inference](#hybrid-inference) for both patterns. A marker such as `llmman-local` would be sent to the hosted provider and rejected there.
  </Accordion>
  <Accordion title="Remote llmman hosts">
    A daemon started with `LLMMAN_HOST=0.0.0.0` refuses to start without `LLMMAN_API_KEYS=<key>`. Set OpenClaw's `LLMMAN_API_KEY` to that key; the `llmman-local` marker gets a `401`. A daemon reachable off loopback also refuses to spend its own hosted-provider key for callers that presented none.
  </Accordion>
  <Accordion title="Env var substitution">
    `${LLMMAN_API_KEY}` resolves from the Gateway process environment or `~/.openclaw/.env`. If the variable is missing, OpenClaw logs a config warning and treats the provider as unavailable, so put the export where the Gateway can read it. See [Environment](/help/environment).
  </Accordion>
</AccordionGroup>

## Getting started

<Note>
In the Control UI, pick **llmman** under **Models** → **Add provider** and enter `llmman-local` (or a key from `LLMMAN_API_KEYS`). For a server on another host, use the manual config below.
</Note>

<Steps>
  <Step title="Install llmman">
    ```bash
    curl -fsSL https://llmmanorg.github.io/install.sh | sh   # Linux, macOS
    brew install llmmanorg/tap/llmman                         # Homebrew
    ```

    Windows: `irm https://llmmanorg.github.io/install.ps1 | iex` or `winget install llmmanorg.llmman`. Other options: `cargo binstall llmman`.

  </Step>
  <Step title="Pull a model and start the server">
    ```bash
    llmman pull qwen3.8
    llmman serve
    ```

    Bare names such as `qwen3.8` resolve to Docker Hub's curated `docker.io/ai/<name>:latest`. `owner/repo` names resolve to `hf.co/owner/repo`; a full reference (`ghcr.io/...`, `hf.co/...`) is used as-is.

    `llmman serve` requires no arguments (an optional model argument preloads that model): it listens on `127.0.0.1:17434` and loads any pulled model on the first request that names it, then unloads it after five idle minutes. GPU acceleration (CUDA, ROCm, Vulkan, Metal) is auto-detected and the matching `llama-server` is downloaded if none is on `PATH`. Everything else is tuned through the daemon's environment: `LLMMAN_HOST` for the bind address, `LLMMAN_CONTEXT_LENGTH` for the server context, `LLMMAN_KEEP_ALIVE` for the idle unload timer (see [Advanced configuration](#advanced-configuration)).

    By default llmman uses up to 262,144 tokens, capped to the model's trained context (262,144 for `qwen3.8`) and, on out-of-memory, retries with the context halved down to a 16,384 floor. `llmman ps` shows the context a loaded model actually got; keep the OpenClaw model's `contextWindow` at or below that value.

  </Step>
  <Step title="Verify the server">
    ```bash
    curl http://127.0.0.1:17434/api/version
    curl http://127.0.0.1:17434/v1/models
    llmman ps
    ```

    There is no `/health` route; use `/api/version` or `/v1/models` as the readiness check. `/v1/models` lists fully qualified ids such as `docker.io/ai/qwen3.8:latest`; requests may use either that form or the short name.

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

<Note>
`llmman launch openclaw --model qwen3.8` can bootstrap a first-run OpenClaw install by running non-interactive onboarding against the llmman endpoint. It only applies when no `openclaw.json` exists yet; for an existing install use the explicit config on this page.
</Note>

## Full config example

Qwen3.8 on a local llmman server:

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

`models.mode: "merge"` keeps hosted providers available as fallbacks. `timeoutSeconds` gives cold model loads and long generations room before the model request timeout fires.

## Model discovery

With a saved key (**Add provider**, or `LLMMAN_API_KEY` in the Gateway environment) and no `models.providers.llmman` entry, OpenClaw discovers models from `http://127.0.0.1:17434/v1/models` on the Gateway host. Display names drop `docker.io/ai/` and `:latest` (`docker.io/ai/qwen3.8:latest` shows as `qwen3.8`); ids are unchanged. A `models.providers.llmman` entry takes precedence: only the models you declare are used, at its `baseUrl`, unless `agents.defaults.models` also has `"llmman/*": {}`, which adds every model that server reports. Declare models under `models.providers.llmman.models` with a provider-local `id` (no `llmman/` prefix).

If discovery fails, OpenClaw keeps the last successful model list and reports that llmman is unavailable. A rejected key appears as an authentication problem. A successful empty response clears the discovered models.

| Behavior     | Detail                                                                                                                                                                   |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Model ids    | Short (`qwen3.8`, `qwen3.5:9b`), Hugging Face (`unsloth/Qwen3.5-0.8B-GGUF`), or fully qualified (`docker.io/ai/qwen3.8:latest`) all work                                 |
| Default tag  | `:latest` when omitted                                                                                                                                                   |
| Capabilities | `llmman show <model>` and `POST /api/show` report `completion` plus `vision` when a companion `mmproj` projector is present; mark such models `input: ["text", "image"]` |
| Reasoning    | Set `reasoning: true` for thinking models such as Qwen3.8; llmman returns thinking as `reasoning_content`                                                                |
| Context      | `llmman show <model>` prints the trained context length; `llmman ps` prints the context the running server was started with                                              |
| Costs        | All `0`; the hosted half of a hybrid ref is billed by that provider, not tracked by OpenClaw                                                                             |

```bash
llmman list
llmman show qwen3.8
openclaw models list --provider llmman
```

To add a model, pull it and add a matching entry:

```bash
llmman pull qwen3.5:9b
```

### Pull a model from the Control UI

Administrators can also pull a model from **Settings > Models**, in the **Pull a model** section. The Gateway asks the llmman or Ollama server it already talks to to download the model, so the model lands on that server's storage. That is another machine when `baseUrl` points elsewhere. The browser never contacts the server itself.

1. Choose the server. The configured provider is selected (llmman when both or neither are configured). OpenClaw does not probe which server is running.
2. Type a model ref, such as `qwen3.8`, `gemma4:e4b` or `hf.co/org/model`. With llmman you can also [search for one](#search-for-a-model-with-llmman) and pick a result to fill the field.
3. Press **Pull**. Nothing downloads before that.

#### Search for a model with llmman

When **llmman** is the selected server, the section has a **Search models** box above the model field. It finds the same Docker Hub and Hugging Face models as `llmman search`.

- Select the empty box to list popular models, or type to search. The search runs after a short pause in typing. A newer search replaces an older one: the Gateway stops the older request to llmman, as it does when you switch to Ollama or leave the page. Rows from the previous query stay dimmed until the new ones arrive.
- Each result shows the model ref, its registry, pulls (downloads on Hugging Face), likes, how long ago it was updated, and the download size with the percent of the llmman server's model memory it takes. The llmman server measures that memory, which is the Gateway host's only when llmman runs there; it is not the browser's machine. The percent is colored as the `llmman search` table is: green up to 60%, yellow up to 90%, red above (labelled "High memory use: little headroom on the llmman server"). The percent compares the default download's weights with the server's model memory; it does not tell whether inference will run. A dash means llmman could not tell.
- Choosing a result only fills the **Model** field. Nothing downloads until you press **Pull**.
- Use the arrow keys to move from the search box into the results and between them, and Enter or Space to choose one.
- The results, the status line and any error share one area of fixed height, so the **Model** field and **Pull** button stay where they are as results come and go.
- If the search fails, the section says why and offers **Retry**. You can still type a model ref and press **Pull** as before.

Search is for llmman only. The Ollama option has no search box. The bundled llmman plugin provides it, so the box appears only while that plugin is enabled; with only the Ollama plugin active, the section can still pull but shows no search. Search is available as soon as llmman is connected in any one of these ways: an llmman account saved in **Models** (**Connect: llmman**, then an API key), a `models.providers.llmman` entry, or an agent model that uses llmman (the default model, an agent's model, or an `llmman/...` entry in the model allowlist). Saving the account in **Models** turns the box on in the open page without a Gateway restart or a page reload; removing the last of these turns it off again. With none of them, and with only `LLMMAN_API_KEY` set in the Gateway environment, the section still pulls but has no search box. Disabling the plugin (`plugins.entries.llmman.enabled: false`, `plugins.deny`, or an allowlist that leaves it out) removes search even while llmman is connected. A saved account does not set the server address: search asks `http://127.0.0.1:17434` unless `models.providers.llmman.baseUrl` says otherwise, and sends the saved key there. The Gateway runs the search with the plugin's `llmman.search` method, which needs administrator access like pulling does. It calls `GET /llmman/search` (or `/llmman/search/popular` for the empty box) on the same server root as the pull, so it follows `models.providers.llmman.baseUrl` and drops a trailing `/v1`. The search sends the llmman key the Gateway resolves for the provider (an account saved in **Models**, `models.providers.llmman.apiKey` including an environment or secret reference, or `LLMMAN_API_KEY`) as `Authorization: Bearer`, only to that server. It resolves the key for the agent selected in **Models**, the same agent the llmman key editor saves to: a key saved while one agent is selected is not used while another agent is selected, so select the agent first and then save its key. Changing the selected agent clears the search box and its results. A key in `models.providers.llmman.apiKey` or `LLMMAN_API_KEY` applies to every agent. The `llmman-local` placeholder is not sent. A server started with `LLMMAN_API_KEYS` answers 401 without a valid key. The section then says that llmman requires an API key (none is configured) or that it rejected the key. It points to the llmman row on the same page, where **Set API key** or **Replace** saves a key, and to `llmman search` in a terminal as a fallback. A key that comes from `models.providers.llmman.apiKey` or `LLMMAN_API_KEY` has to be changed there. Each search carries a `searchId`; the companion `llmman.search.cancel` method stops the caller's own search, and a closed browser connection stops it too. The Gateway keeps one search per connection and gives up after 20 seconds. Search needs a llmman release that includes `/llmman/search` (0.1.473 or newer). Sizes and the colored fit need 0.1.771 or newer, and older servers list results without them. An older server answers a missing route with an "Update llmman" message in the section.

The section shows the server's status line, bytes downloaded and percent when the server reports them, and a button to end the pull: **Stop watching** with llmman, **Cancel** with Ollama. It ends with a success, failure, stopped or cancelled message. After a successful pull the page re-reads its provider and model lists, so the model appears in the pickers under the [discovery rules](#model-discovery) above.

Both servers answer the same `POST /api/pull` stream. The Gateway uses `models.providers.llmman.baseUrl` or `models.providers.ollama.baseUrl` when set, and otherwise `http://127.0.0.1:17434` or `http://127.0.0.1:11434`. A trailing `/v1` is dropped. The pull is one request that stays open until the server finishes, and it belongs to the browser connection that started it. Leaving the Models page keeps it running. The pull does not resume when the connection returns. The pull sends no API key, so a server that requires one for `/api/pull` reports its own error; `llmman pull` on the host still works. Search is the only part of this section that sends the provider key.

What ending the pull does depends on the server:

- **llmman:** the button says **Stop watching**, and closing the browser or losing the Gateway connection has the same effect. The Gateway closes its request and reports that it stopped watching, but the llmman server may keep downloading. llmman runs the download on a background worker that does not stop when the request closes, so check the llmman server (`llmman list` or its log) for the result. Pressing **Pull** again for the same model waits on llmman's per-model lock until the running download finishes, shows that download's progress meanwhile, then finds the model in the store.
- **Ollama:** the button says **Cancel**. Cancel, closing the browser, and losing the Gateway connection close the request, and the Ollama download stops with it.

### Smoke tests

A narrow text check that skips the full agent tool surface:

```bash
LLMMAN_API_KEY=llmman-local \
  openclaw infer model run \
    --local \
    --model llmman/qwen3.8 \
    --prompt "Reply with exactly: pong" \
    --json
```

Add `--file` with an image for a lean vision-model check (PNG/JPEG/WebP;
non-image files are rejected before llmman is called; use
`openclaw infer audio transcribe` for audio):

```bash
LLMMAN_API_KEY=llmman-local \
  openclaw infer model run \
    --local \
    --model llmman/gemma4:e4b \
    --prompt "Describe this image in one sentence." \
    --file ./photo.jpg \
    --json
```

Neither path loads chat tools, memory, or session context. If a check succeeds
while normal agent replies fail, the issue is usually tool-schema handling or
context pressure in the backend, not the endpoint; see
[Troubleshooting](#troubleshooting).

A full agent turn with tool calling is the real test:

```bash
openclaw agent --local --session-id llmman-smoke \
  --message "Read the file ./README.md with a tool and summarize it in one sentence."
```

## Hybrid inference

llmman can pair a local model with a hosted one under a single model name and
choose a side per request. OpenClaw configures the pair once as an ordinary
model id and gets local-first inference with hosted overflow, without an
agent-level fallback switch.

The reference is `llmman.hybrid/<local>,<provider>/<model>`. With `qwen3.8`
as the local half and OpenAI's `gpt-5.6-luna` as the hosted half:

```text
llmman.hybrid/qwen3.8,openai/gpt-5.6-luna
```

Which side serves a request:

1. **`x-llmman-route: local` or `cloud`** request header wins. Any other value is a `400`.
2. **Otherwise, size.** A request body larger than the local context can hold goes to the hosted model. The budget is 4 bytes per token of `LLMMAN_CONTEXT_LENGTH`; `LLMMAN_HYBRID_LOCAL_BYTES` sets it directly and `0` disables the size rule.
3. **Otherwise, local.**

If a request llmman kept local is then refused by the local backend as larger
than its context, llmman resends it to the hosted half before anything reaches
OpenClaw. A `local` pin is never overridden this way. Every routed request is
logged with the side and the reason. The raw completion response may report
the backend model or GGUF path; OpenClaw's result envelope retains the
configured pair ref.

### Hosted-provider key

The hosted half authenticates like any llmman `--provider` request. Pick one:

<Tabs>
  <Tab title="OpenClaw presents the key (recommended)">
    Set the llmman provider's `apiKey` to the hosted provider's key. llmman forwards it per request and never persists it. Local-only models on the same provider entry ignore the value.

    ```bash
    # ~/.openclaw/.env
    LLMMAN_API_KEY=sk-...   # your OpenAI API key
    ```

    Keep `apiKey: "${LLMMAN_API_KEY}"` in the config below.

  </Tab>
  <Tab title="llmman holds the key">
    Give the daemon its own key and have OpenClaw send the literal placeholder `llmman`:

    ```bash
    llmman config set providers.openai.api_key sk-...
    llmman serve
    ```

    `OPENAI_API_KEY` in the daemon's environment works too and overrides the config file.

    ```bash
    # ~/.openclaw/.env
    LLMMAN_API_KEY=llmman
    ```

    The placeholder must be exactly `llmman`; any other bearer is treated as a real key and forwarded to the hosted provider. llmman only spends its own key for loopback callers, so this pattern requires the daemon and the Gateway on the same host.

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

The daemon computes one hybrid byte budget at startup: 4 bytes per token of
`LLMMAN_CONTEXT_LENGTH`, or `262144 × 4 = 1048576` bytes when unset. This budget
does not follow a model's trained-context cap or a later out-of-memory
reduction. Set `LLMMAN_CONTEXT_LENGTH=65536` in the daemon's environment to
match the example, or set `LLMMAN_HYBRID_LOCAL_BYTES` to pick the byte budget
directly. An explicit `LLMMAN_CONTEXT_LENGTH=0` disables size-based routing
unless a positive `LLMMAN_HYBRID_LOCAL_BYTES` supplies a budget; setting the
byte override to `0` also disables that rule. Local context-refusal fallback
still applies unless the request is pinned local.

Set `contextWindow` on the pair to the local model's usable token context. OpenClaw then compacts
around the local model's limit, so most turns stay local; llmman still
overflows to `gpt-5.6-luna` when a request exceeds it. Set it to the hosted
model's window instead if you prefer fewer compactions and more hosted
traffic.

### Pinning a side

OpenClaw sends provider-level `headers` on every request, so a second provider
entry on the same base URL can force one side of the pair:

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

Switch with `/model llmman-cloud/...` for a turn that should go hosted, or use
`headers: { "x-llmman-route": "local" }` for an entry that must never leave
the machine.

### Hybrid versus OpenClaw fallbacks

| Mechanism                         | Decides                    | Switches on                                                    |
| --------------------------------- | -------------------------- | -------------------------------------------------------------- |
| llmman hybrid pair                | Per request, inside llmman | Request size versus local context, or an explicit route header |
| `agents.defaults.model.fallbacks` | Per turn, inside OpenClaw  | Provider errors, timeouts, rate limits, auth failures          |

They compose. A common shape is a hybrid pair as `primary` with a direct hosted
model as a fallback for when llmman itself is down:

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

`llmman.provider/<provider>/<model>` forwards to a hosted provider with no
local half. Use it when you want every model, local or hosted, behind one
endpoint and one key-handling story:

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

The provider catalog comes from [models.dev](https://models.dev) and is cached
by the daemon. `llmman providers` shows which providers have a key;
`llmman list --provider openai` lists that provider's models and prices. For
direct hosted access without llmman in the path, configure the
[OpenAI](/providers/openai) provider instead.

## Vision and image description

Models that ship a companion `mmproj` projector are vision-capable; `qwen3.8`
and `gemma4:e4b` are. `llmman show <model>` logs `found companion mmproj file`
and `/api/show` reports a `vision` capability. Mark those models
`input: ["text", "image"]` so image attachments are injected into agent turns.

```bash
llmman pull gemma4:e4b
openclaw infer image describe --file ./photo.jpg --model llmman/gemma4:e4b --json
```

`--model` must be a full `<provider/model>` ref. Use `infer image describe`
for OpenClaw's image-understanding flow and configured `imageModel`; use
`infer model run --file` for a raw multimodal check with a custom prompt.

To make a llmman model the default image-understanding provider for inbound
media:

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

OpenClaw rejects image-description requests for models not marked
image-capable. Slow local vision models can need a longer image-understanding
timeout than hosted models; `models.providers.llmman.timeoutSeconds` still
governs the underlying HTTP request for normal model calls.

## Configuration

<Tabs>
  <Tab title="Local only">
    ```json5
    {
      models: {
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
                contextWindow: 65536,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
    }
    ```

  </Tab>

  <Tab title="LAN llmman host">
    Start the server on the GPU box with `LLMMAN_HOST=0.0.0.0` and `LLMMAN_API_KEYS=<key>` (and optionally `LLMMAN_CONTEXT_LENGTH=65536`) in its environment, then point OpenClaw at it with the same key as `LLMMAN_API_KEY`:

    ```bash
    llmman serve
    ```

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

    OpenClaw in Docker reaches a daemon on the Docker host at `http://host.docker.internal:17434/v1`; see [Docker networking](/install/docker/networking-and-storage#host-local-providers).

    <Warning>
    Do not use hybrid refs with "llmman holds the key" against a non-loopback daemon; it refuses to spend its own key for remote callers.
    </Warning>

  </Tab>

  <Tab title="On-demand startup">
    OpenClaw starts llmman on demand when a `llmman/...` model is requested. This example keeps the daemon running until OpenClaw exits (`idleStopMs: 0`). Set a positive `idleStopMs` to stop an OpenClaw-started daemon after that many idle milliseconds; this is separate from llmman unloading idle models:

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

    `command` must be an absolute path; use the output of `which llmman` on the Gateway host. `env` is how the daemon's settings such as `LLMMAN_CONTEXT_LENGTH` are supplied here. `healthUrl` must be `/v1/models` or `/api/version`, since llmman has no `/health`. The first request after startup also loads the model, so keep `timeoutSeconds` generous. Full field reference: [Local model services](/gateway/local-model-services).

  </Tab>
</Tabs>

## Common recipes

Replace model ids with names from `llmman list` or
`openclaw models list --provider llmman`.

<AccordionGroup>
  <Accordion title="Local Qwen3.8 as the default agent model">
    ```bash
    llmman pull qwen3.8
    llmman serve
    echo 'LLMMAN_API_KEY=llmman-local' >> ~/.openclaw/.env
    openclaw models set llmman/qwen3.8
    ```

    Use the [Full config example](#full-config-example) for the provider entry, and set `LLMMAN_CONTEXT_LENGTH=65536` in the daemon's environment if you want the server context to match it exactly.

  </Accordion>

  <Accordion title="Local first, hosted overflow">
    The [Hybrid config](#hybrid-config) above: `llmman.hybrid/qwen3.8,openai/gpt-5.6-luna` as `primary`, `LLMMAN_API_KEY` set to the OpenAI key, `LLMMAN_CONTEXT_LENGTH` matching the pair's `contextWindow`. Add `openai/gpt-5.6-luna` to `fallbacks` so a stopped daemon does not block replies.
  </Accordion>

  <Accordion title="Small local profile">
    Local models served through a custom `openai-completions` provider use structured [Tool Search](/tools/tool-search) automatically when unset. The explicit setting below pins that surface, keeping optional capabilities available while loading their schemas only when needed. Cap the context to what the host can run with `LLMMAN_CONTEXT_LENGTH=32768` in the daemon's environment:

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

    Use `compat.supportsTools: false` only when the model or server reliably fails on tool schemas; it disables tool use entirely. For a deliberately narrower agent, prefer `tools.profile` or a per-agent tool policy.

    When you switch an existing session to a no-tools model, OpenClaw replays earlier tool names, arguments, and results as assistant text. Stored session history stays unchanged.

  </Accordion>

  <Accordion title="Multiple llmman hosts">
    Custom provider ids when running more than one daemon; each gets its own host, models, and timeout:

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

    llmman can also pool several daemons itself: `llmman config set aggregation.peers <host>,<host>` (or `LLMMAN_PEERS`) makes one daemon forward to peers, so OpenClaw sees a single endpoint whose model list spans the group.

  </Accordion>

  <Accordion title="Hugging Face or private-registry models">
    Model ids are whatever llmman resolves. Pull with the full reference and use the same string as the OpenClaw model id:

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

  </Accordion>
</AccordionGroup>

### Model selection

```json5
{
  agents: {
    defaults: {
      model: {
        primary: "llmman/qwen3.8",
        fallbacks: ["llmman/qwen3.5:9b", "openai/gpt-5.6-luna"],
      },
    },
  },
}
```

For slow local models, prefer provider-scoped tuning before raising the whole
agent runtime timeout: `models.providers.llmman.timeoutSeconds` covers
connection setup, headers, body streaming, and the total guarded-fetch abort
for that provider's model requests only.

### Quick verification

```bash
# llmman daemon visible to this machine
curl http://127.0.0.1:17434/api/version
llmman ps

# OpenClaw catalog and selected model
openclaw models list --provider llmman
openclaw models status

# Direct model smoke
LLMMAN_API_KEY=llmman-local openclaw infer model run \
  --local --model llmman/qwen3.8 --prompt "Reply with exactly: ok" --json
```

For remote hosts, replace `127.0.0.1` with the `baseUrl` host. If `curl` works
but OpenClaw does not, check whether the Gateway runs on a different machine,
container, or service account.

## Advanced configuration

<AccordionGroup>
  <Accordion title="Context windows">
    `LLMMAN_CONTEXT_LENGTH` is the server-side context (there is no flag). Semantics by backend:

    - **llama-server (GGUF):** set, it is passed as `--ctx-size` for generation models; `0` means the trained context. Unset, llmman uses `262144` or the model's trained context if smaller, and on out-of-memory retries with the context halved down to a 16,384 floor.
    - **vLLM (safetensors):** a positive value becomes `--max-model-len`; unset uses the vLLM default.
    - **mlx_lm.server:** not forwarded.

    `LLMMAN_NUM_PARALLEL` scales `--ctx-size` up by that factor so each slot keeps the full context.

    On the OpenClaw side, `contextWindow` declares the model's window and `contextTokens` caps active input. Keep `contextWindow` at or below the server value; OpenClaw derives compaction and preflight thresholds from it. OpenClaw's `contextWindow` does not change llmman's hybrid byte budget; configure the daemon separately as described in [Hybrid config](#hybrid-config).

    ```json5
    {
      models: {
        providers: {
          llmman: {
            models: [
              {
                id: "qwen3.8",
                name: "qwen3.8",
                contextWindow: 65536,
                contextTokens: 49152,
                maxTokens: 8192,
              },
            ],
          },
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="Thinking control">
    Qwen3.8 thinks by default; llmman returns the reasoning as `reasoning_content`, which OpenClaw's `openai-completions` adapter separates from the final text. Requests are proxied to `llama-server`, so `chat_template_kwargs` passes through. To turn thinking off for agent turns with a local Qwen model:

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

    For per-run or session control, declare the local Qwen model's thinking format:

    ```json5
    {
      models: {
        providers: {
          llmman: {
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

    With this declaration, `--thinking off` on an agent turn, `/think off`, and `openclaw infer model run --local --model llmman/qwen3.8 --thinking off --prompt "Reply with exactly: pong" --json` map the thinking setting to `chat_template_kwargs.enable_thinking`. Without it, the generic proxy defaults do not send this control or `reasoning_effort`.

    Run `openclaw agents list` and use your agent's ID in place of the example
    `main`. The separate `thinking-demo` session leaves your normal session's
    saved thinking level unchanged.

    ```bash
    openclaw agent --agent main --session-key thinking-demo --model llmman/qwen3.8 --thinking off --message "Reply with exactly: pong"
    ```

    The lean `infer model run` path does not read the agent-level `params` recipe above; use the compatibility declaration and `--thinking off` for that check. Do not combine a fixed `enable_thinking` agent param with per-run control, since the fixed param overrides the generated value. Apply Qwen-specific controls to a hybrid ref only if both its local and hosted backends accept them.

  </Accordion>

  <Accordion title="Model lifecycle and keep-alive">
    Models load on their first request, each in its own backend subprocess, and unload after five idle minutes. Tune with:

    | Variable                   | Meaning                                                                                  |
    | -------------------------- | ---------------------------------------------------------------------------------------- |
    | `LLMMAN_KEEP_ALIVE`        | Idle unload timer (default `5m`); `0` unloads right after each request                    |
    | `LLMMAN_MAX_LOADED_MODELS` | Cap on concurrently loaded models; idle ones are evicted LRU, busy ones return `503`      |
    | `LLMMAN_MAX_QUEUE`         | Pending-request cap before `503` (default `512`)                                          |
    | `LLMMAN_LOAD_TIMEOUT`      | Load stall timeout (default `10m`)                                                       |

    `llmman ps` shows loaded models with their context and expiry; `llmman stop <model>` unloads one now. A first request after startup or an idle unload pays the load cost, so set `timeoutSeconds` on the provider and raise `LLMMAN_KEEP_ALIVE` to keep the daemon warm for chat surfaces.

  </Accordion>

  <Accordion title="GPU and backend selection">
    llmman checks CUDA, ROCm, Vulkan (Linux/Windows) or Metal (macOS) and downloads a matching `llama-server` release if none is on `PATH`. Override with `LLMMAN_LLM_LIBRARY`: `cpu`, `cuda`, `cuda13`, `rocm`, `vulkan`, or `metal`. Other knobs: `LLMMAN_FLASH_ATTENTION` (`on`/`off`/`auto`), `LLMMAN_KV_CACHE_TYPE` (`f16`, `q8_0`, `q4_0`), `LLMMAN_SCHED_SPREAD` for multi-GPU layer splitting, `LLMMAN_IGPU_ENABLE` to count integrated GPUs. On Linux, `llmman serve --ociman docker|podman` runs `llama-server` from the `ghcr.io/ggml-org/llama.cpp` images instead of a local binary. `LLMMAN_DEBUG=1` prints the check result.
  </Accordion>

  <Accordion title="Memory embeddings">
    llmman serves `/v1/embeddings` for GGUF embedding models, so [memory search](/concepts/memory) can use it through the generic `openai-compatible` embedding provider:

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

    Coming from Ollama? llmman also serves `/api/embed`, so the `ollama` provider works with just a new `remote.baseUrl` (no `/v1`). Pull the model, then run `openclaw memory index --force` so every vector comes from one server. Ollama's `nomic-embed-text` and `bge-m3` are not on Docker Hub under those names: pull `nomic-embed-text-v1.5` or `hf.co/ggml-org/bge-m3-Q8_0-GGUF` and use that name as `model`:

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

    An embedding model's context is `LLMMAN_CONTEXT_LENGTH` capped to its trained context, and its batch size matches, so memory grows with it. Qwen3-Embedding-0.6B (Q8_0, llmman 0.1.661, CPU) used 3.6 GiB at its 32,768-token trained context, 956 MiB at `LLMMAN_CONTEXT_LENGTH=8192`, and 283 MiB at `2048`. On a small host, run a separate embedding daemon (own `LLMMAN_HOST` port) with a lower value. See [Memory config](/reference/memory-config#remote-endpoint-config) for the remaining fields.

    On a small host, set `LLMMAN_NUM_PARALLEL=1` in the daemon's environment: llmman 0.1.564 starts four slots for an embedding model by default, which took EmbeddingGemma from 501 MiB to 1.77 GiB at the same batch speed.

  </Accordion>

  <Accordion title="Ollama-compatible API">
    llmman also implements Ollama's native `/api/chat`, `/api/tags`, `/api/show`, and `/api/ps`, and `OLLAMA_HOST=127.0.0.1:17434 ollama run <model>` works against it. The native route also works from OpenClaw. Use a custom provider id such as `llmman`, not `ollama`: discovery on that id reads llmman's `/api/show`, which reports only `completion` and `vision`, and marks every model `compat.supportsTools: false`. Set `api: "ollama"`, omit `/v1`, and list models explicitly:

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
    llmman forwards message content and tool schemas to the backend without normalizing them, so compatibility depends on the selected engine and model. Structured content parts (text + image) and OpenClaw's full tool schema work with `qwen3.8` on `llama-server`. If a different backend or model rejects them:

    - `messages[].content: invalid type: sequence, expected a string` → set `compat.requiresStringContent: true` on the model entry. OpenClaw then flattens pure text content parts into plain strings.
    - `400 JSON schema conversion failed` → `llama-server` could not compile a tool schema into its grammar subset. Update OpenClaw first; if a third-party tool or MCP server contributes the offending schema, disable it for that agent, and use `compat.supportsTools: false` only as a last resort.

    ```json5
    {
      models: {
        providers: {
          llmman: {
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

  </Accordion>

  <Accordion title="Proxy-style behavior">
    Because llmman is a non-native `openai-completions` endpoint, OpenClaw treats it as a proxy route: no `service_tier`, no Responses `store`, no prompt-cache hints, no OpenAI reasoning-compat payload shaping, no hidden OpenClaw attribution headers, and `compat.supportsDeveloperRole` is forced to `false`. Vendor-specific fields can be merged into the request body with `agents.defaults.models["llmman/<model>"].params.extra_body`.
  </Accordion>

  <Accordion title="Model costs">
    Local llmman models are free, so set all costs to `0`. The hosted half of a hybrid or `llmman.provider/...` ref is billed by that provider; `llmman list --provider openai` shows its per-million-token prices.
  </Accordion>
</AccordionGroup>

## Troubleshooting

<AccordionGroup>
  <Accordion title="curl /v1/models fails">
    `llmman serve` is not running or is not reachable at the configured address. The default is `127.0.0.1:17434`; if you set `LLMMAN_HOST`, update the OpenClaw `baseUrl` and `healthUrl` to match.

    ```bash
    llmman serve
    curl http://127.0.0.1:17434/api/version
    ```

  </Accordion>

  <Accordion title="Provider unavailable or secrets could not be resolved">
    `models.providers.llmman.apiKey: *** env var "LLMMAN_API_KEY"` in the config warnings means the substitution found no value. Add `LLMMAN_API_KEY=llmman-local` to `~/.openclaw/.env`, or replace `"${LLMMAN_API_KEY}"` with the literal `"llmman-local"`.
  </Accordion>

  <Accordion title="Unknown model">
    The model is not pulled, or the id in config does not match what llmman resolves. Compare against `llmman list`; a short name maps to `docker.io/ai/<name>:latest`, and an `owner/repo` name maps to `hf.co/owner/repo`.

    ```bash
    llmman pull qwen3.8
    llmman list
    ```

  </Accordion>

  <Accordion title="Cold model times out">
    Large models can take minutes to load, especially on the first request after an idle unload. Raise `models.providers.llmman.timeoutSeconds`, warm the model with a first `openclaw infer model run`, and consider a longer `LLMMAN_KEEP_ALIVE` on the daemon.
  </Accordion>

  <Accordion title="Hybrid request fails with no API key for provider">
    llmman routed the request to the hosted half and found no usable key. Either the bearer OpenClaw sent was a marker (`llmman-local`) rather than a real key, or you used the `llmman` placeholder without giving the daemon its own `OPENAI_API_KEY`, or the daemon is bound off loopback and refuses to spend its own key. See [Hosted-provider key](#hosted-provider-key).
  </Accordion>

  <Accordion title="Hybrid requests never go hosted (or always do)">
    Check the daemon log; every routed request records the side and the reason. Routing is by request body size against `LLMMAN_CONTEXT_LENGTH` (4 bytes per token) unless `x-llmman-route` is set. Lower `LLMMAN_HYBRID_LOCAL_BYTES` to overflow sooner, raise it to stay local longer, or pin a side with a provider `headers` entry as in [Pinning a side](#pinning-a-side).
  </Accordion>

  <Accordion title="Direct /v1/chat/completions calls pass but openclaw infer model run fails">
    Both checks are tool-free, so `compat.supportsTools` cannot change this failure. Check the configured base URL, model id, and `LLMMAN_API_KEY`, inspect the daemon and backend logs, and compare the two request payloads.
  </Accordion>

  <Accordion title="Model run passes but a normal agent turn fails">
    The agent turn adds a larger prompt and tool schemas. A `400 JSON schema conversion failed` is `llama-server` rejecting a tool schema; update OpenClaw and check third-party tools or MCP servers. Otherwise enable [Tool Search](/tools/tool-search) to defer schemas, confirm the server's actual context allocation, and use `compat.supportsTools: false` only as a last resort. See [Smaller or stricter backends](/gateway/local-models#smaller-or-stricter-backends).
  </Accordion>

  <Accordion title="llama-server crashes on larger agent turns">
    If schema errors are gone but the spawned `llama-server` still crashes on larger turns, treat it as an upstream `llama.cpp` or model limitation. Lower `LLMMAN_CONTEXT_LENGTH`, set `LLMMAN_KV_CACHE_TYPE=q8_0` to reduce memory, or switch the backend or model.
  </Accordion>

  <Accordion title="Model outputs tool JSON as text">
    Confirm the model's chat template supports tool calling and that the request reached `/v1/chat/completions` (not the Ollama or Anthropic surfaces via a proxy). If the model only calls tools when forced, set `params.extra_body.tool_choice: "required"` on that model ref as described in [Local models](/gateway/local-models#other-openai-compatible-local-proxies).
  </Accordion>
</AccordionGroup>

<Note>
More help: [Troubleshooting](/help/troubleshooting) and [FAQ](/help/faq).
</Note>

## Related

<CardGroup cols={2}>
  <Card title="Local models" href="/gateway/local-models" icon="server">
    Running OpenClaw against local model servers.
  </Card>
  <Card title="Local model services" href="/gateway/local-model-services" icon="play">
    Starting local model servers on demand for configured providers.
  </Card>
  <Card title="OpenAI" href="/providers/openai" icon="cloud">
    Direct hosted access to the models used as the hybrid overflow half.
  </Card>
  <Card title="Inference CLI" href="/cli/infer" icon="terminal">
    `openclaw infer model run` and the other one-shot checks used on this page.
  </Card>
  <Card title="Model providers" href="/concepts/model-providers" icon="layers">
    Overview of all providers, model refs, and failover behavior.
  </Card>
  <Card title="Gateway troubleshooting" href="/gateway/troubleshooting#local-openai-compatible-backend-passes-direct-probes-but-agent-runs-fail" icon="wrench">
    Debugging local OpenAI-compatible backends that pass checks but fail agent runs.
  </Card>
</CardGroup>
