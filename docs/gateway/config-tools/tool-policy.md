---
summary: "Tool profiles, groups, sandbox tool gates, code mode, and allow/deny policy layers"
read_when:
  - Choosing a tool profile or expanding it with `tools.allow`
  - Deciding which tools a provider, sender, or sandboxed session may call
  - Enabling code mode or elevated exec
title: "Configuration — tool policy"
---

Which tools an agent can call. Start with a profile, then add or remove tools.

## Tool profiles

`tools.profile` sets the starting list of tools. `tools.allow` and `tools.deny` apply after it.

| Profile     | Includes                                                                                                                                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `minimal`   | `session_status`, `gateway` (maintenance only)                                                                                                                                                                                                                                                                 |
| `coding`    | `group:fs`, `group:runtime`, `group:web`, `group:sessions`, `group:github`, `group:memory`, `cron`, `gateway` (maintenance only), `get_goal`, `create_goal`, `update_goal`, `progress_card`, `ask_user`, `skill_workshop`, `skill_library`, `view_image`, `image_generate`, `music_generate`, `video_generate` |
| `messaging` | `group:messaging`, `sessions`, `sessions_list`, `sessions_history`, `sessions_search`, `conversations_list`, `conversations_send`, `conversations_turn`, `sessions_send`, `sessions_spawn`, `sessions_yield`, `subagents`, `session_status`, `gateway` (maintenance only), `ask_user`                          |
| `full`      | No core profile filtering; selects optional plugin tools too                                                                                                                                                                                                                                                   |

`coding` and `messaging` also include the [theme tool](/tools/theme) and your
configured MCP servers.

- Onboarding sets `full` when no profile is set. With no profile, core tools are available but optional plugin tools are not.
- A profile decides which tools exist. It does not grant **Full access** to run commands. The chat **Permissions** menu controls that.
- No restricted profile includes `tts`. Add it to `tools.alsoAllow`. See [`tts`](/tools/tts/api#tool-profiles).
- In restricted profiles, the `gateway` tool can only update, restart, and clean up the Gateway, and only when an owner asks or an operator scheduled it. Cleanup permanently removes old rollback copies. To let the agent read the config too, add `gateway` to `tools.alsoAllow`, and to any provider profile that is also restricted.

You can also change tools in **Agents → Tools**. A tool blocked by global settings has no
switch there. After you give an agent its own extra tool, later global additions no
longer reach that agent.

## Tool groups

| Group              | Tools                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `group:runtime`    | `exec`, `process`, `code_execution`, `secrets` (`bash` is accepted as an alias for `exec`)                                                                                                                                                                                                                                                                            |
| `group:fs`         | `ls`, `read`, `write`, `edit`, `apply_patch`                                                                                                                                                                                                                                                                                                                          |
| `group:sessions`   | `presence`, `sessions`, `sessions_create`, `sessions_list`, `sessions_history`, `sessions_search`, `conversations_list`, `conversations_send`, `conversations_turn`, `sessions_send`, `sessions_spawn`, `session_project`, `agents_wait`, `sessions_yield`, `subagents`, `session_status`, `suggest_task`, `dismiss_task`, `github_identity_status`, `github_publish` |
| `group:github`     | `github_identity_status`, `github_publish`                                                                                                                                                                                                                                                                                                                            |
| `group:memory`     | `memory_search`, `memory_get`, `personal_instructions`                                                                                                                                                                                                                                                                                                                |
| `group:web`        | `web_search`, `web_fetch`, `x_search`                                                                                                                                                                                                                                                                                                                                 |
| `group:ui`         | `browser`, `screen`, `theme`, `dashboard`, `terminal`, `portal`, `canvas`, `show_widget`                                                                                                                                                                                                                                                                              |
| `group:automation` | `automations` (`cron` alias), `gateway`, `plugins`, `openclaw`                                                                                                                                                                                                                                                                                                        |
| `group:messaging`  | `message`                                                                                                                                                                                                                                                                                                                                                             |
| `group:nodes`      | `nodes`, `computer`, `mobile_ui`                                                                                                                                                                                                                                                                                                                                      |
| `group:agents`     | `decision_evaluate`, `agents_list`, `get_goal`, `create_goal`, `update_goal`, `progress_card`, `ask_user`, `skill_workshop`, `skill_library`, `skills_search`, `skills_read`                                                                                                                                                                                          |
| `group:media`      | `view_image`, `image_generate`, `music_generate`, `video_generate`, `tts`, `pdf`                                                                                                                                                                                                                                                                                      |
| `group:openclaw`   | All built-in tools above except `ls`/`read`/`write`/`edit`/`apply_patch`/`exec`/`process`/`canvas` (excludes plugin tools)                                                                                                                                                                                                                                            |
| `group:plugins`    | Tools owned by loaded plugins, including configured MCP servers exposed through `bundle-mcp`                                                                                                                                                                                                                                                                          |

Notes on groups:

- Denying a group also removes a tool that you allowed by name.
- `group:sessions` includes the GitHub publishing tools. `group:github` covers only those.
- `github_read` and `github_search` come from the `github` plugin. To remove them, deny `github` or set `plugins.entries.github.enabled: false`.
- `openclaw` changes OpenClaw's own setup. Restricted profiles do not include it. Add it with `tools.alsoAllow`.
- `transcripts` is in no group. Allow it by name or use `full`.
- `pdf` is also in `group:openclaw`, so denying that group removes it.

`suggest_task` proposes follow-up work that you can start or dismiss. It appears in the
Control UI and the Gateway-backed TUI, not in channels. Suggestions are lost when the
Gateway restarts.

## MCP and plugin tools inside sandbox tool policy

Sandboxed sessions have a second list, `tools.sandbox.tools`. MCP and plugin tools must be on both lists. Add one of these:

- `bundle-mcp`: all servers in `mcp.servers`
- `group:plugins`: all plugin tools
- A plugin id: one plugin
- `outlook__send_mail` or `outlook__*`: one tool or one server

In a server pattern, the server name uses only letters, digits, `_`, and `-`. Other characters become `-`, so `Outlook Graph` becomes `outlook-graph__*`.

```json5
{
  agents: { defaults: { sandbox: { mode: "all" } } },
  mcp: {
    servers: {
      outlook: { command: "node", args: ["./outlook-mcp.js"] },
    },
  },
  tools: {
    sandbox: {
      tools: {
        alsoAllow: ["web_search", "web_fetch", "memory_search", "memory_get", "bundle-mcp"],
      },
    },
  },
}
```

If a server connects but its tools are missing in the sandbox, this list is the usual cause. `openclaw doctor` reports it for servers in `mcp.servers`, but not for servers that come from plugins or `.mcp.json`.

## `tools.codeMode`

Code Mode gives the model two tools, `exec` and `wait`, and lets it call the others
from code.

| Key        | Default  | Description                                                                                                                                              |
| ---------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`  | `false`  | `true` for every model that can use tools. `"auto"` for models marked as [preferring it](/tools/code-mode/configuration#automatic-per-model-activation). |
| `executor` | `"node"` | `"node"` runs code on the host without isolation. `"quickjs"` runs it in a restricted environment. See [executors](/tools/code-mode/executors).          |

An agent's own setting wins.

```json5
{
  tools: {
    codeMode: {
      enabled: "auto",
      executor: "node",
    },
  },
}
```

`tools: { codeMode: "auto" }` is a shorter form. See [Code Mode](/tools/code-mode).

## `tools.allow` / `tools.deny`

Add or remove tools for every agent. `deny` wins. Names ignore case, and `*` is a wildcard.

```json5
{
  tools: { deny: ["browser", "canvas"] },
}
```

Allowing `write` also allows `apply_patch`, but denying `write` does not deny `apply_patch`. To block all file changes, deny each tool or `group:fs`:

```json5
{
  tools: { deny: ["write", "edit", "apply_patch"] },
}
```

### Add a tool to existing lists

If a profile is set, the tool must be in that profile or in `alsoAllow`. An agent's own `alsoAllow`
replaces the global one, even when it is empty, so keep the tools you still need in it.

Every `allow` list that applies must also include the tool. An empty global or agent `allow` list
limits nothing, so do not add to it. Remove it when you add the first `alsoAllow` entry beside it.

| `allow` lists that apply  | How to add a tool                                                                                                                                           |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| None                      | Add it to `tools.alsoAllow` for all agents without their own, or to one agent's `alsoAllow`.                                                                |
| Only global `tools.allow` | Add it there and to the agent's `alsoAllow`.                                                                                                                |
| The agent's own           | Add it there, and to `tools.allow` if you have one. If a profile is set and neither it nor `alsoAllow` has the tool, set the agent's `profile` to `"full"`. |

A tool you add to `tools.allow` can also reach other agents. Before you set `"full"`, check the `allow`
lists: tools that the old profile blocked can become available, and `gateway` can gain actions.

### Turning off a built-in tool

To turn off one built-in tool, deny it by name:

```json5
{
  tools: { deny: ["secrets", "github_publish", "nodes", "presence"] },
}
```

On Codex, denying some tools, such as `computer` or `browser`, also removes Codex's
native shell. Denying others, such as `secrets` or `terminal`, does not. See
[restricted turns](/plugins/codex-harness/restricted-turns#restricted-turns).

<Note>
Do not set `allow` and `alsoAllow` in the same place. Validation rejects it. Use
`profile` with `alsoAllow`, or `allow` on its own.
</Note>

**Upgrading older configs:** run `openclaw doctor --fix`. It renames `image` to
`view_image` and adds `skill_library` next to `skill_workshop`, so your rules keep their
meaning.

<a id="toolsgatewaypolicy" />

## `tools.gatewayPolicy`

Sets a hard limit on what models can do, whatever other settings allow. It also applies to conversations that an owner starts.

```json5
{
  tools: {
    gatewayPolicy: {
      allow: ["read", "exec", "sessions_list", "sessions"],
      actions: { sessions: ["patch"] },
    },
  },
}
```

- `allow` is required. List exact tool names. Wildcards, groups, and plugin ids are rejected. An empty list allows nothing.
- A tool with an `action` field also needs an entry in `actions`. An empty list removes the tool.
- Changes need a Gateway restart.
- It does not limit people who manage the Gateway directly, native Codex tools, or programs that a harness runs.

### Automation scope and command jobs

To let the agent schedule its own turns but not run commands or manage other people's automations, add `automations`:

```json5
{
  tools: {
    gatewayPolicy: {
      allow: ["automations"],
      actions: {
        automations: [
          "status",
          "list",
          "get",
          "add",
          "update",
          "remove",
          "run",
          "runs",
          "next_check",
          "wake",
        ],
      },
      automations: { scope: "caller", allowCommandJobs: false },
    },
  },
}
```

| Key                       | Effect                                                                                                           |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `scope: "caller"`         | The agent can manage only the automations of the person it works for, even when that person is an administrator. |
| `allowCommandJobs: false` | The agent cannot create, change, or run command jobs or on-exit watchers.                                        |

People can still manage automations in the Control UI and CLI. To turn off streams, scripts, and condition triggers for everyone, use `cron.triggers.enabled: false`.

## `tools.byProvider`

Limits tools for one provider or model. It applies after the base profile and before `allow` and `deny`.

```json5
{
  tools: {
    profile: "coding",
    byProvider: {
      anthropic: { profile: "minimal" },
      "openai/gpt-5.4": { allow: ["group:fs", "sessions_list"] },
    },
  },
}
```

### Per-model exec ceiling

`exec.mode` in a `byProvider` entry limits host commands for that provider or model. It can only make the rules stricter, and it also applies to `/exec` and Full access sessions.

For example, to send one model's unapproved commands to the [exec reviewer](/tools/permission-modes):

```json5
{
  tools: {
    exec: { mode: "full" },
    byProvider: {
      "local-llm/small-model": { exec: { mode: "auto" } },
    },
  },
}
```

The reviewer uses `tools.exec.reviewer.model`, or the agent's primary model. Native Codex sessions use `tools.exec.mode` instead.

## `tools.toolsBySender`

Limits tools by who sent the message. Use it together with channel access control. It checks the sender only, not quoted or forwarded text in the prompt. See [Requester-scoped controls](/gateway/security/hardened-baseline#requester-scoped-controls-and-prompt-context).

```json5
{
  tools: {
    toolsBySender: {
      "channel:discord:1234567890123": { alsoAllow: ["group:fs"] },
      "id:guest-user-id": { deny: ["group:runtime", "group:fs"] },
      "*": { deny: ["exec", "process", "write", "edit", "apply_patch"] },
    },
  },
}
```

Keys are checked in this order:

1. `channel:<channelId>:<senderId>`
2. `id:<senderId>`
3. `e164:<phone>`
4. `username:<handle>`
5. `name:<displayName>`
6. `"*"`

To grant tools, use `channel:` or `id:`. People can change their username and display name. `openclaw doctor --fix` adds `id:` to older keys without a prefix.

A match in `agents.entries.*.tools.toolsBySender` replaces the global one, even when it is empty (`{}`).

These limits also apply to the automations a person owns: each run gets the limits of the person it is admitted as, normally the owner, so an automation cannot use a tool its owner may not use. A run admitted with administrator access is exempt, so an automation an administrator takes over runs with their access, and an owner who loses administrator access is limited from their next run. On a Gateway without [Gateway roles](/gateway/operator-scopes), automations saved with full access are exempt, and automations saved with less access are limited. Limits are read at each run, so a change applies to existing automations from their next run. Automations that have no saved tool list and run in their own session are not covered. Automations store sender IDs only, so `username:`, `name:`, and `e164:` entries do not match; use `channel:` or `id:` keys.

## `tools.elevated`

Lets approved senders run commands outside the sandbox:

```json5
{
  tools: {
    elevated: {
      enabled: true,
      allowFrom: {
        whatsapp: ["+15555550123"],
        discord: ["1234567890123", "987654321098765432"],
      },
    },
  },
}
```

- Commands run on the Gateway host, or on the node when exec targets a node.
- `agents.entries.*.tools.elevated` can only make this stricter.
- `/elevated on|off|ask|full` changes the session. Inside a message, it applies to that message only.
