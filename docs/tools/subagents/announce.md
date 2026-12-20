---
summary: "How a sub-agent reports its result back, the announce context block, and why sessions_history is preferred"
title: "Sub-agent announce"
read_when:
  - You are debugging a missing or duplicated completion
  - You need the fields in the announce context block
  - You are reading a child transcript from inside an agent turn
---

## Announce

Sub-agents report back through completion delivery:

- The completed child's result is handed to the requester; the child is not asked to write a separate announcement.
- Runs spawned with `expectsCompletionMessage: false` skip completion delivery.
- Subagents must return a meaningful result or a concrete blocker. An exact child `NO_REPLY` or no output triggers normal missing-answer recovery. A completion without a visible result reaches the requester as `(no output)`.
- Each result is delivered once; duplicates are suppressed.

Delivery depends on requester depth:

- Top-level requester sessions get a follow-up `agent` call. External conversations use `deliver=true`; WebChat stays in-session with `deliver=false`.
- Nested requester subagents get an internal follow-up (`deliver=false`) so the orchestrator can combine child results.
- If a nested requester is gone, OpenClaw falls back to its own requester when available.

Before delivery, OpenClaw waits for the completed child run to settle (for
example a retry after compaction), but not for later work in the child session.
Children spawned with `cleanup: "delete"` wait for the whole child session to go
idle. A completion for a busy requester waits until the requester can accept it,
without another user message; an idle requester gets a fresh turn. A completion
steered into the requester's active run counts as delivered once the steer
commits. While a completion waits, its delivery record shows
`requesterDelivery.state: "waiting"` (with `blockingRunId` when another requester
turn holds the mailbox), then `"consumed"` once the requester commits it.

A requester completion turn writes the child results to the requester transcript
before calling the model, so a result is never delivered twice, even if the turn
fails or its reply does not reach the channel. The turn may end with `NO_REPLY`
or no visible text; that settles the completion without a retry or notice. The
parent decides whether to tell the user.

Routing follows the requester turn's captured origin, including after
`sessions_yield` and for pause notices. A WebChat origin does not inherit an
earlier external destination. For top-level requesters, a bound conversation or
thread route and hook override come first, then missing target fields are filled
from the requester's origin. An override that selects a different chat or topic
does not inherit the previous thread. Only children of the current requester run
are included in its findings.

When a completion turn has only a source-bound `message` grant, it can send the
work's photos and files with `media`, `attachments`, or media directives, under
normal outbound media validation. It cannot change the destination, channel,
account, or thread, or do anything other than `send`. See
[message tool access](/tools#configure-access-and-approvals).

After `sessions_yield`, each finished child in the batch wakes the parent as soon
as it and its descendants settle. The wake names siblings still working, so the
parent can act on ready results or yield again. A non-subagent parent may end
that turn with `NO_REPLY`; a reply whose last line is `NO_REPLY`, or a turn that
ends at an `already_pending` re-yield, is silent as a whole. Remaining results
wake it again.

Results go to the requester chat by its agent and session key. If a new session,
reset, or compaction replaced the chat's session, they go to the current session
as private input. A deleted chat drops them; a full reset also cancels unfinished
children (see [Reset a conversation](/tools/subagents/nesting#reset-a-conversation)).

Completion turns use the requester's live permissions when every result in the
batch shares them, and otherwise the write-only System baseline. Model fallback
does not invalidate them; changes to session identity, tool policy, sandbox, or
execution host reject stale work.

### Child status in requester history

When the completion turn cannot run or does not consume the result (the wake is
refused, aborted, or the delivery path fails), OpenClaw appends the child's end
state to the requester transcript once, as model-visible history, and settles the
delivery. While a requester turn is running, OpenClaw keeps the result owed and
appends the entry after that turn ends, so the entry never lands in the middle of
the turn's history and the prompt cache stays valid. Until the entry lands, a
finished (not paused) child's result also appears in each turn's
`Child results awaiting delivery` prompt context, which shows up to eight results. An owed result survives a Gateway restart. The entry names the child label, session, and run, and its
status:

- `completed`, with the child's result (at most 8,000 characters per child and
  32,000 per entry; a truncated result from a kept child says to ask the child for
  the rest with `sessions_send`);
- `failed: <error>`, `timed out` or `interrupted by Gateway restart`, followed by
  "If you still need this work, resume it with sessions_send or start a new child
  with sessions_spawn.";
- `killed`;
- `waiting for instructions`, for a paused child whose pause notice could not
  reach the parent, followed by its acknowledgment. The child stays paused; answer
  it with `sessions_send`.

The parent reads the entry on its next turn and decides whether to tell the user,
resume the child, start a new one, or ignore it. A deleted requester receives
nothing.

When the Gateway rejects a follow-up before accepting it and marks it safe to
retry, the parent keeps the result pending. OpenClaw honors the requested delay
and backs off after repeated rejections within the delivery window. No one needs
to send a message. A retry does not rerun the child. Stop cancels pending work.
OpenClaw does not repeat an accepted turn or a send that might have succeeded.

If OpenClaw cannot safely retry or the delivery window runs out, the Control UI
shows the affected task names and the reason work stopped, when known. The results
remain saved. **Continue from saved results** resumes the parent’s response without
rerunning the children. Account and usage problems also offer **Open Models**.
A task waiting for a decision shows its actual question. Kept tasks can be opened
with **View task**. Recovery controls disappear when the parent continues; any new
failure uses the conversation’s normal recovery controls.

Continuing requires current write access to the same conversation. It does not
interrupt a running parent or restore cancelled child work. Outside the Control UI,
the parent can still read the saved status on its next turn. The Gateway logs the
underlying error under `Subagent status appended to requester history`.

A completion turn that fails before it starts still gives the user an outcome:
one failure notice in the requester's channel, or, for a direct-message
completion that owes a reply, the child's result as text (also when the model
ends without a usable response). If a text chunk fails partway, already-sent
chunks are not resent.

### Private parent completion

Set `completionTarget: "parent"` on `sessions_spawn` to return the result in a
private turn of the original requester session. The parent reviews the result
and continues unfinished work. OpenClaw does not send the child result, parent
final, or generated media to a channel; the parent can still send a message with
its permitted tools. With no current conversation, the parent records its final
reply in the session.

If the parent called `sessions_yield` while waiting, it resumes when the children
settle and answers under its normal reply rules: with automatic replies its final
text is delivered; with `visibleReplies: "message_tool"` it must use the
`message` tool. Child results stay internal.

This option supports hidden, native, one-shot runs only. It cannot be combined
with ACP, `collect: true`, `visible: true`, `thread: true`, `mode: "session"`, or
`expectsCompletionMessage: false`.

Private results wait until the spawning parent turn finishes, then are released
for private review (or, after `sessions_yield`, to the yielded batch). A removed
parent drops them. In a mixed batch, ordinary siblings keep normal delivery.
Inspecting a child's status before yielding does not consume its result.

A completion report does not transfer the original human's permissions. Keep
authorized cleanup in the original requester turn. Use `sessions_send` with
`mode: "notify"` for context-only updates.

Use a build that supports this option for the whole run; older builds may
discard pending private handoffs after a downgrade.

### Announce context

Announce context is normalized to a stable internal event block:

| Field          | Source                                                                                                   |
| -------------- | -------------------------------------------------------------------------------------------------------- |
| Source         | `subagent` or `cron`                                                                                     |
| Session ids    | Child session key/id                                                                                     |
| Type           | Announce type + task label                                                                               |
| Status         | Derived from runtime outcome (`ok`, `error`, `timeout`, or `unknown`) — **not** inferred from model text |
| Result content | Latest visible assistant text from the child                                                             |
| Follow-up      | Instruction to review the result, continue unfinished work, and report the outcome                       |

The result is the child's complete visible final answer for that run, including
ACP runs. A later turn in the child session does not replace it. A final answer
sent through the message tool stays authoritative even if a later response is
empty. For nested work, only the child's own final answer travels to its parent.
Failed runs report failure status and the recorded diagnostic without replaying
reply text. Tool output is never promoted into result text. A successful child
with an empty reply shows `ok` and `(no output)`.

Result text keeps its exact characters (markup, entities, tabs), so the requester
can quote it; only sequences that would break the prompt data block are escaped.
All findings share a 160,000-character cap. Larger answers keep their beginning
and a truncation marker pointing to `sessions_history` with the child session
key (which itself truncates text fields to 4,000 characters). If even short
blocks do not fit, the remaining children become one summary line with their
count and first session keys.

Finished results survive a Gateway restart and are delivered by startup
recovery. Removing a run from the registry records a `child_delivery_removed`
session-state event (delivered, suspended, or discarded, and the reason), kept
under the normal session-state retention of 30 days and at most 50,000 events.

The Control UI **Tasks** inspector can read a completed run's transcript after
cleanup removes its session. Archived previews of deleted children need session
access that does not depend on the child, such as Gateway administrator access.
An archived record above 8 MiB makes Tasks history unavailable for that session
key; refreshing does not help.

### Stats line

Default announce payloads end with a stats line (private parent completions omit
it):

- Runtime (e.g. `runtime 5m12s`).
- Token usage (input/output/total), or `tokens unknown` if not yet recorded.
- Estimated cost when model pricing is configured (`models.providers.*.models[].cost`).
- `sessionKey`, `sessionId`, and transcript path so the main agent can fetch history via `sessions_history` or inspect the file on disk.

This metadata is for orchestration; rewrite user-facing replies in normal
assistant voice.

### Commands left behind

When a hidden sub-agent finishes a task, including a `sessions_send` follow-up,
OpenClaw stops its [background commands](/gateway/background-process). Other
tasks in the same chat, sessions with a persistent conversation binding, and
visible sessions keep theirs.

The completion reports each command's label, duration, and status, and lists
unread results separately (after a restart, results are shown without the unread
mark). Each list shows at most five commands and counts the rest. If ownership
is uncertain, a command may keep running; check with `process list`. Labels come
from the child's command text, so the section (`Commands left behind`) is marked
as child-derived data.

### Why prefer `sessions_history`

`sessions_history` is the safer orchestration path for reading a child's
transcript from within an agent turn:

- Preserves text, including credentials, without secret masking.
- Truncates long text blocks (4000 chars per block) and drops thinking signatures, reasoning replay payloads, and inline image data.
- Caps returned messages at 80 KB; older rows can be dropped or an oversized row replaced with `[sessions_history omitted: message too large]`.
- Use `nextOffset` when present to page backward through older transcript windows.
- Returns structured history rather than `/subagents log`'s plain chat lines. Reasoning tags, `<relevant-memories>` / `<relevant_memories>` wrappers, and tool-call XML can remain in message text: `sessions_history` does not apply the log command's assistant prose sanitizer. See [Session tools](/concepts/session-tool#listing-and-reading-sessions) for the recall guarantees.
- Raw on-disk transcript inspection is the fallback when you need the full byte-for-byte transcript.
