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
    `ollama.service` unit with `Restart=always`. If it loads a GPU model while WSL2
    starts, Windows can run out of memory and stop the VM. The service then restarts,
    and the loop repeats. OpenClaw logs a startup warning when it detects this setup.

    Signs are repeated WSL2 restarts, high CPU in `ollama.service` right after
    startup, and SIGTERM from systemd.

    To fix it:

    ```bash
    sudo systemctl disable ollama
    ```

    On the Windows side, add this to `%USERPROFILE%\.wslconfig`, then run
    `wsl --shutdown`:

    ```ini
    [experimental]
    autoMemoryReclaim=disabled
    ```

    Or start Ollama only when you need it, with a short keep-alive:

    ```bash
    export OLLAMA_KEEP_ALIVE=5m
    ollama serve
    ```

    See [ollama/ollama#11317](https://github.com/ollama/ollama/issues/11317).

  </Accordion>

  <Accordion title="Ollama not detected">
    Check that Ollama is running, then set `OLLAMA_API_KEY` (or an auth profile) or
    configure its `baseUrl`:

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
    - The URL ends in `/v1`. Remove it.
    - The remote host needs firewall or LAN binding changes.
    - The model is on your laptop's daemon but not the remote one.

  </Accordion>

  <Accordion title="Model outputs tool calls as text">
    The provider probably uses OpenAI-compatible mode, or the model cannot handle tools. Use native mode:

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

    If tool calls still arrive as text, try [llmman](/providers/llmman#advanced-configuration)
    with its explicit native Ollama configuration and a model that supports tool calling.

  </Accordion>

  <Accordion title="Repeated tool calls stop the turn">
    When a model repeats the same tool call with the same arguments, OpenClaw warns it
    after the third result and ends the turn at the twentieth call
    (`tool_repeat_limit`). Failed and successful calls count the same way.

    - Check the named tool's inputs or service.
    - If a failed action may have partly applied, check its state before you retry.
    - If the model invents tool names, use a model with native tool calling.

    Your next message starts a new count. To turn the limit off, set
    `tools.loopDetection.enabled: false`. See
    [Tool-loop detection](/tools/loop-detection).

  </Accordion>

  <Accordion title="Repetitive output stopped">
    OpenClaw stopped a long, repetitive response and marked it with
    `[Repetitive output stopped]`. Earlier text and completed tool work remain. Do not
    assume that a tool action will be retried.

    The check starts at around 16,000 characters. It also stops a block after 4,096
    whitespace characters in a row. You cannot turn it off. Ask for less output, split
    the task, or try a larger model.

    You can also lower the model's `maxTokens`. Set `params: { num_predict: -1 }` to
    remove the default output limit. See
    [Output budgets and repetition stops](/gateway/local-models#output-budgets-and-repetition-stops).

  </Accordion>

  <Accordion title="Kimi or GLM returns garbled symbols">
    OpenClaw treats a long run of symbols from a hosted Kimi or GLM model as a failed
    call, and retries or uses your fallback model. If it happens again, start a new
    session and try another model:

    ```bash
    openclaw infer model run --model ollama/kimi-k2.6:cloud --prompt "Reply with exactly: ok" --json
    openclaw models set ollama/gemma4
    ```

  </Accordion>

  <Accordion title="Cold local model times out">
    Cold starts can take up to 300 seconds by default. Allow more time, or keep the model loaded:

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

  </Accordion>

  <Accordion title="Large-context model is too slow or runs out of memory">
    Many models advertise more context than your hardware can run. Cap it:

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

    Lower `contextTokens` if OpenClaw sends too much prompt. Lower `params.num_ctx` if
    Ollama uses too much memory. Lower `maxTokens` if generation runs too long.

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
