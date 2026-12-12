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

Every time OpenClaw runs a model prompt, the context engine participates at four lifecycle points:

<AccordionGroup>
  <Accordion title="1. Ingest">
    Called when a new message is added to the session. The engine can store or index the message in its own data store.
  </Accordion>
  <Accordion title="2. Assemble">
    Called before each model run. The engine returns an ordered set of messages (and an optional `systemPromptAddition`) that fit within the token budget.
  </Accordion>
  <Accordion title="3. Compact">
    Called when the context window is full, or when the user runs `/compact`. The engine summarizes older history to free space.
  </Accordion>
  <Accordion title="4. After turn">
    Called after a run completes. The engine can persist state, trigger background compaction, or update indexes.
  </Accordion>
</AccordionGroup>

Engines can also implement an optional `maintain()` method for transcript maintenance (safe rewrites via `runtimeContext.rewriteTranscriptEntries()`) after bootstrap, a successful turn, or compaction. Set `info.turnMaintenanceMode: "background"` to run it as deferred work instead of blocking the reply.

When queued budget compaction accepts background maintenance, it keeps the prepared
runtime alive through maintenance, coalesced reruns, and engine disposal. Acceptance
does not mean cleanup has finished. Return asynchronous work from engine methods
and `dispose()` so the host can join it before releasing their resources.

A logical turn also retains its managed supplying registry through engine disposal.
When that registry copied a runtime engine from another inspection, its recorded
donor dependency can keep the engine usable after the donor inspection retires.
Retiring the supplying registry still refuses new logical turns; existing engine
work keeps its physical resources until cleanup finishes. Raw registrations keep
their caller-owned lifetime.

For the bundled non-ACP Codex harness, OpenClaw applies the same lifecycle by projecting assembled context into Codex developer instructions and the current turn prompt. Codex still owns its native thread history and native compactor.

### Subagent lifecycle (optional)

OpenClaw calls two optional subagent lifecycle hooks:

<ParamField path="prepareSubagentSpawn" type="method">
  Prepare shared context state before a child run starts. The hook receives parent/child session keys, `contextMode` (`isolated` or `fork`), available transcript ids/files, and optional TTL. If it returns a rollback handle, OpenClaw calls it when spawn fails after preparation succeeds. Native subagent spawns that request `lightContext` and resolve to `contextMode="isolated"` intentionally skip this hook so the child starts from the lightweight bootstrap context without context-engine-managed pre-spawn state.
</ParamField>
<ParamField path="onSubagentEnded" type="method">
  Clean up when a subagent session completes or is swept.
</ParamField>

### System prompt addition

The `assemble` method can return a `systemPromptAddition` string. OpenClaw prepends this to the system prompt for the run. This lets engines inject dynamic recall guidance, retrieval instructions, or context-aware hints without requiring static workspace files.

Generic CLI backends such as `claude-cli` call `assemble()` after `bootstrap()` on every agent turn and send the `systemPromptAddition` with that turn's input (for `claude-cli`, as turn context beside OpenClaw's runtime facts). The CLI system prompt stays byte-identical across turns, so a per-turn addition does not invalidate the CLI's prompt cache or restart a warm CLI process.

## The legacy engine

The built-in `legacy` engine preserves OpenClaw's original behavior:

- **Ingest**: no-op (the session manager handles message persistence directly).
- **Assemble**: pass-through (the existing sanitize → validate → limit pipeline in the runtime handles context assembly).
- **Compact**: delegates to the built-in summarization compaction, which creates a single summary of older messages and keeps recent messages intact.
- **After turn**: no-op.

The legacy engine does not register tools or provide a `systemPromptAddition`.

When no `plugins.slots.contextEngine` is set (or it's set to `"legacy"`), this engine is used automatically.

Disabling or denying the selected plugin preserves the slot preference but uses
`legacy` normally when the engine's registered owner identifies the plugin, or
when the engine ID matches the plugin ID. After a cold start with no registration,
a distinct engine ID does not identify its owning plugin: resolution still reports
the missing engine. Global plugin disablement uses `legacy` regardless of this
owner mapping. Re-enabling the plugin restores the retained selection when its
runtime registration is available. An enabled selection that is missing or fails
still follows the failure-isolation behavior below.

## Plugin engines

A plugin can register a context engine using the plugin API:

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

The factory `ctx` includes optional `config`, `agentDir`, and `workspaceDir`
values so plugins can initialize per-agent or per-workspace state before the
first lifecycle call. Before a non-legacy `assemble()` call, the host completes
registered async memory prompt preparation. The synchronous
`buildMemorySystemPromptAddition(...)` helper reads that immutable run snapshot;
pass the supplied tool, citation, agent, and session context through unchanged.

Then enable it in config:

```json5
{
  plugins: {
    slots: {
      contextEngine: "my-engine",
    },
    entries: {
      "my-engine": {
        enabled: true,
      },
    },
  },
}
```

### The ContextEngine interface

Required members:

| Member             | Kind     | Purpose                                                                            |
| ------------------ | -------- | ---------------------------------------------------------------------------------- |
| `info`             | Property | Engine id, name, version, accepted host parameters, and whether it owns compaction |
| `ingest(params)`   | Method   | Store a single message                                                             |
| `assemble(params)` | Method   | Build context for a model run (returns `AssembleResult`)                           |
| `compact(params)`  | Method   | Summarize/reduce context                                                           |

Set `info.acceptedHostParams` to restrict the host-added lifecycle fields the
engine receives. Current keys are `sessionKey`, `prompt`, `runtimeSettings`,
`sessionTarget`, `runtimeContext`, `budget`, `abortSignal`, and `onProgress`. OpenClaw
intersects the declaration with the fields available for each lifecycle method,
so undeclared or unknown keys are never injected. `abortSignal` governs optional
cooperative cancellation for `maintain()`; the existing compact-operation abort
signal is always preserved. Engines without this declaration receive every
current host field except `onProgress`; declare an explicit list, including `[]`,
when the engine validates a narrower input shape.

Compaction progress is opt-in: explicitly include `"onProgress"` to receive the
optional `compact()` callback. Report useful progress to refresh the existing
no-progress window, under the same finite overall ceiling. Engines that omit the
declaration or exclude `"onProgress"` keep the one-window contract for their own
compaction work. See [Compaction progress](/plugins/architecture-internals/context-engines#compaction-progress).

For durable admitted turns, declare both transcript semantics:

- `currentTurnFence: "before-current-turn-entry-v1"`
- `turnAdvancementIdempotency: "atomic-idempotent-v1"`

and implement `commitTurn(...)` as one atomic write keyed by
`advancementKey` that has no additional effect when repeated. Return `{ status: "committed" }` for the first write and
`{ status: "duplicate" }` when a host retry presents an already-committed key.
The `messages` payload contains only the inclusive range from the admitted user
entry through the accepted terminal entry. Engines that need the earlier
transcript during bootstrap or rebuild should read it through the transcript
cursor API, `readSessionTranscriptVisibleMessageDelta(...)` from
`openclaw/plugin-sdk/context-engine-transcript-runtime`. Pass
`start: "reset-window"` so a fresh drain begins at the latest same-session reset
instead of importing pre-reset history; see
[Context engine transcript cursor](/plugins/sdk-runtime/agent#context-engine-transcript-cursor).
Pre-turn transcript reads during bootstrap, maintenance, assembly, and retries
then see the exact transcript prefix before the admitted user message. The host
calls `commitTurn` only for the accepted successful turn; failed or aborted
turns do not advance context-engine state.

Confirming which running turn consumed a steered message preserves that turn's
admission. Only its private steering correlation changes: live transcript updates
publish the correction, but delta cursors do not replay it. Content, provenance,
branch changes, and transcript replacement still invalidate old admissions.

The logical-turn owner removes unaccepted admissions when the run ends, including
when it exits before reporting a terminal transcript boundary. Recovery after a
Gateway interruption also removes admissions without host acceptance and logs
the skipped advancement; it never infers success from later transcript entries.
Accepted work remains queued until the engine acknowledges it. No migration or
configuration change is required for existing outbox rows.

After accepted-turn finalization acknowledges `committed` or `duplicate`, the host
also offers `maintain()` through the same maintenance scheduler. Engines declaring
`turnMaintenanceMode: "background"` run deferred maintenance. Background work
retains the logical turn's engine and supplying resources until it settles, without
making reply completion wait for maintenance. A new turn in the same session
cancels background maintenance through `maintain({ abortSignal })`, which also
aborts host LLM requests made through `runtimeContext.llm`; the turn starts once
the engine has settled and been disposed. Engines declaring `"foreground"` or
omitting the mode run maintenance inline: accepted-turn finalization and reply
completion wait for it to settle. Inline maintenance receives the committed
session target, provider/model/token budget, LLM capability, and transcript rewrite
capability, without background compaction permission. Transcript rewrites reopen
the durable target rather than requiring a live session manager.
Failed commits remain queued and do
not trigger this handoff. Pre-run outbox recovery reconciles ingestion before
bootstrap and assembly; it does not start concurrent background maintenance.
Maintenance is best effort, not a crash-durable job for every committed turn, and
one invocation does not guarantee that an engine drains all pending compaction.

For these admitted turns, embedded tool-loop `assemble()` receives the history
before the current turn, with a token budget that reserves space for pending user
and tool messages. The host appends those pending messages to the assembled history before
the next model request, so they remain visible without entering the engine's store.

To fold tool output from the current turn as well, set
`info.activeTurnProjection: "tool-results"`. Tool-loop `assemble()` then receives
the history followed by the current turn: the admitted user message and every
assistant, tool, and runtime-context message since. Return the current turn last and
in the same order. You may replace the `content` of its tool results, for example
with a short digest. Any other change to the current turn is refused, and that request
is sent unassembled with a warning. The current turn still enters the engine's store
only through `commitTurn()`. The token budget then covers the whole returned view.
Replacing tool output that an earlier request already carried rewrites the cached
prompt prefix, so fold each result once and return the same bytes afterwards.

Engines that own compaction (`info.ownsCompaction: true`) get the tool-loop
`assemble()` call, admitted or not. It also receives (engines that declare
`info.acceptedHostParams` must list `runtimeContext` and `budget`):

- `runtimeContext`: the same read-only context `afterTurn()` gets (session target,
  token budget, prompt-cache telemetry, `llm.complete`). It has no
  `rewriteTranscriptEntries`; transcript rewrites stay in `maintain()`. An
  `llm.complete` call here delays the next model request, so keep it rare.
- `budget`: the size of the next request, as the host measures it. The host
  does not start any compaction from these numbers for an engine that owns
  compaction; they are for the engine's own decisions:
  - `contextWindowTokens`: the context window the host budgets this run with.
  - `reserveTokens`: the compaction reserve from the session settings.
  - `promptTokens`: the size of the next request before assembly. With
    `source: "provider_context_usage"` it is the provider-reported size of the
    last request of this model (`measuredTokens`: input including cached tokens,
    plus output) plus an estimate of the messages added since. With
    `source: "transcript_estimate"` no measurement exists yet and the whole
    request is estimated. Both assume the engine keeps the history it returned
    for the previous request.
  - `compactionDeclined`: a compaction this engine requested earlier in this run
    compacted nothing, so the host ignores `requestCompaction` for the rest of
    the run.

For an engine that owns compaction, the host calls `compact()` during a turn
only for overflow recovery or when the engine asks. To ask, return
`requestCompaction: true` from a tool-loop `assemble()`, for example after a
plugin tool such as `context_compact` records the model's request in engine
state. The host waits for the next settled tool boundary (every tool call has
its result, no tool is still running or waiting for approval), calls
`compact({ force: true, reason: "budget" })` before it sends the next request,
and continues the same turn from the transcript; tool calls are not replayed.
Return the flag on each assembly until `compact()` runs. A request the provider
rejects as too large still goes to overflow recovery. Pre-turn assembly ignores
this field. Engines that do not own compaction keep the host's automatic
checkpoint at the request boundary and do not get this call.

The tool-loop `tokenBudget` is in the host's estimate units. Once the provider has
measured the view the host sent last, the budget is scaled by the ratio of that
measurement to the host's estimate of the same view (never below 1), so an engine
that fills the budget stays inside the prompt budget on providers that tokenize
denser than the estimate. The budget can therefore change between requests of one
turn.

Tool-loop assembly runs before every model request in the turn. Keep its output
byte-stable between requests: do not render `budget` numbers into the assembled
messages, or each request breaks the provider prompt cache. If tool-loop assembly
throws, OpenClaw logs a warning with the engine id and sends the unassembled
history for that request; the turn continues.

Without the full declaration and method, OpenClaw uses the legacy context path
for the whole logical turn, including retries. The configured context-engine
slot is not changed, and OpenClaw tries the configured engine again on the next
logical turn. The same turn-local degradation applies if a declared fence
cannot be honored because its exact admitted message is missing, rewritten, or
already crossed by a transcript cursor.

`assemble` returns an `AssembleResult` with:

<ParamField path="messages" type="Message[]" required>
  The ordered messages to send to the model.
</ParamField>
<ParamField path="estimatedTokens" type="number" required>
  The engine's estimate of total tokens in the assembled context. OpenClaw uses this for compaction threshold decisions and diagnostic reporting, but not to decide whether to send a provider request.
</ParamField>
<ParamField path="systemPromptAddition" type="string">
  Prepended to the system prompt.
</ParamField>
<ParamField path="promptAuthority" type='"assembled" | "preassembly_may_overflow"'>
  Controls the history included in host token-pressure diagnostics. Defaults to
  `"assembled"`. Set `"preassembly_may_overflow"` when the assembled view can hide
  pressure in the underlying transcript; diagnostics then report the maximum of
  the host's assembled and pre-assembly (unwindowed) history estimates. That
  diagnostic maximum does not block a fitting outgoing request. The returned
  messages remain the model context, and this field does not disable host
  request admission checks for engines that own compaction.
</ParamField>
<ParamField path="contextProjection" type="ContextEngineProjection">
  Optional projection lifecycle for hosts with persistent backend threads (for example Codex app-server). `mode: "thread_bootstrap"` with a stable `epoch` asks the host to inject the assembled context once per epoch and reuse the backend thread until the epoch changes, instead of re-projecting every turn. Omit this field for normal per-turn projection.
</ParamField>
<ParamField path="requestCompaction" type="boolean">
  Tool-loop assembly only. Asks the host to compact at the next settled tool boundary and continue the same turn. See the tool-loop section above.
</ParamField>

`compact` returns a `CompactResult`. When compaction changes the active session
identity, `result.sessionTarget` (a typed `ContextEngineSessionTarget` carrying
the session identity and store scope) identifies the successor session that the
next retry or turn must use; `result.sessionId` mirrors the successor id.

Optional members:

| Member                         | Kind   | Purpose                                                                                                                                      |
| ------------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `bootstrap(params)`            | Method | Initialize engine state for a session. Called once when the engine first sees a session (e.g., import history).                              |
| `maintain(params)`             | Method | Transcript maintenance after bootstrap, a successful turn, or compaction. Use `runtimeContext.rewriteTranscriptEntries()` for safe rewrites. |
| `ingestBatch(params)`          | Method | Ingest a completed turn as a batch. Called after a run completes, with all messages from that turn at once.                                  |
| `afterTurn(params)`            | Method | Post-run lifecycle work (persist state, trigger background compaction).                                                                      |
| `prepareSubagentSpawn(params)` | Method | Set up shared state for a child session before it starts.                                                                                    |
| `onSubagentEnded(params)`      | Method | Clean up after a subagent ends.                                                                                                              |
| `dispose()`                    | Method | Release engine-instance resources when the owning operation ends, after any retained work finishes.                                          |

The host also disposes instances resolved for standalone compaction, Doctor
inspection, and subagent lifecycle hooks. A queued subagent spawn keeps its
instance until dispatch succeeds or preparation is rolled back; returning a
queued acceptance does not end that lifetime. Timed-out compaction keeps its
instance until the underlying plugin work settles.
Gateway shutdown cancels queued child execution and releases its process-local
instances. It does not adopt queued child tasks after restart. Preparation cleanup
remains with its lifecycle owner; explicit cancellation rolls back preparation.

Foreground engine disposal shares the agent cleanup deadline: 10 seconds by
default, adjustable with `OPENCLAW_AGENT_CLEANUP_TIMEOUT_MS`. A stalled cleanup
logs a warning and lets the completed reply return; it does not cancel the
plugin's pending disposal. Cleanup failures and timeouts retain the existing
one-shot CLI cleanup-failure outcome; they do not certify resource closure.

### Runtime settings

Lifecycle hooks that run inside OpenClaw receive an optional
`runtimeSettings` object. It is a versioned, read-only internal
producer/consumer API surface: OpenClaw produces it for the selected context
engine, and the context engine consumes it inside lifecycle hooks. It is not
rendered directly to users and does not create a dedicated reporting surface.

- `schemaVersion`: currently `1`
- `runtime`: OpenClaw host, runtime mode (`normal`, `fallback`, or
  `degraded`), and optional harness/runtime ids
- `contextEngineSelection`: selected context engine id and selection source
- `executionHost`: host id and label for the surface invoking the hook
- `model`: requested model, resolved model, provider, and optional model family
- `limits`: prompt token budget and max output tokens when known
- `diagnostics`: closed fallback and degraded reason codes when known

Fields that can be unknown are represented as `null`; discriminator fields such
as runtime mode and selection source remain non-nullable. Engines that restrict
host parameters and accept `runtimeSettings` must include it in
`info.acceptedHostParams`.

### Host requirements

Context engines can declare host capability requirements on `info.hostRequirements`.
OpenClaw checks these requirements before starting the operation and stops
with a descriptive error when the selected runtime cannot satisfy them.

For agent runs, declare `assemble-before-prompt` when the engine must control the
actual model prompt through `assemble()`:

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
Generic CLI backends do not: the CLI's native session owns its history, so they
use only `systemPromptAddition` and ignore the assembled messages. Engines that
require the capability are rejected before the CLI process starts.

Engines that coordinate durable turn capture with an `agent_end` hook can require
`agent-end-context-engine-turn-v1` for `agent-run`. The OpenClaw embedded runner
provides this capability. `ctx.contextEngineTurn` is present on `agent_end` exactly
when that attempt is the host's durable-advancement candidate: the attempt is not a
prompt error, abort, or yield abort; its engine supports durable advancement (a
degraded lease runs the legacy engine, so the field is absent); and the turn has an
admission receipt and a terminal transcript anchor. The value is
`{ logicalTurnId, enginePluginId? }`, with `enginePluginId` set for a plugin-owned
engine. Failed, aborted, and yield-aborted attempts, and degraded leases, carry no
field, so fallback capture in `agent_end` stays responsible for them. When a run
retries after a failed attempt, only the attempt that reaches the candidate gets
the field. The field means candidate, not acceptance: a candidate can still be
declined by the outer runner (for example an error, timeout, yielded result or
exhausted fallback), and its unaccepted intent is then discarded without calling
`commitTurn`. The field therefore does not by itself move capture responsibility.
It gives a plugin that owns both paths the identity to reconcile them: record the
`agent_end` capture under `logicalTurnId`, let `commitTurn` for the same
`logicalTurnId` supersede it, and deliver the capture when no commit for that id
arrives. After acceptance, the outbox recovers unpublished turns, so a commit can
arrive after a later run starts. Native Codex and generic CLI hosts do not
advertise this capability. It is separate from `ownsCompaction` and does not require
another capability-negotiation API.

### Failure isolation

OpenClaw isolates the selected plugin engine from the core reply path. If a
non-legacy engine is missing, fails contract validation, throws during factory
creation, or throws from a lifecycle method, OpenClaw quarantines that engine
for the current Gateway process and downgrades context-engine work to the
built-in `legacy` engine. The error is logged with the failed operation so the
operator can repair, update, or disable the plugin without the agent going
silent.

Subagent hook failures do not quarantine the engine. When
`prepareSubagentSpawn` throws, the subagent spawn fails with that error. When
`onSubagentEnded` throws, OpenClaw logs the failure and continues subagent
cleanup. Later turns and hooks keep using the selected engine.

Host admission and resource-ownership failures before factory entry propagate
without quarantining the engine. Factory rejections caused by cancellation of
the caller's work also propagate without quarantine or fallback. Completion
cleanup owns an independent async lifetime, so a closed caller scope does not
prevent its factory from running.

Host requirement failures are different: when an engine declares that a runtime
lacks a required capability, OpenClaw refuses to start the run. That
protects engines that would corrupt state if they ran in an unsupported host.

### ownsCompaction

`ownsCompaction` controls whether OpenClaw runtime's built-in in-attempt auto-compaction stays enabled for the run:

<AccordionGroup>
  <Accordion title="ownsCompaction: true">
    The engine owns compaction behavior. OpenClaw disables the runtime's built-in auto-compaction, and the engine's `compact()` implementation is responsible for `/compact`, overflow recovery compaction, and any proactive compaction it wants to do in `afterTurn()`.

    The embedded runtime still checks every outgoing provider request, including
    the first, before sending it. When a request extends a matching measured
    prefix from the current run, the host anchors its estimate to that provider
    usage and counts the appended content. Otherwise, it estimates the actual system
    prompt, messages, and tools afresh. A request whose assembled view exceeds the
    context window is not sent: it fails as a context overflow, and overflow
    recovery calls the engine's `compact()` once and retries. Pressure inside the
    compaction reserve is left to the engine, and a view that fits the window but
    not the provider's output reservation reaches overflow recovery through the
    provider's rejection. The engine's `estimatedTokens` does not control
    this decision.

  </Accordion>
  <Accordion title="ownsCompaction: false or unset">
    OpenClaw runtime's built-in auto-compaction may still run during prompt execution, but the active engine's `compact()` method is still called for `/compact` and overflow recovery.
  </Accordion>
</AccordionGroup>

<Warning>
`ownsCompaction: false` does **not** mean OpenClaw automatically falls back to the legacy engine's compaction path.
</Warning>

That means there are two valid plugin patterns:

<Tabs>
  <Tab title="Owning mode">
    Implement your own compaction algorithm and set `ownsCompaction: true`.
  </Tab>
  <Tab title="Delegating mode">
    Set `ownsCompaction: false` and have `compact()` call `delegateCompactionToRuntime(...)` from `openclaw/plugin-sdk/core` to use OpenClaw's built-in compaction behavior.
  </Tab>
</Tabs>

A no-op `compact()` is unsafe for an active non-owning engine because it disables the normal `/compact` and overflow-recovery compaction path for that engine slot.

### Compaction requests

Each `compact()` call describes why the host is asking and how far to go:

| Field               | Meaning                                                                                                                                             |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reason`            | Why the host requested compaction: `manual`, `preflight`, `overflow`, `budget`, or `timeout`. Absent when the caller does not classify the request. |
| `force`             | Compact even when context is below the engine's normal trigger threshold.                                                                           |
| `compactionTarget`  | `threshold` converges on the engine's compaction threshold; `budget` (default) only needs to fit the token budget.                                  |
| `currentTokenCount` | The host's live prompt token count, when it has a fresh observation.                                                                                |

`reason` values:

- `manual`: an operator ran `/compact`. The host also sets `force: true` and `compactionTarget: "threshold"`.
- `preflight`: the next prompt cannot be submitted until context shrinks.
- `overflow`: the provider rejected a request for exceeding its context window.
- `budget`: context crossed the host's compaction budget.
- `timeout`: recovery after a model call timed out with large context.

When a compaction does nothing, return `compacted: false` with a `reason` that says why. `/compact` shows that reason to the operator. Phrase known outcomes as `nothing to compact`, `already under target`, or `below threshold`, optionally followed by `: <details>`, so OpenClaw can classify the outcome and still show your details.

## Configuration reference

### Plugin and engine IDs

The slot selects the ID passed to `api.registerContextEngine()`, not necessarily
the plugin's manifest ID. A plugin with different IDs declares its engines in
`openclaw.plugin.json` so OpenClaw can identify the owner before executing it:

```json
{
  "id": "vendor-plugin",
  "kind": "context-engine",
  "contextEngineIds": ["canonical-engine"],
  "configSchema": { "type": "object", "additionalProperties": false }
}
```

Enable `plugins.entries.vendor-plugin`, and select
`plugins.slots.contextEngine: "canonical-engine"`. Engine IDs are case-sensitive.
Registration must use one of the declared IDs. Two plugins declaring the same
engine do not establish an unambiguous startup owner.

Installation automatically selects a single declared engine when the slot is
unset, `legacy`, or still contains that plugin's old ID. It preserves an explicit
custom engine or `none`. With multiple declared engines, installation leaves the
selection unchanged and asks you to choose an ID explicitly; declaration order
does not select a default. Existing plugins that omit `contextEngineIds` retain
the equal-plugin-ID/engine-ID convention. Declare IDs before relying on divergent
IDs for automatic activation.

Earlier releases stored the plugin ID as the selector when installing such a
plugin, so its engine never loaded and every turn used `legacy`. Run
`openclaw doctor --fix` (updates run it for you) to replace that selector with
the plugin's single declared engine. Doctor changes it only when that owner is
independently enabled and no other eligible plugin declares the same engine;
otherwise it keeps the selector and tells you which engine ID to set.

The install record retains declared ownership, allowing uninstall to reset the
selected engine even if the plugin files are missing or cannot load. Updating a
plugin refreshes these declarations. If an update removes your explicitly selected
engine, select another supported ID. A differently named owner must be independently
enabled or allowlisted; its declaration alone does not authorize loading. Explicit
disablement and denylists still win, and a nonempty allowlist must include that
owner. An undeclared equal-ID plugin retains slot-based activation when no
manifest declares the selected engine ID. If matching declarations exist but none
of their owners is eligible, legacy fallback requires independent enablement via
`plugins.entries.<pluginId>.enabled: true` or inclusion in `plugins.allow`; the
slot alone does not authorize a same-named plugin.

For linked installations, a missing `plugins.load.paths` target still fails CLI
config validation before uninstall can run; restore or correct that path first.

```json5
{
  plugins: {
    slots: {
      // Select the active context engine. Default: "legacy".
      // Set to a registered engine ID to use a plugin engine.
      contextEngine: "legacy",
    },
  },
}
```

<Note>
The slot is exclusive at run time - only one registered context engine is resolved for a given run or compaction operation. Other enabled `kind: "context-engine"` plugins can still load and run their registration code; `plugins.slots.contextEngine` only selects which registered engine id OpenClaw resolves when it needs a context engine.
</Note>

<Note>
**Plugin uninstall:** when you uninstall the plugin currently selected as `plugins.slots.contextEngine`, OpenClaw resets the slot back to the default (`legacy`). The same reset behavior applies to `plugins.slots.memory`. No manual config edit is required.
</Note>

## Relationship to compaction and memory

<AccordionGroup>
  <Accordion title="Compaction">
    Compaction is one responsibility of the context engine. The legacy engine delegates to OpenClaw's built-in summarization. Plugin engines can implement any compaction strategy (DAG summaries, vector retrieval, etc.).
  </Accordion>
  <Accordion title="Memory plugins">
    Memory plugins (`plugins.slots.memory`) are separate from context engines. Memory plugins provide search/retrieval; context engines control what the model sees. They can work together - a context engine might use memory plugin data during assembly. Plugin engines that want the active memory prompt path should use `buildMemorySystemPromptAddition(...)` from `openclaw/plugin-sdk/core`, which converts the host-prepared memory prompt sections into a ready-to-prepend `systemPromptAddition` without exposing memory-plugin layout.
  </Accordion>
  <Accordion title="Session pruning">
    Trimming old tool results in-memory still runs regardless of which context engine is active.
  </Accordion>
</AccordionGroup>

## Tips

- Use `openclaw doctor` to verify your engine is loading correctly.
- If switching engines, existing sessions continue with their current history. The new engine takes over for future runs.
- Engine errors are logged and the selected plugin engine is quarantined for the current Gateway process. OpenClaw falls back to `legacy` for user turns so replies can continue, but you should still repair, update, disable, or uninstall the broken plugin.
- For development, use `openclaw plugins install -l ./my-engine` to link a local plugin directory without copying.

## Related

- [Compaction](/concepts/compaction) - summarizing long conversations
- [Context](/concepts/context) - how context is built for agent turns
- [Honcho memory](/concepts/memory-honcho) - a memory plugin a context engine can draw on
- [Plugin Architecture](/plugins/architecture) - registering context engine plugins
- [Plugin manifest](/plugins/manifest) - plugin manifest fields
- [Plugins](/tools/plugin) - plugin overview
- [Session management deep dive](/reference/session-management-compaction) - the session store, transcript events, and auto-compaction internals
- [System prompt](/concepts/system-prompt) - what OpenClaw assembles into the system prompt for every agent run, and the layers it renders from
