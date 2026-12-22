---
summary: "See which people and devices are connected to the Gateway, who can see them, and what the fields mean"
read_when:
  - You want to know who or what is connected
  - A device row is duplicated, stale, or missing
  - You are writing a client that reports presence
title: "Presence"
---

Presence shows who and what is connected to the Gateway now: the Gateway itself, the Mac app, WebChat, nodes, and people. See it under **Settings → Devices** in the Control UI, or in the macOS app's **Instances** tab.

To find the Mac you used last and send node alerts there, see [Active computer presence](/nodes/presence).

## Ask the agent about presence

Your agent has a `presence` tool that lists people, their connected devices, and recent activity. Over RPC, the method is `presence.query`.

| Parameter  | Meaning                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| `action`   | `list` (default), `person`, or `device`.                                                                      |
| `person`   | Required for `person`: `me`, a returned person/profile ID, or an unambiguous display name.                    |
| `deviceId` | Required for `device`: a device ID returned by presence.                                                      |
| `include`  | Optional array of `devices`, `network`, and `location`. Network and location detail also include device rows. |
| `limit`    | Maximum people in a list, from 1 to 100; default 50. Truncated results are identified.                        |

Examples:

```json
{ "action": "list" }
```

```json
{ "action": "person", "person": "me", "include": ["devices"] }
```

```json
{ "action": "person", "person": "Alex", "include": ["network", "location"] }
```

- `list` returns one row per person, including you, not one per browser tab.
- `me` is the signed-in person who asked. Without one, the result is `identity-unavailable`. An unclear name returns a list of matches.
- Online means connected, even with an idle tab. Missing activity is `null`, which does not mean the person is inactive.
- Devices that are not linked to a person are listed separately. Matching names or IP addresses do not link them.
- `network` adds the connection IP. `location` adds a rough place from the [geolocation plugin](/plugins/geolocation). A VPN can make it wrong. Presence never uses GPS.

Presence is live only. It cannot tell you about devices that have disconnected.

Callers need `operator.read`. Configured channel owners can also ask in a chat app; other channel users cannot. Scheduled runs need an owner with that access.

From the CLI:

```bash
openclaw gateway call presence.query --params '{"action":"person","person":"me","include":["devices"]}' --json
```

## Presence fields (what shows up)

| Field                            | Meaning                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------- |
| `instanceId`                     | Stable client ID, usually `connect.client.instanceId`. Optional but recommended.                  |
| `host`                           | Readable host name.                                                                               |
| `clientId`                       | Type of client, such as a terminal or native app.                                                 |
| `ip`                             | IP address, when known. Left out for loopback connections, such as an SSH tunnel.                 |
| `version`                        | Client version.                                                                                   |
| `deviceFamily`/`modelIdentifier` | Hardware.                                                                                         |
| `timeZone`                       | Time zone that the client reports, such as `Europe/Vienna`.                                       |
| `mode`                           | `ui`, `webchat`, `cli`, `backend`, `node`, `probe`, or `test`.                                    |
| `lastInputSeconds`               | Seconds since the last user input, when known.                                                    |
| `reason`                         | Text from the client. The Gateway itself sends `self`, `connect`, and `disconnect`.               |
| `deviceId`, `roles`, `scopes`    | Device identity and access from the connection.                                                   |
| `ts`                             | Last update in milliseconds since the epoch, including heartbeats. Not the time of user activity. |
| `onlineSince`                    | When the person's current online period started.                                                  |
| `lastActivityAt`                 | The person's latest activity in that period. Missing until there is some.                         |
| `connectionLastActivityAt`       | Latest activity on this connection.                                                               |
| `connectionId`                   | ID of the connection.                                                                             |
| `watchedSessions`                | Sessions the client has open that you can also see.                                               |

## Who can see presence

Everyone with `operator.read` (included in `operator.write` and `operator.admin`) can see other people's online times, activity times, and time zones. Nodes, pairing-only operators, and other connections without read access get an empty list. The `system-presence` RPC needs the same access.

You see a watched session only if you can see it in `sessions.list`. Hidden, draft, and incognito sessions follow the same rules.

To hide people from each other completely, use separate Gateways.

<a id="producers-where-presence-comes-from" />
<a id="connection-rows-and-beacon-deduplication" />

## What gets a row

- The Gateway itself, always.
- Each connected client. Two browser tabs make two rows, but the Control UI groups them under one person.
- Each connected node, by device.

Short connections do not appear: clients in `cli`, `backend`, or `probe` mode, such as CLI commands.

A row is removed 5 minutes after its last update. The list holds up to 200 entries, and the oldest go first. After a device disconnects, one offline row can stay until then. Reconnecting removes it.

Clients can send more details with the `system-event` method. Send a stable `deviceId` or `instanceId`, so that updates go to the same row.

## Online and recent activity

A connected person is **Online**. The label also shows recent use of OpenClaw:

| Label                    | Meaning                                |
| ------------------------ | -------------------------------------- |
| **Active**               | Used OpenClaw in the last two minutes. |
| **Idle**                 | Last used it two minutes ago or more.  |
| **Activity unavailable** | The client does not report activity.   |

Typing, clicking, and scrolling count. Background tabs, incoming messages, and reconnects do not. A person who only reads can become idle. The displayed time can be up to 30 seconds old.

<a id="remotetunnel-caveat-loopback-ips" />
<a id="consumers" />

## Debugging tips

- To see the list for your connection, call `system-presence` on the Gateway.
- If you see duplicates, check for several open tabs. For your own client, check that it sends the same `client.instanceId` when it connects and in later updates.
- To receive only changed fields, see [presence deltas](/gateway/protocol/presence#opt-in-presence-deltas).
- In the macOS **Instances** tab, Active, Idle, and Stale show the age of the last update, not a person's activity.

## Related

<CardGroup cols={2}>
  <Card title="Active computer presence" href="/nodes/presence" icon="computer-mouse">
    How physical Mac input selects an active node and routes connection alerts.
  </Card>
  <Card title="Typing indicators" href="/concepts/typing-indicators" icon="ellipsis">
    When typing indicators are sent and how to tune them.
  </Card>
  <Card title="Streaming and chunking" href="/concepts/streaming" icon="bars-staggered">
    Outbound streaming, chunking, and per-channel formatting.
  </Card>
  <Card title="Gateway architecture" href="/concepts/architecture" icon="diagram-project">
    Gateway components and the WebSocket protocol that drives presence updates.
  </Card>
  <Card title="Gateway protocol" href="/gateway/protocol" icon="plug">
    The wire protocol for `connect`, `system-event`, and `system-presence`.
  </Card>
</CardGroup>
