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

Authenticated commands bound to an admitted conversation may use
`ctx.runtimeContext.setPermissionModeV1({ permissionMode })`.
The host binds the requester, exact session ID, and captured lifecycle revision;
the callback accepts no replacement target or revision. It uses the ordinary Gateway `sessions.patch` authority and
permission-change owner, including administrator requirements for Full access and
retirement of a captured native run. The callback expires with the invocation.
Declare `activeRunSafe: true` on a control command whose handler can run beside
an active session turn, or use an argument predicate to select only its safe
subcommands. This lets authorized text invocations reach the same
control owner as native commands; a result that continues agent work still
acquires an ordinary turn.

Plugin command handlers receive request-bound capabilities through
`ctx.runtimeContext`. When the command is bound to a current session,
`ctx.runtimeContext.compactCurrent()` runs the same manual compaction
pipeline as `/compact`, including native agent-harness completion and session
token accounting:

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

This general capability is available to every plugin command, not only Codex.
The host gates it to the current invocation and exact bound session generation.
The capability is absent when no current session is bound; a retained callback
rejects calls after the handler settles. Do not retain it or reconstruct
compaction with session-store patches and harness calls. The result contains
`compacted`, optional `reason`, and optional `tokensBefore` and `tokensAfter`
snapshots; OpenClaw owns all persistence and lifecycle coordination.

Opted-in authorized commands may also use [command-scoped native children](/plugins/sdk-runtime/background-work#command-scoped-native-children) through `ctx.runtimeContext?.subagents`.

Commands that declare `requiredScopes: ["operator.pairing"]` can use
`ctx.runtimeContext?.devicePairingV1` for manual device pairing. Its `list()`,
`approve(requestId)`, and `reject(requestId)` methods use the Gateway's
manual-pairing authorization and lifecycle. The host captures the admitted
scopes and authenticated device identity; callers cannot supply replacements.
The list is filtered for a non-admin device-token caller, and approval cannot
grant operator scopes above the caller's ceiling. A verified channel command
owner retains the existing node-pairing flow with an `operator.pairing` ceiling.
The capability expires when the command finishes. If it is absent, report that
manual device pairing is unavailable; do not fall back to raw pairing storage.

## Auth-profile resolution

The experimental `openclaw/plugin-sdk/agent-runtime` entrypoint exports
`resolveApiKeyForProfile(...)`. Its optional synchronous
`validateOAuthCredential` callback runs for every OAuth candidate before the
credential is used, adopted, persisted, or returned, including a legacy
`provider:default` fallback. Return normally to accept the credential; throw to
reject it.

Stored credentials are validated before refresh, and refreshed credentials are
validated before persistence. If fallback is allowed and every permitted
candidate is rejected, resolution preserves the original selected-profile
refresh failure. Rejection during active refresh settlement can terminally
fence that credential generation and require reauthentication. Omitting the
callback preserves existing behavior. Set `allowProfileFallback: false` when
the selected profile represents an account boundary that must not rotate to a
different configured profile.

## Session visibility

`openclaw/plugin-sdk/session-visibility` is a private-local subpath for official
plugins. Its declarations are not included in the published SDK. Third-party
plugins should use supported public SDK entrypoints instead of importing this
subpath.

Official plugins that show session previews to an agent can use
`createSessionHistoryVisibilityGuard`. Pass the runtime config, admitted
requester agent and session, and sandbox state. It reuses the core history
authorization decision without recording filtered rows as direct history
attempts. Exact stored child lineage and authenticated creator reads remain
available for eligible sessions. Host-admitted invocation read caps apply before
scoped shares or ordinary visibility, including the agent-only scope of
conversation-scribe runs.

For a row selected by a trusted session reader, await `guard.checkRow(row)` and
inspect `allowed`. Include its physical `agentId`, transcript `sessionId`, and
canonical `archived` boolean. A scoped share requires `archived: false` and
authorizes only the shared transcript. Selected row keys are literal. The helper
does not preload a session roster. Filter denied rows before creating previews
or caching projections shared with other callers.

The existing `createSessionVisibilityGuard(...).check(sessionKey)` and
`createSessionVisibilityRowChecker(...).check(row)` contracts remain unchanged.
Visibility filtering does not replace the session-store operation's existing
lifetime or mutation checks.

## Session transcript hydration

Use `await SessionManager.openAsync(target, cwd?, contextLimits?, signal?)` from
`openclaw/plugin-sdk/agent-sessions` to load an existing SQLite transcript.
`openBoundedAsync(target, { maxBytes, maxEvents, cwd?, onTruncated?, signal? })`
loads the selected active branch, and `openDetachedBoundedAsync` returns the same
selection without persistence. File-backed SQLite reads run on the history worker.
The synchronous getters consume the prepared view without reading storage.

Public SessionManager getters preserve local entry and message mutation behavior:
they detach selected hydrated entries before exposing them; already-admitted immutable
append payloads retain their existing sharing contract. Internal hydration,
actor reads, and initial model-context preparation share immutable transcript
payloads. Extension context hooks still receive writable message copies. Neither
editing a getter's local view nor editing hook messages changes retained actor history.

Full reads transfer bounded chunks from one committed SQLite snapshot without
truncating the transcript to fit the worker. The caller still holds the complete
result in memory; use the bounded methods when the complete history is unnecessary.
Cancellation and failed transfers leave the current view intact and join worker cleanup.

`await manager.setSessionTargetAsync(target, signal?)` replaces a prepared view.
It rejects if the manager changes while reading and leaves the current view intact
when preparation fails. `reloadPersistedTranscriptAsync(signal?)` retains the
manager's runtime working directory. Targets are captured before waiting, including
relative store paths; a truncation callback cannot redirect later persistence.
The binding also retains the resolved state directory and supervisor mode. Later
environment changes do not redirect reloads or writes. `getSessionTarget()` returns
a defensive copy with these storage facts, without unrelated environment values.

These readers do not create a missing database or repair its schema. The session
creation owner must prepare storage first. An existing database with an empty
transcript retains lazy header initialization until its first append. Incognito
SQLite remains with its process-local owner. `SessionManager.inMemory()` stays
synchronous and does not access SQLite.

The synchronous `open`, `openBounded`, `openDetachedBounded`, `openModelContext`,
`setSessionTarget`, and `reloadPersistedTranscript` methods are deprecated
third-party compatibility variants. They will be removed in a later stable
release after the deprecation period. Runtime code should await their
asynchronous counterparts.

## Awaited transcript mutations

Await `appendMessageAsync`, `appendCustomEntryAsync`, `appendSessionInfoAsync`,
and the other `Async` persistence methods before using the resulting view or
publishing dependent work. File-backed writes reuse the shared SQLite worker,
preserve per-session FIFO ordering, and adopt the committed result before the
promise resolves. User and custom messages and `beforeFreshMessageCommit` use
this same worker path. Incognito retains its process-local persistence owner;
its awaited API preserves the same completion ordering.

The low-level `persistAsync` retains its raw persistence contract and does not add
the supplied entry to the loaded tree. It does not prepare a replacement view;
use an append method or explicitly await `reloadPersistedTranscriptAsync()` afterward.
`branchAsync` and `resetLeafAsync` prepare navigation in queue order without
writing a leaf record by themselves. The synchronous `resetLeaf()` remains a
supported in-memory operation.

Synchronous persistence methods retain their immediate return values for
third-party plugins and warn once per method per process. They will be removed
in a later stable release after the deprecation period. See the [migration table](/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence)
for every replacement, return value, and the additive extension and provider
replay APIs. Transcript formats, schemas, and update behavior are unchanged.

## Native assistant persistence

Assistant producers should reuse the committed row's `idempotencyKey` as the
live `assistant` event's `itemId`. The Gateway retires that exact occurrence
when its run-owned commit is published, including corrections that arrive
after persistence. Separate occurrences need separate identities even when
their text is identical.

Bundled native harnesses that publish committed assistant rows with
`publishSessionTranscriptUpdateByIdentity` from the private-local
`openclaw/plugin-sdk/session-transcript-runtime` subpath can include
`update.assistantItemIds`. These are the exact `assistant` stream item IDs whose
live display the committed row replaces or supersedes. Capture the IDs before
awaiting persistence, and publish only after the row commits or an exact
persistence receipt for an identical earlier write confirms it. An empty array still identifies a
native row with no preceding streamed item. The persisted row's existing
idempotency key also identifies a later stored assistant frame.

This field is display provenance, not terminal or run authorization. Existing
session and run ownership checks still apply. It is internal to the host's
transcript notification path: do not put it in the persisted message or public
gateway events. Independently owned keyed commentary and async rows omit it.
When steering commits a completed item, include only that item's ID; a later
unfinished item remains live even if its text repeats the committed row.

The Gateway does not infer ownership from text. An unkeyed producer's text
stays in the live tail until an identity-bearing commit can own it or the run
terminates. Such a producer can temporarily show a duplicate durable row;
the Gateway favors preserving unsaved text over guessing which occurrence to hide.

### Channel delivery mirrors

For a settled `channel-final` delivery, the private-local helper
`appendAssistantMirrorMessageByIdentity` accepts an optional `sourceRunId` from the producing run. Pass it when a queued
answer can settle after another assistant message has been committed. The helper
correlates matching text with an uncorrelated assistant occurrence in that run,
in transcript order, so repeated answers retain distinct identities.

The delivery receipt remains stored. For text-only replies, `chat.history`
presents the correlated answer once; rows with media facts or displayable
non-text content remain visible. This does not change provider replay. A run ID
is provenance, not write authorization; the existing session checks still apply.
If no source run is supplied, correlation retains the latest-message behavior.

SQLite resolves delivery idempotency keys through their index independently of
run correlation. Run correlation reads assistant messages from the producing
run's indexed input onward; for a legacy run without that input identity, it
searches only the most recent 4,096 transcript events. Settle those legacy
deliveries promptly rather than relying on a full-history text search.

Media mirrors retain full references in delivery facts while displaying compact
filenames. Source correlation uses the authored caption before filename expansion,
so media and plain answers with identical captions consume distinct occurrences
in run order. Unkeyed mirrors suppress an exact text-and-media repeat; different
attachments with the same filename remain distinct. Keyed replay rejects changed
media references for rows that record them. Earlier fieldless mirrors replay their
original text and delivery facts without rewriting stored bytes; their
filename-only representation cannot distinguish same-basename attachments.

## Bounded model context

Use `await SessionManager.openModelContextAsync(...)` from
`openclaw/plugin-sdk/agent-sessions` with optional `limits: { maxBytes, maxEvents }`.
Bounded reads are strict by default. The reader measures projected payload bytes
in SQLite before loading them and selects a recent context with its latest
compaction or reset boundary. It preserves
tool-result ownership and rejects a limit that cannot retain the newest complete
frame or required boundary. Stored transcripts stay unchanged. Omitting `limits`
keeps the full selected context. Async reads retain admission, anchor, and
cancellation checks. Background model views should pass bounded limits, because an
unbounded read of a very large session can exhaust the transcript worker.

For a temporary model-only view, callers may explicitly add
`toolResultOverflow: "omit"` to `limits`. Under byte pressure, the reader replaces
tool-result bodies with omission notices before selecting a bounded suffix, so
earlier goals and constraints can remain in context. It omits only bodies whose
savings help the view fit, before loading those bodies from SQLite. Each notice
identifies the tool, call, and original projected event size. If dropping a prefix
makes retained bodies affordable again, the reader restores the newest ones that
fit. Tool-call arguments and owned call/result frames remain intact.

This is a lossy model view, not a full-fidelity history API. It does not rewrite
stored transcripts or change evidence and fork readers. Preferring earlier
requests over result bodies changes retention and may change reusable prompt
prefixes. The same byte/event limits, required boundaries, and tool-result
ownership checks still apply. Reads
still fail if required user messages, call arguments, summaries, or event counts
cannot fit, or result ownership is ambiguous. Omitting `toolResultOverflow`
preserves strict bounded-read behavior.

## Scoped session visibility

`createSessionVisibilityChecker` from
`openclaw/plugin-sdk/session-visibility` supports narrow host-owned session
grants through `registerScopedAccessProvider(syncProvider, { resolveAsync })`.
Both callbacks receive `{ action, requesterSessionKey, targetSessionKey }` and
return `{ expectedSessionId }` only for an authorized, exact session incarnation,
or `undefined` when no scoped grant applies. The optional `resolveAsync`
callback returns a promise. Providers own matching the action and both session
keys against current authoritative state.

Session tools await `createSessionVisibilityChecker.resolveScopedAccessAsync(...)`.
For each registration, it uses `resolveAsync` when supplied, otherwise the
synchronous provider. Providers run in registration order. An empty, invalid,
or rejected async result does not retry that registration's synchronous callback;
other registered providers and then ordinary visibility policy still apply.
Incognito targets cannot receive scoped grants.

The direct checker's `check(...)`, the guard's `check(...)`, and
`resolveScopedAccess(...)` remain synchronous and call the synchronous provider
afresh. Existing external callers keep this contract. Older hosts ignore the
optional registration argument, so plugins supporting those hosts must retain
a fresh synchronous implementation; an asynchronously populated startup cache
is not a replacement.

One registration owns both callbacks. Its returned cleanup function unregisters
both. Re-registering the same synchronous function replaces that registration
without changing its position; an old cleanup function cannot remove the
replacement. Async resolution checks the exact registration after awaiting it
and discards results from an unregistered or replaced owner. Newly registered
providers participate only in subsequent resolutions. Wire cleanup into the
plugin's existing runtime lifecycle and revalidate plugin-owned authority after
the provider's own awaited work.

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

The cursor is opaque. Store it and pass it back unchanged; it identifies a
position only and never grants access to a session. A cursor is bound to one
agent, session ID, and transcript generation. Linear appends, including
compaction rows, keep it valid, so a steady-state read costs time proportional
to new messages. Reset rows keep default cursors valid; reset-window cursors
handle them as described under [Reset-window start](#reset-window-start). Defaults are 1,000 messages and 1,000,000 bytes;
caps are 10,000 messages and 64 MiB.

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
runtime-context and system-update `carriers` in model history. Thinking/model
changes, custom bookkeeping, labels, and session information do not interrupt
the group. Other messages, background-result placements, compaction, reset, and
branch-summary boundaries do. Prompt-update carriers retired by a later system-prefix
restart, compaction, or reset are omitted; retained runtime-context facts remain available.
Results follow requested ID order, with duplicates returned once. Missing,
inactive-branch, non-user, and admission-fenced IDs are omitted. The admitted
current turn itself stays readable by its entry ID, so an engine that imported it
while compacting mid-turn can restore its metadata; entries after it stay fenced.
Carriers never come from another branch or turn. This is an identity-based read, not a text
search or permission to restore compacted messages.

The read uses the existing transcript owner, including memory-only sessions,
and preserves current-turn admission and database-lifetime checks. Durable reads
run in the existing history worker or the inherited write lock's ordered worker.
There are no direct transcript-file reads. The cumulative uncompressed source
budget includes users and carriers; overflow rejects the entire read rather than
returning partial context. The default is 8 MiB, capped at 64 MiB, with at most
10,000 requested IDs. Unavailable storage and stale admission throw instead of
being reported as an empty successful read.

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
then `anchor_missing` or `anchor_moved`. For a reset-window cursor, a newer reset
therefore wins over a rewrite or generation change that happened before the
read, because the fresh cursor already starts in the new window and the engine
must retire the old one rather than reconcile it. Resets are compared by their
entry ID across generations, since raw positions restart when the generation
changes.

A reset always returns a cursor that starts a complete drain. Because entry IDs
are stable, a bulk ID match after the drain is cheaper than per-entry lookups.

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

Reset-window cursors stay reset-aware. When a newer reset appears, the next read
returns `reset` with reason `session_reset` and a fresh reset-window cursor,
even if the engine has not yet handled its reset lifecycle hook. Pass the same
`start` on every read: a reset for a readable reset-window cursor keeps that
mode, but a malformed cursor (`invalid_cursor`) cannot report its mode, so its
fresh cursor follows `start`.
Retained-tail entries keep their original `seq`, so ordinals skip the excluded
pre-reset messages.

### Current-turn fence

When an engine declares `currentTurnFence: "before-current-turn-entry-v1"`, the
host runs `bootstrap`, maintenance, and `assemble` for an admitted turn under a
read fence. Inside the fence, a read returns only messages before the admitted
user entry, and its cursor stays before that entry. The host later supplies the
turn through `commitTurn`, and the next read resumes from the fenced cursor.
Reset-window starts inside the fence use the latest reset before the admitted
entry.

If the stored cursor is already at or past the admitted entry, or saw a reset
after it, for example because the engine read the transcript outside the fence
during the same turn, the read throws `SessionTranscriptReadFenceError`. Keep the stored cursor and
let the error propagate: the host then uses the legacy context path for that
logical turn and tries the engine again on the next one.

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
  map each copy to the entry it immediately replaced through this field instead
  of matching content; repeated rewrites form a chain. Plain appends, and copies
  made by rewrites before this field existed, have no marker.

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

    Each call owns a detached execution lifetime, so deferred turns can continue after the triggering request completes. During reversible suspension, calls from an admitted request can continue; other calls wait for admission to reopen. Pass `abortSignal` to cancel that wait or the turn.

    The caller owns `terminalReplyExpectation`: `"required"` for a normally requested response, `"optional"` for optional work, or `"result-required"` for internal work that must return a result. External turns may explicitly finish with an entire final that trims to uppercase `NO_REPLY` under either default reply expectation. The terminal producer prepares the full payload once and publishes `meta.terminalReply`; delivery consumes that fact without reparsing text. Producer preparation strips one literal leading `NO_REPLY\n`, preserving the remaining bytes as visible text. Otherwise, a standalone `NO_REPLY` on the last non-empty line is removed and the preceding answer is delivered; whitespace around that final line is allowed. Lowercase, punctuation, quoted or JSON forms, and inline or mid-text mentions are ordinary visible text. Internal result-required turns need a completed current-source final result, not a silent payload or progress update. `NO_REPLY` discards anything written this turn that was not sent, so send confirmations before ending silently. Empty output is not silence: recovery after settled tools uses a tool-free finalization pass rather than repeating completed actions.

    For stored assistant text without an authoritative display or final-result fact, `openclaw/plugin-sdk/reply-runtime` exports `isSilentReplyText(text?: string)`, which checks only `text?.trim() === "NO_REPLY"`. It has no custom-token parameter. `reply-chunking` no longer exports silence helpers, and the memory-host runtime no longer re-exports them. There are no compatibility aliases; live delivery must use producer-prepared output rather than this stored-text helper.

    If your adapter delivers a final reply before the run returns, provide `resolveReplyDelivery(minimumAssistantMessageIndex?)`. Return `"delivered"` for a confirmed final to the current source, `"pending"` while its transport owns delivery or the outcome is uncertain, and `"missing"` when no final was delivered. Bind observations to this run and input; exclude earlier-input receipts when the supplied lower bound advances. Collecting a block, showing a preview, or writing an external channel's transcript is not a delivery receipt. Observation failures retain pending custody instead of authorizing another reply.

    Existing plugins that do not supply `resolveReplyDelivery` retain caller custody when the runtime hands a nonempty answer block to `onBlockReply`. [Block replies](/concepts/streaming#block-streaming-channel-messages) are normal channel messages, not previews. The runtime treats this compatibility handoff as `"pending"`, never `"delivered"`: it prevents duplicate recovery without proving delivery or making the response optional. A callback that throws or rejects retains uncertain custody because it may already have sent the reply. Reasoning, commentary, status/progress notices, empty blocks, and `onPartialReply` previews do not establish this custody.

    An explicit `resolveReplyDelivery` always takes precedence. If `onBlockReply` only collects output, updates a preview, or fails before sending, return `"missing"` when the adapter can confirm that no source transport owns a final response; this permits required recovery. Migrate delivery adapters to the observer so they can report actual receipts and uncertain sends. The block callback returns no delivery result, so a generic rejection alone does not authorize recovery. Legacy custody is scoped to the run and assistant-message index, retired for later inputs and on cancellation or completion; blocks without an index apply only to the initial input.

    When a turn acts for a group conversation it was not started from, pass that conversation's session key as `toolPolicyCeilingSessionKey` (also accepted by `runCommandFromIngress`). The host reads the session's recorded group, channel and space when the run starts and applies that group's tool policy, including its `toolsBySender["*"]` entry, on top of the run's own policy. It only removes tools: the run's own restrictions still apply, and sender-specific entries of the other conversation are not used. Direct-message sessions and sessions without group facts add no restriction. Hosts released before this input ignore it.

    The optional `githubPublicationAvailable` input shipped in 2026.9.4 is deprecated and ignored. Remove it from plugin calls: the host checks the current session and Gateway for every attempt. The SDK accepts the old input until a separately announced ordinary stable removal release; it does not grant or disable publication tools.

    `resolveCliBackendDispatchEligibility({ provider, model, agentId, authProfileId, config, agentDir, workspaceDir })` shares the embedded runner's CLI-backend dispatch decision (route, the backend's declared `subscriptionAuthDispatch` capability, stored credential mode — honoring an explicitly pinned `authProfileId`) with callers that opt embedded runs into `cliBackendDispatch: "subscription-auth"`. It returns `{ provider }` when the run would execute through the CLI backend and `undefined` when it stays on the direct passthrough, so callers can budget timeouts for the run that will actually execute.

    Raw calls using this CLI opt-in keep the saved session fallback for same-agent child model selection. Explicit and configured child models still take precedence.

    `resolveThinkingPolicy(...)` returns the provider/model's supported thinking levels and optional default. Provider plugins own the model-specific profile through their thinking hooks, so tool plugins should call this runtime helper instead of importing or duplicating provider lists.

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

    The result is `{ agentId, sandbox: { mode, source, sandboxed? }, tools }`. Each blocked tool names one stage: `deny` (an explicit deny entry, which wins over earlier exclusions), `harness` (the harness or CLI backend does not expose OpenClaw tools), `model` (the model has no tool support), `sandbox` (sandbox tool policy), `profile`, `provider-policy` (`tools.byProvider`), `allowlist`, or `session` (group, sender, subagent, or inherited policy). `source` names the config path that removed the tool, and `fix` gives a generic remedy. An agent query (no `sessionKey`) covers configured policy only; a session query adds that session's model, harness, and sandbox, and matches group and account tool policy through the session's delivery route. Plugin manifest tool-profile grants apply as they do for real runs. `sandbox.mode` and `sandbox.source` report the agent's sandbox setting, so a plugin whose tool factory refuses sandboxed runs can explain that gate in its own words. The call is read-only and does not grant access.

    `normalizeThinkingLevel(...)` converts user text such as `on`, `x-high`, or `extra high` to the standard stored level before checking it against the resolved policy.

    `resolveSessionCatalogCreateTarget(...)` is the supported synchronous policy interface for trusted native plugins that implement `SessionCatalogProvider.resolveCreateSession`. It selects the first candidate model routed to the requested runtime and allowed for the requested or default agent. It returns `undefined` when no candidate satisfies both policies. Use this helper instead of importing or duplicating core model-selection policy in a plugin.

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

    Prefer `getSessionEntryAsync(...)`, `getSessionEntryByIdAsync(...)`, `prepareSessionEntryPatch(...)`, or `upsertSessionEntry(...)` for session workflows. These helpers address sessions by agent/session identity so plugins do not depend on the legacy `sessions.json` storage shape. Use `preserveActivity: true` for metadata-only patches that should not refresh session activity, and `replaceEntry: true` only when the callback returns a complete entry and deleted fields must stay deleted. Doctor and migration paths can combine `fallbackEntry`, `skipMaintenance`, and `requireWriteSuccess` for one atomic repair of the underlying store.

    The deprecated synchronous `listSessionEntries(...)` accepts `projection: "list"` for metadata-only scans. Its default remains `"full"`. The list projection omits saved `skillsSnapshot`, `systemPromptReport`, and `sessionDiffBaseline` payloads; never write a projected entry back as a complete replacement. New asynchronous callers should use the existing metadata-only `listSessionEntriesAsync(...)`.

    `listSessionCatalogEntries(...)` from `openclaw/plugin-sdk/session-catalog` uses metadata entries in its direct-listing fallback, matching the Gateway-supplied catalog snapshot. Consumers needing saved snapshots should read that session with `getSessionEntryAsync(...)`.

    Both async getters are also exported from the existing `openclaw/plugin-sdk/session-store-runtime` subpath. They return the complete public entry projection, excluding host-private fields, or `undefined` for a missing entry. The by-ID result includes `{ sessionKey, entry }` from the same selected owner. An explicit `storePath` selects that physical store; an omitted path inside a host-supplied incognito scope retains that scope. Managed runtime calls reject if their plugin owner retires while the read is pending. Returned metadata does not authorize a later effect; revalidate the caller's current authority at that boundary. The SDK and runtime `getSessionEntry(...)` getters are deprecated in favor of `getSessionEntryAsync(...)` and remain supported through 2026-12-31, with removal in the first January 2027 stable release. Their synchronous behavior remains unchanged during the migration window. The existing `readSessionUpdatedAt(...)` deprecation follows the same removal window; await `readSessionUpdatedAtAsync(...)` instead.

    By default, `getSessionEntryByIdAsync(...)` chooses the first visible exact ID match in session-key order, falling back to trimmed legacy IDs only when there is no exact match. Pass `orderBy: "updatedAt"` to choose the most recently updated match across exact and trimmed IDs, with session-key order breaking ties. Active Memory uses this option to preserve its most-recent-session selection.

    Incognito actor support is inactive preparation: ordinary unbound incognito calls still use the existing host-owned store and allocate no actor. Explicit host bindings exercise the actor arm; fresh selected absence remains distinct from an ended retained actor. `rethrowIncognitoSessionError(error)` preserves those typed refusals in optional-read error handlers. Active Memory awaits entry, eligibility, and status preparation and does not turn actor loss into empty recall. No schema, retention, or update migration is introduced.

    When patch authority can change while preparation awaits, use `authority: { kind: "host", assertCurrent }` for a live, database-free owner check, or pass the host-provided prepared source as `authority: { kind: "source", source }`. The worker compares the captured entry and rechecks authority before commit; conflicts reject without replaying preparation. The legacy `patchSessionEntry` and transaction-local callback guard remain deprecated compatibility adapters. See [session entry migration](/plugins/sdk-migration/how-to-migrate#prepare-session-entry-changes) for data-only patches and the retained incognito/cross-store routes.

    For native conversation controls, await `getConversationSessionAsync(...)` from `openclaw/plugin-sdk/session-store-runtime` to read the current recorded binding for one transport address. Supply `agentId`, `channel`, `accountId`, `kind` (`direct`, `group`, or `channel`), and the ingress `peerId`; optional `threadId` selects an exact thread. Optional `storePath` and `env` select the same agent store as other session helpers. It returns `{ sessionKey, sessionId }`, or `undefined` when no current binding exists, and follows session resets without creating a session. It does not list active runs or infer a parent address. The synchronous `getConversationSession(...)` is deprecated. Targeted Stop dispatch can provide `replyOptions.isCommandTargetCurrent`, an in-process owner check awaited at the cancellation boundary. A false result rejects a stale target; cancelled owners cannot mark a replacement session aborted.

    `captureSessionEntryCurrentCheckAsync(...)` from `openclaw/plugin-sdk/session-binding-runtime` prepares public entry metadata and its original source together. Supply `fields` for the exact policy values the operation consumes, then await `assertCurrent()` or `isCurrent()` at the effect boundary after other awaited work. Current entry and conversation predicates run in one reader-worker snapshot. Session identity and lifecycle remain part of the predicate unless `matchGeneration: false` is explicitly selected. An optional `expected` entry rejects a changed selection during preparation. The returned entry is descriptive data; mutating it does not alter the retained guard. Call `release()` in the owning operation’s `finally` block after its last authority check. Pass `source` to typed worker-backed mutation authority, or `entryCurrent` to an owner that accepts a `SessionEntryCurrentCheck`; `source.assertScopeCurrent()` checks only live host ownership and does not replace an effect's current-row check. The never-stable `captureSessionEntryCurrentCheck(...)` facade has been removed; migrate to the awaited checks and prepared source above.

    `createSessionEntry(...)` creates a new stored session row and transcript. Its trusted `initialEntry` surface is deliberately narrow. A plugin may select an owned `agentHarnessId`; seed an owned CLI backend with `cliBackendId`, `model`, and `cliSessionBinding`; or seed a persistent ACP session with `acpBackendId` and `acpSessionBinding: { acpAgentId, agentSessionId }`. The ACP variant persists the supplied native agent session id through the shared SQLite ACP metadata owner so the first turn resumes that external session. The injected runtime restricts plugin-owned CLI and ACP sessions to the calling plugin's `plugin:<id>:` namespace; harness ids must be owned through `registerAgentHarness(...)`. These are ownership invariants, not a sandbox between in-process plugins. Creation rejects an existing row; `label`, `displayName`, and `spawnedCwd` are separate creation fields rather than trusted-entry patches.

    Optional `displayName` seeds the existing presentation field atomically with the new row. The host trims it and truncates it to at most 500 UTF-16 code units without splitting a surrogate pair; empty or whitespace-only input leaves it unset. Duplicate display titles are allowed and do not claim an addressable label. Explicit `label` values retain normal uniqueness validation and display priority. Reuse and interrupted-initializer recovery preserve all stored labels and title snapshots, including absent titles and older automatically assigned labels. This create-only input does not permit title changes through `initialEntry` or the `afterCreate` final patch, and is not a public `sessions.create` Gateway parameter.

    Before advertising an ACP-backed action, use `resolveAcpSessionAvailability(...)` from `openclaw/plugin-sdk/acp-runtime`. It applies the shared enablement, dispatch, allowed-agent, registered-backend, and backend-health checks; recheck it immediately before creating the session.

    ACP manager inputs accept an optional `agentId` identifying the OpenClaw session owner; `agent` selects the external harness. Carry the resolved owner from `resolveSession(...)` through subsequent calls, including controls and cleanup. `expectedOwnerKey` retains its parent-session meaning.

    Backends can advertise `ownerAwareSessions: 1` on `AcpRuntime`, including their lazy facade. This promises owner isolation for both `ensureSession(...)` and `prepareFreshSession(...)`. Their optional `agentId` and the handle's optional `agentId` preserve existing backend source compatibility. Qualified keys continue to work with older backends; bare sessions requiring isolation reject backends without the capability before effects. The logical `sessionKey` remains the SDK/tool identity. An optional `persistedHandle` is a projection for detecting old backend locators, not execution authority. Migration-required errors must propagate through reset and recovery without clearing metadata.

    ACP backends can return `AcpRuntimeConfigOptionResult` from `setConfigOption(...)`: a complete `configOptions` array of `{ id, category?, currentValue, options? }`, where `currentValue` is a string or boolean. Select `options` contain `{ value }` entries or groups of `{ options: [{ value }] }`. OpenClaw reconciles an already-selected thinking override from the accepted `thought_level` category or a recognized thinking key. Automatic model replay preserves a pending thinking value only when it is still current or selectable; explicit controls always use the accepted value. An empty array removes that override; omitted or null `category` is allowed, and backend defaults are not pinned. Existing third-party backends returning `void` retain requested-value persistence. Return the snapshot after backend persistence succeeds; reject failed writes.

    Creation holds the session lifecycle mutation fence through `afterCreate`, so new work waits for plugin-owned initialization to finish and pre-existing admitted work makes creation fail. The callback receives a clone of the created state. If it returns a patch, that patch may contain only `pluginExtensions`, and its value is the complete final `pluginExtensions` field. A callback or final-persistence failure rolls back the unchanged new row and transcript; guarded rollback preserves a row changed or claimed concurrently. `recoverMatchingInitialEntry: true` is only for retrying interrupted initialization when the persisted trusted fields match exactly, and recovery requires `afterCreate` to return a final patch.

    The callback's optional `initialization` handle belongs to this exact pending child, source incarnation, registry and creation lifetime. Use `assertCurrent()` across awaited preparation and writes; retained handles reject after readiness or closure. Only the host's registered rollback path can use `assertRollbackCurrent()`. Older hosts may omit the handle, so features requiring creation authority must refuse that path rather than fabricate a run.

    `initialization.prepareNativeToolPolicy(model)` checks the host-fixed child's native execution environment and harness policy, then returns its persistent web-search policy. The bounded native model selection is data, not authority to change the child or registry. This handle does not construct tools, invoke prompt hooks, provision requester resources or expose executors, approvals or credentials. Actual admitted runs own their available tools and live hooks; inherited native declarations remain metadata.

    Use `runWithWorkAdmission(...)` when a plugin starts work on a persisted session. The callback rejects archived or concurrently replaced sessions, keeps archive/reset/delete mutations coordinated through completion, and receives an `AbortSignal` that must be forwarded to the agent run. A harness may explicitly name trusted execution delegates through its experimental `delegatedExecutionPluginIds` registration field. Delegates can admit and run only an exact existing model-locked session; all session mutations remain restricted to the harness owner. See [Agent harness plugins](/plugins/sdk-agent-harness#delegated-execution).

    Maintenance and repair plugins may use `deleteSessionEntry(...)` for one scoped session entry, `cleanupSessionLifecycleArtifacts(...)` for lifecycle-owned scratch sessions, and `deleteSessionEntry({ ..., backupDir })` to complete a recovery snapshot before deletion. When repairing several entries in one store, pass `backupDir` on the first deletion only. The backup uses the verified SQLite snapshot owner, embeds retained cold transcripts, and publishes a standalone database without WAL or SHM sidecars alongside any legacy session index. Use a fresh backup directory; existing target files are never overwritten. `resolveSessionStoreBackupPaths(...)` remains an artifact inventory, not a safe file-copy protocol. Pass `expectedSessionId` and `expectedUpdatedAt` when deletion must not race a concurrent session update; use `expectedSessionId: null` when the earlier snapshot had no session id. These helpers are narrow repair/lifecycle surfaces, not a general store deletion API.

    For person-filtered disclosure, use `api.runtime.agent.session.withSessionEntriesAsync({ stores: [{ agentId, storePath, sessionKeys }], involvingProfileId, profileRelation, env }, consume)`. The optional `involvingProfileId` selects an exact source-local profile ID or merge alias, matching canonical effective human owners or direct profile participants; a trusted creator is the effective owner only when no owner is assigned. Mentions alone do not match `involvingProfileId`. The optional `profileRelation` takes a numeric GitHub account target and an `owned` or `involving` relationship; the latter also matches recorded mentions. Both selectors intersect when supplied together. These filters are distinct from Activity filters. Personal hide/show state does not change this selection. Missing profiles, names, logins, and shortened display references match nothing. Identity resolution respects the optional `env` scope. Omit `involvingProfileId` for an unfiltered selection; an empty value matches nothing.

    The host prepares selected stores off-thread and retains their physical sources through the synchronous `consume(entries)` callback. After the selected stores are prepared, the shared-state worker reads a fresh canonical profile snapshot without reusing resident catalogs or inherited inspection snapshots. Local identity changes invalidate that prepared selection. Final native reads select current session metadata after the last await. Profile and session reads are separate snapshots; an external profile commit after the profile snapshot is not covered by the local identity guard. After awaited preparation, revalidate current configuration, selected groups, exact session IDs, source/currentness checks, and other caller-owned policy inside that callback, then serialize without awaiting. Returning a Promise is rejected; returned metadata carries no authority after the callback. Person selection does not grant viewer access or replace the publishing plugin's explicit filters and safety exclusions. Neither the deprecated `listSessionEntries` nor the metadata-only `listSessionEntriesAsync` provides this person-filtered disclosure contract. See [session store entrypoints](/plugins/sdk-entrypoints#session-persistence).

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

    `formatSqliteSessionFileMarker(...)`, `parseSqliteSessionFileMarker(...)`, and `sqliteSessionFileMarkerMatchesSession(...)` are transitional helpers for code that still receives a legacy field named `sessionFile`. A parsed SQLite marker identifies a live SQLite transcript target; it is not a filesystem path. New APIs should carry typed session identity instead of marker strings.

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

    For the identity-based operations listed above, an omitted `storePath` selects `session.store` from the supplied `config` when the operation accepts one, otherwise from the current runtime config snapshot. An explicit concrete `storePath` takes precedence; incognito session keys always select isolated in-memory storage. The write lock pins its selected store for callback reads, appends, and queued publication, even if runtime config changes while the callback awaits. Public identities and targets remain pathless. `readLatestAssistantTextByIdentity(...)` and `appendAssistantMirrorMessageByIdentity(...)` use the same store-selection rules.

    `readLatestAssistantTextByIdentity(...)` preserves the selected assistant text's whitespace and includes optional validated `openclawDelivery` facts from that same persisted message. Recovery consumers can retain reply, voice, media, and TTS intent without reparsing removed directives. These facts do not grant delivery authority; callers still apply their current-turn and reply-policy checks.

    `withSessionTranscriptWrite(...)` exposes `readMessageFacts({ idempotencyKeys })` for exact-key lookups without loading the complete transcript when its index is current. Pass `activeBranchOnly: true` to exclude identities on abandoned branches; the default includes every branch. While projection repair is pending, the owner derives the same facts from raw history. Facts and writes retain the context’s captured session and store; retained callbacks reject after the context closes. Native-history repair can preserve an existing message’s original run attribution while leaving the append owner’s strict payload comparison intact. A returned identity is evidence, not new execution authority.

    `appendSessionTranscriptMessageByIdentity(...)` is a low-level append of a message already in the supported format. Plugins must not synthesize media-bearing user rows with top-level `MediaPath`, `MediaPaths`, `MediaUrl`, `MediaUrls`, `MediaType`, or `MediaTypes`. Channel ingress should pass ordered facts through `MsgContext.media` and let the host own user-turn persistence. A host-prepared persisted user message carries normalized ordered facts under `message.__openclaw.media`; the generic append API does not infer or repair legacy parallel arrays.

    Native command adapters that deliver outside the reply dispatcher use `recordDeliveredCommandExchange(...)` from `openclaw/plugin-sdk/session-transcript-runtime` **after confirmed delivery**. Pass the owning `sessionKey`, optional `agentId`, `config` or `storePath`, the literal `commandText`, the visible `replyText`, a stable `commandId`, and a stable per-reply `replyId`. Capture `expectedSessionId` before sending; optional lifecycle/writer expectations and `assertCurrent` preserve the bound target. The helper appends replayable user/assistant rows, initializes a previously absent session through the session creation owner, deduplicates input across replies, redacts login URLs and credential codes, and leaves `/btw` and `/side` ephemeral. It returns the transcript append result (`ok: true` with the target/message ID, or `ok: false` with a reason); it does not send a message. Never use it for previews, failed sends, or ordinary model replies that already own their transcript rows.

    When a native interaction also dispatches a command, use `scopeCommandTranscriptId(messageId, { channelId, accountId, conversationId })` for both replies so the command is stored once. Use the dispatcher's message identity and conversation route, not a separate trigger identity; distinguish the delivered replies with `replyId`.

    A harness that supports `sessions_yield` uses `appendSessionYieldContext(...)` after successful yield settlement to retain private resume context in the stored session transcript. Pass the session target, `message`, and an `assertCurrent` callback that checks the current run and settlement authority. The writer checks that callback again before appending the hidden context entry. Failed or revoked settlement must not append context; public tool results and display projections must omit the private message.

Read-only native session catalogs use `readSessionTranscriptCatalogPage({ agentId, sessionKey, storePath?, limit, cursor, sourceDomain, pluginId })` from the same subpath. It returns `{ items, nextCursor? }` in newest-first catalog order; the optional opaque cursor continues toward older items and malformed cursors are rejected. The reader resolves the configured session store when `storePath` is omitted and binds the cursor to the selected store and session. Only nonempty user and assistant text from the local chat display projection is included; tool calls, tool results, reasoning, and other non-conversation blocks are omitted. Standalone control lines removed by that projection are not catalog items; raw transcript reads retain the original source rows. Text preserves credentials and is bounded per item with `truncated` set when clipped. Review it before sharing; diagnostic exports retain their masking. Reads scan at most 1,000 source messages per page, so a page containing only omitted activity can have no items and still return a continuation cursor. Cursors from the earlier tool-inclusive projection are rejected with a reload message. Raw page reads are bounded to 8 MiB; an oversized entry returns an explicit error. Cold history requires restoration by the source Gateway; the catalog reader never opens a writer to restore it. User sender attribution is portable: source-local profiles become remote identities in the caller's plugin/domain namespace, using a verified numeric GitHub account ID when available and a source profile ID otherwise. Existing remote and observed identities remain portable. The caller must authorize each session read separately; a cursor or identity claim never grants access. [Session Share](/plugins/session-share) uses this reader for its paired-node publication.

Catalog list publishers await `prepareSessionCatalogSourceActorProjector({ pluginId, sourceDomain, actors })` from the same subpath after selecting a page. It prepares profile and verified GitHub facts in workers; call the returned function for each actor synchronously and in publication order. Only human creators stamped with `source: "profile"` resolve local profiles; the resulting remote claims never grant access. Prepare a new projector for each page or request so profile merges, display names, and primary GitHub accounts are refreshed. The synchronous `createSessionCatalogSourceActorProjector` is deprecated and remains available only for existing consumers. See [catalog identity preparation](/plugins/sdk-migration/how-to-migrate#prepare-session-catalog-identities).

    A harness host may provide `hostCapabilities.prepareContextMedia({ message, maxChars })` to reconstruct retained document text and images from stored user media. The host captures the current run's config, workspace, channel, account, and authority; preparation rechecks that authority across asynchronous work. `maxChars` must be finite and limits extraction for each file. Fit all returned text, attachment notes, and images into the native context budget, and deliver image bytes through the native input path. Preparation reuses ordinary local-root, URL, MIME, byte, page, and image limits without rewriting transcript rows or echoing channel media. An older host without this optional capability may still project ordinary text history, but attachment restoration must fail explicitly rather than silently omit the saved input.

    For an exact existing session, use `appendSessionTranscriptMessageByIdentityStrict(...)` for one message or `appendSessionTranscriptMessagesByIdentity(...)` for an atomic ordered batch. Both accept optional `storePath`: when omitted, the shared turn owner resolves it from the supplied `config` (or current runtime snapshot), session agent, and `env`; an explicit concrete path overrides `session.store`, while incognito keys retain their in-memory routing. Strict single append returns `kind: "result"`, `kind: "suppressed"` when message preparation declines the append, or `{ kind: "rejected", reason: "session-rebound" }` when the expected session no longer matches. A batch rejects if its session changed and inserts or repeats the whole group without duplicates, never a partial group.

    A harness host may provide `hostCapabilities.annotateCurrentUserTurn(...)` for its already-admitted current prompt. The operation accepts only `mirrorIdentity`, `upstreamUserText`, `mirrorOrigin`, and `mirrorSourceFingerprint`; the host fixes diagnostic run correlation. Call it only after native prompt acceptance and outside transcript write locks. It cannot select an anchor, replace content, or annotate history. It revalidates the live host, exact recorder, active admission, session/writer ownership, unchanged message and source fingerprint at commit, then refreshes the recorder's generation and publishes the same event ID. Identical provenance does not rewrite or publish again. Missing capability, conflicts and stale owners must remain refusals; do not substitute a generic append or infer provenance. This optional capability adds no required host-version field and does not change transcript cursor invalidation.

    The host owns annotation eligibility. Hidden prompts that participate in model context can receive this capability; context-excluded prompts cannot. A harness reuses an admitted prompt's persisted message and receipt instead of appending its own copy, both at native turn start and settlement. If annotation is unavailable, leave the host row unchanged; if it disappears, do not recreate it from the native transcript.

    `readSessionTranscriptRawDelta(...)` returns a bounded `page`, `reset`, or `missing` result. Pass the opaque `page.cursor` into the next call. Pure appends preserve the cursor, while transcript replacement returns `reset` with a new bootstrap cursor. Pages default to 1,000 events and 1,000,000 serialized bytes; callers may request up to 10,000 events and 64 MiB. When the next event alone exceeds `maxBytes`, the page is empty and reports `requiredBytes`; retry with at least that byte limit when it is no greater than 64 MiB. Larger individual events require the complete-read API. A cursor identifies position only and never grants access to another session.

    `readSessionTranscriptVisibleMessageDelta(...)` provides the same bounded bootstrap-and-resume shape over the host-owned active message projection. Context engines import it from the typed `openclaw/plugin-sdk/context-engine-transcript-runtime` subpath; see [Context engine transcript cursor](#context-engine-transcript-cursor) for cursor semantics, reset reasons, the reset-window start, and fence behavior.

    Entries from `readVisibleSessionTranscriptMessageEntries(...)` and `readSessionTranscriptVisibleMessageDelta(...)` include an optional `supersedesEntryId` only when a transcript rewrite re-appended that message. A rewrite (tool-result truncation, chat edits, or `rewriteTranscriptEntries()`) copies the active suffix under new entry ids, so a stored cursor whose anchor was replaced returns `reset` with reason `anchor_missing`. After rebootstrapping, map each copy to its previous entry through `supersedesEntryId` instead of matching content. The value is the immediately replaced entry id; repeated rewrites form a chain. Plain appends and messages re-appended by rewrites made before this field existed have no marker.

    The beta.5 whole-store and transcript-path bridge has been removed from `openclaw/plugin-sdk/session-store-runtime`, along with the package-root `loadSessionStore` and `saveSessionStore` aliases. The September 30, 2026 approved [supported-plugin cutoff](/plugins/compatibility#session-store-bridge-retirement) excludes `v2026.7.1-beta.5` and other releases still importing that bridge. The subpath, scoped entry helpers, and `resolveStorePath(...)` remain available. Pass `agentId` to row operations explicitly; path resolution does not select an agent for later calls.

    Use the scoped entry helpers for session metadata and the transcript identity helpers for active transcript operations. Archive/support workflows that need file artifacts should use their dedicated archive surfaces instead of active session runtime APIs. SQLite remains the source of truth, and existing legacy-state import and Doctor migrations remain available.

  </Accordion>
  <Accordion title="api.runtime.agent.defaults">
    Default model and provider constants:

    ```typescript
    const model = api.runtime.agent.defaults.model; // e.g. "gpt-5.6-sol"
    const provider = api.runtime.agent.defaults.provider; // e.g. "openai"
    ```

  </Accordion>
  <Accordion title="api.runtime.worktrees">
    Managed worktree creation, release, and lossless removal retain the selected
    state root's ownership through their Git and registry effects. Calls inside
    the owning Gateway stay in-process. When no process owns the state, these
    methods acquire exclusive offline custody and release it after accepted
    work settles.

    A foreign live Gateway or embedded owner rejects these mutations with
    `code: "OWNER_UNAVAILABLE"` before local effects. Run the plugin operation
    inside the owning Gateway, or stop the Gateway through its service owner
    and wait for embedded runs to finish before retrying offline. The SDK's
    synchronous commit guard for `create` remains local and cannot cross RPC.
    Checkout-root and metadata inspection remain read-only. Method signatures
    are unchanged; no migration is required.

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

    Sandbox workspace preparation checks the selected state root's live owner.
    This applies to
    `prepareWorkspaceAuthority(...)` and `resolveSandboxContext(...)` from
    `openclaw/plugin-sdk/agent-harness-runtime`. Disabled sandbox resolution stays
    a no-op, and read-only session classification remains available in foreign
    processes. When sandboxing is enabled, a foreign live Gateway or embedded
    owner causes `code: "GATEWAY_STATE_OWNER_REQUIRED"` before sandbox workspace,
    registry, or projection mutation. Run the call inside the owning Gateway
    plugin/runtime, or stop the Gateway and wait for embedded runs to finish,
    then retry offline.

    Calls hosted by the current Gateway or embedded owner stay in-process.
    Preparation rechecks captured custody before workspace setup and backend
    provisioning. Losing that custody rejects with `GATEWAY_STATE_OWNER_REQUIRED`;
    built-in container backends also retain the check across provisioning awaits.
    Standalone SDK callers also stay local when no live owner exists. Preparation
    does not acquire a temporary lock or forward permission callbacks over RPC;
    it does not prevent another owner from starting after offline admission.
    Released parameters and return types are unchanged. Older SDK binaries and
    other state roots remain outside this same-root gate; database freshness
    checks still apply. No migration or update step is required.

  </Accordion>
</AccordionGroup>

Session Share keeps the legacy list/read contracts unchanged. Optional node
catalog commands are `openclaw.sessions.catalog.list.v1` and
`openclaw.sessions.catalog.read.v1`, explicitly allowed on the receiver and
advertised/approved on the source. Node list accepts `profileRelation` and
`includeOriginalPath`; read accepts `profileRelation`. The only source target is
`{ type: "github-account", id: "123" }`, with relationship `owned` or `involving`.
The outbound Gateway pair is `session-share.catalog.list/read`, advertised in
`features.methods`. Its list accepts `profileRelation`, but never `includeOriginalPath`;
Gateway sources cannot supply original links. Receivers use the advertised catalog
pair for every list/read, and the legacy pair only when the catalog pair is absent.
These selectors narrow publication, not reader authority.
See [Session Share](/plugins/session-share) for numbered setup and disclosure.
