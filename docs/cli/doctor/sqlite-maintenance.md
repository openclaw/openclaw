---
summary: "Compact OpenClaw SQLite databases and inspect, import, or recover session history"
title: "SQLite maintenance and session migration"
read_when:
  - You are compacting or verifying an OpenClaw SQLite database
  - You are importing, validating, or recovering legacy session history
---

Use this page to shrink the shared-state database and to inspect, import, or
recover session history.

Stop the Gateway before any repair or compaction. Only the `inspect`, `dry-run`,
and `validate` session modes are safe while it runs.

SQLite keeps the space freed by deletes inside the database file. Run a `compact`
command after a large cleanup to give that space back to the disk. Compaction
keeps your data and does not change retention settings.

`compact` also lets a database that uses `auto_vacuum=NONE` return freed space on
its own later. `openclaw update repair`, and updates started by a release before
2026.12.1, make this change for you. Later updates, Gateway startup, and
`openclaw doctor --fix` do not. If an update cannot convert a database because disk
space is low or another process has it open, it prints the compaction command to
run later and continues.

On Linux, Doctor and updates refuse to run while child processes remain from a
stopped Gateway service. Check the service status and journal, stop the remaining
processes, then retry.

## Outdated worker instructions

If a resumed worker still follows instructions you replaced, stop the Gateway
and run `openclaw doctor --fix`. Upgrades and Gateway startup don't run this
check.

Doctor backs up the affected database first and prints the backup path. Your
messages and attachments are kept. Instructions stay in place when Doctor can't
verify their source.

## Shared state SQLite compaction

`openclaw doctor --state-sqlite compact` compacts
`<state-dir>/state/openclaw.sqlite`. It accepts no other path and is not part of
`openclaw doctor --fix`.

Stop the Gateway and create a verified backup first:

```bash
openclaw gateway stop
openclaw backup create --verify
openclaw doctor --state-sqlite compact --json
openclaw gateway start
```

The command checks database integrity after compacting and restores owner-only
file permissions. A missing database is reported as `skipped` and exits
successfully. If the command reports the database as busy, stop the remaining
OpenClaw processes and retry.

JSON output reports database and WAL sizes, freelist pages, page size and
`auto_vacuum` before and after, reclaimed bytes, and the `quick_check` and
`integrity_check` results. `auto_vacuum` is `0` for none, `1` for full, and `2`
for incremental.

Compaction changes nothing when the schema does not match the installed version.
For an older schema, run `openclaw doctor --fix` first. For a newer one, upgrade
OpenClaw or restore a compatible backup. See
[Database schemas](/reference/database-schemas).

## Session SQLite migration

Sessions and transcripts live in SQLite, by default at
`~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`. Older installations
stored them in `sessions.json` and JSONL files, which are now only migration
sources.

To upgrade history from an older installation:

```bash
openclaw gateway stop
openclaw backup create --verify
openclaw doctor --fix
openclaw gateway start
```

Doctor migrates every configured agent and session store. If a database still
needs a migration afterwards, Doctor names it and exits non-zero. If you interrupt
Doctor, run it again to finish; its backups stay available.

If a legacy session index cannot be read, the Gateway does not become ready and
prints the `doctor --fix` command to run. The original files stay in place.

After an update blocked by `ENAMETOOLONG`, rerun `openclaw update repair`.

### How Doctor handles retained legacy files

Doctor keeps every original it cannot verify. It never overwrites current SQLite
state with old settings and never brings back deleted sessions.

| Situation                                     | What to do                                                                                                                                                                                   |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Content is already in SQLite                  | Nothing. Doctor archives the file as `superseded by SQLite (N of M events present)`.                                                                                                         |
| Content is changed, malformed, or conflicting | Compare the named events with a verified backup. Keep the original, restore a corrected JSONL at the named path, then rerun recovery.                                                        |
| A source file is missing                      | Doctor rebuilds or settles it when it can. Otherwise restore the named file from a verified backup, then rerun recovery.                                                                     |
| You restored a file from backup               | Run `openclaw doctor --session-sqlite recover`, then `openclaw doctor --fix`.                                                                                                                |
| A transcript is empty                         | Doctor uses its `.jsonl.bak-<pid>-<timestamp>` copy or existing SQLite rows. Keep transcripts and their backups together at the reported paths.                                              |
| A transcript is not in the legacy index       | Doctor imports it when its owner is clear. Renamed or duplicate copies are reported.                                                                                                         |
| Archived copies of one transcript differ      | Keep the originals and migration manifests while you resolve them, then rerun `openclaw doctor --fix`.                                                                                       |
| A plugin migration is pending                 | The files stay protected and Doctor warns once. Disabling or uninstalling the plugin releases them. See [Pending plugin migrations](/cli/doctor/state-migrations#pending-plugin-migrations). |

Doctor shows at most five examples of each historical transcript finding. To list
every one:

```bash
openclaw doctor --session-sqlite dry-run --session-sqlite-all-agents --json
```

Keep the remaining originals and migration manifests. Recovery and
`openclaw update cleanup` use them.

### Changed archived registry

`historical_transcript_deferred` can mean that an archived session registry no
longer matches its migration record. Copying, touching, or editing an archive can
cause this. Doctor then skips historical import for that store and keeps the
originals. It does not mean that SQLite is corrupt.

1. Check whether your conversations are visible:

   ```bash
   openclaw doctor --session-sqlite inspect --session-sqlite-all-agents
   ```

   If nothing is missing, no action is needed.

2. If history is missing, stop the Gateway, create a verified backup, and retry the
   import:

   ```bash
   openclaw doctor --session-sqlite recover --session-sqlite-all-agents
   ```

3. If it is still missing, ask the maintainers for help. Give them the warning and the inspection output. Keep transcript contents and raw
   manifests private.

Do not delete or edit archives or anything under
`<state-dir>/session-sqlite-migration-runs/` to silence the warning. Import and
restore also refuse a `session-sqlite-import-archive` directory that you moved
behind a symlink. There is no automatic recovery for that case; leave the files
unchanged and ask for help.

### Import staging and validation

Importing large histories needs disk space for the original files, a temporary
copy, and the new database at the same time, on both the system temporary volume
and the state volume. The database can be larger than the JSONL files.

| Mode       | Changes files | Behavior                                                                      |
| ---------- | ------------- | ----------------------------------------------------------------------------- |
| `inspect`  | No            | Read SQLite counts and report on selected legacy files.                       |
| `dry-run`  | No            | Parse legacy files, count importable rows, and report issues.                 |
| `validate` | No            | Compare legacy sessions and transcripts with SQLite.                          |
| `import`   | Yes           | Import legacy sessions and transcripts into SQLite, then archive the sources. |
| `compact`  | Yes           | Shrink the selected agent databases.                                          |
| `recover`  | Yes           | Restore a failed migration run and report any remaining issues.               |
| `restore`  | Yes           | Move archived transcript files back without deleting SQLite data.             |

Stop the Gateway before a mode that changes files. Those modes fail while another
process is using the database.

| Selector                        | Selects                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| None                            | The default agent's store.                                                                                                     |
| `--session-sqlite-agent <id>`   | One configured agent. With `--session-sqlite-store`, the expected owner of that database (default `main`).                     |
| `--session-sqlite-all-agents`   | Configured and discovered agent stores.                                                                                        |
| `--session-sqlite-store <path>` | One `.sqlite` database or legacy `sessions.json`. For a mode that changes files, it must be inside the active state directory. |

`dry-run`, `import`, and `validate` only select existing legacy sources, so a
`.sqlite` path selects nothing. Check the reported target count. To maintain
another installation, set `OPENCLAW_STATE_DIR` to its state directory.

With the Gateway stopped and its state backed up, import legacy history:

```bash
openclaw doctor --session-sqlite inspect --session-sqlite-all-agents
openclaw doctor --session-sqlite dry-run --session-sqlite-all-agents --json
openclaw doctor --session-sqlite import --session-sqlite-all-agents
openclaw doctor --session-sqlite inspect --session-sqlite-all-agents --json
```

`validate` exits non-zero when a legacy session or event is missing from SQLite or
conflicts with it. After a successful import it may have nothing left to check;
use `inspect` instead.

After deleting or archiving large transcripts, shrink the agent databases:

```bash
openclaw doctor --session-sqlite compact --session-sqlite-all-agents
```

#### Recover a failed import

Keep the Gateway stopped and run:

```bash
openclaw doctor --session-sqlite recover --github-issue
```

Recovery restores the files moved by the failed import and checks the affected
stores. If issues remain, it writes `.failure.md` and `.failure.json` reports with
private content removed.

`--github-issue` offers to file the report in `openclaw/openclaw` with the GitHub
CLI, or opens it in a browser. It asks first; add `--yes` to approve in a
noninteractive run. Transcripts, secrets, and raw environment values are left
out.

When there is no failed import, recovery checks the selected databases instead
and rebuilds damaged indexes. A database with confirmed corruption is renamed with
a `.corrupt-<timestamp>` suffix, together with its sidecar files.

`restore` only moves archived files back. It reports a conflict when the original
path already exists.

#### Remove recovery data

After you have checked the current history, preview what can be removed:

```bash
openclaw update cleanup --dry-run
```

Then stop the Gateway and everything else that reads the databases, and run
`openclaw update cleanup`. This permanently deletes eligible rollback originals.
Current history and your own backups stay. See
[Update cleanup](/cli/update#update-cleanup).

### Hard-linked legacy artifacts

Doctor refuses a legacy `sessions.json` or transcript that has another hard link.
The message names the path and its link count.

To fix a file that was never imported:

1. Stop the Gateway and create a verified backup.
2. Copy the contents to a **new** file in the same directory, with the same
   permissions.
3. Check that the contents match and the new file has one link.
4. Rename it over the reported path and rerun the same Doctor command.

If an earlier migration was interrupted, or the path is an archived file, run
`openclaw doctor --session-sqlite recover` with the same profile and selectors
first. Replacing archived files with copies can prevent restoration.

### Downgrading after session SQLite migration

Follow [Downgrade](/install/updating#downgrade) before starting an older release.
With all OpenClaw processes stopped, this command puts the archived transcripts
back at their original paths:

```bash
openclaw doctor --session-sqlite restore --session-sqlite-all-agents
```

It does not reverse schema migrations or replace a pre-update backup. Run it
before `openclaw update cleanup` deletes the originals. An older file-backed
version cannot see sessions created only in SQLite.

Restoring also brings back chats you deleted. If a session with the same ID was
created in the meantime, the restored files cannot be imported and the Gateway
does not start. Stop it and move those files out of the agent's `sessions`
folder.

If you upgrade again, run `inspect` and `dry-run` before importing.

## Historical upgrade plan recovery

Older OpenClaw releases used a copy-and-swap work tree under
`<state-dir>/.upgrade-<version>-<id>/plan.json` during state upgrades. Current
releases do not create those work trees and refuse to replay them automatically:
Gateway startup, public `openclaw doctor` entry points, and `openclaw update`
candidate preflight inspect the selected state root at admission and exit with a
`HOLD:` refusal before opening, repairing, or renaming any database. The release
launcher also refuses to start the Gateway, roll back a failed trial, or finish
an interrupted release switch. Other CLI commands stay available, including
`openclaw gateway stop` and `openclaw backup restore`.

Follow this offline procedure when that hold triggers:

1. **Keep all writers stopped and inhibit relaunch.** Do not start the Gateway,
   rerun `openclaw update`, or attempt to force or re-run historical
   copy-and-swap replay. Observing no process once is not a relaunch interlock:
   keep your service supervisor from starting another Gateway, Doctor, or SQLite
   maintenance writer throughout recovery.
2. **Preserve the whole affected set and failed generation untouched.** Keep
   `<state-dir>/.upgrade-*` (including `plan.json` and any staged files), the
   complete shared-state database family (`<state-dir>/state/openclaw.sqlite`
   plus any `-wal`, `-shm`, and `-journal` sidecars), every configured/registered
   agent database family (default `agents/<id>/agent/openclaw-agent.sqlite` as
   well as any external `agentDir` or configured store paths, each with all
   `-wal`, `-shm`, and `-journal` sidecars), any `.pre-<appVersion>` preserved
   files or staged config replacements beside external destinations, and the
   complete failed generation. Do not delete `.upgrade-*` to silence the hold,
   do not manually rename staged files over live databases, and do not overlay
   the frozen evidence tree.
3. **Inspect the plan read-only.** Read `<state-dir>/.upgrade-*/plan.json` as
   data with a read-only viewer (for example `cat` or `jq`) to record
   `appVersion` and the listed `ops` (`live`, `kind`, and optional `next`, which
   is absent for `remove`). Do not execute it or use its paths as rename
   instructions. The fence also triggers `HOLD:` on a non-regular entry, an
   unreadable or malformed `plan.json`, or a state-directory listing/permission
   error (such as `EACCES`); in those cases record the exact I/O, permission, or
   parse error and preserve the raw evidence rather than assuming a regular
   readable `plan.json` exists.
4. **Recover via one of two distinct offline routes, then verify before restarting.**
   Neither route can manufacture an earlier consistent state from a historical
   plan, and the two routes are not interchangeable. Preserve the failed
   generation separately before activating any recovered root:
   - **Offline archive activation (product backup route):** run
     `openclaw backup restore <archive> --target <fresh-directory>` to verify
     and extract a pre-incident archive into a **fresh, empty staging
     directory** outside live state and agent roots. That command refuses live
     or non-empty targets and performs **staging only** — it does not activate
     the installation. Then follow the offline activation steps in
     [Backup](/cli/backup) (`docs/cli/backup.md`) to select the verified state,
     config, and agent assets from `manifest.json` and swap them into place
     offline. Note that archive verification checks archive contents and
     integrity, not that all original writers were stopped, that the archive
     predates the incident, or that a legacy archive without an inventory
     captured every database.
   - **Stopped-set-image undo (deployment owner's bound-image route):** where
     your deployment uses a bound stopped-set image (for example the deployment
     owner's `STOPPED-SET-IMAGE.md` runbook with a matching cutover journal and
     image manifest digest), follow that runbook's scoped restore workflow to
     undo the covered scope offline while retaining displaced files separately.
     A stopped-set image restores only its bound covered scope (excluding
     unspecified bulk trees) and is not a generic whole-installation archive.
   - **Verify before restarting:** do not restart the Gateway until the selected
     recovery root is verified complete, passes offline SQLite integrity checks
     (`PRAGMA integrity_check`), and is free of pending `.upgrade-*` historical
     intent.
5. **Escalate privately if no verified backup or bound image exists.** Leave the
   affected state root frozen and contact your deployment operator or OpenClaw
   maintainers privately with the minimum necessary diagnostics (the exact
   `HOLD:` message, `.upgrade-*` directory listing, and read-only `plan.json`
   metadata). Do not post raw state contents, session transcripts, credentials,
   or deployment-identifying paths in a public issue.

## Related

- [`openclaw doctor`](/cli/doctor)
- [Legacy state migration](/cli/doctor/state-migrations)
- [Database schemas](/reference/database-schemas)
- [Update cleanup](/cli/update#update-cleanup)
