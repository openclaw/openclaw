---
summary: "CLI helpers for the widget panel, camera, screen, location, SMS, and device data"
read_when:
  - Capturing a photo, clip, or screen recording from a node
  - Reading location, SMS, or device data from a node
  - Presenting a hosted widget on a Mac
title: "Node device commands"
sidebarTitle: "Device commands"
---

## macOS widget panel

```bash
openclaw nodes canvas present --node <idOrNameOrIp>
openclaw nodes canvas hide --node <idOrNameOrIp>
openclaw nodes canvas navigate "/__openclaw__/canvas/documents/<document-id>/index.html" --node <idOrNameOrIp>
```

- `canvas present` accepts an optional target plus
  `--x/--y/--width/--height` placement arguments.
- `canvas navigate` accepts a hosted widget-document path or an app-local
  Canvas URL.
- Agents use [`show_widget`](/tools/show-widget) with
  `presentation.target: "node_panel"` instead.

## Photos + videos (node camera)

Photos (`jpg`):

```bash
openclaw nodes camera list --node <idOrNameOrIp>
openclaw nodes camera snap --node <idOrNameOrIp>            # default: one node-selected photo
openclaw nodes camera snap --node <idOrNameOrIp> --facing front
openclaw nodes camera snap --node <idOrNameOrIp> --facing both # front then back (2 saved paths)
openclaw nodes camera snap --node <idOrNameOrIp> --device-id <id> --max-width 1200 --quality 0.9 --delay-ms 2000
```

Video clips (`mp4`):

```bash
openclaw nodes camera clip --node <idOrNameOrIp> --duration 10s
openclaw nodes camera clip --node <idOrNameOrIp> --duration 3000 --no-audio
```

- The node must be **foregrounded** for `camera.*` (background calls return `NODE_BACKGROUND_UNAVAILABLE`).
- Nodes clamp clip duration (see [Camera capture](/nodes/camera) for per-platform limits). The `nodes` agent tool also caps `durationMs` at 300000 (5 minutes).
- A denied Android permission fails with `*_PERMISSION_REQUIRED`.

## Screen recordings (nodes)

Supported nodes expose `screen.record` (mp4). Example:

```bash
openclaw nodes screen record --node <idOrNameOrIp> --duration 10s --fps 10
openclaw nodes screen record --node <idOrNameOrIp> --duration 10s --fps 10 --no-audio
```

- The `nodes` agent tool caps `durationMs` at 300000 (5 minutes); the node may allow less.
- On macOS, recordings above about 18.75 MiB of MP4 fail with `UNAVAILABLE: screen.record payload too large; reduce durationMs or fps`.
- `--no-audio` disables microphone capture on supported platforms.
- Use `--screen <index>` to select a display when multiple screens are available (0 = primary).

## Location (nodes)

```bash
openclaw nodes location get --node <idOrNameOrIp>
openclaw nodes location get --node <idOrNameOrIp> --accuracy precise --max-age 15000 --location-timeout 10000
```

Location is **off by default** on the node. See [Location command](/nodes/location-command) for parameters, the response, and error codes.

## SMS (Android nodes)

Android nodes can offer `sms.send` and `sms.search` when you grant the **SMS** permission and the device has telephony. Both are dangerous commands, so you must also add them to `gateway.nodes.commands.allow` (see [Command policy](/nodes/command-policy#command-policy)).

To allow only SMS search:

```json5
{
  gateway: {
    nodes: {
      commands: { allow: ["sms.search"] },
    },
  },
}
```

Add `sms.send` only when the node should also send messages.

Send a message:

```bash
openclaw nodes invoke --node <idOrNameOrIp> --command sms.send --params '{"to":"+15555550123","message":"Hello from OpenClaw"}'
```

A `requires explicit gateway.nodes.commands.allow opt-in` error means that the Gateway does not allow the command yet.

## Device and personal data commands

Which commands work by default depends on the platform; see [Command policy](/nodes/command-policy#command-policy).

Available families:

- `device.status`, `device.info` — iOS, Android, Windows.
- `device.permissions`, `device.health` — Android only.
- `device.apps` — Android and macOS nodes. It is off by default:
  - On Android, turn on Installed Apps sharing in Settings. It returns apps that the launcher shows.
  - On a macOS node host, start the node with `--share-installed-apps`. It accepts `query`, `limit`, and `includeSystem`, and returns `label`, `bundleId`, `path`, and `system`.
- `notifications.list`, `notifications.actions` — Android only.
- `photos.latest` — iOS, Android.
- `contacts.search` — iOS, Android (read-only default); `contacts.add` is dangerous and needs `gateway.nodes.commands.allow`.
- `calendar.events` — iOS, Android (read-only default); `calendar.add` is dangerous and needs `gateway.nodes.commands.allow`.
  On iOS, `calendarId` selects the calendar and must exist. To select by name, pass only `calendarTitle`. Omit both to use the default calendar.
- `reminders.list`, `reminders.add` — iOS only. `reminders.list` is read-only and allowed by default; `reminders.add` is dangerous and needs `gateway.nodes.commands.allow`.
  A nonblank `listId` selects the destination. If the device cannot resolve that ID, the command fails even when `listName` matches another list. Retry with a current ID. To select by name, omit `listId` and pass `listName`. Omit both to use the default list.
- `callLog.search` — Android only.
- `motion.activity`, `motion.pedometer` — iOS, Android; capability-gated by available sensors.

The `nodes` agent tool's `invoke` action accepts `invokeTimeoutMs`. Unless
`timeoutMs` is set, the Gateway transport timeout is that budget plus 30 seconds.

Example invokes:

```bash
openclaw nodes invoke --node <idOrNameOrIp> --command device.status --params '{}'
openclaw nodes invoke --node <idOrNameOrIp> --command device.apps --params '{"limit":10}'
openclaw nodes invoke --node <idOrNameOrIp> --command notifications.list --params '{}'
openclaw nodes invoke --node <idOrNameOrIp> --command photos.latest --params '{"limit":1}'
```
