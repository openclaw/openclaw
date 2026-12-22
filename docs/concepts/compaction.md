---
summary: "How OpenClaw replaces older conversation history with one checkpoint so long sessions stay within model limits"
read_when:
  - You want to understand auto-compaction and /compact
  - You are debugging long sessions hitting context limits
  - You saw a degraded compaction warning
  - You upgraded from a release that re-injected AGENTS.md sections after compaction
title: "Compaction"
---

When a chat gets too long for the model to read at once, OpenClaw replaces older messages with a summary called a **checkpoint**. This is called **compaction**. Your agent still sees recent messages in full.

The full conversation stays saved in the session. Compaction only changes what the model sees on later requests.

## Automatic summaries

Keep using the same chat when you return. You don’t need to ask for a summary or open a separate recap. In eligible chats, OpenClaw can prepare a summary for your agent while you’re away.

For example, after a long planning session, ask “What did we decide about the launch date?” Your agent can use the summary and recent messages. If an exact date matters, check the original message. A summary can leave details out.

**Check the setting.** Search Settings for **Idle compaction**. It’s on by default. Turn it off to stop idle summaries. You can still [compact a chat manually](#auto-compaction).

**When it runs.** The last request must have included at least 150,000 tokens. That’s the amount the model saw at once, not everything you’ve ever sent. The chat also needs built-in compaction and [keep-warm support](/reference/prompt-caching#idle-keep-warm). For example, local models don’t use this keep-warm feature.

**When you return.** If the model can still reuse the conversation, OpenClaw discards the prepared summary. Otherwise it can use the summary in place of older messages. Your saved chat stays intact. OpenClaw can also ask the agent to [save lasting notes](#memory-flush). This background work can incur model charges even if you never return.

See [Idle summary](/reference/prompt-caching#idle-summary) for the full eligibility rules and configuration.

<a id="auto-compaction" />

## When compaction runs

Compaction runs in five situations:

- **Before a model request.** Before each request, OpenClaw estimates how much of the context window the request will fill. When it reaches the smaller of 85% of the window and the window minus the output reserve, OpenClaw compacts first. For a 1,000,000-token window that is 850,000 tokens. The remaining headroom holds new tool results and the summary request itself. If instructions and tools alone reach that threshold, shortening the chat cannot remove their cost. OpenClaw skips the summary only when no matching measurement applies, the request is not a tool continuation, and the entire request fits with a verified reply allowance. This exception does not change the threshold, the reserve, the one chance to answer after tools, or the budget for a warm summary. This check runs at request boundaries, including between completed tool rounds, and it waits for running tools to finish. The same turn resumes after the checkpoint is saved.
- **Before the history load limit.** The built-in runtime also compacts when the active history reaches 80% of its 16 MiB or 10,000-entry load limit (about 12.8 MiB or 8,000 entries). This check uses the saved conversation, not just the messages shown to the model. It runs at the same request boundary for Control UI, channel chats, groups, topics, and scheduled runs. Each checkpoint covers the selected slice and leaves a retained tail below the history guard before the window rolls forward.
- **On `/compact`.** You can compact at any time. Text after the command guides the checkpoint, for example `/compact Focus on the API design decisions`. The focus text is limited to 800 characters.
- **When the provider rejects a request as too large.** OpenClaw compacts once and retries the request once. If the provider rejects the retry too, you get an error instead of another attempt.
- **On the first request after an idle cache expires.** A session of at least 150,000 tokens that sat idle gets its checkpoint written while its prompt cache is still warm, followed by its [memory flush](#memory-flush). If you come back after the cache expired, OpenClaw applies that checkpoint before the request, so the request does not pay to rewrite the whole history. The checkpoint is stored on the session, so a Gateway restart or update keeps it. If no checkpoint is ready when you come back cold, the request gets a bounded [context handoff view](/concepts/model-failover#history-after-a-switch) of recent history instead of the whole transcript, without compacting anything, when that view cuts the history by at least 15%. Once the latest prompt is again at least 150,000 tokens, the next idle period writes its checkpoint from that view, so a later cold return compacts instead of rebuilding the view. If you come back while the cache is warm, nothing is compacted. See [Idle summary](/reference/prompt-caching#idle-summary). To turn it off, set `agents.defaults.compaction.idle: false` (Control UI: **Settings → Agents → Advanced settings → Defaults → Compaction → Idle compaction**).

  ```json5
  { agents: { defaults: { compaction: { idle: false } } } }
  ```

Set `agents.defaults.compaction.enabled: false` to turn off compaction before requests and after idle. `/compact` and overflow recovery still work. Sessions whose compaction belongs to a [context engine](/concepts/context-engine) use that engine's compaction instead.

<Info>
Before compacting, OpenClaw can remind the agent to save important notes to [memory](/concepts/memory) files. See [Memory flush](#memory-flush).
</Info>

<a id="how-it-works" />

## What the checkpoint holds

The model writes the checkpoint under these headings, always in this order:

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

A heading with nothing to record says `(none)`; no heading is dropped. When a later message finishes, changes or cancels something, only the latest state is recorded.

The request states a budget of 6,000 tokens for the checkpoint. A reply more than half again over that budget is sent back for a rewrite.

When the session has been compacted before, the previous checkpoint is **updated in place**: unchanged items are kept word for word, finished items move to Done, new items are added, and when the result would exceed the budget the oldest Done items are removed first.

**Your own messages are kept word for word.** The checkpoint cites messages by number instead of paraphrasing them, and OpenClaw places the exact text of each cited message after the line that cites it. Every other message you sent in the compacted part of the conversation follows under **Recent messages (verbatim)**, newest first. Messages from other sessions are cited the same way. A very long message (over about 2,000 tokens, such as a pasted document) keeps its opening and a pointer to the full text in the session history, so one paste cannot fill the compacted context again.

The most recent part of the conversation is not summarized at all. It stays after the checkpoint as it was, at least `keepRecentTokens` worth (20,000 tokens by default). Tool calls stay together with their results.

Built-in compaction keeps messages appended to its active branch while the checkpoint is being generated, without another summary request. If earlier history is edited or the active branch changes, compaction stops rather than applying a stale checkpoint.

## Recovering older detail

When the agent has the `sessions_search` and `sessions_history` tools, the checkpoint ends with a note telling it how to recover exact details from the saved conversation: search the current session with `sessions_search`, then read around the hit with `sessions_history`, including tool output. The agent is told not to guess.

## Workspace rules across compaction

Built-in OpenClaw compaction replaces conversation history only. Workspace bootstrap files such as `AGENTS.md` are injected into the system prompt, not into the conversation, so compaction does not remove them. Rules, preferences, and limits stated **in the conversation** are preserved best effort in the checkpoint's **Constraints** section instead.

Earlier releases could re-inject selected `AGENTS.md` sections after each compaction through `compaction.postCompactionSections`, capped by `contextLimits.postCompactionMaxChars`. Those settings are retired: compaction no longer re-injects `AGENTS.md` excerpts, and `openclaw doctor --fix` removes the retired keys. Whether a workspace file is supplied on a given request depends on the harness, run mode, and configuration. OpenClaw's built-in compaction never rewrites or re-supplies these instructions — nothing like the old selected-section refresh happens anymore. One compaction side effect does exist: on the embedded harness, a compaction record can change whether normal bootstrap is skipped, as described below.

- Embedded runs inject workspace files subject to `contextInjection`, `bootstrapMaxChars`, and `bootstrapTotalMaxChars`. With `contextInjection: "continuation-skip"`, a continuation after a completed bootstrap turn skips workspace injection. A compaction record written after that completion ends the shortcut: the completed turn no longer counts, so the next requests fall back to normal bootstrap resolution — workspace files are supplied again — until a new full bootstrap turn completes. `contextInjection: "never"` keeps injection off on every turn, before and after compaction. See [Workspace and bootstrap](/gateway/config-agents/workspace-and-bootstrap).
- On the native Codex harness, compaction and instruction loading both belong to Codex, and two separate instruction sources exist. First, when the run has a native filesystem environment, Codex loads the execution folder's `AGENTS.md` natively as project guidance, rendered as a user-role context fragment, following Codex's trust and precedence rules, and Codex can rebuild that project context during native compaction. Second, OpenClaw adds a bounded `AGENTS.md` snapshot to the thread-level developer instructions when execution uses another folder, or when the turn is restricted by tool policy (tools not disabled, not a message-only reply, not a lightweight bootstrap turn). On a same-folder restricted turn there is no native filesystem environment, so native discovery cannot read the workspace and that snapshot is what carries the workspace rules instead. Neither source is guaranteed on every run.

To check whether workspace files were injected and how much of each survived truncation, use [`/context list` or `/context detail`](/concepts/context). A recorded result is measured: each file reports `OK`, `TRUNCATED`, `MISSING`, or `NATIVE/UNVERIFIED` with raw and injected character counts. Treat the other outputs as estimates, not proof — without a cached run report the commands show an on-demand estimate, and a `NATIVE/UNVERIFIED` row (native Codex project-doc delivery) reports only a local file size with `injected unknown`.

Instructions guide the model; they do not enforce anything. For restrictions that must hold — deployments, credentials, spending — use sandbox, tool policy, and scoped credentials instead of prompt rules. See [Sandbox vs tool policy vs elevated](/gateway/sandbox-vs-tool-policy-vs-elevated).

## When the checkpoint fails

1. If a reply is missing a heading, cites a message that does not exist, or is far over budget, OpenClaw asks for the checkpoint **once more**, stating what was wrong.
2. If the original request is too large or does not produce a usable checkpoint, OpenClaw makes a separate summary request with images replaced by text placeholders. To fit the request, it shortens the oldest tool results first. If it still needs room, it replaces large tool arguments with placeholders before omitting older messages. The saved conversation keeps the full arguments. This request also gets one rewrite.
3. If that also fails, **no checkpoint is written**: the history stays as it was. Each summary request that reported usage still adds a usage receipt to the transcript (never sent to the model), so session usage and cost totals include it. Before a model request, the turn continues when it still fits in the context window and stays below the history guard. Otherwise, the turn reports the compaction failure, including provider request errors such as insufficient balance. Resolve that error and retry in the same conversation; resetting the session does not fix a provider error. If nothing can be compacted, the turn reports the context limit instead. `/compact` reports the failure.

## Degraded checkpoints

A checkpoint is marked `qualityDegraded` when:

- the rewritten checkpoint fits and has every heading but still cites an unknown message;
- the summary request had to omit older messages to fit, even if the checkpoint passed validation; or
- older history remains missing after reload and no checkpoint covers it.

You see it in three places:

- The chat gets a warning even when compaction notices are off. For missing history, it says: "⚠️ Older conversation history was not in view before this summary. Saved history has not been deleted. Resend any important details that are missing." Other degraded summaries warn that older details, exact identifiers, or pending requests may be missing.
- The reply to `/compact` and `openclaw sessions compact` includes a degraded-summary warning.
- `/status` shows `🧹 Compactions: <count> · degraded history (details may be lost)` until you start a new session.

If a detail matters, ask the agent to [look it up in this session](#recovering-older-detail) or resend it. The warning does not mean the saved transcript was deleted.

## Configuration

Configure compaction under `agents.defaults.compaction` in `openclaw.json`:

| Key                                     | Default   | Meaning                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`                               | `true`    | Compact automatically before a request that would not fit. `false` keeps `/compact` and overflow recovery.                                                                                                                                                                                                                                           |
| `keepRecentTokens`                      | `20000`   | How much recent conversation stays verbatim after the checkpoint.                                                                                                                                                                                                                                                                                    |
| `timeoutSeconds`                        | `180`     | How long one compaction model request may go without progress. Streamed output resets the timer; a whole compaction stops after ten windows.                                                                                                                                                                                                         |
| `postIndexSync`                         | `"async"` | Session memory reindex after compaction: `"off"`, `"async"` or `"await"`.                                                                                                                                                                                                                                                                            |
| `notifyUser`                            | `false`   | Send short notices when compaction starts and completes, and when a memory flush fails but the reply continues.                                                                                                                                                                                                                                      |
| `maxActiveTranscriptBytes`              | unset     | History bound for runtimes that start a fresh thread from OpenClaw history, such as [Codex app-server](/plugins/codex-harness/compaction#compaction-and-transcript-mirror), and for the history a direct API model receives after a [model switch or fallback](/concepts/model-failover). Bytes or a string like `"20mb"`; `0` or unset disables it. |
| `memoryFlush.enabled`                   | `true`    | Run the memory flush before compaction.                                                                                                                                                                                                                                                                                                              |
| `memoryFlush.softThresholdTokens`       | `4000`    | Run the flush when the context is this many tokens from the compaction threshold.                                                                                                                                                                                                                                                                    |
| `memoryFlush.forceFlushTranscriptBytes` | `"2mb"`   | Also run the flush when the model-visible history reaches this size. `0` disables it.                                                                                                                                                                                                                                                                |

Compaction uses the session's own model and account.

### Compaction notices

Routine compaction is silent by default. A degraded checkpoint always produces a warning. Set `notifyUser: true` to also see when compaction starts and completes:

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

Before compaction, OpenClaw can run a silent turn that saves durable context to memory. It uses the session's model and its normal fallback chain. A failed flush does not discard history; the reply continues. See [Memory](/concepts/memory).

## Compaction vs pruning

|                  | Compaction                               | Pruning                          |
| ---------------- | ---------------------------------------- | -------------------------------- |
| **What it does** | Replaces older history with a checkpoint | Trims old tool results           |
| **Saved?**       | Yes (in session transcript)              | No (in-memory only, per request) |
| **Scope**        | Entire conversation                      | Tool results only                |

[Session pruning](/concepts/session-pruning) is a lighter complement that trims tool output without summarizing.

## Troubleshooting

**Compacting too often?** The model's context window may be small, or tool outputs may be large. Try [session pruning](/concepts/session-pruning).

**Context feels stale after compaction?** Use `/compact Focus on <topic>` to guide the checkpoint, or keep the [memory flush](/concepts/memory) on so notes survive.

**Need a clean slate?** `/new` starts a fresh session without compacting.

## Related

- [Agent loop](/concepts/agent-loop): the turn lifecycle that triggers auto-compaction.
- [Session](/concepts/session): session management and lifecycle.
- [Session pruning](/concepts/session-pruning): trimming tool results.
- [System prompt](/concepts/system-prompt): where workspace bootstrap files are injected.
- [Context](/concepts/context): how context is built for agent turns.
- [Context engines](/concepts/context-engine): pluggable context assembly.
- [Hooks](/automation/hooks/event-types): internal compaction events (`session:compact:before`, `session:compact:after`).
- [Plugin hooks](/plugins/hooks/reference#hook-catalog): typed compaction hooks (`before_compaction`, `after_compaction`).
- [Session management deep dive](/reference/session-management-compaction): advanced session and compaction details.
