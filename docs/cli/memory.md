---
summary: "Index, search, forget, and import agent memory with `openclaw memory`"
read_when:
  - You want to index or search semantic memory
  - You're debugging memory availability or indexing
  - You want to preview, apply or roll back a session import
  - You need to delete provenance-tracked memories derived from specific sessions or participants
title: "Memory"
doc-schema-version: 1
---

# `openclaw memory`

Search what your agents remember, rebuild the search index, import memories from past
sessions, and delete memories. For how memory works, see
[Memory](/concepts/memory).

**While the Gateway runs,** only `search` and `session-backfill` work. Stop the Gateway
for every other command, and for `session-backfill --archive-files`.

**With another memory plugin** (set in `plugins.slots.memory`), `memory status` shows that plugin's health
without `--deep` or `--index`, and `memory search` is not available. `index`, `reset`, and `forget` then act only on the
built-in index, not on the plugin's memories.

If your embedding API key is a [SecretRef](/gateway/secrets) and the Gateway is stopped,
the command resolves it on this computer. Make the secret source available in your shell,
or the command fails.

## `memory status`

```bash
openclaw memory status [--agent <id>] [--deep] [--index] [--json] [--verbose]
```

Shows the state of the index for every agent, or for one with `--agent`.

| Flag        | Description                                                                    |
| ----------- | ------------------------------------------------------------------------------ |
| `--deep`    | Also test the embedding provider and semantic search. This calls the provider. |
| `--index`   | Update the index if it is out of date. Includes `--deep`.                      |
| `--json`    | Print JSON. The result is a list of agents; it is empty when memory is off.    |
| `--verbose` | Print more detail.                                                             |

`indexed (unprobed)` means that the index is complete but the provider was not tested.
Storage figures cover the whole agent database, including sessions, and overlap, so do
not add them up.

In the Control UI, use **Memory → Overview → Test**. **No recent check** means only
that the last test is more than 30 seconds old.

## `memory index`

```bash
openclaw memory index [--agent <id>] [--force] [--verbose]
```

Updates the index with new and changed files. `--force` rebuilds it completely. Search
keeps using the old index until the new one is ready.

The command exits with code 1 when indexing fails. It warns when it can build only a
keyword index, without semantic search.

A file denied by filesystem permissions is skipped while readable notes are indexed.
Previously indexed notes from that file are kept, and status and search warn that the
index is incomplete. A full rebuild stops if it would discard those notes. Make the
file readable again, or exclude it from the memory paths, then index again.

If status warns about an **index identity** mismatch after you change the embedding
provider, model, or sources, rebuild the index:

```bash
openclaw memory index --force --agent <id>
openclaw memory status --agent <id>
```

After an upgrade, the first search may rebuild the index. This takes longer and can
cost embedding calls. If the index was written by a newer version, upgrade OpenClaw or
rebuild.

When the provider limits requests, indexing waits and retries. To see details for
OpenAI-compatible providers, set `OPENCLAW_DEBUG_MEMORY_EMBEDDINGS=1`. It does not log
your text.

<Warning>
Do not delete `openclaw-agent.sqlite` or its `-wal`, `-shm`, or `-journal` files to fix the index. That database also contains your sessions and transcripts. See [Safe index recovery](/concepts/memory-builtin#safe-index-recovery).
</Warning>

## `memory reset`

```bash
openclaw memory reset [--agent <id>] [--yes]
openclaw memory index --agent <id>
```

Clears the index and cached embeddings. Sessions, transcripts, and memory files stay.
Then rebuild the index.

The command asks for confirmation. `--yes` skips it and is required in a noninteractive
shell.

Reset does not make the database file smaller; see
[Reclaim disk space](/concepts/memory-builtin#reclaim-disk-space). To remove private
information, use [`memory forget`](#memory-forget) instead.

## `memory search`

```bash
openclaw memory search [query] [--query <text>] [--agent <id>] [--max-results <n>] [--min-score <n>] [--json]
```

| Flag                | Description                                     |
| ------------------- | ----------------------------------------------- |
| `--query <text>`    | The query. Overrides the positional one.        |
| `--agent <id>`      | Agent to search. Defaults to the default agent. |
| `--max-results <n>` | Maximum number of results.                      |
| `--min-score <n>`   | Hide matches below this score.                  |
| `--json`            | Print JSON.                                     |

| JSON result                                | Meaning                                              |
| ------------------------------------------ | ---------------------------------------------------- |
| `{"results":[]}`                           | No matches.                                          |
| `stale: true`, with `warning` and `action` | The index is out of date and results may be missing. |
| `{"agentId":"main","status":"disabled"}`   | Memory is off. The exit code is 0.                   |
| [Failure envelope](/cli#json-failures)     | The search failed. The exit code is 1.               |

## `memory forget`

Deletes memories that came from certain sessions, and keeps those sessions out of memory
from then on. See [Memory provenance and deletion](/concepts/memory-provenance).

<Warning>
This deletes immediately, without asking, unless you pass `--dry-run`. It does not delete the session transcripts themselves, or text copied into [reminders](/automation/cron-jobs/managing-jobs).
</Warning>

Start with a preview, then repeat the command without `--dry-run`:

```bash
openclaw memory forget --agent <agent-id> --session <id-or-key> --dry-run --json
openclaw memory forget --agent <agent-id> --hook-source gmail --dry-run --json
openclaw memory forget --agent <agent-id> --participant <actor-id> --dry-run --json
```

| Flag                       | Description                                                                                              |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `--agent <id>`             | Agent to clean up. Defaults to the default agent.                                                        |
| `--session <id-or-key>`    | A session, by full ID or key. Repeatable. Works for archived sessions.                                   |
| `--hook-source <source>`   | Sessions from an external source: `email` (IMAP), `gmail`, or `webhook`. Repeatable. Live sessions only. |
| `--participant <actor-id>` | Whole sessions that this person took part in. Repeatable. Live sessions only.                            |
| `--since <date>`           | Only sessions created on or after this date. Include a timezone.                                         |
| `--dry-run`                | Report without changing anything.                                                                        |
| `--json`                   | Print the full report.                                                                                   |

You need at least one selector. Several selectors match sessions that fit **any** of
them.

### Read the report

| Field                              | Meaning                                                                                                                         |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `agentId`, `dryRun`                | The agent, and whether this was a preview.                                                                                      |
| `sessionIds`, `sessionResolutions` | Selected sessions, each `live`, `archived`, or `unresolved`. An unresolved ID is still blocked for the future.                  |
| `participantMatches`               | Who each `--participant` value matched. Check this before you delete.                                                           |
| `entryKeys`                        | Memories that came from these sessions.                                                                                         |
| `mixedLineageEntryKeys`            | Memories that also came from other sessions. They are deleted completely.                                                       |
| `untargetableEntryKeys`            | Memories with no recorded source. Check them yourself.                                                                          |
| `curatedWrites`                    | Files the agent may have written from these sessions (`relativePath`, `observedAt`). They are not deleted; check them yourself. |
| `artifacts`                        | How many files, lines, index entries, and records are removed. Includes the agent's embedding cache, which is rebuilt later.    |
| `refusals`                         | Items that need manual review.                                                                                                  |

An empty report does not prove that nothing is left. Also check:

- Text that was rephrased, or written with shell commands or other editors.
- Session transcripts and archives. [Deleting a session](/cli/sessions#delete-sessions)
  normally keeps an archive.
- Other agents, exports, and backups.

### If deletion fails

Fix the reported error and run the same command again. Some data may already be gone. Do
not delete records by hand, because the retry needs them. Then check with `--dry-run`.

If memories from different sessions share one Markdown line, the command stops before
changing anything. Put them on separate lines, keep each marker with its text, and
retry.

A forgotten session stays out of memory for good, even after `memory index --force`. New
sessions are not affected.

## `memory session-backfill`

Imports useful excerpts from past sessions into memory. Without `--apply`, it only shows
a preview. In the Control UI, use **Import memory → From past sessions**.

```bash
openclaw memory session-backfill --agent main --from 2026-01-01 --to 2026-01-31
openclaw memory session-backfill --agent main --from 2026-01-01 --to 2026-01-31 --apply
openclaw memory session-backfill --agent main --rollback
```

| Flag                           | Description                                                                                            |
| ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `--from <date>`, `--to <date>` | Days to import, both included, in `agents.defaults.userTimezone` or the local timezone.                |
| `--limit-days <n>`             | Days per batch, 92 by default. A preview shows one batch; `--apply` continues to the end.              |
| `--apply`                      | Import. Messages already imported are skipped.                                                         |
| `--rollback`                   | Remove imported excerpts that you have not edited. Cannot be combined with dates, `--apply`, or files. |
| `--archive-files <path...>`    | Read exported transcripts. The Gateway must be stopped.                                                |
| `--json`                       | Print counts and sample excerpts.                                                                      |

Only messages from owners and agents are imported. Tool output, untrusted messages,
forgotten sessions, and
[excluded sources](/reference/memory-config#memory-admission-policy) are left out.

Excerpts are saved to `memory/session-backfill/<agent-id>/YYYY-MM-DD.md` in the
workspace. Your daily notes and `MEMORY.md` are not changed. If file watching is off,
run `openclaw memory index` afterwards.

You can import again after a rollback. To keep a session out for good, use
[`memory forget`](#memory-forget).

If you used a different `dreaming.timezone` before, widen the date range by a day on
each side.

## Related

- [CLI reference](/cli)
- [Memory overview](/concepts/memory)
- [Memory config reference](/reference/memory-config)
- [Memory Wiki](/plugins/memory-wiki) and [`openclaw wiki`](/cli/wiki)
