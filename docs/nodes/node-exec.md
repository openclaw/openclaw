---
summary: "Allowlist node commands, point exec at a node, and invoke commands directly"
read_when:
  - Routing exec tool calls to a paired node
  - Allowlisting node commands or binding exec to one node
  - Invoking a node command over raw RPC
title: "Run commands on a node"
sidebarTitle: "Node exec"
---

## Allowlist the commands

Exec approvals are **per node host**. Add allowlist entries from the gateway:

```bash
openclaw approvals allowlist add --node <id|name|ip> "/usr/bin/uname"
openclaw approvals allowlist add --node <id|name|ip> "/usr/bin/sw_vers"
```

Approvals live on the node host in
`~/.openclaw/state/openclaw.sqlite#exec_approvals_config`.

## Point exec at the node

Configure defaults (gateway config):

```bash
openclaw config set tools.exec.host node
openclaw config set tools.exec.mode allowlist
openclaw config set tools.exec.node "<id-or-name>"
```

Or per session:

```text
/exec host=node security=allowlist node=<id-or-name>
```

Once set, any `exec` call with `host=node` runs on the node host (subject to the node allowlist/approvals).

Quote arguments containing literal shell separators, such as OAuth callback URLs:
`/usr/bin/printf '%s\n' 'http://127.0.0.1:9876/oauth2/callback?state=example&code=example'`.

Child commands keep the node's profile and state paths but not its service
identity, so `openclaw gateway status` and `openclaw update` inspect the Gateway
independently of the node service.

`host=auto` will not implicitly choose the node on its own. An explicit per-call `host=node` request is allowed from `auto` only when no sandbox runtime is active; while a sandbox runtime is active, `auto` rejects it. To run on a node from a sandboxed session, or to make node exec the session default, set `tools.exec.host=node` or `/exec host=node ...` explicitly.

Related:

- [Node host CLI](/cli/node)
- [Exec tool](/tools/exec)
- [Exec approvals](/tools/exec-approvals)

## SSH machines

To run individual commands on a computer without installing OpenClaw there, save it as an SSH machine.
The remote account needs a working SSH login and `/bin/sh`. OpenClaw uses the account's existing files and permissions.
It does not copy your workspace or keep a shell open between calls.

1. On the computer running OpenClaw, make sure its service account can sign in with an SSH key without a password prompt. Use a real host name or IP address. OpenClaw uses an isolated SSH configuration, so aliases from your personal SSH config do not apply.
2. Verify the host key with the person who manages the machine. Add the verified key to the service account's `known_hosts`. If a key changes, verify the replacement before updating that file.
3. As an admin, open **Settings → Devices → Connect a device → Use SSH**. Enter a name such as `Lab`, the address, port, and SSH username. Select **Verify and save**. OpenClaw checks the connection before saving the entry in `gateway.nodes.ssh`.
4. Open **Systems → Command center** to see the machine alongside paired devices. SSH connects on demand. It does not report live measurements or host a full OpenClaw worker.

Admins can choose an SSH machine in the device menu below the message box in **New session**. The chat stays on the Gateway and sends commands to that node. Use the same node target as a paired device. For example, ask the agent to list nodes and check disk space on Lab. The agent uses `nodes` with `action: "status"`, then `exec` with `{ "node": "ssh:Lab", "command": "df -h" }`. To target the current chat, send `/exec host=node node=ssh:Lab`. Use the node ID if two names match.

SSH supports foreground commands without environment overrides or a terminal. Unknown or unavailable targets never fall back to local execution.

In **Settings → Agents**, choose the agent and open **Tools → SSH machines**. **All saved machines** includes machines you add later. Choose **Selected only** and turn on the machines the agent can use. Leave all switches off to allow none. Command and approval rules still apply.

For example, selecting only `Lab` saves this list in the agent’s existing exec settings:

```json5
{
  agents: {
    entries: {
      research: { tools: { exec: { allowMachines: ["Lab"] } } },
    },
  },
}
```

Names are case-sensitive. Use `[]` to allow no saved machines. Update the list if you rename a machine. A missing or disallowed name stops the command before a connection opens.

This list controls the saved destinations in `exec`. An agent with unrestricted local shell access can still use other programs available to that account. Command rules still apply. Full access can run commands directly. When approval is required, it applies to one call. A paired device's saved approvals do not authorize SSH commands. If SSH times out, check the remote machine before retrying because the command may still be running.

## Channel and subagent context

Nodes advertising `system.run.execution-context.v1` receive optional
`executionContext` on both `system.run.prepare` and `system.run`. Its only fields
are `senderId`, `chatId` (nonempty strings), and `subagent` (`true` when present).
The node injects `OPENCLAW_CHANNEL_CONTEXT` with the sender/chat identity JSON and
`OPENCLAW_SUBAGENT_EXEC=1` into the child environment. These are routing hints
only; they grant no approval authority and do not change approved argv. Omitted
fields clear any inherited marker.

Update both the Gateway and node to use this, and approve the updated node
capability surface in **Devices** if asked. Nodes without the capability get the
markers through `env`, which older Windows companions reject with
`custom-env-not-supported`.

## Invoking commands

Low-level (raw RPC):

```bash
openclaw nodes invoke --node <idOrNameOrIp> --command device.info --params '{}'
```

`nodes invoke` blocks `system.run` and `system.run.prepare`; those commands only run through the `exec` tool with `host=node` (see above). Higher-level helpers exist for the common "give the agent a MEDIA attachment" workflows (camera, screen, location: see [Node device commands](/nodes/device-commands)).

Long-running node commands can stream `node.invoke.progress` events (invoke ID,
zero-based sequence number, and a UTF-8 text chunk) before the single terminal
`node.invoke.result`. Streaming callers can set an inactivity deadline in
addition to the hard timeout. Caller cancellation emits `node.invoke.cancel`
with `invokeId` and `nodeId`, and the node host stops the matching process
tree.

## Codex sessions on a node

A session host using the Codex runtime also needs the `codex` plugin installed and
enabled in the **node host's** OpenClaw configuration. `--session-host` alone does not
install or enable this plugin. On the node, install it if missing, then enable it:

```bash
openclaw plugins install @openclaw/codex
openclaw plugins enable codex
openclaw node restart
```

If you run `openclaw node run` in the foreground, stop and restart that process
instead. Approve the node's updated command surface after it reconnects. The Gateway
must also allow `codex.exec-server.stdio.v1` in `gateway.nodes.commands.allow` without
a matching deny entry. Codex execution keeps its separate placement approval; enabling
the plugin does not grant that approval.

`environments.list` with `runtimeId: "codex"` reports a `requiredNodeCommand` state and
an actionable `message` when the node does not advertise the command, awaits pairing
approval, or is blocked by Gateway policy. A missing node advertisement requires
installing and enabling the plugin on the node; changing the Gateway allowlist alone
cannot add it. See [Install plugins](/cli/plugins/install) for installation sources.

See [Codex paired-device placement](/plugins/codex-harness/placement#run-codex-on-a-paired-device).

## Exec node binding

With no node target set, `exec host=node` selects the sole paired, connected node that supports `system.run`. Other paired devices do not make the selection ambiguous. If multiple executable nodes are connected, choose a target per call or bind exec to a specific node; the active Canvas target does not select the exec host. A bound or explicit target that is offline or cannot execute commands is rejected rather than redirected to another node.

A binding sets the default node for `exec host=node` and can be overridden per agent.

Global default:

```bash
openclaw config set tools.exec.node "node-id-or-name"
```

Per-agent override:

```bash
openclaw config get agents.entries
openclaw config set 'agents.entries.main.tools.exec.node' "node-id-or-name"
```

Unset the binding to use the sole eligible node, or choose a target per call when multiple eligible nodes are connected:

```bash
openclaw config unset tools.exec.node
openclaw config unset 'agents.entries.main.tools.exec.node'
```
