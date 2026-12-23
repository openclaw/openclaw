---
summary: "Gateway RPC families for device pairing, node invoke, approvals, Control UI commands, and automation"
read_when:
  - Pairing a device or minting a device token
  - Invoking a node or draining its pending work
  - Resolving approvals or driving Control UI commands
title: "Gateway protocol device, node, and approval methods"
sidebarTitle: "Devices, nodes, and approvals"
doc-schema-version: 1
---

RPC methods for pairing devices and nodes, running commands on nodes, resolving approvals,
controlling the Control UI, and scheduling automations.

## Device pairing and device tokens

| Method                                                            | Use                                                                                               |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `device.pair.list`                                                | List pending and paired devices.                                                                  |
| `device.pair.setupCode` (`operator.admin`)                        | Create a setup code for a mobile device, with a PNG QR code by default.                           |
| `device.pair.setupStatus` (`operator.admin`)                      | Check what happened to a setup code: `{ setupId }`.                                               |
| `device.pair.approve`, `device.pair.reject`, `device.pair.remove` | Manage pairing requests and paired devices.                                                       |
| `device.pair.rename`                                              | Set a label: `{ deviceId, label }`. It replaces the device's own name and stays after re-pairing. |
| `device.token.rotate`, `device.token.revoke`                      | Rotate or revoke a device token, within the device's role and the caller's scopes.                |

`device.pair.setupCode` and `device.pair.setupStatus` are not in
`hello-ok.features.methods`. `setupCode` returns:

| Field                     | Contents                                         |
| ------------------------- | ------------------------------------------------ |
| `setupCode`               | The code. It contains a short-lived credential.  |
| `qrDataUrl`               | Optional QR code                                 |
| `gatewayUrl`, `urlSource` | The Gateway address and where it came from       |
| `auth`                    | A label for the auth method, not a secret        |
| `access`                  | `full`, `limited`, or `node`                     |
| `setupId`, `expiresAtMs`  | For tracking the code. Older Gateways omit them. |

<Warning>
Do not log the setup code or keep it after pairing.
</Warning>

When the device finishes pairing, clients with `operator.pairing` receive
`device.pair.setup.completed` with `{ setupId, deviceId, deviceName?, access, ts }`. If the
Gateway cannot tell whether the device received its credentials, it sends
`device.pair.setup.deliveryUncertain` instead. The code is then used up: let the operator
check or remove the device, and create a new code.

Events can be missed. Before you show a code as expired, call `device.pair.setupStatus`. It
returns `{ completion }`, `{ deliveryUncertain }`, or neither when there is no result.

## Node pairing, invoke, and pending work

| Method                                                                        | Use                                                                                       |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `node.pair.list`, `node.pair.approve`, `node.pair.reject`, `node.pair.remove` | Manage approval of node capabilities. The Gateway creates a request when a node connects. |
| `node.list`, `node.describe`                                                  | Show known and connected nodes.                                                           |
| `node.rename`                                                                 | Change a node's label.                                                                    |
| `node.update`                                                                 | Ask a connected node to update itself now. `node.list` reports its progress.              |
| `node.invoke`                                                                 | Run a command on a connected node.                                                        |
| `node.invoke.result`                                                          | Node side: return the result.                                                             |
| `node.event`                                                                  | Node side: send an event to the Gateway.                                                  |
| `node.pluginTools.update`                                                     | Node side: replace the plugin and MCP tools the node offers to agents.                    |
| `node.pending.pull`, `node.pending.ack`                                       | Node side: read and confirm queued work.                                                  |
| `node.pending.enqueue`, `node.pending.drain`                                  | Queue work for an offline node.                                                           |

- A node can return `NODE_NOT_READY` only if it did not start the command. The Gateway then retries up to four times within the original deadline. Other failures are not retried.
- To call an MCP tool on a headless node, use `node.invoke` with the command `mcp.tools.call.v1`. The node must declare it, and pairing approval and `gateway.nodes.commands.deny` still apply.
- Work queued by a person is dropped if they lose access before the node picks it up.

## Approval families

| Method                                                                                                       | Use                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `approval.get` (`operator.approvals`)                                                                        | Read one pending or finished approval of any kind, with a stable `urlPath`.                                                       |
| `approval.resolve` (`operator.approvals`)                                                                    | Decide an approval by ID, `kind`, and decision. The first answer wins, and the recorded result is always returned.                |
| `approval.history` (`operator.approvals`)                                                                    | List finished approvals from the last 30 days, newest first, with an optional kind filter. Return the cursor exactly as received. |
| `exec.approval.request`, `exec.approval.get`, `exec.approval.list`, `exec.approval.resolve`                  | Command approvals only.                                                                                                           |
| `exec.approval.waitDecision`                                                                                 | Wait for one decision. Returns `null` on timeout.                                                                                 |
| `plugin.approval.request`, `plugin.approval.list`, `plugin.approval.waitDecision`, `plugin.approval.resolve` | Plugin approvals only.                                                                                                            |
| `exec.approvals.get`, `exec.approvals.set`                                                                   | Read and write the exec approval policy on the Gateway.                                                                           |
| `exec.approvals.node.get`, `exec.approvals.node.set`                                                         | Read and write the policy on a node.                                                                                              |

Disconnecting does not cancel a decision you already sent. If a reviewer loses access before
the decision is recorded, the approval stays pending for another reviewer.

**Policy writes.** `exec.approvals.get` returns `path`, `exists`, `hash`, `file` (redacted),
and `resolvedDefaults`. Send `file` and `baseHash` (that `hash`) to `exec.approvals.set`. A
missing or outdated hash is refused when a policy exists. `expectedOwnerId` is optional. See
[Local state owner routing](/gateway/protocol/versioning#local-state-owner-routing).

**Evidence for reviewers.** Plugin requests can include `reviewEvidence` with the full
details of the action. Read it with `approval.get` and `includeReviewEvidence: true` while
the request is pending.

**Approvals for invited participants.** When a session creator reviews an invited
participant's tool call, the approval can also offer **Allow for this session**: the
`allow-always` decision with the `participant-session-grant` scope. Only the Gateway can
issue that scope. To see it, along with `hasReviewEvidence`:

- send `includeParticipation: true` with `approval.get`, which also adds `canDecide`; or
- advertise the `approval-review-evidence` capability, for events, lists, replies, and history.

Without either, a pending request offers only **Allow once** and **Deny**.

## Control UI commands

`ui.command` (`operator.write`) sends layout and navigation commands: split, close, or focus
panes, show or hide the sidebar, the terminal and browser panels, and session navigation.

The command goes only to the Control UI connection that made the request or started the agent
turn. That connection must advertise the `ui-commands` capability. If it is gone, the call
fails with `UNAVAILABLE`.

## Automation, skills, and tools

| Method                                                                          | Use                                                                                                          |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `wake`                                                                          | Send text to the agent now or with the next heartbeat.                                                       |
| `cron.get`, `cron.list`, `cron.status`                                          | Read scheduled jobs.                                                                                         |
| `cron.add`, `cron.update`, `cron.remove`                                        | Change scheduled jobs. `cron.add` can omit `name`; the Gateway then derives one from the prompt.             |
| `cron.run`                                                                      | Start a job now.                                                                                             |
| `cron.runs`                                                                     | Read run history. Filter with `runId`.                                                                       |
| `cron.bind`                                                                     | Bind a job to its current parent conversation. Only the owner's agent turn in that conversation can call it. |
| `commands.list`, `skills.*`, `tools.catalog`, `tools.effective`, `tools.invoke` | See [Operator helper methods](/gateway/protocol/operator-methods#operator-helper-methods).                   |

`cron.run` returns `{ ok: true, enqueued: true, runId }` immediately. Add `waitTimeoutMs` to
wait for the outcome:

- `run` holds the finished run, as in `cron.runs`.
- `finished: true` without `run` means the run ended but you may not see its history.
- Neither field means the wait ended first. The run continues.

An agent that starts a job in its own or the main session gets the immediate answer, because
the job starts after the current turn.

`cron.runs` accepts `view: "summary"`, which omits `diagnostics`, `delivery`, and
`failureNotificationDelivery`. The default is `"full"`.
