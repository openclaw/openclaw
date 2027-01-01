---
summary: "Presence snapshots, node host stats, and broadcast event scoping"
read_when:
  - Rendering node presence or host stats in a client
  - Working out which broadcast events a session receives
title: "Gateway protocol presence and events"
sidebarTitle: "Presence and events"
doc-schema-version: 1
---

How the Gateway reports who and what is connected, and which events each client receives.

## Presence

`system-presence` returns one row per live operator connection, with `deviceId`, `roles`,
and `scopes`. Two tabs are two rows; group them by device or person. After the last
connection for an identity closes, one offline row can remain for up to five minutes.
Session-only readers see less. See [Broadcast event scoping](#broadcast-event-scoping).

`node.list` can include `lastSeenAtMs` and `lastSeenReason`. For connected nodes, the reason
is `connect` and the time is when they connected.

### Opt-in presence deltas

By default, each `presence` event carries the complete roster: `{ presence: [...] }`.
Advertise `presence-deltas` in connect `caps` to receive smaller updates. The event then
carries a reset:

```json
{
  "reset": true,
  "version": 12,
  "presence": [{ "connectionId": "connection-a", "ts": 1000 }],
  "keys": ["1"]
}
```

or a delta:

```json
{
  "base": 12,
  "version": 13,
  "upsert": [{ "key": "1", "set": { "ts": 2000 }, "unset": ["watchedSessions"] }],
  "remove": [],
  "order": ["1"]
}
```

- **Reset:** replace your roster. `keys` runs parallel to `presence`. Keys are opaque; do not parse or store them.
- **Delta:** apply it only when `base` matches your last version. Apply `remove` and `upsert`, then arrange the rows by `order`.
- **Upsert:** for an existing row, `set` replaces whole top-level fields and `unset` names removed fields. A new row arrives as `{ key, presence }`.
- **Mismatch:** request `system-presence` with `{ "snapshot": true }` to receive a reset. Without that parameter, the method returns a plain array.

The roster in the hello is not a base for deltas. The first event after each connect is a
reset. Slow clients can miss events, so expect a reset at any time.

**Start events on demand.** Advertise `hello-presence-self`, `presence-deltas`, and
`presence-on-demand` as a Control UI operator, and check that the Gateway lists
`presence-on-demand` in `hello-ok.features.capabilities`. The hello then contains only your
own row and no events follow. Request `system-presence` with `{ "snapshot": true }` to get
the roster and start events. Repeat this after each reconnect.

### Active computer

Native macOS nodes report activity with `node.presence.activity` events. The Gateway shows
the most recently used Mac in `node.list` and `node.describe`, and broadcasts
`node.presence` to clients with read scope. The optional `source` is `app` (use of
OpenClaw) or `system` (any input; needs the macOS Accessibility permission).
`{ "action": "clear" }` removes the reported activity. See
[Active computer presence](/nodes/presence).

### Node host stats

CLI node hosts and the macOS app report resource use when they connect and then every
60 seconds. They call `node.event` with an object `payload`, or its JSON string in
`payloadJSON`:

```json
{
  "event": "node.host.stats",
  "payload": {
    "cpuCount": 8,
    "loadAverage": [1.25, 1.1, 0.9],
    "memoryTotalBytes": 17179869184,
    "memoryFreeBytes": 4294967296,
    "diskTotalBytes": 1000000000000,
    "diskAvailableBytes": 250000000000
  }
}
```

| Field                                  | Rules                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------- |
| `cpuCount`                             | Integer from 1 to 4096.                                                                     |
| `loadAverage`                          | Optional 1-, 5-, and 15-minute averages, each from 0 to 100000. Windows omits it.           |
| `memoryTotalBytes`, `memoryFreeBytes`  | Integer bytes. Free cannot exceed total. On macOS, free memory includes reclaimable memory. |
| `diskTotalBytes`, `diskAvailableBytes` | Optional, sent together. They describe the volume that holds the home directory.            |

`diskAvailableBytes` is what an ordinary write can use now. On macOS, hosts can also send
`diskAvailableWithPurgeableBytes`, the larger figure that Finder and System Settings show. They
send it only when the Gateway advertises `node-host-stats-purgeable-disk-v1` and the value is
above `diskAvailableBytes`. Use it for display, not to check whether a write will fit. The saved
offline sample leaves it out.

The Gateway passes `diskAvailableWithPurgeableBytes` on only to clients that list
`purgeable-disk-v1` in their `connect` `caps`. This covers `node.list`, `node.describe`,
`node.hostStats` events and the Gateway's own figure in `system.info`. Other clients get the same
data without the field. `system.info` does not wait for macOS to work the figure out, so a client
that polls gets it in a later reply.

Clients read the values as `hostStats` in `node.list` and `node.describe`, and receive
`node.hostStats` events with `{ nodeId, hostStats }`. `updatedAtMs` is Gateway time. For an
offline node, `hostStats` holds the last saved sample, which can be old; show its age.

The `node.event` result has `reason: "updated"`, `"stale_connection"`, or
`"invalid_payload"`. An older Gateway can return `handled: false`; keep the normal schedule.

### Node background alive event

A paired node can report that it woke in the background. This does not mark it as connected:

```json
{
  "event": "node.presence.alive",
  "payloadJSON": "{\"trigger\":\"silent_push\",\"sentAtMs\":1737264000000,\"displayName\":\"Peter's iPhone\",\"version\":\"2026.4.28\",\"platform\":\"iOS 18.4.0\",\"deviceFamily\":\"iPhone\",\"modelIdentifier\":\"iPhone17,1\",\"pushTransport\":\"relay\"}"
}
```

`trigger` is `background`, `silent_push`, `bg_app_refresh`, `significant_location`,
`manual`, or `connect`. Unknown values become `background`.

```json
{
  "ok": true,
  "event": "node.presence.alive",
  "handled": true,
  "reason": "persisted"
}
```

Sessions without a paired device get `handled: false`. A bare `{ "ok": true }` from an older
Gateway does not confirm that the event was saved.

## Broadcast event scoping

| Event                                                   | Required scope                              |
| ------------------------------------------------------- | ------------------------------------------- |
| Chat, agent, and tool results                           | `operator.read`                             |
| `heartbeat`                                             | `operator.read`                             |
| `presence`                                              | `operator.read` or `operator.sessions.read` |
| `plugin.*`                                              | `operator.write` or `operator.admin`        |
| `plugin.approval.requested`, `plugin.approval.resolved` | `operator.approvals`                        |
| `tick`, `shutdown`, and other transport events          | Any authenticated session                   |

- A write or admin scope also satisfies the matching read scope.
- Session-only readers, such as guests, get a reduced presence row: `ts`, `lastActivityAt`, the person's `id`, `identity`, `name`, and `avatarUrl`, a `disconnect` reason, and watched sessions they can see. `presence.query` requires `operator.read`.
- Watched sessions are filtered for each recipient.
- Event sequence numbers are counted per connection. Two clients can see different numbers for the same event.

### Legacy node chat streams

New clients should use the operator connection and `sessions.messages.subscribe`. A legacy
node can send `chat.subscribe` through `node.event` only while an operator connection on the
same device can read that session. Send it again after the operator reconnects, and refresh
history through the operator.

| Error                   | Action                                                                |
| ----------------------- | --------------------------------------------------------------------- |
| Retryable `UNAVAILABLE` | The node or its pairing could not be verified. Reconnect, then retry. |
| `FORBIDDEN`             | Give the operator session read access.                                |

### Optional live tool output

Send `includeLiveToolOutput: true` with `sessions.messages.subscribe` to receive live
command output from the Codex harness. These updates arrive on `agent` or `session.tool`
events with `stream: "tool"`, `data.phase: "update"`, and `data.outputOnly: true`. Each one
contains all output so far.

- Without the option you still receive tool starts, inputs, reviews, and results.
- If any subscription to a session asks for live output, the connection receives it for that session. Filter it for views that did not ask.
- If you opt in during a run, reload history to get the current output.

### Older Gateways

Send `sessionKey` in `chat.metadata` only when `hello-ok.features.capabilities` includes
`session-scoped-chat-metadata`. Otherwise send the agent-only request, as `v2026.7.1-2`
requires. Its answer describes the agent, not the session's selected account.
