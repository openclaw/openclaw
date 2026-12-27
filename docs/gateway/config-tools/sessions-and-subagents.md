---
summary: "tools.agentToAgent, tools.sessions visibility, sessions_spawn attachments, and subagent defaults"
read_when:
  - Restricting which agents may reach each other
  - Narrowing which sessions the session tools can see
  - Allowing one agent to message another without reading its history
  - Setting subagent concurrency, timeouts, or attachment limits
title: "Configuration — cross-agent, session, and subagent tools"
---

Which agents can message each other, which sessions they can see, and the defaults for sub-agents.

## `tools.agentToAgent`

```json5
{
  tools: {
    agentToAgent: {
      allow: ["home", "work"],
    },
  },
}
```

| Key       | Default    | Description                                                                                         |
| --------- | ---------- | --------------------------------------------------------------------------------------------------- |
| `enabled` | `true`     | `false` stops agents from listing, reading, or messaging other agents' sessions.                    |
| `allow`   | all agents | Agent ids or `*` patterns. Both the sender and the target must match. Exact ids are case-sensitive. |

Agents can always reach their own sub-agents and ACP children under `tree` or `all` visibility, even with `enabled: false`.

<Warning>
An empty `allow` list allows every agent. When you delete an agent, its id is removed from the list. If that empties the list, all agents can reach each other, so check `allow` afterward.
</Warning>

### Per-agent send-only access

`agents.entries.<agentId>.tools.agentToAgent.send` lets one agent message chosen
agents without reading their history. Keep `tools.sessions.visibility` below `all`,
because `send` does not remove read access. Here, `specialist` can ask `ops` for help:

```json5
{
  tools: {
    agentToAgent: { enabled: true, allow: ["specialist", "ops"] },
    sessions: { visibility: "agent" },
  },
  agents: {
    ownership: "explicit",
    entries: {
      specialist: {
        tools: { agentToAgent: { send: ["ops"] } },
      },
      ops: {
        tools: { agentToAgent: { send: [] } },
      },
    },
  },
}
```

`ops` can reply to `specialist`, but cannot start a conversation with it. The agent
calls `sessions_send` with:

```json
{ "agentId": "ops", "message": "Please check the service status." }
```

| `send` value              | Effect                                                      |
| ------------------------- | ----------------------------------------------------------- |
| Omitted                   | The global `agentToAgent` and `visibility` settings decide. |
| `[]`                      | This agent cannot message other agents.                     |
| Agent ids or `*` patterns | This agent can message only these agents.                   |

- `sessions_send` must also be allowed by the agent's tool policy.
- The global `enabled` and `allow` settings still apply.
- Incognito and sandbox limits still apply. A sandboxed session cannot use `send` to get around them.
- The reply must arrive within `timeoutSeconds`. A later reply is not delivered.
- Changes apply to messages not yet accepted.

<Warning>
The target can still reveal data in its reply or act on a bad request. Limit its tools
and instructions to match. For strong isolation, use separate Gateways. See
[Security trust model](/gateway/security/trust-model).
</Warning>

### Requests from a narrower session

When a session in **Read only**, **Guarded**, or **Workspace** mode messages a session
with more access, the target answers with the sender's limits:

- **Guarded** and **Workspace**: it can edit files in the workspace, and asks before it runs commands.
- **Read only**: it can only read workspace files, search the web, and read memory, sessions, and skills.
- If the target uses an agent plugin, CLI backend, or ACP, every request from a narrower session gets the **Read only** tools. A CLI backend that cannot limit its tools refuses the request. An ACP agent's own native tools follow that agent's settings.

The agent named in [`--dangerously-allow-worker-messages-as-user`](/concepts/session-tool#let-one-agent-start-sessions-as-you)
is exempt. It keeps its own tools when another agent messages it.

The request runs as a separate turn, even with `mode: "steer"`. Other messages wait for
it and then run with their own permissions. With `mode: "notify"`, the target sees the
message on its next turn, without these limits.

Your own messages, messages from sessions with Full access or no mode, messages a session
sends to its own children, and the results those children report back are not affected. See [Permission modes](/gateway/permission-modes) and
[Session tools](/concepts/session-tool).

## `tools.sessions`

Sets which sessions the session tools can reach: `sessions_list`, `sessions_history`,
`sessions_search`, `sessions_send`, and `session_status`.

<Warning>
The default is `all`: an agent can read every session on the Gateway, including those of
other agents and other users. A per-person `session.dmScope` does not change this. Set
`agent`, `tree`, or `self` for less access.
</Warning>

```json5
{
  tools: {
    sessions: {
      // "self" | "tree" | "agent" | "all"
      visibility: "all",
      // Block all thread targets, including follow-ups in the current thread.
      allowThreadTargets: false,
    },
  },
}
```

<a id="visibility-scopes" />

| `visibility` | What the agent can reach                                                                                                                      |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `self`       | The current session.                                                                                                                          |
| `tree`       | The current session and those it started, including sub-agents that run as another agent. From the main session, all of the agent's sessions. |
| `agent`      | All of the agent's sessions, including those with other users.                                                                                |
| `all`        | Every session. `tools.agentToAgent` controls other agents' sessions.                                                                          |

- Omit `allowThreadTargets` to let `sessions_send` queue a follow-up in its own thread or topic without waiting. Set it to `true` to permit other thread targets within the visibility rules. People in the target thread can see replies.
- A sandboxed session reaches only sessions it started, whatever you set here. This comes from `agents.defaults.sandbox.sessionToolsVisibility: "spawned"`, the default.
- Incognito sessions are never included.
- When the setting is not `all`, `sessions_list` says that some sessions may be missing.

## `tools.sessions_spawn`

Controls inline attachment support for `sessions_spawn`.

```json5
{
  tools: {
    sessions_spawn: {
      attachments: {
        enabled: false, // opt-in: set true to allow inline file attachments
        maxTotalBytes: 5242880, // 5 MB total across all files
        maxFiles: 50,
        maxFileBytes: 1048576, // 1 MB per file
        retainOnSessionKeep: false, // keep attachments when cleanup="keep"
      },
    },
  },
}
```

<a id="attachment-notes" />

- Sub-agents get files read-only. In a sandbox, they appear under `/openclaw/attachments/<uuid>/`. `scope: "shared"` sandboxes, and backends that cannot mount files read-only, reject attachments.
- ACP agents accept images only.
- `cleanup: "delete"` always removes the files. `cleanup: "keep"` keeps them only with `retainOnSessionKeep: true`.
- Older versions stored attachments in the child's workspace under `.openclaw/attachments/<uuid>/`. You can delete those.

## `agents.defaults.subagents`

```json5
{
  agents: {
    defaults: {
      subagents: {
        allowAgents: ["research"],
        model: "minimax/MiniMax-M3",
        maxConcurrent: 8,
        runTimeoutSeconds: 900,
        announceTimeoutMs: 120000,
        archiveAfterMinutes: 60,
      },
    },
  },
}
```

| Key                   | Default            | Description                                                                                                                                                                  |
| --------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`               | the caller's model | Model for sub-agents.                                                                                                                                                        |
| `allowAgents`         | same agent only    | Agents that `sessions_spawn` can use. `["*"]` allows all. `openclaw doctor --fix` removes deleted agents.                                                                    |
| `maxConcurrent`       | `8`                | Sub-agents running at once, per session that starts them.                                                                                                                    |
| `maxChildrenPerAgent` | `5`                | Active children per session, from 1 to 100. Also applies to ACP.                                                                                                             |
| `runTimeoutSeconds`   | `0` (none)         | Time limit for a sub-agent.                                                                                                                                                  |
| `announceTimeoutMs`   | `120000`           | Time limit for each attempt to deliver the result.                                                                                                                           |
| `archiveAfterMinutes` | `60`               | How long to keep finished swarm results and one-shot runs with `cleanup: "delete"`. `0` keeps them. See [Auto-archive](/tools/subagents/thread-bound-sessions#auto-archive). |

Set sub-agent tools with `tools.subagents.tools.allow` and `tools.subagents.tools.deny`. Codex sub-agents use Codex's own limits.

## `tools.swarm`

Limits for [Swarm](/tools/swarm), which is on by default:

```json5
{
  tools: {
    swarm: {
      maxConcurrent: 32,
      maxChildrenPerGroup: 50,
      maxTotalPerGroup: 200,
    },
  },
}
```

| Key                   | Default | Description                                                                        |
| --------------------- | ------- | ---------------------------------------------------------------------------------- |
| `maxConcurrent`       | `32`    | Children running at once per group, from 1 to 1,000. Each one uses a model stream. |
| `maxChildrenPerGroup` | `50`    | Live children per group.                                                           |
| `maxTotalPerGroup`    | `200`   | Total children a group can start.                                                  |

See [Swarm configuration](/tools/swarm#enable-swarm) for all settings.
