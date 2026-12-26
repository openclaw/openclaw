---
summary: "Protocol versions, the N-1 node window, client defaults, and local command routing"
read_when:
  - Debugging a protocol version mismatch
  - Setting minProtocol and maxProtocol in a client
  - Checking a client timeout, retry, or buffer default
  - Routing local administrative commands across CLI and Gateway versions
title: "Gateway protocol versioning"
sidebarTitle: "Versioning"
doc-schema-version: 1
---

Which protocol versions a client can use, the default client settings, and how local CLI
commands reach a running Gateway.

## Versioning

The current protocol is v4. Clients send `minProtocol` and `maxProtocol` when they connect.

| Client                                           | Accepted versions                                                           |
| ------------------------------------------------ | --------------------------------------------------------------------------- |
| Operator and UI clients                          | The range must include v4.                                                  |
| Nodes (`role: "node"` and `client.mode: "node"`) | v3 or v4. Plugin-owned commands are unavailable until a v3 node is updated. |
| Restart checks                                   | v3 or v4                                                                    |

`board.widget.put` rejects the retired A2UI `registered` widget format. Use HTML.

### Client constants

These are the reference client's defaults. Use them as a baseline for your own client.

| Setting                                                   | Default                                                                |
| --------------------------------------------------------- | ---------------------------------------------------------------------- |
| `PROTOCOL_VERSION`, `MIN_CLIENT_PROTOCOL_VERSION`         | `4`                                                                    |
| `MIN_NODE_PROTOCOL_VERSION`, `MIN_PROBE_PROTOCOL_VERSION` | `3`                                                                    |
| Request timeout (`requestTimeoutMs`)                      | 30 seconds                                                             |
| Connect timeout                                           | 30 seconds. Raise it with `OPENCLAW_HANDSHAKE_TIMEOUT_MS`.             |
| Reconnect delay                                           | 1 second, up to 30 seconds. At most 250 ms after a device-token close. |
| Tick interval before `hello-ok`                           | 30 seconds                                                             |
| Close on silence                                          | Code `4000` after twice the tick interval                              |
| `stopAndWait()` timeout                                   | 1 second                                                               |
| Grace before a stopped socket is terminated               | 250 ms                                                                 |
| `MAX_PAYLOAD_BYTES`                                       | 25 MB                                                                  |
| Chat attachment limit                                     | `agents.defaults.mediaMaxMb`, 20 MB decoded by default                 |
| Chat image limit                                          | The attachment limit or 6 MB, whichever is smaller                     |

After the handshake, use `policy.tickIntervalMs`, `policy.maxPayload`,
`policy.maxBufferedBytes`, and `policy.attachments` from `hello-ok` instead of these
defaults.

When the reference client closes a silent connection, it rejects all pending requests and
reconnects. It does not send them again. If every pending request has its own timeout, the
client waits for those timeouts first.

## Update consent and checkout identity

When `hello-ok.features.capabilities` includes `update-run-consent-identity-v1`,
`update.run` accepts two more fields:

| Field                                                       | Purpose                                                                                                                     |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `acceptCapabilities`                                        | `true` accepts plugin capability changes during the update. Omitting it does not.                                           |
| `checkout: { gitCommonDir }` or `checkout: { packageRoot }` | The installation you want to update. On a mismatch, nothing changes and the error names the right installation and command. |

An older Gateway cannot check the installation, so `openclaw update` can then update a
different installation that shares the same state directory. If you used
`--accept-capabilities` and consent could not be applied, the CLI exits with an error and
prints the command to retry.

## Local state owner routing

Some CLI commands change the state directory on this machine. When a Gateway is using that
directory, the CLI sends the change to it. When no Gateway is running, the CLI makes the
change itself. A configured remote Gateway or a URL override does not change this.

Requests need `operator.admin`, the `local-state-owner-routing-v1` capability, and the
capability for the operation:

| Command                                       | RPC                        | Capability                           |
| --------------------------------------------- | -------------------------- | ------------------------------------ |
| `worktrees create`                            | `worktrees.create`         | None                                 |
| `worktrees remove`                            | `worktrees.remove`         | `worktrees-remove-owner-v1`          |
| `worktrees restore`                           | `worktrees.restore`        | `worktrees-restore-owner-v1`         |
| `worktrees gc`                                | `worktrees.gc`             | `worktrees-gc-owner-v1`              |
| `worktrees recover-removal`                   | `worktrees.recoverRemoval` | `worktrees-recover-removal-owner-v1` |
| `worktrees retire-snapshot`                   | `worktrees.retireSnapshot` | `worktrees-retire-snapshot-owner-v1` |
| `pairing list`                                | `channels.pairing.list`    | `channels-pairing-list-owner-v1`     |
| `pairing approve`                             | `channels.pairing.approve` | `channels-pairing-approve-owner-v1`  |
| `approvals get` (default target)              | `exec.approvals.get`       | `exec-approvals-get-owner-v1`        |
| `approvals set` and allowlist edits (default) | `exec.approvals.set`       | `exec-approvals-set-owner-v1`        |

Requests carry `expectedOwnerId`, the Gateway the CLI found. Worktree creation also sends
`expectedRepoIdentity`, the repository directory's `device:inode`. `expectedOwnerId` is
required for `worktrees.recoverRemoval` and `worktrees.retireSnapshot`, and optional on
methods that older clients also use. See
[worktree methods](/concepts/managed-worktrees#gateway-methods),
[channel pairing](/gateway/protocol/rpc-system-and-channels#channel-dm-pairing), and
[approval methods](/gateway/protocol/rpc-devices-nodes-and-approvals#approval-families).

### Refusals and uncertain outcomes

| Error               | Meaning                                                  | Action                                                                                                                       |
| ------------------- | -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `OWNER_UNAVAILABLE` | The CLI could not tell which Gateway uses the directory. | Check that the Gateway is running and reachable.                                                                             |
| `OWNER_REFUSED`     | Nothing changed.                                         | Update the Gateway or fix authentication. To work offline, stop the Gateway, wait until it exits, and run the command again. |
| `OUTCOME_UNKNOWN`   | The change may have been made.                           | Inspect the target before you retry.                                                                                         |

A server error with `details.mutationAccepted: false` also means nothing changed. The CLI
waits up to ten minutes. It never retries or falls back to a local change by itself.

### Mixed versions and retained boundaries

<Warning>
Keep the CLI, Gateway, and SDK on the same version. Older CLI and SDK versions write
directly to the state database, which is unsupported while the Gateway is running. Stop the
Gateway before you use any tool that writes to its database.
</Warning>

Only the commands in the table above are routed. Agent setup, credentials, `exec-policy`,
session cleanup, and other local commands keep their own behavior. `sandbox recreate`
requires a stopped Gateway. See [Database schemas](/reference/database-schemas).
