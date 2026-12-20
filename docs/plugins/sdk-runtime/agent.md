---
summary: "Agent identity, directories, session store, transcripts, and sandbox authority"
read_when:
  - You are resolving agent directories, identity, or thinking defaults
  - You are reading or writing session entries and transcripts from a plugin
  - You need the effective sandbox workspace authority for a session
title: "Plugin runtime agent helpers"
sidebarTitle: "Agent and sessions"
---

The agent, session, transcript, and sandbox surfaces of `api.runtime`, plus the request-bound capabilities a plugin command handler receives. Part of the [Plugin runtime helpers](/plugins/sdk-runtime) reference.

## Plugin command runtime helpers

Plugin command handlers receive request-bound capabilities through
`ctx.runtimeContext`. Each capability expires when the invocation finishes.

Authenticated commands bound to a conversation may call
`ctx.runtimeContext.setPermissionModeV1({ permissionMode })`. The host fixes the
requester, session ID, and lifecycle revision, and applies the same checks as
Gateway `sessions.patch`, including administrator requirements for Full access.
Declare `activeRunSafe: true` on a control command whose handler can run beside
an active session turn, or use an argument predicate to select only its safe
subcommands. A result that continues agent work still starts an ordinary turn.

When the command is bound to a current session,
`ctx.runtimeContext.compactCurrent()` runs the same manual compaction as
`/compact`:

```typescript
const compactCurrent = ctx.runtimeContext?.compactCurrent;
if (!compactCurrent) {
  return { text: "This command needs a bound session." };
}

const result = await compactCurrent();
return {
  text: result.compacted
    ? `Compacted to ${result.tokensAfter ?? "an unknown number of"} tokens.`
    : `Compaction did not complete: ${result.reason ?? "unknown reason"}.`,
};
```

The capability is available to every plugin command and is absent when no
session is bound. A retained callback rejects after the handler settles. Do not
reconstruct compaction with session-store patches and harness calls. The result
contains `compacted`, optional `reason`, and optional `tokensBefore` and
`tokensAfter`.

Opted-in authorized commands may also use [command-scoped native children](/plugins/sdk-runtime/background-work#command-scoped-native-children) through `ctx.runtimeContext?.subagents`.

Commands that declare `requiredScopes: ["operator.pairing"]` can use
`ctx.runtimeContext?.devicePairingV1` for manual device pairing. Its `list()`,
`approve(requestId)`, and `reject(requestId)` methods use the Gateway's
manual-pairing authorization with the caller's admitted scopes and device
identity. A non-admin device-token caller sees a filtered list and cannot grant
operator scopes above its own. If the capability is absent, report that manual
device pairing is unavailable; do not fall back to raw pairing storage.

## Auth-profile resolution

The experimental `openclaw/plugin-sdk/agent-runtime` entrypoint exports
`resolveApiKeyForProfile(...)`. Its optional synchronous
`validateOAuthCredential` callback runs for every OAuth candidate before the
credential is used, adopted, persisted, or returned, including a legacy
`provider:default` fallback. Return normally to accept the credential; throw to
reject it.

Stored credentials are validated before refresh, and refreshed credentials
before persistence. If every permitted candidate is rejected, resolution reports
the original selected-profile refresh failure. Rejecting a credential during
refresh can require reauthentication. Set `allowProfileFallback: false` when the
selected profile is an account boundary that must not rotate to another
configured profile.

## Session visibility

`openclaw/plugin-sdk/session-visibility` is a private-local subpath for official
plugins. Its declarations are not included in the published SDK. Third-party
plugins should use supported public SDK entrypoints instead of importing this
subpath.

Official plugins that show session previews to an agent can use
`createSessionHistoryVisibilityGuard`. Pass the runtime config, requester agent
and session, and sandbox state. It applies the core history authorization
decision, including invocation read caps and scoped shares.

For a row selected by a trusted session reader, await `guard.checkRow(row)` and
inspect `allowed`. Include its `agentId`, transcript `sessionId`, and `archived`
boolean. A scoped share requires `archived: false` and authorizes only the
shared transcript. Filter denied rows before creating previews or caching
projections shared with other callers.

`createSessionVisibilityGuard(...).check(sessionKey)` and
`createSessionVisibilityRowChecker(...).check(row)` are also available.
Visibility filtering does not replace the session store's lifetime or mutation
checks.

## Session transcript hydration

Use `await SessionManager.openAsync(target, cwd?, contextLimits?, signal?)` from
`openclaw/plugin-sdk/agent-sessions` to load an existing SQLite transcript.
`openBoundedAsync(target, { maxBytes, maxEvents, cwd?, onTruncated?, signal? })`
loads the selected active branch, and `openDetachedBoundedAsync` returns the same
selection without persistence. The synchronous getters read the prepared view.

Getters return detached copies, and extension context hooks receive writable
message copies. Editing either does not change stored history. A full read holds
the complete transcript in memory; use the bounded methods when you do not need
all of it. Cancelled or failed reads leave the current view intact.

`await manager.setSessionTargetAsync(target, signal?)` replaces a prepared view
and leaves the current view intact when preparation fails.
`reloadPersistedTranscriptAsync(signal?)` keeps the manager's working directory.
The target, store path, and state directory are fixed when the manager binds;
later environment changes do not redirect reloads or writes.
`getSessionTarget()` returns a copy of the binding.

These readers do not create a missing database or repair its schema; create the
session first. `SessionManager.inMemory()` stays synchronous and does not access
SQLite.

The synchronous `open`, `openBounded`, `openDetachedBounded`, `openModelContext`,
`setSessionTarget`, and `reloadPersistedTranscript` methods are deprecated and
will be removed in a later stable release. Await the asynchronous counterparts.

## Awaited transcript mutations

Await `appendMessageAsync`, `appendCustomEntryAsync`, `appendSessionInfoAsync`,
and the other `Async` persistence methods before using the resulting view or
publishing dependent work. Writes keep per-session order, and the promise
resolves after the write commits.

The low-level `persistAsync` writes an entry without adding it to the loaded
tree; use an append method or await `reloadPersistedTranscriptAsync()` afterward.
`branchAsync` and `resetLeafAsync` queue navigation without writing a leaf
record. The synchronous `resetLeaf()` remains a supported in-memory operation.

Synchronous persistence methods are deprecated, warn once per method per
process, and will be removed in a later stable release. See the
[migration table](/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence)
for each replacement.

## Native assistant persistence

Assistant producers should reuse the committed row's `idempotencyKey` as the
live `assistant` event's `itemId`. The Gateway hides that live item when the
committed row is published. Give separate occurrences separate identities even
when their text is identical.

Bundled native harnesses that publish committed assistant rows with
`publishSessionTranscriptUpdateByIdentity` from the private-local
`openclaw/plugin-sdk/session-transcript-runtime` subpath can include
`update.assistantItemIds`: the `assistant` stream item IDs whose live display
the committed row replaces or supersedes. Capture the IDs before awaiting
persistence and publish only after the row commits or an exact persistence
receipt for an identical earlier write confirms it. An empty array identifies a
native row with no preceding streamed item. The persisted row's idempotency key
also identifies a later stored assistant frame.

This field controls display only and grants no run authority. Do not put it in
the persisted message or public Gateway events. When steering commits a
completed item, include only that item's ID; a later unfinished item stays live
even if its text repeats the committed row.

The Gateway does not match by text. An unkeyed producer's text stays live until
an identity-bearing commit replaces it or the run ends, so it can briefly show
next to its durable row.

### Channel delivery mirrors

For a settled `channel-final` delivery, the private-local helper
`appendAssistantMirrorMessageByIdentity` accepts an optional `sourceRunId` from the producing run. Pass it when a queued
answer can settle after another assistant message has been committed. The helper
correlates matching text with an uncorrelated assistant occurrence in that run,
in transcript order, so repeated answers retain distinct identities.

For text-only replies, `chat.history` shows the correlated answer once; rows
with media or other displayable non-text content stay visible. Provider replay
is unchanged. A run ID grants no write authority. Without `sourceRunId`, the
helper correlates with the latest message. For a run without a recorded input
identity, correlation searches only the most recent 4,096 transcript events.

Media mirrors keep full references in delivery facts and display compact
filenames. Correlation uses the authored caption, so media and plain answers
with identical captions match distinct occurrences in run order. Unkeyed
mirrors suppress an exact text-and-media repeat. Keyed replay rejects changed
media references.

## Bounded model context

Use `await SessionManager.openModelContextAsync(...)` from
`openclaw/plugin-sdk/agent-sessions` with optional `limits: { maxBytes, maxEvents }`.
Bounded reads are strict by default. The reader selects a recent context that
starts at its latest compaction or reset boundary, keeps tool calls with their
results, and rejects a limit that cannot hold the newest complete frame or the
required boundary. Omitting `limits` keeps the full selected context. Background
model views should pass limits, because an unbounded read of a very large
session can exhaust the transcript worker.

For a temporary model-only view, add `toolResultOverflow: "omit"` to `limits`.
Under byte pressure, the reader replaces tool-result bodies with notices that
name the tool, call, and original size, so earlier goals and constraints can
stay in context. It omits only as many bodies as needed to fit. Tool-call
arguments stay intact.

This is a lossy model view; stored transcripts are unchanged. It can change
reusable prompt prefixes. Reads still fail if required user messages, call
arguments, summaries, or event counts cannot fit.

## Scoped session visibility

`createSessionVisibilityChecker` from
`openclaw/plugin-sdk/session-visibility` supports narrow host-owned session
grants through `registerScopedAccessProvider(syncProvider, { resolveAsync })`.
Both callbacks receive `{ action, requesterSessionKey, targetSessionKey }` and
return `{ expectedSessionId }` only for an authorized, exact session incarnation,
or `undefined` when no scoped grant applies. The optional `resolveAsync`
callback returns a promise. Providers match the action and both session keys
against current state.

Session tools await `createSessionVisibilityChecker.resolveScopedAccessAsync(...)`.
Providers run in registration order, using `resolveAsync` when supplied. An
empty, invalid, or rejected async result does not fall back to that
registration's synchronous callback; other providers and then ordinary
visibility policy still apply. Incognito targets cannot receive scoped grants.

The checker's `check(...)`, the guard's `check(...)`, and
`resolveScopedAccess(...)` stay synchronous and call the synchronous provider.
Older hosts ignore the registration options, so plugins that support them need a
synchronous implementation that reads current state.

The returned cleanup function unregisters both callbacks. Re-registering the
same synchronous function replaces that registration in place. Results from an
unregistered or replaced provider are discarded. Call cleanup from the plugin's
runtime lifecycle, and revalidate plugin-owned authority after the provider's
own awaited work.

## Context engine transcript cursor

Context engines keep their own store in step with the host transcript through
the typed `openclaw/plugin-sdk/context-engine-transcript-runtime` subpath:

```ts
import {
  readSessionTranscriptVisibleMessageDelta,
  SessionTranscriptReadFenceError,
  type SessionTranscriptMessageEntry,
  type SessionTranscriptVisibleMessageDeltaParams,
  type SessionTranscriptVisibleMessageDeltaResult,
} from "openclaw/plugin-sdk/context-engine-transcript-runtime";

const result = await readSessionTranscriptVisibleMessageDelta({
  agentId,
  sessionKey,
  sessionId,
  cursor: storedCursor, // omit for the first read
  maxMessages: 1_000,
  maxBytes: 1_000_000,
  start: "reset-window",
});
```

`storePath` is optional and follows the [store-selection rules](#agent-and-session-namespaces)
of the other identity-based transcript APIs. Each read returns one of four results.

| Result                                            | Meaning                                                                                                                                                                                                                                                          | Engine response                                                                                                                                                                                                         |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `page`                                            | Up to `maxMessages` active-path messages after the cursor, oldest first, totaling at most `maxBytes` of stored JSONL. `hasMore` reports unread messages. When the next message alone exceeds `maxBytes`, the page is empty and `requiredBytes` reports its size. | Ingest `entries` keyed by `entryId`. Persist `cursor` in the same commit as the ingested entries, then read again while `hasMore` is true. Retry an empty page with `maxBytes` at least `requiredBytes` (up to 64 MiB). |
| `reset`                                           | The supplied cursor no longer describes the transcript. `cursor` is a fresh cursor and `reason` names the discontinuity.                                                                                                                                         | Drain again from the fresh cursor, as described per reason below.                                                                                                                                                       |
| `unavailable` with reason `projection_rebuilding` | The host is rebuilding its active-message projection after a branch change.                                                                                                                                                                                      | Keep the stored cursor and retry later, for example on the next lifecycle call. Do not read transcript files instead.                                                                                                   |
| `missing`                                         | No transcript exists for this session identity.                                                                                                                                                                                                                  | Treat the session as empty and keep no cursor.                                                                                                                                                                          |

The cursor is opaque. Store it and pass it back unchanged; it marks a position
and never grants access. A cursor is bound to one agent, session ID, and
transcript generation. Appends, including compaction rows, keep it valid. Reset
rows keep default cursors valid; see [Reset-window start](#reset-window-start)
for reset-window cursors. Defaults are 1,000 messages and 1,000,000 bytes; caps
are 10,000 messages and 64 MiB.

### Canonical replay groups

Context engines can retain raw messages longer than the host's bounded hydration
window. Use `readSessionTranscriptReplayGroups(...)` from the same
`openclaw/plugin-sdk/context-engine-transcript-runtime` subpath to recover the
canonical user metadata and runtime context for retained transcript entry IDs:

```ts
const groups = await readSessionTranscriptReplayGroups({
  agentId,
  sessionKey,
  sessionId,
  entryIds: retainedUserEntryIds,
  maxBytes: 8 * 1024 * 1024,
});
```

Each group contains `entryId`, the canonical `message`, and its adjacent
runtime-context and system-update `carriers` in model history. Other messages,
background results, compaction, reset, and branch-summary boundaries end a
group. Prompt-update carriers retired by a later restart, compaction, or reset
are omitted. Results follow requested ID order, with duplicates returned once.
Missing, inactive-branch, non-user, and fenced IDs are omitted; the current turn
itself stays readable by its entry ID. Carriers never come from another branch
or turn. This is an ID lookup, not a text search.

The `maxBytes` budget covers users and carriers; overflow rejects the whole read
instead of returning partial context. The default is 8 MiB, capped at 64 MiB,
with at most 10,000 requested IDs. Unavailable storage and stale admission throw
instead of returning an empty result.

### Reset reasons

| Reason                | Cause                                                                                                               | Engine response                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `anchor_missing`      | The last entry the cursor returned left the active path, for example after a branch change or a transcript rewrite. | Drain from the fresh cursor and reconcile by `entryId`. Map rewritten copies to their originals through `supersedesEntryId`; entries absent from the new drain left the active path. |
| `anchor_moved`        | That entry is still on the active path at a different position.                                                     | Same as `anchor_missing`.                                                                                                                                                            |
| `generation_mismatch` | The transcript was replaced, for example by an in-place rewrite.                                                    | Same as `anchor_missing`.                                                                                                                                                            |
| `invalid_cursor`      | The stored cursor is malformed or was altered.                                                                      | Same as `anchor_missing`.                                                                                                                                                            |
| `scope_mismatch`      | The cursor belongs to another agent or session ID.                                                                  | Do not reuse state from the other session; start this session from the fresh cursor.                                                                                                 |
| `session_reset`       | Reset-window cursors only. A same-session reset after the cursor was created closed the window it was draining.     | Retire the conversation state built from the old window and drain the new one from the fresh cursor.                                                                                 |

When several discontinuities apply at once, a read reports one reason in this
order: `invalid_cursor`, `scope_mismatch`, `session_reset`, `generation_mismatch`,
then `anchor_missing` or `anchor_moved`. A reset always returns a cursor that
starts a complete drain. Entry IDs are stable, so reconcile with one bulk ID
match after the drain.

### Reset-window start

`start` selects where fresh cursors begin: on a read without `cursor`, and in
`reset` results.

- `"transcript"` (the default) starts at the first active-path message, including
  history before any same-session reset. Its cursors are not reset-aware: they
  continue through later reset rows.
- `"reset-window"` starts at the latest same-session reset. A `preserve-tail`
  reset first returns the retained tail: the user and assistant messages the
  host replays after the reset, plus tool results paired with retained tool
  calls. Then it returns every message after the reset row. A `clear` reset
  returns only messages after the reset row. Without a reset, it matches
  `"transcript"`.

When a newer reset appears, the next read with a reset-window cursor returns
`reset` with reason `session_reset` and a fresh reset-window cursor, even before
the engine's reset lifecycle hook runs. Pass the same `start` on every read; a
fresh cursor for `invalid_cursor` follows `start`. Retained-tail entries keep
their original `seq`.

### Current-turn fence

When an engine declares `currentTurnFence: "before-current-turn-entry-v1"`, the
host runs `bootstrap`, maintenance, and `assemble` for an admitted turn under a
read fence. Inside the fence, a read returns only messages before the admitted
user entry, and its cursor stays before that entry. The host later supplies the
turn through `commitTurn`, and the next read resumes from the fenced cursor.
Reset-window starts inside the fence use the latest reset before the admitted
entry.

If the stored cursor is already at or past the admitted entry, or saw a reset
after it (for example, after a read outside the fence in the same turn), the read
throws `SessionTranscriptReadFenceError`. Keep the stored cursor and let the
error propagate: the host uses its default context path for that turn and tries
the engine again on the next one.

### Entries

Each `SessionTranscriptMessageEntry` contains:

- `entryId`: the stable transcript entry ID.
- `parentId`: the ID of the preceding active-path entry, or `null` for the first.
  It can name an entry the drain does not return: a non-message entry such as a
  reset or compaction row, or a pre-reset message that a reset-window drain skips.
- `seq`: the one-based active-path message ordinal. It is read metadata, not a
  cursor.
- `role` and `message`: the redacted persisted message.
- `createdAt` and `idempotencyKey`, when the persisted entry has them.
- `supersedesEntryId`, only when a transcript rewrite re-appended this message.
  A rewrite (tool-result truncation, chat edits, or `rewriteTranscriptEntries()`)
  copies the active suffix under new entry IDs, so a stored cursor anchored in
  that suffix returns `reset` with reason `anchor_missing`. After the new drain,
  map each copy to the entry it replaced through this field instead of matching
  content; repeated rewrites form a chain. Plain appends have no marker.

## Agent and session namespaces

<AccordionGroup>
  <Accordion title="api.runtime.agent">
    Agent identity, directories, and session management.

    ```typescript
    // Resolve the agent's working directory (agentId is required)
    const agentDir = api.runtime.agent.resolveAgentDir(cfg, agentId);

    // Resolve agent workspace
    const workspaceDir = api.runtime.agent.resolveAgentWorkspaceDir(cfg, agentId);

    // Get agent identity
    const identity = api.runtime.agent.resolveAgentIdentity(cfg, agentId);

    // Get default thinking level
    const thinking = api.runtime.agent.resolveThinkingDefault({
      cfg,
      provider,
      model,
    });

    // Validate a user-provided thinking level against the active provider profile
    const policy = api.runtime.agent.resolveThinkingPolicy({ provider, model });
    const level = api.runtime.agent.normalizeThinkingLevel("extra high");
    if (level && policy.levels.some((entry) => entry.id === level)) {
      // pass level to an embedded run
    }

    // Resolve a synchronous create target for a session catalog
    const target = api.runtime.agent.resolveSessionCatalogCreateTarget({
      config: cfg,
      requestedAgentId: agentId,
      provider: "example",
      modelIds: ["example-model"],
      agentRuntime: "example-cli",
    });

    // Get agent timeout
    const timeoutMs = api.runtime.agent.resolveAgentTimeoutMs({ cfg });

    // Create the workspace if needed
    await api.runtime.agent.ensureAgentWorkspace({ dir: workspaceDir });

    // Run an embedded agent turn
    const result = await api.runtime.agent.runEmbeddedAgent({
      agentId,
      config: cfg,
      sessionId: "my-plugin:task-1",
      runId: crypto.randomUUID(),
      workspaceDir,
      prompt: "Summarize the latest changes",
      timeoutMs,
    });
    ```

    `runEmbeddedAgent(...)` is the neutral helper for starting a normal OpenClaw agent turn from plugin code. It uses the same provider/model resolution and agent-harness selection as channel-triggered replies.

    Turns can continue after the triggering request completes. While the Gateway is suspended, calls from an admitted request continue and other calls wait. Pass `abortSignal` to cancel that wait or the turn.

    Set `terminalReplyExpectation` to `"required"` for a normally requested response, `"optional"` for optional work, or `"result-required"` for internal work that must return a result. Under `"required"` or `"optional"`, a turn can end silently with a final that trims to uppercase `NO_REPLY`. The runtime strips one leading `NO_REPLY\n` and delivers the rest as visible text. Otherwise, a standalone `NO_REPLY` on the last non-empty line is removed and the preceding answer is delivered. Lowercase, punctuated, quoted, JSON, and inline forms are ordinary text. `"result-required"` turns need a completed final result, not a silent payload or progress update. `NO_REPLY` discards anything written this turn that was not sent, so send confirmations first. Empty output is not silence: after tools settle, the runtime runs a tool-free finalization pass instead of repeating actions.

    For stored assistant text, `openclaw/plugin-sdk/reply-runtime` exports `isSilentReplyText(text?: string)`, which checks only `text?.trim() === "NO_REPLY"`. Live delivery uses the runtime's prepared `meta.terminalReply`, not this helper. `reply-chunking` and the memory-host runtime do not export silence helpers.

    If your adapter delivers a final reply before the run returns, provide `resolveReplyDelivery(minimumAssistantMessageIndex?)`. Return `"delivered"` for a confirmed final to the current source, `"pending"` while the transport is still sending or the outcome is uncertain, and `"missing"` when no final was delivered. Ignore receipts for inputs earlier than the supplied index. Collecting a block, showing a preview, or writing an external channel's transcript is not a delivery. If the observer itself fails, the runtime treats the reply as pending and does not send another.

    Without `resolveReplyDelivery`, a nonempty answer block handed to `onBlockReply` counts as `"pending"`, never `"delivered"`. [Block replies](/concepts/streaming#block-streaming-channel-messages) are normal channel messages, not previews. This prevents a duplicate recovery reply without proving delivery. A callback that throws also counts as pending, because it may already have sent the reply. Reasoning, commentary, status notices, empty blocks, and `onPartialReply` previews do not count. Prefer `resolveReplyDelivery`: it takes precedence, and returning `"missing"` when no transport sent a final lets the runtime recover the reply.

    The optional `githubPublicationAvailable` input shipped in 2026.9.4 is deprecated and ignored; remove it from plugin calls. The host checks the current session and Gateway for every attempt. The SDK accepts the old input until a separately announced ordinary stable removal release; it does not grant or disable publication tools.

    `toolPolicyCeilingSessionKey` (also on `runCommandFromIngress`) applies that group session's tool policy as an extra limit when the run starts; it only removes tools, and direct-message sessions add none.

    `resolveCliBackendDispatchEligibility({ provider, model, agentId, authProfileId, config, agentDir, workspaceDir })` returns `{ provider }` when an embedded run with `cliBackendDispatch: "subscription-auth"` would execute through the CLI backend, and `undefined` when it stays on direct passthrough. It uses the route, the backend's `subscriptionAuthDispatch` capability, and the stored credential mode, honoring a pinned `authProfileId`. Use it to budget timeouts. With this opt-in, same-agent child runs fall back to the saved session model; explicit and configured child models take precedence.

    `resolveThinkingPolicy(...)` returns the provider/model's supported thinking levels and optional default. Call it instead of copying provider lists.

    `explainToolAvailability({ agentId?, sessionKey?, toolNames, pluginId? })` explains whether named tools reach an agent or one session. It replays the same final tool-policy composition that agent runs use, with the current runtime config. Pass `pluginId` for tools your plugin owns, so plugin-ID and `group:plugins` policy entries match; omit it for core tools.

    ```typescript
    const report = await api.runtime.agent.explainToolAvailability({
      sessionKey,
      toolNames: ["memory_save"],
      pluginId: "my-memory",
    });
    for (const tool of report.tools) {
      if (!tool.available) {
        // tool.block: { stage, source?, detail, fix }
        console.warn(`${tool.name} hidden at ${tool.block.stage}: ${tool.block.detail} ${tool.block.fix}`);
      }
    }
    ```

    The result is `{ agentId, sandbox: { mode, source, sandboxed? }, tools }`. Each blocked tool names one stage: `deny` (an explicit deny entry, which wins over earlier exclusions), `harness` (the harness or CLI backend does not expose OpenClaw tools), `model` (the model has no tool support), `sandbox` (sandbox tool policy), `profile`, `provider-policy` (`tools.byProvider`), `allowlist`, or `session` (group, sender, subagent, or inherited policy). `source` names the config path that removed the tool, and `fix` gives a generic remedy. An agent query (no `sessionKey`) covers configured policy only; a session query adds that session's model, harness, sandbox, and group and account tool policy. `sandbox.mode` and `sandbox.source` report the agent's sandbox setting. The call is read-only and grants no access.

    `normalizeThinkingLevel(...)` converts user text such as `on`, `x-high`, or `extra high` to the standard stored level.

    `resolveSessionCatalogCreateTarget(...)` is for trusted native plugins that implement `SessionCatalogProvider.resolveCreateSession`. It selects the first candidate model routed to the requested runtime and allowed for the requested or default agent, or returns `undefined`.

    **Session store helpers** are under `api.runtime.agent.session`:

    ```typescript
    const entry = await api.runtime.agent.session.getSessionEntryAsync({ agentId, sessionKey });
    const match = await api.runtime.agent.session.getSessionEntryByIdAsync({ agentId, sessionId });
    for (const { sessionKey, entry } of api.runtime.agent.session.listSessionEntries({ agentId })) {
      // Iterate session rows without depending on the legacy sessions.json shape.
    }
    await api.runtime.agent.session.prepareSessionEntryPatch({
      agentId,
      sessionKey,
      prepare: () => ({ thinkingLevel: "high" }),
    });

    const created = await api.runtime.agent.session.createSessionEntry({
      cfg,
      key: "agent:main:my-plugin:task-1",
      initialEntry: {
        agentHarnessId: "my-harness",
        modelSelectionLocked: true,
        pluginExtensions: { "my-plugin": { phase: "initializing" } },
      },
      afterCreate: async () => ({
        pluginExtensions: { "my-plugin": { phase: "ready" } },
      }),
    });

    const storePath = api.runtime.agent.session.resolveStorePath(cfg.session?.store, { agentId });
    await api.runtime.agent.session.runWithWorkAdmission(
      { storePath, sessionKey },
      async (signal) => {
        // Create or update the session, then pass signal to the admitted agent run.
      },
    );
    ```

    Prefer `getSessionEntryAsync(...)`, `getSessionEntryByIdAsync(...)`, `prepareSessionEntryPatch(...)`, or `upsertSessionEntry(...)`. They address sessions by agent and session identity, so plugins do not depend on the `sessions.json` shape. Use `preserveActivity: true` for metadata-only patches that should not refresh session activity, and `replaceEntry: true` only when the callback returns a complete entry and deleted fields must stay deleted. Doctor and migration paths can combine `fallbackEntry`, `skipMaintenance`, and `requireWriteSuccess` for one atomic repair.

    The deprecated synchronous `listSessionEntries(...)` accepts `projection: "list"` (default `"full"`) for metadata-only scans that omit `skillsSnapshot`, `systemPromptReport`, and `sessionDiffBaseline`. Never write a projected entry back as a complete replacement. New callers should use the metadata-only `listSessionEntriesAsync(...)`. `listSessionCatalogEntries(...)` from `openclaw/plugin-sdk/session-catalog` also returns metadata entries; read a session with `getSessionEntryAsync(...)` when you need its saved snapshots.

    Both async getters are also exported from `openclaw/plugin-sdk/session-store-runtime`. They return the public entry, or `undefined` for a missing entry; the by-ID result is `{ sessionKey, entry }`. An explicit `storePath` selects that store. Calls reject if the plugin unloads while the read is pending. Returned metadata does not authorize a later effect; recheck authority at that point. The SDK and runtime `getSessionEntry(...)` and `readSessionUpdatedAt(...)` getters are deprecated, remain supported through 2026-12-31, and are removed in the first January 2027 stable release. Use `getSessionEntryAsync(...)` and `readSessionUpdatedAtAsync(...)`.

    By default, `getSessionEntryByIdAsync(...)` returns the first exact ID match in session-key order, falling back to trimmed IDs only when there is no exact match. Pass `orderBy: "updatedAt"` to return the most recently updated match across exact and trimmed IDs.

    In optional-read error handlers, call `rethrowIncognitoSessionError(error)` so typed incognito-session refusals are not swallowed.

    When patch authority can change while preparation awaits, pass `authority: { kind: "host", assertCurrent }`, or the host-provided prepared source as `authority: { kind: "source", source }`. The entry and authority are rechecked before commit; conflicts reject without rerunning preparation. `patchSessionEntry` and the transaction-local callback guard are deprecated. See [session entry migration](/plugins/sdk-migration/how-to-migrate#prepare-session-entry-changes).

    For native conversation controls, await `getConversationSessionAsync(...)` from `openclaw/plugin-sdk/session-store-runtime` to read the current binding for one transport address. Supply `agentId`, `channel`, `accountId`, `kind` (`direct`, `group`, or `channel`), and the ingress `peerId`; optional `threadId` selects an exact thread, and optional `storePath` and `env` select the store. It returns `{ sessionKey, sessionId }`, or `undefined` when no binding exists, and follows session resets without creating a session. The synchronous `getConversationSession(...)` is deprecated. Targeted Stop dispatch can provide `replyOptions.isCommandTargetCurrent`, awaited before cancelling; a false result rejects a stale target.

    `captureSessionEntryCurrentCheckAsync(...)` from `openclaw/plugin-sdk/session-binding-runtime` reads entry metadata and captures a currency check. Supply `fields` for the values the operation depends on, then await `assertCurrent()` or `isCurrent()` right before the effect. Session identity and lifecycle are part of the check unless you pass `matchGeneration: false`. An optional `expected` entry rejects a changed selection. Call `release()` in a `finally` block after the last check. Pass `source` to worker-backed mutation authority, or `entryCurrent` to an owner that accepts a `SessionEntryCurrentCheck`; `source.assertScopeCurrent()` checks only host ownership, not the row. The synchronous `captureSessionEntryCurrentCheck(...)` is not available.

    `createSessionEntry(...)` creates a new session row and transcript and rejects an existing row. In `initialEntry`, a plugin may select an owned `agentHarnessId`; seed an owned CLI backend with `cliBackendId`, `model`, and `cliSessionBinding`; or seed a persistent ACP session with `acpBackendId` and `acpSessionBinding: { acpAgentId, agentSessionId }`, so the first turn resumes that external session. Plugin-owned CLI and ACP sessions must use the plugin's `plugin:<id>:` namespace, and harness IDs must be registered with `registerAgentHarness(...)`. These checks are not a sandbox between in-process plugins. `label`, `displayName`, and `spawnedCwd` are separate creation fields.

    Optional `displayName` sets the session title. The host trims it and truncates it to 500 UTF-16 code units; empty input leaves it unset. Duplicate titles are allowed. Explicit `label` values must be unique and take display priority. `displayName` is create-only: `afterCreate` cannot change it, and it is not a `sessions.create` Gateway parameter.

    Before advertising an ACP-backed action, call `resolveAcpSessionAvailability(...)` from `openclaw/plugin-sdk/acp-runtime`, and call it again right before creating the session. It checks enablement, dispatch, allowed agents, the registered backend, and backend health.

    ACP manager inputs accept an optional `agentId` for the OpenClaw session owner; `agent` selects the external harness. Pass the owner from `resolveSession(...)` to later calls, including controls and cleanup. `expectedOwnerKey` names the parent session.

    Backends can set `ownerAwareSessions: 1` on `AcpRuntime` to promise owner isolation for `ensureSession(...)` and `prepareFreshSession(...)`. Sessions that require isolation reject backends without it. The logical `sessionKey` stays the SDK and tool identity. `persistedHandle` is for detecting old backend locators only. Let migration-required errors propagate through reset and recovery.

    ACP backends can return `AcpRuntimeConfigOptionResult` from `setConfigOption(...)`: a complete `configOptions` array of `{ id, category?, currentValue, options? }`, where `currentValue` is a string or boolean. Select `options` contain `{ value }` entries or groups of `{ options: [{ value }] }`. OpenClaw reads the accepted thinking level from the `thought_level` category or a recognized thinking key. An empty array removes the override; `category` may be omitted or null. Backends returning `void` keep the requested value. Return the snapshot only after the backend saves it; reject failed writes.

    New work on the session waits until `afterCreate` finishes. The callback receives a copy of the created state. A returned patch may contain only `pluginExtensions`, as the complete final value. If the callback or final write fails, the new row and transcript are rolled back unless something else changed them. `recoverMatchingInitialEntry: true` retries interrupted initialization when the stored trusted fields match exactly, and requires `afterCreate` to return a final patch.

    The callback's optional `initialization` handle is valid only during creation. Call `assertCurrent()` across awaited work. `assertRollbackCurrent()` is for the host's rollback path. Older hosts may omit the handle; features that need it must refuse instead of continuing. `initialization.prepareNativeToolPolicy(model)` checks the child's native execution environment and harness policy and returns its persistent web-search policy. It does not build tools, run hooks, or expose credentials.

    Use `runWithWorkAdmission(...)` when a plugin starts work on a persisted session. It rejects archived or replaced sessions, holds archive, reset, and delete until the callback completes, and passes an `AbortSignal` that you must forward to the agent run. A harness can name trusted execution delegates with the experimental `delegatedExecutionPluginIds` registration field. Delegates can run only an existing model-locked session and cannot mutate it. See [Agent harness plugins](/plugins/sdk-agent-harness#delegated-execution).

    Maintenance and repair plugins may use `deleteSessionEntry(...)` for one session entry and `cleanupSessionLifecycleArtifacts(...)` for scratch sessions. Pass `backupDir` to write a standalone SQLite backup, including cold transcripts, before deletion; when deleting several entries in one store, pass it on the first deletion only. Use a fresh directory; existing files are never overwritten. `resolveSessionStoreBackupPaths(...)` lists artifacts but is not a safe copy method. Pass `expectedSessionId` and `expectedUpdatedAt` to avoid racing a concurrent update; use `expectedSessionId: null` when the earlier snapshot had no session ID. These are not a general deletion API.

    For person-filtered disclosure, use `api.runtime.agent.session.withSessionEntriesAsync({ stores: [{ agentId, storePath, sessionKeys }], involvingProfileId, profileRelation, env }, consume)`.

    | Option               | Matches                                                                                                                                                   |
    | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `involvingProfileId` | An exact profile ID or merge alias that is the session's human owner (or trusted creator when no owner is set) or a direct participant. Not mentions.     |
    | `profileRelation`    | A numeric GitHub account target with relationship `owned` or `involving`; `involving` also matches mentions.                                              |

    Both options intersect when supplied together. Missing profiles, names, logins, and shortened references match nothing; an empty `involvingProfileId` matches nothing, and omitting it selects all. Personal hide/show state and Activity filters do not apply. The synchronous `consume(entries)` callback receives the selection: recheck config, groups, session IDs, and your own policy inside it, then serialize without awaiting. Returning a Promise is rejected. Person selection grants no viewer access and does not replace the publisher's own filters. See [session store entrypoints](/plugins/sdk-entrypoints#session-persistence).

    Use `resolveStorePath(...)` to resolve the store for a scope. To update one
    session, choose one of the [entry patch helpers](/plugins/sdk-migration/how-to-migrate#prepare-session-entry-changes)
    from `openclaw/plugin-sdk/session-store-runtime`.

    - When the change depends on the current entry, use
      `await prepareSessionEntryPatch({ storePath, sessionKey, prepare })`.
      The helper runs your callback once and commits the patch if the entry is
      unchanged. Returning `null` skips the write.
    - When you already have the patch, use
      `await applySessionEntryPatch({ storePath, sessionKey, patch, expected })`.
      Pass the expected session ID and lifecycle revision to guard against replacement.

    Both helpers include the commit. Call only one per update and await it before
    reading back the result.

    For raw transcript events, import `loadTranscriptEvents` from
    `openclaw/plugin-sdk/session-store-runtime` and call
    `await loadTranscriptEvents({ agentId, sessionKey, sessionId, storePath })`.
    Pass `storePath` for a non-default store. This returns the raw event list.
    Use Gateway history for the conversation a user can see.
    `loadTranscriptEventsSync` is deprecated.

    `formatSqliteSessionFileMarker(...)`, `parseSqliteSessionFileMarker(...)`, and `sqliteSessionFileMarkerMatchesSession(...)` support code that still receives a `sessionFile` field. A parsed marker identifies a SQLite transcript, not a filesystem path. New APIs should pass typed session identity instead.

    **Bundled integrations only.** The transcript helpers below belong to the
    private-local `openclaw/plugin-sdk/session-transcript-runtime` subpath.
    External plugins can read events as above or [post a session notice](/plugins/sdk-runtime#background-session-notices)
    through the host. The private subpath has no public TypeScript declarations.

    Bundled integrations identify a transcript with `{ agentId, sessionKey, sessionId }`.
    Use `resolveSessionTranscriptIdentity(...)` or `resolveSessionTranscriptTarget(...)`
    to resolve it. Read events with `readSessionTranscriptEvents(...)` or use
    `readSessionTranscriptRawDelta(...)` and `readSessionTranscriptVisibleMessageDelta(...)`
    for incremental reads. The `seq` from `readVisibleSessionTranscriptMessageEntries(...)`
    orders results and cannot resume a read. For related writes,
    [await `withSessionTranscriptWrite(...)`](/plugins/sdk-migration/how-to-migrate#await-locked-transcript-preparation).
    The older `withSessionTranscriptWriteLock(...)` is deprecated.

    For these identity-based operations, an omitted `storePath` selects `session.store` from the supplied `config`, or from the current runtime config. An explicit `storePath` takes precedence; incognito session keys always use isolated in-memory storage. The write lock keeps its selected store for the whole callback, even if config changes. `readLatestAssistantTextByIdentity(...)` and `appendAssistantMirrorMessageByIdentity(...)` follow the same rules.

    `readLatestAssistantTextByIdentity(...)` keeps the assistant text's whitespace and includes optional `openclawDelivery` facts (reply, voice, media, and TTS intent) from the same message. These facts grant no delivery authority; apply your own current-turn and reply-policy checks.

    `withSessionTranscriptWrite(...)` exposes `readMessageFacts({ idempotencyKeys })` for exact-key lookups without loading the whole transcript. Pass `activeBranchOnly: true` to exclude abandoned branches; the default includes every branch. Retained callbacks reject after the context closes. A returned identity is evidence, not execution authority.

    `appendSessionTranscriptMessageByIdentity(...)` appends a message that is already in the supported format. Do not create media-bearing user rows with top-level `MediaPath`, `MediaPaths`, `MediaUrl`, `MediaUrls`, `MediaType`, or `MediaTypes`. Channel ingress should pass ordered facts through `MsgContext.media` and let the host persist the user turn, which stores them under `message.__openclaw.media`.

    Native command adapters that deliver outside the reply dispatcher call `recordDeliveredCommandExchange(...)` from `openclaw/plugin-sdk/session-transcript-runtime` **after confirmed delivery**. Pass the `sessionKey`, optional `agentId`, `config` or `storePath`, the literal `commandText`, the visible `replyText`, a stable `commandId`, and a stable per-reply `replyId`. Capture `expectedSessionId` before sending; optional lifecycle and writer expectations and `assertCurrent` guard the target. The helper appends replayable user and assistant rows, creates the session if needed, stores the command once across replies, redacts login URLs and credential codes, and keeps `/btw` and `/side` ephemeral. It returns `ok: true` with the target and message ID, or `ok: false` with a reason; it does not send a message. Never use it for previews, failed sends, or ordinary model replies.

    When a native interaction also dispatches a command, use `scopeCommandTranscriptId(messageId, { channelId, accountId, conversationId })` with the dispatcher's message ID and conversation route for both replies, so the command is stored once. Distinguish the replies with `replyId`.

    A harness that supports `sessions_yield` calls `appendSessionYieldContext(...)` after a successful yield to store private resume context in the transcript. Pass the session target, `message`, and an `assertCurrent` callback that checks the current run. Do not append context for failed or revoked yields, and keep the private message out of tool results and display.

Read-only native session catalogs use `readSessionTranscriptCatalogPage({ agentId, sessionKey, storePath?, limit, cursor, sourceDomain, pluginId })` from the same subpath. It returns `{ items, nextCursor? }`, newest first; pass the opaque cursor to continue toward older items. Malformed or outdated cursors are rejected. The cursor is bound to the store and session. Items contain only nonempty user and assistant text from the chat display; tool calls, tool results, reasoning, and control lines are omitted. Text is not redacted, so review it before sharing, and long items set `truncated`. Each page scans at most 1,000 source messages, so a page can be empty and still return a cursor. Raw page reads are capped at 8 MiB; an oversized entry returns an error. Cold history must be restored by the source Gateway first. User senders become remote identities in the caller's plugin and domain namespace, using a verified numeric GitHub account ID when available and the source profile ID otherwise. The caller must authorize each session read; a cursor or identity claim never grants access. [Session Share](/plugins/session-share) uses this reader.

Catalog list publishers await `prepareSessionCatalogSourceActorProjector({ pluginId, sourceDomain, actors })` from the same subpath after selecting a page, then call the returned function for each actor synchronously, in publication order. Only human creators with `source: "profile"` resolve to local profiles, and the resulting claims grant no access. Prepare a new projector for each page or request. The synchronous `createSessionCatalogSourceActorProjector` is deprecated. See [catalog identity preparation](/plugins/sdk-migration/how-to-migrate#prepare-session-catalog-identities).

    A harness host may provide `hostCapabilities.prepareContextMedia({ message, maxChars })` to rebuild document text and images from stored user media. `maxChars` must be finite and limits extraction per file. Fit the returned text, attachment notes, and images into the native context budget, and send image bytes through the native input path. Normal local-root, URL, MIME, byte, page, and image limits apply. If the host lacks this capability, fail attachment restoration explicitly instead of silently dropping the saved input.

    For an existing session, use `appendSessionTranscriptMessageByIdentityStrict(...)` for one message or `appendSessionTranscriptMessagesByIdentity(...)` for an atomic ordered batch. `storePath` follows the rules above. Strict append returns `kind: "result"`, `kind: "suppressed"` when message preparation declines the append, or `{ kind: "rejected", reason: "session-rebound" }` when the expected session no longer matches. A batch rejects if its session changed and writes the whole group once or not at all.

    A harness host may provide `hostCapabilities.annotateCurrentUserTurn(...)` for the current prompt. It accepts only `mirrorIdentity`, `upstreamUserText`, `mirrorOrigin`, and `mirrorSourceFingerprint`. Call it after the native prompt is accepted and outside transcript write locks. It cannot change content or annotate history, and it rejects if the session, writer, message, or source fingerprint changed. Repeating identical data is a no-op. Treat a missing capability or a conflict as a refusal; do not substitute a generic append. Context-excluded prompts cannot be annotated. A harness reuses the host's persisted prompt instead of appending its own copy. If annotation is unavailable, leave the host row unchanged; if the row disappears, do not recreate it from the native transcript.

    `readSessionTranscriptRawDelta(...)` returns a bounded `page`, `reset`, or `missing` result. Pass the opaque `page.cursor` into the next call. Appends keep the cursor valid; transcript replacement returns `reset` with a new cursor. Pages default to 1,000 events and 1,000,000 serialized bytes, up to 10,000 events and 64 MiB. When the next event alone exceeds `maxBytes`, the page is empty and reports `requiredBytes`; retry with at least that limit up to 64 MiB. Larger events need the complete-read API. A cursor never grants access.

    `readSessionTranscriptVisibleMessageDelta(...)` uses the same shape over the active message branch. Context engines import it from `openclaw/plugin-sdk/context-engine-transcript-runtime`; see [Context engine transcript cursor](#context-engine-transcript-cursor). Entries from it and from `readVisibleSessionTranscriptMessageEntries(...)` carry `supersedesEntryId` as described in [Entries](#entries).

    `openclaw/plugin-sdk/session-store-runtime` no longer exports the whole-store and transcript-path bridge or the `loadSessionStore` and `saveSessionStore` aliases; see the [supported-plugin cutoff](/plugins/compatibility#session-store-bridge-retirement). The subpath, scoped entry helpers, and `resolveStorePath(...)` remain. Pass `agentId` to row operations explicitly.

    Use the scoped entry helpers for session metadata and the transcript identity helpers for transcripts. Workflows that need file artifacts should use the archive surfaces.

  </Accordion>
  <Accordion title="api.runtime.agent.defaults">
    Default model and provider constants:

    ```typescript
    const model = api.runtime.agent.defaults.model; // e.g. "gpt-5.6-sol"
    const provider = api.runtime.agent.defaults.provider; // e.g. "openai"
    ```

  </Accordion>
  <Accordion title="api.runtime.worktrees">
    Managed worktree creation, release, and removal run inside the Gateway that
    owns the state directory, or offline when no Gateway is running.

    If another live Gateway or embedded run owns the state, these calls reject
    with `code: "OWNER_UNAVAILABLE"` before changing anything. Run the plugin
    operation inside that Gateway, or stop the Gateway and wait for embedded runs
    to finish before retrying. The synchronous commit guard for `create` cannot
    cross RPC. Checkout-root and metadata inspection stay read-only.

  </Accordion>
  <Accordion title="api.runtime.sandbox">
    Inspect the effective sandbox workspace authority for an agent session.

    ```typescript
    const authority = api.runtime.sandbox.resolveWorkspaceAuthority({
      config: cfg,
      agentId,
      sessionKey,
    });

    const liveAuthority = await api.runtime.sandbox.prepareWorkspaceAuthority({
      config: cfg,
      agentId,
      sessionKey,
      workspaceDir,
      confinedToolNames: ["my_plugin_safe_tool"],
    });
    ```

    The result reports whether this session is sandboxed, whether its workspace
    is unavailable, read-only, or writable, and an optional `confinementError`
    when the effective Docker, tool, session, browser, or elevated policy can
    escape that workspace. Use this for host-owned delegation decisions that
    must not grant a worker more authority than its caller. It is an attestation
    helper, not a replacement for checking the caller's own authorization.

    `prepareWorkspaceAuthority(...)` performs the same policy check and also
    prepares the Docker sandbox for `workspaceDir`. It rejects a hot container
    whose live config hash does not match the requested mounts or policy. Pass
    only exact tool names whose registered implementations the calling plugin
    confines; wildcard prefixes do not prove tool ownership.

    `prepareWorkspaceAuthority(...)` and `resolveSandboxContext(...)` from
    `openclaw/plugin-sdk/agent-harness-runtime` must run in the process that owns
    the state directory. With sandboxing disabled they do nothing, and read-only
    session classification works from any process. With sandboxing enabled,
    another live Gateway or embedded run causes
    `code: "GATEWAY_STATE_OWNER_REQUIRED"` before any sandbox change, including
    when ownership is lost during preparation. Run the call inside that Gateway's
    plugin runtime, or stop the Gateway and wait for embedded runs to finish,
    then retry. Standalone SDK callers run locally when no Gateway is running.

  </Accordion>
</AccordionGroup>

Session Share uses the optional node catalog commands
`openclaw.sessions.catalog.list.v1` and `openclaw.sessions.catalog.read.v1`,
allowed on the receiver and advertised and approved on the source. Node list
accepts `profileRelation` and `includeOriginalPath`; read accepts
`profileRelation`. The only source target is
`{ type: "github-account", id: "123" }`, with relationship `owned` or
`involving`. The Gateway pair is `session-share.catalog.list/read`, advertised
in `features.methods`; its list accepts `profileRelation` but not
`includeOriginalPath`. Receivers use the catalog pair when advertised and the
older list/read pair otherwise. These selectors narrow publication, not reader
authority. See [Session Share](/plugins/session-share).
