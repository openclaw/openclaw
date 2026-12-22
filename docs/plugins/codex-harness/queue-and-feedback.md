---
summary: "Active-run queue steering on Codex turns and the Codex feedback upload path"
read_when:
  - You are steering messages into an active Codex run
  - You are running /diagnostics on a native Codex session
title: "Codex queue steering and feedback upload"
sidebarTitle: "Queue steering and feedback"
---

Send messages into a running Codex turn, understand Codex warnings, and send logs to OpenAI. Part of the [Codex harness](/plugins/codex-harness) guide.

## Queue steering

With the default `messages.queue.mode: "steer"`, a message you send during a turn goes to the running Codex turn. OpenClaw waits for a short quiet period, then sends the messages together, in order, with their images.

- If Codex rejects the message or an attachment can't be prepared, the message waits for the next turn.
- During `/codex review` and manual compaction, messages wait until the turn ends. During automatic compaction, steering still works.
- If OpenClaw can't confirm that Codex recorded a message, it doesn't send it again. Check the chat, then resend if needed. Recorded doesn't mean the model has read it yet.

To queue messages by default, use `/queue followup` or `/queue collect`. See [Steering queue](/concepts/queue-steering).

## Configuration and policy warnings

The warning about an unknown `ultrafast_mode` feature requirement appears once for each chat session, and again after a reset. Other warnings always appear. OpenClaw remembers up to 256 variants for each chat, as hashes.

A passing managed-app-server Doctor check confirms the Codex binary and version. It doesn't confirm that Codex knows every feature in your account's policy.

## Diagnostic-log warnings

If Codex can't save its own diagnostic logs, the warning goes to the [Gateway logs](/gateway/logging), not to chat. It doesn't mean that conversation data was lost.

## Codex feedback upload

When you approve `/diagnostics [note]` in a Codex session, OpenClaw also sends that thread's logs, and those of its subagents when available, to OpenAI through Codex's feedback feature. The reply lists the channels, session IDs, thread IDs, and `codex resume <thread-id>` commands for what was sent.

If you deny or ignore the request, nothing is sent and no IDs are shown. If feedback is disabled in Codex, you get its error. The local Gateway report is separate; see [Diagnostics export](/gateway/diagnostics) for privacy and group chats.

For the Codex upload without the Gateway report, use `/codex diagnostics [note]`.
