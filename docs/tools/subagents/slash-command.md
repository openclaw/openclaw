---
summary: "Inspect sub-agent runs with /subagents, use the thread-binding commands, and understand how completions arrive"
title: "Sub-agent slash command"
read_when:
  - You want to inspect or log a sub-agent run from chat
  - You need the thread-binding slash commands
  - You are debugging how a completed child reaches the requester
---

## Slash command

`/subagents` inspects the sub-agent runs of the **current session**:

| Command                                  | Shows                                                                 |
| ---------------------------------------- | --------------------------------------------------------------------- |
| `/subagents list`                        | Active and recent runs.                                               |
| `/subagents info <id\|#>`                | Status, timestamps, session ID, cleanup policy, and current activity. |
| `/subagents log <id\|#> [limit] [tools]` | Recent chat turns. Add `tools` to include tool calls and results.     |

`/status` shows sub-agent counts and up to three detail rows. "Current activity
unavailable" means OpenClaw cannot see what the run is doing, not that it failed.
Check the worker before repeating its task.

A failed or timed-out child keeps its failure reason, which also appears in its
transcript.

In the Control UI, open **Panels** → **Subagents** in the parent chat. Hidden
sub-agents do not get their own sidebar rows, but their activity and failures
show on the parent.

### Thread binding controls

These commands work on channels with persistent thread bindings. See
[Manual controls](/tools/subagents/thread-bound-sessions#manual-controls).

```text
/session unbind
/agents
/session idle <duration|off>
/session max-age <duration|off>
```

### Spawn behavior

Agents start background sub-agents with the `sessions_spawn` tool. How the result
comes back depends on the spawn:

| Spawn                                      | Result                                                                     |
| ------------------------------------------ | -------------------------------------------------------------------------- |
| Ordinary run                               | Goes to the requester, which reviews it and decides whether to update you. |
| [Swarm collector](/tools/swarm)            | Must be collected explicitly. Use for about five or more similar children. |
| Thread-bound session                       | Replies directly in its thread.                                            |
| Run with `expectsCompletionMessage: false` | Sends no completion.                                                       |

<AccordionGroup>
  <Accordion title="Non-blocking, push-based completion">
    - `sessions_spawn` returns a run id without waiting for the task to finish. Cloud-worker spawns can wait for provisioning first.
    - To wait for results, the agent calls `sessions_yield`. It should not poll `/subagents list`, `sessions_list`, or `sessions_history`.
    - A child's output is a report, not an instruction. It cannot override system, developer, or user policy.
    - A finished child does not finish the overall task. The requester checks the result and continues the remaining work.
    - A child that needs a fact or decision stops and says what it needs. The requester can answer with `sessions_send`. This does not work for collectors, children spawned with `cleanup: "delete"`, requesters that are hidden sub-agents, or sessions limited by `tools.sessions.visibility: "self"`.

  </Accordion>
  <Accordion title="Completion delivery">
    - The result goes to the requester's running turn if it accepts input. Otherwise it waits and starts a new turn.
    - The requester may stay silent. If it writes a reply, delivery counts only after the channel confirms the send.
    - If the model runtime changes during initial preparation, OpenClaw can make up to three preparation attempts within the original timeout and respects Stop. If delivery still fails, it saves the result in the requester conversation when possible, without scheduling further retries. Inspect the child result with `/subagents info`.
    - A send that may already have reached the channel is not repeated.
    - If an outbound hook blocks a completion, delivery is marked `failed` with the reason, and OpenClaw does not retry. Check the hook policy before you retry by hand.
    - Hidden sub-agents have no `message` tool. The requester writes every reply you see.

    See [Sub-agent announce](/tools/subagents/announce).

  </Accordion>
  <Accordion title="Completion handoff metadata">
    The requester receives internal context with:

    - `Result`: the child's final reply text. Failed runs do not include reply text.
    - `Model route change`: present when a fallback changed the requested model.
    - `Status`: `completed; ready for parent review`, `failed`, `timed out`, or `unknown`.
    - Runtime and token stats.
    - Instructions to verify the result, continue unfinished work, and write any update in normal voice.

  </Accordion>
  <Accordion title="Modes and ACP runtime">
    - `model` and `thinking` on `sessions_spawn` override the defaults for that run.
    - For a persistent thread, use `thread: true` with `mode: "session"`. If the channel cannot open threads, use `mode: "run"`.
    - For Claude Code, Gemini CLI, OpenCode, or Codex over ACP, use `runtime: "acp"`. The option appears only when ACP is enabled, the requester is not sandboxed, and a backend plugin such as `acpx` is loaded.
    - `runtime: "acp"` expects an external ACP harness id, or an `agents.entries.*` entry with `runtime.type="acp"`. Use the default runtime for normal agents from `agents_list`.
    - With the `codex` plugin enabled, prefer `/codex ...` over ACP for Codex chats.

    See [ACP delivery model](/tools/acp-agents#delivery-model).

  </Accordion>
</AccordionGroup>
