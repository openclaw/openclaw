---
summary: "Tool profiles, groups, sandbox tool gates, code mode, and allow/deny policy layers"
read_when:
  - Choosing a tool profile or expanding it with `tools.allow`
  - Deciding which tools a provider, sender, or sandboxed session may call
  - Enabling code mode or elevated exec
title: "Configuration — tool policy"
---

The policy layers that decide which tools a run may call: `tools.profile`, tool groups, the sandbox tool gate, `tools.codeMode`, and the `allow`/`deny` surfaces evaluated on top of them.

## Tool profiles

`tools.profile` sets a base allowlist before `tools.allow`/`tools.deny`:

<Note>
Local onboarding sets `tools.profile: "full"` when no profile is configured,
including when onboarding runs again on an existing unprofiled config.
Explicit `minimal`, `coding`, `messaging`, and `full` profiles and other tool
policies remain unchanged. Existing configs are not automatically migrated.
</Note>

Full selects tools; it does not grant **Full access** execution permissions.
The chat **Permissions** menu controls what available tools may do in
that session. Global, agent, provider, allow/deny, owner, filesystem, sandbox, and
execution restrictions still apply. A catalog entry does not mean a tool or plugin
is configured, connected, or authorized in the current session.

In **Agents → Tools**, tools blocked by global settings have no switch. When you grant an agent its first extra tool, its own list starts with the tools it already inherits. Later changes to global grants don't change that list. Turning a tool off doesn't stop the agent from inheriting grants.

The agent's **Tools** settings include run-dependent tools such as
`github_identity_status`, `github_publish`, and `transcripts`, so **Disable All**
also adds explicit denies for them. Their catalog rows do not bypass the GitHub
workspace and identity checks or the meeting transcript caller checks.

| Profile     | Includes                                                                                                                                                                                                                                                                                                       |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `minimal`   | `session_status`, `gateway` (maintenance only)                                                                                                                                                                                                                                                                 |
| `coding`    | `group:fs`, `group:runtime`, `group:web`, `group:sessions`, `group:github`, `group:memory`, `cron`, `gateway` (maintenance only), `get_goal`, `create_goal`, `update_goal`, `progress_card`, `ask_user`, `skill_workshop`, `skill_library`, `view_image`, `image_generate`, `music_generate`, `video_generate` |
| `messaging` | `group:messaging`, `sessions`, `sessions_list`, `sessions_history`, `sessions_search`, `conversations_list`, `conversations_send`, `conversations_turn`, `sessions_send`, `sessions_spawn`, `sessions_yield`, `subagents`, `session_status`, `gateway` (maintenance only), `ask_user`                          |
| `full`      | No core profile filtering; selects optional plugin tools too                                                                                                                                                                                                                                                   |

`coding` and `messaging` also include the [theme tool](/tools/theme) and implicitly
allow `bundle-mcp` (configured MCP servers).

The [`tts` tool](/tools/tts/api#tool-profiles) is not part of any restricted
profile. To let an agent on `minimal`, `coding`, or `messaging` call it, add
`tts` to `tools.alsoAllow`. [Automatic TTS](/tools/tts/output#auto-tts-behavior)
is not a tool, so profiles do not affect it.

An unset profile also leaves core tools unfiltered, but does not itself opt into
optional plugin tools. Explicit `full` contributes a wildcard to plugin tool
selection, including optional tools from enabled plugins. Plugin configuration,
availability, and independent policy restrictions still apply.

The `minimal`, `coding`, and `messaging` profiles include `gateway` maintenance
actions: `update.run`, `restart`, and `update.cleanup`, without configuration
reads. Each requires an explicit owner request or operator-scheduled admission.
Updates and restarts use runtime-supervised paths. Cleanup keeps the Gateway
serving and permanently retires eligible rollback copies; `dryRun` previews.
External-chat updates and restarts require current owner authorization and
`commands.restart`; cleanup does not restart and is independent of that flag.
Control UI requests retain their operator authorization.

The `full` profile and an unset profile retain the tool's configuration-read
actions. In a limited profile, explicitly add `gateway` to `tools.alsoAllow` to
enable `config.get` and `config.schema.lookup`. If a provider-specific profile is
also limited, its `alsoAllow` must grant `gateway` too. Existing global, agent,
provider, conversation, sandbox, and runtime allow/deny restrictions still decide
whether the tool is available. Subagent and non-owner restrictions still apply.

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

`group:github` covers only the built-in GitHub tools, so denying it turns off
GitHub publishing and keeps the session tools. `group:sessions` also includes
them, so denying `group:sessions` removes them too. The `github_read` and
`github_search` tools come from the bundled `github` plugin, not from this
group. To remove them, deny the plugin id `github` or disable the plugin with
`plugins.entries.github.enabled: false`.

`suggest_task` lets an agent propose confirmed follow-up work without starting it. The working directory must be absolute, but does not need to be a Git checkout. Local debugging and non-code tasks are supported. The Gateway-backed TUI shows the title and summary and lets you start or dismiss the task. **Start in a new session** opens a normal session in that directory and sends the full task prompt. The new session is instructed to ask the user before creating or switching to a worktree if isolation becomes necessary. There is no up-front worktree or execution-destination choice. `dismiss_task` withdraws a still-pending suggestion by the ephemeral `task_id` returned from `suggest_task`.

The tools are offered only when the initiating operator surface can receive and action Gateway task-suggestion events. Channel sessions and local/embedded TUI sessions do not receive them; channel transports need a portable typed task action before they can safely expose this flow. Suggestions are process-local and disappear when the Gateway restarts. Both tools remain in the `coding` profile and `group:sessions`, so normal `tools.allow` and `tools.deny` policy configures them automatically when the surface supports them.

`openclaw` delegates OpenClaw setup and repair. It belongs to both
`group:automation` and `group:openclaw`, so existing group allows and denies now
include this helper. Group denies override an explicit `openclaw` allow. The
helper is not added to `minimal`, `coding`, or `messaging`; use `tools.alsoAllow`
to select it with a restricted profile. Catalog discovery does not bypass its
owner, sandbox, direct-call, or execution permission checks.

`pdf` belongs to both `group:media` and `group:openclaw`. Group denies also cover PDF and override an explicit `pdf` allow entry. If an existing configuration should keep PDF access, remove or narrow the conflicting group deny. Group grants do not bypass [PDF model and authentication requirements](/tools/pdf).

`transcripts` appears in the Media section of the catalog but is not a member of
`group:media` or `group:openclaw`, preserving existing group grants and denies.
Select it explicitly by name or through the full profile; restricted profiles can
use `tools.alsoAllow`. The current caller and capture access checks still apply.

## MCP and plugin tools inside sandbox tool policy

Configured MCP servers are exposed as plugin-owned tools under the `bundle-mcp` plugin id. Normal tool profiles can allow them, but `tools.sandbox.tools` is an additional gate for sandboxed sessions. If sandbox mode is `"all"` or `"non-main"`, include one of these entries in the sandbox tool allowlist when MCP/plugin tools should be visible:

- `bundle-mcp` for OpenClaw-managed MCP servers from `mcp.servers`
- the plugin id for a specific native plugin
- `group:plugins` for all loaded plugin-owned tools
- exact MCP server tool names or server globs such as `outlook__send_mail` or `outlook__*` when you only want one server

Server globs use the provider-safe MCP server prefix, not necessarily the raw `mcp.servers` key. Non-`[A-Za-z0-9_-]` characters become `-`, names that do not start with a letter get an `mcp-` prefix, and long or duplicate prefixes may be truncated or suffixed; for example, `mcp.servers["Outlook Graph"]` uses a glob like `outlook-graph__*`.

Per-run `toolsAllow` caps also accept globs such as `outlook*` or `out*graph*` for configured MCP servers. These globs can trigger catalog discovery across all enabled static MCP servers, just like `outlook__*`; they do not limit which servers connect. Discovery is conservative and can run even when no tool ultimately matches. Final tool allow/deny and sandbox policies still apply, disabled servers remain excluded unless explicitly enabled by a session override, and requester-scoped servers still require their verified requester context.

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

Without that sandbox-layer entry, the MCP server can still load successfully while its tools are filtered before the provider request. Use `openclaw doctor` to catch this shape for OpenClaw-managed servers in `mcp.servers`. MCP servers loaded from bundled plugin manifests or Claude `.mcp.json` use the same sandbox gate, but this diagnostic does not enumerate those sources yet; use the same allowlist entries if their tools disappear in sandboxed turns.

## `tools.codeMode`

`tools.codeMode` gates the generic OpenClaw code-mode surface. When engaged
for a run with tools, normal OpenClaw tools move behind the guest
catalog bridge, and MCP tools are available through the generated `MCP`
namespace. The model normally sees `exec` and `wait`; tools such as `computer`
whose structured results cannot cross the JSON-only bridge stay direct.

`enabled` defaults to `false`, including when the object sets other Code Mode
options. To engage code mode only for models whose catalog entry flags
`compat.codeMode: "preferred"`, enable `"auto"` explicitly. See
[Code Mode - automatic per-model activation](/tools/code-mode/configuration#automatic-per-model-activation).

`executor` defaults to `"node"`, which uses `node:vm` for trusted host
execution, not security isolation. Set `"quickjs"` for the bundled hardened
guest executor. Agent-level settings override the global choice. See
[Code Mode executors](/tools/code-mode/executors) for the trust boundary and
continuation behavior.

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

The shorthand is also accepted:

```json5
{
  tools: { codeMode: "auto" },
}
```

`enabled: true` forces code mode on for every tool-capable run, regardless of
model.

MCP declarations are exposed through the read-only virtual API file surface in
code mode. Guest code can call `API.list("mcp")` and
`API.read("mcp/<server>.d.ts")` to inspect TypeScript-style signatures before
calling `MCP.<server>.<tool>()`. See [Code Mode](/tools/code-mode) for the
runtime contract, limits, and debugging steps.

## `tools.allow` / `tools.deny`

Global tool allow/deny policy (deny wins). Case-insensitive, supports `*` wildcards. Applied even when Docker sandbox is off.

```json5
{
  tools: { deny: ["browser", "canvas"] },
}
```

`write` and `apply_patch` are separate tool ids. `allow: ["write"]` also enables `apply_patch` unless that write grant is denied. A deny-only `deny: ["write"]` does not deny `apply_patch`, and an independent `apply_patch` grant remains allowed. Config validation, Doctor, and startup warn when a policy allows and denies `write` but has no independent patch grant. The warning does not change permissions. To block all file mutation, deny `group:fs` or list each mutating tool explicitly:

```json5
{
  tools: { deny: ["write", "edit", "apply_patch"] },
}
```

### Turning off a built-in tool

To turn off one built-in tool, deny it by name:

```json5
{
  tools: { deny: ["secrets", "github_publish", "nodes", "presence"] },
}
```

On the Codex harness, a deny of tools in the
[audited safe-deny set](/plugins/codex-harness-reference/restricted-turns#restricted-turns),
for example `secrets`, `terminal`, `github_publish`, `plugins`, `get_goal`,
`nodes`, `mobile_ui`, or `presence`, removes only those tools. Codex keeps its
native shell, exec, and code tools. A deny of other tools, such as `computer` or
`browser`, puts the turn on the restricted native surface.

<Note>
`allow` and `alsoAllow` cannot both be set in the same scope (`tools`, `tools.byProvider.<id>`, `agents.entries.*.tools`) — config validation rejects it. Merge `alsoAllow` entries into `allow`, or drop `allow` and use `profile` + `alsoAllow` instead.
</Note>

The image inspection tool is `view_image`. If an older config still names
`image` in an allow, `alsoAllow`, or deny list, run `openclaw doctor --fix` to
rewrite supported global, per-agent, provider, sandbox, sender, channel, and
Gateway policy surfaces. Doctor preserves patterns such as `image*` that may
still match other tools and adds `view_image` when the pattern no longer covers
inspection. Patterns that already cover both names, such as `*` or `*image*`,
remain unchanged.

Personal-library authoring uses its own `skill_library` tool, separate from
`skill_workshop`. Once, for a config written before the split, `openclaw doctor --fix`
adds `skill_library` beside `skill_workshop` in allow, `alsoAllow`, and deny lists so
the policy keeps covering personal authoring. Patterns that already cover both names
remain unchanged. A `tools.gatewayPolicy` that allowed `skill_workshop` gains
`skill_library` with only the personal-library actions its `skill_workshop` action list
permitted. Doctor then records `meta.migrations.skillLibraryToolSplit: true`, which config
writes also record, and never changes tool policy for the split again.

<a id="toolsgatewaypolicy" />

## `tools.gatewayPolicy`

Deployment owners can require a concrete tool and action allowlist for model-directed work. OpenClaw applies this limit after ordinary tool and plugin grants, including owner-started conversations. Without this setting, existing tool policies behave as before.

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

This example permits only those underlying tools, subject to the other tool policies. `allow` is required; an empty array permits no underlying tools. Use concrete tool identities, including individual plugin tool names. Wildcards, tool groups and plugin-wide grants are rejected. Existing tool aliases, such as `cron` for `automations`, resolve to the same identity.

Every selected tool with an `action` field also needs an explicit `actions` entry. Its published schema contains only those actions, and execution requires an explicit permitted action. An empty action list withholds the tool. Action filtering supports a top-level string action field; unsupported action schemas fail clearly during assembly.

Tool Search and Code Mode remain available as dispatchers over the permitted catalog. They do not grant access to omitted tools. The execution check runs after hooks and approval preparation, so a hook cannot rewrite an allowed request into a prohibited action. Tool assembly captures the deployment policy; retained executors and catalogs keep that policy.

Adding, changing or removing `tools.gatewayPolicy` requires a Gateway restart. Deployment owners such as OCE supply the policy when deploying the Gateway and activate changes through restart or replacement after affected old work ends. Newly assembled tools then use the new deployment policy. Ordinary tool-policy settings keep their existing reload behavior.

This policy limits model-directed tools. Direct human Gateway administration keeps its existing authorization. It does not configure native Codex tools or restrict arbitrary Harness-local programs.

### Automation scope and command jobs

The tool/action allowlist alone cannot distinguish an ordinary Agent-turn schedule from a command job. Add automation restrictions when model turns should keep caller-scoped scheduling:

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

`scope: "caller"` withholds administrative automation grants from model turns, including conversations started by administrators or configured channel owners and restored continuations. Existing caller ownership and visibility checks still apply.

`allowCommandJobs: false` rejects model creation, conversion, editing, enablement and manual execution of command jobs and on-exit command watchers. The Gateway checks the stored job as well as the requested change, so a patch that omits the payload kind cannot bypass the restriction. Ordinary Agent-turn schedules remain available. Use `cron.triggers.enabled: false` separately to disable streams, script payloads, condition triggers and event sources; that setting also applies to humans.

These automation fields affect model-directed calls. Direct authorized human UI, CLI and RPC administration remains available. Omit the fields to retain existing conversational administrator management. Changes follow the Gateway restart contract above.

## `tools.byProvider`

Further restrict tools for specific providers or models. Order: base profile → provider profile → allow/deny.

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

`exec.mode` in a `byProvider` entry caps host exec for turns that run on that provider or `provider/model`. The ceiling only restricts: the lower security level applies, allowlist misses stay denied when either side denies them, a human `ask` beats reviewer `auto`, and a configured `ask: "always"` keeps prompting for every command. It caps per-run `/exec` overrides and full-permission sessions too. Global and agent `byProvider` entries both apply.

Use `auto` to put only one model's exec misses behind the [exec reviewer](/tools/permission-modes) while other models keep their normal mode:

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

The reviewer uses `tools.exec.reviewer.model` when set, otherwise the agent's primary model. Native Codex app-server sessions keep their own Guardian mapping from `tools.exec.mode`.

## `tools.pathScopes`

Hide and refuse specific paths while a session runs a matching model or provider. Keys accept a
provider id (`anthropic`) or `provider/model` (`openai/gpt-6-astra`); a model-level entry **unions**
with its provider-level entry instead of replacing it, and `deny+conceal` wins where both cover the
same path. The effective model of the run selects the rules, so switching a session's model changes
the set. Nothing configured means nothing changes.

```json5
{
  tools: {
    pathScopes: {
      allowExecWithEntries: false,
      byModel: {
        anthropic: { entries: [{ path: "~/secrets", mode: "deny+conceal" }] },
        "openai/gpt-6-astra": { entries: [{ path: "/srv/data/private", mode: "deny" }] },
      },
    },
  },
}
```

| Mode                     | Behaviour                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| `deny`                   | Every read or write through a filesystem tool is refused, and the path stays visible in listings. |
| `deny+conceal` (default) | The refusal, plus the entry is removed from directory listings.                                   |

Semantics:

- An entry is **literal** — absolute or `~`-prefixed, no globs — and covers the path itself and its
  whole subtree. A same-named sibling is not covered.
- Both the entry and the requested path are canonicalized, so a symlinked spelling, a `..` path or a
  `~` spelling resolves to the configured location.
- A refused access reports the same missing-file error as an absent path. The error never names the
  path, the rule or the config key, so a model cannot confirm that the location exists.
- **`exec` and `process` leave the tool surface while entries are active** (default). Command text is
  not path-checked, so an open shell could reach a concealed path through a glob, an encoded payload
  or a script. `allowExecWithEntries: true` keeps the shell and is then a best-effort boundary, not a
  guarantee.
- A child run must carry the requesting run's rules. The spawn gate compares both sets and refuses a
  child whose own provider does not cover every path the requester hides, so unrelated entries are
  not mistaken for protection. An ACP child is admitted from any session by default; the strict
  check - refuse an ACP child while rules are active unless its agent id is listed in
  `acp.pathScopeEnforcingAgents` and `tools.pathScopes.byModel["acp-<id>"]` covers every path the
  requester hides - is opt-in via `acp.enforcePathScopesOnSpawn` (see [ACP children under path
  rules](#acp-children-under-path-rules)). The gate resolves the same effective config the run's own
  model and rules come from, so it does not go unarmed merely because a call path hands the tool no
  pinned copy.
- `sessions_send` to another session is **not** gated this way: that session keeps its own rules, so
  treat it as a known gap alongside search and the memory index.
- A **worker-placed** run reads the model rules from the agent's configured model, because that call
  path does not report the live model. A per-session model override (`/model`) is therefore not
  visible to the spawn gate there: if the override selects a provider with rules while the agent's
  default has none, a child started from that worker turn is not refused. The reverse order only
  over-refuses, which is safe. Read the override from the session entry before relying on the gate in
  a worker deployment.
- Per-agent rules (`agents.entries.<id>.tools.pathScopes`) union with the global block.
- Sandbox bind mounts are fixed when the container is created, so a model switch inside an existing
  sandbox does not retroactively change the mounts; the tool-level rules still apply per call.
- Content already read stays in the transcript and survives compaction. Rules apply from the next
  tool call onward; already-loaded prompt context is not rewritten.
- The rules cover the filesystem tools, including `view_image` and `pdf`. **Search and the memory /
  skill index are not filtered yet**, and tool plugins or MCP filesystem servers carry their own
  path handling; treat those as a known gap rather than as covered.

### ACP children under path rules

OpenClaw cannot enforce path rules inside an external ACP harness. The strict check is **opt-in**:
with `acp.enforcePathScopesOnSpawn: true` a session with active rules is refused every ACP child
unless the harness enforces the rules itself, so **by default (switch off) an ACP child is admitted
from any session** and carries no path rules. Turn the switch on to close that gap.

When the switch is on and a harness enforces the rules itself (for example a sandboxed launcher),
the operator attests that by listing its ACP agent id in `acp.pathScopeEnforcingAgents`. The spawn
is then admitted only if the global `tools.pathScopes.byModel["acp-<id>"]` entries cover every path
the requester hides, at least as strongly (`deny+conceal` needs `deny+conceal`).

- The target is resolved the way the ACP spawn resolves it: the requested `agentId`, else
  `acp.defaultAgent`. A config agent with `runtime.type: "acp"` maps to the harness in
  `runtime.acp.agent`; then **both** the requested id and that harness id must be listed and
  covered.
- Ids are normalized strictly. A list entry that is not a valid agent id is ignored; it never
  stands for another agent.
- Use **absolute paths** (or `~/...`) in `acp-<id>` rules. The harness has no defined working
  directory for a relative path, so a relative entry refuses the spawn.
- `acp-` provider keys are reserved for ACP harness rules: a native child whose model names an
  `acp-...` provider is refused.
- A missed path refuses the spawn with a count, never the path. The attestation is a promise about
  the harness that OpenClaw does not verify: list only harnesses whose launcher actually applies
  the `acp-<id>` rules.

```json5
{
  acp: {
    allowedAgents: ["sandboxed-harness"],
    pathScopeEnforcingAgents: ["sandboxed-harness"],
    enforcePathScopesOnSpawn: true,
  },
  tools: {
    pathScopes: {
      byModel: {
        anthropic: { entries: [{ path: "/srv/private" }] },
        "acp-sandboxed-harness": { entries: [{ path: "/srv/private" }] },
      },
    },
  },
}
```

## `tools.toolsBySender`

Restricts tools for the current turn's originating requester. This is defense-in-depth on top of channel access control; sender values must come from the channel adapter, not message text. It does not authenticate other content in the model prompt; see [Requester-scoped controls and prompt context](/gateway/security/hardened-baseline#requester-scoped-controls-and-prompt-context).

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

Keys use explicit prefixes: `channel:<channelId>:<senderId>`, `id:<senderId>`, `e164:<phone>`, `username:<handle>`, `name:<displayName>`, or `"*"`. Channel ids are standard OpenClaw ids; aliases such as `teams` normalize to `msteams`. Run `openclaw doctor --fix` to migrate retired unprefixed keys to `id:` entries. Matching order is channel+id, id, e164, username, name, then wildcard. Prefer `id:` or `channel:` keys when granting extra tools because `username:` and `name:` match mutable sender attributes.

Per-agent `agents.entries.*.tools.toolsBySender` overrides the global sender match when it matches, even with an empty `{}` policy.

## `tools.elevated`

Controls elevated exec access outside the sandbox:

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

- Per-agent override (`agents.entries.*.tools.elevated`) can only further restrict.
- `/elevated on|off|ask|full` stores state per session; inline directives apply to single message.
- Elevated `exec` bypasses sandboxing and uses the configured escape path (`gateway` by default, or `node` when the exec target is `node`).
