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

    When a reply consists of a structured tool-call attempt naming an available
    tool, including wrapped XML, ReAct `Action`/`Action Input`, and legacy
    `[TOOL_CALL]` blocks, OpenClaw asks the model once to call the tool natively
    when recovery is safe. Earlier side effects can prevent that retry. A repeated text call
    fails visibly instead of reporting success. Text calls are never executed
    by this guard; examples in substantive answers remain text.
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
    OpenClaw stopped a long repetition-dominated response from a model with a
    known total size in the 32B class or smaller. It replaced the affected unfinished
    block in session history with `[Repetitive output stopped]`. Earlier blocks
    and completed tool work remain; side effects are not retried automatically.

    Try a stronger model, request less output, or split the task into smaller
    turns. Native Ollama requests also send the resolved model output cap as
    `num_predict`; lower the model's `maxTokens` if generation runs too long.
    Discovered local models default to 16,384 output tokens, half of the
    32,768-token local context cap (less for smaller windows). Curated Ollama
    Cloud models use their documented output limits; uncurated cloud models
    default to 32,768 output tokens (less for smaller windows). Authored
    `maxTokens` and `params.num_predict` override those defaults. Set
    `params: { num_predict: -1 }` on a model entry to restore Ollama's unlimited
    generation default; an explicit request output cap still wins.
    The detector starts around 16,000 characters and can stop legitimate output
    with sufficiently dominant repetition. It applies to the 32B class (less than
    34 billion total parameters) and stays off when total model size is unknown.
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
    Large local models can need a long first load. Without an explicit provider,
    agent, or run timeout, the LLM watchdog defaults are:

    - Loopback endpoints such as `http://127.0.0.1:11434`: 300 seconds for the
      first event, with no between-chunk idle limit. Private LAN IPs, tailnet IPs,
      and `.local` hostnames use the same local policy.
    - Self-hosted Ollama endpoints not classified as local, such as
      `http://ollama-host:11434`: 300 seconds for both the first event and gaps
      between chunks.

    Providers marked `remote: true` and Ollama cloud models use hosted timing
    instead, even behind a local URL.

    `models.providers.ollama.timeoutSeconds` replaces both watchdog budgets.
    Setting it to `300` does not lengthen the default first-event wait and adds a
    300-second gap limit where local endpoints otherwise have none. Use a larger
    value such as `600` for a slow cold start, and `keep_alive` to keep the model
    loaded between turns and avoid repeat cold loads:

    ```json5
    {
      models: {
        providers: {
          ollama: {
            timeoutSeconds: 600,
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

    `timeoutSeconds` also sets the guarded HTTP connect, response-header, and
    body-stream timeouts. The guarded-fetch abort timer refreshes as response
    chunks arrive; it is not a total response-duration cap. Slow CPU generation
    can therefore run longer than this value while continuing to produce chunks
    within the timeout.

    Without this setting, no provider-specific guarded-fetch abort timer is
    added; transport defaults still apply. Setting `300` can help when TCP/TLS
    connection setup exceeds a shorter transport connect timeout, but not when
    model loading exceeds the existing 300-second first-event wait. Lower finite
    agent or run timeouts still bound the model attempt.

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
