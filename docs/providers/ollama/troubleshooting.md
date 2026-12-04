---
summary: "Fixes for common Ollama failures in OpenClaw"
read_when:
  - Ollama is not detected, or no models are available
  - You hit connection refused, garbled output, or timeouts
  - A WSL2 setup reboots repeatedly
title: "Ollama troubleshooting"
sidebarTitle: "Troubleshooting"
---

## Troubleshooting

<AccordionGroup>
  <Accordion title="WSL2 crash loop (repeated reboots)">
    On WSL2 with NVIDIA/CUDA, the official Ollama Linux installer creates an
    `ollama.service` systemd unit with `Restart=always`. If that service
    autostarts and loads a GPU-backed model during WSL2 boot, Ollama can pin
    host memory while loading; Hyper-V memory reclaim cannot always reclaim
    those pages, so Windows can terminate the WSL2 VM, systemd restarts
    Ollama, and the loop repeats.

    Evidence: repeated WSL2 reboots/terminations, high CPU in `app.slice` or
    `ollama.service` right after WSL2 startup, and SIGTERM from systemd rather
    than the Linux OOM killer.

    OpenClaw logs a startup warning when it detects WSL2, `ollama.service`
    enabled with `Restart=always`, and visible CUDA markers.

    Mitigation:

    ```bash
    sudo systemctl disable ollama
    ```

    On the Windows side, add this to `%USERPROFILE%\.wslconfig`, then run
    `wsl --shutdown`:

    ```ini
    [experimental]
    autoMemoryReclaim=disabled
    ```

    Or shorten keep-alive / start Ollama manually only when needed:

    ```bash
    export OLLAMA_KEEP_ALIVE=5m
    ollama serve
    ```

    See [ollama/ollama#11317](https://github.com/ollama/ollama/issues/11317).

  </Accordion>

  <Accordion title="Ollama not detected">
    Confirm Ollama is running and is in the agent's model scope. For ambient
    localhost discovery, set `OLLAMA_API_KEY` (or an auth profile). An explicit
    self-hosted endpoint is discovered whether or not it lists models:

    ```bash
    ollama serve
    curl http://localhost:11434/api/tags
    ```

  </Accordion>

  <Accordion title="No models available">
    Pull the model locally, or define it explicitly in
    `models.providers.ollama`:

    ```bash
    ollama list  # See what's installed
    ollama pull gemma4
    ollama pull gpt-oss:20b
    ollama pull llama3.3     # Or another model
    ```

  </Accordion>

  <Accordion title="Connection refused">
    If `openclaw agent --local` says Ollama isn't responding, check that Ollama is listening on the configured local port.

    ```bash
    # Check if Ollama is running
    ps aux | grep ollama

    # Or restart Ollama
    ollama serve
    ```

  </Accordion>

  <Accordion title="Remote host works with curl but not OpenClaw">
    Verify from the same machine and runtime that runs the Gateway:

    ```bash
    openclaw gateway status --deep
    curl http://ollama-host:11434/api/tags
    ```

    Common causes:

    - `baseUrl` points at `localhost`, but the Gateway runs in Docker or on another host.
    - The URL uses `/v1`, selecting OpenAI-compatible behavior instead of native Ollama.
    - The remote host needs firewall or LAN binding changes.
    - The model is on your laptop's daemon but not the remote one.

  </Accordion>

  <Accordion title="Model outputs tool calls as text">
    Usually the provider is in OpenAI-compatible mode, or the model cannot
    handle tool schemas. Prefer native mode:

    ```json5
    {
      models: {
        providers: {
          ollama: {
            baseUrl: "http://ollama-host:11434",
            api: "ollama",
          },
        },
      },
    }
    ```

    If a small local model still fails on tool schemas, set
    `compat.supportsTools: false` on that model entry and retest.

    On embedded runs, OpenClaw promotes supported standalone bracketed,
    `<function=…><parameter=…>`, and Harmony-style text into real tool calls.
    This applies to all providers, including native Ollama. Promoted calls run
    with the same tool policy and configured approvals as structured calls.
    Names can match exactly, through normalization or aliases such as `bash` to
    `exec`, or case-insensitively. See [Tool calls written as text](/gateway/local-models#tool-calls-written-as-text)
    for the accepted forms and name rules.

    A separate guard handles standalone tool-call attempts that weren't promoted,
    such as bare tool-call JSON, `<tool_call>`-wrapped XML, ReAct
    `Action`/`Action Input`, and legacy `[TOOL_CALL]` blocks. When the attempt
    names an available tool, OpenClaw asks the model once to call it natively
    if recovery is safe. Earlier side effects or unfinished work can prevent
    that retry. An unresolved attempt can fail visibly with "No tool ran for
    that call" instead of reporting success. This guard doesn't execute the
    text itself. Examples in substantive answers remain text.
    The original reply and corrective continuation remain in session history.

    If tool calls still arrive as text, try [llmman](/providers/llmman#advanced-configuration)
    with its explicit native Ollama configuration and a model that supports tool calling.

  </Accordion>

  <Accordion title="Repeated tool calls stop the turn">
    With `tools.toolSearch` unset, embedded runs using native local Ollama expose
    policy-approved `web_search`, `web_fetch`, `memory_search`, and `memory_get`
    directly. Other optional tools remain deferred. Explicit Tool Search settings
    keep their configured behavior. Direct exposure does not enable a denied
    tool, enable memory, or configure a web-search provider.

    When the model repeats the same tool call with the same arguments, OpenClaw
    adds a redirect note to the third result and ends the turn at the twentieth
    call (`tool_repeat_limit`). Results do not matter: repeated failures and
    repeated successes count the same way. Calls to an unavailable tool count by
    name. The guard is on by default; `tools.loopDetection.enabled: false`
    turns it off.

    Ollama 0.40's generic parser can mistake a chat-template marker for an
    advertised tool name. Tool Search uses the collision-free `dispatch_action`
    name across providers, with the same name in instructions, requests, and
    new session history. It no longer needs an `openclaw_tool_call` wire alias.
    Directly exposed names that still collide, such as `ls`, `name`, and
    `function`, retain transport-only aliases such as `openclaw_ls`. Execution
    and session history keep those tools' original names.

    These remaining aliases cover native Ollama and the Ollama plugin's identified
    OpenAI-compatible chat-completions route. Other providers are unchanged.
    Custom Ollama templates with different markers may need separate diagnosis.

    Check the named tool's inputs or service. If a failed action may have partly
    applied, inspect its state before choosing another action. If the model
    repeatedly invents tool names or cannot use exposed schemas, consider a model
    with native tool calling. Changed errors and successes reset the streak but
    do not release an already blocked action. A committed new user message
    starts a fresh recovery allowance. See [Tool-loop detection](/tools/loop-detection).

  </Accordion>

  <Accordion title="Repetitive output stopped">
    OpenClaw stopped a long repetition-dominated response. It replaced the affected
    unfinished block in session history with `[Repetitive output stopped]`. Earlier blocks
    and completed tool work remain; side effects are not retried automatically.

    OpenClaw's built-in agent loop checks long text and reasoning blocks it
    receives for repetition. A larger model may repeat less, but the check
    applies regardless of model size. You can also request less output or split
    the task into smaller turns.
    Native Ollama requests also send the resolved model output cap as
    `num_predict`; lower the model's `maxTokens` if generation runs too long.
    Discovered local models default to 16,384 output tokens, half of the
    32,768-token local context cap (less for smaller windows). Curated Ollama
    Cloud models use their documented output limits; uncurated cloud models
    default to 32,768 output tokens (less for smaller windows). Authored
    `maxTokens` and `params.num_predict` override those defaults. Set
    `params: { num_predict: -1 }` on a model entry to restore Ollama's unlimited
    generation default; an explicit request output cap still wins.
    The detector starts around 16,000 characters and can stop legitimate output
    with sufficiently dominant repetition. There is no separate setting.
    See [Output budgets and repetition stops](/gateway/local-models#output-budgets-and-repetition-stops).

  </Accordion>

  <Accordion title="Kimi or GLM returns garbled symbols">
    Hosted Kimi/GLM responses that are long, non-linguistic symbol runs are
    treated as a failed provider call rather than a successful reply, so
    normal retry/fallback/error handling takes over instead of persisting
    corrupted text into the session.

    If it recurs, capture the model name, the current session file, and
    whether the run used `Cloud + Local` or Ollama Cloud, then try a fresh
    session and a fallback model:

    ```bash
    openclaw infer model run --model ollama/kimi-k2.6:cloud --prompt "Reply with exactly: ok" --json
    openclaw models set ollama/gemma4
    ```

  </Accordion>

  <Accordion title="Cold local model times out">
    Large local models can need a long first load. Scope the timeout to the
    Ollama provider and optionally keep the model loaded between turns:

    ```json5
    {
      models: {
        providers: {
          ollama: {
            timeoutSeconds: 300,
            models: [
              {
                id: "gemma4:26b",
                name: "gemma4:26b",
                params: { keep_alive: "15m" },
              },
            ],
          },
        },
      },
    }
    ```

    If the host itself is slow to accept connections, `timeoutSeconds` also
    extends the guarded connect timeout for this provider.

  </Accordion>

  <Accordion title="Large-context model is too slow or runs out of memory">
    Many models advertise contexts larger than your hardware can run
    comfortably. Native requests forward the effective `contextTokens` unless
    `params.num_ctx` overrides it. Cap both OpenClaw's budget and Ollama's request
    context for predictable first-token latency:

    ```json5
    {
      models: {
        providers: {
          ollama: {
            maxTokens: 8192,
            models: [
              {
                id: "qwen3.5:9b",
                name: "qwen3.5:9b",
                contextTokens: 32768,
                params: { num_ctx: 32768, thinking: false },
              },
            ],
          },
        },
      },
    }
    ```

    Lower the model entry's `contextTokens` if OpenClaw sends too much prompt. Lower
    `params.num_ctx` if Ollama's runtime context is too large for the machine.
    Lower `maxTokens` if generation runs too long.

  </Accordion>

  <Accordion title="Memory embedding rebuild fails">
    If `openclaw memory index --force` fails against Ollama (for example with
    `bge-m3`), try [llmman](/providers/llmman#advanced-configuration) as the
    embedding server. `provider: "ollama"` only needs a new `remote.baseUrl`.

  </Accordion>

  <Accordion title="Ollama still aborts or hangs on this host">
    If `curl` to Ollama works but agent turns abort, try [llmman](/providers/llmman)
    as the local server.

  </Accordion>
</AccordionGroup>

<Note>
More help: [Troubleshooting](/help/troubleshooting) and [FAQ](/help/faq).
</Note>
