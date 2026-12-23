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

`openclaw gateway status` and `openclaw update` run on a node inspect the
Gateway, not the node service.

`host=auto` never chooses a node by itself. A per-call `host=node` request works from `auto` only when no sandbox runtime is active. To run on a node from a sandboxed session, or to make node exec the session default, set `tools.exec.host=node` or `/exec host=node ...`.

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

In the Control UI, admins can type `/devices` in a new or existing chat and choose a saved SSH machine.
For example, type `Check disk space on /devices` and choose **Lab**. OpenClaw adds the machine name to your request. The agent chooses the command target. The workspace and the chat's saved settings stay the same.

To use Lab for the whole chat, send `/exec host=node node=ssh:Lab` on its own. To set a default for an agent, use **Settings → Devices → Device binding**.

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

This list controls only the saved destinations in `exec`. An agent with unrestricted local shell access can still use other programs available to that account.

Full access runs SSH commands directly. When approval is required, it applies to one call, and a paired device's saved approvals do not count. If SSH times out, check the remote machine before retrying because the command may still be running.

## Channel and subagent context

Commands on nodes that advertise `system.run.execution-context.v1` can read:

| Environment variable       | Value                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------- |
| `OPENCLAW_CHANNEL_CONTEXT` | JSON with the available IDs, for example `{"sender":{"id":"..."},"chat":{"id":"..."}}` |
| `OPENCLAW_SUBAGENT_EXEC`   | `1` when a subagent runs the command; otherwise not set                                |

These are routing hints and grant no approval authority.

Update both the Gateway and node to use this, and approve the updated node
command surface in **Devices** if asked. Older Windows companions can reject the
markers with `custom-env-not-supported`; update the companion.

## Invoking commands

Low-level (raw RPC):

```bash
openclaw nodes invoke --node <idOrNameOrIp> --command device.info --params '{}'
```

`nodes invoke` blocks `system.run` and `system.run.prepare`; those commands only run through the `exec` tool with `host=node` (see above). Higher-level helpers exist for the common "give the agent a MEDIA attachment" workflows (camera, screen, location: see [Node device commands](/nodes/device-commands)).

Long-running node commands can stream `node.invoke.progress` events (invoke ID,
zero-based sequence number, and a UTF-8 text chunk) before the final
`node.invoke.result`. Cancelling emits `node.invoke.cancel` with `invokeId` and
`nodeId`, and the node stops the matching process tree.

## Codex sessions on a node

To host Codex sessions, install and enable the `codex` plugin in the **node host's**
OpenClaw configuration. `--session-host` alone does not do this:

```bash
openclaw plugins install @openclaw/codex
openclaw plugins enable codex
openclaw node restart
```

For a foreground `openclaw node run`, stop and restart that process instead. Then:

1. Approve the node's updated command surface after it reconnects.
2. On the Gateway, add `codex.exec-server.stdio.v1` to `gateway.nodes.commands.allow` and make sure `gateway.nodes.commands.deny` does not list it.
3. Approve [Codex paired-device placement](/plugins/codex-harness/placement#run-codex-on-a-paired-device), which is separate.

If the node is still unavailable, call `environments.list` with `runtimeId: "codex"`.
It returns a `requiredNodeCommand` state and a `message` with the fix.

## Exec node binding

With no node target set, `exec host=node` selects the only paired, connected node that supports `system.run`. If several are connected, choose a target per call or bind exec to one node. The active Canvas target does not select the exec host. An explicit target that is offline or cannot run commands is rejected, not redirected.

Global default:

```bash
openclaw config set tools.exec.node "node-id-or-name"
```

Per-agent override:

```bash
openclaw config get agents.entries
openclaw config set 'agents.entries.main.tools.exec.node' "node-id-or-name"
```

Remove a binding:

```bash
openclaw config unset tools.exec.node
openclaw config unset 'agents.entries.main.tools.exec.node'
```
