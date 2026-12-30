---
summary: "Platform default allowlists, dangerous-command opt-ins, and the gateway.nodes configuration"
read_when:
  - Checking which commands a platform allows by default
  - Opting into dangerous or privacy-heavy node commands
  - Configuring gateway.nodes and tools.exec
title: "Node command policy"
sidebarTitle: "Command policy"
---

## Command policy

A node command works only when all three are true:

1. The node declares the command when it connects.
2. You approved the command for that node.
3. The Gateway allows the command.

Approve commands with `openclaw nodes pending` and `openclaw nodes approve <nodeRequestId>`. This ID differs from the device request ID. When a node declares more commands later, approve again; the commands you approved before keep working. Local exec approvals and OS permissions still apply.

Commands that the Gateway allows by default:

| Platform | Commands allowed by default                                                                                                                                                                                                                                                                                                                                 |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| iOS      | `camera.list`, `location.get`, `device.info`, `device.status`, `contacts.search`, `calendar.events`, `reminders.list`, `photos.latest`, `motion.activity`, `motion.pedometer`, `system.notify`                                                                                                                                                              |
| watchOS  | `device.info`, `device.status`, `system.notify`                                                                                                                                                                                                                                                                                                             |
| Android  | `camera.list`, `location.get`, `notifications.list`, `notifications.actions`, `system.notify`, `device.info`, `device.status`, `device.permissions`, `device.health`, `device.apps`, `contacts.search`, `calendar.events`, `callLog.search`, `reminders.list`, `photos.latest`, `motion.activity`, `motion.pedometer`, `mobile.ui.observe`, `mobile.ui.act` |
| macOS    | `camera.list`, `camera.ptz.status`, `location.get`, `device.info`, `device.status`, `device.apps`, `contacts.search`, `calendar.events`, `reminders.list`, `photos.latest`, `motion.activity`, `motion.pedometer`, `system.notify`, `computer.act`                                                                                                          |
| Windows  | `camera.list`, `location.get`, `device.info`, `device.status`, `system.notify`, `computer.act`                                                                                                                                                                                                                                                              |
| Linux    | `system.notify`, `computer.act` (node host commands like `system.run` are approval-gated, see below)                                                                                                                                                                                                                                                        |

A command also needs support from the node. Android offers mobile UI commands only while Accessibility Control is on. Desktop nodes offer `computer.act` only while Computer Control is on. The macOS app does not offer the device and personal-data commands in the macOS row.

The Canvas plugin also allows `canvas.present`, `canvas.hide`, and `canvas.navigate` on macOS.

`talk.ptt.start`, `talk.ptt.stop`, `talk.ptt.cancel`, and `talk.ptt.once` are allowed by default for any node that supports Talk.

These desktop commands become available when you approve a pairing request that declares them: `system.run`, `system.run.prepare`, `system.which`, `browser.proxy`, `browser.proxy.upload.v1`, `mcp.tools.call.v1`, `screen.snapshot`, and `desktop.stream`. Desktop sharing is on by default on desktop nodes. On a Mac, change it under **Settings → This Mac → Capabilities → Desktop sharing**.

These dangerous or private commands must also be listed in `gateway.nodes.commands.allow`: `camera.snap`, `camera.clip`, `camera.ptz.control`, `screen.record`, `contacts.add`, `calendar.add`, `reminders.add`, `health.summary`, `sms.send`, `sms.search`. Dangerous commands from plugins need this too. `gateway.nodes.commands.deny` always wins.

See [Paired node desktops](/gateway/config-browser-ui-desktop#paired-node-desktops), [HealthKit summaries](/platforms/ios-healthkit), and [Computer use](/nodes/computer-use) for their own setup steps.

## Config (`openclaw.json`)

Node-related settings live under `gateway.nodes` and `tools.exec`:

```json5
{
  gateway: {
    nodes: {
      // Auto-approve first-time node pairing from trusted networks (CIDR list).
      // Disabled when unset. Never covers requests for scopes or upgrades.
      // Approves the device only: its commands still need
      // `openclaw nodes approve <requestId>`.
      pairing: {
        autoApproveCidrs: ["192.168.1.0/24"],
        // Approve a first-time node when its device key can be verified
        // over SSH (default: true). This also approves its commands.
        sshVerify: true,
      },
      // Trust agent-visible plugin tools published by paired nodes (default: true).
      pluginTools: {
        enabled: true,
      },
      // Persistently enable dangerous/privacy-heavy node commands.
      commands: {
        allow: ["camera.snap", "screen.record"],
        // Block exact command names even if defaults or commands.allow include them.
        deny: ["camera.clip"],
      },
    },
  },
  tools: {
    exec: {
      // Default exec host: "node" routes all exec calls to a paired node.
      host: "node",
      // Exec policy mode for node exec: allow only approved/allowlisted commands.
      mode: "allowlist",
      // Pin exec to a specific node (id or name). Omit to allow any node.
      node: "build-node",
    },
  },
}
```

Use exact command names. Set `gateway.nodes.pluginTools.enabled: false` to ignore all tools that nodes publish. See the [Gateway configuration reference](/gateway/config-gateway#gateway) for field details.

Per-agent exec node override:

```json5
{
  agents: {
    entries: {
      main: {
        tools: { exec: { node: "build-node" } },
      },
    },
  },
}
```

## Permissions map

Nodes may include a `permissions` map in `node.list` / `node.describe`, keyed by permission name (e.g. `screenRecording`, `accessibility`, `location`) with boolean values (`true` = granted).
