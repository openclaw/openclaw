---
summary: "Preview and delete the memories that specific sessions produced, and learn what deletion leaves behind"
title: "Memory provenance and deletion"
sidebarTitle: "Provenance & deletion"
doc-schema-version: 1
read_when:
  - You want to exclude a source from automatic memory ingestion
  - You need to remove memories derived from specific sessions or participants
  - You are reviewing memory provenance, deletion coverage, or retained data
---

`openclaw memory forget` removes the memories that chosen sessions produced. It also marks those sessions as forgotten, so later indexing does not restore them. Other memory plugins can have different commands and behavior.

<Warning>
`memory forget` deletes immediately unless you pass `--dry-run`. It does not
delete original session transcripts, every freeform memory edit, or copies
outside the memory stores it scans. Review the report and the
[deletion boundaries](#what-deletion-does-not-cover) before applying it.
</Warning>

## Preview and forget a session

Name the agent explicitly, so you know which store you are changing. List its sessions to find the full session key or ID. IDs are exact and case-sensitive:

```bash
openclaw sessions --agent <agent-id> --limit all --json
openclaw memory forget --agent <agent-id> --session <id-or-key> --dry-run --json
```

Check these report fields:

| Field                                    | What to check                                                                 |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| `sessionResolutions`                     | The sessions you meant to select.                                             |
| `entryKeys` and `mixedLineageEntryKeys`  | Entries that will be removed whole.                                           |
| `artifacts`                              | The affected stores.                                                          |
| `curatedWrites`, `untargetableEntryKeys` | Items to review by hand. Neither is a full list of the data that will remain. |

When the selection is correct, run the same command without `--dry-run`:

```bash
openclaw memory forget --agent <agent-id> --session <id-or-key> --json
```

There is no confirmation prompt. Before a sensitive cleanup, pause agent edits and other programs that write to the memory files. Run the preview again afterward to check for anything left.

If deletion fails, some data may already be gone. Fix the reported storage or filesystem error, run the same command again, then repeat it with `--dry-run`. Do not delete origin records by hand to clear an error.

The full flags, selector semantics, and report fields are in
[`memory forget`](/cli/memory#memory-forget).

<a id="what-lineage-is-recorded" />

## Which memories can be traced

Forgetting works only for memories with a recorded source session:

- **Promoted entries** in `MEMORY.md` carry a marker that links to their source sessions.
- **[Session imports](/cli/memory#memory-session-backfill)** store a source reference on each excerpt. Forgetting a source session removes its imported lines, not the whole day's file.

Handwritten notes, direct agent edits, and older entries can have no recorded source. `untargetableEntryKeys` lists promotion markers without one. It does not list all untracked text. The cleanup can still remove such text when it quotes a selected session exactly.

For how trust classes work, see [Chunk provenance](/concepts/memory-architecture#provenance-every-memory-knows-where-it-came-from).

<a id="admission-keeping-sources-out-of-memory" />
<a id="the-admission-boundary" />

## Keep sources out of memory

The [session import policy](/reference/memory-config#memory-admission-policy) excludes matching sessions from imports. It does not control transcript indexing, agent writes, or session-memory hooks. Use tool permissions and hook settings to control new writes. To exclude an existing session from indexing, forget it.

<a id="deletion-purging-what-a-session-produced" />

## What forgetting removes

You select **sessions**, not facts about a person. `--participant` selects sessions with that recorded actor ID. It does not search memory text for a name. `--hook-source` selects sessions with that recorded external source. Both need saved session metadata. You can also select archived sessions by ID or key.

For the selected sessions, the command removes:

- Promoted entries. An entry with any selected source is removed whole, even when it also has other sources.
- Imported lines, search index entries, and short-term memory records.
- Whole lines in the scanned memory files and dream diaries that quote the sessions exactly.
- The agent's embedding cache. Other indexed notes stay searchable, but later indexing may need to create embeddings again.

The [command reference](/cli/memory#memory-forget) describes the flags, selectors, and counters.

### Purged sessions stay purged

A forgotten session stays out of the index, even with `memory index --force`. This applies to those session IDs in that agent's store, not to future conversations with the same person or source.

If an index run reports that its source changed, run `openclaw memory index --agent <agent-id>` again.

The report's `refusals` warns about old consolidation highlights that it cannot delete safely. Review those by hand.

## What deletion does not cover

- **Original transcripts and archives.** They stay in the session store. [Session deletion](/cli/sessions#delete-sessions) is a separate command, and usually keeps an archive of the deleted transcript.
- **Reminders.** Forgetting a session does not change saved automations. A reminder can contain text copied from the chat. Review enabled and disabled reminders in **Automations**, and edit or delete them there.
- **Memories without a recorded source.** Inspect them by hand.
- **Freeform edits.** `curatedWrites` lists write, edit, and patch attempts in the selected sessions, with `relativePath` and `observedAt`. It does not delete the file or show which lines came from the session, and it can include failed attempts. Shell writes and external edits are not tracked.
- **Paraphrases and other copies.** Exports, backups, other plugins' stores, and copied files stay.
- **Other agents.** Repeat the review for each agent, including agents that share a workspace.

An empty preview means nothing more matched. It does not prove that no related information remains.

## Purging a person or a source end to end

For a participant, start with a preview in each relevant agent:

```bash
openclaw memory forget --agent <agent-id> --participant <actor-id> --dry-run --json
```

Check the resolved session IDs, then remove `--dry-run`. This removes entries from **all content in those sessions**, not only that person's messages. If an archive has no participant metadata, add its `--session <id-or-key>`.

For a source, use its recorded hook identifier:

```bash
openclaw memory forget --agent <agent-id> --hook-source gmail --dry-run --json
```

Afterward, check the remaining files and untracked memories, delete transcripts and archives separately, and run the preview again.

<a id="freeform-edits-and-quarantine"></a>

## Upgrading from memory quarantine

Earlier versions kept `MEMORY.md` and `USER.md` out of automatic context after an agent read network content. Eligible files return to session context automatically, and daily notes and session captures can be recalled again. `openclaw doctor` reports any old quarantine records it finds. They stay in the database, and `memory forget` can use them as write history.

### Memory SDK migration

Memory plugins can remove `supportsWorkspaceMemoryReadSources` and `classifyWorkspaceMemoryPaths`. OpenClaw does not call them. These helpers are deprecated but still callable, with no removal date:

| Helper                               | Current behavior                                                            |
| ------------------------------------ | --------------------------------------------------------------------------- |
| `readMemoryArtifactProvenance`       | Returns `undefined`.                                                        |
| `recordCuratedMemoryArtifactRewrite` | Records nothing and returns `undefined`.                                    |
| `captureMemoryReadSource`            | Performs the supplied read and returns its result with `source: undefined`. |
| `listMemoryArtifactProvenance`       | Returns retained historical writes.                                         |

Use ordinary workspace file operations for new reads and writes. For historical write evidence, use `listHistoricalMemoryArtifactWrites` from `openclaw/plugin-sdk/memory-core-host-runtime-core`.

## Related

- [`memory forget` command reference](/cli/memory#memory-forget)
- [Memory admission policy configuration](/reference/memory-config#memory-admission-policy)
- [Memory architecture](/concepts/memory-architecture)
- [Built-in memory](/concepts/memory-builtin)
