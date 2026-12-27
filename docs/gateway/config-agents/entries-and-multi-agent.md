---
summary: "agents.entries overrides, multiAgent bindings, binding match fields, and access profiles"
read_when:
  - Overriding defaults for one agent
  - Routing a channel or account to a specific agent
  - Writing per-agent tool and sandbox access profiles
title: "Configuration — per-agent entries and multi-agent routing"
---

Settings for one agent under `agents.entries`, and the `bindings` that decide which agent answers a message.

<a id="agentsentries-per-agent-overrides" />

## `agents.entries` (per-agent overrides)

Each key under `agents.entries` is a stable agent id. Settings here override `agents.defaults` for that agent.

Chat clients can use an agent's [voice override](/tools/tts#per-agent-voice-overrides) by passing the chat's `sessionKey` to `tts.speak`.

```json5
{
  agents: {
    entries: {
      main: {
        name: "Main Agent",
        workspace: "~/.openclaw/workspace",
        agentDir: "~/.openclaw/agents/main/agent",
        model: "anthropic/claude-opus-4-6", // or { primary, fallbacks }
        utilityModel: "openai/gpt-5.4-mini",
        thinkingDefault: "high", // per-agent thinking level override
        reasoningDefault: "on", // per-agent reasoning visibility override
        fastModeDefault: false, // per-agent fast mode override
        params: { cacheRetention: "none" }, // overrides matching defaults.models params by key
        tts: {
          providers: {
            elevenlabs: { speakerVoiceId: "EXAVITQu4vr4xnSDxMaL" },
          },
        },
        skills: ["docs-search"], // replaces agents.defaults.skills when set
        identity: {
          name: "Samantha",
          theme: "helpful sloth",
          emoji: "🦥",
          avatar: "avatars/samantha.png",
        },
        groupChat: { mentionPatterns: ["@openclaw"] },
        sandbox: { mode: "off" },
        runtime: {
          type: "acp",
          acp: {
            agent: "codex",
            backend: "acpx",
            mode: "persistent", // persistent | oneshot
            cwd: "/workspace/openclaw",
          },
        },
        subagents: { allowAgents: ["*"] },
        tools: {
          profile: "coding",
          allow: ["browser"],
          deny: ["canvas"],
          elevated: { enabled: true },
        },
      },
    },
  },
}
```

### Model and output settings

| Key                | Values                                                                         | Notes                                                                                                                                                             |
| ------------------ | ------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`            | `"provider/model"` or `{ primary, fallbacks }`                                 | Without `fallbacks`, this agent has no fallback model. Cron jobs that override only `primary` still inherit the default fallbacks unless you set `fallbacks: []`. |
| `utilityModel`     | Same forms, or `""`                                                            | Model for short tasks such as titles. Inherits the default. See [utility model](/gateway/config-agents/models#utility-model).                                     |
| `models`           | Map of `provider/model` to settings                                            | Per-model `params`, `agentRuntime`, and `codeMode` (`true` or `false`). `codeMode` here wins over all other Code Mode settings. It does not affect Codex.         |
| `params`           | Object                                                                         | Request settings for all of this agent's models, such as `temperature`, `maxTokens`, or `cacheRetention`. Wins over per-model `params`.                           |
| `thinkingDefault`  | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `adaptive`, `max`, `ultra` | Wins over model `params.thinking`. The model decides which levels work. See [thinking resolution order](/tools/thinking#resolution-order).                        |
| `reasoningDefault` | `on`, `off`, `stream`                                                          | Reasoning visibility.                                                                                                                                             |
| `fastModeDefault`  | `"auto"`, `"ultrafast"`, `true`, `false`                                       | Fast mode.                                                                                                                                                        |
| `verboseDefault`   | `"off"`, `"on"`, `"full"`                                                      | Verbose level.                                                                                                                                                    |
| `tts`              | Object                                                                         | Merged over global `tts`. Set only what differs, such as the voice. See [per-agent voice](/tools/tts#per-agent-voice-overrides).                                  |

A message or session setting wins over the agent's thinking, reasoning, fast mode, and verbose defaults.
For hidden native sub-agents, see [how spawning sets the session level](#sub-agents-and-other-agents).

### Identity, workspace, and skills

| Key               | Notes                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cwd`             | Working directory for replies, separate from `workspace`. See [Working directory](/gateway/config-agents/workspace-and-bootstrap#agents.defaults.cwd). |
| `skills`          | Skills this agent may use. Replaces `agents.defaults.skills`; it does not merge. `[]` means no skills.                                                 |
| `description`     | One-line summary. `agents_list` shows up to 180 characters of it to anyone who can list the agent, so keep private information out.                    |
| `identity`        | `emoji` sets the default `ackReaction`. `name` and `emoji` set the default `mentionPatterns`.                                                          |
| `identity.avatar` | Workspace-relative path (up to 2 MB), `http(s)` URL, or `data:` URI.                                                                                   |
| `runtime`         | Use `type: "acp"` with `runtime.acp` (`agent`, `backend`, `mode`, `cwd`) when the agent should default to ACP sessions.                                |

In chat, the agent's name is `identity.name`, then the name in the workspace `IDENTITY.md`, then `name`, then `Assistant`.

The `default` key is retired. With several agents, use a binding, an `agentId` setting, or `--agent`.

### Sub-agents and other agents

| Key                             | Default         | Effect                                                                                                                                                                                                                                        |
| ------------------------------- | --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subagents.allowAgents`         | Same agent only | Agent ids that `sessions_spawn` may target. `["*"]` allows any configured agent. Include the agent's own id if it should target itself by name.                                                                                               |
| `subagents.requireAgentId`      | `false`         | Block `sessions_spawn` calls without an `agentId`.                                                                                                                                                                                            |
| `subagents.maxConcurrent`       | `8`             | Sub-agents one session can run at the same time. Codex sub-agents have their own limits.                                                                                                                                                      |
| `subagents.maxChildrenPerAgent` | `5`             | Active children one session can have.                                                                                                                                                                                                         |
| `subagents.maxSpawnDepth`       | `5`             | Nesting depth, `1` to `5`. With `1`, children cannot spawn more.                                                                                                                                                                              |
| `subagents.archiveAfterMinutes` | `60`            | [When finished sub-agent runs are archived](/tools/subagents/thread-bound-sessions#auto-archive).                                                                                                                                             |
| `tools.agentToAgent.send`       | Global policy   | Agent ids or `*` patterns this agent may message with `sessions_send`. `[]` denies messages to other agents. It never grants history access. See [send-only access](/gateway/config-tools/sessions-and-subagents#per-agent-send-only-access). |

- A sandboxed session cannot spawn an agent that would run without a sandbox.
- If you delete an agent, run `openclaw doctor --fix` to remove it from `allowAgents`.

For hidden native sub-agents, `sessions_spawn` takes the first available thinking level in this order.

1. The call's `thinking` argument.
2. The requesting agent's `subagents.thinking`.
3. The target agent's `subagents.thinking`.
4. `agents.defaults.subagents.thinking`.
5. The caller's selected or configured thinking level.

Even without a `/think` command, the caller can supply a level through
`agents.entries.<id>.thinkingDefault`, the current model's `params.thinking`
(on the caller or under `agents.defaults.models`), or `agents.defaults.thinkingDefault`,
in that order. An automatic model default alone does not carry over.

The selected level becomes a session override. For example, a caller using `/think high`
can spawn a child at `high` even when the target's `thinkingDefault` is `off`.
Pass `thinking: "off"` for that spawn, or set `subagents.thinking: "off"`
on the target if the requester has no `subagents.thinking` setting.

With `visible: true`, pass `thinking` explicitly to set the new session's level.
The caller's level and `subagents.thinking` do not carry over.

### Remembered native runtime permission

`nativeRuntimeConsent` is a list of harness ids, such as `["muse"]`, saved during setup. When an administrator selects one of these harnesses, the chat switches to **Full access** with the optional sandbox off.

- It applies to this agent only. There is no shared default.
- People without administrator access, and agents, cannot use it to raise a chat's permissions.
- A required sandbox or workspace limit still blocks the harness.
- To revoke it, remove the id, or use **Remembered native runtime permissions** in Settings. Chats that rely on it are blocked from their next run.

## Chat welcome

Set optional `description` and `recommendedPrompts` on an agent entry to
customize the Control UI's new-chat welcome screen:

```json5
{
  agents: {
    entries: {
      briefing: {
        description: "Follows your repositories and briefs you on meaningful changes, proposals, and decisions.",
        recommendedPrompts: [
          "Set up a repository",
          "Brief me on recent changes",
          "Show my tracked projects",
        ],
      },
    },
  },
}
```

Clicking a prompt sends its text as your message. Use at most three prompts of up to 128 characters each. Without custom prompts, the default suggestions appear. If there are recent chats, the screen shows those instead.

[Templates](/cli/templates#welcome-description-and-conversation-starters) can set the same fields under `agent` in `CLAW.md`.

## Multi-agent routing

Run multiple isolated agents inside one Gateway. See [Multi-Agent](/concepts/multi-agent).

```json5
{
  agents: {
    ownership: "explicit",
    defaults: { systemAgent: { agentId: "home" } },
    entries: {
      home: { workspace: "~/.openclaw/workspace-home" },
      work: { workspace: "~/.openclaw/workspace-work" },
    },
  },
  bindings: [
    { agentId: "home", match: { channel: "whatsapp", accountId: "personal" } },
    { agentId: "work", match: { channel: "whatsapp", accountId: "biz" } },
  ],
  talk: { agentId: "home" },
}
```

### Binding match fields

| Field                            | Required | Meaning                                                           |
| -------------------------------- | -------- | ----------------------------------------------------------------- |
| `type`                           | No       | `route` (default), or `acp` for persistent ACP conversations.     |
| `match.channel`                  | Yes      | Channel id.                                                       |
| `match.accountId`                | No       | `*` matches any account. Omit for the default account.            |
| `match.peer`                     | No       | `{ kind: direct\|group\|channel, id }`                            |
| `match.guildId` / `match.teamId` | No       | Channel-specific.                                                 |
| `session`                        | No       | `{ dmScope, groupScope }` for matched peers. Route bindings only. |
| `acp`                            | No       | `{ mode, label, cwd, backend }`. ACP bindings only.               |

**Fixed match order:**

1. `match.peer`
2. `match.guildId`
3. `match.teamId`
4. `match.accountId` (exact, no peer/guild/team)
5. `match.accountId: "*"` (channel-wide)
6. The only agent, if exactly one is configured. With several agents, an unmatched message is rejected.

Within each tier, the first matching `bindings` entry wins.

`type: "acp"` entries ignore this order. They match the exact channel, account, and `match.peer.id`.

### Per-agent access profiles

<Accordion title="Full access (no sandbox)">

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

</Accordion>

<Accordion title="Read-only tools + workspace">

```json5
{
  agents: {
    entries: {
      family: {
        workspace: "~/.openclaw/workspace-family",
        sandbox: { mode: "all", scope: "agent", workspaceAccess: "ro" },
        tools: {
          allow: [
            "read",
            "sessions_list",
            "sessions_history",
            "sessions_send",
            "sessions_spawn",
            "session_status",
          ],
          deny: ["write", "edit", "apply_patch", "exec", "process", "browser"],
        },
      },
    },
  },
}
```

</Accordion>

<Accordion title="No filesystem access (messaging only)">

```json5
{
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
            "whatsapp",
            "telegram",
            "slack",
            "discord",
          ],
          deny: [
            "read",
            "write",
            "edit",
            "apply_patch",
            "exec",
            "process",
            "browser",
            "canvas",
            "nodes",
            "cron",
            "gateway",
            "image",
          ],
        },
      },
    },
  },
}
```

</Accordion>

See [Multi-Agent Sandbox & Tools](/tools/multi-agent-sandbox-tools) for precedence details.

## Related

- [Multi-agent](/concepts/multi-agent)
- [Agent bindings](/concepts/agent-bindings)
- [Configuration — agents](/gateway/config-agents)
