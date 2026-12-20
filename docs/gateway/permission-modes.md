---
summary: "Session permission modes, workspace boundaries, and escalation reviewers"
read_when:
  - Choosing a permission mode for an agent session
  - Understanding who reviews an exec escalation
  - Comparing session permissions with sandbox and tool policy
title: Session permission modes
---

Session permission modes set one session's filesystem boundary and exec escalation reviewer. The boundary is the session's recorded resolved `sessionRoot`, or the selected agent's resolved workspace when no root is recorded. The mode determines what may happen inside or outside that boundary.

| Mode        | Control UI label | Filesystem access                                         | Exec escalation reviewer                |
| ----------- | ---------------- | --------------------------------------------------------- | --------------------------------------- |
| `read-only` | **Read only**    | Reads under `sessionRoot`; managed mutation tools omitted | None; exec is denied                    |
| `guarded`   | **Ask me**       | Reads and writes under `sessionRoot`                      | A human after the allowlist fast path   |
| `workspace` | **Auto-review**  | Reads and writes under `sessionRoot`                      | LLM review: allow, deny, or ask a human |
| `full`      | **Full access**  | Unrestricted filesystem access                            | None                                    |

These tool-visibility and exec rules describe OpenClaw-managed tools. Native harnesses can retain their own tool surface under their permission controls; see [Codex runtime policy](/plugins/codex-harness/runtime-behavior). Plugin tools that run their own commands, such as [Lobster](/tools/lobster#safety), are not covered by the exec rules; leave them out of an agent's tool allowlist when it must not run commands.

Whoever runs a tool enforces the mode for it. The Gateway runs OpenClaw's own tools, so it applies the session's boundary to them on every runtime, including OpenClaw tools a CLI backend such as `claude-cli` calls through the Gateway. A runtime enforces the mode for its own native tools when it has a real sandbox for them (Codex maps the mode onto its sandbox and approval policy). Harnesses that run on the Gateway host with their own tools, such as Muse and ACP agents, need **Full access**. A CLI backend's own native tools follow that CLI's permission controls, not the session mode: for example Gemini CLI's file tools, or Claude's own tools in a Claude CLI chat placed on a node.

The mode bounds file tools and selects the exec reviewer. Exec itself is not confined to `sessionRoot`, except on a runtime that sandboxes its commands.

Required workspace roots and sandbox restrictions still constrain file tools in `full` mode. Memory-flush runs expose only `read` and append-only `write`.

Control UI file previews follow this filesystem boundary; opening files outside the session root also requires current permission to start a turn in that session.

In `workspace` mode, an exec reviewer denial returns a reason to the agent without creating a human approval card. The agent must choose a materially safer alternative or ask the user; it must not work around the denial. Reviewer `ask` verdicts and review failures request human approval. Repeated reviewer denials do not create a human approval card. Existing command-binding checks and explicit human-approval requirements remain in force; see [Exec modes](/tools/exec#modes).

Gateway approval-backed commands bind every resolved command-segment executable before review and re-check it before launch: protected executables use resolved real-path identity only, while writable executables also use a content hash. Node identity checks cover local policy evaluation through dispatch, with a [remote shell-wrapper approval limitation](/tools/exec-approvals#interpreter%2Fruntime-commands). POSIX login or interactive shell wrappers skip auto-review and require human approval when binding succeeds; existing binding rejections remain denied. Their implicit startup files are outside operand binding.

`full` requires `operator.admin`. The other modes require `operator.write`.
In an existing session, a noncreator collaborator whose role has
`sessions.others: "invited"` and who holds a session membership may keep the mode
unchanged or tighten it: `read-only` < `guarded` < `workspace` < `full`. This
covers single-session changes, bulk changes, and creation requests that reuse
an existing key. Creators, administrators, and role-wide teammates keep their
existing permissions.

Such invitees cannot clear an explicit mode to **Agent default**. Default policy
can combine settings that do not correspond to one mode, so an invitee can
change an unset mode only to `read-only`. Changing `sandboxMode`, including
turning the sandbox off or clearing that override, requires `operator.admin`.

## Session root and defaults

A permission mode can be set on any session. When a session has a recorded `sessionRoot`, that resolved path is its filesystem boundary. An explicit working directory and a managed worktree each pin their session's root. When no root is recorded, the boundary defaults to the selected agent's resolved workspace when the run is prepared.

Managed worktree sessions use the worktree checkout as `sessionRoot`. A nested working directory remains the runtime `cwd`, so relative paths start there while filesystem containment covers the whole checkout.

File tools recognize aliases of the session's trusted root and working directory, including absolute paths using those aliases. This does not expand the boundary: unrelated external symlinks pointing inward remain denied, as do symlinks and raw `symlink/..` traversal that escape the root. In `read-only` mode, managed file mutations are denied. Skill Workshop and the personal skill library remain available for discovery, reading, and skill use. The agent can activate an existing accessible personal-library revision for the next turn; this does not change its tool or execution permissions. Model-initiated skill changes and saved drafts are denied. The agent can describe an unsaved proposal in its reply. A delayed Workshop review retains the originating turn's read-only restriction. Direct operator administration through My skills or the CLI keeps its existing permissions.

New sessions, including managed worktree sessions, inherit the configured global or per-agent tool/exec policy when no mode is specified. Exec and file-tool settings are independent: host `apply_patch` permits paths outside the workspace by default, consistently with unrestricted file tools. Set `tools.exec.applyPatch.workspaceOnly: true` or use a restricted session mode for containment. See [apply_patch containment](/tools/apply-patch#notes) for the file settings, session-mode precedence, and whole-agent worker defaults.

Set `agents.entries.<agentId>.newSessionPermissionMode` to choose a default
for new chats a signed-in operator creates directly. The same default applies
when a [trusted agent starts a top-level chat as you](/concepts/session-tool#let-one-agent-start-sessions-as-you)
on your direct request.
Choose `read-only`, `guarded`, `workspace`, or `full`. A configured `full` default
resolves to `workspace` for creators with `operator.write` but no `operator.admin`.
Explicit request modes win; an explicit `full` request still requires current
`operator.admin` authority. Existing sessions, forks,
catalog sessions, other delegated calls, and autonomous runs do not receive this
creation-only default. Changing it does not alter already-created sessions.
The New Session picker displays this caller-specific mode in its **Default** label;
leaving Default selected lets the Gateway apply it with current authorization.
Existing sessions keep their tool-policy-based Default label and clearing behavior.

Creating a worktree pins the working directory without selecting a permission mode. Explicit modes and modes already saved on existing sessions remain unchanged.

When a session uses **Agent default**, the Control UI permission picker shows the agent's resolved posture when it matches a session mode, for example **Ask me** for `tools.exec.mode: "ask"` without a stricter host approval policy, and marks that mode's menu row **Default**. Resolution includes global settings, agent overrides, and host approval floors. **Default (Full Access)** also requires unrestricted Gateway-host execution to be available under effective tool policy and filesystem boundaries. Settings for a disabled tool grant no authority: `tools.exec.mode: "full"` cannot establish Full Access when `exec` is denied. Allowlist-only policy and non-equivalent `security`/`ask` pairs, including `ask: "always"`, keep the plain **Default** label. Agents whose sandbox configuration could apply to their sessions also keep plain **Default**, because effective policy cannot be stated at agent scope. The label is display metadata; execution checks the current run's authority. Selecting **Agent default** clears the session override; it does not save the displayed mode into the session.

## Configuration changes

Agents change configuration with the [config CLI](/cli/config#config-set-modes)
(`openclaw config set|unset|patch`) through `exec`, so the session's normal
exec permission mode and approvals decide whether a change runs. Full access
runs it; Ask me raises an exec approval for the exact command. The config
writer validates every change before saving it. Credentials belong in Settings
or `openclaw onboard`, not in chat.

For peer session messages, each endpoint owns its consent. Explicit Full access
satisfies that session’s `ask` decision; source-turn tightening still applies.
A Full access sender does not approve a recipient without its own consent, and
neither endpoint approves an ancestor’s separate restriction. `never`, target
access, exact-message and lifetime checks remain enforced. Communication policy
is not changed to `always`.

For node commands, explicit session consent also satisfies OpenClaw’s source-side
strict-inline review while the effective execution policy remains full/off. The
node still prepares the command and enforces its own deny, ask and strict-inline
settings. No human approval is fabricated or forwarded on this automatic path.

## Change permissions during a task

Choose a mode from the chat composer's **Permissions** menu. On wider web composers, the picker shows the current mode beside its icon, including the resolved mode when using Default. Compact composers keep the icon-only control. The picker immediately shows the selected mode while the change settles, and temporarily blocks another selection for that session. Other clients see the mode after the Gateway publishes the updated session. If the change fails, the picker reconciles with the authoritative session state and shows an error; if that state cannot be refreshed yet, it keeps the optimistic selection until a fresh permission read or update for that session confirms the saved mode.

- **Codex:** The running turn finishes under its old permissions. The next turn starts with the new permissions. OpenClaw does not interrupt or restart the running turn.
- **OpenClaw native runtime:** OpenClaw refreshes the active tool policy without restarting the conversation. Subsequent tool calls use the updated permissions. New chat turns receive current permission guidance, including after an idle change.

For the OpenClaw native runtime, pending approvals from the old permissions are canceled, not granted. Changing permissions does not undo completed writes or other side effects. Commands and background processes that have already started are not rolled back.

Active CLI-backed runs also keep their old permissions until they finish. OpenClaw saves the change, and the next turn uses it. Sessions placed on a paired device or cloud worker follow the behavior of their agent runtime, because the turn runs on the Gateway.

`/codex permissions default` and `/codex permissions yolo` use the same session
permission-change owner as the Control UI. The reply says that the change applies
from the next turn. `/codex permissions yolo` needs `operator.admin` in the
requester's admitted grant: an admin Control UI or CLI client, or a command owner on
a channel that verifies the sender (for example Discord or Telegram).

## Policy precedence and clamping

Session-wide exec policy belongs to the permission mode. When the mode is unset, normal global or per-agent configuration applies. `/exec security=... ask=...` applies only to its message and can only tighten an explicit session mode; `host` and `node` remain session placement defaults. See [Exec session overrides](</tools/exec#session-overrides-(%2Fexec)>).

Before resuming sessions after upgrading a store with legacy session exec policy, run `openclaw doctor --fix`; the runtime no longer reads that policy. Missing policy values inherit the layered global and per-agent exec policy. When historical sandbox availability is unknown, migration uses the stricter sandbox base for automatic host selection. Restrictive policies migrate without broadening exec access to `read-only` or `guarded`. Existing permission modes remain unchanged. Legacy full-access policy is removed with a notice so configuration applies, never converted into a `full` permission grant.

The retired `execSecurity` and `execAsk` fields remain in the wire schemas for `sessions.patch` and `sessions.patchMany`. Requests containing either field, including `null`, are rejected with `INVALID_REQUEST` and guidance to set `permissionMode` (`read-only`, `guarded`, `workspace`, or `full`) or use `/exec` for one run. Neither field is stored as runtime session policy.

An explicit `full` mode is the admin-authorized exception to host approval-file floors: its OpenClaw exec policy remains `full` with approvals off unless a turn-scoped override tightens it. Approval-file floors continue to tighten config-driven exec policy, unset modes, and every non-full session mode. Tightening a full session's security restores those floors; tightening only `ask` does not. Sandbox restrictions and tool allow/deny policy remain independent, and a harness may clamp an unsupported mode to a compatible safer policy tuple. Codex also continues to honor externally enforced `requirements.toml` constraints.

For the independent sandbox, tool-policy, and elevated-exec controls, see [Sandbox vs tool policy vs elevated](/gateway/sandbox-vs-tool-policy-vs-elevated).
