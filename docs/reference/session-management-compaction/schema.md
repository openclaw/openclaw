---
summary: "sessionKey patterns, sessionId lifecycle, SessionEntry fields, and the transcript event stream"
read_when:
  - "You need to debug session ids, transcript events, or session row fields"
  - "Reading or writing SessionEntry fields, forks, or transcript entry types"
title: "Session keys, ids, and transcript events"
---

## Session keys (`sessionKey`)

A `sessionKey` identifies which conversation a message belongs to. Routing rules: [Session management](/concepts/session).

| Pattern                      | Example                                                     |
| ---------------------------- | ----------------------------------------------------------- |
| Main/direct chat (per agent) | `agent:<agentId>:main`                                      |
| Group                        | `agent:<agentId>:<channel>:group:<id>`                      |
| Room/channel (Discord/Slack) | `agent:<agentId>:<channel>:channel:<id>` or `...:room:<id>` |
| Cron                         | `cron:<job.id>`                                             |
| Webhook                      | `hook:<uuid>` (unless overridden)                           |

## Session ids (`sessionId`)

Each `sessionKey` points at a current `sessionId`, which identifies the transcript that continues the conversation.

| Event                                                       | Effect on `sessionId`                                                                                                   |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `/new`, `/reset`                                            | Keeps the id and records a reset boundary. A session that does not exist yet gets a new id.                             |
| No automatic reset (default)                                | Keeps the id.                                                                                                           |
| Daily reset (`session.reset.mode: "daily"`)                 | Keeps the id. The first message after `session.reset.atHour` (local hour, default `4`) records a reset boundary.        |
| Idle reset (`session.reset.mode: "idle"` and `idleMinutes`) | Keeps the id. The first message after the idle window records a reset boundary. With both set, the first wins.          |
| Heartbeats, cron wakeups, exec notifications                | Keep the id and do not count as activity. A visible automation result delivered to the conversation counts as activity. |

ACP sessions are an exception: when a chat message triggers a daily or idle reset, the session gets a new id.

### Forks

- **Automatic forks** are used for threads and subagents. If the active branch is over 100K tokens, the child starts with isolated context instead. This limit is not configurable.
  - Visible subagents copy the whole active branch.
  - New channel threads, other subagents, including those bound to a chat thread, and voice consults copy only the current model context: the latest compaction summary or reset, any messages it kept, and everything after it. Earlier messages stay in the parent session. The whole branch is copied when it cannot be shortened safely, for example if it has no compaction or reset, if a plugin context engine is selected, if the session is incognito, or if imported messages are stored out of order. These shorter copies also keep custom entries that plugins saved earlier. For subagents and voice consults, all of these older entries are left out if there are more than 10,000, if the copy would exceed 16 MiB, or if older parts of the chat aren't indexed.
- **Operator forks**: `sessions.create { parentSessionKey, fork: true }` branches from the parent's current state.
  - It is refused while the parent has an active run. Add `forkFrom: "last-completed"` to copy only through the last completed assistant message.
  - Add `surface: "side-chat"` to copy only the current model context: the latest compaction summary or reset, any messages it kept, and everything after it. The whole branch is copied when it cannot be shortened safely, for example if it has no compaction or reset, if the session is incognito, or if imported messages are stored out of order.
  - It is rejected when the history is too large for the child's model.
  - The child inherits the parent's model unless you pass one. The response sets `forkedFromParent`, and token counters start fresh.
- **Shared forks**: with experimental [`session.transcriptStorage: "v2"`](/gateway/config-agents/sessions), a fork that can share its parent's history keeps the whole branch, including messages from before a compaction or reset.
- **Message forks**: `sessions.fork { sessionKey, entryId }` creates a child from the history before the selected user message and returns that message for editing. The parent is unchanged. A fork of an incognito session is also incognito, and a Gateway restart removes both. See [Rewind and fork](/web/control-ui/chat#rewind-fork-and-versions).

## Session store schema

Session rows are `SessionEntry` values in the agent's SQLite database. Key fields (not exhaustive):

| Field                                                                            | Meaning                                                                                                                                                        |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionId`                                                                      | Current transcript id.                                                                                                                                         |
| `sessionStartedAt`                                                               | When the session started or was last reset. Used for daily reset.                                                                                              |
| `lastInteractionAt`                                                              | Last user or channel interaction, or visible automation result. Used for idle reset.                                                                           |
| `lastActivityAt`                                                                 | Last completed run that counts as unread activity (user, channel, and cron runs).                                                                              |
| `updatedAt`                                                                      | Last change to the row. Used for listing and pruning, not for reset or activity.                                                                               |
| `archivedAt`                                                                     | Set when archived. The transcript stays intact and the session leaves normal lists.                                                                            |
| `pinnedAt`                                                                       | Legacy shared pin. Archiving clears it. Personal pins live in [personal navigation storage](/web/control-ui/sessions-and-sidebar#personal-navigation-storage). |
| `snoozedUntil`, `snoozedAt`                                                      | Snooze state. See below.                                                                                                                                       |
| `lastReadAt`, `markedUnreadAt`                                                   | Read state. See below.                                                                                                                                         |
| `chatType`                                                                       | `direct`, `group`, or `room`.                                                                                                                                  |
| `label`                                                                          | Custom name. Always wins. Clear it with `sessions.patch { label: null }` to return to automatic naming.                                                        |
| `autoLabel`                                                                      | Automatic device label, shown when there is no `label` or `displayName`. Duplicates are allowed; `null` clears it.                                             |
| `subject`, `groupChannel`, `space`, `displayName`                                | Group and channel labels. `displayName` also holds generated titles.                                                                                           |
| `thinkingLevel`, `verboseLevel`, `reasoningLevel`, `elevatedLevel`, `sendPolicy` | Per-session overrides.                                                                                                                                         |
| `providerOverride`, `modelOverride`, `authProfileOverride`                       | Model selection.                                                                                                                                               |
| `inputTokens`, `outputTokens`, `totalTokens`, `contextTokens`                    | Token counters. Best effort; they depend on the provider.                                                                                                      |
| `compactionCount`                                                                | Completed compactions since the last reset on the current branch.                                                                                              |
| `memoryFlushAt`, `memoryFlushCompactionCount`                                    | Time and compaction count of the last memory flush.                                                                                                            |
| `sessionFile`                                                                    | Legacy marker for migration and archives.                                                                                                                      |

All timestamps are epoch milliseconds. The Gateway can rewrite rows while sessions run, so change them through RPC. For file-backed installs, [migrate](/reference/session-management-compaction/store#migrate-legacy-session-files) instead of editing `sessions.json`.

**Snooze.** `sessions.patch { snoozedUntil }` takes a future positive integer, or `null` to wake the session. It requires `expectedSessionId`. Snoozing hides the session from the Control UI's Active sidebar and does not stop its work. A user or channel message, or a completed run that counts as activity, clears it. Archiving also clears it. The fields can stay on the row after they expire, so compare the time yourself.

**Unread.** `sessions.patch { unread: false }` records a read. `unread: true` marks the session unread until it is next opened or explicitly read. Rows also expose a derived `unread` boolean. Sessions that were never read report `unread: false`. When your client marks sessions read automatically, send `expectedMarkedUnreadAt` (`null` means no marker), so that it does not clear a newer unread mark set elsewhere.

### Codex threads

OpenClaw lists only Codex threads that are not archived. You can archive an `idle` or `notLoaded` thread on the Gateway host after confirming that no other Codex process uses it. OpenClaw cannot check that for you. Active threads, threads in error, and threads on paired nodes cannot be archived. Unarchive a thread in a Codex client.

## Transcript event structure

The event stream is append-only:

- The first entry is the session header: `type: "session"`, `id`, `cwd`, `timestamp`, and optional `parentSession`.
- Every later entry has an `id` and a `parentId`, which form a tree.

| Entry type       | Meaning                                                                                        |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| `message`        | User, assistant, or `toolResult` message.                                                      |
| `custom_message` | Message added by an extension that enters model context. `display: false` hides it in the TUI. |
| `custom`         | Extension state that does not enter model context.                                             |
| `compaction`     | Compaction summary with `firstKeptEntryId` and `tokensBefore`.                                 |
| `reset`          | Start of a fresh history window. Can keep messages from `firstKeptEntryId`.                    |
| `branch_summary` | Summary written when navigating a tree branch.                                                 |

Rewrites, such as tool-result truncation, chat edits, and a context engine's `rewriteTranscriptEntries()`, append the changed messages again under new ids. Each copied `message` carries `supersedesEntryId`, the id of the entry it replaced. Follow the chain to find the original. Older rewrites can lack this field.

After a reset, history shows the retained messages and everything later. After a compaction, history still shows the full current window, while model context starts from the checkpoint.

### Read model context from code

Use these `SessionManager` methods to read a stored session:

| Method                                                   | Returns                                                                                                                                                                     |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `openModelContextAsync(target, { admission?, signal? })` | A detached, read-only view of model context. Preferred, because it does not block the Gateway.                                                                              |
| `openModelContext()`                                     | The same view for synchronous callers.                                                                                                                                      |
| `readSessionContext(target, read, { admission? })`       | Calls `read(messages, header)` with a lazy iterable of full messages. Do not keep the iterable after `read` returns. A missing store gives an empty iterable and no header. |

The model-context view leaves out storage-only prompt text and tool-result details. An `admission` excludes the current user message and later events. `openModelContextAsync` rejects when its signal is canceled or the history is rewritten during the read.
