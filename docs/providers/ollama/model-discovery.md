---
summary: "How OpenClaw discovers Ollama models implicitly, plus narrow smoke tests"
read_when:
  - You want to know which models OpenClaw discovers and how
  - You need capability, reasoning, or cost detection rules
  - You want a narrow text or vision check that skips the agent tool surface
title: "Ollama model discovery"
sidebarTitle: "Model discovery"
---

## Model discovery (implicit provider)

Set `OLLAMA_API_KEY` or an auth profile, and leave `models.providers.ollama` unset.
OpenClaw then finds models at `http://127.0.0.1:11434`:

| Property    | How OpenClaw sets it                                                                                 |
| ----------- | ---------------------------------------------------------------------------------------------------- |
| Context     | From the model, including `num_ctx` in a Modelfile                                                   |
| Vision      | On when Ollama reports the `vision` capability                                                       |
| Reasoning   | On when Ollama reports the `thinking` capability, and for known Ollama Cloud reasoning models        |
| `maxTokens` | 16,384 for local models, or less for smaller windows; Ollama Cloud models use their documented limit |
| Costs       | `0`                                                                                                  |

```bash
ollama list
openclaw models list
```

If you configure a self-hosted endpoint with some models listed, OpenClaw still
discovers the other chat models installed there. Your configured models keep their
settings. To list only configured models, set `models.mode: "replace"` or
`plugins.entries.ollama.config.discovery.enabled: false`.

To add a model, pull it. It appears at the next model-list refresh, with no restart:

```bash
ollama pull mistral
```

If `openclaw models list` warns that a configured model is not on the server, pull
the model or fix its name.

OpenClaw does not discover models for an `ollama` provider at `https://ollama.com`.
For a custom provider id on another host with `api: "ollama"`, list its models in
the [configuration](/providers/ollama/configuration).

On a signed-in host, you can select an unlisted `ollama/<model>:cloud` ref. OpenClaw
checks it with Ollama, so a misspelled name fails as an unknown model.

### Smoke tests

To test a model without tools, memory, or session context:

```bash
OLLAMA_API_KEY=ollama-local \
  openclaw infer model run \
    --local \
    --model ollama/llama3.2:latest \
    --prompt "Reply with exactly: pong" \
    --json
```

For a vision model, add `--file` with a PNG, JPEG, or WebP image:

```bash
OLLAMA_API_KEY=ollama-local \
  openclaw infer model run \
    --local \
    --model ollama/qwen2.5vl:7b \
    --prompt "Describe this image in one sentence." \
    --file ./photo.jpg \
    --json
```

If this works but normal agent replies fail, the model probably cannot handle the
agent's tools or context.

If you select a model with `/model ollama/<model>` and the server is unreachable,
the next reply fails. OpenClaw does not switch to another model.

An isolated cron job that uses a local Ollama model is recorded as `skipped` when
the server is unreachable. OpenClaw caches that check for 5 minutes per host.
