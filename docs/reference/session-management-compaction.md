---
summary: "Where to find session storage, transcript, and compaction details, with a troubleshooting checklist"
read_when:
  - You need to debug session ids, transcript events, or session row fields
  - You want to change compaction or session retention settings
  - You want to implement memory flushes or silent system turns
title: "Session management deep dive"
---

The Gateway holds all session state. In remote mode, the session database is on the remote host, so your local Mac's files do not show what the Gateway uses.

For an introduction, read [Session management](/concepts/session) and [Compaction](/concepts/compaction). For details, open the page that matches your task:

| Page                                                                                         | Read it when                                                                                     |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [Session state on disk](/reference/session-management-compaction/store)                      | The two persistence layers and the per-agent paths on the Gateway host.                          |
| [Store maintenance and retention](/reference/session-management-compaction/maintenance)      | `session.maintenance` keys, disk-budget cleanup, cron retention, and the SQLite downgrade path.  |
| [Session keys, ids, and transcript events](/reference/session-management-compaction/schema)  | `sessionKey` patterns, `sessionId` lifecycle, `SessionEntry` fields, and transcript entry types. |
| [Compaction behavior and settings](/reference/session-management-compaction/compaction)      | What compaction does, when it runs, its settings and providers, and where it surfaces.           |
| [Silent turns and the memory flush](/reference/session-management-compaction/housekeeping)   | The `NO_REPLY` contract and `agents.defaults.compaction.memoryFlush`.                            |
| [Session transcript working sets](/reference/session-management-compaction/resident-history) | Proposed worker-owned acquisition, resident budgets, and history-reader migrations.              |

## Where each section moved

Older links to this page land here. Open the page that holds the content:

- <a id="two-persistence-layers" /><a id="on-disk-locations" />[Session state on disk](/reference/session-management-compaction/store)
- <a id="store-maintenance-and-disk-controls" /><a id="cron-sessions-and-run-logs" />[Store maintenance and retention](/reference/session-management-compaction/maintenance)
- <a id="downgrading-after-the-sqlite-flip" />[Downgrading](/reference/session-management-compaction/maintenance#downgrading-after-the-sqlite-flip)
- <a id="session-keys-(sessionkey)" /><a id="session-keys-sessionkey" /><a id="session-ids-(sessionid)" /><a id="session-ids-sessionid" /><a id="session-store-schema" /><a id="transcript-event-structure" />[Session keys, ids, and transcript events](/reference/session-management-compaction/schema)
- <a id="context-windows-vs-tracked-tokens" /><a id="compaction%3A-what-it-is" /><a id="compaction-what-it-is" /><a id="chunk-boundaries-and-tool-pairing" /><a id="compaction-settings" /><a id="user-visible-surfaces" />[Compaction behavior and settings](/reference/session-management-compaction/compaction)
- <a id="when-auto-compaction-happens" />[When compaction happens](/reference/session-management-compaction/compaction#when-compaction-happens)
- <a id="silent-housekeeping-(no_reply)" /><a id="silent-housekeeping-no_reply" /><a id="pre-compaction-memory-flush" />[Silent turns and the memory flush](/reference/session-management-compaction/housekeeping)

## Troubleshooting checklist

- **Session key wrong?** Confirm the `sessionKey` in `/status`. See [Session management](/concepts/session).
- **Sessions or history missing?** Confirm the Gateway host and the store path from `openclaw status`.
- **Compaction too often?** Check that the model's context window is large enough, and reduce old tool results with session pruning.
- **Every prompt overflows on a small local model?** Confirm the provider reports the correct context window.
- **Silent turns leaking?** The whole final reply must be uppercase `NO_REPLY`. Lowercase, punctuation, quotes, or other text makes it visible. See [Silent housekeeping](/reference/session-management-compaction/housekeeping#silent-housekeeping-no_reply).

## Related

- [Session management](/concepts/session)
- [Session pruning](/concepts/session-pruning)
- [Context engine](/concepts/context-engine)
- [Agent config reference](/gateway/config-agents)
