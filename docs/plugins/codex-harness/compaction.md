---
summary: "Native Codex compaction, the OpenClaw transcript mirror, and continuity projection"
read_when:
  - You are tuning host mirror compaction against native compaction
  - You need to know what the transcript mirror records
title: "Codex compaction and transcript mirror"
sidebarTitle: "Compaction and mirror"
---

What compacts a Codex conversation, and what OpenClaw's transcript copy keeps. Part of the [Codex harness](/plugins/codex-harness) guide.

## Compaction and transcript mirror

Codex compacts its own thread, automatically and on `/compact`. OpenClaw keeps a separate transcript copy for channel history, search, and switching harnesses.

### Manual compaction

`/compact` waits for Codex to finish, up to `agents.defaults.compaction.timeoutSeconds`. On timeout or cancel, OpenClaw interrupts Codex. If Codex doesn't confirm, OpenClaw closes that connection; other turns on it fail and can be retried.

`/compact` stops with an error when the thread is missing or stale; it never uses another summarizer. It also isn't available with the separate [Sign in with ChatGPT](/providers/openai/setup#sign-in-with-chatgpt) (SIWC) login. Automatic compaction still works there; start a new session if you need a fresh context.

### When automatic compaction runs

Codex decides from token use. Three things can change that:

- **Ultrafast:** compacts at 260,000 total context tokens, or at a lower `model_auto_compact_token_limit`. The normal limit returns when you change speed.
- **Incognito threads** can't change their limit. If a speed change needs another limit, restore the previous speed or start a new incognito conversation.
- **Images** can hit the [request size limit](/plugins/codex-harness/troubleshooting#image-heavy-conversations-exceed-the-request-size-limit) before token use triggers compaction.

To lower the context window, set a model's `contextTokens`. See [Configuration](/plugins/codex-harness/configuration#compaction).

### History in a new thread

A new native thread starts with recent OpenClaw history: whole turns, saved compaction summaries, and branch summaries, quoted as earlier context. Older or oversized parts can be left out.

- After a switch or fallback to Codex, the limits in [History after a switch](/concepts/model-failover#history-after-a-switch) apply.
- `agents.defaults.compaction.maxActiveTranscriptBytes` limits the history that seeds a new thread in other cases. OpenClaw first tries to summarize what won't fit. If some history still won't fit, or compaction is disabled, it leaves older history out, writes an `Older history omitted` warning to the Gateway log and shows a [notice](/concepts/compaction#compaction-notices). On an existing thread, see [Messages saved between turns](#messages-saved-between-turns).
- Rewinding or switching branch starts a new thread with the selected history, so removed turns can't return.

Your saved transcript is never shortened.

### Messages saved between turns

A chat can get messages while Codex isn't working on it, such as a note to another person. Codex gets them with your next prompt on the same thread.

When you set `agents.defaults.compaction.maxActiveTranscriptBytes` and use the built-in context engine, the rules below apply. The value isn't the limit here: these messages can use the room that's left in the context window after instructions, tools, and your prompt. Replies from another model are different. They follow [History after a switch](/concepts/model-failover#history-after-a-switch) first, where a lower value shortens the view.

When the messages don't fit:

- The oldest messages are left out. The Gateway log has a `left out chat messages` warning with the number of messages. Codex is told only when there's room for that too.
- Long messages are cut and end with `[truncated N chars]`. A message is kept when its first 200 characters fit, or its first quoted block when it starts with a longer one.
- Attached file text and other quoted blocks are never cut in the middle: the cut moves to the start of the block. A scheduler notice is complete or left out.
- Text comes first. Images, their `[image omitted]` placeholders and the line that tells Codex about left-out messages are added only when there's room after all text.
- Tool calls and results stay complete. If they alone don't fit, the turn fails; start a new conversation.

After a successful turn, Codex isn't sent the missing parts again. The complete messages stay in the chat and in the saved transcript. Read them there, or ask the agent to look them up with [`sessions_history`](/concepts/session-tool). To make more room, use a model with a larger context window.

### What the transcript contains

The copy holds your prompts, final answers, reasoning that Codex reports, and the start and result of each compaction. Codex doesn't report which entries a compaction kept.

When a context engine builds the history, it gets tool names, input shapes, and tool results, but not raw argument values. Tool results are not secret-masked.

The `tool_result_persist` hook changes only OpenClaw's own tool results, not Codex's native records.
