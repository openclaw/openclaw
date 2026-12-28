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

After `INVALID_REQUEST`, read the session again and correct the request. After a retryable
`UNAVAILABLE`, send the same request with the same key.

## Send messages

`chat.send` starts or continues a run. Include `agentId` when the session key does not name an
agent.

| Parameter             | Description                                                                                                                                                                         |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `timeoutMs`           | Agent run deadline. Default: `agents.defaults.timeoutSeconds`. Ending a client-side wait does not abort accepted work.                                                              |
| `idempotencyKey`      | Identifies one submission in the current session. See [Retry a send](#retry-a-send).                                                                                                |
| `queueMode`           | `steer`, `followup`, `collect`, or `interrupt`, for this request only.                                                                                                              |
| `fastMode: "auto"`    | Fast mode for model calls that start before the cutoff; later calls in the turn run without it.                                                                                     |
| `fastAutoOnSeconds`   | Cutoff for this request. Default: 60 seconds, or `agents.defaults.models["<provider>/<model>"].params.fastAutoOnSeconds`.                                                           |
| `expectedSessionId`   | Send only to this physical session. A missing or replaced target returns `details.reason: "session-incarnation-changed"`.                                                           |
| `expectedLeafEntryId` | Displayed branch leaf, or `null` for an empty view. Rejects with `details.reason: "active-leaf-changed"` when a rewind, branch switch, or reset moved the branch. Ignored by steer. |

- `interrupt` stops the current turn, then starts the new one.
- `steer` adds the message to the active run, or starts a turn when the session is idle.

A successful response means the message was accepted, not saved. `messageSeq` (starting at 1) is
present only once the message is in the transcript. Match your message by its submission ID, not
by its position or text.

`sessions.send` sends a message into an existing session. `sessions.steer` is deprecated; use
`chat.send` with `queueMode: "interrupt"`.

### Retry a send

If you get no response, send the same content again with the original `idempotencyKey` and
`sessionId`. The Gateway never runs a recorded message twice, even after a restart.

| Retry result                                                            | Meaning                                                                                   |
| ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| The cached response                                                     | The first response is still available.                                                    |
| `{ runId, status: "in_flight" }`                                        | The input is queued or running.                                                           |
| `{ runId, status: "ok" }`                                               | The input was accepted. It does not confirm completion or restart recovery.               |
| `UNAVAILABLE`, `status: "error"`, `details.reason: "chat-input-failed"` | This exact submission failed. After the user decides to send again, use a new message ID. |
| `INVALID_REQUEST`, `details.reason: "chat-request-conflict"`            | The key was already used with different content.                                          |
| Retryable error                                                         | The input was not recorded. Keep the pending payload.                                     |

If the reason is missing or unknown, the message may have been accepted. Keep the original ID,
and never replace it automatically. A retry fails if the session was deleted or replaced. Other
methods have their own retry rules.

### Private command replies

A command reply can contain text that only the requester may see. The requesting connection gets
it in `content` and `text`. Everyone else, and the history, gets a redacted form, which is also
in `message.openclawPrivateCommand: { content, text }`. Keep the private text in memory only.
Use the redacted form for caches, exports, and notifications.

### Run failures

- If the message cannot be accepted, the call returns an error. A storage failure also sends a `chat` error event. If the write outcome is unknown, the message may or may not be saved.
- If the model fails, you can first receive an `agent` event with `stream: "notice"` and `data.phase: "chat_error"`. Show `data.message`, and wait for the `chat` error before you reload the history. `data.error` has `errorKind`, `errorDetail`, and `stopReason`.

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

In `ownerSessionCounts`, `open` counts unarchived conversations, including interactive child
sessions (`dashboard:`). Subagents (`subagent:`) do not count toward either total. `running`
counts each open conversation once if it is working or waiting for a background command or
one or more subagents. Queued work does not count. A profile missing from the array has zero
counts. If the whole array is missing, the counts are unknown. For sidebar
totals, set `excludeCron`, `excludeSystem`, and `excludeDock`, send no other filters, and leave
out the global and unknown entries.

`activityExpiresAt` is when the list next changes because a session ages out of `activeMinutes` or
wakes from snooze. List again after that time; no event is sent. Use the Gateway's clock (`ts`).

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

To highlight search matches, advertise `session-search-match-lines` in `connect.caps`.
`sessions.search` hits can then include `matchLines`: up to 48 line numbers, starting at 0, in the
message text. Full history pages can include `startLine` (inclusive) and `endLine` (exclusive) on
`openclawStreamFallback`. If they are missing, link to the whole message.

### Subscribe to changes

| Method                                                         | Use                                                                                                                                                                                                                                          |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions.subscribe`                                           | Session change events for this connection. Accepts `sessions.list` parameters to return a first list; `{}` returns only the acknowledgment. See [Session list bootstrap](/gateway/protocol/rpc-bootstrap-and-events#session-list-bootstrap). |
| `sessions.messages.subscribe`, `sessions.messages.unsubscribe` | Message events for one session.                                                                                                                                                                                                              |

To also receive `session.approval` events, add `includeApprovals: true` to
`sessions.messages.subscribe`. This needs `operator.admin`, or `operator.approvals` on a paired
device. Pending approvals are in `approvalReplay`; the list is complete when `truncated` is false.
If the call returns `UNAVAILABLE`, you are not subscribed; retry.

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
| `surface`                                  | `"side-chat"` for a fork that normally copies only the current model context, or `"plugin-dock"` for a plugin dock. Saved as `createdSurface`; grants no access.                                          |
| `emitCommandHooks: true`, `succeedsParent` | With `parentSessionKey`: `succeedsParent: true` ends the parent with `session_end`; `false` keeps it and emits only `session_start`. Omitted keeps the legacy rollover. A fork cannot succeed its parent. |
| `sidebarRoot: true`                        | Lists new sessions at the top level of the sidebar. `parentSessionKey` still supplies settings and hooks. Ignored when adopting existing sessions; rejected for hidden subagent runs.                     |
| `idempotencyKey`                           | Replays creation for five minutes. Reuse only with identical parameters.                                                                                                                                  |

- `runStarted: false` with `runError`: creation succeeded but the first message was refused. Resend it to the returned key.
- Running sessions queue the message.
- `creationReplayed: true`: the session already existed. This call started nothing; check the original request before resending.

`sessions.title.prepare`
(`{ agentId, message, model?, catalogId?, incognito? }`, `operator.write`)
suggests a title for a new session. Use it as `displayName`. `title` can be `null`.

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

`sessions.patch` returns `entry` and, when known, the model and runtime in `resolved`.
`sessions.patchMany` returns ordered results and preserves successful changes.

Model refusals leave sessions unchanged. Retry temporary outages (`UNAVAILABLE`) later.
For unsupported models (`INVALID_REQUEST`), choose another.

| Fields                                                                                                                                                                     | Requirement                                                                               |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Organization fields, `model`, `thinkingLevel`, `fastMode`, and clearing them with `null`                                                                                   | `operator.write`, or `operator.sessions.write` on own sessions                            |
| `contextWindow` (an ID from the model's `contextWindows`; `null` restores `contextWindowDefault`), verbose, trace, reasoning visibility, tools, other privileged overrides | `operator.admin`, even when combined with other fields                                    |
| Saving a model as the agent default                                                                                                                                        | `operator.admin`                                                                          |
| Archive and restore on multi-user Gateways                                                                                                                                 | The session creator or `operator.admin`; membership and assigned ownership are not enough |
| `spawnedBy`, `spawnedWorkspaceDir`, `spawnedCwd`, `spawnDepth`, `subagentRole`, `subagentControlScope`                                                                     | Rejected; not patchable                                                                   |

**Archive, restore, snooze, and wake.** Send the session's current `sessionId` as
`expectedSessionId`. If the session was replaced, the call is refused.

- `archived: true` cancels all work in the session first. If that fails, the session is not archived; retry. Main sessions, `global`, and `unknown` cannot be archived.
- `snoozedUntil` takes a future time in epoch ms; `null` wakes the session. Archived and child sessions cannot be snoozed. The session keeps running and stays pinned. A new message or a finished run wakes it.

**Read markers.** To mark a session as read automatically, send `unread: false` with
`expectedMarkedUnreadAt` (`null` for none). If someone marked it unread later, nothing changes.
Send this on its own.

**Personal pins.** Advertise `personal-session-pins` in `connect.caps` and confirm
it in `hello-ok.features.capabilities`. `pinned` then changes only the caller's own
pin and needs a durable profile.

- Send `pinned` on its own. The response contains only the pin, so do not replace your whole row with it.
- Wake a snoozed session before you pin it.
- Without this capability, pins are shared with everyone.

**Undo an archive.** This needs personal pins and `session-archive-undo-v1`. Archive with
`archived: true`, `requestArchiveUndo: true`, and `expectedSessionId`. To undo, send
`archived: false` with the returned `archiveUndoToken`, without `pinned`. The token works once, on
the same connection, for up to one hour, and not after other changes to the archive or pin. If
undo is refused, restore the session normally.

`sessions.assignOwner` (`{ key, owner: { type, id } }`, `operator.write`) sets the
owner to a person or configured agent. The creator does not change. See
[Multi-user mode](/concepts/multi-user#assigning-an-owner).

### Session groups

| Method                                               | Use                                                                                                                                                                                                                           |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessions.groups.list`                               | Group names and order.                                                                                                                                                                                                        |
| `sessions.groups.create`                             | Adds `{ name }` (1–512 characters, trimmed; `operator.write`). An existing name succeeds unchanged. Returns `{ ok: true, groups: [{ name, position }], sectionOrder? }` and emits `sessions.changed` with `reason: "groups"`. |
| `sessions.groups.put`                                | Replaces the name list and order. Refuses to drop a group that has sessions.                                                                                                                                                  |
| `sessions.groups.rename`, `sessions.groups.delete`   | Also update the member sessions.                                                                                                                                                                                              |
| `sessions.groups.defaults`, `sessions.groups.update` | Read or replace a group's default folder and worktree settings (`operator.write`). Folders outside agent workspaces need `operator.admin`.                                                                                    |

A session belongs to the group in its `category`.

### Stop work

| Request                       | Stops                                                                                                                                      |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `chat.abort { sessionKey }`   | All active work in the session, including OpenAI-compatible HTTP runs and channel replies, and the hidden subagents of those runs.         |
| `chat.abort` with `runId`     | One run. Add the `sessionId` you observed to refuse a stale stop after the conversation is replaced.                                       |
| `sessions.abort` with `key`   | As above, plus hidden subagents from earlier turns. Queued inputs stay and run next unless you add `clearQueued: true` (not for `global`). |
| `sessions.abort` with `runId` | Only that run. `key` is optional.                                                                                                          |

These do not stop an interactive child chat. Stop that chat itself.

`aborted: true` means something was cancelled, including queued input. `runIds` can be empty and
`abortedRunId` can be `null`. If the run had already finished, `status` is `"no-active-run"`.

### Reset, delete, and compact

`sessions.reset`, `sessions.delete`, and `sessions.compact` maintain a session.

- **Reset:** send `expectedSessionId` to refuse a replaced session with
  `error.details.reason: "session-changed"`. Without it, reset is unconditional.
- **Delete:** `archivedOnly: true` requires an archived session. A missing session
  succeeds with `deleted: false`. A failed `expectedSessionId`,
  `expectedLifecycleRevision`, or `expectedSessionUpdatedAt` check returns
  `INVALID_REQUEST` with `session-changed`. Deleted long transcripts
  are removed after the reply. Their session IDs can't be reused until then.
- **Purge:** administrators can add `purge: true` with an exact
  `expectedSessionId` and without `deleteTranscript`. It returns `purged` or
  `already-absent` once the history is removed. On `UNAVAILABLE`, retry.

<Warning>
Purge removes the session, its transcript, and its search rows, and makes no backup
or `.deleted` file. History stored only in SQLite is lost unless you have a separate
backup. History already in cold-storage files stays there. Purge does not promise
that the data is erased from disk or backups. It keeps history that other sessions share.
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

`sessions.files.assets` accepts up to 64 `refs` of 4,096 characters each, with 1 MiB
per asset and 4 MiB in total (256 KiB per file for cloud repositories). `path` is the
file's `workspacePath` or `path`. It returns `{ assets }`, each
`{ ref, mimeType, content }` in base64 or `{ ref, error }`, where `error` is
`not_found`, `too_large`, `outside_session_boundary`, or `unsupported`. URLs with a
scheme, protocol-relative URLs, and fragments are unsupported.

### External session catalogs

- `sessions.catalog.list` lists session catalogs outside OpenClaw. `metadataOnly: true` leaves out the hosts.
- `sessions.catalog.import` (`operator.write`) copies a transcript into a session: `{ catalogId, hostId, threadId, agentId?, sourceHomeId?, displayName? }`. It returns `{ sessionKey, importedItems, totalItems, complete, created }`.

An import holds the most recent 50,000 items or 64 MiB. `complete: false` means older history was
left out. Import again to add new items. See
[Import transcripts](/nodes/session-catalogs#import-transcripts).

### GitHub publication methods

Call `sessions.github.options`, `sessions.github.publish`, `sessions.github.status`, and
`sessions.github.confirm` with `sessionKey` and the session's `agentId`.

- `stale: true` in `sessions.github.options` means the account details are from a cache.
- If publish or confirm cannot start, `error.details.leaseAcquisition` says why:

| Value               | Code                         | Action                                                                                             |
| ------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------- |
| `held`              | `FORBIDDEN`                  | Another holder has the workspace. The error names it.                                              |
| `store-unavailable` | `UNAVAILABLE`, retryable     | Retry the same key after the `reason` clears: `sqlite-busy`, `lifecycle-busy`, or `storage-error`. |
| `aborted`           | `UNAVAILABLE`, not retryable | The caller cancelled.                                                                              |

If the workspace is busy with a turn, the call also returns retryable `UNAVAILABLE`.

If a publication fails after several automatic attempts, the conversation shows a message. The
publication may still have succeeded: check the branch and pull request before you try again. See
[GitHub identity](/gateway/config-tools/github-identity).

### Activity recaps

`sessions.activitySummary.ensure` (`{ sessions: [{ key, agentId? }] }`, 1–20 entries,
`operator.write`) asks for a short recap of each session. Call it only when
`activitySummary.canEnsure` is true. It returns at once; `activitySummary.state` is `current`,
`stale`, `updating`, or `unavailable`, with optional `text` and `updatedAt`. `sessions.changed` tells you when a recap is ready.

## Chat history

`chat.history` returns messages that are ready to display. Control tokens, text tool calls, and
answers that are only `NO_REPLY` are removed. User text is never hidden.

`chat.inject` (`operator.admin`) adds a message to the transcript. `chat.startup` opens a conversation. If
it has no model details, load `models.list` separately.

Pages hold up to 512 KiB of messages by default. `maxBytes` can lower that or raise it to 6 MiB. Send one of these as
`cursor`, instead of `offset` or `messageId`:

| Cursor                       | Use                                                                                                                                                                                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `deltaCursor`                | Catch up from the last page. Returns `{ kind: "delta", messages, deltaCursor, sessionInfo, inFlightRun? }`; apply each message like a live `session.message`. `{ kind: "reset" }` means fetch a normal page: the cursor is stale, or over 200 events behind. |
| `olderCursor`, `newerCursor` | Page in one direction with the same `sessionKey` and `agentId`. Continue through empty pages while the cursor is present. `windowReset: true` means reopen the history.                                                                                      |

- An oversized message arrives as a reference with its `__openclaw.id` and
  `truncated: true`. Read it with `chat.message.get` (`sessionKey`, `agentId?`,
  `messageId`, and the page's `sessionId`). `maxChars` allows up to 8,000,000
  characters per text field, within the WebSocket payload limit.
- Reading the transcript of a deleted session needs `operator.admin`.
- Fork and Rewind can restore saved videos on clients that advertise
  `session-editor-inline-video`. Check `editorAttachmentsIncomplete` for files missing
  from the restored draft.
- `chat.toolTitles` is deprecated and returns no titles.

## Chat input reconciliation

Use this to find out whether the agent has read a message you sent. It needs the
`chat-input-custody-v1` capability on the Gateway, which also means that `chat.send` accepts
`queueMode`.

Send the submission IDs as `chat.history.inputRunIds`:

| Result                                                              | Meaning                                     |
| ------------------------------------------------------------------- | ------------------------------------------- |
| `inputReceipts: [{ runId, state: "pending", queued?, cancelled? }]` | Kept, not yet consumed.                     |
| `inputReceipts: [{ runId, state: "consumed", consumedByEventId }]`  | Consumed by that event.                     |
| `inputConsumptions`                                                 | Consumed-only view for existing v4 clients. |

Keep a message and its `idempotencyKey` until a receipt settles it. A missing receipt proves
nothing, and `started` does not mean the message was read.

Advertise `chat-history-queue-observation` in `connect.params.caps` to get
`pendingInputs.hasQueuedInput`, which says whether any message is still queued. If the field is
missing, the answer is unknown. `queuedCount` counts the live queue.

### Steer queued input

`chat.steerNow` makes the agent read a waiting message sooner. Send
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
only for `available`. `sessions.changed` with reason
`agent.input.steering` means it changed.

With `retryQueued: true`, a queued followup joins the current reply (**Steer**). It
uses that reply's model. The result (`ChatSteerResultSchema`) has no tools list:

| `status`   | Meaning                                                                                                                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accepted` | Admitted. Confirm consumption with the receipt.                                                                                                                                               |
| `queued`   | Not joined, with a reason: `no_active_run`, `target_ended`, `delivery_unavailable`, `unavailable`, `incompatible` (settings or policy mismatch), or `busy` (another operation has the input). |
| `settled`  | No longer available for retry.                                                                                                                                                                |

`steerOutcome` holds the last refusal. If you do not know whether a message was delivered, do not send
it again: the agent could read it twice.

### Dismiss cancelled input

`chat.pendingInputs.dismiss` hides messages that were cancelled before the agent read them. It
needs the same scopes as `chat.steerNow`. Send `sessionKey`, `agentId?`, `sessionId`, and 1–100
`inputIds`. It returns `{ dismissedIds, runIds, missingIds }`; remove your local copies of
`runIds`. If any message is still queued or in use, nothing changes and the call returns
`INVALID_REQUEST` with `details.code: "PENDING_INPUT_NOT_RETIRED"`. This does not work for
incognito sessions.

## Active-only human steering

These methods let an authenticated person correct a running turn without ever starting
a new one. They are off by default. Set `gateway.sessionControl.steeringEnabled` to
`true` to allow them.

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

If you get no clear response, retry the same request with the same `idempotencyKey`. A new key
could deliver the correction twice. `receiptPersisted` says whether the outcome was saved.

### Restricted Session Share writer transport

A paired device whose only scope is `operator.session-share.steer` can send corrections for the
[Session Share](/plugins/session-share) plugin. It can call only `session-share.steer.target` and
`session-share.steer.send`. It cannot read sessions, chat, or change settings. The source Gateway
must also approve a real person. Combining this scope with others is rejected.

### Restricted writer opt-in

Set `gateway.sessionControl.publicationWriteEnabled` to `true` to accept such devices. The default
is off. The source plugin must also turn on its writer. This does not turn on
`steeringEnabled` or publication reads.

To filter what Session Share lists, use these optional commands:

| Side           | Commands                                                                 | Filters                                                                  |
| -------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Node source    | `openclaw.sessions.catalog.list.v1`, `openclaw.sessions.catalog.read.v1` | List: `profileRelation`, `includeOriginalPath`. Read: `profileRelation`. |
| Gateway source | `session-share.catalog.list/read`, advertised in `features.methods`      | List: `profileRelation`. Original links are not available.               |

`profileRelation` selects sessions that a GitHub account owns or is involved in:
`{ type: "github-account", id: "123" }` with `owned` or `involving`. Allow the node commands on the
receiver and approve them on the source. Filters do not grant access.
