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
`ctx.runtimeContext`. Each expires when the invocation finishes.

| Capability                                | Available when                                          | Use                                                                                                                                                               |
| ----------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `setPermissionModeV1({ permissionMode })` | Authenticated command bound to a conversation           | Same checks as Gateway `sessions.patch`, including administrator requirements for Full access.                                                                    |
| `compactCurrent()`                        | A session is bound                                      | Same manual compaction as `/compact`. Returns `compacted` and optional `reason`, `tokensBefore`, and `tokensAfter`. Do not rebuild it with session-store patches. |
| `subagents`                               | Opted-in authorized commands                            | [Command-scoped native children](/plugins/sdk-runtime/background-work#command-scoped-native-children).                                                            |
| `devicePairingV1`                         | Command declares `requiredScopes: ["operator.pairing"]` | `list()`, `approve(requestId)`, and `reject(requestId)` with the caller's scopes and device identity.                                                             |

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

Declare `activeRunSafe: true` on a command whose handler can run beside an
active session turn, or use an argument predicate to select only its safe
subcommands. A result that continues agent work still starts an ordinary turn.

For device pairing, a non-admin device-token caller sees a filtered list and
cannot grant operator scopes above its own. If the capability is absent, report
manual pairing as unavailable; do not fall back to raw pairing storage.

## Auth-profile resolution

The experimental `openclaw/plugin-sdk/agent-runtime` entrypoint exports
`resolveApiKeyForProfile(...)`. Its optional synchronous
`validateOAuthCredential` callback runs for every OAuth candidate before it is
used, adopted, persisted, or returned, including a legacy `provider:default`
fallback. Return to accept; throw to reject.

Rejecting a credential during refresh can require reauthentication. If every
candidate is rejected, resolution reports the selected profile's refresh
failure. Set `allowProfileFallback: false` when the selected profile must not
rotate to another configured profile.

## Session visibility

`openclaw/plugin-sdk/session-visibility` is a private-local subpath for official
plugins and is not in the published SDK declarations. Third-party plugins should
use public entrypoints.

Official plugins that show session previews to an agent use
`createSessionHistoryVisibilityGuard` with the runtime config, requester agent
and session, and sandbox state. For each row from a trusted session reader,
await `guard.checkRow(row)` and inspect `allowed`. Include its `agentId`,
transcript `sessionId`, and `archived` boolean. A scoped share requires
`archived: false` and authorizes only the shared transcript. Filter denied rows
before creating previews or shared caches.

`createSessionVisibilityGuard(...).check(sessionKey)` and
`createSessionVisibilityRowChecker(...).check(row)` are also available.
Visibility filtering does not replace the session store's lifetime or mutation
checks.

## Session transcript hydration

Import `SessionManager` from `openclaw/plugin-sdk/agent-sessions`:

| Method                                                                           | Use                                                                                  |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `openAsync(target, cwd?, contextLimits?, signal?)`                               | Load an existing SQLite transcript in full. Holds it all in memory.                  |
| `openBoundedAsync(target, { maxBytes, maxEvents, cwd?, onTruncated?, signal? })` | Load the selected active branch within limits.                                       |
| `openDetachedBoundedAsync`                                                       | Same selection without persistence.                                                  |
| `setSessionTargetAsync(target, signal?)`                                         | Replace a prepared view.                                                             |
| `reloadPersistedTranscriptAsync(signal?)`                                        | Reload and keep the manager's working directory.                                     |
| `getSessionTarget()`                                                             | Copy of the binding. Target, store path, and state directory are fixed at bind time. |
| `inMemory()`                                                                     | Synchronous; does not access SQLite.                                                 |

Synchronous getters read the prepared view and return detached copies, so edits
do not change stored history. Cancelled or failed reads leave the current view
intact. These readers do not create a missing database or repair its schema;
create the session first.

The synchronous `open`, `openBounded`, `openDetachedBounded`, `openModelContext`,
`setSessionTarget`, and `reloadPersistedTranscript` methods are deprecated and
will be removed in a later stable release. Await the asynchronous counterparts.

## Awaited transcript mutations

Await `appendMessageAsync`, `appendCustomEntryAsync`, `appendSessionInfoAsync`,
and the other `Async` persistence methods before using the resulting view or
publishing dependent work. Writes keep per-session order, and the promise
resolves after the write commits.

`persistAsync` writes an entry without adding it to the loaded tree; use an
append method or await `reloadPersistedTranscriptAsync()` afterward.
`branchAsync` and `resetLeafAsync` queue navigation without writing a leaf
record. Synchronous `resetLeaf()` remains supported in memory.

Synchronous persistence methods are deprecated, warn once per method per
process, and will be removed in a later stable release. See the
[migration table](/plugins/sdk-migration/how-to-migrate#await-session-transcript-persistence).

## Native assistant persistence

Reuse the committed row's `idempotencyKey` as the live `assistant` event's
`itemId`. The Gateway then hides the live item when the committed row is
published. It does not match by text, so unkeyed text stays live until an
identity-bearing commit replaces it or the run ends. Give separate occurrences
separate identities even when their text is identical.

Bundled native harnesses that publish with
`publishSessionTranscriptUpdateByIdentity` from the private-local
`openclaw/plugin-sdk/session-transcript-runtime` subpath can include
`update.assistantItemIds`: the `assistant` stream item IDs whose live display the
row replaces. Capture the IDs before awaiting persistence, and publish only
after the row commits or a receipt confirms an identical earlier write. An empty
array means no item was streamed first. When steering commits a completed item,
include only that item's ID.

This field controls display only. Do not put it in the persisted message or
public Gateway events.

When you publish a row you just appended, also pass `update.anchor`: the
`anchor` from the append result (or receipt) for that `messageId`. The Gateway
places the live row from it, in the same order history shows, without reading
the message back. An update without an anchor still publishes with its history
position; the Gateway reads the stored message to find it, which adds a little
latency.

### Channel delivery mirrors

For a settled `channel-final` delivery, the private-local
`appendAssistantMirrorMessageByIdentity` accepts an optional `sourceRunId` from
the producing run. Pass it when a queued answer can settle after another
assistant message has been committed, so repeated answers keep distinct
identities. Without it, the helper correlates with the latest message. For a run
without a recorded input identity, correlation searches only the most recent
4,096 transcript events.

For text-only replies, `chat.history` shows the correlated answer once; rows with
media or other displayable non-text content stay visible. Unkeyed mirrors
suppress an exact text-and-media repeat. Keyed replay rejects changed media
references.

## Bounded model context

Use `await SessionManager.openModelContextAsync(...)` with optional
`limits: { maxBytes, maxEvents }`. The reader starts at the latest compaction or
reset boundary, keeps tool calls with their results, and rejects a limit that
cannot hold the newest complete frame or the required boundary. Omitting `limits`
keeps the full selected context. Background model views should pass limits: an
unbounded read of a very large session can exhaust the transcript worker.

For a temporary, lossy model view, add `toolResultOverflow: "omit"` to `limits`.
The reader replaces as many tool-result bodies as needed with notices that name
the tool, call, and original size. Stored transcripts and tool-call arguments are
unchanged, but reusable prompt prefixes can change. Reads still fail if required
user messages, arguments, summaries, or event counts cannot fit.

## Scoped session visibility

`createSessionVisibilityChecker` from `openclaw/plugin-sdk/session-visibility`
supports narrow host-owned session grants through
`registerScopedAccessProvider(syncProvider, { resolveAsync })`. Both callbacks
receive `{ action, requesterSessionKey, targetSessionKey }` and return
`{ expectedSessionId }` only for an authorized, exact session incarnation, or
`undefined` when no grant applies. Match all three inputs against current state.

Session tools await `createSessionVisibilityChecker.resolveScopedAccessAsync(...)`.
Providers run in registration order, using `resolveAsync` when supplied. An
empty, invalid, or rejected async result does not fall back to that provider's
synchronous callback; other providers and ordinary visibility policy still
apply. Incognito targets cannot receive scoped grants.

The checker's and guard's `check(...)` and `resolveScopedAccess(...)` call the
synchronous provider. Older hosts ignore the registration options, so supply a
synchronous implementation that reads current state if you support them.

The returned cleanup function unregisters both callbacks; call it from the
plugin's runtime lifecycle. Re-registering the same synchronous function replaces
that registration. Revalidate plugin-owned authority after the provider's own
awaited work.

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

`storePath` is optional and follows the [store-selection rules](#agent-and-session-namespaces).
Defaults are 1,000 messages and 1,000,000 bytes; caps are 10,000 messages and
64 MiB.

| Result                                            | Meaning                                                                                                                                                                                          | Engine response                                                                                                                                                                               |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `page`                                            | Up to `maxMessages` active-path messages after the cursor, oldest first, at most `maxBytes` of stored JSONL. An empty page with `requiredBytes` means the next message alone exceeds `maxBytes`. | Ingest `entries` keyed by `entryId` and persist `cursor` in the same commit. Read again while `hasMore` is true. Retry an empty page with `maxBytes` at least `requiredBytes` (up to 64 MiB). |
| `reset`                                           | The cursor no longer describes the transcript. `cursor` is fresh and `reason` names the discontinuity.                                                                                           | Drain again from the fresh cursor; see [Reset reasons](#reset-reasons).                                                                                                                       |
| `unavailable` with reason `projection_rebuilding` | The host is rebuilding its active-message projection after a branch change.                                                                                                                      | Keep the stored cursor and retry later. Do not read transcript files instead.                                                                                                                 |
| `missing`                                         | No transcript exists for this session identity.                                                                                                                                                  | Treat the session as empty and keep no cursor.                                                                                                                                                |

The cursor is opaque, never grants access, and is bound to one agent, session ID,
and transcript generation. Appends, including compaction rows, keep it valid.

### Canonical replay groups

Context engines that keep raw messages longer than the host's bounded hydration
window can recover canonical user metadata and runtime context for retained
entry IDs with `readSessionTranscriptReplayGroups(...)` from the same subpath:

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
runtime-context and system-update `carriers` in model history, never from another
branch or turn. Results follow requested ID order, with duplicates returned once.
Missing, inactive-branch, non-user, and fenced IDs are omitted, as are carriers
retired by a later restart, compaction, or reset.

`maxBytes` covers users and carriers (default 8 MiB, cap 64 MiB), with at most
10,000 requested IDs. Overflow rejects the whole read. Unavailable storage and
stale admission throw instead of returning an empty result.

### Reset reasons

| Reason                | Cause                                                                                       | Engine response                                                                                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `anchor_missing`      | The cursor's last entry left the active path, for example after a branch change or rewrite. | Drain from the fresh cursor and reconcile by `entryId`. Map rewritten copies to originals through `supersedesEntryId`; entries absent from the new drain left the active path. |
| `anchor_moved`        | That entry is still on the active path at a different position.                             | Same as `anchor_missing`.                                                                                                                                                      |
| `generation_mismatch` | The transcript was replaced, for example by an in-place rewrite.                            | Same as `anchor_missing`.                                                                                                                                                      |
| `invalid_cursor`      | The stored cursor is malformed or was altered.                                              | Same as `anchor_missing`.                                                                                                                                                      |
| `scope_mismatch`      | The cursor belongs to another agent or session ID.                                          | Do not reuse state from the other session; start this session from the fresh cursor.                                                                                           |
| `session_reset`       | Reset-window cursors only. A later same-session reset closed the window being drained.      | Retire the state built from the old window and drain the new one from the fresh cursor.                                                                                        |

When several apply, a read reports the first in this order: `invalid_cursor`,
`scope_mismatch`, `session_reset`, `generation_mismatch`, then `anchor_missing`
or `anchor_moved`. Entry IDs are stable, so reconcile with one bulk ID match after
the drain.

### Reset-window start

`start` selects where fresh cursors begin. Pass the same value on every read.

- `"transcript"` (default) starts at the first active-path message, including
  history before a same-session reset. Its cursors continue through later resets.
- `"reset-window"` starts at the latest same-session reset. A `preserve-tail`
  reset first returns the retained tail (the user and assistant messages the host
  replays, plus paired tool results) with their original `seq`, then every message
  after the reset row. A `clear` reset returns only messages after the reset row.
  Without a reset, it matches `"transcript"`.

When a newer reset appears, a reset-window cursor returns `reset` with reason
`session_reset`, even before the engine's reset lifecycle hook runs.

### Current-turn fence

When an engine declares `currentTurnFence: "before-current-turn-entry-v1"`, the
host runs `bootstrap`, maintenance, and `assemble` under a read fence. Reads
return only messages before the admitted user entry, and the cursor stays before
it. The host supplies the turn later through `commitTurn`, and the next read
resumes from the fenced cursor.

If the stored cursor is already at or past the admitted entry, or saw a reset
after it, the read throws `SessionTranscriptReadFenceError`. Keep the stored
cursor and let the error propagate: the host uses its default context path for
that turn and tries the engine again on the next one.

### Entries

Each `SessionTranscriptMessageEntry` contains:

- `entryId`: the stable transcript entry ID.
- `parentId`: the preceding active-path entry ID, or `null` for the first. It can
  name an entry the drain does not return, such as a reset or compaction row.
- `seq`: the one-based active-path message ordinal. Not a cursor.
- `role` and `message`: the redacted persisted message.
- `createdAt` and `idempotencyKey`, when the persisted entry has them.
- `supersedesEntryId`, only when a transcript rewrite (tool-result truncation,
  chat edits, or `rewriteTranscriptEntries()`) re-appended this message under a new
  ID. Use it, not content matching, to map a copy to the entry it replaced.
  Repeated rewrites form a chain.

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

    - `resolveThinkingPolicy(...)` returns the model's supported thinking levels and optional default. Call it instead of copying provider lists.
    - `normalizeThinkingLevel(...)` converts user text such as `on`, `x-high`, or `extra high` to the stored level.
    - `resolveSessionCatalogCreateTarget(...)` is for trusted native plugins that implement `SessionCatalogProvider.resolveCreateSession`. It returns the first candidate model routed to the requested runtime and allowed for the agent, or `undefined`.

    **Embedded turns.** `runEmbeddedAgent(...)` starts a normal agent turn with the same provider, model, and harness selection as channel-triggered replies. Turns can continue after the triggering request completes. While the Gateway is suspended, calls from an admitted request continue and other calls wait. Pass `abortSignal` to cancel the wait or the turn.

    `terminalReplyExpectation` accepts:

    | Value               | Use                                                                                                  |
    | ------------------- | ---------------------------------------------------------------------------------------------------- |
    | `"required"`        | A normally requested response.                                                                       |
    | `"optional"`        | Optional work.                                                                                       |
    | `"result-required"` | Internal work that must return a completed final result, not a silent payload or progress update. |

    Under `"required"` or `"optional"`, a final that trims to uppercase `NO_REPLY` ends the turn silently and discards anything written this turn that was not sent, so send confirmations first. One leading `NO_REPLY\n`, or a standalone `NO_REPLY` on the last non-empty line, is removed and the remaining text is delivered. Other forms are ordinary text. Empty output is not silence: the runtime runs a tool-free finalization pass.

    For stored assistant text, `openclaw/plugin-sdk/reply-runtime` exports `isSilentReplyText(text?: string)`, which checks only `text?.trim() === "NO_REPLY"`. Live delivery uses `meta.terminalReply` instead.

    If your adapter delivers a final reply before the run returns, provide `resolveReplyDelivery(minimumAssistantMessageIndex?)`. Ignore receipts for inputs earlier than the supplied index, and return:

    - `"delivered"` for a confirmed final to the current source.
    - `"pending"` while the transport is sending or the outcome is uncertain. A failing observer also counts as pending, and the runtime does not send another reply.
    - `"missing"` when no final was delivered, so the runtime can recover the reply.

    Without it, a nonempty answer block handed to `onBlockReply` counts as `"pending"`, even if the callback throws. [Block replies](/concepts/streaming#block-streaming-channel-messages) are normal channel messages, not previews. Reasoning, commentary, status notices, empty blocks, and `onPartialReply` previews do not count.

    Other `runEmbeddedAgent` inputs and related helpers:

    - `toolPolicyCeilingSessionKey` (also on `runCommandFromIngress`) applies that group session's tool policy as an extra limit. It only removes tools; direct-message sessions add none.
    - `githubPublicationAvailable` is deprecated and ignored; remove it. The SDK accepts it until a separately announced ordinary stable removal release.
    - `resolveCliBackendDispatchEligibility({ provider, model, agentId, authProfileId, config, agentDir, workspaceDir })` returns `{ provider }` when a run with `cliBackendDispatch: "subscription-auth"` would execute through the CLI backend, and `undefined` for direct passthrough. Use it to budget timeouts. With this opt-in, same-agent child runs fall back to the saved session model; explicit and configured child models take precedence.

    **Tool availability.** `explainToolAvailability({ agentId?, sessionKey?, toolNames, pluginId? })` explains whether named tools reach an agent or one session. Pass `pluginId` for tools your plugin owns, so plugin-ID and `group:plugins` policy entries match; omit it for core tools. The call is read-only.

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

    The result is `{ agentId, sandbox: { mode, source, sandboxed? }, tools }`. `source` names the config path that removed the tool. An agent query (no `sessionKey`) covers configured policy only. Stages:

    | Stage             | Blocked by                                                    |
    | ----------------- | ------------------------------------------------------------- |
    | `deny`            | An explicit deny entry; wins over earlier exclusions          |
    | `harness`         | The harness or CLI backend does not expose OpenClaw tools     |
    | `model`           | The model has no tool support                                 |
    | `sandbox`         | Sandbox tool policy                                           |
    | `profile`         | The tool profile                                              |
    | `provider-policy` | `tools.byProvider`                                            |
    | `allowlist`       | An allowlist                                                  |
    | `session`         | Group, sender, subagent, or inherited policy                  |

    **Session store helpers** are under `api.runtime.agent.session`:

    ```typescript
    const entry = await api.runtime.agent.session.getSessionEntryAsync({ agentId, sessionKey });
    const match = await api.runtime.agent.session.getSessionEntryByIdAsync({ agentId, sessionId });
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

    **Reading entries.**

    - `getSessionEntryAsync(...)` and `getSessionEntryByIdAsync(...)` are also exported from `openclaw/plugin-sdk/session-store-runtime`. They return `undefined` for a missing entry; the by-ID result is `{ sessionKey, entry }`. An explicit `storePath` selects that store. Metadata does not authorize a later effect.
    - By-ID lookup returns the first exact match in session-key order, then trimmed IDs. Pass `orderBy: "updatedAt"` for the most recently updated match across both.
    - For metadata scans, use `listSessionEntriesAsync(...)`, or `listSessionCatalogEntries(...)` from `openclaw/plugin-sdk/session-catalog`. Both omit `skillsSnapshot`, `systemPromptReport`, and `sessionDiffBaseline`. The deprecated synchronous `listSessionEntries(...)` accepts `projection: "list"` (default `"full"`). Never write a projected entry back as a complete replacement.
    - `getSessionEntry(...)` and `readSessionUpdatedAt(...)` are deprecated, supported through 2026-12-31, and removed in the first January 2027 stable release. Use `getSessionEntryAsync(...)` and `readSessionUpdatedAtAsync(...)`.
    - In optional-read error handlers, call `rethrowIncognitoSessionError(error)` so incognito-session refusals are not swallowed.
    - `await getConversationSessionAsync(...)` from `openclaw/plugin-sdk/session-store-runtime` reads the current binding for one transport address. Supply `agentId`, `channel`, `accountId`, `kind` (`direct`, `group`, or `channel`), and the ingress `peerId`, plus optional `threadId`, `storePath`, and `env`. It returns `{ sessionKey, sessionId }` or `undefined`, and never creates a session. The synchronous `getConversationSession(...)` is deprecated. Targeted Stop dispatch can provide `replyOptions.isCommandTargetCurrent`; a false result rejects a stale target.

    **Patching entries.** Both helpers commit, so call only one per update and await it before reading back. See [session entry migration](/plugins/sdk-migration/how-to-migrate#prepare-session-entry-changes).

    | Helper                                                                     | Use when                                                                                                               |
    | -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
    | `prepareSessionEntryPatch({ storePath, sessionKey, prepare })`             | The change depends on the current entry. Runs once and commits if the entry is unchanged. Returning `null` skips the write. |
    | `applySessionEntryPatch({ storePath, sessionKey, patch, expected })`       | You already have the patch. Pass the expected session ID and lifecycle revision to guard against replacement.          |

    - `preserveActivity: true` keeps metadata-only patches from refreshing session activity.
    - `replaceEntry: true` is only for a callback that returns a complete entry where deleted fields must stay deleted.
    - Doctor and migration paths can combine `fallbackEntry`, `skipMaintenance`, and `requireWriteSuccess` for one atomic repair.
    - When patch authority can change while preparation awaits, pass `authority: { kind: "host", assertCurrent }`, or the host-provided source as `authority: { kind: "source", source }`. Conflicts reject without rerunning preparation.
    - `upsertSessionEntry(...)` also addresses sessions by identity. `patchSessionEntry` and the transaction-local callback guard are deprecated.

    `captureSessionEntryCurrentCheckAsync(...)` from `openclaw/plugin-sdk/session-binding-runtime` captures a currency check. Supply `fields` for the values the operation depends on, await `assertCurrent()` or `isCurrent()` right before the effect, and call `release()` in `finally`. Session identity and lifecycle are checked unless you pass `matchGeneration: false`. An optional `expected` entry rejects a changed selection. Pass `source` to worker-backed mutation authority, or `entryCurrent` to an owner that accepts a `SessionEntryCurrentCheck`; `source.assertScopeCurrent()` checks only host ownership. The synchronous `captureSessionEntryCurrentCheck(...)` is not available.

    **Creating sessions.** `createSessionEntry(...)` creates a new row and transcript and rejects an existing row. In `initialEntry`, a plugin may:

    - select an owned `agentHarnessId` registered with `registerAgentHarness(...)`;
    - seed an owned CLI backend with `cliBackendId`, `model`, and `cliSessionBinding`;
    - seed a persistent ACP session with `acpBackendId` and `acpSessionBinding: { acpAgentId, agentSessionId }`, so the first turn resumes it.

    Plugin-owned CLI and ACP sessions must use the plugin's `plugin:<id>:` namespace. `label`, `displayName`, and `spawnedCwd` are separate creation fields. `label` must be unique and takes display priority. `displayName` is trimmed, truncated to 500 UTF-16 code units, may repeat, and is create-only.

    New work on the session waits until `afterCreate` finishes. Its returned patch may contain only `pluginExtensions`, as the complete final value. If the callback or final write fails, the new row and transcript are rolled back unless something else changed them. `recoverMatchingInitialEntry: true` retries interrupted initialization when the stored trusted fields match exactly, and requires `afterCreate` to return a final patch.

    The callback's optional `initialization` handle is valid only during creation. Call `assertCurrent()` across awaited work; `assertRollbackCurrent()` is for the host's rollback path. `initialization.prepareNativeToolPolicy(model)` checks the child's native execution environment and harness policy and returns its persistent web-search policy. Older hosts may omit the handle; features that need it must refuse.

    **ACP sessions.**

    - Call `resolveAcpSessionAvailability(...)` from `openclaw/plugin-sdk/acp-runtime` before advertising an ACP-backed action, and again right before creating the session.
    - ACP manager inputs accept an optional `agentId` for the OpenClaw session owner; `agent` selects the external harness. Pass the owner from `resolveSession(...)` to later calls, including controls and cleanup. `expectedOwnerKey` names the parent session.
    - Backends set `ownerAwareSessions: 1` on `AcpRuntime` to promise owner isolation for `ensureSession(...)` and `prepareFreshSession(...)`. Sessions that require isolation reject backends without it. `persistedHandle` is only for detecting old backend locators. Let migration-required errors propagate through reset and recovery.
    - Backends can return `AcpRuntimeConfigOptionResult` from `setConfigOption(...)`: a complete `configOptions` array of `{ id, category?, currentValue, options? }`, where `currentValue` is a string or boolean and select `options` contain `{ value }` entries or groups of `{ options: [{ value }] }`. OpenClaw reads the accepted thinking level from the `thought_level` category or a recognized thinking key. An empty array removes the override. Returning `void` keeps the requested value. Return the snapshot only after saving it; reject failed writes.

    **Running work.** Use `runWithWorkAdmission(...)` when a plugin starts work on a persisted session. It rejects archived or replaced sessions, holds archive, reset, and delete until the callback completes, and passes an `AbortSignal` that you must forward to the agent run. A harness can name trusted execution delegates with the experimental `delegatedExecutionPluginIds` registration field. See [Agent harness plugins](/plugins/sdk-agent-harness#delegated-execution).

    **Deleting entries.** Maintenance and repair plugins may use `deleteSessionEntry(...)` for one entry and `cleanupSessionLifecycleArtifacts(...)` for scratch sessions. These are not a general deletion API.

    - Pass `backupDir` to write a standalone SQLite backup, including cold transcripts, before deletion. When deleting several entries in one store, pass it on the first deletion only. Use a fresh directory; existing files are never overwritten. `resolveSessionStoreBackupPaths(...)` lists artifacts but is not a safe copy method.
    - Pass `expectedSessionId` and `expectedUpdatedAt` to avoid racing a concurrent update. Use `expectedSessionId: null` when the earlier snapshot had no session ID.

    **Person-filtered disclosure.** Use `api.runtime.agent.session.withSessionEntriesAsync({ stores: [{ agentId, storePath, sessionKeys }], involvingProfileId, profileRelation, env }, consume)`.

    | Option               | Matches                                                                                                                                               |
    | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `involvingProfileId` | A profile ID or merge alias that is the session's human owner (or trusted creator when no owner is set) or a direct participant. Not mentions.        |
    | `profileRelation`    | A numeric GitHub account target with relationship `owned` or `involving`; `involving` also matches mentions.                                          |

    Both options intersect. Missing profiles, names, logins, shortened references, and an empty `involvingProfileId` match nothing; omitting it selects all. In the synchronous `consume(entries)` callback, recheck config, groups, session IDs, and your own policy, then serialize without awaiting. Returning a Promise is rejected. Person selection grants no viewer access. See [session store entrypoints](/plugins/sdk-entrypoints#session-persistence).

    **Raw transcript events.** Import `loadTranscriptEvents` from
    `openclaw/plugin-sdk/session-store-runtime` and call
    `await loadTranscriptEvents({ agentId, sessionKey, sessionId, storePath })`.
    Use Gateway history for the conversation a user can see.
    `loadTranscriptEventsSync` is deprecated.

    `formatSqliteSessionFileMarker(...)`, `parseSqliteSessionFileMarker(...)`, and `sqliteSessionFileMarkerMatchesSession(...)` support code that still receives a `sessionFile` field. A parsed marker identifies a SQLite transcript, not a filesystem path.

    `openclaw/plugin-sdk/session-store-runtime` no longer exports the whole-store and transcript-path bridge or the `loadSessionStore` and `saveSessionStore` aliases; see the [supported-plugin cutoff](/plugins/compatibility#session-store-bridge-retirement).

    **Bundled integrations only.** The transcript helpers below belong to the
    private-local `openclaw/plugin-sdk/session-transcript-runtime` subpath, which
    has no public TypeScript declarations. External plugins can read events as
    above or [post a session notice](/plugins/sdk-runtime#background-session-notices).

    Identify a transcript with `{ agentId, sessionKey, sessionId }`. An omitted `storePath` selects `session.store` from the supplied `config`, or from the current runtime config; an explicit one takes precedence. Incognito session keys always use isolated in-memory storage.

    | Helper                                                                                         | Use                                                                                                                                                                                                                                                            |
    | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
    | `resolveSessionTranscriptIdentity(...)`, `resolveSessionTranscriptTarget(...)`                 | Resolve the transcript.                                                                                                                                                                                                                                        |
    | `readSessionTranscriptEvents(...)`                                                             | Complete read.                                                                                                                                                                                                                                                 |
    | `readSessionTranscriptRawDelta(...)`                                                           | Bounded `page`, `reset`, or `missing` result over raw events. Same cursor, `requiredBytes`, and limit rules as the [context engine cursor](#context-engine-transcript-cursor), with 1,000 events by default and a 10,000-event cap.                             |
    | `readSessionTranscriptVisibleMessageDelta(...)`                                                | Same shape over the active message branch.                                                                                                                                                                                                                     |
    | `readVisibleSessionTranscriptMessageEntries(...)`                                              | [Entries](#entries) whose `seq` orders results and cannot resume a read.                                                                                                                                                                                       |
    | `readLatestAssistantTextByIdentity(...)`                                                       | Latest assistant text with whitespace kept, plus optional `openclawDelivery` facts (reply, voice, media, and TTS intent). Facts grant no delivery authority.                                                                                                   |
    | `withSessionTranscriptWrite(...)`                                                              | Related writes; [await it](/plugins/sdk-migration/how-to-migrate#await-locked-transcript-preparation). `readMessageFacts({ idempotencyKeys })` looks up exact keys; `activeBranchOnly: true` excludes abandoned branches. `withSessionTranscriptWriteLock(...)` is deprecated. |
    | `appendSessionTranscriptMessageByIdentity(...)`                                                | Append a message already in the supported format.                                                                                                                                                                                                              |
    | `appendSessionTranscriptMessageByIdentityStrict(...)`                                          | One message for an existing session. Returns `kind: "result"`, `kind: "suppressed"`, or `{ kind: "rejected", reason: "session-rebound" }`.                                                                                                                  |
    | `appendSessionTranscriptMessagesByIdentity(...)`                                               | Atomic ordered batch; rejects if the session changed.                                                                                                                                                                                                          |
    | `appendSessionYieldContext(...)`                                                               | Store private resume context after a successful `sessions_yield`. Pass the session target, `message`, and an `assertCurrent` callback. Never call it for failed or revoked yields, and keep the message out of tool results and display.                         |

    Do not create media-bearing user rows with top-level `MediaPath`, `MediaPaths`, `MediaUrl`, `MediaUrls`, `MediaType`, or `MediaTypes`. Channel ingress passes ordered facts through `MsgContext.media`, and the host stores them under `message.__openclaw.media`.

    Native command adapters that deliver outside the reply dispatcher call `recordDeliveredCommandExchange(...)` **after confirmed delivery**, never for previews, failed sends, or ordinary model replies. Pass `sessionKey`, optional `agentId`, `config` or `storePath`, the literal `commandText`, the visible `replyText`, a stable `commandId`, and a stable per-reply `replyId`. Capture `expectedSessionId` before sending; optional lifecycle and writer expectations and `assertCurrent` guard the target. It stores the command once across replies, redacts login URLs and credential codes, keeps `/btw` and `/side` ephemeral, and returns `ok: true` with the target and message ID or `ok: false` with a reason. When a native interaction also dispatches a command, use `scopeCommandTranscriptId(messageId, { channelId, accountId, conversationId })` for both replies and distinguish them with `replyId`.

    **Session catalogs.** `readSessionTranscriptCatalogPage({ agentId, sessionKey, storePath?, limit, cursor, sourceDomain, pluginId })` returns `{ items, nextCursor? }`, newest first. Items contain only nonempty user and assistant text; long items set `truncated`. Text is not redacted, so review it before sharing. Each page scans at most 1,000 source messages, so a page can be empty and still return a cursor. Raw page reads are capped at 8 MiB. Cold history must be restored by the source Gateway first. The caller must authorize each session read; a cursor or identity claim never grants access. [Session Share](/plugins/session-share) uses this reader.

    Catalog list publishers await `prepareSessionCatalogSourceActorProjector({ pluginId, sourceDomain, actors })` after selecting a page, then call the returned function for each actor synchronously, in publication order. Prepare a new projector for each page or request. The synchronous `createSessionCatalogSourceActorProjector` is deprecated. See [catalog identity preparation](/plugins/sdk-migration/how-to-migrate#prepare-session-catalog-identities).

    **Harness host capabilities.**

    - `hostCapabilities.prepareContextMedia({ message, maxChars })` rebuilds document text and images from stored user media. `maxChars` must be finite and limits extraction per file. Fit the result into the native context budget and send image bytes through the native input path. If the capability is missing, fail attachment restoration explicitly.
    - `hostCapabilities.annotateCurrentUserTurn(...)` accepts only `mirrorIdentity`, `upstreamUserText`, `mirrorOrigin`, and `mirrorSourceFingerprint`. Call it after the native prompt is accepted and outside transcript write locks. It cannot change content or annotate history or context-excluded prompts. Treat a missing capability or a conflict as a refusal: leave the host row unchanged, and do not append your own copy of the prompt.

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
    with `code: "OWNER_UNAVAILABLE"` before changing anything. Run the operation
    inside that Gateway, or stop the Gateway and wait for embedded runs to finish.
    Checkout-root and metadata inspection stay read-only.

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

    The result reports whether the session is sandboxed, whether its workspace is
    unavailable, read-only, or writable, and an optional `confinementError` when
    the effective Docker, tool, session, browser, or elevated policy can escape
    that workspace. Use it so delegation does not grant a worker more authority
    than its caller. It does not replace checking the caller's own authorization.

    `prepareWorkspaceAuthority(...)` also prepares the Docker sandbox for
    `workspaceDir`, and rejects a hot container whose live config hash does not
    match the requested mounts or policy. Pass only exact tool names whose
    implementations your plugin confines; wildcard prefixes do not prove ownership.

    With sandboxing enabled, `prepareWorkspaceAuthority(...)` and
    `resolveSandboxContext(...)` from `openclaw/plugin-sdk/agent-harness-runtime`
    must run in the process that owns the state directory. Otherwise they fail
    with `code: "GATEWAY_STATE_OWNER_REQUIRED"` before any sandbox change. Run the
    call inside that Gateway's plugin runtime, or stop the Gateway, wait for
    embedded runs to finish, and retry. With sandboxing disabled they do nothing.

  </Accordion>
</AccordionGroup>

Session Share uses the optional node catalog commands
`openclaw.sessions.catalog.list.v1` and `openclaw.sessions.catalog.read.v1`,
allowed on the receiver and advertised and approved on the source. Both accept
`profileRelation`; list also accepts `includeOriginalPath`. The only source target
is `{ type: "github-account", id: "123" }`, with relationship `owned` or
`involving`. The Gateway pair is `session-share.catalog.list/read`, advertised in
`features.methods`; its list accepts `profileRelation` but not
`includeOriginalPath`. These selectors narrow publication, not reader authority.
See [Session Share](/plugins/session-share).
