---
summary: "Steer an active run without changing queue mode"
read_when:
  - Using /steer or /tell while an agent is already running
  - Comparing /steer, /followup, and /queue modes
  - Deciding whether to steer the current run or an ACP session
title: "Steer"
sidebarTitle: "Steer"
---

`/steer` sends guidance to the agent while it is still working. `/tell` is an
alias.

```text
/steer prefer the smaller patch and keep the tests focused
/tell summarize before making the next tool call
```

## Current session

- `/steer` targets only the current session's active run. It does not reach
  sub-agents.
- It works regardless of the session's `/queue` mode.
- The model sees the guidance at the next point where the runtime accepts input,
  usually between steps.
- If the session is idle, or the run cannot accept steering, the text starts a
  normal turn instead.

In a shared session, steering another person's active turn is on by default when
your access allows it. With
`messages.queue.allowCollaborativeSteering: false`, your message waits as a
separate turn under your own identity instead. Set
`messages.queue.collaborativeSteeringFallback: "reject"` to refuse it and offer
`/followup <message>`. See [Steering scope](/concepts/queue-steering#scope).

`/steer` and `/tell` need a Gateway. In `openclaw chat` or
`openclaw tui --local`, select `/queue steer` and send the guidance as a normal
message.

## One message as a new turn

Use `/followup <message>` when a message should start its own turn instead of
changing work in progress:

```text
/followup review the completed patch and summarize the remaining risks
```

The message waits behind current and queued work, or starts right away when the
session is idle. It does not answer a pending question or change the saved
`/queue` mode. OpenClaw reports whether it was queued, started, or rejected.
`/followup` also works in `openclaw chat` and `openclaw tui --local`.

## Steer vs queue

| Command                              | Use it when                                          |
| ------------------------------------ | ---------------------------------------------------- |
| `/steer <message>`                   | You want to guide the active run right now.          |
| `/followup <message>`                | Only this message should wait for its own turn.      |
| `/queue steer`                       | Future normal messages should steer active runs.     |
| `/queue collect` / `/queue followup` | Future normal messages should wait for a later turn. |
| `/queue interrupt`                   | The newest message should replace the active run.    |

See [Command queue](/concepts/queue) and [Steering queue](/concepts/queue-steering).

## ACP sessions

In a chat whose model is an ACP agent (for example `acp-antigravity/...`),
messages join the running turn when the agent supports steering. Antigravity
1.5.25 and later and agents that advertise ACP steering support it. With other
agents, the message runs as a follow-up turn.

If the model accepts images, you can send one or more images with or without a
caption during the turn. If the model does not accept images, or an image cannot
be read, the whole message waits for the next turn. Channel messages have two
exceptions: if OpenClaw could not read any of the downloaded images, the text
joins the running turn without them, and if the channel could not download some
of the images, the rest of the message joins.

Use `/acp steer` when the target is an ACP harness session:

```text
/acp steer --session agent:main:acp:codex tighten the repro
```

`/acp steer` does not add input to the running turn. It runs the instruction
after that turn finishes. To stop work in progress first, use `/acp cancel`. See
[ACP controls](/tools/acp-agents/controls#acp-controls).

## Related

- [Slash commands](/tools/slash-commands)
- [Command queue](/concepts/queue)
- [Steering queue](/concepts/queue-steering)
- [Sub-agents](/tools/subagents)
- [ACP agents](/tools/acp-agents)
