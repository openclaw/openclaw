---
summary: "Ephemeral side questions with /btw"
read_when:
  - You want to ask a quick side question about the current session
  - You are implementing or debugging BTW behavior across clients
title: "BTW side questions"
---

`/btw` (alias `/side`) asks a quick side question about the **current
session** without adding it to conversation history. It is modeled after
Claude Code's `/btw`, adapted to OpenClaw's Gateway and multi-channel
architecture.

Every side question is a fork of the current chat. Channel ingress (WhatsApp,
Telegram, Discord), the TUI, and embedded `tui --local` ask one question per
`/btw`. Control UI-class clients use Side chat, a persistent thread on the same
fork: each question forks the chat's latest saved state and carries the
person's earlier side questions and answers as reference text after the cached
prefix. Channels cannot use Side chat because they do not have an RPC
connection.

```text
/btw what changed?
/side what does this error mean?
```

## What it does

1. Forks the current session: the same model, system prompt, tool
   definitions, and current context, with the side question appended as the next
   user message. After compaction, this is the summary and kept messages, not
   the older full history. The request keeps the session's prompt prefix, so
   providers with prompt caching can reuse the cached prefix.
2. Tells the model to answer only the side question and not resume or steer
   the main task.
3. Runs read-only tools (for example `read`, `ls`, `sessions_history`, and web
   reads) when the chat's tool policy allows them. Tools that change files or
   state stay defined so the prompt prefix does not change, but calls to them
   are refused. Codex harness sessions are the exception: their side thread
   can keep the parent thread's native tools (see below).
4. Delivers the answer as a live side result, not a normal assistant message.
5. Never writes the question, answer, or tool calls to session history or
   `chat.history`.

The main run, if one is active, is left untouched. The fork sees the
transcript as last saved. A run saves its prompt before its first model call,
so `/btw` works during a chat's first turn after that point. When a main run
is active, its current prompt is appended to the side question as
reference text, after the cached prefix; the model is told that the main
agent is working on it and that its steps so far are not visible.

Refused tool calls tell the model the same thing the side question does: do
not continue, resume, or complete the unfinished task.

If the chat and question exceed the embedded model's context limit, `/btw` and
Side chat show an error. Compact the source chat with `/compact` before asking again.

Chats whose model runs on a CLI backend use the backend's fork only when the
backend declares subscription-auth dispatch. For any other CLI backend, `/btw`
replies with an error that names the backend and suggests asking in the chat
instead.

Completed side questions report usage through the configured
[diagnostics pipeline](/gateway/opentelemetry). This does not add the exchange
to session history or session-derived `/usage cost` totals.

For Codex harness sessions, BTW forks the active Codex app-server thread into
an ephemeral child thread instead of running a separate provider call. This
keeps Codex OAuth and native tool/thread behavior intact, and the forked
thread keeps the parent thread's current approval policy, sandbox, and native
tool surface by default. When the agent's tool policy limits tools, the side question is answered without tools. Sender- or conversation-specific restrictions can still cause refusal. The forked thread gets a boundary prompt telling the model that
everything before it is inherited reference context, not active instructions,
and that only messages after the boundary are live. `/btw` requires an
existing Codex thread; send a normal message first. Images attached to the
`/btw` message are sent with the side question on every runtime, including when
Claude CLI recovers an expired native checkpoint from saved chat history.

Eligible Codex side questions can use the same OpenClaw Gateway shell tools as
the main thread. Canceling a side question or reaching its timeout stops native
background terminals owned by the side thread before releasing it. Main-thread
terminals and OpenClaw-managed background jobs keep their existing lifetime.

## What it does not do

`/btw` does not create a durable session, continue the unfinished main task,
or persist question/answer data to transcript history. Detached BTW results do
not survive a reload. Control UI Side chat can rehydrate its in-memory
thread after a reload, but the thread is cleared by a session reset, Gateway
restart, idle expiry, or the rail's clear button.

## Delivery model

Normal assistant chat uses the Gateway `chat` event. Detached BTW uses a
separate `chat.side_result` event so clients cannot mistake it for regular
conversation history. The Control UI does not consume that event; it calls the
`sessions.companion.*` RPCs and renders their bounded exchange state in the Side chat panel.

## Surface behavior

| Surface           | Behavior                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TUI               | Rendered inline in the chat log, visibly distinct from a normal reply, dismissible with `Enter` or `Esc`.                                                                                                                                                                                                                                                                   |
| External channels | Delivered as a clearly labeled one-off reply (Telegram, WhatsApp, Discord have no local ephemeral overlay).                                                                                                                                                                                                                                                                 |
| Control UI / web  | Routes `/btw` and `/side` to Side chat. The read-only thread is private to each person within a session, rehydrates from Gateway memory, and preserves a failed question for Retry. Hiding the panel preserves its thread and draft. Closing its desktop side-panel tab waits for a confirmed reset; **Clear side chat** remains available in the main panel and on mobile. |

## Selection popup (Control UI)

Highlighting text inside a chat message in the Control UI opens a small
selection popup with **Add to chat**, **Ask in side chat**, and **New session**:

- **Ask in side chat** opens Side chat and pre-fills its composer with a quoted
  draft so you can type your own question about the selection. When the Home
  agent sidebar is open alongside another chat, this button becomes **Add to
  Home agent** and attaches the selection to Home's work context instead.
  Closing the sidebar or switching to **Ask OpenClaw** restores **Ask in side
  chat**.
- **New session** opens the new-session launcher with the selection attached
  instead; that starts an ordinary session rather than a side question.

**Ask in side chat** follows normal `/btw` semantics: the question and answer
stay out of session history and the main run is left untouched.

## When to use it

Use `/btw` for a quick clarification, a look at a file the session is working
on, a factual side answer while a long run is still in progress, or a
temporary answer that should not enter future session context.

```text
/btw what file are we editing?
/btw summarize the current task in one sentence
/btw what is 17 * 19?
```

For anything you want to become part of the session's future working
context, ask normally in the main session instead.

## Related

<CardGroup cols={2}>
  <Card title="Slash commands" href="/tools/slash-commands" icon="terminal">
    Native command catalog and chat directives.
  </Card>
  <Card title="Thinking levels" href="/tools/thinking" icon="brain">
    Reasoning effort levels for model calls.
  </Card>
  <Card title="Session" href="/concepts/session" icon="comments">
    Session keys, history, and persistence semantics.
  </Card>
  <Card title="Steer command" href="/tools/steer" icon="arrow-right">
    Inject a steering message into the active run without ending it.
  </Card>
</CardGroup>
