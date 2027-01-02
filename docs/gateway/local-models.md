---
summary: "Run OpenClaw with hardware-aware local model setup or an existing model server"
read_when:
  - You want OpenClaw to recommend and install a model for your Gateway hardware
  - You want to serve models from your own GPU box
  - You are wiring LM Studio or an OpenAI-compatible proxy
  - A local model fails or loops during agent turns
title: "Local models"
---

OpenClaw can install a local model for you or connect to a server you already run.

For the easiest start, install the [llama.cpp plugin](/plugins/llama-cpp), run `openclaw onboard`, and choose **Managed local server**. Setup recommends a model for your hardware, shows the download size, and tests a tool call before it changes your default model.

<Warning>
Local models do not have the safety filters of hosted providers. Limit the tools of the agent and review [local-model security](/gateway/security) before you connect it to untrusted messages.
</Warning>

To start a server only when it is needed, see [Local model services](/gateway/local-model-services).

## Hardware floor

The smallest recommended model needs 8 GiB of memory. Larger ones need more. See [model recommendations](/plugins/llama-cpp#model-recommendations). To check a model's fit before pulling it, run `llmman search qwen3` with [llmman](/providers/llmman) 0.1.509 or newer: `FIT` is the share of GPU memory, or RAM with no GPU, that the weights take.

Leave room for the system prompt, tools, history, and reply. A model that answers a short prompt can still fail an agent turn, so test real tasks before you make it your default.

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

Set `api: "openai-responses"` when the backend supports it, as LM Studio does. Otherwise use `api: "openai-completions"`, which is also the default.

<Warning>
**WSL2 with Ollama and an NVIDIA GPU:** Ollama can reload the last model at boot and use so much memory that the VM keeps restarting. See [WSL2 crash loop](/providers/ollama#troubleshooting).
</Warning>

## LM Studio + large local model (Responses API)

1. Install [LM Studio](https://lmstudio.ai) and download the largest model that fits your hardware. Avoid heavily quantized versions.
2. Start its server and check that `http://127.0.0.1:1234/v1/models` lists the model.
3. Add this config. Replace `my-local-model` with the model ID, and set `contextWindow` and `maxTokens` to match your model:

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

Keep the model loaded to avoid slow first replies. `models.mode: "merge"` keeps your hosted models available. For WhatsApp, use the Responses API so that only the final text is sent.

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

To use the local model first, swap the order of `primary` and `fallbacks`.

### Non-interactive hybrid setup

Onboard the hosted provider, then add the local server as a fallback:

```bash
# 1. Onboard with the hosted provider (example: Hugging Face router)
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

If the Gateway runs in a container, start it, then run steps 2 and 3 from the host. Send the file through stdin, because the container cannot see host files:

```bash
openclaw --container <name> config patch --stdin < ./local-provider.patch.json5
openclaw --container <name> models fallbacks add "local/my-model"
```

See [Podman](/install/podman#reaching-model-servers-on-the-host) for the `baseUrl` to use.

A fallback applies when the provider returns an error. To route each request by size instead, see [Hybrid inference](/providers/llmman#hybrid-inference).

### Regional hosting / data routing

OpenRouter offers some hosted models, such as MiniMax, Kimi, and GLM, from servers in one region. Pick a regional version to keep data in that region. Only a local model keeps your data on your own machine.

## Other OpenAI-compatible local proxies

Any server with an OpenAI-style `/v1/chat/completions` endpoint works, including MLX, vLLM, SGLang, and LiteLLM.

Run `openclaw onboard`, choose **Custom provider**, and enter the base URL, for example `http://127.0.0.1:8000/v1`. Pick a model from the list or enter its ID.

In a script:

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice custom-api-key \
  --custom-base-url "http://127.0.0.1:8000/v1" \
  --custom-provider-id local \
  --custom-compatibility openai
```

This saves every model that the server lists and makes the first one the default. Add `--custom-model-id "my-local-model"` to choose one or if the server does not list its models. Add `--custom-api-key` if it needs a key.

Or write the config yourself:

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

**Private addresses.** OpenClaw can reach the address in `baseUrl` even when it is on your private network. Link-local and cloud metadata addresses stay blocked. For those, or for other private addresses, set `models.providers.<id>.request.allowPrivateNetwork: true`. Set it to `false` to block private addresses completely.

<Note>
With rootless Podman, `host.docker.internal` and `host.containers.internal` often resolve to `169.254.1.2`, which is blocked. Use the LAN or tailnet IP of the host in `baseUrl`. See [Podman](/install/podman#reaching-model-servers-on-the-host).
</Note>

**Model IDs.** `models.providers.<id>.models[].id` does not include the provider name. For an MLX server started with `mlx_lm.server --model mlx-community/Qwen3-30B-A3B-6bit`:

- `models.providers.mlx.models[].id: "mlx-community/Qwen3-30B-A3B-6bit"`
- `agents.defaults.model.primary: "mlx/mlx-community/Qwen3-30B-A3B-6bit"`

**Images.** Set `input: ["text", "image"]` for a vision model. In a script, use `--custom-image-input` or `--custom-text-input`. For a text-only model, set `agents.defaults.imageModel` to a vision model that describes images for it. See [image understanding](/nodes/media-understanding).

**Timeouts.** For a slow server, raise `models.providers.<id>.timeoutSeconds`. If `agents.defaults.timeoutSeconds` is lower, raise that too.

**API key.** For a server on a private address, OpenClaw accepts any placeholder, such as `apiKey: "ollama-local"`. Use a real key for a public hostname.

### Settings for strict servers

These settings go in `models.providers.<provider>.models[]`. See the [custom-provider capability guide](/gateway/config-tools#custom-provider-capability-declarations) for more.

- **Text-only `content`**: set `compat.requiresStringContent: true` if the server rejects lists in `messages[].content`.
- **Only `role` and `content` allowed**: set `compat.strictMessageKeys: true`.
- **Tool calls written as text**: OpenClaw can run some tool calls that the model writes as text. Your [tool policy and approvals](/tools#configure-access-and-approvals) still apply. A "No tool ran for that call" warning is about that one call only.
- **Tool calls never run**: first check that the chat template and tool parser of the server support tool calls. If they work only when a tool call is forced, set this for the model. Use it only where every turn should call a tool:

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

  Use the exact model name from `openclaw models list`. From the CLI:

  ```bash
  openclaw config set agents.defaults.models '{"local/my-local-model":{"params":{"extra_body":{"tool_choice":"required"}}}}' --strict-json --merge
  ```

- **Extra reasoning efforts**: list the levels that the model accepts. This example adds `xhigh`, so `/think xhigh` works:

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

If the model loads but agent turns fail, work through these steps in order.

Give the model at least 16,384 tokens of context. Automatic setup skips a model with less, and manual selection warns you which limit to raise.

1. **Test the model without tools or agent context.** Stop the Gateway first, or skip to step 2.

   ```bash
   openclaw infer model run --local --model <provider/model> --prompt "Reply with exactly: pong" --json
   ```

2. **Test the same prompt through the Gateway.**

   ```bash
   openclaw infer model run --gateway --model <provider/model> --prompt "Reply with exactly: pong" --json
   ```

3. **Check the context size and Tool Search** if both tests pass but agent turns fail. Make sure that the server allows as much context as your config says. [Tool Search](/tools/tool-search) sends fewer tool definitions to the model and is on by default.

4. **Disable tools entirely as a last resort** with `models.providers.<provider>.models[].compat.supportsTools: false` for that model.

5. **Inspect the failing request and server logs.** Look for chat template errors, a full context, or a lack of memory.

When one vLLM server handles chat and background work, see [priority scheduling](/providers/vllm#prioritize-interactive-requests).

### Verify a two-step tool task

Before you make a local model the default, check that it can use the result of one tool call in the next. Put two files in an empty folder:

- `catalog.json`: `{"amber":"rec-41.json"}`
- `rec-41.json`: `{"value":"VX-5904"}`

Use a test config with your local provider and this tool policy:

```json5
{
  tools: { allow: ["read"], deny: ["skills_read"], toolSearch: false },
}
```

Run the task with your model:

```bash
openclaw agent exec --config ./local-test.json --cwd ./fixture \
  --model "local-provider/local-model" --code-mode direct --json \
  "Read catalog.json to find amber's record file. Read that file and return only its exact value."
```

The answer must be `VX-5904`. If the agent stops after the first file, check in the server log that the next request contains the tool result. If it does, check the chat template. See [raw assistant stream logging](/help/debugging#raw-stream-logging) to inspect the reply.

When you compare models or settings, change one thing at a time.

## Output budgets and repetition stops

**Output limit.** Set a realistic `maxTokens` and `contextWindow` for each custom model. Ollama models that OpenClaw finds by itself use up to 16,384 output tokens locally, and 32,768 for cloud models without a documented limit. To remove the limit on Ollama, set `params: { num_predict: -1 }`.

**Repetition.** The built-in agent loop stops a reply that repeats itself or keeps adding blank space. You see a repetition failure, and `[Repetitive output stopped]` replaces the unfinished text in the history. Earlier tool work is kept and is not run again. Rephrase the request and send it again.

If a model still loops, turn on the stricter check for it:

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

The strict check can also stop output that repeats on purpose, such as CSV data. Set `"standard"` to go back to the default. This applies only to OpenClaw's own agent loop, not to Codex, Claude, or other harnesses.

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

| Problem                                                                 | Fix                                                                                                                                                              |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Gateway cannot reach the server                                     | Test it from the Gateway host: `curl http://127.0.0.1:1234/v1/models`.                                                                                           |
| LM Studio seems to hang                                                 | The model may be unloaded. Load it again.                                                                                                                        |
| `terminated`, `ECONNRESET`, or a reply that stops midway                | The server may have run out of memory. Check its log, or the macOS crash log, at the same time.                                                                  |
| Context errors                                                          | OpenClaw warns below 8,000 free tokens and stops below 4,000. Raise `contextWindow` or `contextTokens`, but not above what the server allows.                    |
| Context overflow although the prompt fits the server                    | OpenClaw estimates high. Shorten the prompt, or set the context limit to what the server allows.                                                                 |
| `messages[].content ... expected a string`                              | Set `compat.requiresStringContent: true` on the model.                                                                                                           |
| `validation.keys`, or "message entries only allow `role` and `content`" | Set `compat.strictMessageKeys: true` on the model.                                                                                                               |
| `openclaw infer model run --local` fails, but direct requests work      | Check the provider URL, the model name, and the API key.                                                                                                         |
| Tool calls appear as JSON, XML, or text                                 | Fix the chat template and tool parser of the server. See [Settings for strict servers](#settings-for-strict-servers).                                            |
| Memory flush or compaction times out                                    | Raise [`agents.defaults.compaction.timeoutSeconds`](/gateway/config-agents/heartbeat-compaction-and-streaming#agents-defaults-compaction) (default 180 seconds). |

### Small model profile

`openclaw/small` gives a small model a shorter system prompt and fewer tool definitions. The model can still find and use every tool you allow. OpenClaw can [select it automatically](/gateway/config-agents/models#agents-defaults-modelprofile) for models up to 20 billion parameters.

To set it yourself, use `agents.defaults.modelProfile: "openclaw/small"`, or `"openclaw/base"` for the normal prompt. The small profile applies only to the built-in runtime, so runs on Codex or another native runtime, such as subagents, choose their profile automatically. Send `/context detail` to see which one is in use.

The small profile also shortens workspace files:

| File          | Characters |
| ------------- | ---------- |
| `AGENTS.md`   | 7,500      |
| `SOUL.md`     | 2,000      |
| `USER.md`     | 2,000      |
| `IDENTITY.md` | 1,024      |
| All four      | 11,500     |

Set `bootstrapMaxChars` or `bootstrapTotalMaxChars` to use your own limits instead.

### Local model lean mode

<a id="why-these-tools" />
<a id="when-to-turn-it-on" />
<a id="when-to-leave-it-off" />

Lean mode takes optional tools away from the model: `browser`, `automations`, `message`, `image_generate`, `music_generate`, `video_generate`, `tts`, and `pdf`. Tools that you allow in `tools.allow` or `tools.alsoAllow` stay available. The model keeps file, shell, web, memory, and session tools.

Leave it off unless simple prompts work through the Gateway but agent turns fail with broken tool calls or prompts that are too long. To limit one agent permanently, use `tools.profile`, `tools.allow`, or `tools.deny` instead.

#### Enable

Use **Settings → Agent Defaults → Agents** with advanced settings shown, or set it in config:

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

The change applies to new runs. To turn it off, set it to `false`.

## Related

- [Configuration reference](/gateway/configuration-reference)
- [Model failover](/concepts/model-failover)
- [CLI backends](/gateway/cli-backends) — driving a local CLI agent instead of an API model
