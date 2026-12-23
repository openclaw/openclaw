---
summary: "Detect the Mac you most recently used and route node alerts there"
read_when:
  - You want OpenClaw to identify the active Mac
  - You are debugging last-input activity or active-node selection
  - You want to understand node connection notification routing
title: "Active computer presence"
---

OpenClaw marks the Mac you most recently used as `active`. The agent gets that Mac
as a hint, and node connection alerts go to it. Basic presence counts
activity in the OpenClaw app and needs no extra permissions. Optional
**System-wide presence detection** also counts mouse and keyboard activity in
other apps.

This is a hint, not proof of which computer sent a chat message. Device status and
alerts use the freshest Mac across the Gateway. The agent's hint considers only
the requester's own nodes. The
[presence tool](/concepts/presence#ask-the-agent-about-presence) combines this
with the live roster of people and clients.

## Requirements

- The OpenClaw macOS app is paired and connected in node mode.
- For basic presence, interact with the OpenClaw app. Having it open or in front
  does not count.
- To include activity in other apps, enable **Settings -> Permissions ->
  System-wide presence detection** (off by default) and grant **Accessibility** to
  the OpenClaw app.
- For connection alerts, grant **Notifications**. The node must expose
  `system.notify`.

Only the native macOS app reports activity. iOS, Android, watchOS, and headless
node hosts can report connection or last-seen state, but are never marked active.

## Check the active computer

1. Confirm the Mac node is connected:

   ```bash
   openclaw nodes status --connected
   ```

2. Click or type in OpenClaw on that Mac, wait about 15 seconds, then run:

   ```bash
   openclaw nodes status
   openclaw nodes describe --node <node-id-or-name>
   ```

The active Mac is marked `active` with its last-input age. `describe` shows
`active`, `lastActiveAtMs`, and `presenceUpdatedAtMs`.

## How activity becomes presence

The connected Mac with the newest activity wins. New activity is reported at most
every 15 seconds.

If you turn off **System-wide presence detection** or revoke Accessibility, only
activity in the OpenClaw app counts. Disconnecting a Mac clears its activity.

## Privacy and model context

System-wide detection is a separate opt-in from the Accessibility grant used for UI
automation. OpenClaw sends idle duration and the activity source. It does not send
key values, mouse coordinates, application names, window titles, or input events.

System-wide detection ignores synthetic computer-control input. In-app detection
does not, so it is not proof that a person was at the Mac.

The agent's prompt contains only the node id:

```text
active_node=<node-id> active_node_identity=requester
```

With no current presence, the hint is `active_node=unknown`. For shared-owner or
unidentified turns, it is `active_node_identity=unknown`. For timestamps and names,
the agent uses the `presence` or `nodes` tool.

## How connection alerts are routed

When a newly approved node first connects, OpenClaw alerts the Mac with the freshest
activity.

- A Mac never gets an alert about its own connection. If the Mac that just
  connected is the active one, no alert is sent.
- If no Mac is active or delivery fails, OpenClaw waits five seconds and tries every
  other connected Mac that exposes `system.notify`.
- Later reconnects, including after a Gateway restart, are silent.

## Troubleshooting

| Symptom                                   | Check                                                                                                                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| No row is marked `active`                 | Confirm the macOS app is connected, then click or type in OpenClaw. For activity in other apps, enable system-wide detection and check `permissions.accessibility: true` in `openclaw nodes describe --node <id>`. |
| The wrong Mac remains active              | Interact with OpenClaw on the Mac you want, wait 15 seconds, then rerun `openclaw nodes status`.                                                                                                                   |
| Last-input data disappears                | Check whether the Mac disconnected, or whether system-wide detection or Accessibility was turned off.                                                                                                              |
| The alert appears on several Macs         | The active Mac was unavailable. Check that it is connected, allows notifications, and exposes `system.notify`.                                                                                                     |
| The agent does not mention the active Mac | Start a new turn after activity changes.                                                                                                                                                                           |

For TCC recovery, see [macOS permissions](/platforms/mac/permissions). For node
connection and command failures, see [Node troubleshooting](/nodes/troubleshooting).

## Related

- [Nodes](/nodes)
- [Nodes CLI](/cli/nodes)
- [System presence](/concepts/presence)
- [Gateway protocol](/gateway/protocol/presence#presence)
- [macOS app](/platforms/macos)
