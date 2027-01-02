---
summary: "Ephemeral side questions with /btw"
read_when:
  - You want to ask a quick side question about the current session
  - You want to know how side questions behave in chat channels, the TUI, and the Control UI
title: "BTW side questions"
---

`/btw` (alias `/side`) asks a quick side question about the **current session**. The
question and answer do not enter the conversation history, and a running task continues
undisturbed.

```text
/btw what file are we editing?
/btw summarize the current task in one sentence
/side what does this error mean?
```

If you want the answer to become part of the session, ask normally instead.

## What it does

<a id="what-it-does-not-do" />

- The model sees the current chat, uses the same model as the session, and answers only the
  side question.
- It can use read-only tools, such as reading files, listing directories, and reading web
  pages, when the chat's tool policy allows them. Tools that change files or state are
  refused.
- It works while a task is running, but it cannot see the task's unsaved steps.
- The question includes attached images, text OpenClaw extracts from files, and the message
  or passage you reply to when the channel provides it.
- Usage is reported to [diagnostics](/gateway/opentelemetry), not to `/usage cost`.

Exceptions:

- **Codex sessions:** the side question runs in a temporary Codex thread with the main
  thread's tools, sandbox, and approval policy. Tools that change files are therefore
  available. If the agent's [tool policy](/gateway/config-tools/tool-policy) limits tools, for
  example `tools.profile: "coding"`, the side question is answered without tools. `/btw` can
  still be refused when tools are limited for one sender or channel conversation. Send a
  normal message first; `/btw` needs an existing Codex thread.
- **CLI backends:** some do not support side questions. `/btw` then replies with an error
  that names the backend. Ask in the chat instead.

If the chat is too long for the model, `/btw` shows an error. Run `/compact`, then ask again.

<a id="delivery-model" />

## Surface behavior

| Surface                                      | Behavior                                                                                           |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| TUI                                          | The answer appears in the chat log, marked as a side result. Press `Enter` or `Esc` to dismiss it. |
| Channels such as WhatsApp, Telegram, Discord | The answer is a labeled one-off reply.                                                             |
| Control UI                                   | `/btw` and `/side` open Side chat.                                                                 |
| Android app                                  | `/btw`, `/side` and **⋮ → Side Chat** open a separate conversation in a sheet.                     |

In the Control UI, **Side chat** is a thread, so each question can build on your earlier side questions. It is
private to you within the session. It survives a page reload, but it is cleared by
**Clear side chat**, a session reset, a Gateway restart, or when it is idle for too long. A
failed question stays available for Retry.

On Android, **Side Chat** is a saved conversation that knows the earlier messages and shows
only what you say there. If the agent is busy, it starts at the last completed reply. Close
the sheet to return to your original draft.

Clients that use the Gateway API receive answers in the `chat.side_result` event. The Control
UI uses the `sessions.companion.*` methods instead.

## Selection popup (Control UI)

<a id="when-to-use-it" />

Select text in a chat message to open a popup:

- **Add to chat** adds the selection to your message.
- **Ask in side chat** opens Side chat with the selection quoted. When the Home agent sidebar
  is open next to another chat, this button is **Add to Home agent** instead.
- **New session** starts an ordinary session with the selection attached.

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
