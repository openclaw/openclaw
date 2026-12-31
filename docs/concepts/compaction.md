---
summary: "How OpenClaw replaces older conversation history with one checkpoint so long sessions stay within model limits"
read_when:
  - You want to understand auto-compaction and /compact
  - You are debugging long sessions hitting context limits
  - You saw a degraded compaction warning or log line
title: "Compaction"
---

When a chat gets too long for the model to read at once, OpenClaw replaces older messages with a summary called a **checkpoint**. This is **compaction**. By default, your agent still sees recent messages in full.

The full conversation stays saved in the session. Compaction only changes what the model sees.

## Automatic summaries

You can keep using the same chat for a long time. OpenClaw prepares a summary in the background at two moments, so you do not wait for it:

- **The chat gets close to its limit.** After a turn, even one without a visible reply, OpenClaw writes the summary while you continue. Your agent keeps reading the full chat until it reaches the limit, then uses the summary plus the messages sent since.
- **You are away from a long chat.** When you come back, your agent uses the summary if the model can no longer reuse the conversation cheaply.

A summary can leave details out. If an exact date or number matters, check the original message.

This needs a model that supports [keep-warm](/reference/prompt-caching#idle-keep-warm). Local models do not. The summary for an idle chat also needs a last request of at least 150,000 tokens. A summary can add model charges even if it is never used.

To turn it off, search the Control UI settings for **Idle compaction**, or set:

```json5
{ agents: { defaults: { compaction: { idle: false } } } }
```

See [Idle summary](/reference/prompt-caching#idle-summary) for the full rules.

<a id="auto-compaction" />

## When compaction runs

- **Before a request that would nearly fill the context window.** The limit is 85% of the window, or the window minus space for the reply if that is smaller. For a 1,000,000-token window, that is 850,000 tokens. This can happen between tool calls; the same turn then continues. If a summary is ready, OpenClaw uses it. If one is still being written, the request waits for it.
- **When the saved history gets very large.** The built-in runtime compacts at about 12.8 MiB or 8,000 entries, even if the context window still has room. It summarizes the current chat, or the saved history when the chat has a shorter history limit.
- **When you send `/compact`.** You can add up to 800 characters of guidance, such as `/compact Focus on the API design decisions`.
- **When the provider rejects a request as too large.** OpenClaw compacts and retries once. If that also fails, you get an error.
- **When you return to a long, idle chat.** See [Automatic summaries](#automatic-summaries).

If instructions and tools alone nearly fill the window, compaction cannot help. Use fewer tools or a model with a larger window.

Set `agents.defaults.compaction.enabled: false` to turn off compaction before requests and after idle. `/compact` and recovery from rejected requests still work. A [context engine](/concepts/context-engine) plugin can replace this behavior with its own.

<a id="how-it-works" />

## What the checkpoint holds

The checkpoint has these headings:

| Section               | Contents                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------- |
| **Goal**              | What the session is trying to achieve.                                                              |
| **Pending asks**      | Every request not yet fully answered or done, each citing its message.                              |
| **In progress**       | Work underway when compaction ran.                                                                  |
| **Next**              | The next steps.                                                                                     |
| **Done**              | Finished work.                                                                                      |
| **Decisions**         | Choices made during the session.                                                                    |
| **Constraints**       | Every rule, preference or limit stated in the conversation, with its source.                        |
| **Exact identifiers** | File paths, commands, URLs, IDs, names, numbers and error messages, copied character for character. |
| **Unverified**        | Claims, guesses and results nobody checked.                                                         |

The checkpoint is about 6,000 tokens. Later compactions update it. If it gets too long, the oldest **Done** items are removed first.

By default, the checkpoint quotes your messages as space allows. A very long message, over about 2,000 tokens, is shortened, with a pointer to the full text when history tools are available.

By default, `keepRecentTokens` reserves 20,000 tokens for recent conversation after the checkpoint.

<a id="fresh-start" />

## Start fresh at the model limit

Set `agents.defaults.compaction.keepRecentTokens` to `0` to have the built-in runtime start from the checkpoint without keeping a fixed stretch of recent conversation:

```json5
{ agents: { defaults: { compaction: { keepRecentTokens: 0 } } } }
```

At the automatic token threshold, the chat pauses while the model writes the checkpoint. The current request, intervening corrections and unfinished tool exchanges stay in the conversation. If the checkpoint cannot quote all your earlier messages, it quotes only those it cites instead of filling the remaining space with the most recent ones.

Earlier work, decisions and holds rely on the checkpoint. A summary can miss details, including proof that an action already happened. Check the saved conversation before repeating an action.

With `0`, OpenClaw does not prepare summaries in the background for automatic compaction. If it cannot identify a safe place to start fresh, it leaves the conversation intact. Manual compaction and model switches can still request a warm summary. Sessions with a `session_before_compact` hook keep the usual cut so the hook can refer to an existing entry. Shortened history, saved-history limits and overflow recovery use their usual rules. You can still search the full chat or rewind to before the checkpoint.

To switch back, remove the setting or use a positive number. Do this before downgrading to a version that rejects `0`. Existing checkpoints stay in the chat.

## Recovering older detail

Ask the agent to look the detail up in this session. It needs the `sessions_search` and `sessions_history` tools. With them, it can search the saved conversation, including tool output.

## When the checkpoint fails

OpenClaw tries to repair or shorten the summary request first. When a request is too long, it drops images and earlier reasoning, then shortens old tool output, then old replies. Your own messages are cut last. It sends up to four shorter requests, using the size the provider reports when there is one. If the provider still refuses, for example because of a rate limit, OpenClaw tries the [fallback models](/concepts/model-failover) set for the chat. When compaction starts before a request, the model's other saved accounts come first, as for replies. `/compact` stays on the current account before trying the fallback models. If every option fails, **no checkpoint is written** and the history stays as it was. The turn continues, and OpenClaw tries again on a later message. If the chat no longer fits in the context window, that turn uses a shortened copy of the history and shows a [notice](#compaction-notices). You see an error instead when your account or credentials need attention, or when your latest message is too large on its own.

For a provider error, such as an insufficient balance, fix it and try again in the same chat. Resetting the session does not fix a provider error.

A failed summary request still counts toward session usage and cost.

## Degraded checkpoints

A degraded checkpoint may be missing older details, exact identifiers, or pending requests. You can see when this happens:

- The Gateway log gets a `Compaction checkpoint degraded` warning with the session ID and the reason.
- The replies to `/compact` and `openclaw sessions compact` show a warning.
- The chat shows a warning after automatic compaction only when [`notifyUser`](#compaction-notices) is `true`.
- `/status` shows `🧹 Compactions: <count> · degraded history (details may be lost)` until you start a new session.

Your saved history is not deleted. If a detail matters, ask the agent to [look it up](#recovering-older-detail), or send it again.

## Configuration

These keys go under `agents.defaults.compaction` in `openclaw.json`. Compaction uses the session's own model and account, and its fallback models only [when a checkpoint fails](#when-the-checkpoint-fails). The exception is a session that returns after its prompt cache expired without a ready summary: there a [utility model](/gateway/config-agents/models#utility-model) from the same provider and account writes it. See [Idle summary](/reference/prompt-caching#idle-summary).

| Key                                     | Default   | Meaning                                                                                                                                                                                                                                                                        |
| --------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enabled`                               | `true`    | Compact automatically. `false` keeps `/compact` and recovery from rejected requests.                                                                                                                                                                                           |
| `idle`                                  | `true`    | Prepare summaries in the background, near the limit and while idle.                                                                                                                                                                                                            |
| `keepRecentTokens`                      | `20000`   | Recent tokens to keep verbatim. Set `0` for a [fresh start at the model limit](#fresh-start).                                                                                                                                                                                  |
| `timeoutSeconds`                        | `180`     | How long a compaction request may go without progress. The whole compaction stops after ten times this.                                                                                                                                                                        |
| `postIndexSync`                         | `"async"` | Session memory reindex after compaction: `"off"`, `"async"`, or `"await"`.                                                                                                                                                                                                     |
| `notifyUser`                            | `false`   | Send a notice when compaction starts and finishes, when a checkpoint is degraded, when older messages are omitted from a reply, and when a memory flush fails.                                                                                                                 |
| `maxActiveTranscriptBytes`              | unset     | Limits the history sent when a runtime such as [Codex](/plugins/codex-harness/compaction#compaction-and-transcript-mirror) starts a fresh thread, or after a [model switch or fallback](/concepts/model-failover). Bytes or a string like `"20mb"`; `0` or unset turns it off. |
| `memoryFlush.enabled`                   | `true`    | Run the memory flush before compaction.                                                                                                                                                                                                                                        |
| `memoryFlush.softThresholdTokens`       | `4000`    | Run the flush when the context is this many tokens from the compaction limit. It runs earlier, once a [background summary](/reference/prompt-caching#summary-before-the-limit) is ready.                                                                                       |
| `memoryFlush.forceFlushTranscriptBytes` | `"2mb"`   | Also run the flush when the history reaches this size. `0` turns this off.                                                                                                                                                                                                     |

### Compaction notices

By default, OpenClaw doesn’t send a separate chat message when only recent history fits. The Control UI still shows **Only recent messages were available**. Expand it for details. Your full history remains saved.

To receive chat notices about omitted history, compaction progress, and degraded checkpoints:

```json5
{
  agents: {
    defaults: {
      compaction: {
        notifyUser: true,
      },
    },
  },
}
```

### Memory flush

Before compaction, OpenClaw can run a silent turn in which the agent saves lasting notes to memory. It uses the session's model and fallbacks. If it fails, you lose no history and the reply continues. See [Memory](/concepts/memory).

## Compaction vs pruning

|                  | Compaction                               | Pruning                          |
| ---------------- | ---------------------------------------- | -------------------------------- |
| **What it does** | Replaces older history with a checkpoint | Trims old tool results           |
| **Saved?**       | Yes (in session transcript)              | No (in-memory only, per request) |
| **Scope**        | Entire conversation                      | Tool results only                |

See [Session pruning](/concepts/session-pruning).

## Troubleshooting

**Compacting too often?** The model's context window may be small, or tool outputs may be large. Try [session pruning](/concepts/session-pruning).

**Context feels stale after compaction?** Use `/compact Focus on <topic>` to guide the checkpoint, or keep the [memory flush](/concepts/memory) on so notes survive.

**Need a clean slate?** `/new` starts a fresh session without compacting.

## Related

- [Agent loop](/concepts/agent-loop): the turn lifecycle that triggers auto-compaction.
- [Session](/concepts/session): session management and lifecycle.
- [Session pruning](/concepts/session-pruning): trimming tool results.
- [Context](/concepts/context): how context is built for agent turns.
- [Context engines](/concepts/context-engine): pluggable context assembly.
- [Hooks](/automation/hooks/event-types): internal compaction events (`session:compact:before`, `session:compact:after`).
- [Plugin hooks](/plugins/hooks/reference#hook-catalog): typed compaction hooks (`before_compaction`, `after_compaction`).
- [Session management deep dive](/reference/session-management-compaction): advanced session and compaction details.
