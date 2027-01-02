---
summary: "The NO_REPLY silent-turn contract and the pre-compaction memory flush configuration"
read_when:
  - "You want to implement memory flushes or silent system turns"
  - "Tuning agents.defaults.compaction.memoryFlush"
title: "Silent turns and the memory flush"
---

## Silent housekeeping (`NO_REPLY`)

An agent can end a background turn without sending the user a message. To do that, its entire final reply must be uppercase `NO_REPLY`. Surrounding whitespace is ignored.

- Lowercase, punctuation, quotes, JSON, or trailing text make the reply visible.
- If the reply starts with one `NO_REPLY` line followed by more text, OpenClaw removes that line and sends the rest.
- Partial control text never appears in drafts or typing activity.
- Use it for intentional silence, not for missing output. Internal turns that require a result still need an answer.

## Pre-compaction memory flush

Before automatic compaction, OpenClaw can run a silent turn that saves important context through the selected memory provider. Memory Core writes `memory/YYYY-MM-DD.md` in the agent workspace. Other providers can use their own storage.

The flush runs after the turn, so it does not delay the answer. One-off commands wait for it. It normally runs in the turn before the one that compacts. If a turn compacts first, the session keeps a mark that notes are due, and the flush runs after that turn. While the prompt cache is alive, it reads the history the checkpoint replaced; later it reads the checkpoint and the recent messages. A failed flush is tried again after the next turn. Its prompts and replies do not appear in the conversation. A provider that rejects an oversized prompt also triggers one flush attempt before recovery compaction.

Config (`agents.defaults.compaction.memoryFlush`), full reference at [Agent defaults: compaction](/gateway/config-agents/heartbeat-compaction-and-streaming#agents-defaults-compaction):

| Key                         | Default | Notes                                                                                                                |
| --------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `enabled`                   | `true`  | Runs the flush.                                                                                                      |
| `softThresholdTokens`       | `4000`  | Gap below the compaction threshold that triggers a flush. Capped at half the window left after the reserve.          |
| `forceFlushTranscriptBytes` | `"2mb"` | Also flush once active history reaches this size. Bytes or a string such as `"2mb"`; `0` disables this trigger only. |

The flush:

- uses the active session model and its normal fallback chain. To keep memory extraction local, use a local session model and local fallbacks.
- runs at most once per compaction cycle after a reply. A later turn gets its own flush when its compaction replaces messages that the earlier flush did not read.
- runs only for embedded OpenClaw sessions. CLI backends and heartbeat turns skip it.
- is skipped by Memory Core when the session workspace is read-only (`workspaceAccess: "ro"` or `"none"`).

Gateway logs record completed, skipped, and failed recovery flushes. See [Memory](/concepts/memory) for the workspace file layout.
