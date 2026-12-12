---
summary: "The sub-agent tool restriction layer and how to narrow it with config"
title: "Sub-agent tool policy"
read_when:
  - You need to know which tools a sub-agent always loses
  - You want to allow or deny specific tools for sub-agents
---

## Tool policy

Sub-agents use the same profile and tool-policy pipeline as the parent or
target agent first. After that, OpenClaw applies the sub-agent restriction
layer.

For a newly created child, a permitted `github_publish` capability is inherited
when publication is unavailable only in the parent's workspace. The child's own
workspace must still qualify for Gateway publication. Explicit denies and
restrictive profile, sender, sandbox, runtime, and inherited policies still
apply; this does not grant access to another session's repository or credentials.
Existing children keep their recorded policy. Create a new child after correcting
a policy that excluded publication.

When settled children resume a requester after `sessions_yield`, the continuation
keeps the requester policy captured at spawn. The handoff must still belong to
the current requester session and settled batch, and every child in that batch
must carry the same verified requester policy. Conflicting or missing child
policies leave the continuation under its ordinary restricted policy. Current
tool restrictions and live revocation checks still apply at execution; the
handoff does not grant additional tools or infer a sender identity.

Completion turns keep the requester's session tool definitions and catalog.
The replayed policy gates calls instead: a denied tool reports that it is not
available during a child-completion turn. If the requester is itself a sub-agent,
its own inherited restrictions still apply to its listed tools.

An automatic completion turn for a requester on the Claude CLI backend keeps that same
captured policy. The tools reach the CLI only through OpenClaw's policy-filtered
MCP surface, so native CLI tools stay disabled for the turn and every inherited
deny still applies. Other local CLIs can resume a private child's automatic reply
with the same tools if the spawning session reported only those OpenClaw MCP tools
and its backend enforces the exact selection. A mixed or unknown catalog, a
Gateway restart, node placement, and settle batches do not qualify. Message-tool-only replies keep
their existing source-bound `message` grant. When that restricted surface needs
its own Claude CLI session, the requester's next resumed turn receives the
completion prompt and reply as bounded quoted context for that same native session; see [CLI backends](/gateway/cli-backends#sessions).

Hidden sub-agents lose `gateway`, `agents_list`, `session_status`, `progress_card`, `message`, `sessions_send`, and `conversations_*` at every depth. They also lose `cron` unless a personal grant allows creating and editing the requester’s own automations. This hard-deny layer is derived from
the persisted sub-agent session envelope on every turn, including resumed
sessions; ordinary `allow`/`alsoAllow` entries cannot override it. Hidden
launches disable `message` before tool construction as defense in depth.
Hidden sub-agents at the configured depth cap additionally
lose `subagents`, `sessions_list`, `sessions_history`, and `sessions_spawn`, so
their communication stays on the announce chain.

Visible spawned sessions (`visible: true`) are interactive sessions and do not
get these built-in denies at any depth. Configured `tools.subagents.tools`
entries, inherited sender restrictions, sandbox, and channel policies still
apply to them, and their own `sessions_spawn` calls remain subject to the spawn
depth and child limits. A cron job or event-triggered run passes any Telegram
posting limits to its visible children and their visible descendants, including
which chats and topics they can use on another agent’s bot. Later binding
edits apply to new scheduled runs. Existing children keep the permissions
they inherited when they were created.

`sessions_history` remains a bounded recall view without secret masking here too — it
is neither a raw transcript dump nor a prose-only rendering.

By default, sub-agents below depth `5` receive `sessions_spawn`, `subagents`,
`sessions_list`, and `sessions_history` so they can manage their children.

### Delegate tools to a coding agent

A front-door agent can remain unable to execute commands or edit files while
handing implementation to a separately configured coding agent. Opt in for each
target on the requesting agent:

```json5
{
  agents: {
    entries: {
      intake: {
        tools: { deny: ["exec", "process", "write", "edit", "apply_patch"] },
        subagents: {
          allowAgents: ["coder"],
          delegateToolsTo: ["coder"],
        },
      },
      coder: {},
    },
  },
}
```

`delegateToolsTo` is an operator-owned permission, not a `sessions_spawn`
argument. It names exact configured target agents; it does not replace
`allowAgents` or permit arbitrary targets. Without this grant, the existing
caller tool ceiling is unchanged. The intake agent remains locally restricted.

The grant applies to native cross-agent handoffs and relaxes only the requesting
agent's own `tools.deny` layer. Global, provider, sender, conversation, sandbox,
and inherited restrictions are not delegation grants. Duplicate denials at
those layers remain denied, and the target still applies its own current tool
policy and the hard sub-agent restrictions. A restrictive inherited allowlist
cannot be discarded to make a handoff work. An explicit grant that cannot be
projected safely fails before creation instead of starting an unusable child.
ACP retains its original inheritance and admission checks.

The initial handoff requires a Gateway-side native tool surface and local
placement. Cloud-worker and CLI-mediated spawn surfaces cannot originate or
propagate the exception. Supported CLI and plugin harness targets use
OpenClaw-mediated tools, not an ambient native command surface, so grant
revocation can be checked before effects. Backends that cannot enforce that
projection refuse the run.

Same-agent native helpers of the coding target retain the grant and any
additional restrictions. They cannot transfer it to a third agent. Completion
back to the intake agent preserves the intake agent’s original tool snapshot.
If that snapshot blocks every tool a new grant could add, the spawn fails before
creating a child. Send a new user message to start the delegation. The intake
agent can also use `sessions_send` to continue in a child session it can message.
Removing the target grant or its `allowAgents` admission restores the original
ceiling on subsequent preparation and rejects retained actions that depended on
the grant before their effects. Already-started effects are not rolled back.

Existing sessions keep their recorded policy; adding this setting does not
retroactively upgrade a previously created child.

### Override via config

```json5
{
  agents: {
    defaults: {
      subagents: {
        maxConcurrent: 1,
      },
    },
  },
  tools: {
    subagents: {
      tools: {
        // deny wins
        deny: ["gateway", "cron"],
        // if allow is set, it becomes allow-only (deny still wins)
        // allow: ["read", "exec", "process"]
      },
    },
  },
}
```

`tools.subagents.tools.allow` is a final allow-only filter. It can narrow
the already-resolved tool set, but it cannot **add back** a tool removed
by `tools.profile`.

> **Empty `allow` means allow-all, not deny-all.** An explicit `allow: []`
> adds no restriction at that layer. Other deny lists still apply, and hidden
> sub-agents keep their built-in denies. Visible spawned sessions do not get
> those built-in denies. If you mean "no tools", use `deny: ["*"]`. One
> exception: under `tools.subagents.tools`, `allow: []` merges with
> `alsoAllow`, so `{ allow: [], alsoAllow: ["read"] }` resolves to
> `allow: ["read"]`. In every other tool-policy scope, `alsoAllow` beside
> `allow: []` stays permissive.
>
> `openclaw doctor` notes that shape when `allow: []` has no `deny` or
> `profile`. It checks `tools` (including `byProvider`, `toolsBySender`,
> `subagents.tools`, and `sandbox.tools`), the same fields on each agent, and
> channel group, room, and direct `tools` / `toolsBySender` policies. The
> sub-agent `alsoAllow` merge is the one case that stays quiet. Removing a
> sandbox `allow: []` restores the inherited global sandbox allow list, or the
> built-in default when none is configured. A global
> `tools.sandbox.tools.allow: []` is a configured list, so removing only the
> agent value still inherits that empty list and stays allow-all. An explicit
> `[]` is allow-all at that layer, not the built-in default. Elsewhere,
> removing the empty list leaves allow-all. Config validation does not warn,
> and runtime behavior is unchanged.

For example, `tools.profile: "coding"` includes
`web_search`/`web_fetch` but not the `browser` tool. To let
coding-profile sub-agents use browser automation, add browser at the
profile stage:

```json5
{
  tools: {
    profile: "coding",
    alsoAllow: ["browser"],
  },
}
```

Use per-agent `agents.entries.*.tools.alsoAllow: ["browser"]` when only one
agent should get browser automation.
