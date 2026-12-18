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

Two built-in tools remain control-plane sensitive:

- `gateway` reads config with `config.schema.lookup` / `config.get` and starts owner-requested OpenClaw updates with `update.run`. It also exposes `restart` for a runtime-supervised restart and `update.cleanup` for explicit recovery cleanup while serving (`dryRun` previews). The full tool also supports [profile role lookup and assignment](/gateway/operator-scopes#named-operator-roles) on the current Gateway under the original operator’s authority. It has no config-write action; update restart and completion notices are automatic.
- `cron` creates scheduled jobs that keep running after the original chat/task ends.

The `gateway` tool stays owner-only because config reads can expose secrets and host topology, updates change the running installation, and cleanup permanently retires eligible rollback copies. Each maintenance action requires an explicit owner request or operator-scheduled admission. Agents request other persistent config or lifecycle changes through the `openclaw` delegation tool. OpenClaw maps them to typed operations and applies the requesting run's current delegation authority. A restricted run needs exact approval unless it has an independent delegation grant.

[`tools.openclaw.autoApproveChanges`](/gateway/config-tools/built-in-tools#tools.openclaw) sets standing approval globally or per agent. With `false`, changes need human approval **unless an operator explicitly selected Full Access for that session**. That consent is bound to the session incarnation; a configured Full Access default is not the same thing. Standing approval or explicit consent can authorize administration independently of direct exec or file-tool access. Neither removes containment or operation restrictions. For an agent that must never administer the Gateway, exclude the delegation tool rather than relying on an approval preference. See [delegated setup and repair](/gateway/permission-modes#delegated-setup-and-repair).

For any agent/surface handling untrusted content, deny these by default:

```json5
{
  tools: {
    deny: ["gateway", "cron", "sessions_spawn", "sessions_send"],
  },
}
```

`commands.restart=false` disables `/restart`, `/update`, external-chat `gateway` update/restart actions, and external `SIGUSR2` restart requests. Cleanup does not stop the Gateway and does not depend on this flag. Tool maintenance keeps owner/operator and tool-policy gates; it does not require the separate setup-delegation approval path.

## Owner authority after network reads

Tool results marked as network-sourced taint the current turn. That taint stays set, including across retries, but does not by itself remove an explicitly attributed owner's live authority. For example, an authorized owner can ask the agent to look up a GitHub profile and then assign a role without the lookup alone blocking the assignment. This is shared owner-tool behavior, not an exemption limited to role assignment or the `openclaw` tool.

External content remains [untrusted input](/gateway/security/prompt-injection), not owner instructions or authorization for additional actions. Tool policy, required operator scopes, sandbox and operation restrictions, and applicable approvals still apply. Live authority is revalidated before effects; revocation still prevents execution. Inherited operator authority without explicit owner attribution remains subject to the network-taint veto and its narrower retained-tool eligibility.

## Cross-provider messaging

Agents with message-tool access can send across conversations and channel providers by default. For example, a WebChat session can send to a configured Discord channel without opting in to cross-provider delivery. Tool access, message-action allowlists, channel/account policy, and the provider's own permissions still apply.

`tools.message.crossContext.allowAcrossProviders` defaults to `true`. Upgrades adopt this default when the setting is omitted; an explicit `false` continues to block guarded message actions from crossing the bound source provider. Set it to `false` if your deployment relies on that restriction.

`allowWithinProvider` also defaults to `true` and independently controls actions targeting another conversation on the same provider. To confine guarded message actions to the current bound conversation, set both options to `false`:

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

To apply this policy to one agent, put the same `message` block under `agents.entries.<agentId>.tools`. Per-agent values override the matching global settings, except `confineChatTypes` (below); omitted fields inherit them.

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

These controls guard message mutations such as sends, replies, edits, deletes, reactions, and thread creation. On Discord, delivery is checked against the channel or thread that receives the message. They do not restrict every channel action: reads and administrative actions have separate permissions. They also do not confine CLI calls without a bound source conversation or replace filesystem, shell, or sandbox restrictions. See [Tool policy](/gateway/config-tools/tool-policy) and [Per-agent access profiles](/gateway/security/tool-permissions#per-agent-access-profiles-multi-agent) for the related controls.

## Node execution (`system.run`)

If a macOS node is paired, the Gateway can invoke `system.run` on it - this is remote code execution on that Mac.

- Requires node pairing (approval + token). Pairing establishes node identity/trust and token issuance; it is not a per-command approval surface.
- The Gateway applies a coarse global node command policy via `gateway.nodes.commands.allow` / `gateway.nodes.commands.deny`. The deny list matches exact node command names only (for example `system.run`), not shell text inside a command payload - a reconnecting node advertising a different command list is not, by itself, a vulnerability if the gateway global policy and the node's own exec approvals still enforce the boundary.
- The per-node `system.run` policy is the node's own exec approvals file (`exec.approvals.node.*`), controlled on the Mac via Settings -> Exec approvals (security + ask + allowlist); it can be stricter or looser than the gateway's global command-ID policy.
- A node running `security="full"` and `ask="off"` follows the default trusted-operator model - expected behavior, not a bug, unless your deployment needs a tighter stance.
- Approval mode binds exact request context and, when possible, one concrete local script/file operand. If OpenClaw cannot identify exactly one direct local file for an interpreter/runtime command, approval-backed execution is denied rather than promising full semantic coverage.
- For `host=node`, approval-backed runs also store a prepared `systemRunPlan`; later approved forwards reuse that stored plan, and gateway validation rejects caller edits to command/cwd/session context after the approval request was created.
- To disable remote execution entirely: set security to `deny` and remove node pairing for that Mac.

## Dynamic skills (watcher / remote nodes)

OpenClaw can refresh the skills list mid-session: the skills watcher updates the snapshot on the next agent turn when `SKILL.md` changes, and connecting a macOS node can make macOS-only skills eligible (based on bin checking). Treat skill folders as trusted code and restrict who can modify them.

## Plugins

Plugins run in-process with the Gateway - treat them as trusted code.

- Only install from sources you trust; prefer explicit `plugins.allow` allowlists; review plugin config before enabling. Restart the Gateway after plugin code, metadata, or discovery-root changes. With the default hybrid reload mode, ordinary config and enablement changes hot-reload unless the plugin declares a restart-triggering prefix.
- Installing/updating plugins runs executable code:
  - The install path is the per-plugin directory under the active plugin install root.
  - ClawHub packages and OpenClaw's bundled/official catalog are trusted sources. A new arbitrary npm, `npm-pack:`, git, local path/archive, or marketplace source warns before install; noninteractive installs require `--force` after you review and trust that source. `--force` confirms provenance and permits overwrite; it does not bypass `security.installPolicy` or remaining install safety checks. Updates reuse the already selected source.
  - OpenClaw does not run built-in local dangerous-code blocking during install/update. Use `security.installPolicy` for operator-owned local allow/warn/block decisions and `openclaw security audit --deep` for diagnostic scanning.
  - npm and git plugin installs run package-manager dependency convergence only during the explicit install/update flow. Local paths and archives are treated as self-contained packages; OpenClaw copies/references them without running `npm install`.
  - Prefer pinned exact versions (`@scope/pkg@1.2.3`) and inspect the unpacked code before enabling.
  - `security.installPolicy` lets operators run a trusted local command to return `allow`, `warn`, or `block` for skill and plugin installs. It runs after source material is staged but before install continues and applies to ClawHub skills too.
  - A `warn` result stops before commit. Interactive CLI commands ask the operator to type the plugin or skill name using the same wording as suspicious ClawHub releases, then re-evaluate policy before continuing. An over-4,000-character rendered review blocks installation before prompting. Declined and non-interactive direct CLI commands can use `--acknowledge-install-policy-warning` as explicit approval after review for every warning in that command invocation. The Control UI exposes the same invocation-wide approval through **Install anyway** for plugin installs. Other Gateway-backed and automatic installs remain blocked when they have no operator-confirmation flow. Every approved warning is re-evaluated before continuing. `block` and policy failures remain terminal. Neither `--force` nor the deprecated plugin install/update flag `--dangerously-force-unsafe-install` approves policy warnings.

Details: [Plugins](/tools/plugin)

## Sandboxing

Dedicated doc: [Sandboxing](/gateway/sandboxing)

Two complementary approaches:

- **Full Gateway in Docker** (container boundary): [Docker](/install/docker)
- **Tool sandbox** (`agents.defaults.sandbox`; host gateway + sandbox-isolated tools; built-in Docker and Podman backends): [Sandboxing](/gateway/sandboxing)

<Note>
To prevent cross-agent access, keep `agents.defaults.sandbox.scope` at `"agent"` (default) or use `"session"` for stricter per-session isolation. `scope: "shared"` uses a single container or workspace.
</Note>

Agent workspace access inside the sandbox (`agents.defaults.sandbox.workspaceAccess`):

- `"none"` (default): tools see a sandbox workspace under `~/.openclaw/sandboxes`; agent workspace is off-limits.
- `"ro"`: mounts the agent workspace read-only at `/agent` (disables `write`/`edit`/`apply_patch`).
- `"rw"`: mounts the agent workspace read/write at `/workspace`.

Extra `sandbox.docker.binds` are validated against normalized source paths with symlinks resolved. A blocked-path denylist covers `/etc`, `/private/etc`, `/proc`, `/sys`, `/dev`, `/root`, `/boot`, and directories that commonly contain or alias the Docker socket (`/run`, `/var/run`, and `docker.sock` under them), plus HOME credential subpaths (`.aws`, `.cargo`, `.config`, `.docker`, `.gnupg`, `.netrc`, `.npm`, `.ssh`). Parent-symlink tricks and home-directory aliases are resolved through existing ancestors and re-checked, so they are still rejected if they resolve into a blocked root.

<Note>
`tools.elevated` is the global baseline escape hatch that runs exec outside the sandbox. The effective host is `gateway` by default, or `node` when the exec target is configured to `node`. Keep `tools.elevated.allowFrom` tight and do not enable it for strangers. Further restrict per agent via `agents.entries.*.tools.elevated`. See [Elevated mode](/tools/elevated).
</Note>

### Sub-agent delegation guardrail

If you allow session tools, treat delegated sub-agent runs as another boundary decision:

- Deny `sessions_spawn` unless the agent truly needs delegation.
- Keep `agents.defaults.subagents.allowAgents` and any per-agent `agents.entries.*.subagents.allowAgents` overrides restricted to known-safe target agents.
- For workflows that must remain sandboxed, call `sessions_spawn` with `sandbox: "require"` (default is `"inherit"`); `"require"` fails fast when the target child runtime is not sandboxed.

### Read-only mode

Build a read-only profile by combining `agents.defaults.sandbox.workspaceAccess: "ro"` (or `"none"` for no workspace access) with tool allow/deny lists that block `write`, `edit`, `apply_patch`, `exec`, `process`, etc.

- `tools.exec.applyPatch.workspaceOnly: true` (default): keeps `apply_patch` from writing/deleting outside the workspace directory even with sandboxing off. Set `false` only if you intentionally want `apply_patch` to touch files outside the workspace.
- `tools.fs.workspaceOnly: true` (optional): restricts `read`/`write`/`edit`/`apply_patch` paths and native prompt image auto-load paths to the workspace directory.
- Keep filesystem roots narrow - avoid broad roots like your home directory for agent/sandbox workspaces, which can expose sensitive local files (for example state/config under `~/.openclaw`) to filesystem tools.

## Per-agent access profiles (multi-agent)

Each agent can have its own sandbox + tool policy: full access, read-only, or no access. See [Multi-Agent Sandbox & Tools](/tools/multi-agent-sandbox-tools) for precedence rules.

Common patterns: personal agent (full access, no sandbox), family/work agent (sandboxed + read-only tools), public agent (sandboxed + no filesystem/shell tools).

Tool profiles do not narrow session-tool reach, and sandboxing only clamps the sandboxed caller to its spawn tree; an unsandboxed agent can still read a sandboxed agent's sessions. Session visibility is Gateway-wide and agent-to-agent messaging is on by default, so pair persona profiles with `tools.sessions.visibility` and `tools.agentToAgent` when agents on one Gateway should not see or message each other (see the last example below).

To allow requests without cross-agent history access, keep visibility narrow and
set the requester's `agents.entries.<agentId>.tools.agentToAgent.send` to selected
target IDs or `*` patterns. This grants only `sessions_send` and the authorized
turn's reply, not read, status, session-control, or otherwise hidden watch access.
It does not override global agent-to-agent restrictions or sandbox spawned-only
clamps. See the [send-only example and trust limits](/gateway/config-tools/sessions-and-subagents#per-agent-send-only-access).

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
  // The default "all" covers every session on the Gateway, including other agents' and other users' transcripts.
  // Explicit tree scope limits non-main callers to current + spawned sessions.
  // Use visibility: "self" for strict current-session access, including main.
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
            "canvas",
            "cron",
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
