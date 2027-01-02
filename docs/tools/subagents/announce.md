---
summary: "How a sub-agent reports its result back, what the parent sees, and why sessions_history is preferred"
title: "Sub-agent announce"
read_when:
  - You are debugging a missing or duplicated completion
  - You need the fields in the announce context block
  - You are reading a child transcript from inside an agent turn
---

## Announce

When a sub-agent finishes, OpenClaw hands its final answer to the agent that
started it (the requester). The requester reviews it and decides what to tell
you.

- A nested sub-agent reports to its direct parent. If that parent is gone, the result goes to the parent's own requester when available.
- If the requester is busy, the result waits until it can be accepted. You do not need to send another message.
- Each result is delivered once.
- The requester may stay silent (`NO_REPLY`) when there is nothing worth telling you. That is not a failure.
- Results are routed to the chat the requester's turn came from.
- If the chat was reset or compacted, results go to its current session. A deleted chat drops them. A full reset also cancels unfinished children. See [Reset a conversation](/tools/subagents/nesting#reset-a-conversation).
- Runs spawned with `expectsCompletionMessage: false` report nothing.
- If you write in a finished sub-agent's own chat, the answer stays there. The requester gets it only if it messages that sub-agent while the turn is still running.
- Finished results survive a Gateway restart and are delivered afterwards.

A child that ends without a visible answer reaches the requester as `(no output)`.
Children should return a meaningful result or say exactly what blocks them.

After `sessions_yield`, each finished child wakes the parent. The wake names the
siblings still working, so the parent can act on ready results or yield again.
If the parent already read several results while it was busy, they share one
wake after its current turn, also after a Gateway restart. If such a wake is
already queued, results read after that share the next one. That turn answers
only the requests its results were for. If a covered child's record was already
deleted, the parent is asked to continue any unfinished work instead. A result
gets its own wake if the parent has not read it yet, if its answer belongs in a
different conversation, if another session is waiting for that answer, or if the
newer results still wait for another child.
Results only share a wake if the same person started them with the same access.
If OpenClaw cannot tell, each one gets its own wake.

A completion report does not carry the original person's permissions. When the
completion turn can only use a restricted `message` tool, it can send the result,
including photos and files, to the original conversation but nowhere else.
If OpenClaw retained the original Telegram requester, the completion can also
react to a message Telegram previously observed in the same account, chat, and
forum topic. This does not grant permission to edit or delete messages. See
[message tool access](/tools#configure-access-and-approvals).

### Child status in requester history

If the completion turn cannot run, OpenClaw adds the child's end state to the
requester's history instead. The parent reads it on its next turn and decides
what to do.

| Status                                                     | Meaning and next step                                                                                                                          |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `completed`                                                | Includes the result, up to 8,000 characters per child and 32,000 per entry. If it was cut, ask a kept child for the rest with `sessions_send`. |
| `failed`, `timed out`, or `interrupted by Gateway restart` | Resume the child with `sessions_send`, or start a new one.                                                                                     |
| `killed`                                                   | The child was stopped.                                                                                                                         |
| `waiting for instructions`                                 | The child is paused. Answer it with `sessions_send`.                                                                                           |

The Control UI shows the child's name and end state, such as "Fix the parser
failed." Repeated updates share one row with a count. A paused child shows "A task
needs your input." If a completion turn fails before it starts, you get a failure
notice in the requester's channel. In a direct message you may get the child's
result as text instead.

### Private parent completion

Set `completionTarget: "parent"` on `sessions_spawn` to return the result in a
private turn of the original session. The parent reviews it and continues its
work. OpenClaw does not send the child result, the parent's final reply, or
generated media to a channel. The parent can still send a message with its own
permitted tools.

Once the result is settled, the `subagents` tool and later parent turns show
`consumed_privately` if OpenClaw knows that the parent turn sent nothing. Any
other settled result shows `delivered`, which does not prove that something was
sent. Examples are a turn that used the `message` tool or may have used it
inside another tool, a result saved only to the parent's history, and a turn
whose outcome was lost to Stop or a Gateway restart. A result that is not
settled keeps its own status, such as `pending` or `discarded`.

The parent's final reply in a private turn stays on record, but OpenClaw leaves it
out of the history it builds for later turns. They see the child result and the
parent's tool calls. Runtimes that resume their own conversation, such as Codex,
Claude CLI, and Copilot, can still remember that reply.
Anything you need to read or answer must be sent as a message.

If the parent called `sessions_yield` to wait, it answers under its normal reply
rules when the children settle. With `visibleReplies: "message_tool"` it must use
the `message` tool to reply.

This option works only for hidden, native, one-shot runs. It cannot be combined
with ACP, `collect: true`, `visible: true`, `thread: true`, `mode: "session"`, or
`expectsCompletionMessage: false`.

Do cleanup that needs a person's permission in the original turn, not in the
completion turn. For context-only updates, use `sessions_send` with
`mode: "notify"`.

<Warning>
Do not downgrade OpenClaw while private results are pending. Older builds may
discard them.
</Warning>

### Announce context

The requester receives each result as an internal event block:

| Field          | Source                                                                                             |
| -------------- | -------------------------------------------------------------------------------------------------- |
| Source         | `subagent` or `cron`                                                                               |
| Session ids    | Child session key and id                                                                           |
| Type           | Announce type and task label                                                                       |
| Status         | Runtime outcome (`ok`, `error`, `timeout`, or `unknown`), not inferred from the model's text       |
| Result content | The child's complete final answer for that run. Failed runs report the diagnostic, not reply text. |
| Follow-up      | Instruction to review the result, continue unfinished work, and report the outcome                 |

Tool output is never included as a result. All results in one block share 160,000
characters. A larger answer keeps its beginning and a marker that points to
`sessions_history` with the child session key.

After cleanup removes a child session, the **Tasks** inspector can still show its
transcript to people with independent session access, such as Gateway
administrators.

### Stats line

Announce blocks end with a stats line, except for private parent completions:

- Runtime, such as `runtime 5m12s`
- Token usage (input/output/total), or `tokens unknown`
- Estimated cost when `models.providers.*.models[].cost` is configured
- `sessionKey`, `sessionId`, and transcript path

### Commands left behind

When a hidden sub-agent finishes a task, OpenClaw stops its
[background commands](/gateway/background-process). Visible sessions, sessions
bound to a conversation, and other tasks in the same chat keep theirs.

The completion lists up to five stopped commands and up to five unread results
under `Commands left behind`. If a command may still be running, check with
`process list`.

### Why prefer `sessions_history`

Use `sessions_history` to read a child's transcript from an agent turn. It
returns structured history with bounded output:

- Text blocks are cut at 4,000 characters. Thinking signatures and inline image data are dropped.
- Returned messages are capped at 80 KB. An oversized row becomes `[sessions_history omitted: message too large]`.
- Use `nextOffset` to page back through older messages.

It does **not** mask secrets, so credentials in the text stay readable. It can
also contain raw reasoning tags and tool-call XML. For the full transcript, read
the file on disk. See
[Session tools](/concepts/session-tool#listing-and-reading-sessions).
