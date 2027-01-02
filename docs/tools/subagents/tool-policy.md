---
summary: "Tools a sub-agent always loses, and how to narrow or delegate tools with config"
title: "Sub-agent tool policy"
read_when:
  - You need to know which tools a sub-agent always loses
  - You want to allow or deny specific tools for sub-agents
---

## Tool policy

A sub-agent starts with the tool policy of its parent or target agent. OpenClaw
then removes more tools:

| Sub-agent                             | Tools removed                                                                                                                                                         |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hidden, any depth                     | `gateway`, `openclaw`, `agents_list`, `session_status`, `progress_card`, `message`, `sessions_send`, `conversations_list`, `conversations_send`, `conversations_turn` |
| Hidden, any depth, unless granted     | `automations` (alias `cron`). A personal grant lets a child create and edit the requester's own automations.                                                          |
| Hidden, at the configured depth limit | Also `subagents`, `sessions_list`, `sessions_history`, `sessions_search`, and `sessions_spawn`                                                                        |
| Visible (`visible: true`)             | None                                                                                                                                                                  |

You cannot restore these with `allow` or `alsoAllow`.

Other rules that apply:

- Visible sessions still follow `tools.subagents.tools`, sender restrictions, sandbox, channel policies, and spawn limits.
- A child keeps the permissions it had when it was created. After loosening a policy, start a new child.
- A scheduled or event-triggered run passes its Telegram posting limits to its visible children.
- A child can get `github_publish` when only the parent's workspace could not publish. The child's own workspace must qualify, and explicit denies still apply.
- When finished children wake their requester, the requester keeps its usual tool list, but some calls may be refused as not available during a child-completion turn.
- On the Claude CLI backend, native CLI tools are disabled during those completion turns. See [CLI backends](/gateway/cli-backends#sessions).

### Delegate tools to a coding agent

A front-door agent can stay unable to run commands or edit files while handing
that work to a coding agent. Opt in for each target on the requesting agent:

```json5
{
  agents: {
    ownership: "explicit",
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

| Key under `agents.entries.<requester>.subagents` | Default | Effect                                                                                                                                           |
| ------------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `allowAgents`                                    | self    | Which agents the requester can start.                                                                                                            |
| `delegateToolsTo`                                | none    | Agents, by exact ID, that can use tools the requester blocks with its own `tools.deny`.                                                          |
| `delegateToolsWithoutOwnAllowlist`               | `false` | Also lets those agents use tools outside the requester's own `tools.allow`. Without it, a requester with a restrictive `tools.allow` is refused. |

The target must be listed in both `allowAgents` and `delegateToolsTo`.

What still applies:

- Sender, sandbox, runtime, inherited, and worker restrictions still block tools. A restrictive profile or another allowlist can also prevent the handoff.
- The grant covers native `sessions_create` and `sessions_spawn`. It does not cover ACP.
- The handoff must start from a Gateway session. Cloud-worker and CLI-mediated spawns cannot use it.
- The coding agent's own helpers keep the grant but cannot pass it to a third agent.
- Existing children are not upgraded. If a spawn fails because the current turn cannot gain any tool, send a new message and try again.
- Removing the grant or the `allowAgents` entry blocks further use. Actions already started are not rolled back.

### Override via config

```json5
{
  tools: {
    subagents: {
      tools: {
        // deny wins
        deny: ["gateway", "automations"],
        // if allow is set, it becomes allow-only (deny still wins)
        // allow: ["read", "exec", "process"]
      },
    },
  },
}
```

`tools.subagents.tools.allow` can only narrow the tool set. It cannot add back a
tool removed by `tools.profile`. For example, `tools.profile: "coding"` includes
`web_search` and `web_fetch` but not `browser`. To give sub-agents the browser,
add it at the profile stage:

```json5
{
  tools: {
    profile: "coding",
    alsoAllow: ["browser"],
  },
}
```

To give it to one agent only, use `agents.entries.*.tools.alsoAllow: ["browser"]`.
