---
summary: "The session control RPC family: listing, sending, streaming, forking, and lifecycle methods"
read_when:
  - Listing, filtering, or paginating sessions
  - Sending, streaming, or interrupting an agent run
  - Forking, archiving, or deleting a session
title: "Gateway protocol session control"
sidebarTitle: "Session control"
doc-schema-version: 1
---

These RPC methods list, create, run, and maintain sessions. For the scope each
method needs, see [Operator scopes](/gateway/operator-scopes#method-scope-is-only-the-first-gate).

Two errors recur on this page. For `INVALID_REQUEST`, re-read the session and correct
the request before you send again. For a retryable `UNAVAILABLE`, retry the same
request with the same key.

## Send messages

`chat.send` starts or continues a run. It rejects malformed session keys, an
`agentId` that conflicts with an agent-qualified key, and ambiguous unqualified
targets with `INVALID_REQUEST`. Pass an agent when the key does not name one.

| Parameter             | Description                                                                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeoutMs`           | Agent run deadline. Default: `agents.defaults.timeoutSeconds`. Ending a client-side wait does not abort accepted work.                                                              |
| `idempotencyKey`      | Identifies one submission in the current session. See [Retry a send](#retry-a-send).                                                                                                |
| `queueMode`           | `steer`, `followup`, `collect`, or `interrupt`, for this request only.                                                                                                              |
| `fastMode: "auto"`    | Fast mode for model calls that start before the cutoff; later calls in the turn run without it.                                                                                     |
| `fastAutoOnSeconds`   | Cutoff for this request. Default: 60 seconds, or `agents.defaults.models["<provider>/<model>"].params.fastAutoOnSeconds`.                                                           |
| `expectedSessionId`   | Send only to this physical session. A missing or replaced target returns `details.reason: "session-incarnation-changed"`.                                                           |
| `expectedLeafEntryId` | Displayed branch leaf, or `null` for an empty view. Rejects with `details.reason: "active-leaf-changed"` when a rewind, branch switch, or reset moved the branch. Ignored by steer. |

Queue modes that need care:

- `interrupt` aborts the session's current turn, waits for it to settle, then
  starts the new turn.
- `steer` injects the message into the session's active run, or starts a turn when
  the session is idle. Active subagents do not make the session busy.

`chat.send`, `sessions.send`, and `sessions.create` with a first message
acknowledge admission, not storage. `messageSeq` (one-based) is present only for a
committed user turn; `status: "started"` and `runStarted: true` do not prove a
transcript row. Match provisional input by its submission ID, never by predicted
position or equal text.

`sessions.send` sends a message into an existing session. `sessions.steer` is a
deprecated alias for `chat.send` with `queueMode: "interrupt"`; removal follows
the protocol deprecation policy.

### Retry a send

After a lost acknowledgment, retry the same content with the original
`idempotencyKey` and `sessionId`. A recorded submission never runs twice, even
after a Gateway restart. This includes attachments, commands, and per-message
overrides.

| Retry result                                                            | Meaning                                                                                   |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| The cached response                                                     | The first response is still available.                                                    |
| `{ runId, status: "in_flight" }`                                        | The input is queued or running.                                                           |
| `{ runId, status: "ok" }`                                               | The input was accepted. It does not confirm completion or restart recovery.               |
| `UNAVAILABLE`, `status: "error"`, `details.reason: "chat-input-failed"` | This exact submission failed. After the user decides to send again, use a new message ID. |
| `INVALID_REQUEST`, `details.reason: "chat-request-conflict"`            | The key was already used with different content.                                          |
| Retryable error                                                         | The input was not recorded. Keep the pending payload.                                     |

- A missing or unknown reason does not confirm a failure; older Gateways may omit
  it. Keep the original ID. Never replace the ID of an uncertain submission
  automatically.
- Protection ends when the session is deleted or replaced. A different current
  physical session rejects the retry.
- Methods other than `chat.send` have their own retry rules.

### Private command replies

Command replies can include text private to the requester. On the requesting
connection, `chat` events carry it in `content` and `text`, with the redacted form
in `message.openclawPrivateCommand: { content, text }`. Everyone else, and
history, gets the redacted form. Keep the private text in that connection's
memory only; use the redacted form for caches, exports, notifications, and new
connections.

### Run failures

- A failed admission returns an RPC error. Only classified storage failures and
  unknown write outcomes also emit a terminal `chat` error. A disk-full error asks
  the operator to free space. An unknown write outcome does not confirm that the
  message was saved.
- For other model failures, the sending connection can first receive an `agent`
  event with `stream: "notice"`, `data.phase: "chat_error"`, the text in
  `data.message`, and `errorKind`, `errorDetail`, and `stopReason` in `data.error`.
  Show it, but wait for the `chat` error before refreshing history.
- A live `chat` error can arrive before the failure notice appears in
  `chat.history`.

## Session control

### List sessions

`sessions.list` returns the session index. Filters, sorting, and counts apply
before pagination, within the sessions the caller may see.

| Parameter                         | Effect                                                                                                                                                                                                                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `creatorId`                       | Filters by immutable `createdActor.id`.                                                                                                                                                                                                                                                      |
| `ownerId`                         | Filters by the current `owner`, or `createdActor` when no owner is assigned.                                                                                                                                                                                                                 |
| `involvingMe: true`               | Sessions the authenticated caller owns or has prompted.                                                                                                                                                                                                                                      |
| `snoozedOnly: true`               | Sessions whose `snoozedUntil` is still in the future. Without it, awake and snoozed sessions are both returned.                                                                                                                                                                              |
| `excludeDock: true`               | Omits sessions created with `surface: "plugin-dock"`. Also accepted by `sessions.search.scope`.                                                                                                                                                                                              |
| `sortBy: "activity"`              | Newest activity first, ignoring pins: the later of `lastActivityAt` and `lastInteractionAt`, then `updatedAt`, then `createdAt`. Visible posts can advance `lastActivityAt` without starting or completing a run. `activeMinutes` uses the same time. Default order: pins, then `updatedAt`. |
| `includeOwnerSessionCounts: true` | Adds `ownerSessionCounts`, an uncapped array of `{ profileId, open, running }`.                                                                                                                                                                                                              |
| `includeActivitySummary: true`    | Adds read-only activity recaps with `activitySummary.canEnsure`.                                                                                                                                                                                                                             |
| `activityPulseBoundaries`         | 2–64 ascending epoch-ms boundaries. Returns `activityPulse.buckets` with session, running, and optional people counts. `started` needs `activeMinutes`.                                                                                                                                      |

The `owners` facet ignores `creatorId` and `ownerId`, so clients can show the full
owner picker.

In `ownerSessionCounts`, `open` counts unarchived sessions. `running` counts
sessions that are executing, waiting for a background command, or supervising
active subagents; queued work alone does not count. A profile missing from a
present array has zero. A missing array proves nothing. Refresh on
`sessions.changed`. For sidebar totals, omit `excludeSubagents`, `agentId`, and
the time, search, and owner filters, exclude the global and unknown entries, and
set `excludeCron`, `excludeSystem`, and `excludeDock`.

`activityExpiresAt` is the epoch-ms time when a session can age out of
`activeMinutes` or a snoozed session can wake. The response is valid through that
time on the Gateway clock (`ts`); then list again. Expiry emits no event.

### Session row fields

| Field                                        | Meaning                                                                                                                                                                                      |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshotAt`                                 | When the Gateway sampled the row, in epoch ms. Use it to order reads, with request order for ties. It does not order events.                                                                 |
| `hasActiveRun`                               | Whether the session has a direct active run.                                                                                                                                                 |
| `activeRunIds`                               | Exact active run IDs. `[]` means idle. If the field is missing in a list, the IDs are unavailable. In events, missing means no change and `null` clears cached IDs. Act only on IDs you own. |
| `modelDisplayName`                           | Catalog name of the selected model, when known. It does not grant access or identify the model serving a run.                                                                                |
| `agentRuntime`                               | Runtime metadata, when a runtime backend is configured.                                                                                                                                      |
| `createdVia`, `createdActor`, `createdAt`    | Creation facts. They never change.                                                                                                                                                           |
| `owner`                                      | Current owner with `assignedBy` and `assignedAt`.                                                                                                                                            |
| `participants`, `participantCount`           | Up to 4 participants without the owner, and the full count.                                                                                                                                  |
| `parentSessionKey`, `controlOwnerSessionKey` | Navigation parent, and the live controlling session.                                                                                                                                         |
| `forkSource`, `previousSessionId`            | Source of a fork, and the previous transcript under the same key.                                                                                                                            |
| `isDock`, `createdSurface`                   | The surface that created the session, such as `plugin-dock`.                                                                                                                                 |
| `snoozedUntil`, `snoozedAt`                  | Snooze state. An expired value can remain until the next write.                                                                                                                              |
| `placement`                                  | Where the session runs, when remote placement is in use.                                                                                                                                     |

`placement` states are `local`, `requested`, `provisioning`, `syncing`,
`starting`, `active`, `draining`, `reconciling`, `reclaimed`, and `failed`. Extra
fields depend on the state:

| Placement field           | Contents                                                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `providerId`, `profileId` | Worker provider and profile.                                                                                                                                 |
| `machine`                 | Optional `class` (1–128 characters), `os` and `osLabel` (1–64), `cpu` and `memoryGb` (1–65,536).                                                             |
| `diskSpace`               | Advisory sample: `status` (`ok`, `warning`, `critical`), `availableBytes`, `totalBytes`, `observedAtMs`.                                                     |
| `workerRuntimeInstall`    | Install progress: `phase` (`transferring`, `installing`), `transferredBytes`, `totalBytes`, `startedAtMs`, `updatedAtMs`.                                    |
| `runner`                  | `{ kind: "device", status: "available" \| "offline", deviceId? }` for paired devices. It starts offline after a Gateway restart until the device reconnects. |

### Read sessions

| Method                   | Use                                                                                                                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions.describe`      | One row for an exact key, with the caller's `sharingRole`.                                                                                                                                                  |
| `sessions.get`           | `{ messages }` with recent stored messages. Excludes external CLI transcripts. Use `chat.history` for display.                                                                                              |
| `sessions.preview`       | Short previews for given keys. An archived transcript returns `status: "cold"` and empty `items`; show a placeholder. Opening the chat restores it.                                                         |
| `sessions.resolve`       | Finds a session by key, session ID, label, Control UI short ID, or `reference: { key, slug? }`. Ambiguous input returns up to ten candidates. `allowMissing: true` returns `{ ok: false }` when none match. |
| `sessions.search`        | Searches transcripts. See below.                                                                                                                                                                            |
| `sessions.branches.list` | Lists saved transcript branches.                                                                                                                                                                            |

A `sessions.describe` or `sessions.get` read ends with its connection. Reconnect
and read again.

Advertise `session-search-match-lines` in `connect.caps` to get line locations.
`sessions.search` hits can then include `matchLines`: up to 48 zero-based lines in
the indexed message text, not in `snippet`. Full `chat.history` and `chat.startup`
pages can include matching `startLine` (inclusive) and `endLine` (exclusive) on
`openclawStreamFallback`. Without lines, `sessionKey`, `sessionId`, and
`messageId` identify the whole entry; do not guess a passage.

### Subscribe to changes

| Method                                                         | Use                                                                                                                                                                                                                                          |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions.subscribe`                                           | Session change events for this connection. Accepts `sessions.list` parameters to return a first list; `{}` returns only the acknowledgment. See [Session list bootstrap](/gateway/protocol/rpc-bootstrap-and-events#session-list-bootstrap). |
| `sessions.messages.subscribe`, `sessions.messages.unsubscribe` | Message events for one session.                                                                                                                                                                                                              |

Add `includeApprovals: true` to `sessions.messages.subscribe` for
`session.approval` events the caller may review. It needs `operator.admin`, or
`operator.approvals` on a paired device. The response includes pending approvals in
`approvalReplay`, which is complete when `truncated` is false. If approvals change
during the call, it returns `UNAVAILABLE` and no subscription; retry. Subscribing
again without the flag removes the approval subscription.

`sessions.changed` reports participant changes only when identities or their order
change.

### Create a session

`sessions.create` creates a session and can send its first message.

| Parameter                                  | Description                                                                                                                                                                                               |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`, `agentId`                           | Target. With `agents.ownership: "explicit"`, a request with only an agent-qualified `parentSessionKey` uses the parent's agent.                                                                           |
| `model`, `contextWindow`, `thinkingLevel`  | Initial model settings.                                                                                                                                                                                   |
| `fastMode`                                 | `true`, `false`, or `"auto"`. Saved before the first turn.                                                                                                                                                |
| `category`                                 | Session group. Registered on first use.                                                                                                                                                                   |
| `label`                                    | Unique in the agent's session store, including archived sessions. Trimmed and case-sensitive. A conflict returns `label already in use: <label>`.                                                         |
| `displayName`                              | Presentation title. Not unique. Ignored when the key already exists.                                                                                                                                      |
| `titleSource`                              | Up to 1,000 characters of the topic, to generate a title when the first message is sent separately. Ignored for named, existing, and incognito sessions. Emits `sessions.changed` with `chat.title`.      |
| `cwd`                                      | Working directory. With a required sandbox it must resolve inside the agent's workspace.                                                                                                                  |
| `worktree: true`                           | Creates a managed worktree. Set `worktreeBaseRef` and `worktreeName` to choose the base and branch. The result includes `worktree: { id, branch, repoRoot }`.                                             |
| `execNode`                                 | Node host for session exec (`operator.admin`).                                                                                                                                                            |
| `deviceFolder`                             | See [Existing folders on paired devices](#existing-folders-on-paired-devices).                                                                                                                            |
| `fork: true` with `parentSessionKey`       | Copies the selected history into an independent child.                                                                                                                                                    |
| `surface`                                  | `"side-chat"` for a fork used as background history, or `"plugin-dock"` for a plugin dock. Saved as `createdSurface`; grants no access.                                                                   |
| `emitCommandHooks: true`, `succeedsParent` | With `parentSessionKey`: `succeedsParent: true` ends the parent with `session_end`; `false` keeps it and emits only `session_start`. Omitted keeps the legacy rollover. A fork cannot succeed its parent. |
| `idempotencyKey`                           | Replays the same creation for five minutes. See below.                                                                                                                                                    |

- When the session is created but its first message is rejected, the result has
  `runStarted: false` and `runError`. Keep the prompt and retry against the
  returned key. A child from `sessions_spawn` is deleted instead and the call
  returns the error, unless the child was already reset or replaced.
- Reusing a key with a run in progress queues the message like `chat.send`.
- An `idempotencyKey` belongs to its caller and agent. Changed parameters, or a
  deleted or reset session, are refused. After a restart, a replay returns
  `creationReplayed: true` and `runStarted: false`: the replay started nothing, but
  the original turn may have run. Inspect the session before retrying its work.
  Incognito creations are kept in memory only.
- Spawned forks and native runtimes keep a fork-size check. An unknown capacity
  counts as 100,000 tokens. Forks on the built-in OpenClaw runner do not.

`sessions.title.prepare`
(`{ agentId, message, model?, catalogId?, incognito? }`, `operator.write`,
rate-limited) returns `{ title }` from the agent's utility model without creating a
session. Pass it as `displayName`. It returns `title: null` for incognito, empty,
or slash-command input, or when no utility model is available.

### Existing folders on paired devices

`sessions.create` accepts `deviceFolder: { deviceId, path }` with
`operator.write`. The session works in that folder in place. OpenClaw does not
create a worktree, copy files to the Gateway, or delete the folder when the session
is removed.

- The device must be connected as a session host and advertise
  `workerHost.deviceFolders: true`.
- `nodeHost.workerRuns.folders` on the node sets the allowed roots: unset allows
  any existing folder, a list restricts it, and `[]` turns the feature off.
  Filesystem roots and OpenClaw's private worker storage are rejected.
- It cannot be combined with `worktree`, `worktreeSource`, `worktreeBaseRef`,
  `worktreeName`, `cwd`, `projectId`, `projectGitUrl`, `repository`, `execNode`,
  `catalogId`, or a required cloud-worker profile.
- An existing key can be reused only with its original device and folder.
- If the device is offline or its consent changed, reconnect it or restore consent.
  There is no local fallback.

### Update a session

`sessions.patch` changes one session. `sessions.patchMany` takes several targets
and returns ordered per-target results; successful targets stay committed when
others fail.

| Fields                                                                                                                                                                     | Requirement                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Organization fields, `model`, `thinkingLevel`, `fastMode`, and clearing them with `null`                                                                                   | `operator.write`, or `operator.sessions.write` on own sessions                            |
| `contextWindow` (an ID from the model's `contextWindows`; `null` restores `contextWindowDefault`), verbose, trace, reasoning visibility, tools, other privileged overrides | `operator.admin`, even when combined with other fields                                    |
| Saving a model as the agent default                                                                                                                                        | `operator.admin`                                                                          |
| Archive and restore on multi-user Gateways                                                                                                                                 | The session creator or `operator.admin`; membership and assigned ownership are not enough |
| `spawnedBy`, `spawnedWorkspaceDir`, `spawnedCwd`, `spawnDepth`, `subagentRole`, `subagentControlScope`                                                                     | Rejected; not patchable                                                                   |

The response `entry` omits `skillsSnapshot` and `systemPromptReport`, and
`resolved` holds the model and runtime when known. Model-catalog reads during
create, patch, and `sessions.catalog.continue` share a 20-second budget, then
return retryable `UNAVAILABLE`.

**Archive, restore, snooze, and wake.** Send the `sessionId` you observed as
`expectedSessionId` (per target in `sessions.patchMany`). A missing or changed
session is refused.

- `archived: true` first cancels the session's active, pending, and queued work. If
  that fails, it returns retryable `UNAVAILABLE` and the session stays unarchived.
  Agent main sessions, `global` when global scope is configured, and `unknown` cannot
  be archived.
- `snoozedUntil` takes a future epoch-ms time; `null` wakes the session. Archived,
  child, and archive-protected sessions are refused. Snooze keeps the session running
  and pinned. User or channel input, a completed run that updates activity, and
  archiving clear it.

**Read markers.** For automatic read acknowledgements, send `unread: false` with
`expectedMarkedUnreadAt` (`null` means no manual marker). A newer manual unread
marker turns the target into a successful no-op. Do not combine it with other
changes.

**Personal pins.** Advertise `personal-session-pins` in `connect.caps` and confirm
it in `hello-ok.features.capabilities`. `pinned` then changes only the caller's own
pin and needs a durable profile.

- Send `pinned` separately from shared fields. The response is
  `{ ok: true, key, path, entry: { sessionId, updatedAt, pinned } }`; update the pin
  only, not the whole row. Shared receipts omit `pinnedAt`.
- Wake a snoozed session before pinning it.
- Clients without the capability keep shared pins, which also wake a snoozed session.
- On a Control UI connection without general write access, unfiltered `compact` and
  `sidebar` lists ignore pins. An explicit `pinned` filter still uses them.

**Undo an archive.** With personal pins and `session-archive-undo-v1`, send
`archived: true`, `requestArchiveUndo: true`, and `expectedSessionId`. The result
includes `archiveUndoToken`. To undo, send one `sessions.patch` with the same
target, `archived: false`, and the token, without `pinned`.

- The token works only on the same connection and expires after one hour. A later
  pin change, restore, replacement, or new archive invalidates it.
- Undo restores a shared pin that the archive cleared. Ordinary **Restore** does not
  pin. Never retry a refused Undo as a shared pin write.
- If the Git checkout was removed, use ordinary **Restore**.

`sessions.assignOwner` (`{ key, owner: { type, id } }`, `operator.write`) sets the
owner to a person or configured agent. The caller must be an authenticated profile
or trusted agent. The creator and their sharing authority do not change. See
[Multi-user mode](/concepts/multi-user#assigning-an-owner).

### Session groups

| Method                                               | Use                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions.groups.list`                               | Group names and order.                                                                                                                                                                                                                                                                          |
| `sessions.groups.create`                             | Adds `{ name }` (1–512 characters, trimmed; `operator.write`). An existing name succeeds unchanged. Returns `{ ok: true, groups: [{ name, position }], sectionOrder? }` and emits `sessions.changed` with `reason: "groups"`. Check the advertised methods first; do not emulate it with `put`. |
| `sessions.groups.put`                                | Replaces the name list and order. Refuses to drop a group that has sessions.                                                                                                                                                                                                                    |
| `sessions.groups.rename`, `sessions.groups.delete`   | Also update the member sessions.                                                                                                                                                                                                                                                                |
| `sessions.groups.defaults`, `sessions.groups.update` | Read or replace a group's default folder and worktree settings (`operator.write`). Folders outside agent workspaces need `operator.admin`.                                                                                                                                                      |

Membership is each session's `category`. Malformed parameters return
`INVALID_REQUEST`; storage failures return `UNAVAILABLE`.

### Stop work

| Request                       | Stops                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `chat.abort { sessionKey }`   | All active work in the session, including OpenAI-compatible HTTP runs and channel replies, and the hidden subagents of those runs.         |
| `chat.abort` with `runId`     | One run. Add the `sessionId` you observed to refuse a stale stop after the conversation is replaced.                                       |
| `sessions.abort` with `key`   | As above, plus hidden subagents from earlier turns. Queued inputs stay and run next unless you add `clearQueued: true` (not for `global`). |
| `sessions.abort` with `runId` | Only that run. `key` is optional.                                                                                                          |

Neither method stops an interactive child chat; stop that chat directly.

`aborted: true` (`status: "aborted"`) means something was cancelled, including
queued input or a pending command. `runIds` can be empty and `abortedRunId` can be
`null` when the cancelled work had no known run ID. Withdrawn input reports
`cancelled: true` in its receipt. If the run already finished, the result is
`status: "no-active-run"` with `abortedRunId: null`.

### Reset, delete, and compact

`sessions.reset`, `sessions.delete`, and `sessions.compact` maintain a session. An
`agentId` that names no agent is rejected.

- **Reset:** send `expectedSessionId` to refuse a replaced session with
  `error.details.reason: "session-changed"`. Without it, reset is unconditional.
- **Delete:** `archivedOnly: true` requires an archived session. A missing session
  succeeds with `deleted: false`. A failed `expectedSessionId`,
  `expectedLifecycleRevision`, or `expectedSessionUpdatedAt` check returns
  `INVALID_REQUEST` with `session-changed`.
- **Purge:** administrators can add `purge: true` with an exact
  `expectedSessionId` and without `deleteTranscript`. It returns `purged` or
  `already-absent`.

<Warning>
Purge removes the session, its transcript, and its search rows, and makes no backup
or `.deleted` file. History stored only in SQLite is lost unless you have a separate
backup. History already in cold-storage files stays there. Purge does not promise
physical erasure from SQLite free pages or backups. It keeps history that other
sessions share, and refuses when it cannot verify ownership or files.
</Warning>

`sessions.storage.status` (`operator.admin`) returns transcript counts, database and
archive sizes, and maintenance status. `sessions.storage.run` (`operator.admin`)
starts or joins background archival; poll the status while `maintenance.running` is
true. See [cold transcript storage](/reference/session-management-compaction/maintenance#cold-transcript-storage).

### Move a session

| Method              | Use                                                                                                                                                                                                                                    |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions.dispatch` | Moves a local OpenClaw or Codex session with a managed worktree to a paired device or cloud profile. Plain folders cannot be dispatched. It blocks new turns, waits for active work to finish, and returns when placement is `active`. |
| `sessions.move`     | Moves an active session to the Gateway, a paired device, or a profile. Send the generation, environment, and owner epoch you observed.                                                                                                 |
| `sessions.reclaim`  | Stops a placement by key, saves its workspace changes, and retries failed cleanup (`operator.write`).                                                                                                                                  |

`sessions.dispatch` accepts one target:

| Request                                       | Target                                                                                                                                                      | Requirement                                                                          |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `{ key, deviceId, agentId? }`                 | That device.                                                                                                                                                | `operator.write`                                                                     |
| `{ key, autoDevice: true, agentId? }`         | The least loaded eligible device. Tries up to three.                                                                                                        | `operator.write`                                                                     |
| `{ key, profileId, machineClass?, agentId? }` | That cloud profile.                                                                                                                                         | `operator.write`, plus an administrator or the creator's `workerProfiles` role grant |
| `{ key, agentId? }`                           | The profile mapped to the worktree's origin in `cloudWorkers.projectProfiles`. A missing origin or mapping returns `INVALID_REQUEST`; there is no fallback. | `operator.admin`                                                                     |

OpenClaw sessions need a device that advertises sandbox exec support. Dispatched
sessions use `remote-exec`: the Gateway runs the turn and sends tool operations to
the remote host.

`sessions.move` to the Gateway or a device needs `operator.write`; to a profile,
`operator.admin`. Moves save the source workspace first.

<Warning>
`abandonSource: true` skips that save. It is allowed only when moving to the Gateway
from a paired device that is offline. The session continues from the last synced
state; unsynced files and in-flight work can be lost.
</Warning>

### Session files

| Method                                      | Use                                                                                                                                                                                  |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `sessions.files.list`, `sessions.files.get` | List and preview files in the session root. Outside it, the caller also needs Gateway-host file access and permission to start a turn; those previews are read-only and omit `hash`. |
| `sessions.files.set`                        | Saves inside the workspace. Send the preview's `hash` and `source` as `expectedHash` and `expectedSource`.                                                                           |
| `sessions.files.assets`                     | Reads relative assets of an HTML file: `{ sessionKey, agentId?, path, refs }`.                                                                                                       |
| `canvas.document.preview`                   | Previews HTML supplied by the caller. It reads no session data.                                                                                                                      |

If a managed sandbox has a pending conflict, compare the guest version in Files with
the canonical version in Review, then save the merged text. If either changed, reopen
the file first.

`sessions.files.assets` accepts up to 64 `refs` of 4,096 characters each, with 1 MiB
per asset and 4 MiB in total (256 KiB per file for cloud repositories). `path` is the
file's `workspacePath` or `path`. It returns `{ assets }`, each
`{ ref, mimeType, content }` in base64 or `{ ref, error }`, where `error` is
`not_found`, `too_large`, `outside_session_boundary`, or `unsupported`. URLs with a
scheme, protocol-relative URLs, and fragments are unsupported.

### External session catalogs

- `sessions.catalog.list` lists external session catalogs. `metadataOnly: true`
  returns catalog IDs, labels, capabilities, and share routes with `hosts: []`. Omit
  it when you need host availability.
- `sessions.catalog.import` (`operator.write`) copies a readable transcript into an
  ordinary session. Send
  `{ catalogId, hostId, threadId, agentId?, sourceHomeId?, displayName? }`.
  `displayName` (1–500 characters) titles a new import only; the default is
  `Imported <catalog label> session`. The result is
  `{ sessionKey, importedItems, totalItems, complete, created }`. Importing again
  appends only new items. The limit is the most recent 50,000 items or 64 MiB;
  `complete: false` means older history was left out. Imported text is reference
  material, not a native continuation. See
  [Import transcripts](/nodes/session-catalogs#import-transcripts).

### GitHub publication methods

`sessions.github.options`, `sessions.github.publish`, `sessions.github.status`, and
`sessions.github.confirm` accept `agentId` with `sessionKey`. Send the session's agent
in all four, especially for the `global` key. An unknown or conflicting agent returns
`INVALID_REQUEST`.

- `sessions.github.options` can return `stale: true` with cached account details while
  it checks them. It has a five-second limit and then returns retryable
  `UNAVAILABLE`. The Gateway log lists the unfinished reads and their elapsed
  milliseconds in `githubOptionsPending`, for example `sessionMs` and
  `sharedReceiptMs`.
- `error.details.leaseAcquisition` explains why publish or confirm could not start:

| Value               | Code                         | Action                                                                                             |
| ------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `held`              | `FORBIDDEN`                  | Another holder has the workspace. The error names it.                                              |
| `store-unavailable` | `UNAVAILABLE`, retryable     | Retry the same key after the `reason` clears: `sqlite-busy`, `lifecycle-busy`, or `storage-error`. |
| `aborted`           | `UNAVAILABLE`, not retryable | The caller cancelled.                                                                              |

A workspace busy with a turn also returns retryable `UNAVAILABLE`.

Automatic recovery for the shared account stops after three failed attempts, or after
one more attempt for a publication over an hour old. It then records a failed status
and posts a message in the conversation. The publication may still have succeeded:
inspect the branch and pull request before you request a new one. See
[GitHub identity](/gateway/config-tools/github-identity).

### Activity recaps

`sessions.activitySummary.ensure` (`{ sessions: [{ key, agentId? }] }`, 1–20 entries,
`operator.write`) requests background recaps for sessions the caller may modify. It
returns `{ sessions: [{ key, agentId, activitySummary }] }` at once.
`activitySummary.state` is `current`, `stale`, `updating`, or `unavailable`, with
optional `text` and `updatedAt`. Request one only when `activitySummary.canEnsure` is
true. Generation uses the owning agent's utility model under the session owner's
model policy; a failure keeps the previous recap. `sessions.changed` reports
completion. See
[Activity session recaps](/reference/database-schemas/layout#activity-session-recaps).

## Chat history

`chat.history` returns messages ready for display. It removes directive tags, leaked
model control tokens, and text tool calls (`<tool_call>...</tool_call>`,
`<function_call>...</function_call>`, `<tool_calls>...</tool_calls>`,
`<function_calls>...</function_calls>`), and hides assistant answers that are only
`NO_REPLY`. It never hides user text. Its `sessionInfo` uses the same `hasActiveRun`
and `activeRunIds` rules as `sessions.list`. For eligible Claude CLI sessions it
merges the external transcript.

`chat.inject` (`operator.admin`) adds a message to the transcript. `chat.startup` opens a conversation
without waiting for the model catalog; load `models.list` separately when it has no
model facts.

Pages hold up to 512 KiB of messages; `maxBytes` can lower that. Send one of these as
`cursor`, instead of `offset` or `messageId`:

| Cursor                       | Use                                                                                                                                                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `deltaCursor`                | Catch up from the last page. Returns `{ kind: "delta", messages, deltaCursor, sessionInfo, inFlightRun? }`; apply each message like a live `session.message`. `{ kind: "reset" }` means fetch a normal page: the cursor is stale, or over 200 events behind. |
| `olderCursor`, `newerCursor` | Page in one direction with the same `sessionKey` and `agentId`. Continue through empty pages while the cursor is present. `windowReset: true` means reopen the history.                                                                                      |

- An oversized message arrives as a reference with its `__openclaw.id` and
  `truncated: true`. Read it with `chat.message.get` (`sessionKey`, `agentId?`,
  `messageId`, and the page's `sessionId`). `maxChars` allows up to 8,000,000
  characters per text field, within the WebSocket payload limit.
- After a session is deleted, reading its retained transcript needs
  `operator.admin`. `cron.history` checks access to its own run.
- Fork and Rewind can restore saved videos on clients that advertise
  `session-editor-inline-video`. Check `editorAttachmentsIncomplete` for files missing
  from the restored draft.
- `chat.toolTitles` is deprecated and returns `{ titles: {}, disabled: true }`.

## Chat input reconciliation

The `chat-input-custody-v1` server capability advertises `chat.send.queueMode` and
exact input receipts. It does not promise steering in mid-response: input that cannot
join a run may wait for a later turn.

Send the submission IDs as `chat.history.inputRunIds`:

| Result                                                              | Meaning                                     |
| ------------------------------------------------------------------- | ------------------------------------------- |
| `inputReceipts: [{ runId, state: "pending", queued?, cancelled? }]` | Kept, not yet consumed.                     |
| `inputReceipts: [{ runId, state: "consumed", consumedByEventId }]`  | Consumed by that event.                     |
| `inputConsumptions`                                                 | Consumed-only view for existing v4 clients. |

Keep uncertain input and its original `idempotencyKey` until a receipt settles it. A
`started` acknowledgment is not consumption, and a missing receipt proves nothing. If
the RPC is rejected, keep the input and show the error; do not change the queue mode.

Advertise `chat-history-queue-observation` in `connect.params.caps` to get
`pendingInputs.hasQueuedInput` from `chat.history` and `chat.startup`. It says whether
any unconsumed input is queued, across all pages. A missing field does not mean the
queue is empty. `queuedCount` counts the live queue. If saved run and queue states
disagree, the read returns retryable `UNAVAILABLE`.

### Steer queued input

`chat.steerNow` speeds up input that was already accepted. Send
`{ sessionKey, sessionId, runId, agentId? }` with the pending input's `runId`. It
needs `operator.write`, or `operator.sessions.write` for the caller's own session.

Without `retryQueued`, it asks the tools that delay the input to stop and returns
`{ status, tools }` (`ChatSteerNowResultSchema`):

| `status`      | Meaning                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------- |
| `interrupted` | Tools were asked to stop. For `exec`, only the wait ends; the command runs in the background. |
| `idle`        | No tool needed to stop.                                                                       |
| `blocked`     | `tools` lists tools that cannot stop safely. Nothing changed.                                 |
| `unavailable` | The runtime cannot do this.                                                                   |
| `settled`     | The input has no pending steering.                                                            |

Pending history items carry
`steerNow: { status: "available" | "blocked", tools: string[] }`. Offer **Send now**
only for `available`. `sessions.changed` with reason `agent.input.steering` refreshes
it. The Control UI ends supported waits itself and does not offer this action.

With `retryQueued: true`, a queued followup joins the current reply (**Steer**). It
uses that reply's model. The result (`ChatSteerResultSchema`) has no tools list:

| `status`   | Meaning                                                                                                                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accepted` | Admitted. Confirm consumption with the receipt.                                                                                                                                               |
| `queued`   | Not joined, with a reason: `no_active_run`, `target_ended`, `delivery_unavailable`, `unavailable`, `incompatible` (settings or policy mismatch), or `busy` (another operation has the input). |
| `settled`  | No longer available for retry.                                                                                                                                                                |

`steerOutcome` holds the last refusal until a retry or a Gateway restart. Do not
replay an uncertain delivery.

### Dismiss cancelled input

`chat.pendingInputs.dismiss` hides pending inputs that ended `cancelled`. It needs the
same scopes as `chat.steerNow`. Send `sessionKey`, `agentId?`, the `sessionId` from
`chat.history`, and 1–100 `inputIds`. It returns
`{ dismissedIds, runIds, missingIds }`: retire local copies of `runIds`, and treat
`missingIds` as gone. Retrying is safe. History keeps the input as a `display: false`
row without content. If any input is queued or in use, nothing changes and the call
returns `INVALID_REQUEST` with `details.code: "PENDING_INPUT_NOT_RETIRED"` and the
`inputIds`. A replaced session and incognito sessions are refused.

## Active-only human steering

These methods let an authenticated person correct a running turn without ever starting
a new one. They are off by default. Set `gateway.sessionControl.steeringEnabled` to
`true` to allow them. Turning the setting off refuses new requests and does not revoke
admitted ones.

1. Call `sessions.steerTarget` with `{ sessionKey, agentId? }`. It returns
   `{ target: { sessionId, runId } }`, or `{ target: null }` when nothing can be
   steered.
2. Call `sessions.steerActive` with
   `{ sessionKey, agentId?, sessionId, runId, message, idempotencyKey }`, using both
   returned IDs.

The caller must be an identified person with write access to the session. Agents,
shared-owner fallback, and read-only Session Share credentials do not qualify. An
idle, replaced, or unsupported target is refused: nothing starts, queues, or
interrupts. `message` is literal text; a leading slash is not a command.

The result is
`{ inputId, runId, status, receiptPersisted, messageSeq?, reason? }`:

| `status`        | Meaning                                                   |
| --------------- | --------------------------------------------------------- |
| `accepted`      | Delivered to the run. It does not mean the run completed. |
| `rejected`      | Not delivered.                                            |
| `indeterminate` | Delivery cannot be confirmed.                             |
| `in_flight`     | The original request is still in progress.                |

`receiptPersisted` says whether the delivery outcome was saved. After a lost or
uncertain response, retry the same request with the same `idempotencyKey`; it is never
injected twice while the session keeps its receipt. A new key could deliver the
correction twice. Changed requests conflict.

### Restricted Session Share writer transport

A separately approved paired device whose only scope is
`operator.session-share.steer` can connect as a restricted writer transport. It is not
a person, and it does not include `operator.session-share.read` or `operator.write`.
Combined scopes, role changes, and shared-token use are rejected.

The connection receives a minimal hello and ticks. It can call only
`session-share.steer.target` and `session-share.steer.send`, and only when the Session
Share plugin registers them. It cannot call `sessions.steerTarget`,
`sessions.steerActive`, chat, or administration. Token replacement, revocation, or
issuer rotation ends it. The transport alone does not grant access to a source or
steer remotely; the source must also approve a real person.

### Restricted writer opt-in

Set `gateway.sessionControl.publicationWriteEnabled` to `true` to admit that
transport. The default is off. It does not enable host steering or publication reads,
which have their own settings, and the source plugin must enable its writer
separately. Turning it off refuses new requests; admitted work may still deliver.

Session Share keeps its original list and read contracts. Optional catalog commands
add filters:

| Side           | Commands                                                                 | Filters                                                                  |
| -------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Node source    | `openclaw.sessions.catalog.list.v1`, `openclaw.sessions.catalog.read.v1` | List: `profileRelation`, `includeOriginalPath`. Read: `profileRelation`. |
| Gateway source | `session-share.catalog.list/read`, advertised in `features.methods`      | List: `profileRelation`. Original links are not available.               |

`profileRelation` targets `{ type: "github-account", id: "123" }` with relationship
`owned` or `involving`. Allow the node commands on the receiver and approve them on
the source. Receivers use the catalog pair when it is advertised, otherwise the
original pair. Filters narrow what is published; they do not grant access. See
[Session Share](/plugins/session-share) for setup.
