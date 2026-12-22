---
summary: "Proposed change to how active sessions load older transcript history, and what it could mean for plugin authors"
read_when:
  - Your plugin reads session history through ReadonlySessionManager
  - Your provider plugin uses getCustomEntries for replay
title: "Session transcript working sets"
---

**Status: proposed design.** Nothing on this page needs action. It adds no configuration and changes no stored data, retention, or permissions.

An active session can keep more transcript history in memory as it grows. The proposal is to keep only the current context in memory and load older history from SQLite when an operation asks for it.

<a id="current-boundary" />
<a id="resident-snapshot" />
<a id="oversized-entries-and-cleanup" />

## What stays the same

- The full transcript stays in SQLite. See [Session state on disk](/reference/session-management-compaction/store).
- Compaction, replay, redaction, and tool-call pairing keep their current behavior.
- Incognito sessions stay in memory and end when the Gateway restarts.

<a id="proposed-asynchronous-operations" />
<a id="consumer-cutover" />
<a id="sdk-and-incognito-migration-boundaries" />
<a id="first-slice-and-completion-evidence" />

## What could change for plugins

These readers are synchronous today and can return complete history:

| API                                             | Proposed direction                         |
| ----------------------------------------------- | ------------------------------------------ |
| `ReadonlySessionManager` entry and tree readers | Add an awaited way to read older history.  |
| `ProviderReplaySessionStateV2.getCustomEntries` | Replace with an awaited, versioned reader. |

The existing signatures have not changed. Awaited writes are already available; see [Await provider replay metadata](/plugins/sdk-migration/how-to-migrate#await-provider-replay-metadata).

## Related

- [Session management deep dive](/reference/session-management-compaction)
- [Plugin SDK migration](/plugins/sdk-migration)
