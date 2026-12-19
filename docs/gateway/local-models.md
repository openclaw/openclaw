---
summary: "Run OpenClaw with hardware-aware local model setup or an existing model server"
read_when:
  - You want OpenClaw to recommend and install a model for your Gateway hardware
  - You want to serve models from your own GPU box
  - You are wiring LM Studio or an OpenAI-compatible proxy
  - You need the safest local model guidance
title: "Local models"
---

OpenClaw can install and manage a local model or connect to a server you already run. For a hardware-aware recommendation, install the [llama.cpp plugin](/plugins/llama-cpp), run `openclaw onboard`, and choose **Managed local server**. Setup shows the Gateway host, model, download size, and execution backend before downloading, then verifies a real tool call before changing the default model. [LM Studio](/providers/lmstudio) and [Ollama](/providers/ollama) remain options when you want to manage the model separately.

This page also covers larger local stacks and custom OpenAI-compatible servers. Local models do not provide hosted providers' safety filters. Keep tool permissions and prompt-injection defenses appropriate for the model and task.

For local servers that should start only when a selected model needs them, see [Local model services](/gateway/local-model-services).

## Hardware floor

Memory requirements depend on the model weights, context size, runtime, and other work on the host. Managed llama.cpp setup checks available RAM, supported GPU memory, and disk space instead of assuming a particular machine. Its curated recipes use a 64K context. The smallest has an 8 GiB host-memory floor, while larger recipes need more memory. These floors do not guarantee fit or speed. See [model recommendations](/plugins/llama-cpp#model-recommendations) for the current catalog.

For custom servers, leave room for the full OpenClaw prompt, tools, history, and model output. A model that loads or answers a short prompt may still fail an agent turn. Test actual tasks before making it your default, and review [local-model security](/gateway/security).

## Pick a backend

| Backend                                              | Use when                                                                                     |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [ds4](/providers/ds4)                                | Local DeepSeek V4 Flash on macOS Metal with OpenAI-compatible tool calls                     |
| LiteLLM / OAI-proxy / custom OpenAI-compatible proxy | You front another model API and need OpenClaw to treat it as OpenAI                          |
| [Llama](/providers/llama)                            | llama.cpp's desktop app: download models in a GUI and let the app run the server             |
| [llama.cpp](/plugins/llama-cpp)                      | Hardware-aware model selection, verified downloads, and an OpenClaw-managed server           |
| [llmman](/providers/llmman)                          | OCI-registry model pulls, upstream llama.cpp/vLLM/MLX engines, hybrid local + hosted routing |
| [LM Studio](/providers/lmstudio)                     | First-time local setup, GUI loader, native Responses API                                     |
| MLX / vLLM / SGLang                                  | High-throughput self-hosted serving with an OpenAI-compatible HTTP endpoint                  |
| [Ollama](/providers/ollama)                          | CLI workflow, model library, hands-off systemd service                                       |

Use `api: "openai-responses"` when the backend supports it (LM Studio does). Otherwise use `api: "openai-completions"`. If `api` is omitted on a custom provider with a `baseUrl`, OpenClaw defaults to `openai-completions`.

<Warning>
**WSL2 + Ollama + NVIDIA/CUDA:** the official Ollama Linux installer enables a systemd service with `Restart=always`. On WSL2 GPU setups, autostart can reload the last model during boot and pin host memory, causing repeated VM restarts. See [WSL2 crash loop](/providers/ollama#troubleshooting).
</Warning>

## LM Studio + large local model (Responses API)

For a separately managed local server, load a model that fits your hardware in LM Studio. Enable the local server (default `http://127.0.0.1:1234`). Use the Responses API to keep reasoning separate from final text.

```json5
{
  agents: {
    defaults: {
      model: { primary: "lmstudio/my-local-model" },
      models: {
        "anthropic/claude-opus-4-6": { alias: "Opus" },
        "lmstudio/my-local-model": { alias: "Local" },
      },
    },
  },
  models: {
    mode: "merge",
    providers: {
      lmstudio: {
        baseUrl: "http://127.0.0.1:1234/v1",
        apiKey: "lmstudio",
        api: "openai-responses",
        models: [
          {
            id: "my-local-model",
            name: "Local Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 196608,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

Setup checklist:

- Install LM Studio: [https://lmstudio.ai](https://lmstudio.ai)
- Download the **largest available model build** (avoid "small"/heavily quantized variants), start the server, check that `http://127.0.0.1:1234/v1/models` lists it.
- Replace `my-local-model` with the actual model ID shown in LM Studio.
- Keep the model loaded. Cold-load adds startup latency.
- Adjust `contextWindow`/`maxTokens` if your LM Studio build differs.
- For WhatsApp, stick to the Responses API so only final text is sent.
- Keep `models.mode: "merge"` so hosted models stay available as fallbacks.

### Hybrid config: hosted primary, local fallback

```json5
{
  agents: {
    defaults: {
      model: {
        primary: "anthropic/claude-sonnet-4-6",
        fallbacks: ["lmstudio/my-local-model", "anthropic/claude-opus-4-6"],
      },
      models: {
        "anthropic/claude-sonnet-4-6": { alias: "Sonnet" },
        "lmstudio/my-local-model": { alias: "Local" },
        "anthropic/claude-opus-4-6": { alias: "Opus" },
      },
    },
  },
  models: {
    mode: "merge",
    providers: {
      lmstudio: {
        baseUrl: "http://127.0.0.1:1234/v1",
        apiKey: "lmstudio",
        api: "openai-responses",
        models: [
          {
            id: "my-local-model",
            name: "Local Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 196608,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

For local-first with a hosted safety net, swap `primary`/`fallbacks` order and keep the same `providers` block and `models.mode: "merge"`.

### Non-interactive hybrid setup

`--custom-base-url`, `--custom-model-id`, or `--custom-api-key` alone selects `custom-api-key`. Bifrost, `llama-app`, `llama-cpp-existing-server`, LM Studio, oMLX, SGLang, and vLLM read all three. Ollama reads URL and model. LiteLLM reads only URL. Hugging Face ignores them. Onboard it, then add the local fallback:

```bash
# 1. Onboard with the hosted provider (example: HuggingFace router)
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice huggingface-api-key \
  --huggingface-api-key "$HF_TOKEN"
```

Write the local provider to `./local-provider.patch.json5`:

```json5
{
  models: {
    providers: {
      local: {
        baseUrl: "http://<host-lan-or-tailnet-ip>:8080/v1",
        api: "openai-completions",
        apiKey: "local",
        models: [{ id: "my-model", name: "Local model", input: ["text"] }],
      },
    },
  },
}
```

```bash
# 2. Add the local server as a second provider
openclaw config patch --file ./local-provider.patch.json5

# 3. Wire the fallback
openclaw models fallbacks add "local/my-model"
```

When the Gateway runs in a container, run steps 2–3 from the host through the container-aware CLI (`openclaw --container <name> ...`) once it is up — the running gateway locks the config file. The container only sees files mounted into it, so pipe the host patch file in via stdin rather than pointing `--file` at a host path:

```bash
openclaw --container <name> config patch --stdin < ./local-provider.patch.json5
openclaw --container <name> models fallbacks add "local/my-model"
```

See [Podman](/install/podman#reaching-model-servers-on-the-host) for the `baseUrl` choice.

OpenClaw fallbacks switch models per turn on provider errors. For per-request routing that keeps small prompts on the local model and sends only oversized ones to a hosted model, see [Hybrid inference](/providers/llmman#hybrid-inference) with llmman.

### Regional hosting / data routing

Hosted MiniMax/Kimi/GLM variants also exist on OpenRouter with region-pinned endpoints (for example, US-hosted). Pick the regional variant to keep traffic in your chosen jurisdiction while keeping `models.mode: "merge"` for Anthropic/OpenAI fallbacks. Local-only is still the strongest privacy path. Hosted regional routing is the middle ground when you need provider features but want control over data flow.

## Other OpenAI-compatible local proxies

MLX (`mlx_lm.server`), vLLM, SGLang, LiteLLM, OAI-proxy, or any custom gateway works if it exposes an OpenAI-style `/v1/chat/completions` endpoint. Use `openai-completions` unless the backend explicitly documents `/v1/responses` support.

To configure one through the wizard, run `openclaw onboard`, choose **Custom provider**, and enter its base URL (for example, `http://127.0.0.1:8000/v1`). Setup lists models from `/v1/models` so you can select one, with manual model ID entry available if discovery fails or the desired model is not listed.

For non-interactive setup, omit `--custom-model-id` to save all discovered models and use the first as the default:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice custom-api-key \
  --custom-base-url "http://127.0.0.1:8000/v1" \
  --custom-provider-id local \
  --custom-compatibility openai
```

Add `--custom-api-key` if the server requires authentication. Discovery uses that key and a five-second timeout. To select a specific model or recover from unavailable, empty, or invalid discovery, add `--custom-model-id "my-local-model"`; an explicit ID skips discovery. For manual configuration, use:

```json5
{
  agents: {
    defaults: {
      model: { primary: "local/my-local-model" },
    },
  },
  models: {
    mode: "merge",
    providers: {
      local: {
        baseUrl: "http://127.0.0.1:8000/v1",
        apiKey: "sk-local",
        api: "openai-completions",
        timeoutSeconds: 600,
        models: [
          {
            id: "my-local-model",
            name: "Local Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 120000,
            maxTokens: 8192,
          },
        ],
      },
    },
  },
}
```

Custom/local provider entries trust their exact configured `baseUrl` origin for guarded model requests, including loopback, LAN, tailnet, and private DNS hosts. Metadata, link-local, and local-use NAT64 (`64:ff9b:1::/48`) origins remain blocked without explicit opt-in. Requests to other private origins still need `models.providers.<id>.request.allowPrivateNetwork: true`. Set the trust flag to `false` to opt out of exact-origin trust.

<Note>
With rootless Podman's default pasta networking, `host.docker.internal` / `host.containers.internal` (from `--add-host ...:host-gateway` or a Quadlet `AddHost`) normally resolve to the link-local address `169.254.1.2`. If your alias resolves to a link-local address, requests to a `baseUrl` built on it stay blocked even though it is the configured origin. Use the host's LAN or tailnet IP as the `baseUrl` instead, or set `models.providers.<id>.request.allowPrivateNetwork: true`. Check the alias address inside the container; other network backends and custom Podman settings can map it to a different range. See [Podman](/install/podman#reaching-model-servers-on-the-host).
</Note>

`models.providers.<id>.models[].id` is provider-local - do not include the provider prefix. For an MLX server started with `mlx_lm.server --model mlx-community/Qwen3-30B-A3B-6bit`:

- `models.providers.mlx.models[].id: "mlx-community/Qwen3-30B-A3B-6bit"`
- `agents.defaults.model.primary: "mlx/mlx-community/Qwen3-30B-A3B-6bit"`

Set `input: ["text", "image"]` on local or proxied vision models so image attachments get injected into agent turns. Interactive custom-provider onboarding asks when the model ID does not establish image support. Non-interactive onboarding reports a text-only assumption for new models with unknown image support. Use `--custom-image-input` or `--custom-text-input` to override inference.

For text-only primaries, `agent` RPC image attachments use the same [image-understanding pipeline](/nodes/media-understanding) as `chat.send` by default. Configure a vision model with `agents.defaults.imageModel` or an entry in `tools.media.models` with `capabilities: ["image"]`; it receives the pixels, while your selected text model receives the description. The primary model and per-request model and prompt/context overrides stay unchanged. Image-capable primaries receive images inline. The shared attachment limits and per-attachment outcome markers still apply. If no image description can be produced, the request returns an error with the next step; configure or repair the vision provider, then retry.

Use `models.providers.<id>.timeoutSeconds` for slow local/remote model servers before raising `agents.defaults.timeoutSeconds`. The provider timeout covers connect, headers, body streaming, and the total guarded-fetch abort for model HTTP requests only. If the agent or run-specific timeout is lower, raise that too: the provider timeout cannot extend the current model attempt's budget. Each configured fallback gets a fresh attempt budget.

<Note>
For custom OpenAI-compatible providers, a non-secret local marker such as `apiKey: "ollama-local"` is accepted when `baseUrl` resolves to loopback, a private LAN, `.local`, or a bare hostname. OpenClaw treats it as a valid local credential instead of reporting a missing key. Use a real value for any provider that accepts a public hostname.
</Note>

Behavior notes for local/proxied `/v1` backends:

- OpenClaw treats these as proxy-style OpenAI-compatible routes, not native OpenAI endpoints.
- Native-OpenAI-only request shaping does not apply: no `service_tier`, no Responses `store`, no OpenAI reasoning-compat payload shaping, no prompt-cache hints.
- Hidden OpenClaw attribution headers (`originator`, `version`, `User-Agent`) are not injected on custom proxy URLs.

Compat declarations are only for the custom endpoint described by this provider row. Catalog-known routes use provider-owned capabilities instead. See the [custom-provider capability guide](/gateway/config-tools#custom-provider-capability-declarations).

Compat overrides for stricter OpenAI-compatible backends:

- **String-only content**: some servers accept only string `messages[].content`, not structured content-part arrays. Set `models.providers.<provider>.models[].compat.requiresStringContent: true`.
- **Strict message keys**: for role/content-only servers, set `compat.strictMessageKeys: true`. Tool history stays readable.
- **Tool calls written as text**: On embedded runs, a supported standalone request, including some XML-like replies, can call an available tool. The same [tool policy and approvals](/tools#configure-access-and-approvals) apply as for native calls. Use those controls to limit what can run; the reply format is not a permission boundary.
- **Unexecuted attempts**: A diagnostic warning can identify the run, provider, model, pattern, and tool name when available. “No tool ran for that call” refers to that attempt, not earlier tools in the turn.
- **Forcing tool use**: tools can show up as assistant text, as raw JSON, XML, or ReAct, or as an empty `tool_calls` array. First check that the server's chat template and parser support tool calls. If the parser only works when tool use is forced, override the default proxy value of `tool_choice: "auto"` per model:

  ```json5
  {
    agents: {
      defaults: {
        models: {
          "local/my-local-model": {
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

  This override applies only to requests that send tools. Use this only where every normal turn should call a tool. Replace `local/my-local-model` with the exact ref from `openclaw models list`, or set it via CLI:

  ```bash
  openclaw config set agents.defaults.models '{"local/my-local-model":{"params":{"extra_body":{"tool_choice":"required"}}}}' --strict-json --merge
  ```

- **Extra reasoning efforts**: if a custom OpenAI-compatible model accepts OpenAI reasoning efforts beyond the built-in profile, declare them in the model's compat block. Adding `"xhigh"` exposes it for that model ref in `/think xhigh`, session pickers, Gateway validation, and `llm-task` validation:

  ```json5
  {
    models: {
      providers: {
        local: {
          baseUrl: "http://127.0.0.1:8000/v1",
          remote: true, // Hosted watchdog timing through this relay.
          apiKey: "sk-local",
          api: "openai-responses",
          models: [
            {
              id: "gpt-5.4",
              name: "GPT 5.4 via local proxy",
              reasoning: true,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 196608,
              maxTokens: 8192,
              compat: {
                supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
                reasoningEffortMap: { xhigh: "xhigh" },
              },
            },
          ],
        },
      },
    },
  }
  ```

## Smaller or stricter backends

For one shared vLLM server handling interactive and background work, see
[per-model priority scheduling](/providers/vllm#prioritize-interactive-requests).
It uses vLLM's native scheduler and is disabled by default.

If the model loads cleanly but full agent turns misbehave, check transport first, then inspect tool use and the context budget.

Setup tests a short, tool-free prompt. Real first turns also need room for the system prompt and tool definitions. Below 16,384 effective tokens, automatic setup skips the model; manual selection warns which limit to raise.

1. **Test the model without tools or agent context.** `--local` requires the profile’s Gateway to be stopped. If it’s running, skip to step 2.

   ```bash
   openclaw infer model run --local --model <provider/model> --prompt "Reply with exactly: pong" --json
   ```

2. **Test Gateway routing, authentication, and provider selection.** This sends only the prompt, without agent context, tools, or bundled MCP servers:

   ```bash
   openclaw infer model run --gateway --model <provider/model> --prompt "Reply with exactly: pong" --json
   ```

3. **Check Tool Search** if both checks pass but real agent turns fail with malformed tool calls or oversized prompts. With `tools.toolSearch` unset, OpenClaw's embedded runner defaults to structured [Tool Search](/tools/tool-search), including on vLLM and SGLang. Tool Search defers schemas without removing tools. Active [Code Mode](/tools/code-mode) takes precedence. Leave `localModelLean` unset or set it to `false` so optional tools remain available. Check the server's actual context allocation and memory use as well.

4. **Disable tools entirely as a last resort** by setting `models.providers.<provider>.models[].compat.supportsTools: false` for that model - the agent then runs without tool calls.

5. **Inspect the failing request and server logs.** Check the chat template, context window, memory pressure, and server errors. A successful text-only check does not prove that the model can reliably complete a multi-step agent task.

### Verify a two-step tool task

Before making a local model the default, run a task where the second tool call
needs an opaque value from the first. For a read-only smoke test, put these two
files in a disposable workspace:

- `catalog.json`: `{"amber":"rec-41.json"}`
- `rec-41.json`: `{"value":"VX-5904"}`

Use a disposable config with your local provider, enough context for the agent
prompt, and the following tool policy:

```json5
{
  tools: { allow: ["read"], deny: ["skills_read"], toolSearch: false },
}
```

Replace `local-provider/local-model` with your model and do not pass a fallback:

```bash
openclaw agent exec --config ./local-test.json --cwd ./fixture \
  --model "local-provider/local-model" --code-mode direct --json \
  "Read catalog.json to find amber's record file. Read that file and return only its exact value."
```

Check that the run reads the catalog, reads the file it points to, and returns
`VX-5904`. A successful exit or a successful first tool call does not count. If
the agent stops after the first call, check the next request received by the
local server for the tool result. If it is present, inspect the server's rendered
chat template and whether the next reply contains a second tool call. Use
[raw assistant stream logging](/help/debugging#raw-stream-logging) to inspect
what OpenClaw received, not to infer what it sent. Capture only synthetic runs;
keep raw payloads private.

For comparisons, start fresh runs and keep the model build, quantization,
server template, context limit, and sampling settings fixed. Change one setting
at a time and check a second record the model has not seen. Do not enable a
compatibility flag globally just because the server accepts it: the template
may ignore it.

## Output budgets and repetition stops

OpenClaw sends the resolved model output limit to local model servers. Native
Ollama receives it as `num_predict`; an explicit request `maxTokens` or authored
`params.num_predict` takes precedence. Set realistic `maxTokens` and context
limits for custom model entries. Discovered local Ollama models default to half
of the 32,768-token local context cap (16,384 output tokens), or less for smaller
windows. Curated Ollama Cloud models use their documented output limit;
uncurated cloud models default to 32,768 output tokens (less for smaller
windows), because a context window is not an output limit. Set
`params: { num_predict: -1 }` to restore Ollama's unlimited default; an
explicit request output cap still wins.

OpenClaw's built-in agent loop checks long text and reasoning blocks it receives
for repetition. Model size does not turn this check on or off. The default
`standard` mode preserves the existing detector.

The first check starts around 16,000 characters, with increasing intervals and a
bounded recent tail. A single repeated line, repeated windows, or a repeated period
must dominate the tail; a line-novelty check also protects varied output. Repeated
boilerplate lines in distinct multi-line records are not added together to trigger
the line check. This heuristic can miss loops and can stop legitimate output with
sufficiently dominant repetition. Output limits still bound requests that the
detector misses.

A block that keeps growing only whitespace (newlines, spaces or tabs) stops
sooner: when its trailing whitespace run reaches 4,096 characters, it is stopped
the same way.

To stop irregular mixtures of repeated lines earlier, opt in for the affected
model:

```json5
{
  agents: {
    defaults: {
      models: {
        "local/my-local-model": {
          params: { repetitionGuard: "aggressive" },
        },
      },
    },
  },
}
```

Replace `local/my-local-model` with the exact provider/model ref. The setting
follows the usual [model parameter precedence](/gateway/config-agents/models):
an agent-specific model entry or agent-wide params can override it. Set
`repetitionGuard: "standard"` to restore the default. Invalid values are ignored
with a warning and use the standard detector.

Aggressive mode also adds up complete lines repeated at least five times.
It stops when these lines cover at least 85% of the recent tail's characters
and 95% of its distinct complete lines. Checkpoint fragments and whitespace
padding do not add to repeated coverage. It uses the same bounded tail and
check intervals as standard mode.

**Tradeoff:** intentional repeated records, categorical CSV, or repeated prose
can also trigger aggressive mode and lose the affected unfinished block.
Enable it only when stopping runaway output matters more than preserving such
output. It remains a heuristic, not a guarantee that every loop will be caught.
This setting applies only to OpenClaw's built-in agent loop; native Codex, Claude,
and other external harnesses keep their own output handling.

When it triggers, OpenClaw stops the model request and reports a repetition
failure. The affected unfinished block is replaced with
`[Repetitive output stopped]` in session history, so later turns do not imitate
the discarded text. Earlier unaffected blocks and completed tool work remain.
Side effects are not retried automatically. Shorten or rephrase the request, then
start a new turn.

## Background automations on a shared local server

Setup creates one **Proactive check** automation for the owner agent (see
[First setup](/gateway/heartbeat#first-setup)). Fresh installs leave it
disabled; installs that already had it enabled keep running it. When enabled,
it runs every 30 minutes as an agent turn in that agent's main conversation, so
each run sends the
conversation's full prompt: system prompt, tool definitions, and history. On a
hosted model this is an ordinary request. On a local server it holds one of
the server's parallel slots while it runs, and when the server has no cached
copy of that prompt it is a full prefill of a prompt that grows with the main
conversation. On a server with few slots it can also evict the cached prompt
of the conversation you are using, so your next turn starts with a slow
re-read.

Two details make the cost easy to miss:

- The job delivers to the owner's direct-message route. When no channel can
  reach the owner (for example, a Gateway used only through the Control UI or
  the API), each run still calls the model and then records
  `Owner delivery unavailable (no-route)`.
- `skipIfScratchEmpty` skips only an explicitly empty checklist. A job with no
  stored scratch runs every time.

List the job, then show its last delivery status and error:

```bash
openclaw automations list --all
openclaw automations show <job-id>
```

Then choose what fits your setup:

```bash
# Keep it, but skip the model call while there is nothing to check
openclaw automations scratch <job-id> --set "# Proactive checklist"

# Stop it
openclaw automations disable <job-id>

# Run it less often
openclaw automations edit <job-id> --every 2h

# Run it on a smaller local model
openclaw automations edit <job-id> --model <provider/smaller-model>
```

A checklist with only a heading counts as empty, so each run completes without
a model request and run history records `Automation scratch is explicitly
empty`. It still runs when the session has pending notices, and it starts
calling the model again once you add items to the checklist.

An isolated run (`--session isolated --light-context`) keeps each prompt small
but drops the conversation context the check normally reviews. Give it a
[scratch checklist](/automation/cron-jobs/payloads#job-scratch-and-quiet-results)
instead.

## Troubleshooting

- **Gateway can't reach the proxy?** `curl http://127.0.0.1:1234/v1/models`.
- **Provider hostname has both IPv4 and IPv6?** Guarded model requests retain every address that passes the configured SSRF policy. When Node's address-family autoselection is enabled, connections try IPv4 first and can fall back to IPv6 if IPv4 is unreachable. Single-address lookups still prefer IPv4; forbidden DNS answers still reject the request.
- **LM Studio model unloaded?** Reload it. Cold start is a common "hanging" cause.
- **Local server says `terminated`, `ECONNRESET`, or closes the stream mid-turn?** OpenClaw records a low-cardinality `model.call.error.failureKind` plus the OpenClaw process RSS/heap snapshot in diagnostics. For LM Studio/Ollama memory pressure, match that timestamp against the server log or a macOS crash/jetsam log to check whether the model server was killed.
- **Context errors?** OpenClaw warns below 8,000 usable tokens and blocks below 4,000. Raise an undersized per-model `contextWindow` or `contextTokens` within server capacity. If needed, increase the server limit or choose a larger-context model. After server overflow, lower an overstated cap to the server limit.
- **One-token replies near the context limit?** OpenAI-compatible proxy requests enter context-overflow recovery when the input estimate would reduce the requested output cap below 16 tokens, including with thinking off. Deliberately short caps still work when they fit. The estimate is conservative: if a prompt fits the server but OpenClaw reports overflow, reduce the prompt or raise the configured context limit to match the server's actual allocation.
- **`messages[].content ... expected a string`?** Add `compat.requiresStringContent: true` on that model entry.
- **`validation.keys`, or "message entries only allow `role` and `content`"?** Add `compat.strictMessageKeys: true` on that model entry.
- **Direct `/v1/chat/completions` calls work, but `openclaw infer model run --local` fails on Gemma or another local model?** Check the provider URL, model ref, auth marker, and server logs first. `model run` skips agent tools entirely. If `model run` succeeds but larger agent turns fail, check Tool Search and the allocated context. Use `compat.supportsTools: false` only for a model that cannot reliably call tools.
- **Tool calls show up as raw JSON/XML/ReAct text, or the provider returns an empty `tool_calls` array?** Do not add a proxy that blindly converts assistant text into tool execution. Fix the server's chat template and parser first. If the model only works when tool use is forced, add the `params.extra_body.tool_choice: "required"` override above. Use that model entry only for sessions where a tool call is expected every turn.
- **Memory flush or compaction times out during slow prompt processing?** Raise [`agents.defaults.compaction.timeoutSeconds`](/gateway/config-agents/heartbeat-compaction-and-streaming#agents-defaults-compaction) above the time to first output (default: 180 seconds). The provider timeout is separate.
- **Safety**: local models skip provider-side filters. Keep agents narrow and compaction on to limit the damage from prompt injection.

### Small model profile

For embedded chat, `openclaw/small` shortens the execution guidance in the
system prompt and defers optional tool schemas to Tool Search. The model
can still find and call permitted tools, including scheduling. Search returns
five results by default and at most ten. Explicit `tools.toolSearch` settings
take precedence. Code Mode keeps its own activation rules and limits.

The profile uses up to 11,500 characters across four files at the agent
workspace root. It budgets up to 7,500 for `AGENTS.md`, 2,000 for
`SOUL.md`, 1,024 for `IDENTITY.md` and 2,000 for `USER.md` in injection
order. Truncation markers count toward the budget. Shared and personal
user files, separate project instructions and memory keep their usual
limits. OpenClaw leaves the files on disk unchanged. Setting either
`bootstrapMaxChars` or `bootstrapTotalMaxChars` explicitly replaces this
profile budget with the normal configured limits.

Check `/context detail` after a turn to see the selected profile and
injected character counts. With [automatic selection](/gateway/config-agents/models#agents-defaults-modelprofile),
a trusted parameter total up to 20 billion can select this profile when
no stronger match applies. To try the compact presentation without size
metadata, set `agents.defaults.modelProfile` to `"openclaw/small"`. Use
`"openclaw/base"` for the shared base defaults. Neither choice changes
tool permissions or enables Lean.

### Local model lean mode

Configure lean mode in **Settings → Agent Defaults → Agents** with advanced settings shown, or use the config examples below. The retained `experimental.localModelLean` key remains supported.

Lean mode is an advanced troubleshooting override that explicitly restricts capabilities. Local inference normally uses [Tool Search](/tools/tool-search) to defer schemas while preserving capabilities, so leave lean mode off unless you deliberately want a smaller tool set.

`agents.defaults.experimental.localModelLean: true` removes optional tools before catalog construction: `browser`, `automations`, `message`, `image_generate`, `music_generate`, `video_generate`, `tts`, and `pdf`. These removed tools cannot be found through Tool Search. Explicitly allowed or delivery-required tools remain available, though Tool Search may catalog them instead of exposing them directly. Lean mode also defaults catalogs to structured Tool Search (`tool_search`, `tool_describe`, `dispatch_action`) when `tools.toolSearch` is not already set. Use `agents.entries.*.experimental.localModelLean` to scope this to one agent.

Setup no longer writes this flag. For older installations, `openclaw doctor --fix` removes an onboarding-owned `true` when its ownership marker still matches the default model. Explicit settings and settings with stale ownership markers are preserved. Set a retained flag to `false` to restore optional capabilities; automatic Tool Search still applies to local routes.

If you already tune Tool Search globally, OpenClaw leaves that config alone. Set `tools.toolSearch: false` to opt out of the lean-mode Tool Search default.

Lean mode itself leaves system instructions, skills and workspace context to the selected profile and your configuration.

In structured `tools` mode, lean runs keep `exec` directly visible beside the Tool Search controls so coding-tuned local models can still choose their familiar shell path. This changes schema visibility only: normal tool policy, sandboxing, and exec approvals still apply. Explicit `code` and `directory` modes keep their normal compaction behavior.

#### Why these tools

These tools have the largest descriptions, broadest parameter shapes, or highest chance of distracting a small model from the normal coding and conversation path. On a small-context or stricter OpenAI-compatible backend that is the difference between:

- Tool schemas fitting the prompt vs. crowding out conversation history.
- The model picking the right tool vs. emitting malformed tool calls from too many similar schemas.
- The Chat Completions adapter staying inside structured-output limits vs. a 400 on tool-call payload size.

The model still has `read`, `write`, `edit`, `exec`, `apply_patch`, image understanding, web search/fetch (when configured), memory, and session/agent tools. Remaining catalog tools stay reachable through Tool Search unless you set `tools.toolSearch: false`; explicit tool allows can restore a capability removed by lean mode.

#### When to turn it on

Enable lean mode once you have proved the model can talk to the Gateway but full agent turns misbehave:

1. `openclaw infer model run --gateway --model <ref> --prompt "Reply with exactly: pong"` succeeds.
2. A normal agent turn fails with malformed tool calls, oversized prompts, or the model ignoring its tools.
3. Toggling `localModelLean: true` clears the failure.

#### When to leave it off

Leave lean mode unset or set `agents.defaults.experimental.localModelLean: false` to retain the full policy-approved tool set. Setup preserves explicit choices and never enables lean mode automatically.

Lean mode does not replace `tools.profile`, `tools.allow`/`tools.deny`, or the model `compat.supportsTools: false` escape hatch. For a permanent narrower tool surface on a specific agent, prefer those stable knobs.

#### Enable

```json5
{
  agents: {
    defaults: {
      experimental: {
        localModelLean: true,
      },
    },
  },
}
```

For one agent only:

```json5
{
  agents: {
    entries: {
      local: {
        model: "lmstudio/gemma-4-e4b-it",
        experimental: {
          localModelLean: true,
        },
      },
    },
  },
}
```

Restart the Gateway after changing the flag in the config file. Lean filtering removes `browser`, `automations`, `message`, `image_generate`, `music_generate`, `video_generate`, `tts`, and `pdf` unless you explicitly preserve them with `tools.allow` or `tools.alsoAllow`; Tool Search may still catalog preserved tools instead of exposing them directly.

## Related

- [Configuration reference](/gateway/configuration-reference)
- [Model failover](/concepts/model-failover)
- [CLI backends](/gateway/cli-backends) — driving a local CLI agent instead of an API model
