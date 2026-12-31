---
summary: "How a sub-agent's result reaches its parent, what the parent sees, and what you see if something goes wrong"
title: "Sub-agent announce"
read_when:
  - You are debugging a missing or duplicated completion
  - You need the fields a parent sees in a result
  - You are reading a child transcript from inside an agent turn
---

## Announce

When a sub-agent finishes, OpenClaw saves its final answer in the chat of the
agent that started it (the requester). A turn of the requester then reads it and
decides what to tell you.

- **Saved first:** a saved result survives a Gateway restart and is read once. You do not need to send another message.
- **Requester busy:** the result waits for the end of the current turn. If it can't be read yet, OpenClaw keeps trying.
- **Nested sub-agents:** each one reports to its direct parent. If the parent's chat was deleted, the result is dropped.
- **Reset:** a full reset cancels unfinished children and drops results that are still waiting. After an automatic reset or a compaction, results go to the current session. See [Reset a conversation](/tools/subagents/nesting#reset-a-conversation).
- **Where the answer goes:** to the chat the requester's turn came from.
- **Nothing to say:** the requester may stay silent (`NO_REPLY`). A child that ends with only `NO_REPLY` does not wake it, unless it is waiting for that child.
- **No report wanted:** runs spawned with `expectsCompletionMessage: false` report nothing.
- **Your own message to a finished sub-agent:** the answer stays in that sub-agent's chat. The requester gets it only if it messages that sub-agent while the turn is still running.

A child that ends without a visible answer reaches the requester as `(no output)`.
Children should return a meaningful result or say exactly what blocks them.

Results that finish close together can share one turn if they are short and the
same person started the children with the same access.

After `sessions_yield`, each finished child wakes the parent. The parent sees which
children are still working, so it can act on ready results or yield again.

### Access and tools

The turn that reads a result runs with the access of the person who started the
child, and with no more tools than the turn that started it. If you tighten a tool
rule meanwhile, the tighter rule applies. If you loosen one, it applies from the next
message.

If that person has lost access, the result is not read. The chat shows that it did
not run because access was revoked.

### If the requester cannot answer

If the requester's turn fails for good, the chat gets a short message instead, such
as: "“Weather check” has finished, but I couldn't write up the result. Ask me for it
and I'll tell you what it found." The result stays in the chat's history, so asking
is enough.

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

For context-only updates, use `sessions_send` with `mode: "notify"`.

<Warning>
Do not downgrade OpenClaw while private results are pending. Older builds may
discard them.
</Warning>

### Announce context

The requester receives each result with these fields:

| Field        | Content                                                                                |
| ------------ | -------------------------------------------------------------------------------------- |
| Session      | Child session key and id                                                               |
| Task         | The child's label, task name, or task                                                  |
| Status       | How the run ended, such as `completed`, `error`, `timeout`, `killed`, or `interrupted` |
| Child result | The child's final answer. Tool output is never included.                               |
| Action       | Instruction to review the result, continue unfinished work, and report the outcome     |

An answer over 160,000 characters is cut. A marker then points to
`sessions_history` with the child session key.

After cleanup removes a child session, the **Tasks** inspector can still show its
transcript to people with independent session access, such as Gateway
administrators.

### Stats line

Results end with a stats line, except for private parent completions:

- Runtime, such as `runtime 5m12s`
- Token usage (input/output/total), or `tokens unknown`
- Estimated cost when `models.providers.*.models[].cost` is configured
- `sessionKey`, `sessionId`, and transcript path

### Commands left behind

When a hidden sub-agent finishes a task, OpenClaw stops its
[background commands](/gateway/background-process). Visible sessions, sessions
bound to a conversation, and other tasks in the same chat keep theirs.

The result lists up to five stopped commands and up to five unread results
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
