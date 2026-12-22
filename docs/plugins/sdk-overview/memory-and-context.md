---
summary: "The exclusive context-engine and memory-capability slots and their embedding adapters"
title: "Plugin SDK memory and context slots"
sidebarTitle: "Memory and context slots"
read_when:
  - You are registering a context engine or a memory capability
  - You need the durable admitted-turn contract for context engines
  - You are exposing memory embedding or public-artifact adapters
  - You need to authorize provider memory by owner or conversation audience
  - You are implementing provider-owned pre-compaction persistence
  - You are combining several memory plugins behind one memory slot owner
---

The registrars that allow only one active implementation at a time, and the
memory adapter contracts that sit on top of them. Part of the
[Plugin SDK overview](/plugins/sdk-overview).

## Exclusive slots

| Method                                     | What it registers                                                                                                                                                                                                                                          |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api.registerContextEngine(id, factory)`   | Context engine (one active at a time). Use `info.acceptedHostParams` to restrict accepted host-added lifecycle fields, including optional `maintain()` cancellation; undeclared engines receive current host fields except opt-in compaction `onProgress`. |
| `api.registerMemoryCapability(capability)` | Unified memory capability                                                                                                                                                                                                                                  |

For durable admitted turns, a context engine must:

1. Declare `currentTurnFence: "before-current-turn-entry-v1"` and
   `turnAdvancementIdempotency: "atomic-idempotent-v1"` under
   `info.transcriptSemantics`.
2. Implement `commitTurn(...)` as an atomic write keyed by `advancementKey` that has
   no additional effect when repeated.

OpenClaw supplies only the accepted turn, from its user entry through its terminal
entry. Use `readSessionTranscriptVisibleMessageDelta(...)` from
`openclaw/plugin-sdk/context-engine-transcript-runtime` to bootstrap or rebuild earlier
history (see
[Context engine transcript cursor](/plugins/sdk-runtime/agent#context-engine-transcript-cursor)).
Without the full contract, OpenClaw uses the legacy context path for that turn and its
retries.

## Memory embedding adapters

`registerMemoryCapability` is the exclusive memory-plugin API. Embedding providers use
`api.registerEmbeddingProvider(...)` and `contracts.embeddingProviders`; there is no
separate memory-only registry.

| Capability field                     | Use                                                                                                                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `promptBuilder`                      | Recall instructions. Skipped for minimal prompts.                                                                                                                                      |
| `workspacePromptBuilder`             | Workspace guidance. Always included.                                                                                                                                                   |
| `runtime`                            | Host search support. Optional, for example when the plugin uses its own hooks.                                                                                                         |
| `runtime.authorizeSearchHits(...)`   | Required to return session-transcript hits; without it they are withheld. Receives the requesting agent, session key, and sandbox state. Return only hits the requester may see.       |
| `runtime.searchForCli(...)`          | Memory Core's handler for Gateway-routed CLI searches.                                                                                                                                 |
| `publicArtifacts.listArtifacts(...)` | Host-managed exports. Companion plugins read them with `listActiveMemoryPublicArtifacts(...)` from `openclaw/plugin-sdk/memory-host-core`, never from another plugin's private layout. |

In `authorizeSearchHits`, when the host sets `trustedAgentScope` (a host or operator
caller without a session), return that agent's own session hits only. When it passes
`conversationRecall`, admit only the hits that pass allows.

## Pre-compaction memory flush

Register a flush resolver on `MemoryPluginCapability` to supply the silent turn that
saves durable context before compaction. Timing comes from
`agents.defaults.compaction.memoryFlush` and the context window. When `enabled` is
`false`, the resolver is not called. Return `null` to skip a flush.

| Resolver                    | Returns                                                                                                                                                                                                  |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flushPlanResolver`         | A complete `MemoryFlushPlan` or `null`.                                                                                                                                                                  |
| `providerFlushPlanResolver` | A `MemoryFlushFilePlanDraft` or `MemoryFlushToolsPlan`. Used when both are registered. Omitted `softThresholdTokens`, `forceFlushTranscriptBytes`, and `reserveTokensFloor` come from the host's timing. |

Each plan has `prompt`, `systemPrompt`, and exactly one persistence arm. Flush turns use
the active session model and its fallback chain.

| Arm   | Plan fields                                                                                          | Flush tools and storage                                                                                                                              |
| ----- | ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| File  | `relativePath: string`                                                                               | `read` and an append-only `write` restricted to the target file. Requires writable workspace access.                                                 |
| Tools | `persistenceToolNames: readonly string[]` (non-empty), optional `lookupToolNames: readonly string[]` | `read` plus the declared tools, which the selected memory plugin must own. No target file or writable workspace. Lookup tools cannot persist memory. |

Only the selected slot owner may supply a tools-arm plan, through
`providerFlushPlanResolver`. Normal message, model, sandbox, allowlist, and authorization
policies still apply. The flush is skipped with a warning when:

- the plan comes from a plugin that does not own the slot;
- persistence and lookup names overlap;
- no declared persistence tool survives policy.

Losing only lookup tools logs a warning and the flush still runs. Compaction can continue
after a skipped flush.

### Audience and flush identity

A tools-arm flush runs in a detached internal session with the source turn's
[memory audience](#memory-audience) and sandbox state. Without a valid audience it is
skipped with a debug log. The turn has `senderIsOwner: false`, so authorize through the
supplied audience and its current-authority check.

`OpenClawPluginToolContext` then includes `memoryFlush: { flushId: string }`. Retries
within one compaction cycle share an ID; a later cycle, or a session reset, gets a new
one. Combine it with your mutation's identity to deduplicate retries. It grants no
authority.

### Completion evidence

A tools-arm flush succeeds only when a declared persistence tool completes without error,
or the final output is the silent token `NO_REPLY`. Otherwise it fails with the reason
`no persistence tool call succeeded`. A successful lookup does not count.

## Provider-neutral memory runtime

`providerRuntime` lets a record-based provider own the memory slot without imitating
workspace files. It supplies search, retrieval, and health through provider-scoped
references and declared capabilities. Your own tools, skills, and UI keep mutation,
organization, and maintenance. The file-shaped `MemoryPluginRuntime` contract still works.

Derive provider types from the public `MemoryPluginCapability`:

```ts
import type { MemoryPluginCapability } from "openclaw/plugin-sdk/memory-host-core";

type MemoryProviderRuntime = NonNullable<MemoryPluginCapability["providerRuntime"]>;
type MemoryProviderOpenResult = Awaited<ReturnType<MemoryProviderRuntime["open"]>>;
type MemoryProviderHandle = NonNullable<MemoryProviderOpenResult["provider"]>;

const providerRuntime: MemoryProviderRuntime = {
  async open({ agentId, context }) {
    // Reuse the plugin's service. Routing facts and record IDs do not grant access.
    const provider: MemoryProviderHandle = await service.openMemoryReader({ agentId, context });
    return { provider };
  },
};

api.registerMemoryCapability({ providerRuntime });
```

`service.openMemoryReader` is your own code. It returns a caller-bound
`MemoryProviderHandle`:

| Member                | Contract                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities`        | Required. See the next table. Optional `storeFields` (`field`, `required`, `description`, `values`) describe store parameters.                                                                                                                                                                                                                                               |
| `search(request)`     | Returns hits, each with a provider-scoped `reference` and `excerpt`, plus optional scores, citations, pagination, coverage, and warnings. Must honor `minScore`; may ignore `lexicalOnly`.                                                                                                                                                                                   |
| `get(request)`        | Resolves a reference with optional revision and read bounds. Returns `ok` or `not_found`. Denial and failure must not become empty success.                                                                                                                                                                                                                                  |
| `store(request)`      | Present exactly when `capabilities.store` is true. Accepts `text` (non-empty, up to 64 KiB) and optional `title` (64 KiB), `tags`, `origin`, `excerpt` (16 KiB), `kind`, `subject`, and `attribution` (1,000 characters each). Returns `{ status: "stored", reference }` or `{ status: "rejected", reason }`. Verify user quotes with `authority.resolveUserMessageExcerpt`. |
| `health()`            | Returns `ready`, `degraded`, or `unavailable` without revealing partition content. Must work for every authenticated caller, including purpose `status`.                                                                                                                                                                                                                     |
| `close()`             | Releases this caller's lease only.                                                                                                                                                                                                                                                                                                                                           |
| `candidates(request)` | Present exactly when `capabilities.candidates` is non-empty. Returns provider-owned project or trigger metadata for automatic injection.                                                                                                                                                                                                                                     |
| `refresh()`           | Optional provider-owned refresh. Not a repair or deletion API.                                                                                                                                                                                                                                                                                                               |

Capabilities are enforced before provider code runs:

| Capability        | Declaration                                                         | Rejected request                                                                             |
| ----------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Search sources    | non-empty `sources` array containing `"memory"` and/or `"sessions"` | `sources` contains an undeclared corpus                                                      |
| Pagination        | `pagination: boolean`                                               | `cursor` is present when pagination is false                                                 |
| Automatic recall  | `candidates` array containing `"trigger"` and/or `"project"`        | `candidates({ kind })` names an undeclared kind                                              |
| Project filtering | `projectFilter: boolean`                                            | non-empty `activeProjectKeys` is supplied when project filtering is false                    |
| Writes            | optional `store: boolean`                                           | `store()` on a status lease; a declaration without the method, or the reverse, fails at open |

The selected slot owner can also declare:

- `recallToolNames`: the agent tools Active Memory uses for deep recall. A valid Active
  Memory `toolsAllow` list takes precedence. For a native provider, trigger recall runs
  only when this is non-empty and the turn's tool policy allows every declared tool.
- A `/learn` contribution with `api.registerLearnContribution({ medium: "memory", ... })`;
  see [Infrastructure](/plugins/sdk-overview/infrastructure).

Authorized prompt hooks receive the root note's absolute path in `workspaceMemoryPath`
when the full note is in scope.

### Host consumers

| Host consumer                          | Provider runtime use                              | Native provider declaration                                                                                                                                                   |
| -------------------------------------- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway `memory.search` v2             | `search()`                                        | Requested `sources`; `pagination: true` for cursors                                                                                                                           |
| Gateway `memory.get` / `memory.status` | `get()` / `health()`                              | Required handle methods                                                                                                                                                       |
| Doctor and CLI status                  | `health()` with operator or host/status authority | Health must accept status callers                                                                                                                                             |
| Post-compaction refresh                | Optional `refresh()`                              | No capability flag; omission or denial is logged                                                                                                                              |
| Project recall                         | `candidates({ kind: "project" })`                 | `candidates: ["project"]` and `projectFilter: true` when project keys are supplied                                                                                            |
| Active Memory trigger recall           | Lexical `search()` plus trigger candidates        | `sources: ["memory"]`, `candidates: ["trigger"]`, non-empty `recallToolNames` the turn's tool policy allows in full, and `projectFilter: true` when project keys are supplied |
| Active Memory deep recall              | Agent tools                                       | Selected owner declares and registers `recallToolNames`                                                                                                                       |
| Voice fast context                     | `search()`                                        | Every configured source                                                                                                                                                       |
| Memory Wiki                            | `search()`                                        | Requested sources; protected transcript recall requires `"sessions"`                                                                                                          |

`MemoryCallerContext` carries `assertCurrent()`, an optional abort signal, and
`MemoryCallerAuthority`:

- `operator`: authenticated operator scopes and optional connection identity.
- `session`: the session key, optional session ID, sandbox state, and optional memory
  audience. Copy `conversationRecall` only from this trusted context, never from model input.
- `host`: a named host operation.

A host authority, or a session authority without an audience, grants no private or
conversation access. Apply visibility policy from the supplied authority and revalidate
before releasing data.

### Memory audience

OpenClaw resolves the audience from trusted turn facts and session lineage:

```ts
type MemoryAudience =
  | { kind: "owner-private"; agentId: string }
  | { kind: "conversation"; agentId: string; sessionKey: string; sessionId: string };
```

| Turn                                                            | Audience                                                                                                                          |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Direct turn from the trusted agent owner                        | `owner-private`                                                                                                                   |
| Direct turn from another sender; group, channel, or thread turn | `conversation` for the durable root session                                                                                       |
| Spawned child, same agent                                       | The root's audience, while every recorded parent still exists and was not recreated or reassigned                                 |
| Spawned child, another agent                                    | `owner-private` for its own agent, only if the spawn was owner-attributed and the root is the owner's direct chat; otherwise none |
| `openclaw agent exec`                                           | `owner-private`                                                                                                                   |
| Missing, malformed, cyclic, or stale lineage; unknown chat type | None                                                                                                                              |

The Gateway logs each denial as `memory_audience_denied` with the session key and reason.

Sessions need a durable chat type to get an audience. Operator-created root sessions record
`direct`. Sessions first created by the Gateway `agent` method, such as
`openclaw agent --session-id <id>` or a main session used only that way, have none and log
`root session <key> has no durable chat type`. To fix that:

- Create a standalone root with `sessions.create`, or send a message turn in the session,
  which records the chat type.
- Run `openclaw doctor --fix` for older dashboard chats grouped under their agent's main
  session. Dashboard roots created under another `dmScope` are left unchanged; create a new
  session instead.

Rules for providers:

- Never reconstruct an audience from session lookups, key patterns, record IDs, or cached
  fingerprints, and reject an audience for another agent. The host rejects audiences it did
  not create or that belong to another session.
- A captured audience becomes invalid when a session in its lineage is reset or reassigned, or
  when its run ends. A child spawned earlier still gets a new audience after a parent reset. Call `context.assertCurrent()` immediately before each effect; revocation
  does not abort `context.signal`.
- You may deny sandboxed callers even with a valid audience. Operator authority is not
  owner-private session authority.

### Compatibility and host integration

- Consumers prefer `providerRuntime`. Only its absence selects the legacy adapter; a failure
  or denial never retries against legacy storage.
- `MemoryPluginRuntime`, its manager types, and `getActiveMemorySearchManager` remain
  available, so existing plugins need no change. The legacy adapter supports memory and
  session search, with no pagination, project filtering, or candidates.
- References include `providerId`; another provider's reference is rejected. Do not
  substitute unrelated content for a stale reference.
- Gateway clients with `operator.read` can call `memory.search` with `version: 2`,
  `memory.get`, and `memory.status`. Omitting the version, or `version: 1`, returns the
  file-shaped response for legacy providers; a native provider returns an error asking for
  `version: 2`.
- Older hosts ignore `providerRuntime`. Plugins that require it must declare a compatible host
  version.

### Memory backends

One slot owner, such as a plugin that fuses results from several stores, can query other
memory plugins that load only as passive backends. It requests them in its manifest:

```json
{
  "id": "memory-fusion",
  "kind": "memory",
  "memoryBackends": true
}
```

While that plugin owns `plugins.slots.memory`, every other enabled memory plugin loads as a
backend. Set `plugins.entries.<id>.memoryBackend: false` to keep one out. If the owner does not
request backends, opt a plugin in:

```json5
{
  plugins: {
    slots: { memory: "memory-fusion" },
    entries: {
      "memory-fusion": { enabled: true },
      "memory-lancedb": { enabled: true, memoryBackend: true },
    },
  },
}
```

Otherwise a memory plugin that does not own the slot stays disabled.

A backend's `register()` runs with `api.registrationMode === "memory-backend"`. Only the
`providerRuntime` from `registerMemoryCapability` is kept; tools, hooks, services, CLI commands,
channels, and other contributions are ignored. Services never start, so open the store lazily.
Host consumers see only the slot owner.

<Warning>
Backend code runs in-process like any enabled plugin. The mode limits what it registers, not what
its code can do. Opt in only plugins you trust.
</Warning>

The slot owner gets backend access as `params.backends` on `providerRuntime.open(params)`, present
only when at least one backend loaded:

```ts
const providerRuntime: MemoryProviderRuntime = {
  async open(params) {
    const backends = await Promise.all(
      (params.backends?.list() ?? []).map(({ id }) => params.backends!.open(id)),
    );
    return { provider: createFusionHandle(params, backends) };
  },
};
```

- `backends.open(id)` uses the caller authority, agent, and purpose of that `open()` call.
- Translate backend references into references with your own `providerId`, and back.
- Backend leases close with the owner's lease. A retired backend's open leases fail on their next
  call.
- A backend may register `providerRuntime` or a legacy `runtime` (`adapter: "legacy"` on the opened
  result), so `memory-core` and `memory-lancedb` can be backends. Legacy backends are read-only.
- If a backend declares `store`, write through `backend.provider.store(...)`.
- When the caller has no [memory audience](#memory-audience), an audience-scoped backend returns no
  private or conversation memory. Report it with `warning` and `coverage: "partial"`.
- `memoryBackend` has no effect on the slot owner, when `plugins.slots.memory` is `"none"`, or on a
  non-memory plugin; config validation warns. `openclaw plugins enable <id>` selects the memory slot
  and does not set `memoryBackend`.

## Memory host event diagnostics

`readMemoryHostEventRecords` from `openclaw/plugin-sdk/memory-host-events` accepts an optional `type`
filter, applied before `limit`. For example, `type: "memory.recall.recorded"` with `limit: 1` returns
the latest recall event.

## Bundled Memory Core workers

`memory-core-host-engine-knn` and `memory-core-host-engine-indexing` are private facades for bundled
Memory Core workers, not third-party SDK entrypoints.

### Configured history import reader

`openMemoryHistoryReader` reads configured, agent-wide Memory Core history through
existing operator-memory admission. Call it within an admitted operator request or
run with its Gateway binding, and pass the destination agent and its host-issued,
owner-private destination-session `MemoryCallerContext`. Use `listSources()` for
source IDs, then `open(id)`.

Pages preserve provenance, timestamps, and source coordinates. Validate final
eligibility before publication, including exclusions and Forget. A completed read
returns its line count; an excluded source returns `null`, and unavailable or
incomplete reads reject. Propagate the reader's signal and always `close()`.
Closed, revoked, or changed sources reject further reads.

Owner callbacks can await model and publication work. Ordinary readers keep their
deadlines.
