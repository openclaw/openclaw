---
summary: "How session cleanup, disk budgets, trajectory retention, and cold transcript storage behave, and the SQLite downgrade path"
read_when:
  - "Tuning the per-agent session disk budget or retention cutoffs"
  - "Running openclaw sessions cleanup, or downgrading after the SQLite flip"
title: "Store maintenance and retention"
---

## Store maintenance and disk controls

`session.maintenance` controls automatic cleanup of session rows, transcripts, archive files, and trajectories. The keys and defaults are in the [maintenance configuration table](/gateway/config-agents/sessions#maintenance).

Run cleanup on demand:

```bash
openclaw sessions cleanup --dry-run
openclaw sessions cleanup --enforce
```

`--dry-run` shows what would be cleaned up. `--enforce` applies the limits now, even in `warn` mode. To rehearse on a copy of your data first, see [testing cleanup on a copy](/cli/sessions#test-cleanup-on-a-copy).

### What is kept and what is deleted

| Action                                    | Effect on history                                                                                                          |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Reset (`/new`, `/reset`, automatic reset) | Keeps the earlier transcript. The disk budget can remove it later.                                                         |
| Archive a session                         | Hides the session and keeps its transcript.                                                                                |
| Delete a session                          | Removes its rows and writes a compressed `*.jsonl.deleted.<timestamp>.zst` archive. `resetArchiveRetention` can expire it. |
| `pruneAfter`                              | Archives ordinary sessions. Deletes disposable automation sessions.                                                        |
| `maxEntries`                              | Archives the oldest eligible sessions. Archived sessions do not count toward the limit.                                    |

Deleting a session whose transcript is already in [cold storage](#cold-transcript-storage) leaves its files in `cold/`. No automatic cleanup removes them.

If writing an archive file fails during deletion, OpenClaw keeps the archive in SQLite. Fix the file error, then repeat the deletion to write the file.

If archiving reports overload, let pending work finish before you retry. If it stays stuck, restart the Gateway.

### Protected sessions

Cleanup skips pinned sessions, sessions with active work, model-locked sessions, and external conversations such as groups and threads. A sub-agent session stays protected until its result has been delivered to the requester. Protected sessions can keep the store above its limits. To reduce them, unpin sessions, wait for active work to finish, or delete sessions you no longer need.

Cron, hook, heartbeat, ACP, and sub-agent sessions are otherwise disposable and are removed when they exceed a limit. Gateway model-run check sessions are kept for 24 hours.

### Disk budget

`maxDiskBytes` counts the SQLite databases, their `-wal` files, trace files and the files in the sessions directory. Agents that share a custom session store share this budget.

When usage exceeds the budget, `enforce` mode first reclaims expired trace data. If the store still exceeds the budget after accounting for that data, OpenClaw takes the following steps until usage reaches `highWaterBytes`.

1. Reclaim free database space.
2. Delete the oldest reset and deletion archives.
3. Archive and remove the oldest history that nothing references.
4. Permanently delete the oldest sessions that `maxEntries` archived.

Sessions archived for any other reason, including the ones you archived yourself, are never deleted by the budget. The budget is a target, not a hard ceiling.

To shrink the database file after a large cleanup, use Doctor's offline [`--session-sqlite compact` mode](/cli/doctor/sqlite-maintenance#session-sqlite-migration). It deletes no history.

Recovery files from migrations are outside the disk budget and never expire. After you verify an upgrade, preview their removal with `openclaw update cleanup --dry-run`. See [update cleanup](/cli/update#update-cleanup).

### Trajectory retention

Set `session.maintenance.trajectoryMaxAge` to a duration such as `"3d"` or `"12h"` to change the maximum age of logical trajectory runs (default `14d`), and `session.maintenance.trajectoryMaxBytes` to a positive byte count or a size string such as `"2gb"`. It counts uncompressed trajectory bytes and is separate from `maxDiskBytes` and `mode`.

Cleanup removes older runs first and protects the session being written. The budget is a target, not a hard ceiling. A changed value applies to eligible runs already in the store, not only to new runs: the next eligible append runs cleanup with the updated cutoff, so lowering `trajectoryMaxAge` can delete stored runs older than the new value. SQLite and incognito stores enforce both settings; PostgreSQL-backed agent stores accept them but keep their existing retention behavior.

### Cold transcript storage

After 30 inactive days, OpenClaw moves a transcript out of SQLite into compressed `.jsonl.zst` files in the agent's `cold/` directory. This is on by default:

```json5
{
  session: {
    maintenance: {
      coldStorage: { enabled: true, afterDays: 30 },
    },
  },
}
```

Changes apply without a restart. Cold storage also runs when `session.maintenance.mode` is `warn`. If you turn it off, existing cold history stays readable.

Sessions that are running or recently active are not moved. Archiving or pinning a session does not count as activity. Restoring it to the active list does.

What changes for a cold transcript:

- Opening the chat still shows its history. Continuing the conversation restores the transcript, which then stays in SQLite for at least 24 hours unless the Gateway restarts.
- Session lists can omit the last-message preview.
- Text search skips cold transcripts and reports how many it skipped.
- A transcript with a single event over 64 MiB stays in SQLite. The Gateway logs a warning with the session id.

<Warning>
Do not delete files in `cold/`. They are the only copy of that history in the live state. If a file is missing or damaged, opening the transcript fails with an error. Recover the file, or the whole database, from a backup.
</Warning>

Cold files stay on disk after a transcript is restored, so total disk use can grow while the database shrinks.

OpenClaw backup commands include cold transcripts. If you copy or replicate the database yourself, copy the `cold/` files too. See [backing up cold transcripts](/install/backups#cold-transcript-backups).

An older OpenClaw version must not open a database after transcripts have moved to cold storage. To go back, restore a verified backup from before the upgrade. Cold storage needs [agent schema 20](/reference/database-schemas/agent-schema-history#cold-transcript-storage) or later, and current archives need [agent schema 37](/reference/database-schemas/agent-schema-history#agent-schema-37).

### Detach archived chats

Set `session.maintenance.coldStorage.detachArchivedAfterDays` to a positive integer to remove old archived chats from the live session catalog. It is unset by default and works in both `warn` and `enforce` mode.

<Warning>
Detached chats disappear from lists, history, and search, and cannot be restored online. Their compressed transcripts and a manifest stay in `cold/`.
</Warning>

A chat qualifies when all of its transcripts are already in cold storage and it has been archived and inactive for the configured time. Active, pinned, or referenced sessions stay online.

Detaching shrinks the database, not the transcript files. A full-state backup includes detached chats. Database-only SQLite snapshots and Git backups do not.

### Downgrading After The SQLite Flip

Older file-backed versions need `sessions.json` and its transcript files in their original locations. Stop the Gateway and back up its state. Then, with the current version still installed, restore the legacy files:

```bash
openclaw doctor --session-sqlite restore --session-sqlite-all-agents
```

Restore moves back only archived files whose original paths are missing. It reports conflicts instead of overwriting files, and it leaves the SQLite database in place.

- Sessions and changes made after the migration exist only in SQLite. The older version does not see them.
- Files removed by `openclaw update cleanup` cannot be restored this way. You need a [backup](/install/updating#before-updating-create-a-verified-backup) that contains them.
- If you upgrade again later, repeat the [Doctor migration sequence](/cli/doctor#session-sqlite-migration).

## Cron sessions and run logs

- `cron.sessionRetention` (default `"24h"`) removes old isolated cron run sessions. `false` or a zero duration such as `"0h"` disables it.
- Finished run history is kept for 7 days (`lost` rows for 24 hours), up to the newest 2000 rows per job and history class.

Each new isolated run keeps the job's thinking, fast, verbose, and reasoning settings, its labels, and any model or auth override you selected. It does not inherit channel routing, send policy, elevation, or conversation context from an earlier run.
