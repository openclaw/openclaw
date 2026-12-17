---
summary: "Trace session-derived memories, control ingestion, and preview or delete tracked memory artifacts"
title: "Memory provenance and deletion"
sidebarTitle: "Provenance & deletion"
doc-schema-version: 1
read_when:
  - You want to exclude a source from automatic memory ingestion
  - You need to remove memories derived from specific sessions or participants
  - You are reviewing memory provenance, deletion coverage, or retained data
---

OpenClaw records source-session lineage for memories staged by automatic
session ingestion and historical session backfill. `openclaw memory forget` uses that lineage to remove
tracked entries and related artifacts, and records the selected sessions as
forgotten so later ingestion does not restore them.

Two controls serve different purposes: **admission policy** excludes matching
sessions from future dreaming ingestion and session backfill; **forget** removes
identifiable artifacts from selected sessions. Neither is a general erasure
of everything the agent has seen or written.

These controls belong to the bundled `memory-core` plugin. Other memory
plugins may expose different commands and deletion behavior.

<Warning>
`memory forget` deletes immediately unless you pass `--dry-run`. It does not
delete original session transcripts, every freeform memory edit, or copies
outside the memory stores it scans. Review the report and the
[deletion boundaries](#what-deletion-does-not-cover) before applying it.
</Warning>

## Preview and forget a session

Use an explicit agent so you know which store you are changing. List its
sessions to find the full session key or ID. Session IDs are exact and
case-sensitive; an abbreviation does not select a longer ID:

```bash
openclaw sessions --agent <agent-id> --limit all --json
openclaw memory forget --agent <agent-id> --session <id-or-key> --dry-run --json
```

Check `sessionResolutions` for the intended sessions, `entryKeys` and
`mixedLineageEntryKeys` for whole-entry removals, and `artifacts` for the
affected stores. Review `curatedWrites` and `untargetableEntryKeys` separately;
neither is a complete inventory of data that will remain.

When the selection is correct, repeat the same command without `--dry-run`:

```bash
openclaw memory forget --agent <agent-id> --session <id-or-key> --json
```

There is no additional confirmation prompt or `--apply` flag. A preview is
computed from current state, not saved as a deletion plan. Pause direct agent
edits and external writers during a sensitive cleanup; they do not share the
memory plugin's mutation lock. Run the preview again afterward to check for
remaining attributable artifacts.

If deletion fails, resolve the reported storage or filesystem error, rerun the
same command, then repeat it with `--dry-run`. A failure can leave partial
cleanup. The purge keeps corpus and origin evidence until dependent artifacts
are cleaned; do not delete that evidence manually to clear an error.

The full flags, selector semantics, and report fields are in
[`memory forget`](/cli/memory#memory-forget).

## What lineage is recorded

Three records serve different purposes:

| Record                | Granularity   | Written by                                     | Used for                                        |
| --------------------- | ------------- | ---------------------------------------------- | ----------------------------------------------- |
| Chunk provenance      | Index chunk   | Classification code at index time              | Trust gating and recall framing                 |
| Entry origins         | Tracked entry | Session ingestion, backfill, and consolidation | Finding entries derived from a selected session |
| Curated-write records | Memory file   | The memory write observer                      | Identifying files to review during a purge      |

Curated-write lookups read only the requested physical workspace. Corrupt JSON
in another workspace's records does not block that lookup; corrupt JSON in a
live record in the selected workspace still reports a storage error.

[Chunk provenance](/concepts/memory-architecture#provenance-every-memory-knows-where-it-came-from)
describes the origin class and session kind. Entry origins instead associate
an entry key with an agent and source session in SQLite. Promotion markers in
`MEMORY.md` connect the visible entry to those origin rows.

When [dreaming](/concepts/dreaming) merges or supersedes tracked entries,
reconciliation transfers the parents' origins to the surviving entry. It
runs in code around the model call, including for participating agents that
share a workspace; the model does not own the origin rows.

A file replacement can succeed before a later file error is reported. In that
case, or when publication is uncertain, consolidation keeps the replacement's
origins so a later `memory forget` can still target it. It does not automatically
retry an uncertain replacement as an append.

Origins for replaced entries remain while retained rewrite preimages still
reference their promotion markers. Backup rotation prunes those origins only
when live entries, retained preimages, diary excerpts, and indexed snapshots no longer reference them.

New consolidation-history excerpts retain the replacement entry's lineage,
including its merged or superseded parents. Their origin rows remain while
those excerpts remain, even after backup rotation. Diary history has no
automatic expiry; long revision histories can retain growing origin sets.

When backfill coalesces the same claim from several sessions, it retains every
source origin without counting the repeated claim as extra evidence.
Session-backfill diary lines also carry markers tied to source origins before
publication. This includes REM facts, reflections, and combined claims, even
when displayed citations are shortened or a later apply step fails. Forgetting
any contributing session removes the whole marked line, not unrelated diary
lines. Earlier unmarked backfill diaries do not gain lineage retroactively.

Coverage is not universal. Handwritten notes, direct agent edits, and entries
staged before lineage tracking may lack entry origins. The report's
`untargetableEntryKeys` lists **promotion markers with
no origins in the selected agent's store**, not all untracked prose. Such
entries cannot be selected by lineage alone, although explicit session
references or exact corpus quotations may still match the file scrub.

## Admission: keeping sources out of memory

To keep Gmail hook sessions out of **dreaming ingestion and session backfill**:

```json5
{
  plugins: {
    entries: {
      "memory-core": {
        config: {
          memoryPolicy: {
            excludeSessions: {
              hookExternalContentSources: ["gmail"],
            },
          },
        },
      },
    },
  },
}
```

IMAP uses the exact hook source `email`; Gmail hooks use `gmail`. Include both
values to exclude both sources. Generic webhooks use `webhook`.

You can also exclude channel/plugin identifiers (not room IDs), chat types,
explicit session IDs or keys, or custom session groups (by exact group name):

```json5
{
  plugins: {
    entries: {
      "memory-core": {
        config: {
          memoryPolicy: {
            excludeSessions: {
              sessionIds: ["archived-session-id", "agent:main:project"],
              groups: ["Private"],
            },
          },
        },
      },
    },
  },
}
```

`sessionIds` matches both the recorded session ID and the full session key,
and does not require session metadata, so it also excludes retained archives
in the session store.
`groups` matches the exact name of a custom session group (the session's
`category`), not a chat type: `"Private"` does not also exclude `"Private
notes"`. Empty or omitted lists add no policy exclusions. A match in any
list excludes the whole session; values match recorded session metadata,
not words in the conversation.

Both paths check the policy before reading the transcript. Automatic ingestion
also records the exclusion reason in its ingestion checkpoint. Removing a matching
rule makes a session eligible for a later sweep, subject to the other trust
and ingestion gates. A session recorded as forgotten remains excluded.

Policy is prospective: it does not erase an existing corpus, staged
candidate, or promoted entry. Use `memory forget` for existing attributable
data. See [Memory config](/reference/memory-config#memory-admission-policy)
for exact matching rules and exclusion reasons.

### The admission boundary

| Path                            | Configured admission exclusions          |
| ------------------------------- | ---------------------------------------- |
| Automatic dreaming ingestion    | Applied before transcript reads          |
| Manual `session-backfill`       | Applied in preview, REM, and apply modes |
| Raw transcript indexing         | Not applied                              |
| Direct writes and session hooks | Not applied                              |

Matching the hook source, channel, chat type, or group requires retained
session metadata; missing fields do not match those rules. `sessionIds` is
the exception: it is checked before any metadata read. Archived sessions do
not carry group metadata, so use `sessionIds` (or `memory forget`) to exclude
them. Both controls honor the configured `session.store`, including custom
and shared stores, while keeping selection scoped to the chosen agent. Older
retained records may have only a coarse `webhook` classification; without the
original exact source, OpenClaw does not infer `email` or `webhook` for matching.
Select those sessions explicitly by full ID.

Automatic dreaming separately skips retained archives. To exclude a
retained archive from backfill, set `sessionIds` or explicitly forget its
full session ID. `sessionIds` does not apply to raw transcript indexing or to
archive files passed explicitly to backfill; only `memory forget` covers
transcript indexing. `memory forget` also does not cover archive files passed
explicitly to backfill because foreign sources have no session origin.
Forgotten-session records are checked even when the former channel, chat type,
hook-source, or group metadata is no longer available.

An excluded session can still edit `MEMORY.md`, `USER.md`, or another
workspace file if its tools permit it. Restrict the relevant file, shell, and
external-harness capabilities when you need to prevent those writes, and
review enabled memory-writing hooks. Admission policy is not a filesystem
permission. Observed writes are reported for review, not given per-entry
lineage.

## Deletion: purging what a session produced

Selectors identify **sessions**, not individual facts about a person.
`--participant` selects sessions with that recorded actor ID; it does not
search memory text for a name. `--hook-source` selects sessions with that
recorded external-content source. Both require retained metadata. Explicit
IDs and keys can also resolve retained archives.

A tracked entry with any selected origin is removed whole, even when it also
has unselected origins. These removals appear in `mixedLineageEntryKeys`.
The purge does not ask a model to subtract one person's contribution from
merged prose. Surviving sources may support a new entry later, but automatic
reconstruction is not guaranteed.

The cleanup covers matching promoted entries, session-corpus lines, memory
index chunks and their full-text/vector rows, short-term state, ingestion
deduplication state, and dreaming rewrite preimages. A nonempty session selection
also clears the selected agent's entire embedding cache, including results from
unfinished rebuilds that are not yet linked to published chunks. Unrelated
published index entries remain usable; later indexing may need to regenerate
cached embeddings. Dry runs report this removal without applying it.

The purge also removes whole lines containing exact selected corpus snippets from scanned
memory files and dream diaries. The
[command reference](/cli/memory#memory-forget) describes the counters and
selection limits.

### Purged sessions stay purged

A real purge records each selected session as forgotten in the selected
agent's SQLite database before removing its artifacts. Automatic ingestion,
historical session backfill, and transcript indexing, including
`memory index --force`, check these records. Automatic ingestion records the
reason `forgotten`.

Transcript updates check forgotten-session membership only for the selected
sessions. Startup catch-up, dreaming, and backfill check their candidates in
bounded batches, preserving exclusions across the complete selection.

The memory plugin coordinates purges with its staging and file mutations.
A pending dream narrative is skipped if its tracked source entries or prior
diary context were removed before publication. This does not retroactively
identify untracked paraphrases in older diary entries. Historical consolidation
highlights with quoted markers also lack reliable deletion boundaries. The
report warns in `refusals` when it recognizes remaining highlights in that
format; review them manually. The warning is not an inventory of all untracked
history, and missing historical lineage is not reconstructed.

Indexing checks again before publishing chunks or cached embeddings, so a
result prepared before the purge cannot restore forgotten session data or a
stale memory-file snapshot. An affected index run reports that its source
changed; rerun `openclaw memory index --agent <agent-id>` to index current data.

Repeating a purge does not lift that exclusion. It applies to those session
IDs in that agent's store, not to future conversations with the same person
or hook source. Keep an admission rule for future matching sessions, within
[the admission boundary](#the-admission-boundary).

## What deletion does not cover

- **Original transcripts and archives.** Memory cleanup leaves them in the
  session store. [Session deletion](/cli/sessions#delete-sessions) is a
  separate lifecycle operation and ordinarily retains a deleted-transcript
  archive. Do not treat either command as proof that all conversation copies
  have been erased.
- **Untracked older memories.** No origin row means no lineage-based deletion.
  New session backfill preserves origins, but it does not retroactively supply
  lineage for candidates or rewrite backups whose origins were lost in older
  versions. Inspect those separately; a prior purge is not automatically repaired.
- **Freeform edits.** `curatedWrites` reports recognized writes or write
  attempts with a `relativePath` and `observedAt`. That record alone does
  not delete a file or identify contributing lines. Supported write/edit/patch
  transcript records supplement the latest file-level observer record, but
  can include unsuccessful attempts. Arbitrary shell writes and external edits
  are not fully tracked. See [Freeform edits and quarantine](#freeform-edits-and-quarantine)
  for how they affect the file's trust record.
- **Paraphrases and other copies.** Exact corpus quotations can be removed,
  but untracked paraphrases, exports, external backups, other plugins' stores,
  and independently copied files are outside this cleanup. A reported curated
  file can still lose lines that match a tracked entry or exact quotation.
- **Other agents.** Selection and forgotten-session records are per agent.
  Repeat the review for each relevant agent, including agents sharing a
  workspace; one agent's report does not establish that every index is clean.

An empty preview means no more artifacts were found by those selectors and
matching rules. It is not a certificate that no related information remains.

## Freeform edits and quarantine

Root `MEMORY.md`, `USER.md`, and personal `users/<profile-id>/USER.md` keep
one trust record per file with the file hash, origin class, time, and session
of the latest tracked write. Tracked writes are the agent `write`, `edit`, and
`apply_patch` tools, dreaming promotion, and `memory forget` rewrites.

| Source                                                         | When a tracked agent write records `untrusted`                                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Sender                                                         | From the start of a non-owner turn. In groups, OpenClaw checks who started the turn.                               |
| `web_search`, `web_fetch`, `browser`, or `decision_evaluate`   | After a tool result, even in an owner turn.                                                                        |
| [Bundle MCP tools](/plugins/bundles#mcp-for-embedded-openclaw) | After a tool result, except from a local stdio tool that declares `openWorldHint: false`.                          |
| Tool Search                                                    | After a call to a network-marked tool, or when `tool_search` or `tool_describe` returns an external catalog entry. |
| [Code Mode](/tools/code-mode)                                  | After OpenClaw receives a cell result marked as network-sourced.                                                   |
| [Plugin tools](/plugins/tool-plugins#network-sourced-results)  | After a tool returns content marked as network-sourced.                                                            |

Tool Search and Code Mode can discover a local stdio tool that declares
`openWorldHint: false` without marking the turn. A lookup that also returns
an external entry or shared server instructions still marks the result. In
Code Mode this applies when a cell reads or returns metadata, or reads or
lists a declaration covering those sources. An unused search handle adds no marker.

Network-marked execution errors count too. OpenClaw's own preflight refusals
and the caller's cancellation reason add no marker. A local file read adds none
either. Explicit `memory_get` and `memory_search` still return quarantined notes;
their contents keep subsequent tracked writes `untrusted` for that turn. On
restart, an unsettled recall, dispatcher, or Code Mode result stays untrusted
when its saved details cannot establish a clean source. A completed OpenAI
Responses hosted web search marks later writes in the same turn as `untrusted`.
Merely making search available does not. Other provider-native searches depend
on what their integration reports.

A user message that starts a new run clears the previous run's marker.
Retrying or steering an active run keeps its marker for later writes.
Existing file trust records still apply.

A settled curated-file record applies only to the exact content it hashed. A Control UI save, a
shell command, an editor, git, or a sync client changes the file without a
tracked write, so the record no longer matches and counts as no record: the
file is owner-controlled again. A tracked write on top of unchanged
`untrusted` content keeps the file `untrusted`, including dreaming promotion
and `memory forget` rewrites.

Automatic context excludes one of these files while its content is exactly
what an `untrusted` write produced. To restore it, review the file and save
any edit in the Control UI or an editor. Saving identical content does not
restore it; a one-character change does.

Sandbox writes update these records only when they change the actual file on
the Gateway host. Shared mounts keep the same provenance behavior. Writing,
renaming, or deleting a separate remote copy leaves the local file's record
unchanged, even when the paths match. Supported imports and synchronization
continue to record local changes through their existing rules.

A configured canonical remote workspace has its own durable provenance records.
Gateway freezes the workspace's legacy records before a local mutation can
replace them. Canonical resources inherit that snapshot, preserving
quarantine during an upgrade or workspace move. Each remote resource has its own
bounded ledger, so inheritance does not consume the local ledger's remaining
capacity. Rebinding that workspace to a different resource does not copy later
host-only records into it. Subsequent remote writes,
deletions, and restarts do not change the local copy's records. Automatic context
classifies the bytes served by the current workspace binding.
Previously selected canonical remote resources remain identifiable after a
Gateway restart. OpenShell continues to record authorized memory mutations to
those resources; retaining their identities does not grant access to them.
When a provider declares that its resource shares a physical Gateway directory,
host writes update both ledgers, including while the remote reader is disconnected.
Tracked host-file deletions retain a recovery cutoff for that physical file.
The provenance owner orders observations independently of caller timestamps, so
a reconnecting shared resource cannot revive older quarantine after tracked
deletion and owner recreation. A new untrusted write still creates quarantine.
Writes that begin during recovery retain their classification; repeat the tracked
recovery if a concurrent write leaves the file quarantined.
Separate remote copies retain their own history.
Canonical sandbox writes use the sandbox transport for provenance reads and
settlement. Older releases
without these resource identities retain their earlier remote-memory behavior;
use a matching pre-upgrade state backup when rolling back to one of those builds.
An unresolved untrusted write keeps changed bytes quarantined even if an
interruption left only part of the intended content. An external edit cannot
prove which bytes that interrupted write published, so the usual edit-and-save
recovery does not apply until the write is settled. To recover, keep a reviewed
copy outside the affected workspace, use a tracked file deletion to remove the
affected file, and recreate it in a new owner-directed run from the reviewed
copy. The confirmed absent file receives the new writer's provenance.

Daily `memory/*.md` files stay quarantined: once a memory flush records a
daily file as `untrusted`, its lines stay out of promotion even after an edit.

To detect an excluded file:

- The Gateway log contains `excluding MEMORY.md from automatic memory context:
  memory provenance is untrusted` (or `USER.md`), once per file and process.
- `openclaw doctor` reports the check `core/doctor/memory-provenance` with the
  file (including personal `users/<profile-id>/USER.md` files), the origin
  class, and the time and session of the last recorded tracked write. The
  record names only the latest tracked write, not necessarily the write that
  quarantined the file.

## Purging a person or a source end to end

For a participant, start with a preview in each relevant agent:

```bash
openclaw memory forget --agent <agent-id> --participant <actor-id> --dry-run --json
```

Verify the resolved session IDs before removing `--dry-run`. This removes
tracked entries derived from **any content in those sessions**, not only
messages authored by that participant. If participant metadata is missing
from an archive, add its explicit `--session <id-or-key>` selector.

For a source, use its recorded hook identifier:

```bash
openclaw memory forget --agent <agent-id> --hook-source gmail --dry-run --json
```

After applying the reviewed selection, inspect retained files and untracked
memories, handle transcript and archive retention separately, and rerun the
preview. Add an admission rule if future sessions from that source should
also stay out of dreaming ingestion and session backfill.

## Related

- [`memory forget` command reference](/cli/memory#memory-forget)
- [Memory admission policy configuration](/reference/memory-config#memory-admission-policy)
- [Memory architecture](/concepts/memory-architecture)
- [Dreaming](/concepts/dreaming)
- [Built-in memory](/concepts/memory-builtin)
