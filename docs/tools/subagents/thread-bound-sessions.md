---
summary: "Bind a sub-agent to a channel thread, and the allowlist, discovery, and auto-archive rules"
title: "Thread-bound sub-agent sessions"
read_when:
  - You want a sub-agent to answer in its own channel thread
  - You need the per-agent spawn allowlist or agents_list discovery rules
  - You need to know when a sub-agent session is archived
---

## Thread-bound sessions

A sub-agent can get its own new thread in your channel. Messages you send in that
thread go to the same sub-agent session. The conversation you started it from
stays with your agent.

### Thread supporting channels

**Discord** and **Matrix** support `sessions_spawn` with `thread: true`. Other
channels, such as Telegram, iMessage, Feishu, and LINE, reject it. There, spawn
with `mode: "run"` and the result comes back to the conversation.

Turn threads on or off, and set timeouts, with the channel's `threadBindings`
keys, including `spawnSessions`.

To hand the current conversation to an ACP session, use `/acp spawn --bind here`.

### Quick flow

<Steps>
  <Step title="Spawn">
    `sessions_spawn` with `thread: true` (and optionally `mode: "session"`).
  </Step>
  <Step title="Bind">
    OpenClaw opens a new thread in the channel and binds it to that session.
  </Step>
  <Step title="Route follow-ups">
    Replies in that thread go to the bound session.
  </Step>
  <Step title="Inspect timeouts">
    Use `/session idle` for the inactivity expiry and `/session max-age` for the hard cap.
  </Step>
  <Step title="Detach">
    Use `/session unbind` to detach without closing the agent session.
  </Step>
</Steps>

### Manual controls

| Command            | Effect                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------- |
| `/session unbind`  | Remove the current conversation binding without closing the agent session                 |
| `/agents`          | List active runs and binding state (`binding:<id>`, `unbound`, or `bindings unavailable`) |
| `/session idle`    | Inspect/update inactivity expiry for the current binding                                  |
| `/session max-age` | Inspect/update the maximum age of the current binding                                     |

### Config switches

Global defaults are `session.threadBindings.enabled`,
`session.threadBindings.idleHours`, and `session.threadBindings.maxAgeHours`.
Channel overrides differ by channel. See
[Configuration reference](/gateway/configuration-reference).

### Allowlist

<ParamField path="agents.entries.*.subagents.allowAgents" type="string[]">
  Configured agent ids that the requester can target with `agentId`. `["*"]` allows any configured agent. Default: only the requester. If you set a list and the requester should still spawn itself with `agentId`, include its own id.
</ParamField>
<ParamField path="agents.defaults.subagents.allowAgents" type="string[]">
  Default allowlist for agents that do not set their own `subagents.allowAgents`.
</ParamField>
<ParamField path="agents.defaults.subagents.requireAgentId" type="boolean" default="false">
  Block `sessions_spawn` calls that omit `agentId`. Per-agent override: `agents.entries.*.subagents.requireAgentId`.
</ParamField>
<ParamField path="agents.defaults.subagents.announceTimeoutMs" type="number" default="120000">
  Time limit in milliseconds for each attempt to send generated media to a chat. It does not limit sub-agent results, which are saved at once. The requester's own [runtime timeout](/concepts/agent-loop#timeouts) applies to the turn that reads them.
</ParamField>

If the requester session is sandboxed, `sessions_spawn` rejects targets that would
run unsandboxed.

### Discovery

`agents_list` shows which agent ids `sessions_spawn` may target, with each agent's
name, description, model, and runtime. Descriptions are sent to the model and cut
to 180 characters. Do not put secrets or tenant-sensitive information in them.

If you delete an agent but leave its id in `allowAgents`, spawns to it are
rejected. Run `openclaw doctor --fix` to clean up stale entries, or add a minimal
`agents.entries.*` entry to keep the target.

### Auto-archive

| Session                                         | When it is removed                                                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cleanup: "keep"` (default) or a persistent one | No auto-archive deadline. Normal [session maintenance](/concepts/session#session-maintenance) applies.                                                |
| `cleanup: "delete"`                             | Usually right after the result is delivered. The transcript is archived. If Stop left the result out of the parent chat, after `archiveAfterMinutes`. |
| Swarm collector results                         | After `agents.defaults.subagents.archiveAfterMinutes`, once every member of the group is ready.                                                       |

`agents.defaults.subagents.archiveAfterMinutes` defaults to `60`. It is also the
fallback deadline for `cleanup: "delete"` runs. `0` turns the deadline off but not
the immediate cleanup.

A run timeout stops the run; it does not archive the session. Browser tabs that
the run opened are closed when it finishes, even if the session is kept.
