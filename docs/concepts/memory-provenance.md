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

`openclaw memory forget` uses recorded session origins to remove tracked entries and related artifacts. It records the selected session IDs as forgotten so later indexing does not restore them. Other memory plugins may expose different commands and deletion behavior.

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

Two records serve different purposes:

| Record           | Granularity   | Written by                                     | Used for                                        |
| ---------------- | ------------- | ---------------------------------------------- | ----------------------------------------------- |
| Chunk provenance | Index chunk   | Classification code at index time              | Trust gating and recall framing                 |
| Entry origins    | Tracked entry | Session ingestion, backfill, and consolidation | Finding entries derived from a selected session |

[Chunk provenance](/concepts/memory-architecture#provenance-every-memory-knows-where-it-came-from)
describes the origin class and session kind. Entry origins instead associate
an entry key with an agent and source session in SQLite. Promotion markers in
`MEMORY.md` connect the visible entry to those origin rows.

When earlier consolidation runs merged or superseded tracked entries,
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

Explicit [session imports](/cli/memory#memory-session-backfill) store a source reference on each excerpt. Forgetting a source session removes its imported lines, not the whole day's file. Older unmarked diary text does not gain lineage retroactively.

Coverage is not universal. Handwritten notes, direct agent edits, and entries
staged before lineage tracking may lack entry origins. The report's
`untargetableEntryKeys` lists **promotion markers with
no origins in the selected agent's store**, not all untracked prose. Such
entries cannot be selected by lineage alone, although explicit session
references or exact corpus quotations may still match the file scrub.

## Admission: keeping sources out of memory

### The admission boundary

The [session import policy](/reference/memory-config#memory-admission-policy) excludes matching sessions from preview and apply. It does not control raw transcript indexing, agent writes, or session-memory hooks. Use tool permissions and hook settings to control new writes. To exclude an existing session from indexing, review the `memory forget --dry-run` report before applying it.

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
deduplication state, and historical rewrite preimages. A nonempty session selection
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
agent's SQLite database before removing its artifacts. Transcript indexing, including `memory index --force`, checks those records. Historical consolidation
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
or hook source.

## What deletion does not cover

- **Original transcripts and archives.** Memory cleanup leaves them in the
  session store. [Session deletion](/cli/sessions#delete-sessions) is a
  separate lifecycle operation and ordinarily retains a deleted-transcript
  archive. Do not treat either command as proof that all conversation copies
  have been erased.
- **Reminders.** Forgetting a session does not change stored automations.
  A reminder can contain excerpts copied from the chat. Review enabled and
  disabled reminders in **Automations** and edit or delete them separately.
- **Untracked older memories.** No origin row means no lineage-based deletion.
  Historical backfill does not retroactively supply
  lineage for candidates or rewrite backups whose origins were lost in older
  versions. Inspect those separately; a prior purge is not automatically repaired.
- **Freeform edits.** `curatedWrites` reports write, edit, and patch attempts
  found in the selected sessions' transcripts, with a `relativePath` and
  `observedAt`. It does not delete a file or identify contributing lines, and
  it can include unsuccessful attempts. Arbitrary shell writes and external
  edits are not tracked.
- **Paraphrases and other copies.** Exact corpus quotations can be removed,
  but untracked paraphrases, exports, external backups, other plugins' stores,
  and independently copied files are outside this cleanup. A reported curated
  file can still lose lines that match a tracked entry or exact quotation.
- **Other agents.** Selection and forgotten-session records are per agent.
  Repeat the review for each relevant agent, including agents sharing a
  workspace; one agent's report does not establish that every index is clean.

An empty preview means no more artifacts were found by those selectors and
matching rules. It is not a certificate that no related information remains.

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
preview.

<a id="freeform-edits-and-quarantine"></a>

## Upgrading from memory quarantine

A write after an agent read network content could quarantine a memory file.
Check your version before deciding how to restore it.

On [`2026.12.15`](https://github.com/openclaw/openclaw/blob/v2026.12.15/docs/concepts/memory-provenance.md#freeform-edits-and-quarantine) and [`2026.12.18-beta.1`](https://github.com/openclaw/openclaw/blob/v2026.12.18-beta.1/docs/concepts/memory-provenance.md#freeform-edits-and-quarantine), a quarantined root `MEMORY.md` or `USER.md` stays out of automatic context until its contents change. Review the file and save an edit in the Control UI or an editor. Saving identical content does not restore it. This recovery applies to root files only. Editing a quarantined daily note does not return it to Dreaming promotion.

On [`2026.11.33`](https://github.com/openclaw/openclaw/blob/v2026.11.33/docs/concepts/memory-provenance.md#freeform-edits-and-quarantine), follow that release's guidance to identify excluded files.

On `main`, eligible root memory files return to session bootstrap without an edit.
Daily notes and session-memory hook captures are eligible for ordinary recall.
`openclaw doctor` explains the change when it finds retained
quarantine records. The old records stay in the database and remain available
as historical write evidence for `memory forget`.

The next ordinary memory index sync restores file-only `untrusted` metadata for
unchanged workspace memory files when retained quarantine history confirms the
indexed bytes. This does not rebuild their embeddings. Session
chunks and entries whose stored lineage is mixed or cannot be established keep
their existing classification. Recalling an untrusted workspace search result
still marks subsequent assistant output in that turn as untrusted. Short-term recall claims can combine several
sources, so existing claims keep their provenance; new claims use the file's
current classification.

### Memory SDK migration

Memory plugins can remove `supportsWorkspaceMemoryReadSources` and
`classifyWorkspaceMemoryPaths`; OpenClaw no longer invokes them. The shipped
provenance helpers remain callable with their existing signatures:

| Helper                               | Current behavior                                                            |
| ------------------------------------ | --------------------------------------------------------------------------- |
| `readMemoryArtifactProvenance`       | Returns `undefined`.                                                        |
| `recordCuratedMemoryArtifactRewrite` | Records nothing and returns `undefined`.                                    |
| `captureMemoryReadSource`            | Performs the supplied read and returns its result with `source: undefined`. |
| `listMemoryArtifactProvenance`       | Returns retained historical writes.                                         |

Use ordinary workspace file operations for new reads and writes. Use
`listHistoricalMemoryArtifactWrites` from
`openclaw/plugin-sdk/memory-core-host-runtime-core` when historical write evidence
is needed. No removal date has been set for the deprecated helpers.

## Related

- [`memory forget` command reference](/cli/memory#memory-forget)
- [Memory admission policy configuration](/reference/memory-config#memory-admission-policy)
- [Memory architecture](/concepts/memory-architecture)
- [Built-in memory](/concepts/memory-builtin)
