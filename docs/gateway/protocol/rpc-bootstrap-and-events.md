---
summary: "Session list bootstrap, the common event families, and the node helper and exec lifecycle contracts"
read_when:
  - Bootstrapping a session list in one subscribe call
  - Subscribing to a gateway event family
  - Implementing node helper methods or exec lifecycle handling
title: "Gateway protocol session bootstrap and events"
sidebarTitle: "Bootstrap and events"
doc-schema-version: 1
---

How a client bootstraps a session list in one call, the common gateway event families, and the node helper and exec lifecycle contracts.

## Session list bootstrap

Call `sessions.subscribe` with a non-empty `sessions.list` parameter object, such
as `{ limit: 60, ownerFirst: true }`, to subscribe and load the initial roster in
one request. The response is `{ subscribed: true, list }`, where `list` is the normal
`SessionsListResult`. Calling with `{}` returns only `{ subscribed: true }`. List
parameters select the snapshot; they do not filter the event subscription.

Listen for `sessions.changed` before making the request: events can arrive while the
snapshot is being built. Reconcile them with the response, and refresh with
`sessions.list` when an event only invalidates the list. After a reconnect, subscribe
and load a snapshot again.

### List options

Both `sessions.subscribe` and `sessions.list` accept these options:

| Option                      | Effect                                                                                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `excludeSubagentKeys: true` | Skips worker keys before pagination and keeps ordinary spawned chats. Send it only when `hello-ok.features.capabilities` includes `session-list-exclude-subagent-keys`.                                                                          |
| `excludeCronKeys: true`     | Skips scheduled session keys and keeps named chats created by scheduled jobs. Same capability.                                                                                                                                                   |
| `excludeCron: true`         | Also excludes those named chats.                                                                                                                                                                                                                 |
| `activeOnly: true`          | Returns only running or queued sessions. Identify rows by agent, key, and `sessionId` together, because each agent can own a `global` and `unknown` session. Those raw rows omit `childSessions` and `hasActiveSubagentRun`; use `hasActiveRun`. |
| `ownerFirst: true`          | Prepends up to 60 (or `limit`, when smaller) matching rows owned by the authenticated viewer to the first page.                                                                                                                                  |
| `rowMode: "compact"`        | Omits `contextWindows`, `contextWindowDefault`, `thinkingLevels`, `thinkingOptions`, `thinkingDefault`, `toolOverrides`, `providerReview`, `nativeRuntimeConsent`, `contextBudgetStatus`, `agentRuntime`, and `pluginExtensions`.                |
| `rowMode: "sidebar"`        | Returns navigation, identity, unread, run, placement, and membership facts only.                                                                                                                                                                 |
| `ifRowsRevision`            | Conditional read. See [conditional rows](#conditional-and-delta-rows).                                                                                                                                                                           |
| `source`                    | Diagnostic label only: `sidebar`, `dashboard`, `activity`, `sessions-page`, `chat-pane`, `agent-roster`, `command-palette`, or `skill-workshop`.                                                                                                 |

- Keep the same filters for every page in a window. With `ownerFirst`, `sessions.length` and `count` can exceed the page size, while `limitApplied`, `offset`, `nextOffset`, `hasMore`, and `totalCount` still describe the shared page. So advance with `nextOffset` and deduplicate by session key.
- Fields omitted by a row mode were not requested; do not clear cached values for them. Read details with `sessions.describe` or `chat.history.sessionInfo`.
- Message previews and fallback-model metadata can be absent from an early response. Missing historical titles and legacy ACP keys are repaired only by `openclaw doctor --fix`.
- `hasBoard` marks dashboard membership, and `childOwnerSessionKeys` lists the owners used by the `spawnedBy` filter. `snapshotAt` is the row's sampling time.

Subagent child rows carry an optional `subagentRunState`: `active` (running or queued),
`paused` (the run called `sessions_yield` and waits for a continuation), `interrupted`,
or `historical` (ended). A paused row keeps its yielded turn's `status` and `endedAt`,
usually `done`. Check `subagentRunState` before `status`, and let `hasActiveRun` win.
The pause survives a Gateway restart. `sessions.changed` carries the same field; the
`dashboard` row mode does not include it.

### Conditional and delta rows

Sidebar replies include an opaque `rowsRevision` and a `sharedFacts` array. A row's
`sharedFacts` holds indexes into that array: merge those partial objects into the row
first, and let the row's own fields win. Compact and dashboard callers opt in by
sending `ifRowsRevision: ""` on the first read.

| Send                                 | Receive                                                                                                              |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `ifRowsRevision: "<revision>"`       | `rowsUnchanged: true` and an empty `sessions` array when nothing changed. Counts, defaults, and facets stay current. |
| `ifRowsRevision: "delta:<revision>"` | Only changed or inserted rows in `sessions`, plus `rowsDelta` with `baseRevision` and `order`.                       |

To apply a delta, check that `baseRevision` matches your cached base, expand shared
facts, concatenate the cached base rows with the changed rows, then select the window by
the indexes in `order`. Base rows not listed are removed. A revision is scoped to its
query and connection. When no delta is available, or on older Gateways, you receive the
normal full row array.

### Message bodies in roster events

`sessions.subscribe` accepts `includeMessageBodies: true` to receive complete
`session.message` bodies, or `false` to stop. Set the initial preference with
`includeSessionMessageBodies: true` in `connect`.

A roster `session.message` carries `message` only when the client has an exact
`sessions.messages.subscribe` subscription for that session or requested bodies:

- Messages with role `custom` (plugin and extension records) omit `message` for every
  other client.
- Clients that advertise `roster-message-bodies-optional` also receive other roles
  without `message`. Other clients receive complete bodies for all other roles.

To render a session's custom rows live, subscribe to it with
`sessions.messages.subscribe`. In the Control UI, a plugin with an
`onEvent("session.message", ...)` listener requests bodies, so it receives complete
messages of every role automatically.

## Session message subscriptions and narration

`sessions.messages.subscribe` subscribes one connection to a session's live messages.

| Field                     | Meaning                                                                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `key`, optional `agentId` | Selects the session. The acknowledgment returns the normalized `key` and resolved `agentId`; keep the `agentId` for `global` sessions.                         |
| `mode`                    | Omit for full `chat` and `agent` streams. `"narration"` sends bounded snapshots.                                                                               |
| `subscriptionId`          | Stable opaque ID for this observer. Send it on resubscribe and unsubscribe. Omitting it selects the legacy single observer.                                    |
| `includeApprovals: true`  | Adds approval events, subject to normal approval authority.                                                                                                    |
| `initialHistory`          | Returns the first `chat.startup` snapshot in the acknowledgment. Accepts `cursor`, `knownState`, `limit`, `maxBytes`, `toolResultMaxChars`, and `inputRunIds`. |

`sessions.messages.unsubscribe` removes one observer. Repeating a subscribe replaces that
observer's mode. If several observers on a connection share a session, any full-stream
observer keeps delivery full. After an unsubscribe, remaining observers receive a
complete snapshot before appends resume.

With `initialHistory`, the response adds `initialHistory: { ok: true, payload }` or
`initialHistory: { ok: false, error }`. A history error leaves the subscription active;
retry the history read. It requires a Gateway that supports it and does not change wire
protocol v4.

Clients can advertise `chat-subscription-tail-v1` and send `initialHistory.knownState`
(an empty object on first open). A matching command revision avoids resending
the list. When the revision is missing or stale, clients with access to
`commands.list` can fetch the commands later. The Gateway omits the list and
its revision for those clients. Session-only viewers receive both inline.
Both paths keep available session details, including the required worker profile.

`initialHistory.maxBytes` limits the message page, not the entire response.
On first open, the browser Control UI requests a 6 KiB page only when the
Gateway offers `chat-subscription-tail-v1` in `connect.challenge` and the
browser advertises it in `connect`. Without that exchange, with native
authentication, or when resuming from a cursor, it keeps the usual 256 KiB page.

For a client advertising `chat-subscription-tail-v1` without a cursor, the
Gateway allows up to 256 KiB for an active reply in addition to the page,
within the Gateway's history limit. Unsaved text can then appear while a tool
is running.
Use [history cursors](/gateway/protocol/rpc-session-control#chat-history) for
older rows and `chat.message.get` to read an oversized row in full.

For browser Control UI operators, `chat-subscription-tail-v1` also enables
connection-wide scheduling, even without an `initialHistory` request. Only
plain `health` replies (no parameters or an empty object) and untargeted,
unscoped suspension, ordinary shutdown and explicitly droppable tick notices
can wait in the background queue. Regular `tick` events go directly to the
socket. All other replies, including `chat.send`, `chat.abort`,
`chat.message.get`, `health.ping` and parameterized `health`, can pass that queue.
On delegated connections, all `health` replies bypass the queue.
Match replies by request ID. This does not change permissions or interrupt
writes already handed to the socket.

Connect capabilities that narrow event delivery (they change delivery, not permissions):

| Capability                     | Effect                                                                                                                                                                                                                            |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session-scoped-events`        | Session events arrive only for subscribed sessions. Used by the ACP and MCP bridges.                                                                                                                                              |
| `session-scoped-stream-deltas` | `agent` frames and `chat` deltas arrive only for subscribed sessions; final, error, and aborted states still arrive for all. The Gateway echoes the flag in `hello-ok.features.capabilities`; a missing echo means full delivery. |
| `chat-only-assistant-text`     | Omits text-bearing `agent` events with `stream: "assistant"`. Use it only if you render assistant text solely from `chat`.                                                                                                        |

With `mode: "narration"`, `session.narration` snapshots replace `chat` deltas and raw
assistant events. Each contains `sessionKey`, optional `agentId`, `runId`, and `text`: at
most 16,384 characters of the current visible assistant tail, without hidden reasoning.

- An empty `text` retracts the previous narration.
- Snapshots arrive at most once every two seconds per session; the last one is sent just before the terminal event.
- Lifecycle, status, tool, final, abort, and error events still arrive, but tool events omit `args`, input `diff`, `partialResult`, and `result`. Fetch full output with `chat.message.get`.
- Raw thinking streams and in-progress preamble text are omitted.

## Common event families

Events with detailed contracts are covered below the table.

| Event                                                        | Contents and scope                                                                                                                                                                                                      |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `socket.drain`                                               | Session reset (`reset`, `new`) or deletion (`delete`) notice with `sessionKey`, `reason`, `ts`, and optional `agentId` and `sessionId`. Best-effort; reconcile after reconnects.                                        |
| `chat`, `agent`                                              | Run text and activity. See [chat and agent text](#chat-and-agent-text).                                                                                                                                                 |
| `agent.identity.changed`                                     | `{ agentId }`, `operator.read`.                                                                                                                                                                                         |
| `session.message`, `session.operation`, `session.tool`       | Transcript, in-flight operation, and tool updates for a subscribed session. Tool results keep bounded text in `content`; `details.aggregated` appears only without text content.                                        |
| `sessions.changed`                                           | Session index or metadata changed. See [session changes](#session-changes).                                                                                                                                             |
| `sessions.processes.changed`                                 | `{ sessionKey, agentId? }`, `operator.sessions.read`.                                                                                                                                                                   |
| `session.narration`                                          | Bounded assistant text for narration subscriptions.                                                                                                                                                                     |
| `session.approval`                                           | Sanitized pending and terminal approvals for an opted-in exact-session subscriber.                                                                                                                                      |
| `session.observer`                                           | Live session headline and status digest. Show its headline only while its `runId` is in `activeRunIds`. Optional `sessionId` and `lifecycleRevision` identify the lifecycle; `/clear` changes only `lifecycleRevision`. |
| `presence`                                                   | Presence snapshots, or keyed deltas for clients advertising `presence-deltas`. See [presence deltas](/gateway/protocol/presence#opt-in-presence-deltas).                                                                |
| `tick`                                                       | Periodic keepalive/liveness event.                                                                                                                                                                                      |
| `health`                                                     | Gateway health snapshot update.                                                                                                                                                                                         |
| `heartbeat`                                                  | Heartbeat event stream update; requires `operator.read`.                                                                                                                                                                |
| `cron`, `cron.inventory.changed`                             | See [cron events](#cron-events).                                                                                                                                                                                        |
| `worktrees.branches.changed`                                 | `{ repoRoot }`, `operator.write`, caller only.                                                                                                                                                                          |
| `projects.checkoutOptions.changed`                           | `{ projectId, agentId? }`, `operator.sessions.read`, caller only.                                                                                                                                                       |
| `shutdown`                                                   | Gateway shutdown. A tracked update restart may include `updateRunId` for `operator.admin` clients that advertise `shutdown-update-run-id`; query it with `update.runs.get` after reconnecting.                          |
| `node.pair.requested` / `node.pair.resolved`                 | Node pairing lifecycle.                                                                                                                                                                                                 |
| `node.invoke.request`                                        | Node invoke request broadcast.                                                                                                                                                                                          |
| `node.runnerInventory.changed`                               | `{ nodeId }`, `operator.read`.                                                                                                                                                                                          |
| `device.pair.requested` / `device.pair.resolved`             | Paired-device approval lifecycle.                                                                                                                                                                                       |
| `device.pair.changed`                                        | `{}`, `operator.pairing`.                                                                                                                                                                                               |
| `device.pair.setup.completed`                                | Setup-code handoff completed; `operator.pairing`.                                                                                                                                                                       |
| `device.pair.setup.deliveryUncertain`                        | Setup code retired, but delivery of its credential could not be confirmed; `operator.pairing`.                                                                                                                          |
| `voicewake.changed`                                          | Wake-word trigger config changed.                                                                                                                                                                                       |
| `plugins.changed`                                            | `{ generation }` after plugin runtime publication; refresh `plugins.list`.                                                                                                                                              |
| `config.changed`                                             | A config write persisted: path, new snapshot hash, and timestamp, never content. `operator.read`; refresh with `config.get`.                                                                                            |
| `skills.changed`                                             | `reason` is `watch`, `watch-unavailable`, `manual`, `remote-node`, `config-change`, or `workshop`. Passive disk changes publish about once per minute. `operator.read`; refresh with `skills.status`.                   |
| `exec.approval.requested` / `exec.approval.resolved`         | Exec approval lifecycle.                                                                                                                                                                                                |
| `plugin.approval.requested` / `plugin.approval.resolved`     | Plugin approval lifecycle.                                                                                                                                                                                              |
| `openclaw.approval.requested` / `openclaw.approval.resolved` | OpenClaw system-agent approval lifecycle.                                                                                                                                                                               |

### Chat and agent text

`chat` events carry UI chat updates, including `chat.inject`. A `state: "delta"` payload
carries the append in `deltaText`.

- The first text frame a recipient gets for a run includes the complete `message` snapshot. It already contains `deltaText`, so do not append it twice. Later frames omit `message`.
- `replace=true` means `deltaText` is the entire replacement text, including an empty string that clears it.
- Keep non-text message blocks across text appends.

For `agent` assistant events, `data.delta` is the append, `data.text` is an authoritative
snapshot that already includes it, and `data.replace` must be honored. Use either `chat`
or `agent` text for a display; consuming both duplicates output. Agent events carry no
session row.

Failed runs (`state: "error"`) may include `errorDetail` alongside `errorKind` and
`errorMessage`. All fields are optional: `provider`, `model`, `failoverReason`,
`rateLimitResetAt`, `providerRuntimeFailureKind`, `providerErrorCode`,
`providerErrorType`, `httpStatus`, and `providerErrorMessagePreview`. Strings are capped
at 300 characters, `httpStatus` is an integer from 100 through 599, and
`rateLimitResetAt` is a Unix timestamp in milliseconds. The preview is
credential-redacted; raw bodies are never included.

### Session changes

Keyed `sessions.changed` events carry the affected row in `session`, with the same
fields, permissions, and clock as `sessions.list`. Merge it into a held row when the
query's membership and page stay valid.

- **Clearing values:** omitted optional fields in a full row clear held values. When the nested row omits a field, honor an explicit top-level `null`. Nested values win when present.
- **Active runs:** `activeRunIds: null` means unknown, omission leaves the cache unchanged, and an array replaces it.
- **Model changes:** `catalogChanged: true` or a new `sessionModelRevision` means the model catalog for that session needs a refresh.
- **Commands:** `chat.metadata.changed` invalidates the command list unless `commandsChanged: false`.
- **Deletions:** delete events carry the removed `sessionId`. Do not delete a replacement with a different ID. A key-only delete or rowless global event only invalidates the list.
- **Collapsed messages:** `phase: "message"` without `messageId` or `messageSeq` covers several messages. Refetch history.
- **Refresh the list** for missing rows, keyless changes, `catalogChanged`, or filters you cannot evaluate from the row.
- **Usage:** `usageUpdatedAt` publishes at most once per 500 ms per agent.
- Incognito rows never appear in the roster.

Keyed `sessions.changed` and `session.message` events also carry ancestor rows, at most
64 in total:

| Field                 | Meaning                                                                                                                                   |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `ancestorSessions`    | Full rows for affected parents that the viewer can see, each with an opaque `ancestorRevision`.                                           |
| `ancestorSessionRefs` | `{ key, revision, snapshotAt }`, with `sessionId` and `agentId` when known, for ancestors already delivered unchanged on this connection. |

If `ancestorSessions` is present, coverage is complete. If both are absent, refresh the
list. Apply a reference only when you still hold that exact revision; otherwise refresh.

### Cron events

`cron` reports run and job changes. Its optional `job` contains `id`, `name`, `agentId`,
`enabled`, `updatedAtMs`, and the next/last run, running, and auto-disable fields in
`state`. Use `cron.get`, `cron.list`, or `cron.runs` for definitions, summaries, and
diagnostics. The `cron_changed` plugin hook still receives the full job. A `finished`
event already carries the next-run time, so do not expect a separate `scheduled` event for it.

`cron.inventory.changed` is a payload-free notice after a definition change or transfer
offer. It reaches every connection that can read cron; refresh your own inventory, and
debounce. Ordinary run events do not trigger it, but a run that disables its job does. Check `hello-ok.features.events` for support; when
it is absent, refresh on `cron` events instead.

## Session event row deltas

Clients can advertise two connect `caps` to shrink `sessions.changed` and
`session.message`. The protocol version is unchanged, and other clients keep the full
payloads.

With `session-row-deltas`, each `session` and `ancestorSessions` row is one of:

- `{ key, agentId?, version, full }`: a complete row. `retain: false` means do not keep it as a baseline.
- `{ key, agentId?, base, version, set, remove }`: a patch. Replace the top-level fields in `set` and delete those in `remove`; nested objects and arrays replace whole.

A patch needs the same agent/key and exact held `base` version. If it does not match,
discard the event and reconnect. Both ends keep at most 1,024 rows, least recently used
first. List and describe replies do not establish baselines.

`session-event-field-refs`, used together with it, replaces duplicate envelope values
with `sessionFieldRefs`: zero-based indexes into the decoded `session` row's own field
names, sorted in JavaScript's default string order. Restore those fields to the envelope.
An invalid index or a conflict with an explicit field uses the same reconnect recovery.

For swarm member details, read the nested row's `swarm.groups[].children`; the outer
envelope can contain only counts.

## Node helper methods

Nodes may call `skills.bins` to fetch the current list of skill executables
for auto-allow checks.

## Node exec lifecycle events

Nodes report `system.run` lifecycle through the node-role `node.event` RPC with
`event: "exec.started"`, `"exec.finished"`, or `"exec.denied"`. These are not the
operator `exec.approval.*` broadcasts.

The RPC accepts a JSON string in `payloadJSON` or an object in `payload`;
`payloadJSON` takes precedence. For example:

```json
{
  "event": "exec.finished",
  "payload": {
    "sessionKey": "agent:main:main",
    "runId": "<exec-run-id>",
    "host": "node",
    "exitCode": 0,
    "timedOut": false,
    "success": true,
    "output": "done"
  }
}
```

Include `sessionKey`, `runId`, and `host: "node"`. Additional fields are:

| Field                  | Meaning                                               |
| ---------------------- | ----------------------------------------------------- |
| `command`              | Raw or formatted command text.                        |
| `exitCode`, `timedOut` | Process completion code and timeout flag.             |
| `success`              | Producer result flag; does not control notifications. |
| `output`               | Bounded combined stdout, stderr, and error text.      |
| `reason`               | Denial reason for `exec.denied`.                      |
| `suppressNotifyOnExit` | Suppress this invocation's system notification.       |

Echo the correlation fields forwarded with `system.run`, including the issued run ID.
Events that do not match the authenticated node, connection, run ID, and bound session
return `handled: false` with `reason: "unmatched_exec_event"`.

Notifications:

- Finished events notify only for a timeout, a nonzero or unknown exit code, or nonempty output, and once per session and run ID.
- While the `system.run` caller still waits, the notification is held and sent only if that invocation fails.
- Denied events never notify or wake agent work.
- `tools.exec.notifyOnExit: false` or `suppressNotifyOnExit: true` suppresses notifications.

Node event delivery is best-effort, not a durable completion ledger.
