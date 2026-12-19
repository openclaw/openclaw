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

`search` and `session-backfill` route through the local Gateway when it is
running, with the same output, limits, session scope and recall recording as
offline runs. A routed import stays with that Gateway until it finishes; if the
running Gateway supports only staging, update or restart it before importing.
A failed routed request is not replayed locally.

Other commands, and session backfill with `--archive-files`, require
the local Gateway to be stopped, because diagnostics and previews can open
writable stores. Stop the Gateway through its service manager, run the command,
then restart it. Commands refuse to run while a Gateway owns the state directory.

The `memory.status` RPC reports provider health and, for Memory Core, coverage
from the stored index. A clean, complete or empty index can show ready before
embeddings initialize; dirty, incomplete, unverified or degraded state still
warns. Use `doctor.memory.status` with `probe: true` to check the live embedding
provider. The CLI adds index, source and embedding diagnostics.

When another plugin owns the memory slot:

- `memory status` reports the selected provider's id and health.
  `--json` returns
  `[{"agentId","provider","health","memoryCore":"consolidation-sidecar"}]`.
  `--deep` and `--index` exit with code 1 (with `--json`, using the
  [CLI JSON failure envelope](/cli#json-failures)).
- `memory search` exits with code 1 and names the slot owner.
- `index`, `reset` and `forget` act on Memory Core's sidecar index and print a
  notice (on stderr with `--json`).
  `forget --json` adds `"provider"` (the slot owner) and
  `"memoryCore":"consolidation-sidecar"`: the selected plugin's memories were
  not deleted.

Related: [Memory](/concepts/memory) concept,
[Memory config reference](/reference/memory-config), [Memory Wiki](/plugins/memory-wiki),
[wiki](/cli/wiki), [Plugins](/tools/plugin).

## JSON availability

With `--json`, `search` reports when the memory backend is
unavailable before any work runs:

- Disabled memory returns `{"agentId":"main","status":"disabled"}` with a successful exit.
- Backend acquisition failures return the standard `{"ok":false,"error":{"type":"cli_error","message":"..."}}` envelope, plus `agentId`, and exit with code 1.

Invalid input and execution errors also use the standard
[CLI JSON failure envelope](/cli#json-failures) and exit with code 1; human
diagnostics stay on stderr.

Check for these outcomes before reading normal result fields. A search with no
matches returns `{"results":[]}`. `status --json` returns an array of available
agents (`[]` when all are disabled); acquisition failures set a nonzero exit code.

## `memory status`

```bash
openclaw memory status [--agent <id>] [--deep] [--index] [--json] [--verbose]
```

Without `--agent`, runs for every agent in `agents.entries`; if no agent list is
configured, falls back to the default agent.

| Flag        | Effect                                                                                                                                                 |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--deep`    | Check vector-store, embedding-provider, and semantic-search readiness (extra provider calls). Without it, a complete index shows `indexed (unprobed)`. |
| `--index`   | Reindex if the store is dirty. Implies `--deep`.                                                                                                       |
| `--json`    | Print JSON.                                                                                                                                            |
| `--verbose` | Emit detailed per-phase logs.                                                                                                                          |

With `--index`, JSON `embeddingProbe` records the pre-index embedding check and
`status.vector.semanticAvailable` reports readiness after indexing when known.
With local llama.cpp embeddings, `--deep` and `--index` also show server, model,
capability and endpoint diagnostics. For providers that discover their default
model at startup, use `--deep` to verify the model and provider settings against
the existing index.

Status also lists extra search paths from `memory.search.extraPaths`, and storage
figures for the shared agent database (`status.storage` in JSON): file, WAL,
reusable free pages, and embedding-cache payload bytes and entries. These
figures overlap, so do not add them together. The database also holds sessions
and other agent state.

Transcripts whose content is entirely system-generated are not indexed and do
not mark status dirty.

In the Control UI, **Memory → Overview → Test** checks embedding readiness; the
Gateway caches the result for 30 seconds. **No recent check** means the cache
expired, not that embeddings failed. CLI `memory status --deep` does not refresh
that cache.

## `memory index`

```bash
openclaw memory index [--agent <id>] [--force] [--verbose]
```

Same per-agent scoping as `status`. `--force` runs a full reindex instead of
an incremental one. `--verbose` prints per-agent provider, model, sources and
extra paths before progress. An empty corpus is a successful no-op that reports
the resolved workspace path.

`memory index` and `memory status --index` exit with code 1 on indexing failures,
including local embedding failures. When a configured embedding fallback takes
over, indexing finishes with that provider before reporting success.
Keyword-only indexing still succeeds; if vectors are enabled but unavailable,
`memory index` warns that vector recall is degraded.

Offline indexing can use the OpenAI key saved by reference during onboarding. If
an earlier run built a keyword-only index, stop the Gateway and rerun
`openclaw memory index --agent main` with that key available.

Not indexed: internal Active Memory recall, dreaming-narrative, cron and
heartbeat transcripts, and sessions removed with `memory forget`. `--force` also
removes their stale index records. Ordinary retained, reset and deleted
user-session archives stay eligible.

An incomplete or failed rebuild never replaces the published index, and searches
use the published index while a rebuild runs. On `SIGINT` or `SIGTERM` the CLI
waits for in-flight work and exits with 130 or 143.

When an embedding provider rate-limits indexing, OpenClaw retries and honors
provider cooldown hints (at most 60 seconds per wait); `--verbose` shows each
wait. Permanent quota errors without a cooldown hint stop indexing.

For OpenAI and OpenAI-compatible embeddings, set
`OPENCLAW_DEBUG_MEMORY_EMBEDDINGS=1` to log request counts, HTTP status, response
sizes and vector shape (no headers, URLs, input text or vectors).

After an OpenClaw index-format upgrade, the first search rebuilds the index
before returning results, which can take longer and incur embedding-provider
costs. An index written by a newer OpenClaw version stays paused; upgrade
OpenClaw or reindex. If the rebuild fails, search keeps the prior index and
reports the error; inspect it with `memory status --deep`.

If status reports an index identity warning after changing embedding settings,
check the affected agent's provider, model, sources, and extra paths, then rebuild:

```bash
openclaw memory status --deep --agent <id>
openclaw memory index --force --agent <id>
openclaw memory status --agent <id>
```

`openclaw memory status --index --agent <id>` also rebuilds an incompatible
index. Both commands replace only the derived memory index.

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

Same per-agent scoping as `status`. The command asks for confirmation; `--yes`
skips it and is required in a non-interactive terminal.

Reset clears memory-owned derived data and cached embeddings in the agent
database (SQLite or PostgreSQL). Other tables and memory source files are not
touched. An agent with no index is a successful no-op. Reset does not restart the
Gateway. If indexing is busy, let it finish and retry.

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

Search returns results from the available index, then finishes pending indexing
so the next search sees file edits. If automatic indexing failed or the index
identity is incompatible, human output warns that matches may be incomplete;
`--json` adds `stale: true`, `warning` and `action`. Treat empty `results` as
authoritative only when `stale` is absent. The Control UI's Memories tab shows
the same warning.

If recording the search for promotion fails, search still returns matches with a
warning.

## `memory forget`

Remove identifiable memory artifacts derived from selected sessions and record
those sessions as forgotten in one agent's store. See
[Memory provenance and deletion](/concepts/memory-provenance) for the
relationship between lineage, admission policy, and deletion coverage.

<Warning>
This command deletes immediately unless `--dry-run` is set. There is no
confirmation prompt or `--apply` flag. Source session transcripts are retained.
This command does not remove chat text copied into [reminders](/automation/cron-jobs/managing-jobs).
</Warning>

Start with a preview:

```bash
openclaw memory forget --agent <agent-id> --session <id-or-key> --dry-run --json
openclaw memory forget --agent <agent-id> --hook-source gmail --dry-run --json
openclaw memory forget --agent <agent-id> --participant <actor-id> --dry-run --json
```

After checking the report, repeat the intended command without `--dry-run`.

| Flag                       | Effect                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `--agent <id>`             | Select one agent. Defaults to the default agent, not all agents.                                               |
| `--session <id-or-key>`    | Select by session ID or key; repeatable.                                                                       |
| `--hook-source <source>`   | Select live sessions with this recorded external-content hook source; repeatable.                              |
| `--participant <actor-id>` | Select live sessions with this recorded participant actor ID; repeatable.                                      |
| `--since <date>`           | Include sessions created on or after the date. Use an ISO timestamp with a timezone for an unambiguous cutoff. |
| `--dry-run`                | Compute a report without changing memory files, indexes, plugin state, or forgotten-session records.           |
| `--json`                   | Print the full report as JSON.                                                                                 |

### Session selection

At least one selector is required. Repeated values and different selectors
combine with **OR**, subject to `--since`. Selectors match recorded identifiers,
not names or message text. A participant selector selects the whole session,
including other participants' contributions.

`--participant` matches raw actor IDs across identity namespaces. The report's
`participantMatches` shows the typed identities matching each ID, including
ambiguous matches; review them with `--dry-run --json` before deleting.

Explicit IDs and keys resolve against live sessions and retained archives in the
configured `session.store`, scoped to the selected agent. IDs match exactly and
case-sensitively; abbreviations do not match. The report labels each result
`live`, `archived` or `unresolved`. An unresolved value is still recorded as a
session ID for future exclusion.

Hook-source and participant selectors need live metadata; select archived
sessions by full ID or key. Hook sources are exact: IMAP uses `email`, Gmail
hooks use `gmail`, generic webhooks use `webhook`. Older records with only a
coarse `webhook` classification cannot distinguish IMAP; select them by ID.
`--since` uses the session or archive creation time, not message timestamps.
Unresolved explicit IDs have no timestamp and stay selected.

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

Preview and apply use the same matching logic, but each reads current state; a
preview is not a lock. Direct agent edits and external writers are not
coordinated, so pause them during sensitive cleanup and rerun the preview
afterward. Empty selections or zero counts do not prove that no related data
remains.

### If deletion fails

Deletion is not atomic across files and stores. If it fails, fix the reported
storage or filesystem error and rerun the same command with the same selectors.
Do not remove corpus or origin records manually; a retry uses them to find what
remains. Then rerun with `--dry-run` to review.

### Artifacts removed

The purge removes matching promotion-marker entries and session-reference
sections from memory files, selected session-corpus lines and transcript index
chunks, with their full-text and vector rows, short-term state, ingestion
seen-hash scopes and origin rows. If an upgrade has not yet removed obsolete
Dreaming rewrite backups, matching content is scrubbed from them. A nonempty
selection also clears the agent's whole embedding cache (counted in the dry-run
report), so later indexing may regenerate embeddings, and clears stale index
records for internal dreaming-narrative, cron and heartbeat sessions.
Previously promoted entries keep their session origins so Forget can still find
them after [Dreaming cleanup](/concepts/memory#existing-dreaming-data).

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

Entries with mixed lineage are deleted whole, not rewritten.

### Readmission and retained data

A real purge records the selected session IDs as forgotten. Transcript indexing
(including `memory index --force`) skips them. Repeating the purge or removing an
admission-policy rule does not undo the exclusion. Future sessions with new IDs
are not excluded.

If imports from different sessions share one Markdown line, preview and Forget
stop before changing any data. Split them onto separate lines, keeping each
excerpt with its marker, then retry.

Historical session-backfill diary facts and reflections carry source origins, so
matching lines are removed. Exact corpus quotations in `DREAMS.md` and
`memory/dreaming/**/*.md` are removed as whole lines; untracked paraphrases and
historical unmarked backfill text remain.

`curatedWrites` lists files to review (from write-observer records and `write`,
`edit` and `apply_patch` calls in retained transcripts). It does not delete
them, and does not cover shell writes or external editors.

<Warning>
Entries staged before source-session tracking, and rewrite backups whose origin
rows were already lost, may remain; review them separately.
`untargetableEntryKeys` does not enumerate every untracked memory.

Source transcripts, retained archives, other agents' indexes, exports, and
external backups also require separate review. In particular,
[session deletion](/cli/sessions#delete-sessions) ordinarily retains a
deleted-transcript archive; it is not an erasure of every conversation copy.
</Warning>

## `memory session-backfill`

Preview trusted excerpts from retained conversations, oldest unprocessed day
first. Nothing is imported until you choose **Apply** in
**Import memory → From past sessions** or pass `--apply`.

```bash
openclaw memory session-backfill --agent main --from 2026-01-01 --to 2026-01-31
openclaw memory session-backfill --agent main --from 2026-01-01 --to 2026-01-31 --apply --json
openclaw memory session-backfill --agent main --rollback
```

Dates are inclusive in `agents.defaults.userTimezone` or the local timezone. If you previously set a different `dreaming.timezone`, messages near midnight may fall on a different day. Preview without `--apply` and widen `--from` and `--to` to include adjacent days if needed. Upgrading does not change your user timezone.

`--limit-days` caps each batch at 92 days by default. Preview returns one batch;
`--apply` continues until the range is exhausted. Repeating an import skips
processed messages. `--json` reports counts and sample excerpts; for
compatibility it still includes `rem: false`, `writtenDiaryEntries: 0`,
`replacedDiaryEntries: 0`, and `rollback.removedDiaryEntries: 0` on rollback.
Imports no longer write or remove diary entries.

Only eligible owner and agent messages are included. Tool output, untrusted
turns, forgotten sessions, and
[excluded sources](/reference/memory-config#memory-admission-policy) stay out.
`--archive-files <path...>` inspects external transcripts offline; ownership
claims in those files do not make them trusted.

Imported excerpts are workspace Markdown under
`memory/session-backfill/<agent-id>/YYYY-MM-DD.md`. Memory Core indexes them
even when session search is off; Knowledge searches its own vault, not these
files. If file watching is disabled, run `openclaw memory index --agent main`
after importing or rolling back. Imports never rewrite daily notes, `MEMORY.md`,
or original conversations. If an earlier version staged excerpts without
publishing them to Markdown, preview and apply the import again; no reset is
needed.

`--rollback` removes this agent's unchanged imported excerpts and rewinds their
import cursors. It keeps edited excerpts, unrelated notes and forgotten-session
exclusions, and does not accept date ranges, archive files or `--apply`. A later
import can restore removed excerpts but won't overwrite a correction. Use
[`memory forget`](#memory-forget) when a session must stay excluded.

## SecretRef gateway dependency

If memory remote API key fields are SecretRefs, `memory` commands resolve them
from the active Gateway and fail fast if it is unavailable. This needs a Gateway
that supports `secrets.resolve`; older Gateways return an unknown-method error.
When another plugin owns the memory slot, `memory status` and Doctor's memory
probe report that provider as unavailable if its declared credentials cannot be
resolved.

## Related

- [CLI reference](/cli)
- [Memory overview](/concepts/memory)
