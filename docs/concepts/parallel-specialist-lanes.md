---
summary: "Run parallel specialist agents without clogging shared model and tool capacity"
title: "Parallel specialist lanes"
sidebarTitle: "Specialist lanes"
read_when:
  - You route group chats to dedicated agents
  - You want parallel work without one long task blocking every chat
  - You are designing a multi-agent operations setup
status: active
---

Send different chats or rooms to different agents, so that one long task does not block every chat.

<a id="first-principles" />

## What slows agents down

More agents help only when they do not wait for the same thing:

- **One run per session.** Messages to one session wait for each other.
- **Provider limits.** All chats share them.
- **Tools.** Shell, browser, and network work can take longer than the model.
- **Long conversations.** They make every later turn slower.
- **Duplicate work.** Two agents on the same job waste capacity.

The [command queue](/concepts/queue) already limits how much runs at once. You decide which agent does which work, and what runs in the background.

## Recommended rollout

For a ready-made start, run `openclaw agents team create`. It makes a coordinator, researcher, writer, and reviewer. See [Team preset](/concepts/multi-agent#team-preset).

### Phase 1: lane contracts + background heavy work

Give every lane a written contract in its [agent workspace](/concepts/agent-workspace)
`AGENTS.md`, which is loaded into the system prompt at the start of every session:

- **Purpose**: the work this lane owns.
- **Non-goals**: work it should hand off instead of attempting.
- **Chat budget**: quick answers stay in chat; long tasks acknowledge briefly,
  then run in a background sub-agent or task.
- **Handoff rule**: when another lane owns the work, say where it should go and
  provide a compact handoff summary.
- **Tool-risk rule**: prefer the smallest tool surface that can do the job.

This step is the cheapest and fixes most delays.

### Phase 2: priority and concurrency controls

Tune queue and model capacity around the business value of each lane:

```json5
{
  agents: {
    defaults: {
      maxConcurrent: 4,
      subagents: { maxConcurrent: 8, delegationMode: "prefer" },
    },
  },
  messages: {
    queue: {
      mode: "collect",
      cap: 20,
      drop: "summarize",
    },
  },
}
```

`maxConcurrent` limits the main runs across the Gateway. `subagents.maxConcurrent` limits the children of each session. See [sub-agent delegation](/tools/subagents/tool-reference) for `delegationMode`, and [command queue](/concepts/queue) for `mode`, `cap`, and `drop`.

Give personal chats and production work priority. Move research, drafts, and batch coding to background tasks when the system is busy.

### Phase 3: coordinator / traffic controller

When several lanes are active, add an agent that:

- Tracks tasks and who has them.
- Finds duplicate requests across groups.
- Passes handoff summaries between lanes.
- Tells you only about blockers, results, and decisions you must make.

Write the lane contracts first. A coordinator cannot help without them.

## Minimal lane contract template

Save this in the lane agent's workspace `AGENTS.md`:

```md
# Lane contract

## Owns

- <job this lane is responsible for>

## Does not own

- <work to hand off>

## Chat budget

- Answer quick questions directly.
- For multi-step, slow, or tool-heavy work: acknowledge briefly, spawn/background
  the work, then return the result when complete.

## Handoff

If another lane owns the request, reply with:

- target lane
- objective
- relevant context
- exact next action

## Tool posture

Use the smallest tool surface that can complete the task. Avoid broad shell or
network work unless this lane explicitly owns it.
```

## Related

- [Multi-agent routing](/concepts/multi-agent)
- [Command queue](/concepts/queue)
- [Sub-agents](/tools/subagents)
