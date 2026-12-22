---
summary: "CLI reference for `openclaw nodes` (status, pairing, invoke, camera/screen/location/notify and the macOS widget panel)"
read_when:
  - You're managing paired nodes (cameras, screen, or the macOS widget panel)
  - You need to approve requests or invoke node commands
title: "Nodes CLI"
---

# `openclaw nodes`

Manage paired nodes (devices) and invoke node capabilities.

Related: [Nodes overview](/nodes) - [Active computer presence](/nodes/presence) - [Camera nodes](/nodes/camera) - [Image nodes](/nodes/images)

Common options on every subcommand: `--url <url>`, `--token <token>`, `--timeout <ms>` (default varies by command), `--json`.

`--node` accepts an exact ID, IP address, display name, or an ID prefix of at least six characters. If two nodes share a name, use the exact ID.

## Status

```bash
openclaw nodes status
openclaw nodes status --connected
openclaw nodes status --last-connected 24h
openclaw nodes list
openclaw nodes describe --node <idOrNameOrIp>
```

| Command    | Shows                                                                                                     |
| ---------- | --------------------------------------------------------------------------------------------------------- |
| `status`   | One table with capabilities, version, last input, and host stats. The most recently used Mac is `active`. |
| `list`     | Pending and paired nodes in separate tables, with the last connection time.                               |
| `describe` | One node's capabilities, permissions, activity, and approved and pending commands.                        |

`status` and `list` accept `--connected` and `--last-connected <duration>` (for example `24h` or `7d`).

Host stats look like `load 3.2/24 · mem 151/192 GB · disk 1.2 TB free`: 1-minute load over CPU count, memory used over total, and free disk. When macOS reports purgeable space, the disk part also shows the larger figure that includes it, such as `disk 16 GB free (452 GB with purgeable)`. This needs a Gateway, node and CLI that all support the second figure. Offline nodes show their last known stats with an age. See [Node host stats](/gateway/protocol/presence#node-host-stats) and [Active computer presence](/nodes/presence).

## Pairing

```bash
openclaw nodes pending
openclaw nodes approve <requestId>
openclaw nodes reject <requestId>
openclaw nodes remove --node <id|name|ip>
openclaw nodes rename --node <id|name|ip> --name <displayName>
```

These commands approve what a node may do. Its connection is approved separately with `openclaw devices approve`, under a different request ID. Approve the device first; the node then reconnects and its request appears in `nodes pending`. See [Node pairing and status](/nodes/pairing-and-status#pairing-+-status) for the full sequence and [Node pairing](/gateway/pairing#ssh-verified-device-auto-approval-default) for automatic approval.

`pending` and `list` show the requested commands, mark new ones with `(new)`, and show the **Approval scopes** you need:

| Request                                                                                                                                                                                    | Scopes                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| No commands                                                                                                                                                                                | `operator.pairing`                    |
| Ordinary node commands                                                                                                                                                                     | `operator.pairing` + `operator.write` |
| `system.run`, `system.run.prepare`, `system.which`, `browser.proxy`, `browser.proxy.upload.v1`, `fs.listDir`, `terminal.upload`, `system.execApprovals.get`, or `system.execApprovals.set` | `operator.pairing` + `operator.admin` |

`pending` needs only `operator.pairing`.

`remove` disconnects the node and revokes its approvals. A device that also has other roles keeps them. It needs `operator.pairing`; a mixed-role device that revokes its own node role also needs `operator.admin`.

## Invoke

```bash
openclaw nodes invoke --node <id> --command system.which --params '{"bins":["uname"]}'
```

| Flag                      | Effect                                                                                            |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| `--command <command>`     | Required. For example `device.info`.                                                              |
| `--params <json>`         | JSON object (default `{}`).                                                                       |
| `--invoke-timeout <ms>`   | Time limit for the whole invocation (default `15000`).                                            |
| `--timeout <ms>`          | Gateway request timeout (default `30000`). Raised to at least the invoke timeout plus 10 seconds. |
| `--idempotency-key <key>` | Reuse the same key when you retry, to prevent a duplicate run. Generated when omitted.            |

`system.run` and `system.run.prepare` are blocked here. To run shell commands or list files, use the `exec` tool with `host=node`. `fs.listDir` returns sub-directories only.

## Notify, push, location, screen

```bash
openclaw nodes notify --node <id> --title "Build" --body "Done" --priority timeSensitive
openclaw nodes push --node <id> --title "OpenClaw" --environment sandbox
openclaw nodes location get --node <id> --accuracy precise
openclaw nodes screen record --node <id> --duration 10s --fps 10 --out ./clip.mp4
```

- `notify` sends a local notification on macOS, iOS, Android, and watchOS nodes. A directly connected watch must have OpenClaw open. Requires `--title` or `--body`. Options: `--sound <name>`, `--priority <passive|active|timeSensitive>`, `--delivery <system|overlay|auto>` (default `system`), `--invoke-timeout <ms>` (default `15000`).
- `push` sends an APNs test push to an iOS node and exits nonzero if Apple rejects it. Options: `--title <text>` (default `OpenClaw`), `--body <text>`, `--environment <sandbox|production>`.
- `location get` fetches the node's current location. Options: `--max-age <ms>` (accept a cached fix), `--accuracy <coarse|balanced|precise>`, `--location-timeout <ms>` (default `10000`), `--invoke-timeout <ms>` (default `20000`).
- `screen record` captures a short clip and prints the saved path. Options: `--screen <index>` (default `0`), `--duration <ms|10s>` (default `10000`), `--fps <fps>` (default `10`), `--no-audio`, `--out <path>`, `--invoke-timeout <ms>` (default `120000`).

For `screen record` and `camera clip`, `--duration` accepts milliseconds or a unit such as `500ms`, `10s`, or `1m`. Camera clips default to 3000 ms.

Camera and macOS widget-panel commands have their own docs: [Camera nodes](/nodes/camera), [Widget panel](/platforms/mac/canvas). `openclaw nodes canvas` has `present`, `hide`, and `navigate`.

## Related

- [CLI reference](/cli)
- [Nodes](/nodes)
