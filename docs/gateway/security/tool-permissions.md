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

An owner can ask the agent to read a web page and then make a change in the same turn, for example look up a GitHub profile and assign a role. Web content is still [untrusted input](/gateway/security/prompt-injection). It cannot approve actions, and tool policy, scopes, sandbox limits, and approvals still apply.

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

For one agent, put the same `message` block under `agents.entries.<agentId>.tools`. Per-agent values override the matching global settings, except `confineChatTypes` (below); omitted fields inherit them.

Both options apply to every bound turn. To confine only turns that start in certain kinds of conversation, list those kinds (`direct`, `group`, or `channel`) in `confineChatTypes`. A turn from a listed kind can only send to its own conversation: guarded actions that target any other conversation, on the same provider or on another one, are denied whatever `allowWithinProvider` and `allowAcrossProviders` say. Turns from other kinds keep those settings. For example, this stops a group or channel turn from messaging the owner's DM or another chat, while a DM turn can still post to a group:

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

`confineChatTypes` is empty by default. It uses the conversation kind the channel reports for the turn, so calls without a bound source conversation are not confined. A `/tools/invoke` call bound to a conversation by its headers has no inbound message to report its kind, so OpenClaw reads it from the bound target. Only a target that names a user confirms the kind (`direct`). Any other target, such as a Slack conversation id, a Matrix room or a Telegram group id, can't be confirmed, since a DM can be addressed by its conversation id, so while `confineChatTypes` lists any kind such a call is confined, and its refusal says the kind could not be confirmed. That kind only decides confinement: other tools still see no conversation kind for the call, so it doesn't count as a direct chat where a tool requires one, such as starting an MCP sign-in with the `openclaw` tool. A global `confineChatTypes` is a floor for every agent: a per-agent list adds kinds to it and can't remove any, so a per-agent `[]` or an omitted list keeps the global kinds. To leave an agent unconfined, set `confineChatTypes` on the agents that need it instead of globally. A broadcast from a confined turn is checked per target: the current conversation is delivered, and every other target reports a cross-context denial without being sent.

Same-provider checks compare the conversation a send or poll reaches. In a Telegram forum topic, the topic target, the chat id with that topic's `threadId`, and a bare chat id that inherits the current topic all count as the current conversation for a send or poll; another topic in the same chat does not. Telegram's own `messageThreadId` spelling is judged too, since Telegram reads it ahead of `threadId`. Other guarded actions, such as renaming a topic or sending a sticker, must name the current topic as their target, and any `threadId` they pass must be the current topic too. Telegram renames or creates a topic in the chat a `chatId` names ahead of the target, so a `chatId` naming another chat is refused, while the bare id of the target's own chat is not. Creating a topic is judged on the chat that receives the new topic, so a turn in a topic cannot create another topic there, while a turn bound to the chat itself can. A turn bound to the chat itself may also rename any topic in it, while a turn in a topic may rename only that topic.

On channels that keep a thread apart from the channel target, such as Slack and Matrix, a send, poll or file upload from a turn inside a thread is also judged on the thread it reaches, whether set by `threadId`, inherited from the turn, or, on Slack, chosen by a `replyTo` that is a message timestamp (Slack ignores any other `replyTo` and uses the thread id or inherited thread). The current thread, named by its root, counts as the current conversation; another thread in the same channel does not, and neither does the channel's top level, which a send reaches with `topLevel: true` or `threadId: null`, or on Microsoft Teams through a route set to the top-level reply style. On Slack this includes a `/tools/invoke` call bound to a thread by its headers whose send would land at the top level, and a reply sent with `replyBroadcast`, which Slack also posts at the top level. From a turn inside a thread or forum topic, a reply anchor (`replyTo`, or the message a `thread-reply` threads under) must also be the thread's root or the message that started the turn, since a channel such as Feishu replies to that message wherever it is. A turn at the channel's top level keeps the threads in its channel, except a Slack Agent View root, which is its own thread. On Feishu, a reply posts into the chat that holds its anchor whatever the target says, so a turn at the top level of a chat may reply (by `replyTo`, `threadId`, or `thread-reply`) only to the message that started it.

Edits, deletes, pins, unpins, reactions, unsends and poll votes name a message by id, and Slack, Matrix and Telegram find that message anywhere in the channel, room or chat. Outside Telegram, OpenClaw cannot tell which thread holds it without asking the provider, so a turn inside a thread may only change the thread's root message and the message that started the turn. Every id a request names counts, so a poll vote is judged on its `pollId` as well as its `messageId`. Its own earlier replies in the thread are refused too. On Telegram, the plugin records the topic of each message its bot receives or sends, so a turn inside a forum topic can react to, edit or delete the message that started it and any earlier message recorded in that topic for the same bot account, its own replies included. A message with no such record, or one in another topic, is refused before Telegram is called. A `/tools/invoke` call bound to a topic by its headers acts as the operator, which Telegram does not check against its records, so under these restrictions it may change only the topic's root message.

These settings cover sends, replies, edits, deletes, reactions, and new threads. They do not cover reads, admin actions, CLI commands, or shell access. See [Tool policy](/gateway/config-tools/tool-policy).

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
