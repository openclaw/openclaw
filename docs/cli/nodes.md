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

Ctrl+C cancels the lookup used to resolve `--node`, including the legacy paired-node
fallback. Camera and location reads can be interrupted before a node command starts.

For numeric options such as `--location-timeout`, `--max-age`, and `--quality`, omit
the flag to use its default. An explicit empty or whitespace-only value is invalid
and fails before node lookup or Gateway requests.

For `camera clip` and `screen record`, `--duration` accepts milliseconds or unit
suffixes such as `500ms`, `10s`, and `1m`. The parsed value must round to a positive
safe integer in milliseconds (1–9007199254740991). Zero, negative, malformed, and
sub-millisecond values that round to zero fail before node lookup or capture.
Omitting the flag keeps the defaults: 3000ms for camera clips and 10000ms for screen
recordings. Nodes may impose their own capture limits.

## Status

```bash
openclaw nodes status
openclaw nodes status --connected
openclaw nodes status --last-connected 24h
openclaw nodes list
openclaw nodes describe --node <idOrNameOrIp>
```

`status` and `list` both accept `--connected` (only connected nodes) and `--last-connected <duration>` (for example `24h` or `7d`, matching only nodes that connected within the duration). Both use the Gateway's recorded last connection time, including recent reconnects and disconnected nodes with known connection history. `list` shows pending and paired nodes in separate tables. Paired rows carry the most recent connect age (Last Connect). `status` shows one merged table with per-node capability, version, and last-input detail. A connected macOS node reports activity from interaction with OpenClaw without extra permissions. Optional **System-wide presence detection** also reports physical activity in other apps and requires Accessibility. The freshest row is marked `active`. See [Active computer presence](/nodes/presence). `describe` prints one node's capabilities, permissions, activity, and effective/pending invoke commands.

When host stats are available, `status` includes a detail fragment such as
`load 3.2/24 · mem 151/192 GB · disk 1.2 TB free`. `describe` shows the same
summary in its `Stats` row. Load is the 1-minute average followed by CPU count,
memory is used/total, and byte values use binary scaling with GB/TB labels.
Unavailable load or disk readings are omitted. Offline nodes show the saved
snapshot with an age such as `(last known 27d ago)`, measured from the snapshot's
original timestamp. See [Node host stats](/gateway/protocol/presence#node-host-stats).

`--node` accepts an exact ID, IP address, display name, or ID prefix of at least six characters. Exact ID and IP matches take precedence over names and prefixes. Within the strongest match, connected nodes take precedence. If clients share a name, use an exact ID to disambiguate. Client type does not choose the target.

## Pairing

```bash
openclaw nodes pending
openclaw nodes approve <requestId>
openclaw nodes reject <requestId>
openclaw nodes remove --node <id|name|ip>
openclaw nodes rename --node <id|name|ip> --name <displayName>
```

`pending` and `list` show **Approval scopes**: the operator permissions required to approve each request, separate from the commands and capabilities granted to the node.

Requested commands appear below the pending table as `<requestId>: commands a, b, c`. When the pairing response includes that node's approved command list, additions are marked `(new)`. Requests without commands keep the table-only display; `--json` is unchanged.

These commands manage the node's approved command/capability surface on its paired-device record. Device pairing (`openclaw devices approve`) gates the node's WebSocket `connect` handshake.

Rename/remove confirmations and command errors escape terminal control characters.
JSON responses preserve the original values.

For manual enrollment, first approve the device request, then restart or rerun
a node paused on `PAIRING_REQUIRED`. Its reconnect creates the separate request
shown by `nodes pending`. Approve that node request, whose ID differs from the
device request ID. See [Node pairing and status](/nodes/pairing-and-status#pairing-+-status)
for the complete sequence.

- `remove` revokes the device's `node` role and clears its approved and pending command/capability surfaces. It disconnects the device's node-role sessions. A mixed-role device keeps its record and other roles. A node-only device record is deleted.
- Removal stays effective even if worker cleanup reports an error: revoked node connections still close.
- `pending` only needs `operator.pairing` scope.
- `gateway.nodes.pairing.autoApproveCidrs` can approve explicitly trusted, first-time `role: node` device pairing. It is off by default and does not approve role upgrades or the separate command surface. That request still appears in `nodes pending`.
- `gateway.nodes.pairing.sshVerify` is on by default. It auto-approves first-time `role: node` device pairing when the gateway can verify the device key over SSH to the node host. The first capability surface is approved in the same step. See [Node pairing](/gateway/pairing#ssh-verified-device-auto-approval-default).
- `approve` scope requirements follow the pending request's declared commands:
  - commandless request: `operator.pairing`
  - ordinary node commands: `operator.pairing` + `operator.write`
  - admin-sensitive commands (`system.run`, `system.run.prepare`, `system.which`, `browser.proxy`, `browser.proxy.upload.v1`, `fs.listDir`, and `system.execApprovals.get/set`): `operator.pairing` + `operator.admin`
- These requirements classify node commands relayed through `node.invoke`. The top-level Gateway `fs.listDir` RPC needs `operator.write` for workspace-contained host browsing and `operator.admin` when `nodeId` is present.
- `remove` scope: `operator.pairing` can remove non-operator node rows. A device-token caller revoking its own node role on a mixed-role device additionally needs `operator.admin`.

## Invoke

```bash
openclaw nodes invoke --node <id> --command system.which --params '{"bins":["uname"]}'
```

Flags:

- `--command <command>` (required): e.g. `device.info`.
- `--params <json>`: JSON object string (default `{}`).
- `--invoke-timeout <ms>`: node invoke timeout as a positive integer (default `15000`).
- `--timeout <ms>`: Gateway transport timeout (default `30000`). For a positive invoke timeout, the effective transport timeout is `max(timeout, invokeTimeout + 10000)`, allowing transport grace beyond the node's invoke deadline.
- `--idempotency-key <key>`: optional nonempty request key that prevents duplicate runs. An explicit empty value fails before node lookup or Gateway requests. Supplied keys retain their exact bytes, including whitespace; omitting the flag generates a key.

The invocation timeout covers Gateway checks, node wake-up, readiness retries, and the node response. Clock adjustments do not reset or extend this elapsed-time budget.

`system.run` and `system.run.prepare` are blocked here. Use the `exec` tool with `host=node` for shell execution instead. `system.which` is allowed through `invoke`. `fs.listDir` returns sub-directories only (the new-session folder picker contract); use the `exec` tool with `host=node` to list files or full directory contents.

## Notify, push, location, screen

```bash
openclaw nodes notify --node <id> --title "Build" --body "Done" --priority timeSensitive
openclaw nodes push --node <id> --title "OpenClaw" --environment sandbox
openclaw nodes location get --node <id> --accuracy precise
openclaw nodes screen record --node <id> --duration 10s --fps 10 --out ./clip.mp4
```

- `notify` sends a local notification on a node that declares `system.notify`, including macOS, iOS, Android, and direct watchOS nodes. Direct watchOS delivery requires OpenClaw to be active. Requires `--title` or `--body`. Options: `--sound <name>`, `--priority <passive|active|timeSensitive>`, `--delivery <system|overlay|auto>` (default `system`), `--invoke-timeout <ms>` (default `15000`). The macOS app reports the delivery and priority it used. Builds without the time-sensitive notification entitlement send `timeSensitive` at `active`, and the CLI says so. It also says when `auto` delivery fell back to the in-app overlay.
- `push` sends an APNs test push to an iOS node. Options: `--title <text>` (default `OpenClaw`), `--body <text>`, `--environment <sandbox|production>` to override the detected APNs environment. Accepted delivery exits `0`. A typed APNs rejection preserves the complete text or JSON diagnostic and exits non-zero.
- `location get` fetches the node's current location. Options: `--max-age <ms>` (reuse a cached fix), `--accuracy <coarse|balanced|precise>`, `--location-timeout <ms>` (default `10000`), `--invoke-timeout <ms>` (default `20000`).
- `screen record` captures a short clip and prints the saved path (or writes JSON with `--json`). Options: `--screen <index>` (default `0`), `--duration <ms|10s>` (default `10000`), `--fps <fps>` (default `10`), `--no-audio`, `--out <path>`, `--invoke-timeout <ms>` (default `120000`).
- Explicit screen output paths are staged beside the destination. They replace it only after a complete write. A failed write leaves an existing file unchanged.

Camera and macOS widget-panel commands have their own docs: [Camera nodes](/nodes/camera), [Widget panel](/platforms/mac/canvas). The bundled experimental Canvas plugin registers `openclaw nodes canvas` with the surviving `present`, `hide`, and `navigate` subcommands.

## Related

- [CLI reference](/cli)
- [Nodes](/nodes)
