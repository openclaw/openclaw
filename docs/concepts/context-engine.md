---
summary: "Context engine: pluggable context assembly, compaction, and subagent lifecycle"
read_when:
  - You want to understand how OpenClaw assembles model context
  - You are switching between the legacy engine and a plugin engine
  - You are building a context engine plugin
title: "Context engine"
sidebarTitle: "Context engine"
---

A **context engine** controls how OpenClaw builds model context for each run: which messages to include, how to summarize older history, and how to manage context across subagent boundaries.

OpenClaw ships with a built-in `legacy` engine and uses it by default. Install and select a plugin engine only when you want different assembly, compaction, or cross-session recall behavior.

## Quick start

<Steps>
  <Step title="Check which engine is active">
    ```bash
    openclaw doctor
    # or inspect config directly:
    cat ~/.openclaw/openclaw.json | jq '.plugins.slots.contextEngine'
    ```
  </Step>
  <Step title="Install a plugin engine">
    Context engine plugins are installed like any other OpenClaw plugin.

    <Tabs>
      <Tab title="From npm">
        ```bash
        openclaw plugins install @martian-engineering/lossless-claw
        ```
      </Tab>
      <Tab title="From a local path">
        ```bash
        openclaw plugins install -l ./my-context-engine
        ```
      </Tab>
    </Tabs>

  </Step>
  <Step title="Enable and select the engine">
    ```json5
    // openclaw.json
    {
      plugins: {
        slots: {
          contextEngine: "lossless-claw", // must match the plugin's registered engine id
        },
        entries: {
          "lossless-claw": {
            enabled: true,
            // Plugin-specific config goes here (see the plugin's docs)
          },
        },
      },
    }
    ```

    Restart the gateway after installing and configuring.

  </Step>
  <Step title="Switch back to legacy (optional)">
    Set `contextEngine` to `"legacy"` (or remove the key entirely - `"legacy"` is the default).
  </Step>
</Steps>

## How it works

The context engine takes part at four points:

1. **Ingest**: store or index each new session message.
2. **Assemble**: before each model run, return ordered messages that fit the token budget.
3. **Compact**: summarize older history when the context window is full or the user runs `/compact`.
4. **After turn**: save state, trigger background compaction, or update indexes.

Engines can also implement `maintain()` for [transcript maintenance](#maintenance).

For the bundled non-ACP Codex harness, OpenClaw adds the assembled context to Codex developer instructions and the current turn prompt. Codex still owns its native thread history and native compactor.

### Subagent lifecycle (optional)

<ParamField path="prepareSubagentSpawn" type="method">
  Prepare shared context state before a child run starts. Receives parent/child session keys, `contextMode` (`isolated` or `fork`), available transcript ids/files, and optional TTL. If it returns a rollback handle, OpenClaw calls it when the spawn fails later. Native spawns that request `lightContext` and resolve to `contextMode="isolated"` skip this hook.
</ParamField>
<ParamField path="onSubagentEnded" type="method">
  Clean up when a subagent session completes or is swept.
</ParamField>

### System prompt addition

`assemble()` can return a `systemPromptAddition` string, which OpenClaw prepends to the system prompt for the run. Use it for recall guidance, retrieval instructions, or context-aware hints.

Generic CLI backends such as `claude-cli` call `assemble()` after `bootstrap()` on every agent turn and send the addition with that turn's input. The CLI system prompt does not change, so the CLI's prompt cache stays valid.

## The legacy engine

The built-in `legacy` engine is used when `plugins.slots.contextEngine` is unset or `"legacy"`:

- **Ingest** and **After turn**: no-op.
- **Assemble**: pass-through to the runtime's sanitize, validate, and limit steps.
- **Compact**: the built-in summarization, which creates a single summary of older messages and keeps recent messages intact.

It does not register tools or provide a `systemPromptAddition`.

Disabling or denying the selected plugin, or disabling plugins globally, uses
`legacy` and keeps the slot preference, so re-enabling the plugin restores it. If
only that plugin is disabled or denied, has not registered since a cold start, and
has an engine ID that differs from its plugin ID, OpenClaw reports a missing engine
instead. See [Failure isolation](#failure-isolation).

## Plugin engines

Register a context engine with the plugin API:

```ts
import { buildMemorySystemPromptAddition } from "openclaw/plugin-sdk/core";

// `buildContext`, `countTokens`, and `commitAcceptedTurn` below are your own
// plugin's helpers to implement. They are not part of the plugin SDK.
// `buildMemorySystemPromptAddition` is real SDK surface, imported above.

export default function register(api) {
  api.registerContextEngine("my-engine", (ctx) => ({
    info: {
      id: "my-engine",
      name: "My Context Engine",
      ownsCompaction: true,
      acceptedHostParams: ["sessionKey", "runtimeContext"],
      transcriptSemantics: {
        currentTurnFence: "before-current-turn-entry-v1",
        turnAdvancementIdempotency: "atomic-idempotent-v1",
      },
    },

    async ingest({ sessionId, message }) {
      // Store the message in your data store
      return { ingested: true };
    },

    async assemble({
      sessionId,
      sessionKey,
      messages,
      tokenBudget,
      availableTools,
      citationsMode,
    }) {
      // Return messages that fit the budget
      return {
        messages: buildContext(messages, tokenBudget),
        estimatedTokens: countTokens(messages),
        systemPromptAddition: buildMemorySystemPromptAddition({
          availableTools: availableTools ?? new Set(),
          citationsMode,
          agentSessionKey: sessionKey,
        }),
      };
    },

    async compact({ sessionId, force }) {
      // Summarize older context
      return { ok: true, compacted: true };
    },

    async commitTurn({ advancementKey, messages }) {
      // Atomically store the accepted turn and advancementKey. Return
      // "duplicate" when that exact key was committed by an earlier retry.
      return await commitAcceptedTurn({
        advancementKey,
        messages,
      });
    },
  }));
}
```

The factory `ctx` includes optional `config`, `agentDir`, and `workspaceDir`. Pass
the tool, citation, agent, and session context to
`buildMemorySystemPromptAddition(...)` unchanged.

Then set `plugins.slots.contextEngine: "my-engine"` and
`plugins.entries.my-engine.enabled: true`, as in [Quick start](#quick-start).

### The ContextEngine interface

Required members:

| Member             | Kind     | Purpose                                                                            |
| ------------------ | -------- | ---------------------------------------------------------------------------------- |
| `info`             | Property | Engine id, name, version, accepted host parameters, and whether it owns compaction |
| `ingest(params)`   | Method   | Store a single message                                                             |
| `assemble(params)` | Method   | Build context for a model run (returns `AssembleResult`)                           |
| `compact(params)`  | Method   | Summarize/reduce context                                                           |

`info.acceptedHostParams` limits the host-added fields the engine receives. Keys
are `sessionKey`, `prompt`, `runtimeSettings`, `sessionTarget`, `runtimeContext`,
`budget`, `abortSignal`, and `onProgress`. Without this declaration, an engine
receives every field except `onProgress`. Declare an explicit list, including
`[]`, when the engine validates a narrower input shape. The abort signal for
compact operations is always passed; `abortSignal` here governs `maintain()`.

Declare `"onProgress"` to receive the optional `compact()` progress callback.
Reporting progress refreshes the no-progress window under the same overall
ceiling. See [Compaction progress](/plugins/architecture-internals/context-engines#compaction-progress).

Optional members:

| Member                         | Kind   | Purpose                                                                                                                            |
| ------------------------------ | ------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `bootstrap(params)`            | Method | Prepare engine state for a session, for example import history. Runs before every turn of a session that already has a transcript. |
| `maintain(params)`             | Method | Transcript maintenance after bootstrap, a successful turn, or compaction.                                                          |
| `commitTurn(params)`           | Method | Atomically store an accepted turn. See [Durable turns](#durable-turns).                                                            |
| `ingestBatch(params)`          | Method | Ingest all messages of a completed turn at once.                                                                                   |
| `afterTurn(params)`            | Method | Post-run lifecycle work (persist state, trigger background compaction).                                                            |
| `prepareSubagentSpawn(params)` | Method | Set up shared state for a child session before it starts.                                                                          |
| `onSubagentEnded(params)`      | Method | Clean up after a subagent ends.                                                                                                    |
| `dispose()`                    | Method | Release engine-instance resources when the owning operation ends, after any retained work finishes.                                |

`bootstrap()` is not a session-start hook. OpenClaw calls it while preparing each
turn, in the embedded runtime and in CLI backends, whenever the session already
has a transcript. Make repeated calls safe: keep one-time work behind a
per-session marker instead of resetting state in `bootstrap()`. To import
history, store the
[transcript cursor](/plugins/sdk-runtime/agent#context-engine-transcript-cursor)
as a watermark so each call reads only new entries.

Return asynchronous work from engine methods and `dispose()` so the host can wait
for it. Foreground disposal shares the agent cleanup deadline: 10 seconds by
default, adjustable with `OPENCLAW_AGENT_CLEANUP_TIMEOUT_MS`. A stalled cleanup logs
a warning and lets the completed reply return.

#### AssembleResult

<ParamField path="messages" type="Message[]" required>
  The ordered messages to send to the model.
</ParamField>
<ParamField path="estimatedTokens" type="number" required>
  The engine's estimate of total tokens in the assembled context. Used for compaction threshold decisions and diagnostics, not to decide whether to send a provider request.
</ParamField>
<ParamField path="systemPromptAddition" type="string">
  Prepended to the system prompt.
</ParamField>
<ParamField path="promptAuthority" type='"assembled" | "preassembly_may_overflow"'>
  Controls the history included in host token-pressure diagnostics. Defaults to
  `"assembled"`. Set `"preassembly_may_overflow"` when the assembled view can hide
  pressure in the underlying transcript; diagnostics then report the larger of the
  assembled and pre-assembly estimates. This does not change the model context or
  block a request that fits.
</ParamField>
<ParamField path="contextProjection" type="ContextEngineProjection">
  For hosts with persistent backend threads (for example Codex app-server). `mode: "thread_bootstrap"` with a stable `epoch` injects the assembled context once per epoch and reuses the backend thread until the epoch changes. Omit it for normal per-turn projection.
</ParamField>
<ParamField path="requestCompaction" type="boolean">
  Tool-loop assembly only. Asks the host to compact at the next settled tool boundary and continue the same turn. See [Tool-loop assembly](#tool-loop-assembly).
</ParamField>

#### CompactResult

When compaction changes the active session identity, `result.sessionTarget` (a
typed `ContextEngineSessionTarget`) identifies the successor session that the next
retry or turn must use. `result.sessionId` mirrors the successor id.

### Durable turns

For durable admitted turns, declare both transcript semantics:

- `currentTurnFence: "before-current-turn-entry-v1"`
- `turnAdvancementIdempotency: "atomic-idempotent-v1"`

and implement `commitTurn(...)` as one atomic write keyed by `advancementKey`.
Return `{ status: "committed" }` for the first write and `{ status: "duplicate" }`
when a retry presents a key that is already committed.

- `messages` contains only the range from the admitted user entry through the accepted terminal entry.
- The host calls `commitTurn` only for accepted successful turns. Failed or aborted turns do not advance engine state. Failed commits remain queued and are retried.
- To read the earlier transcript during bootstrap or rebuild, use `readSessionTranscriptVisibleMessageDelta(...)` from `openclaw/plugin-sdk/context-engine-transcript-runtime`. Pass `start: "reset-window"` to begin at the latest same-session reset. See [Context engine transcript cursor](/plugins/sdk-runtime/agent#context-engine-transcript-cursor).

Without the full declaration and method, OpenClaw uses the legacy context path for
the whole turn, including retries, and tries the configured engine again on the
next turn. The same happens when the admitted message is missing, rewritten, or
already crossed by a transcript cursor.

### Maintenance

The host offers `maintain()` after bootstrap, a successful turn, compaction, and an
acknowledged `commitTurn()`. Use `runtimeContext.rewriteTranscriptEntries()` for
safe transcript rewrites. `info.turnMaintenanceMode` sets how it runs:

- `"foreground"` (default): the reply completes only after maintenance settles.
- `"background"`: maintenance runs after the reply. A new turn in the same session cancels it through `maintain({ abortSignal })`, which also aborts requests made through `runtimeContext.llm`. The turn starts once the engine has settled, so honor the signal.

Maintenance is best effort. It is not guaranteed for every committed turn.

### Tool-loop assembly

`assemble()` also runs before every model request in a turn for durable admitted
turns, and for every engine with `info.ownsCompaction: true`.

By default, for admitted turns it receives the history before the current turn,
with a token budget that reserves space for pending messages. The host appends
those messages afterward. To fold tool output from the current turn as well, set
`info.activeTurnProjection: "tool-results"`:

- The engine then receives the history followed by the current turn, and the budget covers the whole returned view.
- Return the current turn last and in the same order. You may replace only the `content` of its tool results. Any other change is refused, and that request is sent unassembled with a warning.
- Fold each result once and return the same bytes afterward. Changing output that an earlier request carried rewrites the cached prompt prefix.

Engines that own compaction also receive these fields. If the engine declares
`info.acceptedHostParams`, it must list `runtimeContext` and `budget`.

| Field                        | Meaning                                                                                                                                                                                                                                                               |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtimeContext`             | The read-only context `afterTurn()` gets, including `llm.complete`, without `rewriteTranscriptEntries`. An `llm.complete` call here delays the next model request.                                                                                                    |
| `budget.contextWindowTokens` | The context window the host budgets this run with.                                                                                                                                                                                                                    |
| `budget.reserveTokens`       | The compaction reserve from the session settings.                                                                                                                                                                                                                     |
| `budget.promptTokens`        | The size of the next request before assembly. `source: "provider_context_usage"` is the provider-reported size of this model's last request (`measuredTokens`) plus an estimate of messages added since. `source: "transcript_estimate"` estimates the whole request. |
| `budget.compactionDeclined`  | A compaction this engine requested earlier in this run compacted nothing, so the host ignores `requestCompaction` for the rest of the run.                                                                                                                            |

For an engine that owns compaction, the host calls `compact()` during a turn only
for overflow recovery or when the engine returns `requestCompaction: true`. The host
then waits until every tool call has its result, calls
`compact({ force: true, reason: "budget" })`, and continues the same turn without
replaying tool calls. Return the flag on each assembly until `compact()` runs.
Pre-turn assembly ignores it.

- `tokenBudget` uses the host's estimate units and is scaled to the provider's measurements, so it can change between requests of one turn.
- Keep the output byte-stable between requests. Do not put `budget` numbers into the messages, or each request breaks the provider prompt cache.
- If tool-loop assembly throws, OpenClaw logs a warning and sends the unassembled history for that request.

### Runtime settings

Lifecycle hooks that run inside OpenClaw receive an optional, read-only
`runtimeSettings` object:

- `schemaVersion`: currently `1`
- `runtime`: OpenClaw host, runtime mode (`normal`, `fallback`, or
  `degraded`), and optional harness/runtime ids
- `contextEngineSelection`: selected context engine id and selection source
- `executionHost`: host id and label for the surface invoking the hook
- `model`: requested model, resolved model, provider, and optional model family
- `limits`: prompt token budget and max output tokens when known
- `diagnostics`: closed fallback and degraded reason codes when known

Unknown values are `null`; runtime mode and selection source are never null. Engines
that declare `info.acceptedHostParams` must include `runtimeSettings` to receive it.

### Host requirements

Declare host capabilities the engine needs in `info.hostRequirements`. OpenClaw
refuses to start the run, with a descriptive error, when the selected runtime
cannot satisfy them. Declare `assemble-before-prompt` when the engine must control
the actual model prompt through `assemble()`:

```ts
info: {
  id: "my-context-engine",
  name: "My Context Engine",
  hostRequirements: {
    "agent-run": {
      requiredCapabilities: ["assemble-before-prompt"],
      unsupportedMessage:
        "Use the native Codex or OpenClaw embedded runtime, or select the legacy context engine.",
    },
  },
}
```

Native Codex and OpenClaw embedded agent runs satisfy `assemble-before-prompt`.
Generic CLI backends do not: they use only `systemPromptAddition` and ignore the
assembled messages.

### Failure isolation

If a plugin engine is missing, fails contract validation, or throws from its factory
or a lifecycle method, OpenClaw logs the failed operation, quarantines the engine for
the current Gateway process, and uses `legacy`, so replies continue. Repair, update,
disable, or uninstall the plugin.

Subagent hook failures do not quarantine the engine. When `prepareSubagentSpawn`
throws, the subagent spawn fails with that error. When `onSubagentEnded` throws,
OpenClaw logs the failure and continues cleanup. Cancelled work and unmet
[host requirements](#host-requirements) also do not quarantine it.

### ownsCompaction

| Value            | Behavior                                                                                                                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `true`           | OpenClaw's built-in auto-compaction is off. The engine's `compact()` handles `/compact` and overflow recovery. The engine runs any proactive compaction itself, for example in `afterTurn()`. |
| `false` or unset | Built-in auto-compaction may still run during a prompt. The engine's `compact()` is still called for `/compact` and overflow recovery.                                                        |

With `true`, the embedded runtime still checks every provider request. A request
that exceeds the context window is not sent: overflow recovery calls `compact()`
once and retries.

<Warning>
`ownsCompaction: false` does **not** mean OpenClaw automatically falls back to the legacy engine's compaction path. A no-op `compact()` is unsafe for a non-owning engine because it disables `/compact` and overflow recovery.
</Warning>

Either implement your own algorithm and set `ownsCompaction: true`, or set `ownsCompaction: false` and have `compact()` call `delegateCompactionToRuntime(...)` from `openclaw/plugin-sdk/core` to use the built-in compaction.

### Compaction requests

Each `compact()` call describes why the host is asking and how far to go:

| Field               | Meaning                                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `reason`            | Why the host requested compaction, as listed below. Absent when the caller does not classify the request.          |
| `force`             | Compact even when context is below the engine's normal trigger threshold.                                          |
| `compactionTarget`  | `threshold` converges on the engine's compaction threshold; `budget` (default) only needs to fit the token budget. |
| `currentTokenCount` | The host's live prompt token count, when it has a fresh observation.                                               |

`reason` values:

- `manual`: an operator ran `/compact`. The host also sets `force: true` and `compactionTarget: "threshold"`.
- `preflight`: the next prompt cannot be submitted until context shrinks.
- `overflow`: the provider rejected a request for exceeding its context window.
- `budget`: context crossed the host's compaction budget.
- `timeout`: recovery after a model call timed out with large context.

When a compaction does nothing, return `compacted: false` with a `reason`, which `/compact` shows to the operator. Phrase known outcomes as `nothing to compact`, `already under target`, or `below threshold`, optionally followed by `: <details>`, so OpenClaw can classify them.

## Configuration reference

`plugins.slots.contextEngine` selects the active engine by its registered engine ID. The default is `"legacy"`. Only one registered engine is resolved for a given run or compaction operation. Other enabled `kind: "context-engine"` plugins can still load and register.

### Plugin and engine IDs

The slot selects the ID passed to `api.registerContextEngine()`, not necessarily
the plugin's manifest ID. A plugin with different IDs declares its engines in
`openclaw.plugin.json`:

```json
{
  "id": "vendor-plugin",
  "kind": "context-engine",
  "contextEngineIds": ["canonical-engine"],
  "configSchema": { "type": "object", "additionalProperties": false }
}
```

Enable `plugins.entries.vendor-plugin`, and select
`plugins.slots.contextEngine: "canonical-engine"`. Engine IDs are case-sensitive, and
registration must use a declared ID. Plugins that omit `contextEngineIds` must use
the same plugin ID and engine ID. Two plugins must not declare the same engine.

- **Install** selects a single declared engine automatically when the slot is unset, `legacy`, or still contains that plugin's old ID. It keeps an explicit custom engine or `none`. With multiple declared engines, it asks you to choose an ID.
- **Update** refreshes the declarations. If an update removes your selected engine, select another supported ID.
- **Uninstall** resets the slot to `legacy` when the removed plugin owned the selected engine. `plugins.slots.memory` resets the same way. For linked installs, a missing `plugins.load.paths` target fails config validation first; restore or correct that path.

Selecting an engine does not enable a plugin with a different ID. Enable that plugin
with `plugins.entries.<pluginId>.enabled: true` or list it in `plugins.allow`. Explicit
disablement and denylists win, and a nonempty allowlist must include the plugin.

If the slot still holds a plugin ID from an earlier release, the engine does not load
and every turn uses `legacy`. Run `openclaw doctor --fix` (updates run it for you) to
replace it with the plugin's single declared engine. When the owner is not
independently enabled or another eligible plugin declares the same engine, Doctor
keeps the selector and tells you which engine ID to set.

## Relationship to compaction and memory

- **Memory plugins** (`plugins.slots.memory`) provide search and retrieval; context engines control what the model sees. Engines that want the active memory prompt should use `buildMemorySystemPromptAddition(...)` from `openclaw/plugin-sdk/core`.
- **Session pruning** of old tool results in memory runs with any context engine.

## Tips

Use `openclaw doctor` to verify your engine is loading correctly. When you switch engines, existing sessions keep their history and the new engine takes over for future runs.

## Related

- [Compaction](/concepts/compaction)
- [Context](/concepts/context)
- [Honcho memory](/concepts/memory-honcho) - a memory plugin a context engine can draw on
- [Plugin Architecture](/plugins/architecture)
- [Plugin manifest](/plugins/manifest)
- [Plugins](/tools/plugin)
- [Session management deep dive](/reference/session-management-compaction)
- [System prompt](/concepts/system-prompt)
