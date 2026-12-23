---
summary: "Where the Gateway keeps session rows and transcripts, and the on-disk paths per agent"
read_when:
  - "Debugging which store or transcript file a Gateway is actually using"
  - "Locating an agent session database or legacy artifacts on the Gateway host"
title: "Session state on disk"
---

## Two persistence layers

Each agent has one SQLite database on the Gateway host. It holds:

1. **Session rows**: one entry per `sessionKey` with the current session id, last activity, toggles, and token counters.
2. **Transcript events**: the conversation, tool calls, and compaction summaries. The Gateway rebuilds model context from them.

The fields and event types are in [Session keys, ids, and transcript events](/reference/session-management-compaction/schema).

If a chat is refused because its session is ambiguous, two stored keys, such as `global` and `agent:main:global`, name the same session. Choose another session. OpenClaw does not merge or rename them.

## On-disk locations

| Data                                       | Path                                                       |
| ------------------------------------------ | ---------------------------------------------------------- |
| Session rows and transcripts               | `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite` |
| Transcript archives and legacy transcripts | `~/.openclaw/agents/<agentId>/sessions/`                   |
| Legacy session rows, for migration only    | `~/.openclaw/agents/<agentId>/sessions/sessions.json`      |

## Migrate legacy session files

The Gateway does not import an older `sessions.json` when it starts. Stop the Gateway, back up its state, and run:

```bash
openclaw doctor --fix
openclaw doctor --session-sqlite inspect --session-sqlite-all-agents
```

The first command imports legacy rows and transcripts into SQLite. The second checks the result. Follow the [Doctor migration sequence](/cli/doctor#session-sqlite-migration) to validate it or to recover from a failed migration.
