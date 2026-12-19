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

To participate in durable admitted turns, context engines must declare
`currentTurnFence: "before-current-turn-entry-v1"` and
`turnAdvancementIdempotency: "atomic-idempotent-v1"` under
`info.transcriptSemantics`, then implement `commitTurn(...)` as an atomic
write keyed by `advancementKey` that has no additional effect when repeated. OpenClaw supplies only the inclusive
accepted turn, from its admitted user entry through its terminal entry; use the
`readSessionTranscriptVisibleMessageDelta(...)` cursor API from
`openclaw/plugin-sdk/context-engine-transcript-runtime` to bootstrap or rebuild
earlier history (see
[Context engine transcript cursor](/plugins/sdk-runtime/agent#context-engine-transcript-cursor)). Without the full contract, OpenClaw uses the legacy
context path for the whole logical turn and its retries, leaves the configured
engine unchanged, and tries that engine again on the next logical turn.

## Memory embedding adapters

- `registerMemoryCapability` is the exclusive memory-plugin API.
- Use `promptBuilder` for recall instructions and `workspacePromptBuilder` for
  workspace guidance. The embedded prompt builder skips recall preparation
  for minimal prompts but still includes the selected plugin's workspace
  guidance. A custom context engine can handle recall separately.
- A selected memory plugin may omit `capability.runtime`, including when it
  handles memory through its own hooks. The Memory settings page reports absent
  host search support neutrally; this does not assess other memory integrations.
  Plugin loading and search-runtime failures remain errors.
- `registerMemoryCapability` may also expose `publicArtifacts.listArtifacts(...)`
  for host-managed exports. Companion plugins that enumerate those declared
  artifacts still use `listActiveMemoryPublicArtifacts(...)` from the retained
  `openclaw/plugin-sdk/memory-host-core` facade until a focused public consumer
  API exists; they must not reach into another plugin's private layout.
- A memory runtime that can return session-transcript hits should implement
  `runtime.authorizeSearchHits(...)`. The host calls this hook before raw search
  hits reach caller-visible surfaces and supplies the requesting agent, session
  key, and sandbox state. Return only hits the requester may observe. For a host
  or operator caller without a session, the host sets `trustedAgentScope`;
  return that agent's own session hits and no other agent's. When a session
  caller carries a host-granted conversation recall pass, the host forwards it
  as `conversationRecall`; admit only the hits that pass allows. If the hook
  is absent, OpenClaw withholds session-source hits while
  retaining ordinary memory hits. Keep transcript identity and visibility
  policy in the owning memory plugin; callers must not infer authorization from
  paths or duplicate plugin-specific rules.
- Embedding providers use `api.registerEmbeddingProvider(...)` and
  `contracts.embeddingProviders`; there is no separate memory-only registry.

Memory Core implements `runtime.searchForCli(...)` for Gateway-routed CLI
searches. The host passes the acquired manager, requested agent, query, and
current mutation guard to that same runtime instance. Other memory plugins continue to expose their own search tools.

## Pre-compaction memory flush

Register a flush resolver on `MemoryPluginCapability` to supply the silent
turn that saves durable context before compaction. OpenClaw resolves flush
timing first from `agents.defaults.compaction.memoryFlush` and the active
context window. When `enabled` is `false`, the host does not invoke the
resolver. Return `null` to skip the flush for provider-specific reasons.

There are two resolver fields:

- `flushPlanResolver` returns a complete `MemoryFlushPlan` or `null`. Memory
  Core uses it.
- `providerFlushPlanResolver` returns a plan the host completes: a
  `MemoryFlushFilePlanDraft` (a complete `MemoryFlushPlan` is one such draft)
  or a `MemoryFlushToolsPlan`. When a plugin registers both, the host uses
  `providerFlushPlanResolver`.

Each plan has `prompt`, `systemPrompt`, and one persistence arm. In plans from
`providerFlushPlanResolver`, the `softThresholdTokens`,
`forceFlushTranscriptBytes`, and `reserveTokensFloor` fields are deliberate
provider overrides. The host fills omitted timing fields from its resolved
timing. All flush turns use the active session model and its normal fallback
chain; resolvers do not select a separate model.

Choose exactly one persistence arm:

| Arm   | Plan fields                                                                                                      | Flush tools and storage                                                                                                                                                                                        |
| ----- | ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| File  | `relativePath: string`                                                                                           | `read` and an append-only `write` restricted to the target file. The host creates the target and requires writable workspace access. Memory Core uses this arm.                                                |
| Tools | `persistenceToolNames: readonly string[]` (non-empty), optional `lookupToolNames: readonly string[]` (read-only) | `read` plus the declared persistence and lookup tools owned by the selected memory plugin. The host creates no target file and does not require writable workspace access. Lookup tools cannot persist memory. |

Only the selected memory slot owner may supply a tools-arm plan, through
`providerFlushPlanResolver`. The host tracks which plugin supplied the effective
resolver, including when sidecar capability fields are merged; an owner's
resolver of either kind wins over a sidecar's. A tools-arm plan from a non-owner is skipped with a warning
naming that plugin.

For the tools arm, ownership comes from registered tool metadata. A same-named
tool from another plugin is excluded. Normal message, model, sandbox, allowlist,
and authorization policies still apply after this projection. Persistence and
lookup tool names must not overlap; the host skips an overlapping plan and warns
with the plugin name. If none of the declared persistence tools survives, the
host skips inference and logs a warning naming the missing tools. If policy
removes any lookup tools, the flush still runs with its surviving persistence
tools and logs one warning naming the unavailable lookup tools. Compaction can
continue after a skipped flush.

### Audience and flush identity

The flush runs in a detached internal session so its maintenance transcript does
not enter later user turns. For a tools-arm turn, the host resolves the source
turn's `memoryAudience` from its trusted session entry, session key, session ID,
and the source turn's sender ownership, including for a flush scheduled after the
turn completes. It delegates that audience to the detached session key,
retaining the source lineage and revocation checks. Persistence and lookup tools
receive this delegated audience and the source sandbox state. If the source has
no valid audience, the host skips the tools-arm flush with a debug log. The
maintenance copy still has `senderIsOwner: false`; providers authorize memory
access through the supplied audience and its current-authority check.

Only tools-arm flush contexts include `memoryFlush: { flushId: string }` on
`OpenClawPluginToolContext`. The host computes `flushId` from
the source session incarnation (its `sessionId` and lifecycle revision) and its
pre-compaction `compactionCount` (zero when absent). The count advances after a
completed compaction, so model fallback attempts and later retries within the
same cycle share an ID; a later cycle or a new session incarnation, including a
reset that keeps the session ID, gets a different ID. Providers can combine this ID with
their mutation's identity to deduplicate retries. The ID does not grant authority.

### Completion evidence

A tools-arm flush succeeds only when at least one declared persistence tool
completes without error, or the assistant's final output is the silent token
`NO_REPLY`. A successful lookup call is not persistence evidence. Without either
valid completion signal, the host records a failed flush with the reason `no
persistence tool call succeeded`. Run errors still fail the flush. The file arm
retains its file-writing and completion behavior.

## Provider-neutral memory runtime

The provider-neutral runtime lets a record-based provider own the memory slot
without impersonating workspace files. The legacy file-shaped
`MemoryPluginRuntime` contract remains intact. Success means:

- existing legacy providers continue to work without changes;
- a record-only provider can serve every reader whose declared needs it supports;
- unsupported operations are declared as capabilities, not discovered by calling
  the provider and handling failure.

The integration has three layers:

1. The host selects one provider, supplies trusted caller authority, owns the
   caller-bound lifecycle, and routes requests.
2. `providerRuntime` supplies neutral search, retrieval, and health through
   provider-scoped references and declared capabilities.
3. Provider-owned tools, skills, and UI retain rich workflows such as mutation,
   organization, and maintenance. The neutral runtime does not replace them.

External plugins derive provider types from the already-public
`MemoryPluginCapability`; `memory-host-search` remains a private-local facade for
bundled consumers.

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

`service.openMemoryReader` is provider-owned code. It returns a caller-bound
`MemoryProviderHandle` with these members:

| Member                | Contract                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities`        | Required declaration of supported sources, pagination, candidate kinds, project filtering, and optional `store` + `storeFields` (`field`, `required`, `description`, `values`) so slot owners can expose each writable backend's store parameters dynamically.                                                                                                                                              |
| `search(request)`     | Returns hits and optional pagination, coverage, and warning fields. Each hit has a provider-scoped `reference` and an `excerpt`; scores and citations are optional. Every provider must honor `minScore`. `lexicalOnly` is a hint a provider may ignore.                                                                                                                                                    |
| `get(request)`        | Resolves a provider-scoped reference with optional revision and read bounds. Returns explicit `ok` or `not_found`; denial and failure must not become empty success.                                                                                                                                                                                                                                        |
| `store(request)`      | Optional write handler declared alongside `capabilities.store: true`. Accepts `text` (<= 64 KiB) plus optional `title` (<= 64 KiB), `tags`, `origin`, `excerpt` (<= 16 KiB), `kind`, `subject`, and `attribution` (<= 1,000 chars each). Returns `{ status: "stored", reference }` or `{ status: "rejected", reason }`. Session callers that verify user quotes pass `authority.resolveUserMessageExcerpt`. |
| `health()`            | Returns `ready`, `degraded`, or `unavailable` without revealing partition content. It must work for every authenticated caller, including host authority opened with purpose `status`; search and get may still deny that caller.                                                                                                                                                                           |
| `close()`             | Releases this caller's lease without shutting down another caller's shared service.                                                                                                                                                                                                                                                                                                                         |
| `candidates(request)` | Present exactly when `capabilities.candidates` is non-empty. Eligible results include provider-owned project or trigger metadata; search support alone does not enable automatic injection.                                                                                                                                                                                                                 |
| `refresh()`           | Optional provider-owned refresh. This is not a generic repair or deletion API.                                                                                                                                                                                                                                                                                                                              |
| `store(request)`      | Present exactly when `capabilities.store` is true. Persists `{ text, title?, tags?, origin? }` and returns `stored` with a provider-scoped reference, or `rejected` with a reason. The host rejects empty text, text over 64 KiB, and any call on a lease opened with purpose `status`.                                                                                                                     |

Capabilities are enforced before provider code runs:

| Capability        | Declaration                                                         | Rejected request                                                                             |
| ----------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Search sources    | non-empty `sources` array containing `"memory"` and/or `"sessions"` | `sources` contains an undeclared corpus                                                      |
| Pagination        | `pagination: boolean`                                               | `cursor` is present when pagination is false                                                 |
| Automatic recall  | `candidates` array containing `"trigger"` and/or `"project"`        | `candidates({ kind })` names an undeclared kind                                              |
| Project filtering | `projectFilter: boolean`                                            | non-empty `activeProjectKeys` is supplied when project filtering is false                    |
| Writes            | optional `store: boolean`                                           | `store()` on a status lease; a declaration without the method, or the reverse, fails at open |

The selected memory slot owner can also join `/learn` with
`api.registerLearnContribution({ medium: "memory", ... })`; see
[Infrastructure](/plugins/sdk-overview/infrastructure). The host adds a routing
rule when Skill Workshop is also available. Unselected sidecars cannot register
a memory contribution.

The selected memory slot owner can also declare `recallToolNames`. These are
the concrete agent tools Active Memory uses for deep recall. A valid explicit
Active Memory `toolsAllow` list takes precedence, followed by the selected
provider's `recallToolNames`, then the built-in fallback. Unselected sidecars
cannot contribute this field. For a native provider, `recallToolNames` also
gates provider-direct trigger recall: Active Memory runs it only when the
declaration is non-empty and the turn's tool policy allows every declared tool.
Otherwise it skips the provider lookup and injects nothing.

Authorized embedded prompt hooks receive the admitted root note’s absolute
source path in `workspaceMemoryPath` when the full note is in scope.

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

The required `MemoryCallerContext` carries an `assertCurrent()` callback, an
optional abort signal, and `MemoryCallerAuthority`:

- `operator`: authenticated operator scopes and optional connection identity;
- `session`: the actual session key, optional session ID, sandbox state, and an
  optional host-resolved memory audience. `conversationRecall` carries the
  bounded recall pass the host granted that session's tool context, such as an
  Active Memory recall run; copy it only from that trusted context, never from
  model input;
- `host`: a named host operation, not an operator or private-session grant.

The host rechecks caller and plugin lifetime before and after asynchronous
operations. Providers apply visibility policy from the supplied authority and
revalidate before releasing data. A session authority without an audience has no
private or conversation grant. A host authority also grants neither private nor
conversation access.

### Memory audience

OpenClaw resolves memory audience once from trusted turn facts and durable
session lineage. Providers and plugin tools consume the resulting host-minted
value:

```ts
type MemoryAudience =
  | { kind: "owner-private"; agentId: string }
  | { kind: "conversation"; agentId: string; sessionKey: string; sessionId: string };
```

- A direct turn from the trusted agent owner has `owner-private` audience.
- A direct turn from another sender, or a group, channel, or thread turn, has
  `conversation` audience for the durable root session.
- A spawned child inherits its root audience only while each recorded parent
  exists and was not recreated or assigned to another owner after the spawn. A
  parent reset keeps the audience.
- A child spawned into another agent receives `owner-private` audience for its
  own agent only when the spawn that crossed agents was owner-attributed and the
  root is the owner's direct chat. Conversation audience never crosses agents;
  that lineage produces no audience.
- Operator-created root sessions record a `direct` chat type at creation under
  every `session.dmScope` and `session.scope`, so sessions started later by
  `sessions_send`, cron, or the `agent` method resolve an audience. Children,
  forks, plugin-owned sessions, incognito sessions, and the agent's main
  session do not take this stamp.
  The turn's owner status still selects `owner-private` or `conversation`.
  `openclaw agent exec` records the same `direct` type on the root session it
  creates and runs its turn as the owner, because local CLI access is Gateway
  owner access, so its memory tools receive `owner-private` audience.
  `openclaw doctor --fix` records the same `direct` type on dashboard chats
  created before that stamp existed: operator-created rows with a generated
  `dashboard:` key, grouped under their agent's main session, and with no spawn,
  fork, plugin owner, incognito boundary, or external delivery route. Group and
  channel sessions never match. Dashboard roots created without the stamp under
  another `dmScope` are not grouped under main, so doctor leaves them unchanged;
  create a new session to give them an audience.
- Missing, malformed, cyclic, or stale lineage produces no audience. Unknown or
  missing durable chat type also produces no audience. The Gateway logs every
  denial as `memory_audience_denied` with the session key and reason.
- A root row that the Gateway `agent` method creates records no chat type, so
  its turns get no audience. This covers a new `openclaw agent --session-id <id>`
  session and the agent's main session (for example `agent:main:main`) when
  only the `agent` method has run turns there. The log reason is
  `root session <key> has no durable chat type`. A message turn in that session
  records the chat type from the incoming message, falling back to `direct` if
  no type can be determined. Group and channel turns get a `conversation`
  audience, not `owner-private`. For new work on the same Gateway, create a
  standalone root as an operator with `sessions.create`.

Audience is separate from sandbox policy. A provider can deny sandboxed callers
even when they have a valid audience. Operator authority is also separate and
explicit; it does not become owner-private session authority.

Providers must not reconstruct audience from session lookups, session-key
patterns, record IDs, or cached fingerprints. They must also reject an audience
for another agent. The host binds each audience to its invocation session and
rejects it when presented for another session. Host-mediated child runs receive
a new audience bound to the child session's current session ID and lifecycle
revision (or, for a detached child run, to the absence of a row for its key),
sharing the parent's lineage and revocation state; a child reset or
reassignment rejects it as well. The host rejects audience objects that it did
not mint and invalidates a captured audience when any session in its lineage
changes incarnation or lifecycle, or when the run that owns it ends. The host
checks audience currency before and after opening a provider and around every
provider call. The `context.assertCurrent()` passed to `open()` includes audience
currency, so a provider that calls it immediately before I/O, including after its
own awaited work, is refused instead of acting under stale authority. Session
writes that keep the session ID and lifecycle revision, such as a turn's own
activity and usage bookkeeping, do not interrupt these checks while they publish;
a pending reset, replacement, or deletion still reports currency as unavailable
until it settles, then revokes the audience. Audience revocation does not abort
`context.signal`; call `assertCurrent()` before each effect.

### Compatibility and host integration

- Consumers prefer `providerRuntime`. Only its absence selects the host-owned
  legacy adapter. Failure, denial, or an invalid provider runtime never retries
  against legacy storage.
- Existing plugin registration, `MemoryPluginRuntime`, manager types, and
  `getActiveMemorySearchManager` remain available. Existing plugins need no source
  or storage migration.
- The legacy adapter declares memory and session search, no pagination, project
  filtering, and no automatic-recall candidates. It preserves manager receivers,
  virtual paths, read bounds, visibility filtering, and cleanup. Its health details
  omit host paths such as the database and workspace locations.
- Provider references include `providerId`; another selected provider's reference
  is rejected. Providers own revision behavior and must not substitute unrelated
  content for a stale reference.
- The Gateway exposes neutral search with `memory.search` and `version: 2`,
  retrieval with `memory.get`, and health with `memory.status`. Any authenticated
  operator connection with `operator.read` can call them, the same callers as
  unversioned `memory.search`, including token-authenticated CLI connections.
  In-process agent-tool and agent-runtime callers use their admitted run's
  operator authority instead. Request abort, connection close, and revoked
  client authority are rechecked before and after every provider call. Omitting
  the search version, or sending `version: 1`, retains the old file-shaped
  response for legacy providers. A native provider returns an error naming the
  selected plugin and directs the client to retry with `version: 2`.
- Voice fast context, project recall, Active Memory trigger recall, and Memory Wiki
  use the neutral interface when the selected slot owner registers
  `providerRuntime` and declares their required capabilities. With a legacy
  runtime, they keep their manager calls, results, and citation labels.
- A record-only provider keeps its own tools, skills, and UI; selection does not
  create a fake file browser. Older hosts ignore `providerRuntime`, so plugins that
  require it must declare a compatible host version.

This is the shared read runtime. Memory Core tools and CLI, file-index diagnostics,
startup workspace files, pre-compaction saving, reset capture, and maintenance keep
their existing ownership. Native provider workflows continue alongside it.

### Memory backends

One memory slot owner, such as a plugin that fuses results from several stores,
can query other memory plugins that load only as passive backends.

A fusion owner usually requests backends in its manifest, so selecting it is
the only step:

```json
{
  "id": "memory-fusion",
  "kind": "memory",
  "memoryBackends": true
}
```

While that plugin owns `plugins.slots.memory`, every other memory plugin that
normal plugin policy enables loads as a backend. Set
`plugins.entries.<id>.memoryBackend: false` to keep one out. Without an owner
that requests backends, an operator can still opt a single plugin in:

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

Without a backend request from the owner manifest or `memoryBackend: true`, a
memory plugin that does not own the slot stays disabled before its `register()`
runs, as before. As a backend, the plugin must
still be enabled by normal plugin policy, and:

- `register()` runs with `api.registrationMode === "memory-backend"`. Only
  `registerMemoryCapability` is live, and only its `providerRuntime` is kept.
  Tools, hooks, services, CLI commands, channels, prompt and corpus
  supplements, flush resolvers, recall tool names, and `/learn` contributions
  are ignored, so the backend never runs on its own. Its services never start:
  open the store lazily, as the provider runtime already must for non-activating
  CLI loads.
- The backend never joins slot resolution, so host consumers (`memory.search`,
  Active Memory, Memory Wiki, voice fast context) see only the slot owner.
- Backend code still runs in-process like any enabled plugin. The mode limits
  what it registers with the host, not what its code can do; opt in only
  plugins you trust.

The host gives backend access only to the selected slot owner, as
`params.backends` on its `providerRuntime.open(params)`. It is present only
when at least one backend loaded:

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

- `backends.open(id)` opens the backend with the caller authority, agent, and
  purpose of that `open()` call. It runs the same checks as the owner's own
  open: caller currency before and after open, handle-shape validation, and the
  caller-bound lease. The owner never supplies or changes authority; a
  `status`-purpose open stays `status` for every backend.
- Backend references keep the backend's `providerId`. The owner's handle must
  return references with its own `providerId`, so translate backend references
  into owner references and back.
- When the owner's lease closes, backend access ends and the host closes any
  backend lease the owner left open.
- A backend may register `providerRuntime` or a legacy file-shaped `runtime`.
  The host serves a legacy runtime through the same adapter it uses when such a
  plugin owns the slot (`adapter: "legacy"` on the opened result), so bundled
  `memory-core` and `memory-lancedb` can be backends. Legacy backends are
  read-only.
- A backend that declares `store` lets the owner write through
  `backend.provider.store(...)` under the same caller authority.
- Backends have no audience of their own. When the caller's session has no
  [memory audience](#memory-audience), an audience-scoped backend grants it no
  private or conversation memory, exactly as it would as the slot owner. A
  legacy backend such as `memory-core` still returns its ordinary memory hits.
  Report the skipped backend with `warning` and `coverage: "partial"` so the
  caller can tell it from an empty result.
- Backends load beside the owner in the Gateway registry and in standalone CLI
  lookups. A configuration change hot-reloads the plugin runtime like any other
  `plugins.entries` change; a retired backend's open leases fail on their next
  call.
- `memoryBackend` has no effect on the slot owner, while `plugins.slots.memory`
  is `"none"`, or on a plugin that is not a memory plugin; config validation
  warns in each case. A dual-kind plugin that lost the memory slot already loads
  for its other role; with the opt-in, its `providerRuntime` is also published
  as a backend. `openclaw plugins enable <id>` still selects the
  memory slot and does not set `memoryBackend`.

## Memory host event diagnostics

`readMemoryHostEventRecords` from `openclaw/plugin-sdk/memory-host-events`
accepts an optional `type` filter. Storage applies it before `limit`, so a
diagnostic can request the latest `memory.recall.recorded` event with `limit: 1`
without loading unrelated recall history. Omitting `type` preserves the full
retained event stream.

## Bundled Memory Core workers

Memory Core uses the shared `process-runtime` worker pool for lexical retrieval,
cosine fallback, and immutable chunk preparation. Retrieval retains the search
generation until its readers close; publication, source-hash validation, and
forget operations remain with their existing database owners.

Bundled workers use the private `memory-core-host-engine-knn` facade for
read-only database access, the shared SQLite idle lifetime, and vector primitives, and
`memory-core-host-engine-indexing` for pure chunking, annotations, hashes, and
embedding input limits. These facades avoid loading provider registries or
writable-store initialization into worker threads. They are bundled runtime
contracts, not third-party typed SDK entrypoints.

### Configured history import reader

The bundled `memory-host-search` facade provides `openMemoryHistoryReader` for
application-owned import of an agent's configured Memory Core history. It is not
a session-scoped search API. Pass the admitted destination agent and its existing
`MemoryCallerContext`; model-supplied authority objects do not grant access.
The host admits this new read through the same operator-memory owner as
`memory.get`, including configured-agent, role, scope and shared-Gateway
administrator checks. Without that admission the operation fails, rather than
reporting missing sources as a completed import.

The reader uses the admitted runtime configuration and canonical eligible source
inventory, including Forget and rendered-source exclusions. It excludes only the
import destination transcript; independent source conversations remain covered.
Disabled history selection returns an empty inventory. Genuine empty admitted
inventories can complete without lessons. Ordinary Memory Core session search and
reset-recall privacy are unchanged.

Each opened source carries its canonical revision and rendered pages with source
lines, message timestamps and origin provenance. A completed read verifies the
source and its final eligibility. Return `false` to stop receiving pages while
verification settles. Missing live timestamps do not disqualify an archive.
Consumers preserve provenance and settle accepted publication receipts before
advancing checkpoints.

The reader retains its admitted operation until `close()`; call it on every exit.
Retained handles reject reads after closure, Stop, access loss or source change.
Use the reader's cancellation signal for model and publication work.
Application-owned callback lifetime permits those awaits without disabling the
normal read deadline for other transcript callers.
