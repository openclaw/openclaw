---
summary: "Code Mode configuration fields, automatic per-model activation, and the activation order"
title: "Code Mode configuration"
doc-schema-version: 1
read_when:
  - You are setting Code Mode limits or the runtime
  - You need the preferred-model list and the compat catalog flag
  - You need the exact activation precedence for a run
---

## Configuration

| Field under `tools.codeMode` | Default    | Values or range                                                                                                   |
| ---------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------- |
| `enabled`                    | See below  | `false`, `true`, or `"auto"` (per model)                                                                          |
| `executor`                   | `"node"`   | `"node"` or `"quickjs"`. See [Code Mode executors](/tools/code-mode/executors).                                   |
| `mode`                       | `"only"`   | `"only"`: hide other tools behind `exec` and `wait`                                                               |
| `timeoutMs`                  | `10000`    | `100`-`60000`. Time per `exec` or `wait` call. Waiting for an approval does not count.                            |
| `memoryLimitBytes`           | `67108864` | `1048576`-`1073741824`                                                                                            |
| `maxOutputBytes`             | `65536`    | `1024`-`10485760`. Interactive cells may be capped lower; see [Data limits](/tools/code-mode/output#data-limits). |
| `maxSnapshotBytes`           | `10485760` | `1024`-`268435456`. Limits suspended QuickJS cells and saved results.                                             |
| `maxPendingToolCalls`        | `16`       | `1`-`128`                                                                                                         |
| `snapshotTtlSeconds`         | `900`      | `1`-`86400`. How long a suspended cell can wait.                                                                  |
| `searchDefaultLimit`         | `8`        | At most `maxSearchLimit`                                                                                          |
| `maxSearchLimit`             | `50`       | `1`-`50`                                                                                                          |

If `tools.codeMode` is absent, `enabled` is `"auto"`. If you write a `tools.codeMode` object
without `enabled`, Code Mode is off. The shorthand `codeMode: true`, `false`, or `"auto"` also
works.

Per-agent values go under `agents.entries.<agent>.tools.codeMode`. The old `languages` setting
is retired; `openclaw doctor --fix` removes it.

A computation that runs out of time fails with `timeout`. Tool calls that are not finished
return `waiting` instead, and the next `wait` gets a new time budget. For heavy computation,
use the shell `exec` tool.

If the selected executor cannot load, the run fails. OpenClaw never switches to another
executor or to normal tools.

## Automatic per-model activation

`tools.codeMode.enabled` accepts three values:

- `false`: off unless an agent or model override enables it.
- `true`: on for tool-capable runs unless an override disables it.
- `"auto"`: on only when the run's model is flagged as a preferred Code Mode
  performer in its provider catalog.

An explicit per-agent or per-model setting takes precedence. See
[Override one model](/tools/code-mode/quickstart#override-one-model).

### The `compat.codeMode` catalog flag

Provider plugins mark each model with `compat.codeMode`:

- `"preferred"`: `"auto"` turns Code Mode on.
- `"capable"` or absent: `"auto"` keeps normal tools. Code Mode runs only with `enabled: true`.

Models without tool support cannot use Code Mode.

### Shipped preferred models

Bundled provider catalogs mark these models as `"preferred"`:

| Provider                  | Models                                                                                                                                                                                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| anthropic                 | `claude-opus-5-6`, `claude-opus-5-5`, `claude-opus-5`, `claude-opus-4-8`, `claude-fable-5-1`, `claude-fable-5`, `claude-mythos-5`, `claude-sonnet-5-6`, `claude-sonnet-5-5`, `claude-sonnet-5`                                                                                                               |
| deepseek                  | `deepseek-v4-pro`, `deepseek-v4-flash`, `deepseek-v4-flash-vision-exp`, `deepseek-flash`                                                                                                                                                                                                                     |
| google                    | `gemini-4-argon`, `gemini-4-carbon`, `gemini-4-hydrogen`, `gemini-4-neon`, `gemini-helium`, `gemini-3-flash-preview`, `gemini-3.1-pro-preview`, `gemini-3.1-flash-lite`, `gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3.6-flash`, `gemini-3.7-flash`, `gemini-3.8-flash`, `gemini-flash-lite-latest` |
| kimi                      | `k3`, `k3-256k`                                                                                                                                                                                                                                                                                              |
| minimax                   | `MiniMax-M3`, `MiniMax-M3.1-Flash`, `MiniMax-M3.1-Flash-Preview`                                                                                                                                                                                                                                             |
| moonshot                  | `kimi-k3`                                                                                                                                                                                                                                                                                                    |
| openai                    | `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-sol`, `gpt-6-astra`, `gpt-6-sol`, `gpt-6-luna`, `gpt-5.6`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`, `gpt-5.5-pro`                                                                                                                                 |
| requesty                  | `claude-sonnet-5-5`, `gpt-6-luna`                                                                                                                                                                                                                                                                            |
| xiaomi, xiaomi-token-plan | `mimo-v2.6-pro`, `mimo-v2.6-flash`, `mimo-v2.5`                                                                                                                                                                                                                                                              |
| zai                       | `glm-5.4`, `glm-5.3`, `glm-5.3-flash`, `glm-5.3-flashx`, `glm-5.3-flashx-legal`, `glm-5.2`, `glm-5.1`                                                                                                                                                                                                        |

All other models, including `claude-haiku-4-5`, `claude-haiku-5-5`, and local Ollama models, keep
normal tools under `"auto"`.

OpenAI models usually run on the Codex harness, where OpenClaw Code Mode does not apply. The
setting matters only when they run on the OpenClaw runtime.

### Models shipped by more than one provider

`"auto"` uses the mark from the provider that serves the run. The same model can be preferred at
its own vendor but not at a reseller, because it was evaluated only on the vendor's endpoint. This
applies to `baseten`, `deepinfra`, `github-copilot`, `gmi`, `novita`, `ollama-cloud`, `opencode`,
`opencode-go`, `qianfan`, `together`, `venice`, and `volcengine-plan`. To use Code Mode there, set
it to `true` for the model.

### Choosing when to enable

Results depend on the model and the workload. Compare correctness and total token use on typical
tasks, including sub-agents, before you force Code Mode for everything.

- Use `"auto"` when agents switch between models.
- Use `true` on one model after you check that it works well.
- With open-weight or uncached serving, enable it per model rather than globally.

## Activation

Code Mode turns on after OpenClaw applies the tool policy, so it never exposes a tool that policy
denies. It stays off for runs without tools: raw model calls, `disableTools: true`, or an empty
`tools.allow` list. When Code Mode is on, [Tool Search](/tools/tool-search) is off for that run.

For the order of agent, model, and global settings, see
[Override one model](/tools/code-mode/quickstart#override-one-model).

## Related

- [Code Mode quickstart](/tools/code-mode/quickstart)
- [Code Mode executors](/tools/code-mode/executors)
- [Code Mode troubleshooting](/tools/code-mode/troubleshooting)
