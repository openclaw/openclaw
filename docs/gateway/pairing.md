---
summary: "Pair a node with the Gateway and approve the commands it may run"
read_when:
  - Implementing node pairing approvals without macOS UI
  - Adding CLI flows for approving remote nodes
  - Extending gateway protocol with node management
title: "Node pairing"
---

A node needs two approvals before agents can use it:

1. **Device pairing** lets the device connect.
2. **Command approval** lets the connected node expose its commands and capabilities. Until you approve them, none of its commands run.

You can approve in the Control UI, the macOS app or the CLI. Some devices are approved [automatically](#ssh-verified-device-auto-approval-default). To pair phones and chat senders, see [Channel pairing](/channels/pairing).

## One-paste node pairing

In the Control UI Devices page, open the pairing dialog, choose **Node host**, and run the generated command on the device:

```bash
openclaw node run --pair "oc-pair://<setup-code>"
```

This approves the device and the commands it first declares, including `system.run`. The link works once and expires after 10 minutes. Flags such as `--host`, `--port`, `--context-path`, `--tls`/`--no-tls` and `--tls-fingerprint` override its values.

<Warning>
Local [exec approvals](/tools/exec-approvals) on the node default to `full` with `ask: "off"`. If that is too broad, change them before you use a link.
</Warning>

An expired link does not remove the paired device. Remove the device separately.

<a id="cli-workflow-headless-friendly" />

## Pair from the CLI

1. Start the node. It keeps retrying until you approve it.
2. Approve the device on the Gateway host. Device requests expire after 5 minutes.

   ```bash
   openclaw devices list
   openclaw devices approve <deviceRequestId>
   ```

3. When the node reconnects, approve its commands. This is a separate request with its own ID.

   ```bash
   openclaw nodes pending
   openclaw nodes approve <nodeRequestId>
   openclaw nodes status
   ```

If the node reports that reconnect is paused, run `openclaw node restart` on it, or stop and rerun its foreground command.

Other commands:

```bash
openclaw nodes describe --node <idOrNameOrIp>
openclaw nodes reject <nodeRequestId>
openclaw nodes remove --node <id|name|ip>
openclaw nodes rename --node <id|name|ip> --name "Living Room iPad"
```

## How capability approval works

- A command runs only if the node declares it, you approved it, and [Gateway policy](/gateway/config-gateway) (`gateway.nodes.commands.allow` and `gateway.nodes.commands.deny`) permits it. The node's own [exec approvals](/tools/exec-approvals) and OS permissions also apply.
- If a node later declares more commands, that needs a new approval. Commands you already approved keep working meanwhile.
- Command requests do not expire. They wait until you approve or reject them, or the node no longer needs them.
- Commands sent before approval are dropped, not queued.
- After you remove and pair a node again, its older queued messages do not run.

The scopes you need to approve depend on the commands. See [Node pairing approvals](/gateway/operator-scopes#node-pairing-approvals).

**Work started by a node** gets fewer tools than work you start. An agent request from a node can reply only through its session's saved channel route. To choose another recipient, use the operator `agent` or `send` method.

## Silent local pairing

Connections from the Gateway host itself are approved without a prompt, including role and scope upgrades and a new node's first commands. This covers SSH tunnels to the Gateway, because anyone with SSH access to the host can already read its token. Later command changes, and nodes whose token you revoked, still need approval.

If people can reach the port without a shell, or several people use the machine, require approval for every device:

```json5
{
  gateway: {
    nodes: {
      pairing: {
        autoApproveLocal: false,
      },
    },
  },
}
```

A local connection that carries `Forwarded`, `X-Forwarded-*` or `X-Real-IP` headers does not count as local. See [Trusted proxy auth](/gateway/trusted-proxy-auth).

<a id="silent-pairing-supersede-cleanup" />

Clients that start with a fresh state directory each time, such as containers, pair as a new device on every run. When one of them pairs, the Gateway removes older disconnected local pairings with the same client and name. It never removes browser, desktop app, remote or manually approved pairings, or pairings that saved automations run on. Remove those with `openclaw devices remove <deviceId>`.

## SSH-verified device auto-approval (default)

When a new node connects from a private address, the Gateway connects back to it over SSH and runs `openclaw node identity --json`. If the device key matches, both the device and its first commands are approved. Later command changes still need approval.

This works when:

- The Gateway's OS user, or `sshVerify.user`, can SSH to the node without a prompt, and the host key is already trusted.
- `openclaw` is on the remote `PATH` for non-interactive `sh -lc`.
- The node connects directly from a private, link-local or CGNAT address, or from `sshVerify.cidrs` when set.

If the check fails, approve the node by hand. After a key mismatch, the Gateway waits 5 minutes before it checks that host again.

Settings under `gateway.nodes.pairing` apply without a restart:

| Key                   | Type              | Default           | Description                                   |
| --------------------- | ----------------- | ----------------- | --------------------------------------------- |
| `autoApproveLocal`    | boolean           | `true`            | Approve connections from the Gateway host     |
| `autoApproveCidrs`    | string[]          | unset             | Approve new node devices from these addresses |
| `sshVerify`           | boolean or object | on                | `false` turns the SSH check off               |
| `sshVerify.user`      | string            | Gateway's OS user | SSH user                                      |
| `sshVerify.identity`  | string            | SSH default       | Path to an SSH key                            |
| `sshVerify.timeoutMs` | number            | `7000`            | Timeout for the check                         |
| `sshVerify.cidrs`     | string[]          | private ranges    | Addresses to check                            |

## Trusted-CIDR device auto-approval

To approve new node devices from a network you trust, list its addresses:

```json5
{
  gateway: {
    nodes: {
      pairing: {
        autoApproveCidrs: ["192.168.1.0/24"],
      },
    },
  },
}
```

This approves only the device. Approve its commands with `openclaw nodes approve`. Operator and browser clients, and any later role or scope change, still need manual approval.

## Metadata-upgrade auto-approval

When a paired device on the Gateway host reconnects with a new display name or OS version, the change is accepted without a prompt. This also holds with `autoApproveLocal: false`, except for browsers.

Remote browsers, and browsers signed in with a device token, Tailscale or a trusted proxy, need approval for such changes.

<a id="auto-approval-macos-app" />

## Manual approval (macOS app)

The macOS app shows node and device requests in one panel with the name, platform, address and requested access. Command execution and admin access are highlighted. Expand **Details** for the rest.

- **Approve Node** approves the node's commands. **Command-Return** does the same when one request is shown.
- **Approve All** and **Reject All** cover only the requests you can see.
- **Not Now** or **Escape** hides the panel. The requests stay open.

The app approves a node's first commands by itself when the device was paired without a prompt and the app can SSH to the Gateway host as the same user.

<a id="qr-pairing-helpers" />

## Pair with a QR code

`/pair qr` shows a pairing code to scan. The code is not saved. After you reload or reconnect the Control UI, run `/pair qr` again.

## OpenClaw ID nodes (Labs)

An OpenClaw ID invitation replaces both manual approvals. For setup, see [OpenClaw ID nodes](/gateway/remote#openclaw-id-nodes-labs).

The owner must compare the full code (eight characters for v2, six digits for v1) and approve the node's name, platform, commands and capabilities. The node's first connection is then paired automatically, once. Anything beyond what the owner approved needs normal command approval.

- After `openclaw nodes remove`, the same key needs manual approval. So does a second device with the same key.
- Removing or revoking the node's OpenClaw ID key disconnects it and deletes its node pairing. A new invitation for that key pairs automatically again.

### Gateway API for owner clients

| Step                       | Call                                                                                                                                                                            |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Register an invitation     | `openclawId.authority`, action `register_node_invite`, with `{cap, proofKey}` (base64url). Tunnel clients can use `POST /_openclaw-id/v1/node-invites` with `{cap, proof_key}`. |
| Approve, remove or deny    | `openclawId.authority`, action `submit`, with an owner-signed `MembershipChange`: `add_node`, `remove_node` or `deny_invite`.                                                   |
| List nodes and invitations | `openclawId.people`. `link.nodes` has the admitted nodes. `link.nodeInvites` has the pending ones with `verificationCode`, `peerKey`, `requestedAt` and `decideBy`.             |
| Watch for changes          | Fetch the list again on the `openclawId.people.changed` event. Never submit an approval because of an event.                                                                    |

The registration response has `discoveryUrl` (or null) and `version`. Include the `--discovery-url` flag in the commands you show. Never send the join link itself to the Gateway; it contains a secret.

## API surface (gateway protocol)

| Method              | Use                                                                                                                                                                                 |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node.pair.list`    | List pending and paired nodes. Needs `operator.pairing`.                                                                                                                            |
| `node.pair.approve` | Approve a request. [Scopes](/gateway/operator-scopes#node-pairing-approvals) depend on its commands.                                                                                |
| `node.pair.reject`  | Reject a request.                                                                                                                                                                   |
| `node.pair.remove`  | Remove the node role and disconnect it. A device that is also an operator keeps that role. Needs `operator.pairing`, plus `operator.admin` when a device removes its own node role. |
| `node.rename`       | Change the display name.                                                                                                                                                            |
| `node.update`       | Ask a connected node to update itself. Needs `operator.pairing`.                                                                                                                    |

Events: `node.pair.requested` when a request is created, and `node.pair.resolved` when it is approved, rejected or cleared.

`node.presence.alive` updates last-seen data only for authenticated, paired nodes.

## Storage (local, private)

Pairings and device tokens are in `~/.openclaw/state/openclaw.sqlite`, or under `OPENCLAW_STATE_DIR` when set. Protect this file; it contains secrets. Rotate a device token with `openclaw devices rotate`.

To import pairings from an older release, stop the Gateway and run `openclaw doctor --fix`. Upgrade the Gateway and every CLI that uses the same state directory together, because older versions delete waiting command requests after 5 minutes.

## Related

- [Channel pairing](/channels/pairing)
- [Gateway protocol auth](/gateway/protocol/auth) — the wire contract for device identity, pairing signatures, and device tokens
- [Nodes CLI](/cli/nodes)
- [Devices CLI](/cli/devices)
