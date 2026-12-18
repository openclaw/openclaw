---
summary: "CLI reference for `openclaw memory` (status/index/reset/search/forget/session-backfill)"
read_when:
  - You want to index or search semantic memory
  - You're debugging memory availability or indexing
  - You want to preview, apply or roll back a session import
  - You need to delete provenance-tracked memories derived from specific sessions or participants
title: "Memory"
doc-schema-version: 1
---

# `openclaw memory`

Manage semantic memory indexing, search, and
provenance-based deletion.
Provided by the bundled `memory-core` plugin. `plugins.slots.memory` selects
`memory-core` by default. Other memory plugins expose their own CLI namespaces.

`search` and `session-backfill` route through the local Gateway when it is running. A routed import stays with that Gateway until it finishes. If the running Gateway supports only staging, update or restart it before importing. The CLI does not fall back to a local write. Other commands and imports with `--archive-files` require
the local Gateway to be stopped. Diagnostics and previews can initialize writable
stores. Stop the Gateway through its service
owner, run the command, then restart it. Commands refuse before opening those
stores when a Gateway owns the state directory; offline execution retains
exclusive ownership through manager and worker cleanup. The provider health
returned by `memory.status` RPC is different from the CLI's aggregate index,
source, and embedding diagnostics.

For Memory Core, `memory.status` reports coverage from the stored index. A clean,
complete or empty index can be ready before that request initializes embeddings.
Dirty, incomplete, unverified, or known degraded state still produces a warning.
Use `doctor.memory.status` with `probe: true` to check the live embedding provider.

When another plugin owns the memory slot:

- `memory status` reports the selected provider's id and health (opened with
  host status authority) instead of Memory Core's own
  index. `--json` returns
  `[{"agentId","provider","health","memoryCore":"consolidation-sidecar"}]`.
  `--deep` and `--index` exit with code 1 because they inspect
  Memory Core's own index. With `--json`, these refusals return the standard
  [CLI JSON failure envelope](/cli#json-failures).
- `memory search` exits with code 1 and names the slot owner instead of
  searching the sidecar index.
- `index`, `reset`, and `forget` keep working on
  Memory Core's sidecar index and print a notice saying so (on stderr with
  `--json`). `forget --json` also adds `"provider"` (the slot owner) and
  `"memoryCore":"consolidation-sidecar"` to its report: the selected plugin's
  memories were not deleted.

Related: [Memory](/concepts/memory) concept,
[Memory config reference](/reference/memory-config), [Memory Wiki](/plugins/memory-wiki),
[wiki](/cli/wiki), [Plugins](/tools/plugin).

## JSON availability

With `--json`, `search` reports when the memory backend is
unavailable before any work runs:

- Disabled memory returns `{"agentId":"main","status":"disabled"}` with a successful exit.
- Backend acquisition failures return the standard `{"ok":false,"error":{"type":"cli_error","message":"..."}}` envelope, plus `agentId`, and exit with code 1.

Invalid command input and errors during command execution also use the standard
[CLI JSON failure envelope](/cli#json-failures) and exit with code 1. The failure
message explains the command error; human-readable diagnostics stay on stderr.

Handle these outcomes before reading the command's normal result fields. An
enabled search with no matches still returns `{"results":[]}`. `status --json`
keeps its aggregate array of available agents, including `[]` when all are
disabled; acquisition failures still set a nonzero exit code.

## `memory status`

```bash
openclaw memory status [--agent <id>] [--deep] [--index] [--json] [--verbose]
```

Without `--agent`, runs for every agent in `agents.entries`; if no agent list is
configured, falls back to the default agent.

| Flag        | Effect                                                                                                                                                                                                                                                                            |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--deep`    | Check vector-store, embedding-provider, and semantic-search readiness (implies extra provider calls). Plain `memory status` stays fast and skips this; a complete persisted index is shown as `indexed (unprobed)`, while unknown vector/semantic state means it was not checked. |
| `--index`   | Reindex if the store is dirty. Implies `--deep`.                                                                                                                                                                                                                                  |
| `--json`    | Print JSON.                                                                                                                                                                                                                                                                       |
| `--verbose` | Emit detailed per-phase logs.                                                                                                                                                                                                                                                     |

With `--index`, the embedding probe runs before indexing. In JSON, `embeddingProbe`
records that check; `status.vector.semanticAvailable` reports readiness after indexing
when known.

With local llama.cpp embeddings, `--deep` and `--index` also show available
server, model, capability, and endpoint diagnostics.

In the Control UI, **Memory → Overview → Test** checks embedding readiness on
demand. The Gateway reuses the result for 30 seconds, including across page
reloads. After it expires, **No recent check** means readiness needs a fresh
check, not that embeddings have failed. Reloading the page does not probe the
provider. CLI `memory status --deep` runs in a separate process and does not
refresh the Gateway's readiness cache.

Status also lists any extra search paths from `memory.search.extraPaths`.
Storage diagnostics show the shared agent database file, WAL, reusable free pages,
and retained embedding-cache payload bytes and entry count, including when the cache
is disabled. Per-source text-plus-embedding totals describe indexed chunks only.
These figures overlap: do not add payload or reusable bytes to the file sizes.
The database also holds sessions and other agent state; the WAL can contain newer
pages not yet checkpointed into the main file. JSON exposes these facts under
`status.storage`. Byte inspection runs only for explicit diagnostics, not normal
memory searches.
For providers that discover their default model at initialization, plain status
defers model identity checks until that model is known. Use `--deep` to initialize
the provider and verify the model and provider settings against the existing index.

Session eligibility excludes unindexed transcripts whose parsed content is
entirely system-generated, matching the indexer's admission rules. These
transcripts do not keep status dirty; later user content makes them eligible
for indexing again.

## `memory index`

```bash
openclaw memory index [--agent <id>] [--force] [--verbose]
```

Same per-agent scoping as `status`. `--force` runs a full reindex instead of
an incremental one. `--verbose` prints per-agent provider, model, sources, and
extra-path details before showing indexing progress. The completion message
reports the indexed file count. An empty corpus is a successful no-op: the
command reports the resolved workspace path and that nothing was indexed, and
leaves the missing `memory/` directory for the first memory write to create.
An index request that joins an active pass also processes newly observed
memory-file changes before reporting completion.

`memory index` and `memory status --index` report indexing failures and exit with
code 1, including local embedding failures recorded during the sync. When a
configured embedding fallback takes over, explicit indexing finishes rebuilding
with that provider before reporting success. Keyword-only indexing still succeeds.
If vectors are enabled but unavailable, `memory index` warns that vector recall
is degraded. Background keyword-search fallback is unchanged.

Offline indexing can use the OpenAI key saved by reference during onboarding.
If an earlier run built a keyword-only index instead, stop the Gateway and rerun
`openclaw memory index --agent main` with the referenced key available.

Internal Active Memory recall, dreaming-narrative, cron, and heartbeat session transcripts are
excluded from indexing, including retained compressed narrative archives whose
original sessions are no longer active. Sessions previously selected by
`memory forget` also remain excluded. `--force` removes stale index records for
both groups without reindexing their retained transcripts. Ordinary retained,
reset, and deleted user-session archives remain eligible until explicitly
targeted.

Recognizable Active Memory recall helpers are also excluded from existing search
indexes before result limits are applied. Ordinary synchronization removes their
stale index records without `--force` or re-embedding unchanged conversations.
Historical transcripts without a recognizable helper identity remain eligible.

When a memory file changes, indexing can reuse unchanged chunks from the published
index of that same file and source, even when their line numbers shift or the
embedding cache is disabled. Reuse requires matching provider settings, model, input
format, and vector dimensions; conflicting published vectors are embedded again
unless the cache already holds a valid match. This does not remove existing cache
rows or change cache retention.

Full rebuilds wait for temporary database cleanup before reporting completion.
Searches remain available against the published index while a rebuild finishes.
File removal runs asynchronously so cleanup does not block the Gateway event loop.
On `SIGINT` or `SIGTERM`, the CLI reports the signal and waits for admitted work
and cleanup before exiting (130 or 143 respectively). An admitted rebuild can
finish during shutdown; an incomplete or failed rebuild never replaces the
published index.
SQLite background rebuilds retain completed work when foreground activity interrupts
indexing. The next sync resumes the rebuild, incorporating source changes before
publishing the complete index. Closing the memory owner or restarting the Gateway
discards this unfinished work. PostgreSQL rebuilds restart after an interruption.

When an embedding provider rate-limits indexing, each embedding operation gets
up to five attempts. Retries honor valid provider cooldown hints, capped at
60 seconds per wait. Other transient errors keep the shorter three-attempt
budget. Permanent quota errors without a cooldown hint stop that operation.
The verbose output shows each retry wait.

For OpenAI and OpenAI-compatible embeddings, set
`OPENCLAW_DEBUG_MEMORY_EMBEDDINGS=1` to log remote request counts, HTTP status,
response sizes when provided, and vector shape. These diagnostics omit headers,
URLs, input text, and vector contents. Validation errors identify the provider,
model, batch size, and rejected condition. A rejected batch still aborts indexing;
full rebuilds publish only a complete index.

Interactive `memory_search` keeps three attempts and at most eight seconds of
total retry sleep within the agent tool's 30-second deadline. A cancelled caller
interrupts its retry wait.

A tool-owned deadline allows an immediate `memory_search` retry. Genuine provider
failures still pause memory-corpus searches for up to 60 seconds; wiki-only searches
remain independent of that cooldown.

After an OpenClaw index-format upgrade, the first search rebuilds the index before
returning results. Rebuilding can take longer, and the search result discloses
possible costs from the configured embedding provider. An index written by a
newer OpenClaw version remains paused; upgrade OpenClaw or reindex explicitly.
Later searches reuse the repaired index;
status inspection alone does not rebuild it.
Concurrent searches wait for the active repair. A slow repair can exceed the
interactive tool's deadline; the tool reports unavailability while admitted
index work finishes. If a format repair fails before publication, search reports
the recorded sync error and retains the prior index. Use `memory status --deep`
to inspect that failure before retrying.

If status reports an index identity warning after changing embedding settings,
check the affected agent's provider, model, sources, and extra paths, then rebuild:

```bash
openclaw memory status --deep --agent <id>
openclaw memory index --force --agent <id>
openclaw memory status --agent <id>
```

`openclaw memory status --index --agent <id>` also rebuilds an incompatible index.
Both repair commands replace the derived memory index while preserving other agent
state. Use `--agent` to limit the repair to the affected agent.

<Warning>
The default `openclaw-agent.sqlite` database also contains stored sessions,
transcripts, and other durable agent state. Never delete it or its `-wal`,
`-shm`, or `-journal` sidecars to reset a memory index. Use `memory index --force`
to rebuild, or [`memory reset`](/cli/memory#memory-reset) to clear the derived index and
embedding cache; see
[Safe index recovery](/concepts/memory-builtin#safe-index-recovery).
</Warning>

## `memory reset`

Clear the builtin memory index and embedding cache without deleting sessions,
transcripts, or memory files.

```bash
openclaw memory reset [--agent <id>] [--yes]
```

Same per-agent scoping as `status` and `index`: without `--agent`, reset runs for
every configured agent, falling back to the default agent when no list is
configured. The command asks for confirmation. `--yes` skips the prompt and is
required in a non-interactive terminal.

Reset atomically clears memory-owned derived content and cached embeddings in
the selected agent database (SQLite or PostgreSQL), retaining required revision
bookkeeping. SQLite recreates the derived tables; PostgreSQL retains their
definitions and deletes the derived rows. Non-memory
database tables and memory source files remain untouched. An agent with no index
is a successful no-op. Reset coordinates with existing memory maintenance and
does not restart the Gateway; a running Gateway can reindex retained sources
afterward. If indexing is busy, let it finish and retry reset.

Rebuild from retained sources afterward:

```bash
openclaw memory reset --agent main --yes
openclaw memory index --agent main
```

Reset does not shrink the database file or restore data already lost by deleting
it. To reclaim disk space, follow [disk-space recovery](/concepts/memory-builtin#reclaim-disk-space)
before rebuilding. It is not a privacy purge: use [`memory forget`](/cli/memory#memory-forget) to remove
tracked memory derived from selected sessions and prevent re-ingestion.

## `memory search`

```bash
openclaw memory search [query] [--query <text>] [--agent <id>] [--max-results <n>] [--min-score <n>] [--json]
```

- Query: positional `[query]` or `--query <text>`. If both are set, `--query`
  wins. The selected query must contain non-whitespace text.
- `--agent <id>`: defaults to the default agent (not the full agent list).
- `--max-results <n>`: cap result count (positive integer).
- `--min-score <n>`: filter out matches below this score.

Routine indexing can continue after search returns and does not add a warning.
Standalone searches print results from the available index, then finish pending
indexing before exiting so the next search can see file edits. When routed through
the Gateway, results arrive before that indexing finishes; the Gateway keeps the
request's resources alive until it settles.
If automatic indexing failed, or the index identity is incompatible, human
output warns that matches may be incomplete. With `--json`, the response adds
`stale: true`, plus `warning` and `action` fields. Treat an empty `results`
array as authoritative only when `stale` is absent.

If recording a search for later memory promotion fails, search still returns
its matches with a warning naming the recording error.

The Control UI's Memories tab shows the same warning and recovery guidance
alongside stale search results, and clears them after a fresh search.

## `memory forget`

Remove identifiable memory artifacts derived from selected sessions and record
those sessions as forgotten in one agent's store. See
[Memory provenance and deletion](/concepts/memory-provenance) for the
relationship between lineage, admission policy, and deletion coverage.

<Warning>
This command deletes immediately unless `--dry-run` is set. There is no
confirmation prompt or `--apply` flag. Source session transcripts are retained.
</Warning>

Start with a preview:

```bash
openclaw memory forget --agent <agent-id> --session <id-or-key> --dry-run --json
openclaw memory forget --agent <agent-id> --hook-source gmail --dry-run --json
openclaw memory forget --agent <agent-id> --participant <actor-id> --dry-run --json
openclaw memory forget --agent <agent-id> --channel telegram --chat-type group --dry-run --json
```

After checking the report, repeat the intended command without `--dry-run`.

| Flag                       | Effect                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `--agent <id>`             | Select one agent. Defaults to the default agent, not all agents.                                               |
| `--session <id-or-key>`    | Select by session ID or key; repeatable.                                                                       |
| `--hook-source <source>`   | Select live sessions with this recorded external-content hook source; repeatable.                              |
| `--participant <actor-id>` | Select live sessions with this recorded participant actor ID; repeatable.                                      |
| `--channel <id>`           | Match the recorded channel plugin ID across accounts. Requires `--chat-type`.                                  |
| `--chat-type <type>`       | Match the recorded chat type (`direct`, `group`, or `channel`). Requires `--channel`.                          |
| `--since <date>`           | Include sessions created on or after the date. Use an ISO timestamp with a timezone for an unambiguous cutoff. |
| `--dry-run`                | Compute a report without changing memory files, indexes, plugin state, or forgotten-session records.           |
| `--json`                   | Print the full report as JSON.                                                                                 |

### Session selection

To select Telegram groups, use `--channel telegram --chat-type group`. Both
recorded fields must match exactly. This selects groups across all Telegram
accounts for the chosen agent. It leaves Telegram DMs, groups on other channels,
and sessions missing either field out of the selection. Archive-only sessions
lack these fields. Use an explicit session ID or key for those archives.

Supply each flag in the pair once. You can narrow the selection with `--since`.
You cannot combine the pair with `--session`, `--hook-source`, or `--participant`.

Alternatively, supply one or more session, hook-source, or participant
selectors. These combine with **OR** across repeated values and selector types,
subject to `--since`. Matching uses recorded identifiers. A participant selector
selects the whole session, including other participants' contributions.

`--participant` intentionally matches raw actor IDs across identity namespaces;
it is not a profile-only selector. The report's `participantMatches` shows the
typed identities matching each requested ID, including ambiguous matches.
Review these identities and the selected whole sessions in `--dry-run --json`
before deleting. Profile merges do not silently reinterpret a raw selector.

Explicit IDs and keys resolve against live sessions and retained archives in
the configured `session.store`, including custom and shared stores. Matching
remains scoped to the selected agent.
The report labels each result `live`, `archived`, or `unresolved`. An
unresolved explicit value is recorded literally as a session ID for future
exclusion; it does not prove that the requested session was found. IDs match
exactly and case-sensitively, including when matching retained archive names.
An abbreviation does not select a longer session ID.

Hook-source and participant selectors require live metadata; archived-only
records do not retain those facts. Select those archives by full ID or key.
Hook-source matching is exact: IMAP uses `email`, Gmail hooks use `gmail`, and
generic webhooks use `webhook`. Older retained records containing only a coarse
`webhook` classification cannot distinguish IMAP from a generic webhook when
the original exact source is gone; select those sessions by full ID instead.
`--since` uses the live session's creation time or the archive's creation time,
not individual message timestamps. Unresolved explicit IDs have no timestamp
and remain selected.

### Read the report

| Field                              | Meaning                                                                                                                                              |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`, `dryRun`                | Store selected and whether this was a preview.                                                                                                       |
| `sessionIds`, `sessionResolutions` | Selected IDs and how each resolved; a resolution may also include `sessionKey`.                                                                      |
| `entryKeys`                        | Entry keys with at least one origin in the selected sessions.                                                                                        |
| `mixedLineageEntryKeys`            | Selected entries that also have unselected origins; they are removed whole.                                                                          |
| `untargetableEntryKeys`            | Promotion markers found without origin rows in this agent's store. This does not enumerate unmarked prose.                                           |
| `curatedWrites`                    | Files to review, with `relativePath` and `observedAt` (Unix milliseconds). Includes supported recorded write attempts, which may not have succeeded. |
| `artifacts`                        | Counts of matching files, entries, lines, and store rows described below.                                                                            |
| `refusals`                         | Historical consolidation highlights needing manual review. An empty list does not establish complete deletion coverage.                              |

Preview and apply use the same matching logic, but each reads current state;
a preview is not an immutable plan or a lock on subsequent writes. Apply
coordinates with the memory plugin's staging and file mutations. It rechecks
selected lineage after preparation and refreshes the plan if it changed, while
retaining entries already identified as belonging to the selected sessions. Indexing
discards stale results instead of restoring purged chunks or cached embeddings;
rerun an index command that reports a source change. Direct agent edits and
external writers do not share that lock, so pause them during a sensitive
cleanup. Rerun the preview afterward. An empty selection or zero counts do not
prove that no related data remains.

### If deletion fails

Deletion is not one transaction across files and stores. Index and plugin-state
cleanup, including rewrite backups, runs before memory-file edits; corpus and
origin evidence is removed last so a retry can identify remaining artifacts.
If a purge fails, resolve the reported storage or filesystem error and rerun
the same command with the same selectors. Do not remove its corpus or origin
records manually. After it succeeds, repeat the command with `--dry-run` to
review what remains.

### Artifacts removed

The purge removes matching promotion-marker entries and session-reference
sections from scanned memory files, selected session-corpus lines, and
selected-session transcript index chunks. It clears associated full-text and
vector rows, matching short-term state, ingestion seen-hash scopes, and origin
rows. If an upgrade has not yet removed obsolete Dreaming rewrite backups, Forget scrubs matching content from them.

For a nonempty session selection, Forget also clears the selected agent's entire
embedding cache, including results retained from unfinished index rebuilds. Those
results may not yet be linked to published index chunks. Unrelated published
index entries remain usable, but later indexing may need to regenerate their
cached embeddings. The dry-run report includes the whole-cache removal count;
a dry run or an empty session selection does not clear the cache.

Previously promoted entries retain their session origins so Forget can still find them after [Dreaming cleanup](/concepts/memory#existing-dreaming-data).
In a shared workspace, a later purge for another agent also checks its indexed
snapshots, even when the first purge already removed the shared file content.

It also clears stale index records for internal dreaming-narrative, cron, or
heartbeat sessions when the selection is nonempty. Index cleanup can therefore
include more than the selected sessions, and all chunks from a changed memory
file may be invalidated for later reindexing.

The `artifacts` counters are:

- `memoryFiles`, `memoryEntries`, `memoryLines`: changed memory files,
  removed marked entries or session-reference sections, and extra whole lines
  containing exact selected corpus snippets.
- `sessionCorpusFiles`, `sessionCorpusLines`: changed corpus files and
  removed corpus lines.
- `indexChunks`, `indexSources`, `ftsRows`, `vectorRows`,
  `embeddingCacheRows`: removed index and cache records.
- `shortTermEntries`, `seenHashScopes`, `backups`, `originRows`: removed
  short-term entries and deduplication scopes, rewritten backup records, and
  deleted source-origin rows.

Entries with mixed lineage are deleted whole; the command does not rewrite
them to preserve only unselected contributions. Surviving sources may support
new entries later, but regeneration is not guaranteed.

### Readmission and retained data

A real purge records the selected session IDs as forgotten in the agent's
selected database before removing artifacts. Transcript indexing, including `memory index --force`, checks those records. Repeating the purge does not remove the exclusion, and
removing an admission-policy rule does not undo it. Future sessions with new
IDs are not excluded by a previous purge.

If you joined imports from different sessions on one Markdown line, preview and Forget stop before changing any data. Split the imports onto separate lines, keeping each excerpt with its marker, then retry.

Historical session-backfill diary facts and reflections carry entry markers and
source origins, including REM previews and diary blocks left by a failed apply.
Forgetting removes each matching line, including transformed or combined claims;
unrelated lines remain. Historical unmarked backfill text has no reconstructed lineage.
Exact corpus quotations in dream diaries such as `DREAMS.md` and
`memory/dreaming/**/*.md` can be removed as whole lines. Untracked paraphrases
cannot be reliably attributed and remain.

A `curatedWrites` record alone does not delete a file or its freeform edits.
The latest file-level write-observer record and supported `write`, `edit`,
and `apply_patch` calls in retained transcripts identify files to review.
This is not a complete audit of shell writes or external editors. A reported
file may still be changed by the separate marker, session-reference, or
exact-quotation cleanup.

<Warning>
Entries staged before source-session tracking may lack origin rows and remain
after a purge; review them separately.
Rewrite backups whose origin rows were already lost also require separate
review; this does not automatically repair earlier incomplete purges.
`untargetableEntryKeys` does not enumerate every untracked candidate or memory.

Source transcripts, retained archives, other agents' indexes, exports, and
external backups also require separate review. In particular,
[session deletion](/cli/sessions#delete-sessions) ordinarily retains a
deleted-transcript archive; it is not an erasure of every conversation copy.
</Warning>

## `memory session-backfill`

Preview trusted excerpts from retained conversations, oldest unprocessed day first. Nothing is imported until you choose **Apply** in **Import memory → From past sessions** or pass `--apply`.

```bash
openclaw memory session-backfill --agent main --from 2026-01-01 --to 2026-01-31
openclaw memory session-backfill --agent main --from 2026-01-01 --to 2026-01-31 --apply --json
openclaw memory session-backfill --agent main --rollback
```

Dates are inclusive in `agents.defaults.userTimezone` or the local timezone. If you previously set a different `dreaming.timezone`, messages near midnight may fall on a different day. Preview without `--apply` and widen `--from` and `--to` to include adjacent days if needed. Upgrading does not change your user timezone.

`--limit-days` limits each batch to 92 days by default. Preview returns one bounded batch; `--apply` continues until the selected range is exhausted. `--json` reports counts and sample excerpts. Repeating an import skips processed messages. For compatibility, JSON still includes `rem: false`, `writtenDiaryEntries: 0`, `replacedDiaryEntries: 0`, and `rollback.removedDiaryEntries: 0` on rollback. Imports no longer write or remove diary entries.

Only eligible owner and agent messages are included. Tool output, untrusted turns, forgotten sessions, and [excluded sources](/reference/memory-config#memory-admission-policy) stay out. `--archive-files <path...>` can inspect external transcripts offline, but ownership claims in those files do not make them trusted.

Imported excerpts are ordinary workspace Markdown under `memory/session-backfill/<agent-id>/YYYY-MM-DD.md`. Memory Core indexes them even when session search is off. Knowledge searches its own vault, not these files. If file watching is disabled, run `openclaw memory index --agent main` after importing or rolling back. Imports do not rewrite your daily notes, `MEMORY.md`, or original conversations.

If an earlier version staged excerpts without publishing them to Markdown, preview and apply the import again. OpenClaw checks the original transcripts against current exclusions. You do not need to reset the import or remove existing notes.

`--rollback` removes this agent's unchanged imported excerpts and rewinds their import cursors. It preserves edited excerpts, unrelated notes, and forgotten-session exclusions. A later import can restore the removed excerpts but won’t overwrite a correction or add the original wording beside it. It does not accept date ranges, archive files or `--apply`. Use [`memory forget`](#memory-forget) instead when a session must stay excluded.

## SecretRef gateway dependency

If active memory remote API key fields are configured as SecretRefs, `memory`
commands resolve them from the active gateway snapshot; if the gateway is
unavailable, the command fails fast. This requires a gateway supporting the
`secrets.resolve` method; older gateways return an unknown-method error.

When another plugin owns the memory slot, `memory status` and Doctor's memory
probe also resolve that plugin's manifest-declared credentials before opening
the provider. If a credential cannot be resolved, they report the provider as
unavailable instead of authenticating with the unresolved reference.

## Related

- [CLI reference](/cli)
- [Memory overview](/concepts/memory)
