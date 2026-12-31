---
summary: "Registering a context engine plugin that owns session ingest, assembly, and compaction"
read_when:
  - Adding a context engine plugin
  - You are replacing or extending the default context pipeline
  - You need to delegate compaction back to the runtime
title: "Context engines"
sidebarTitle: "Context engines"
---

Part of the [Plugin architecture internals](/plugins/architecture-internals) guide.

## Context engine plugins

Context engine plugins own session context orchestration for ingest, assembly,
and compaction. Register them from your plugin with
`api.registerContextEngine(id, factory)`, then select the active engine with
`plugins.slots.contextEngine`.

Use this when your plugin needs to replace or extend the default context
pipeline rather than just add memory search or hooks.

```ts
import { buildMemorySystemPromptAddition } from "openclaw/plugin-sdk/core";

export default function (api) {
  api.registerContextEngine("lossless-claw", (ctx) => ({
    info: {
      id: "lossless-claw",
      name: "Lossless Claw",
      ownsCompaction: true,
      acceptedHostParams: ["sessionKey"],
    },
    async ingest() {
      return { ingested: true };
    },
    async assemble({ messages, sessionKey, availableTools, citationsMode }) {
      return {
        messages,
        estimatedTokens: 0,
        systemPromptAddition: buildMemorySystemPromptAddition({
          availableTools: availableTools ?? new Set(),
          citationsMode,
          agentSessionKey: sessionKey,
        }),
      };
    },
    async compact() {
      return { ok: true, compacted: false };
    },
  }));
}
```

The factory `ctx` exposes optional `config`, `agentDir`, and `workspaceDir`
values for construction-time initialization.

Message inputs are writable, isolated copies. Editing them does not change the
host's transcript. Return the assembled messages from `assemble()` to use your edits
as model context.

Call `buildMemorySystemPromptAddition(...)` inside `assemble()`. It is synchronous.
Pass the supplied tool and citation context through unchanged.

`assemble()` may return `contextProjection` when the active harness has a persistent
backend thread. Return `{ mode: "thread_bootstrap", epoch }` to inject the assembled
context once and reuse it until the epoch changes. Change the epoch when the engine's
semantic context changes, such as after your own compaction pass. Omit the field to
project context on every turn.

Hosts may include tool calls and results in a thread-bootstrap projection.
Tool-result text is not secret-masked.

Engines that keep their own message store follow the host transcript with
`readSessionTranscriptVisibleMessageDelta(...)` from
`openclaw/plugin-sdk/context-engine-transcript-runtime`. See
[Context engine transcript cursor](/plugins/sdk-runtime/agent#context-engine-transcript-cursor)
for the cursor and reset rules.

If your engine does **not** own the compaction algorithm, keep `compact()`
implemented and delegate it explicitly:

```ts
import {
  buildMemorySystemPromptAddition,
  delegateCompactionToRuntime,
} from "openclaw/plugin-sdk/core";

// `commitAcceptedTurn` is your own helper, not part of the plugin SDK.
export default function (api) {
  api.registerContextEngine("my-memory-engine", (ctx) => ({
    info: {
      id: "my-memory-engine",
      name: "My Memory Engine",
      ownsCompaction: false,
      transcriptSemantics: {
        currentTurnFence: "before-current-turn-entry-v1",
        turnAdvancementIdempotency: "atomic-idempotent-v1",
      },
    },
    async ingest() {
      return { ingested: true };
    },
    async assemble({ messages, sessionKey, availableTools, citationsMode }) {
      return {
        messages,
        estimatedTokens: 0,
        systemPromptAddition: buildMemorySystemPromptAddition({
          availableTools: availableTools ?? new Set(),
          citationsMode,
          agentSessionKey: sessionKey,
        }),
      };
    },
    async compact(params) {
      return await delegateCompactionToRuntime(params);
    },
    async commitTurn({ advancementKey, messages }) {
      // Resolves to { status: "committed" }, or { status: "duplicate" } for a repeated key.
      return await commitAcceptedTurn({ advancementKey, messages });
    },
  }));
}
```

`commitTurn` must store the turn and key in one atomic write. If it or either
`transcriptSemantics` declaration is missing, durable turns use the `legacy` engine. See
[Durable turns](/concepts/context-engine#durable-turns) for the full contract.

### Recovery request boundary

During forced `compact()` calls with `reason: "budget"` or `reason: "overflow"`,
`runtimeContext.requestFromEntryId?: string` identifies the original admitted user
transcript entry for the active request. It does not identify the latest user-role
message, which may be an inter-session notification.

If you declare `info.acceptedHostParams`, include `"runtimeContext"` to receive this
hint. The host supplies it only when the admission matches the active agent,
session key, session ID, and transcript store, and the entry ID is nonblank. No
admission receipt or additional storage paths are exposed by this hint.

Before using the ID as a request boundary, check that it identifies a visible
user message in the transcript snapshot your plugin is compacting. The hint is
optional: it can be absent when there is no matching admission, including after a
session rotation. When compaction switches transcript targets, the hint is removed
before follow-up maintenance. Handle absence and a failed snapshot check
explicitly; neither provides a verified request boundary.

### Compaction progress

Plugin-owned `compact()` calls normally have one
`agents.defaults.compaction.timeoutSeconds` window to finish. To report progress,
explicitly include `"onProgress"` in `info.acceptedHostParams`:

```ts
const info = {
  id: "my-context-engine",
  name: "My Context Engine",
  ownsCompaction: true,
  acceptedHostParams: ["onProgress"],
};
```

The host then supplies `compact({ onProgress, abortSignal, ... })`. Call
`onProgress?.()` when useful work advances, such as after a streamed summary chunk.
Each call restarts the timeout window, up to a ceiling of 10 windows. Do not report
keepalives as progress.

Honor `abortSignal` and stop promptly when it aborts. Compaction always receives this
signal, even when `acceptedHostParams` omits it.

Without `"onProgress"`, your engine gets one timeout window.
`delegateCompactionToRuntime(params)` reports progress for you.
