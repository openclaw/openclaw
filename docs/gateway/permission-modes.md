---
summary: "Session permission modes: which files a session can use and who reviews its commands"
read_when:
  - Choosing a permission mode for an agent session
  - Understanding who reviews an exec escalation
  - Comparing session permissions with sandbox and tool policy
title: Session permission modes
---

A permission mode sets, for one session, which files the agent can use and who reviews its commands. `sessionRoot` is the session's working directory or managed worktree, or the agent's workspace when neither is set.

| Mode        | Control UI label | Files                              | Who reviews commands                        |
| ----------- | ---------------- | ---------------------------------- | ------------------------------------------- |
| `read-only` | **Read only**    | Read under `sessionRoot`           | Nobody. Commands are denied.                |
| `guarded`   | **Ask me**       | Read and write under `sessionRoot` | You, unless the command is on the allowlist |
| `workspace` | **Auto-review**  | Read and write under `sessionRoot` | A model: it allows, denies or asks you      |
| `full`      | **Full access**  | Everywhere                         | Nobody                                      |

`full` requires `operator.admin`. The other modes require `operator.write`.

<Warning>
The mode limits file tools, not what a command can touch. A command that is allowed to run can reach files outside `sessionRoot`, unless the runtime sandboxes commands. Use a [sandbox](/gateway/sandboxing) for isolation.
</Warning>

## What the mode covers

| Tools                                                                           | Does the mode apply?                                                                                                   |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| OpenClaw's own tools, on every runtime                                          | Yes                                                                                                                    |
| Codex native tools                                                              | Yes, through Codex's sandbox and approval policy. See [Codex runtime policy](/plugins/codex-harness/runtime-behavior). |
| A CLI backend's own tools, such as Gemini CLI file tools                        | No. The CLI's permission settings apply.                                                                               |
| Harnesses with their own tools on the Gateway host, such as Muse and ACP agents | They run only with **Full access**.                                                                                    |
| Plugin tools that run commands, such as [Lobster](/tools/lobster#safety)        | No. Remove them from the agent's tools if it must not run commands.                                                    |

- Required workspace roots and sandbox limits still apply in `full` mode.
- In `read-only` mode the agent can use existing skills but cannot change or draft them.
- In `workspace` mode, a denied command returns a reason to the agent and does not ask you. If the review fails, you are asked. Login and interactive shell wrappers always need you. See [Exec modes](/tools/exec#modes).
- `full` is not reduced by the host's exec approval file. Every other mode is. A managed Codex `requirements.toml` still applies in all modes.

## Session root and defaults

A new session has no mode. It uses the agent's or global tool and exec policy until you choose one.

To give new chats a mode, set `agents.entries.<agentId>.newSessionPermissionMode` to `read-only`, `guarded`, `workspace` or `full`. It applies to new top-level chats that a signed-in operator starts, or that a [trusted agent starts for you](/concepts/session-tool#let-one-agent-start-sessions-as-you). It does not change existing sessions, forks or automated runs. If the creator lacks `operator.admin`, `full` becomes `workspace`.

Without a mode, `apply_patch` on the host can write outside the workspace. Set `tools.exec.applyPatch.workspaceOnly: true` to stop that. See [apply_patch containment](/tools/apply-patch#notes).

With **Agent default** selected, the picker shows the matching mode when there is one, for example **Ask me** for `tools.exec.mode: "ask"`. If the policy matches no mode, it shows only **Default**.

## Change permissions during a task

Choose a mode from the chat composer's **Permissions** menu. If you change the mode during a Codex or CLI turn, the picker keeps a reminder visible after the menu closes. It disappears when that turn ends.

| Runtime                | When the change applies                                            |
| ---------------------- | ------------------------------------------------------------------ |
| OpenClaw               | From the next tool call. Approvals that were waiting are canceled. |
| Codex and CLI backends | From the next turn. The running turn keeps its old permissions.    |

Commands that already started keep running, and completed changes are not undone.

`/codex permissions default` and `/codex permissions yolo` change the same setting from the next turn. `yolo` needs `operator.admin`, or a command owner on a channel that verifies the sender, such as Discord or Telegram.

`/exec security=... ask=...` applies to its own message only and can only make an explicit mode stricter. See [Exec session overrides](</tools/exec#session-overrides-(%2Fexec)>).

<a id="policy-precedence-and-clamping" />

### Invited collaborators

A collaborator whose role has `sessions.others: "invited"` can only make a session stricter: `full` → `workspace` → `guarded` → `read-only`. They cannot return it to **Agent default**, and can change an unset mode only to `read-only`. Changing `sandboxMode` requires `operator.admin`.

## Delegated setup and repair

An agent can ask to change OpenClaw itself, such as its config or plugins, through its `openclaw` tool. These changes outlast the session. Whether you must approve them depends on:

| Situation                                                      | Result                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| You selected **Full access** for this session                  | Permitted changes are applied, including plugins from sources other than ClawHub and the capabilities they declare.                                                                                                                                               |
| `tools.openclaw.autoApproveChanges: true`                      | Permitted changes are applied. Plugin sources and capabilities still need approval.                                                                                                                                                                               |
| `autoApproveChanges: false`, without selecting **Full access** | You approve every change.                                                                                                                                                                                                                                         |
| Neither is set                                                 | Changes are applied only when the agent's default policy already gives it unrestricted commands on the Gateway host. Otherwise you approve each one. Plugin sources and capabilities always need approval. Codex, Claude and CLI backends normally need approval. |

Set `autoApproveChanges` under [`tools.openclaw`](/gateway/config-tools/built-in-tools#tools.openclaw), or under `agents.entries.<agentId>.tools.openclaw` for one agent. The agent's value wins.

<Warning>
Changes to a channel bot's own settings, such as [Telegram privacy mode](/channels/telegram/setup), always need your approval, even with **Full access** or `autoApproveChanges: true`.

**Full access** and `autoApproveChanges: true` let the agent install plugins and configure services, which can run code on the host. This is true even when its command and file tools are denied.
</Warning>

- `autoApproveChanges: true` works only without a mode or with **Full access**. In the other modes, or when `tools.fs.workspaceOnly` limits the agent, you approve every change.
- Only your own selection of **Full access** counts, not a configured default. If an older session with Full access still asks, choose **Ask me** and then **Full access** again.
- The selection ends when you change the mode or replace the session. It never applies to other sessions.
- An approval covers only the change it shows. An agent cannot extend its own standing permission without you.
- It does not approve messages to another session that asks for its own consent, or commands on a node that asks.
- Setup wizards need a direct operator session. See [OpenClaw operations and approval](/cli/openclaw#operations-and-approval).

### Approve a change

The request appears in the Control UI, the CLI and the chat that asked. In messaging channels, use the approval card or reply `/approve <id> allow-once|deny`. A reply such as "yes" does not approve anything. Stopping the run cancels its request.

Known credentials are hidden in the request. OpenClaw refuses a change when it cannot tell whether a value is a credential:

- For command arguments, submit the complete `args` list, not one item.
- For a SecretRef, submit the complete reference.
- Otherwise, make the change yourself with the [config CLI](/cli/config#config-set-modes).

## Upgrade from session exec settings

If your sessions used the older `execSecurity` and `execAsk` settings, run `openclaw doctor --fix` before you resume them. Restrictive settings become `read-only` or `guarded`. Old full-access settings are removed, not converted; choose **Full access** again if you want it.

`sessions.patch` and `sessions.patchMany` reject `execSecurity` and `execAsk` with `INVALID_REQUEST`. Use `permissionMode`, or `/exec` for one message.

## Related

- [Sandbox vs tool policy vs elevated](/gateway/sandbox-vs-tool-policy-vs-elevated)
- [Exec tool](/tools/exec)
- [Exec approvals](/tools/exec-approvals)
- [Operator scopes](/gateway/operator-scopes)
