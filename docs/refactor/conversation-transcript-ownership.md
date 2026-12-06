---
summary: "Single ownership of transcript entries: every visible message is in its chat's model history once"
read_when:
  - Changing where automation results, message-tool sends, or alerts are written into session transcripts
  - Adding a new path that posts messages into a chat
  - Reviewing cron session targets or delivery routing
title: "Conversation transcript ownership"
---

# Conversation transcript ownership

**Partly implemented.** A chat's model-visible transcript is the log of what that
chat showed. One owner writes that log for every outbound message. Scheduled jobs
either run inside a chat or run in the background; they never do both. Steps 1
and 2 are implemented; the job-mode migration remains.

## Problem

Users reply to messages they can see. Before #168996, many messages that a chat
showed were not in that chat's model history, and some entries in model history
were never shown:

- Cron results that went to another chat reached the recipient only as a
  transcript-only mirror or a `System:` awareness note. Cron results that went to
  the creating chat used a separate canonical writer.
- Messages that a job sends with the `message` tool are stored in the receiving
  chat as transcript-only mirrors. Provider replay skips them
  ([#168683](https://github.com/openclaw/openclaw/issues/168683)).
- Failure alerts are sent but not written to any transcript
  ([#168684](https://github.com/openclaw/openclaw/issues/168684)).
- A job with `sessionTarget: "session:<key>"` that delivers to a different chat
  adds its whole run to the `<key>` conversation, which showed nothing.

Each path had its own rules, so each edge case needed its own fix.

## Decision

### Rule 1: the transcript matches the chat

A message is in conversation C's model-visible history if and only if C showed
it. It is written once, as the same message that was shown, after the channel
confirms delivery.

Allowed exceptions, each recorded as a `warn` run diagnostic:

- The destination chat is bound to a different agent. The message is sent; no
  agent's transcript gets it.
- The payload is native-only (for example a Discord embed with no text). The
  message is sent; there is no honest text to write.
- A recovered receipt cannot prove the final delivered content.
- Route discovery lost its live lookup authority after delivery was accepted.

Some channel code sends directly through its platform client, outside core
delivery, so the writer never sees the send. Accepted classes:

- **A reply of the turn running in that chat.** The turn owns its own history:
  native command replies (Discord interaction replies, Telegram native command
  replies) and approval outcomes sent back to the requesting chat.
- **Access control before a conversation exists.** Pairing codes, "not
  allowed" and "not authorized" replies, and provider login device codes. These
  carry codes that must never enter a transcript.
- **Last-resort failure notices.** Telegram's "Something went wrong" after
  dispatch itself threw, and the unavailable ACP binding notice. They bypass
  core delivery so they still arrive when delivery is the failing part.

Approval prompts are not an exception. Telegram and Signal send them through
core delivery, so a prompt for another conversation's approval enters the
approver chat's history once. Approval prompts on Discord, Slack, Matrix,
WhatsApp, iMessage, Microsoft Teams and Google Chat, and Matrix's shared DM
notice, still send directly and are not yet recorded.

### Rule 2: a job runs in a chat, or in the background

| Mode           | User intent                     | Run lives in                         | Result shown in      |
| -------------- | ------------------------------- | ------------------------------------ | -------------------- |
| **In chat**    | "Check in with me here daily"   | A normal turn in that chat           | The same chat only   |
| **Background** | "Send me a budget report daily" | Its own job session (memory allowed) | One destination chat |

An in-chat job cannot deliver to another chat. A background job never writes its
run into a chat's transcript; only its result reaches the destination through
Rule 1. Today's targets map as follows: `main` is in chat; `isolated` and
`current` are background (`current` adds a snapshot of the creating chat);
`session:<key>` is in chat when it delivers to `<key>`, and must become a
background job with its own session when it delivers elsewhere.

### One owner

The outbound delivery settlement writes the history entry for every confirmed visible
send: automation results, failure alerts, `message`-tool sends, and subagent
announcements. It skips a second write only when the producer and resolved
destination have the same canonical session store key. A delivery address or
routing hint never proves that two sessions are the same chat.
That skip prevents the duplicate replies described in
[#99470](https://github.com/openclaw/openclaw/issues/99470).
A same-session reply succeeds without another row. Other skipped writes report a diagnostic.
Cron keeps only generation custody and diagnostics.
The shared writer also owns internal-channel payload and media publication.
Recovery retains a small adapter (`src/infra/outbound/delivery-queue-transcript.ts`) because its receipts prove only normalized,
single-text output, not arbitrary delivered content.

Confirmed documents retain their caption and filename in model-visible text,
plus non-error attachment metadata (kind, label, and MIME type). They do not
grant access to local files or create download URLs. WebChat shows the filename
text when no downloadable reference exists; images retain managed references.
Media preparation must not turn successful document delivery into a delivery
failure merely because the local file is not trusted for embedding.

Same-conversation source-reply markers remain transcript-only: the UI and restart
recovery consume their source-turn and terminal-receipt identities. They do not
add model-visible conversation content. Dispatch's final-reply bookkeeping also
remains transcript-only for UI display when the runtime did not persist a final.

Destination lookup uses the carried route, then a caller-pinned session whose
delivery address matches, then an exact current local binding, and finally the
plugin resolver. The producer's delivery hint does not select the destination.
The local query includes account, address, and thread before detecting ambiguous
owners. A shared DM participant can own history when ingress observed that
address. Otherwise, the saved reply address is only a hint. If it also matches
a group or channel, the channel route must confirm that primary's session key
and chat type. If the hint stands alone, the channel must still identify the
destination session. A direct alias (such as an IRC nick) confirms Home only
if its session key matches both the stored participant and the configured Home
key, and no account on the channel can isolate DMs. Conflicting primary
bindings or observed participants remain ambiguous.

## Considered options

- **Opt-in continuation, as in Hermes Agent.** Hermes runs every job in a fresh
  session and delivers fire-and-forget by default. `cron.mirror_delivery` or a
  per-job `attach_to_session` adds a labelled user message to the destination
  session. Rejected as the default: a reply to a delivered message should work
  without configuration, and a switch per job is a setting users must discover.
- **Always write to the creating chat too.** Rejected: the creating chat would
  hold messages it never showed, so the agent can refer to things the user did
  not see. Run history already answers "what did that job send?".
- **Keep recipient mirrors and awareness notes.** Rejected: several writers, best
  effort, no wait for an active turn, and no idempotency. The single writer keeps
  the delivered text itself. Model context shows that text as labelled user input
  ("you sent this from a separate background run"), not as an assistant turn:
  the conversation's model did not produce it, and a series of unprompted
  assistant turns led the model to continue the series with invented reports.

## Status and order

1. **Done ([#168996](https://github.com/openclaw/openclaw/pull/168996)).** Cron
   results go to the destination chat once, through the canonical writer
   (`src/sessions/background-session-result.ts`), after confirmed delivery.
   Mirrors and awareness notes are removed.
2. **Done.** The outbound send owner writes confirmed visible messages through
   `src/sessions/confirmed-visible-message.ts`, which commits through
   `src/sessions/background-session-result.ts`. Cron, the `message` tool, failure
   alerts, routed replies, Workshop notices, and subagent announcements use the
   same writer.
   A producing conversation keeps its own turn instead of a second delivery row;
   cross-conversation sends enter the destination's model history once. External
   awareness notes and the cron-specific delivery writer are removed.
   Closes #168683 and #168684.
3. **Two job modes.** Doctor migrates existing jobs. A `session:<key>` job that
   delivers elsewhere becomes a background job with its own session. That job
   loses the `<key>` conversation as context, so Doctor reports each migrated job.
4. **Show the posting job to the model**
   ([#168685](https://github.com/openclaw/openclaw/issues/168685)), so "stop this"
   on a delivered message needs no lookup.

## Limits and risks

- **Repeated assistant turns.** Canonical results survive replay even when their
  text matches the previous assistant message. Transcript-only delivery mirrors
  remain excluded. See [#169369](https://github.com/openclaw/openclaw/pull/169369).
- **Native action settlement.** A plugin action can send through durable delivery
  and also return a native receipt. The two recording adapters can add duplicate
  destination rows. Consolidating them must preserve receipt-only plugin handlers.
- **Recovery.** A recovered send enters history only for a single accepted,
  normalized-text payload. Multi-payload batches and media, presentation, or
  native batches are skipped with a warning because the queue cannot confirm
  their final delivered content.
- **Native projections.** Polls are native-only and are not added to the
  conversation; see [#169297](https://github.com/openclaw/openclaw/issues/169297).
- **Session key parity.** The write must land in the exact session that an
  inbound reply uses. X has a known mismatch
  ([#168686](https://github.com/openclaw/openclaw/issues/168686)).
- **Reset of the creating chat.** Implicitly routed results still fail closed
  after a reset ([#169258](https://github.com/openclaw/openclaw/issues/169258)).
  Under Rule 1 a reset chat is the same chat; this needs a product decision.
- **Prompt cache.** Entries are appended at the end and never rewrite earlier
  history, so the cached prefix stays valid.
