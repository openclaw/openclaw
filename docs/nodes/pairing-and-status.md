---
summary: "Pair a node to the Gateway, read its status, and upgrade a fleet in the right order"
read_when:
  - Pairing iOS/watchOS/Android nodes to a gateway
  - Reading node status, host stats, or approval scope
  - Upgrading a Gateway and its nodes across a protocol window
title: "Node pairing and status"
sidebarTitle: "Pairing and status"
---

## Pairing + status

A node needs two approvals: one for the device, and one for the commands it
declares. The direct Apple Watch setup code covers both for its fixed low-risk
commands.

Run these commands on the Gateway:

```bash
openclaw devices list
openclaw devices approve <deviceRequestId>
```

The node keeps retrying while approval is pending, at least every 30 seconds.
After you approve the device, it reconnects and requests its command surface:

```bash
openclaw nodes pending
openclaw nodes approve <nodeRequestId>
openclaw nodes status
openclaw nodes describe --node <idOrNameOrIp>
```

If a node reports that reconnect is paused, restart it with
`openclaw node restart` or rerun its foreground `openclaw node run` command. For an app node paused for manual pairing,
restart node mode or the app.

The two request IDs are different. Use `openclaw devices reject <deviceRequestId>`
to reject a device. Until you approve the surface, the node has no usable commands.

SSH-verified and administrator-issued bootstrap enrollment can approve the first
surface automatically. Trusted-network device approval does not. Later
additions of commands, capabilities, or permissions always need approval; commands
already approved keep working. [Gateway command policy](/nodes/command-policy) and
[local exec approvals](/tools/exec-approvals) still apply.

Device requests expire 5 minutes after the device's last retry. If a node retries with changed auth details (role, scopes, or public key), a new `requestId` replaces the old one, so run `openclaw devices list` again before approving. Command-surface requests do not expire with time; see [capability approval](/gateway/pairing#how-capability-approval-works).

- `nodes status` marks a node as **paired** when its device pairing role includes `node`.
- The Gateway marks the Mac you most recently used as `active`. See
  [Active computer presence](/nodes/presence).
- Token rotation cannot give a paired node a role its pairing approval never granted.
- `openclaw nodes remove --node <id|name|ip>` revokes the device's `node` role and disconnects its node sessions. A device that also has other roles stays paired for those. `operator.pairing` can remove other devices' node-only entries. A device revoking its own node role on a mixed-role device also needs `operator.admin`.
- The scopes you need to approve a node depend on the commands it declares. See
  [Node pairing approvals](/gateway/operator-scopes#node-pairing-approvals).

Headless node hosts and the macOS app report CPU count, load averages, memory, and
home-volume disk capacity every 60 seconds. `openclaw nodes status` and
`openclaw nodes describe` show them, with a last-known age for offline nodes.
Windows omits load averages. For the `hostStats` fields, see
[Node host stats](/gateway/protocol/presence#node-host-stats).

## Version skew and upgrade order

Upgrade the Gateway first, then each node.

An unattended POSIX job can stop with `host=node allowlist miss (ask=off)`
when its saved rule covers only the program that the shell runs. If the older
node can't identify the shell, upgrade the node and retry. For a simple command
where the shell runs the program directly, the Gateway can reuse the saved
rule once the node verifies both the shell and the program for that command.

If the shell runs the program through another launcher such as `env`, upgrading
alone may not restore the job. OpenClaw must also verify the launcher.
Review and [authorize the full command](/tools/exec-approvals) if OpenClaw
can verify it. If running the program directly has the same effect, you can
authorize that command separately.

The Gateway accepts nodes one protocol version behind (currently v3 nodes on a v4
Gateway) and logs `legacy node protocol accepted`. Such a node stays visible and
manageable, but plugin commands stay hidden until you upgrade it. Upgrade older
nodes directly on the machine before they can reconnect. Operator and UI
clients must use the current protocol.

A direct Apple Watch node also needs the current protocol. Update the watch app with
the Gateway.
