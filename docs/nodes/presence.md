---
summary: "Detect the Mac you most recently used and route node alerts there"
read_when:
  - You want OpenClaw to identify the active Mac
  - You are debugging last-input activity or active-node selection
  - You want to understand node connection notification routing
title: "Active computer presence"
---

Active computer presence tells the Gateway which connected macOS node received
the most recent activity. Basic presence works when you interact with the
OpenClaw app, without extra permissions. Optional **System-wide presence
detection** also includes physical mouse and keyboard activity in other apps.
OpenClaw uses that signal to mark one Mac as `active`, give the agent a stable
active-node hint, and route node connection alerts to the computer where you
are most likely present.

This is a recent-activity hint, not proof of which computer sent a chat
message. Device status and connection alerts use the freshest Mac across the
Gateway. The agent's prompt hint selects only among the requester's own nodes
and never falls back to another person's machine. The
[presence tool](/concepts/presence#ask-the-agent-about-presence) combines these
observations with the live roster of people and clients. Mobile nodes record
`node.presence.alive` beacons when they wake, without counting as active.

## Requirements

- The OpenClaw macOS app is paired and connected in node mode.
- Interact with the OpenClaw app to provide basic presence. Merely running or
  foregrounding the app does not count as activity.
- To include activity in other apps, enable **Settings -> Permissions ->
  System-wide presence detection** and grant **Accessibility** to the signed
  OpenClaw app. System-wide detection is off by default.
- For connection alerts, **Notifications** permission is also granted and the
  Mac node exposes `system.notify`.

Activity reporting is implemented only by the native macOS node. iOS,
Android, watchOS, and headless node hosts can report connection or background
last-seen state, but they do not compete for the active-computer designation.

## Check the active computer

1. Interact with the OpenClaw macOS app. No Accessibility permission is needed
   for this basic presence signal. To detect activity in other apps too, enable
   **Settings -> Permissions -> System-wide presence detection** and grant
   **Accessibility** in macOS System Settings.
2. Confirm the Mac node is connected:

   ```bash
   openclaw nodes status --connected
   ```

3. Click or type in OpenClaw on that Mac, then run:

   ```bash
   openclaw nodes status
   openclaw nodes describe --node <node-id-or-name>
   ```

The freshest eligible Mac is marked `active`. Status output shows its last-input
age; `describe` exposes `active`, `lastActiveAtMs`, and `presenceUpdatedAtMs`.
Activity is coalesced, so the display can take about 15 seconds to update.

## How activity becomes presence

The macOS app records input received by OpenClaw. With system-wide detection
and Accessibility, it also samples the system idle clock every two seconds.
It reports new activity at most every 15 seconds, with a keepalive every three
minutes while idle. The node sends an `idleSeconds` value; the Gateway derives
`lastActiveAtMs` from its own clock. Among connected Macs, the newest
`lastActiveAtMs` wins.

Disabling **System-wide presence detection** or losing Accessibility clears the
system-wide sample; app-local activity still counts. Without an app-local
sample, that Mac stays unselected until you interact with OpenClaw.
Disconnecting or replacing the node session clears its activity.

## Privacy and model context

System-wide detection is opt-in, separately from the Accessibility grant used
for UI automation. OpenClaw sends idle duration and the activity source, not
input content. It does not send key values, mouse coordinates, application
names, window titles, or raw input events.

System-wide detection reads the hardware HID state, so synthetic
computer-control events do not count as physical system-wide activity.
App-local detection records input delivered to OpenClaw and is not proof that
an event came from a physical device.

Continuous activity does not create model-facing system events. At turn
preparation, the dynamic context contains a compact hint with only the
authenticated node id:

```text
active_node=<node-id> active_node_identity=requester
```

When no connected Mac has current presence, the hint is `active_node=unknown`.
For shared-owner or unidentified turns the identity marker is
`active_node_identity=unknown`. A named person's hint requires a matching
authenticated node profile, not a device name or IP address.

Timestamps and display names stay out of the prompt. For current details, the
agent uses the `presence` tool or the `nodes` tool (`node.list`,
`node.describe`).

## How connection alerts are routed

After a node finishes its first successful Gateway handshake after approval,
OpenClaw waits 750 milliseconds so the connecting Mac can submit its first
activity sample. It then tries the connected notification-capable Mac with the
freshest activity.

- A Mac never gets an alert about its own connection. If the Mac that just
  connected has the freshest activity, you are already on it, so no alert is sent.
- If primary delivery succeeds, no other Mac receives the alert.
- If no active Mac is available or primary delivery fails, OpenClaw waits five
  seconds and tries every other connected Mac that exposes `system.notify`.
- Later reconnects, including after a Gateway restart, are silent.
- If the node disconnects before delivery, the alert is canceled.

## Troubleshooting

| Symptom                                   | Check                                                                                                                                                                                                                       |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No row is marked `active`                 | Confirm a native macOS node is connected, then click or type in OpenClaw. For activity outside OpenClaw, enable system-wide detection and check `permissions.accessibility: true` in `openclaw nodes describe --node <id>`. |
| The wrong Mac remains active              | Interact with OpenClaw on the Mac you want to use, wait for the coalescing window, then rerun `openclaw nodes status`. With system-wide detection enabled, physical input in other apps also counts.                        |
| Last-input data disappears                | Check whether the Mac disconnected or its node session was replaced. Disabling system-wide detection or revoking Accessibility clears the system-wide sample; app-local activity can still select the Mac.                  |
| The alert appears on several Macs         | Primary delivery was unavailable or failed, so the delayed fallback ran. Verify that the active Mac is connected, allows notifications, and exposes `system.notify`.                                                        |
| The agent does not mention the active Mac | Start a new turn after activity changes. The runtime hint is stable and compact; use the `nodes` tool for exact current metadata.                                                                                           |

For TCC recovery, see [macOS permissions](/platforms/mac/permissions). For node
connection and command failures, see [Node troubleshooting](/nodes/troubleshooting).

## Related

- [Nodes](/nodes)
- [Nodes CLI](/cli/nodes)
- [System presence](/concepts/presence)
- [Gateway protocol](/gateway/protocol/presence#presence)
- [macOS app](/platforms/macos)
