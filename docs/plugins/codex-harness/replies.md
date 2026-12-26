---
summary: "Visible reply delivery, scheduled turns, and bounded final-answer recovery"
read_when:
  - You are choosing between automatic and message-tool replies
  - A Codex turn finished tool work without a visible answer
title: "Codex replies and final answers"
sidebarTitle: "Replies and final answers"
---

How a Codex answer reaches the chat, and what happens when a turn ends without one. Part of the [Codex harness](/plugins/codex-harness) guide.

<a id="visible-replies-and-heartbeats" />

## Visible replies and scheduled turns

In WebChat, OpenClaw posts Codex's final text to the conversation by default. To keep that text private unless the agent calls `message(action="send")`, set `messages.visibleReplies: "message_tool"`.

Progress comments follow the conversation's progress settings. If you ask something while the agent works, it can answer with `message(action="send", final=false)` and continue. Messages that Codex marks as asynchronous are delivered separately, even when block streaming is off.

Migrated heartbeat monitors run as normal automation turns. The `heartbeat_respond` tool is retired. See [Heartbeat migration](/gateway/heartbeat).

## Attachments in a remote workspace

With `appServer.remoteWorkspaceRoot`, a reply can attach `MEDIA:./report.pdf` or an absolute path inside the remote workspace. A file outside it fails with a labeled error; copy it into the workspace first. HTTP links and `media://` attachments also work. For plugin authors, see [reply attachments](/plugins/sdk-agent-harness/attempt-runtime#reply-attachments-from-a-remote-workspace).

## Confirmed final replies

After a confirmed final source reply, OpenClaw gives Codex up to ten seconds to
complete its native turn. Natural completion preserves the successful tool result
without adding a false interruption marker to native history. Cancellation and
`sessions_yield` keep their existing interruption behavior; a turn that does not
finish within the grace period still uses the interrupt fallback.

## Final answers after settled tool work

If a turn finishes its tools but gives no answer, OpenClaw asks the same model for a short summary in a private temporary home. It never repeats completed actions. When the history is too long, it leaves out older exchanges and says so.

Some turns can't be summarized: chats created through Codex Sessions, which use your native Codex login, and turns with too much or unsupported content. You then see:

> The tool run finished, but no final summary was produced. I did not repeat any completed actions.

The tool results stay in the chat. If the turn itself failed, the reply explains the failure and the next step, for example to wait or choose another model when capacity is low.
