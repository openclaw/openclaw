---
summary: "Recursive delegation depth, the announce chain, cascade stop, and how sub-agent auth and memory access resolve"
title: "Nested sub-agents and authentication"
read_when:
  - You are building an orchestrator that spawns its own children
  - You need the depth caps and per-agent child limits
  - You need to know which auth profile a sub-agent uses
  - You need to know which memory a child can read
---

## Nested sub-agents

By default, sub-agents can start their own sub-agents down to depth `5`. Child
limits, tool policy, sandboxing, and target-agent allowlists apply at every
depth.

```json5
{
  agents: {
    defaults: {
      subagents: {
        maxSpawnDepth: 2, // stop nesting after depth 2 (default: 5, range 1-5)
        maxChildrenPerAgent: 5, // max active children per agent session (default: 5, range 1-100)
        maxConcurrent: 8, // concurrent child runs per spawning session (default: 8)
        runTimeoutSeconds: 900, // default timeout for sessions_spawn (0 = no timeout)
        announceTimeoutMs: 120000, // gateway announce timeout, excluding accepted queue waits
      },
    },
  },
}
```

### Depth levels

| Depth | Role         | Can spawn?                     |
| ----- | ------------ | ------------------------------ |
| 0     | Main agent   | Always                         |
| 1     | Orchestrator | Yes, unless `maxSpawnDepth: 1` |
| 2-4   | Orchestrator | Yes, by default                |
| 5     | Leaf         | No                             |

### Announce chain

Results flow back one level at a time. A child reports to its direct parent, the
parent combines its children's results and reports upward, and the main agent
replies to the user.

<Note>
Start child work once and wait for completion events. Do not poll
`sessions_list`, `sessions_history`, `/subagents list`, or `exec` sleep commands.
If a result arrives after the final answer was sent, review it and continue any
unfinished work without repeating the earlier update.
</Note>

### Tool policy by depth

- **Below `maxSpawnDepth`:** a sub-agent gets `sessions_spawn`, `subagents`, `sessions_list`, and `sessions_history` so it can manage its own children.
- **At `maxSpawnDepth`:** it gets none of these.
- Changing `maxSpawnDepth` also changes what existing sessions can do.
- A child keeps the per-sender tool policy (`toolsBySender`) of the person who started it, even if that policy changes later. Other current tool restrictions still apply. A new channel message sent to the child uses the current sender policy.

See [Sub-agent tool policy](/tools/subagents/tool-policy) for the full list of
removed tools.

### Per-agent spawn limit

Each session can have at most `maxChildrenPerAgent` active children (default `5`,
range `1–100`). Separately, `maxConcurrent` limits how many of them run at once.
Each nested orchestrator has its own limits.

To run 100 ordinary children at once, set both `maxChildrenPerAgent` and
`maxConcurrent` to `100` under `agents.defaults.subagents`.

### Reset a conversation

A full reset (`/reset` or `sessions.reset`) cancels the session's unfinished
sub-agents. Child transcripts and unrelated sessions are kept. If a child cannot
be cancelled, the reset fails before clearing anything. Inspect the remaining
tasks and retry.

**Interaction with continuation knobs:** when `agents.defaults.continuation.enabled === true`, the per-agent children cap acts as a complementary guard alongside the continuation runaway-safety guards (`maxDelegatesPerTurn`, `maxChainLength`, `costCapTokens`). Token budget (`costCapTokens`) and chain length (`maxChainLength`) remain the primary runaway-safety guards; `maxChildrenPerAgent` provides per-session pressure relief for wide-fanout patterns like large-scale distribution, code-agent fan-out, or batch deployment chains.

### Cascade stop

Stop also stops hidden sub-agents, at every depth. It does not enter a visible
child chat; stop that chat directly.

A Stop on one run cancels only the helpers of that run. `/stop` also cancels
helpers started by earlier turns. See
[Stopping](/tools/subagents/operations#stopping) for the full scope.

## Authentication

A sub-agent uses the credentials of its **agent id**:

- Profiles from that agent's `agentDir` are used first.
- Shared auth profiles are always available as a fallback. No setting isolates an agent from them.
- A child does not inherit the account its parent selected. See [Defaults](/tools/subagents/tool-reference#tool-sessions_spawn).

### Memory audience inheritance

A child can read the memory its parent conversation can read.

- **Different agent:** the child gets only the owner's private memory access, applied to its own agent's memory. This happens only when the owner started it from their direct chat. Children of group, channel, or non-owner conversations get none.
- **Parent removed or recreated:** the child runs without private or conversation memory. The Gateway log warns that its lineage is stale. Start a new child from a current session.
- **Child created by an older OpenClaw version:** the log warns that the session predates memory lineage receipts. Start it again from its parent.

A parent reset does not remove the child's memory access.
