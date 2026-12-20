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

An absent global `tools.codeMode` defaults to `"auto"`. An authored Code Mode
object stays off unless it sets `enabled`, so you can stage executor or limit
settings without enabling the feature. Shorthand `false` also disables it.

| Field                 | Default    | Clamp                                           |
| --------------------- | ---------- | ----------------------------------------------- |
| `enabled`             | See above  | `false`, `true`, or `"auto"` (per-model)        |
| `executor`            | `"node"`   | `"node"` or `"quickjs"`                         |
| `mode`                | `"only"`   | exposes control/direct tools, catalogs the rest |
| `timeoutMs`           | `10000`    | `100`-`60000`                                   |
| `memoryLimitBytes`    | `67108864` | `1048576`-`1073741824`                          |
| `maxOutputBytes`      | `65536`    | `1024`-`10485760`                               |
| `maxSnapshotBytes`    | `10485760` | `1024`-`268435456`                              |
| `maxPendingToolCalls` | `16`       | `1`-`128`                                       |
| `snapshotTtlSeconds`  | `900`      | `1`-`86400`                                     |
| `searchDefaultLimit`  | `8`        | clamped to `maxSearchLimit`                     |
| `maxSearchLimit`      | `50`       | `1`-`50`                                        |

Code Mode executes JavaScript only. Doctor and eligible Gateway startup
migrations remove the retired `languages` setting from global and per-agent
config.

The default Node executor is trusted execution, not security isolation; select
`executor: "quickjs"` for the bundled hardened runtime. Agent-level executor
settings override the global one. `maxSnapshotBytes` caps QuickJS VM snapshots
and the shared saved-result allowance, not Node's live context. See
[Code Mode executors](/tools/code-mode/executors).

`timeoutMs` is a wall-clock budget per `exec` or `wait` call. Worker
preparation, guest computation, and inline tool waits share it; approval waits
pause it. In an `awaitResults: true` cell, off-VM tool waiting also pauses it,
and the unused remainder resumes afterwards. Agent-run and tool deadlines keep
running during those waits. The `exec` description shows the effective limit.
Blocking guest computation that runs out of budget fails with `timeout`;
unfinished tool calls can instead return `waiting`, and a later `wait` gets a
fresh budget. Headless continuations keep a single wall-clock deadline that a
checkpoint does not reset. Use the shell `exec` tool, when available, for
heavier computation.

If Code Mode is engaged (`true`, or `"auto"` with a preferred model) and the
selected executor cannot load, OpenClaw stops the run. It never falls back to
another executor or to direct tool exposure.

## Automatic per-model activation

`tools.codeMode.enabled` accepts three values:

- `false`: off unless an agent or model override enables it.
- `true`: on for tool-capable runs unless an override disables it.
- `"auto"`: on only when the run's model is flagged as a preferred Code Mode
  performer in its provider catalog.

A completely absent global setting behaves as `"auto"`; an authored object
without `enabled` behaves as `false`. An explicit per-model boolean bypasses the
catalog tier.

### The `compat.codeMode` catalog flag

Provider catalogs tier a model with `compat.codeMode` on its model entry, next
to flags like `compat.supportsTools`:

- `"preferred"`: the model reliably writes short orchestration programs;
  `"auto"` engages Code Mode.
- `"capable"` (or absent): Code Mode runs only when forced with `enabled: true`;
  `"auto"` keeps normal tool exposure.

Models without tool support cannot use Code Mode; there is no "unsupported"
tier. The provider plugin's catalog owns this flag.

### Shipped preferred models

Bundled provider catalogs flag these models as `"preferred"`:

| Provider  | Models                                                                                                                                                                                                                      |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| anthropic | `claude-fable-5`, `claude-opus-5-5`, `claude-opus-5`, `claude-sonnet-5`, `claude-mythos-5`, `claude-opus-4-8`                                                                                                               |
| deepseek  | `deepseek-v4-pro`, `deepseek-v4-flash`                                                                                                                                                                                      |
| google    | `gemini-4-argon`, `gemini-4-hydrogen`, `gemini-3-flash-preview`, `gemini-3.1-pro-preview`, `gemini-3.1-flash-lite`, `gemini-3.5-flash`, `gemini-3.5-flash-lite`, `gemini-3.6-flash`, `gemini-3.7-flash`, `gemini-3.8-flash` |
| kimi      | `k3`, `k3-256k`                                                                                                                                                                                                             |
| minimax   | `MiniMax-M3`                                                                                                                                                                                                                |
| moonshot  | `kimi-k3`                                                                                                                                                                                                                   |
| openai    | `gpt-5.6`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `gpt-5.5`, `gpt-5.5-pro`                                                                                                                                         |
| xiaomi    | `mimo-v2.6-pro`, `mimo-v2.6-flash`                                                                                                                                                                                          |
| zai       | `glm-5.4`, `glm-5.3`, `glm-5.2`, `glm-5.1`                                                                                                                                                                                  |

`claude-haiku-4-5` is `"capable"`: an explicit `true` agent or model setting
enables it, but `"auto"` does not. Everything else, including all
Ollama-served local models, keeps normal tool exposure under `"auto"`.

### Models shipped by more than one provider

Some models are reachable through more than one provider id, such as a
subscription endpoint next to an API endpoint, or a reseller. `"auto"` reads
the tier from whichever catalog served the run, so every catalog row for a
shared model states its tier explicitly once any sibling row does.

Rows match on the vendor's own model name, ignoring namespace and casing:
`novita/moonshotai/kimi-k3`, `deepinfra/zai-org/GLM-5.2`, and
`together/zai-org/GLM-5.2` group with the first-party rows automatically. Only
genuinely different names need the manifest's `upstreamModel` marker, as the
`kimi` catalog uses for `moonshot/kimi-k3`.

Reseller and aggregator catalogs (`baseten`, `deepinfra`, `github-copilot`,
`gmi`, `novita`, `nvidia`, `ollama-cloud`, `opencode`, `opencode-go`,
`qianfan`, `together`, `venice`, `volcengine-plan`) declare `"capable"` for
models that first-party catalogs flag `"preferred"`, because the evaluations
ran on first-party endpoints.

For OpenAI models, the flag matters only when the run uses the OpenClaw
embedded agent runtime. Default OpenAI routing uses the Codex harness, where
OpenClaw Code Mode does not apply; the flag never changes routing.

### Choosing when to enable

Code Mode can reduce token use by replacing repeated full tool schemas and
intermediate model turns with a compact catalog and one program. Results depend
on the model and workload; compare correctness and total token use (including
descendants) on representative tasks before forcing it broadly.

Use `"auto"` when agents switch between models. Use `true` on an exact model
entry after verifying an unflagged model works well. For open-weight or
uncached serving, where every prompt token is billed or recomputed, enable per
model (with `"auto"` or a model override) rather than globally.

## Activation

Code Mode is evaluated after the effective tool policy is known and before the
model request is assembled:

1. Resolve the agent, model, provider, sandbox, channel, sender, and run
   policy.
2. Build the effective tool list, including eligible plugin, MCP, and client
   tools.
3. Apply allow/deny policy.
4. Resolve activation using the [agent and model precedence](/tools/code-mode/quickstart#override-one-model).
   If it is `false`, or `"auto"` with a model that is not catalog-preferred,
   keep normal tool exposure.
5. If enabled and tools are active, keep required direct-only tools and
   register every catalog-eligible tool in the Code Mode catalog.
6. Replace the cataloged tools in the model-visible list with `exec` and
   `wait`.

Runs with no tools (raw model calls, `disableTools: true`, or an empty
`tools.allow` list) do not activate Code Mode even with
`tools.codeMode.enabled: true`. Code Mode and OpenClaw Tool Search are mutually
exclusive per run; when Code Mode activates, Tool Search does not.

The catalog is run-scoped and never includes tools from another agent,
session, sender, or run.
