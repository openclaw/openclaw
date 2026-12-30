---
summary: "Cross-provider messaging, control-plane tools, node execution, plugins, sandboxing, and per-agent access profiles"
read_when:
  - Deciding which tools an agent may call
  - Restricting messaging across conversations or channel providers
  - Sandboxing an agent or a delegated sub-agent run
  - Giving several agents different levels of access on one Gateway
title: "Tool and agent permissions"
sidebarTitle: "Tool permissions"
---

## Control plane tools

These built-in tools can change the Gateway itself. Only the owner can use them.

| Tool                         | What it can do                                                                                                                                                |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway`                    | Read config, restart, update OpenClaw, remove old recovery copies, and [assign roles](/gateway/operator-scopes#named-operator-roles). It cannot write config. |
| `automations` (alias `cron`) | Create jobs that keep running after the chat ends.                                                                                                            |
| `plugins`                    | Manage plugins.                                                                                                                                               |
| `openclaw`                   | Ask for other config or lifecycle changes.                                                                                                                    |

Changes through the `openclaw` tool need human approval, unless the session has Full Access selected or [`tools.openclaw.autoApproveChanges`](/gateway/config-tools/built-in-tools#tools.openclaw) is on. To stop an agent from ever administering the Gateway, deny the tool. See [Delegated setup and repair](/gateway/permission-modes#delegated-setup-and-repair).

For an agent that handles untrusted content, deny these:

```json5
{
  tools: {
    deny: ["group:automation", "sessions_spawn", "sessions_send"],
  },
}
```

`group:automation` covers all four tools in the table.

`commands.restart=false` turns off `/restart`, `/update`, restarts and updates through the `gateway` tool from external chats, and `SIGUSR2` restarts.

## Owner authority after network reads

An owner can ask the agent to read a web page and then make a change in the same turn, for example look up a GitHub profile and assign a role.

An owner's own [automation](/automation/cron-jobs) also keeps the owner-only tools, such as `nodes`, `portal` and `gateway`, after it reads a web page. This applies when it runs in its own session, its owner has admin access at the start of the run, and the job was not saved with less than admin access. To keep these tools away from a job, limit its [tool list](/automation/cron-jobs/payloads#param-tools).

Web content is still [untrusted input](/gateway/security/prompt-injection). It cannot approve actions, and tool policy, scopes, sandbox limits, and approvals still apply.

## Cross-provider messaging

By default, an agent with the message tool can send to any conversation on any configured channel. For example, a WebChat session can send to Discord.

| Key                                               | Default | Meaning                                                     |
| ------------------------------------------------- | ------- | ----------------------------------------------------------- |
| `tools.message.crossContext.allowAcrossProviders` | `true`  | Allow messages to other channel providers.                  |
| `tools.message.crossContext.allowWithinProvider`  | `true`  | Allow messages to other conversations on the same provider. |

To keep an agent in its current conversation, turn both off:

```json5
{
  tools: {
    message: {
      crossContext: {
        allowWithinProvider: false,
        allowAcrossProviders: false,
      },
    },
  },
}
```

For one agent, put the same `message` block under `agents.entries.<agentId>.tools`.

### Confine only some conversation types

To keep group turns in their own conversation while DM turns can still post elsewhere, list the types to confine (`direct`, `group`, or `channel`) in `confineChatTypes`. It is empty by default, and leaving it empty changes nothing.

```json5
{
  tools: {
    message: {
      crossContext: {
        confineChatTypes: ["group", "channel"],
      },
    },
  },
}
```

A turn from a listed type can act only in the chat, group, or channel it came from, whatever the two `allow*` settings say. Turns from other types keep those settings. A global list applies to every agent: an agent's own list can add types but not remove them.

Inside that conversation, a turn in a thread or topic also stays there where OpenClaw knows the final placement before it sends. For a confined turn:

- **Threads and topics:** naming another thread, or asking for the top level from inside a thread, is refused. A turn at the top level of a Slack channel can still use the threads in that channel.
- **Replies:** a reply can land wherever the answered message is. A turn inside a thread, and any turn on a channel other than Telegram, Discord, or Slack, may answer only the message that started it or its thread's root. On Slack, a thread turn names the root. Leave the reply id out to answer normally. On iMessage, a reply that names the short message id is refused.
- **Edits, deletes, pins, reactions, unsends, and poll votes:** these stay in the conversation, but may name a message in any of its threads.
- **`/tools/invoke`:** a call bound to a conversation by its headers is confined too. If the headers do not show whether that conversation is a DM, any listed type confines it. Mattermost does not check which channel holds the post that such a call reacts to.

Some channels choose the thread themselves after this check, so a post can land in another thread, or at the top level, of the same conversation:

- **Microsoft Teams:** a post without a thread can go to the thread Teams last saved for that channel. This affects `upload-file`, sends and polls from a `/tools/invoke` call whose headers name only the channel, and channels where a team or channel `replyStyle` differs from the global one. A target that carries its own `;messageid=` also decides the thread. The post always stays in the same Teams channel.
- **Feishu:** a send from inside a topic without the topic's `threadId`, or a reply to a withdrawn message, can go to the group instead of the topic.

Confinement needs a known source: a turn with no conversation type or no current conversation, such as some automations, is not confined.

These settings cover sends, replies, edits, deletes, and new threads. `confineChatTypes` also covers reactions and unsends. None of them cover reads, admin actions, CLI commands, shell access, or other tools that can post elsewhere, such as `sessions_send` and scheduled jobs. See [Tool policy](/gateway/config-tools/tool-policy).

## Node execution (`system.run`)

<Warning>
A paired macOS node lets the Gateway run commands on that Mac. Pairing is one approval for the device, not for each command.
</Warning>

- **On the Gateway:** `gateway.nodes.commands.allow` and `gateway.nodes.commands.deny` match exact command names such as `system.run`, not the shell text inside.
- **On the Mac:** **Settings → Exec approvals** controls security mode, prompts, and the allowlist. By default a node may run commands without asking (`security="full"`, `ask="off"`).
- **Approved commands** run exactly as approved. If OpenClaw cannot tell which local file a script command would run, it refuses the command.
- **To turn remote commands off,** set security to `deny` and remove the node's pairing.

## Dynamic skills (watcher / remote nodes)

Changes to a `SKILL.md` file apply on the agent's next turn, and connecting a macOS node can add macOS-only skills. Treat skill folders as trusted code, and limit who can edit them.

## Plugins

Plugins run inside the Gateway with its full access. Installing one runs its code.

- Install only from sources you trust, and list allowed plugins in `plugins.allow`.
- Pin exact versions (`@scope/pkg@1.2.3`) and read the code before you enable it.
- Restart the Gateway after plugin code changes.
- A new source outside ClawHub and the OpenClaw catalog shows a warning. Scripts need `--force` to continue. `--force` accepts the source and allows overwriting. It does not skip other checks.
- OpenClaw does not block dangerous code by itself. Run `openclaw security audit --deep` to scan for it.

To check installs with your own command, set `security.installPolicy`. The command returns `allow`, `warn`, or `block` for each plugin or skill:

- `warn` asks you to type the plugin or skill name. In scripts, use `--acknowledge-install-policy-warning` after you review. In the Control UI, choose **Install anyway**.
- `block` cannot be overridden, not even with `--force`.
- Automatic installs that hit a `warn` stay blocked.

See [Plugins](/tools/plugin).

## Sandboxing

You can run the [whole Gateway in Docker](/install/docker), or keep the Gateway on the host and run [agent tools in a sandbox](/gateway/sandboxing).

| `agents.defaults.sandbox` key | Value               | Meaning                                                                           |
| ----------------------------- | ------------------- | --------------------------------------------------------------------------------- |
| `scope`                       | `"agent"` (default) | One sandbox per agent.                                                            |
|                               | `"session"`         | One sandbox per session.                                                          |
|                               | `"shared"`          | One sandbox for all agents. Agents can see each other's files.                    |
| `workspaceAccess`             | `"none"` (default)  | Tools cannot see the agent workspace.                                             |
|                               | `"ro"`              | Workspace is read-only at `/agent`. Turns off `write`, `edit`, and `apply_patch`. |
|                               | `"rw"`              | Workspace is writable at `/workspace`.                                            |

Extra mounts in `sandbox.docker.binds` cannot point to `/etc`, `/private/etc`, `/proc`, `/sys`, `/dev`, `/root`, `/boot`, `/run`, `/var/run`, the Docker socket, or credential folders in your home directory (`.aws`, `.cargo`, `.config`, `.docker`, `.gnupg`, `.netrc`, `.npm`, `.ssh`). Symlinks do not get around this.

<Warning>
`tools.elevated` runs commands outside the sandbox. Keep `tools.elevated.allowFrom` short, and never include strangers. You can restrict it further per agent with `agents.entries.*.tools.elevated`. See [Elevated mode](/tools/elevated).
</Warning>

### Sub-agent delegation guardrail

- Deny `sessions_spawn` unless the agent needs it.
- Limit targets with `agents.defaults.subagents.allowAgents` or `agents.entries.*.subagents.allowAgents`.
- If work must stay sandboxed, call `sessions_spawn` with `sandbox: "require"`. It then fails if the target is not sandboxed. The default is `"inherit"`.

### Read-only mode

Set `agents.defaults.sandbox.workspaceAccess` to `"ro"` or `"none"`, and deny `write`, `edit`, `apply_patch`, `exec`, and `process`.

| Key                                   | Default | Meaning                                                                                   |
| ------------------------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `tools.exec.applyPatch.workspaceOnly` | `false` | Set `true` to restrict host patches to the workspace.                                     |
| `tools.fs.workspaceOnly`              | Unset   | `true` limits `read`, `write`, `edit`, `apply_patch`, and image loading to the workspace. |

Session permission modes can override both settings. Required workspace roots and sandbox limits still apply. See [apply_patch settings](/tools/apply-patch#settings).

Do not use a broad folder such as your home directory as a workspace. It would expose `~/.openclaw`.

## Per-agent access profiles (multi-agent)

Each agent can have its own sandbox and tool policy. See [Multi-Agent Sandbox & Tools](/tools/multi-agent-sandbox-tools) for which setting wins.

<Warning>
By default, an agent without a sandbox can read and message every session on the Gateway, including those of sandboxed agents. To separate agents, also set `tools.sessions.visibility` and `tools.agentToAgent`, as in the last example.
</Warning>

To let one agent ask another for help without reading its history, use [send-only access](/gateway/config-tools/sessions-and-subagents#per-agent-send-only-access).

### Full access (no sandbox)

```json5
{
  agents: {
    entries: {
      personal: {
        workspace: "~/.openclaw/workspace-personal",
        sandbox: { mode: "off" },
      },
    },
  },
}
```

### Read-only tools + read-only workspace

```json5
{
  agents: {
    entries: {
      family: {
        workspace: "~/.openclaw/workspace-family",
        sandbox: { mode: "all", scope: "agent", workspaceAccess: "ro" },
        tools: {
          allow: ["read"],
          deny: ["write", "edit", "apply_patch", "exec", "process", "browser"],
        },
      },
    },
  },
}
```

### No filesystem/shell access (provider messaging allowed)

```json5
{
  // "all" (default) covers every session on the Gateway. "tree" covers the current session and the ones it started.
  // "self" covers the current session only.
  tools: { sessions: { visibility: "tree" } }, // self | tree | agent | all
  agents: {
    entries: {
      public: {
        workspace: "~/.openclaw/workspace-public",
        sandbox: { mode: "all", scope: "agent", workspaceAccess: "none" },
        tools: {
          allow: [
            "sessions_list",
            "sessions_history",
            "sessions_send",
            "sessions_spawn",
            "session_status",
            "discord",
            "slack",
            "telegram",
            "whatsapp",
          ],
          deny: [
            "apply_patch",
            "browser",
            "automations",
            "canvas",
            "edit",
            "exec",
            "gateway",
            "image",
            "nodes",
            "process",
            "read",
            "write",
          ],
        },
      },
    },
  },
}
```
