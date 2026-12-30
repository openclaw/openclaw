---
summary: "Delegate a bounded prompt to an Ollama model running on a paired node"
read_when:
  - You want an agent to run a model on a paired desktop or server node
  - You need the node pairing and approval steps for Ollama commands
  - You want to verify node commands without an agent turn
title: "Ollama node-local inference"
sidebarTitle: "Node-local inference"
---

## Node-local inference

Agents can delegate a short task to an Ollama model on a paired desktop or
server node. The request runs on the node's own Ollama server
(`http://127.0.0.1:11434`), not on your configured
`models.providers.ollama.baseUrl`. It works on macOS, Linux, and Windows nodes.

<Steps>
  <Step title="Start Ollama on the node">
    ```bash
    ollama pull qwen3:0.6b
    ollama list
    ```
  </Step>
  <Step title="Connect the node host">
    ```bash
    openclaw node run \
      --host <gateway-host> \
      --port 18789 \
      --display-name "Local inference"
    ```

    Approve the device and its node commands on the Gateway host, then verify:

    ```bash
    openclaw devices list
    openclaw devices approve <deviceRequestId>
    openclaw nodes pending
    openclaw nodes approve <nodeRequestId>
    openclaw nodes status --connected
    ```

    If the node does not list `ollama.models` and `ollama.chat`, check
    `openclaw nodes pending` again.

  </Step>
  <Step title="Use it from an agent">
    Agents use the `node_inference` tool. For example: "Discover the Ollama models
    on my nodes, then use the fastest loaded model to summarize this text."
  </Step>
</Steps>

Only local chat models are available, not Ollama Cloud or embedding models. Output
is limited to 512 tokens by default; the agent can request up to 8192. Thinking is
off, but some models, such as GPT-OSS, still produce reasoning tokens.

To keep Ollama running on a node without exposing it to agents:

```bash
openclaw config set plugins.entries.ollama.config.nodeInference.enabled false
```

Restart the node with `openclaw node restart`, or rerun `openclaw node run`. Set the
value to `true` and restart to turn it on again. You may need to approve the node
commands again.

Verify the node commands directly, without an agent turn:

```bash
openclaw nodes invoke \
  --node "Local inference" \
  --command ollama.models \
  --params '{}' \
  --invoke-timeout 90000 \
  --timeout 100000

openclaw nodes invoke \
  --node "Local inference" \
  --command ollama.chat \
  --params '{"model":"qwen3:0.6b","prompt":"Reply with exactly: pong","maxTokens":32,"timeoutMs":120000}' \
  --invoke-timeout 130000 \
  --timeout 140000
```

`--invoke-timeout` limits how long the node can run the command. `--timeout` limits
the whole Gateway call and should be larger.
