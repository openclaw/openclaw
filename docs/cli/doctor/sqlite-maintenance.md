---
summary: "Shared-state compaction plus targeted session SQLite inspection, import, and recovery"
title: "SQLite maintenance and session migration"
read_when:
  - You are compacting or verifying an OpenClaw SQLite database
  - You are importing, validating, or recovering legacy session history
---

SQLite repairs and compaction run offline, with the Gateway stopped. The session
`inspect` and `validate` modes are read-only and can run while the Gateway is up,
though validation adds load and can observe new commits. This page covers
shared-state compaction and the targeted session SQLite modes.

SQLite keeps pages freed by deletes inside the database file for reuse. Databases
created with `auto_vacuum=NONE` cannot release them through routine incremental
reclamation, and a plain `VACUUM` shrinks the file once without changing that
mode. The Doctor `compact` commands below also enable `auto_vacuum=INCREMENTAL`.
Compaction keeps retained data and does not change retention settings.

Normal updates convert existing shared-state and agent databases to
`INCREMENTAL` once, after Doctor schema repairs. Databases already using `FULL` or
`INCREMENTAL` are left alone. The conversion needs temporary disk space. Low or
unmeasurable free space (including on a possible SQLite temporary volume), unsafe
file aliases, or an active SQLite reader defer it and print the matching manual
command; the update continues. Failed integrity checks or an unverified conversion
fail the update.

Incremental reclamation does not repack partially filled pages, so run explicit
offline compaction after large cleanups.

On Linux, child processes left in a stopped Gateway service's systemd cgroup block
Doctor and update maintenance. Check the service status and journal and stop the
remaining children (root-owned children may need an administrator) before retrying.

## Outdated worker instructions

If a resumed worker still follows instructions you replaced, stop the Gateway
and run `openclaw doctor --fix`. Upgrades and Gateway startup don't run this
check, because it reads every saved session.

Before removing generated instructions, OpenClaw verifies a backup of the
affected database, including archived history. Keep the backup at the reported
path. OpenClaw preserves your messages and attachments and leaves instructions
in place when it can’t verify their source.

## Shared state SQLite compaction

See [Database schemas](/reference/database-schemas) for schema versioning, integrity checks, and downgrade recovery.

`openclaw doctor --state-sqlite compact` compacts the shared state database at
`<state-dir>/state/openclaw.sqlite`. It does not accept another path and is not
part of `openclaw doctor --fix`. It refuses to run while a Gateway or another
SQLite maintenance command holds the state lock, including when
`OPENCLAW_ALLOW_MULTI_GATEWAY=1` is set.

Stop the Gateway and create a verified backup first:

```bash
openclaw gateway stop
openclaw backup create --verify
openclaw doctor --state-sqlite compact --json
openclaw gateway start
```

The command:

1. Requires a regular file at the shared-state path. A missing
   database is reported as `skipped` and exits successfully.
2. Validates the current supported schema version and
   `schema_meta.role = "global"` before checkpointing or changing the file.
3. Requires a non-busy `wal_checkpoint(TRUNCATE)`. Stop any remaining OpenClaw
   process and retry if the checkpoint is busy.
4. Sets `auto_vacuum` to `INCREMENTAL`, runs a full `VACUUM`, and checkpoints
   again.
5. Runs `quick_check`, `integrity_check`, and `foreign_key_check`, then
   reapplies owner-only permissions to the database and SQLite sidecar files.

JSON output reports database and WAL sizes, freelist pages, page size and
`auto_vacuum` before and after, reclaimed bytes, and the `quick_check` and
`integrity_check` results. `foreign_key_check` must pass for compaction to
proceed; it has no separate field. `auto_vacuum` is `0` for none, `1` for full,
and `2` for incremental.

Compaction fails without changes when the schema is older, newer than the running
build, or belongs to an agent database. Run `openclaw doctor --fix` first for an
older shared-state schema. Restore a compatible backup or upgrade OpenClaw for a
newer one.

## Session SQLite migration

Runtime session rows and transcripts live in SQLite, by default at
`~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`. Gateway startup
migrates legacy session JSON/JSONL files before checking readiness; runtime reads
use only SQLite. An unreadable legacy session index stays in place with its
transcripts, and startup refuses readiness and prints the active profile's
`doctor --fix` command until it is repaired.

To upgrade history from an older file-backed installation, stop the Gateway
(`openclaw gateway stop`), back up its state (`openclaw backup create --verify`),
and run `openclaw doctor --fix` before restarting it with
`openclaw gateway start`.

Doctor migrates databases at every configured `agents.entries.<id>.agentDir`
(including custom paths), configured session stores, and retained legacy
databases. If a database still needs a schema migration after `--fix`, Doctor
reports its path and exits non-zero instead of printing `Doctor complete`.

Before an agent schema migration, Doctor checks database integrity read-only and
prints progress every 10 seconds (size, elapsed time, phase). After Ctrl+C or
SIGTERM, rerun Doctor to finish; pre-migration backups stay available.

`openclaw doctor --session-sqlite <mode>` provides targeted inspection, import,
validation and maintenance (see [Import staging and validation](#import-staging-and-validation)).
Legacy `sessions.json` files are migration sources. Hot transcript JSONL files
are archived after a successful import; archive-tier JSONL files are support
artifacts, not runtime fallbacks.

Archive filenames stay within 255 UTF-8 bytes (a readable prefix plus a stable
hash); receipts keep the original paths and session keys. After upgrading from an
update blocked by `ENAMETOOLONG`, rerun `openclaw update repair`.

### How Doctor handles retained legacy files

Doctor keeps every original it cannot verify and never replays old settings over
current SQLite state or resurrects deleted sessions. Specifically:

- **Verified content is archived.** Legacy JSONL whose events are already in
  SQLite (including a prefix of a longer SQLite transcript) is archived and noted
  in its receipt as `superseded by SQLite (N of M events present)`, where N is the
  legacy event count and M the SQLite count. Missing suffix events are imported
  first. Heading-only rewrites from Doctor's inbound-context normalization still
  verify.
- **Unverifiable content stays put.** Changed, malformed or conflicting sources,
  conflicting identities or missing middle events are named in the finding.
  Compare the events with a verified backup, keep the original, restore a
  corrected JSONL at the named path, then rerun recovery. One agent's failure does
  not block another.
- **Missing sources.** A missing `sessions.json` is rebuilt from the receipt's
  recorded hashes, and a missing primary JSONL is settled when its recorded size
  and SHA-256 match SQLite. Otherwise restore the named file from a verified
  backup before rerunning recovery. A directory without `sessions.json` is
  recovered from verified transcript headers.
- **Restored copies.** A restored file with the recorded SHA-256 and size stays
  valid even if its inode or modification time changed; `--session-sqlite recover`
  records its new identity. If the database file was replaced, recovery verifies
  retained content against the current database first. Missing originals are
  named with the database they could not recover into; restore them from a
  verified backup, then rerun `openclaw doctor --fix`.
- **Zero-byte transcripts.** Recovery verifies the largest
  `.jsonl.bak-<pid>-<timestamp>` sibling (or existing SQLite rows) before
  archiving the empty original. Backups are untouched. If neither proves the
  history, Doctor names the transcript and database paths to restore. Keep moved
  transcripts and their backups together at the reported original paths.
- **Unregistered transcripts.** Primary transcripts omitted from the legacy
  registry (including timestamp-prefixed names) are imported after header,
  identity and owner checks. Renamed copies get a filename-mismatch warning; files
  claiming the same identity are kept separate and reported. History without a
  registry owner is recovered as an archived session only when its agent owner is
  unambiguous.
- **Duplicate and missing archives.** Identical archived copies of one transcript
  count as one; copies with different bytes stay protected and are named. Keep
  the originals and migration manifests while resolving them, then rerun
  `openclaw doctor --fix`. A
  missing archive is redirected to an identical survivor when available;
  otherwise history only in that file cannot be recovered.
- **Plugin migrations.** When a plugin migration is deferred, its inputs stay
  protected and Doctor reports one pending-plugin warning; warning-only results
  exit successfully and do not need `recover`. Disabling or uninstalling the
  plugin releases the obligation. New files outside an active receipt stay in
  place until Doctor's named commands finish the old migration. A retained
  plugin source conflict does not block Gateway readiness after core import.

Rerunning import can recover primary history moved into protected archives by an
earlier migration. Diagnostic trajectory envelopes, deleted artifacts,
unsupported files, conflicting identities and ambiguous ownership are not turned
into conversations.

`inspect` reports actual SQLite row counts even when retained input needs repair.
Recovery reports list every remaining issue code.

Normal Doctor summarizes historical transcript notices with at most five examples;
`openclaw update status` shows at most five `historical_transcript_deferred`
examples per session store and omits findings already resolved. For every finding,
run `openclaw doctor --session-sqlite dry-run --session-sqlite-all-agents --json`.
Keep the remaining originals and migration manifests for recovery and
`openclaw update cleanup`.

### Changed archived registry

`historical_transcript_deferred` can report that an archived session registry no
longer matches its migration receipt. The receipt identifies the original file by
device, inode, modification time, size and SHA-256 (not an agent or install ID).
A device-number change after a volume remount is accepted; the rest must match.
Copying, replacing, touching or editing an archive can invalidate the receipt.

For a byte-identical registry copied back to its recorded path, explicit
`openclaw doctor --session-sqlite recover` can record the new inode. The device,
modification time, size and SHA-256 must still match, and the registry must be an
unaliased regular file with verified agent ownership.

This does not relocate a whole migration archive. If
`session-sqlite-import-archive` was moved to another volume behind a directory
symlink, import and restore refuse it and there is no automatic CLI recovery.
Preserve the symlink, relocated archive and
`<state-dir>/session-sqlite-migration-runs/` unchanged, make a verified backup,
and contact the maintainers with the Doctor warning and
`openclaw doctor --session-sqlite inspect --session-sqlite-all-agents` output.
Keep transcript contents and raw manifests private. Do not delete or rewrite
archives or receipts to silence the warning.

The identity format is the same in 2026.9.4 and 2026.9.5; 2026.9.5 added historical
archive discovery that checks these older receipts.

A verified archived registry can contain legacy cron summary entries without a
`sessionId`. Doctor skips them with `entry_invalid` warnings and imports the
verified transcripts. With the Gateway stopped, run
`openclaw doctor --session-sqlite recover --session-sqlite-all-agents` to retry
an earlier deferred import. Unreadable registries, malformed JSON or UTF-8, and
changed archive identities still defer historical import for the store.

For an unverified registry, Doctor skips historical import for that store and
keeps the originals. This warning alone does not mean SQLite corruption or require
a rollback. If all expected conversations are visible, no action is needed; check
with `openclaw doctor --session-sqlite inspect --session-sqlite-all-agents`.

If history is missing, preserve the named archive and
`<state-dir>/session-sqlite-migration-runs/`, make a verified backup, and ask for
recovery help with the warning and inspection output. Keep transcript contents
and raw manifests private. `doctor --fix` does not reset an unverified
fingerprint; do not delete or edit receipts to silence the warning.

### Import staging and validation

Doctor stages transcript payloads in a temporary SQLite database instead of
memory, and archives raw transcripts with a same-filesystem move. For large
histories, plan disk space for the original JSON/JSONL files, the temporary
spool, and the destination database and WAL at the same time, on both the system
temporary volume and the state volume. The SQLite database can be larger than the
JSONL. There is no fixed disk, RAM or migration-time guarantee. Staging is deleted
when the operation finishes; retries start from the original sources.

After import, Doctor checkpoints and incrementally vacuums databases that already
support auto-vacuum. Databases without auto-vacuum still need a full `VACUUM`
(the `compact` modes) to enable it.

The regular `openclaw doctor` pass also reports stored SQLite transcripts whose
initial session header was never saved. `openclaw doctor --fix` adds a header and
rebuilds transcript indexes, keeping event IDs, parent links, timestamps and
session-list order. Headerless legacy or malformed transcripts stay rejected until
their migration can validate them.

Modes:

| Mode       | Behavior                                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| `inspect`  | Read SQLite counts and any selected legacy-source diagnostics without importing; legacy files are not required.        |
| `dry-run`  | Parse legacy entries and transcript JSONL files, count importable rows, and report issues without writing SQLite rows. |
| `import`   | Import legacy entries and transcript events into SQLite for the selected targets.                                      |
| `validate` | Verify selected legacy session identities and transcript contents against SQLite.                                      |
| `compact`  | Checkpoint and VACUUM selected agent SQLite databases to reclaim free pages after large deletes or archive cleanup.    |
| `recover`  | Restore a failed migration run, settle leftover active JSONL files, and report any remaining recovery issues.          |
| `restore`  | Restore archived transcript artifacts from recorded migration manifests without deleting SQLite data.                  |

Selectors:

- Default: the configured default agent store; SQLite inspection does not require a legacy file.
- `--session-sqlite-agent <id>`: one configured agent, or the expected database owner when paired with `--session-sqlite-store` (which otherwise assumes `main`).
- `--session-sqlite-all-agents`: configured agent stores plus discovered agent stores.
- `--session-sqlite-store <path>`: one explicit `.sqlite` database or legacy `sessions.json` path.

`dry-run`, `import` and `validate` select existing legacy sources only; an explicit
`.sqlite` path selects nothing in those modes. Use `inspect`, `compact` or
`recover` for a SQLite target. Recovering or restoring archived sources needs the
original legacy selector or all-agent discovery. Legacy `sessions.json` paths
resolve to their SQLite stores for maintenance.

With the Gateway stopped and its state backed up, inspect and import legacy
history:

```bash
openclaw doctor --session-sqlite inspect --session-sqlite-all-agents
openclaw doctor --session-sqlite dry-run --session-sqlite-all-agents --json
openclaw doctor --session-sqlite import --session-sqlite-all-agents
openclaw doctor --session-sqlite inspect --session-sqlite-all-agents --json
```

`import` validates rows and transcript event counts before archiving legacy
sources. After a successful import, `validate` may select nothing; use `inspect`
to see SQLite state. While legacy sources remain, `validate` exits non-zero when a
selected entry is missing from SQLite, a session id differs, or legacy transcript
events are absent or conflict. Additional SQLite events do not fail validation.
With `--session-sqlite-store <path>`, check the reported target count: a
nonexistent legacy source selects no targets.

SQLite deletes do not shrink the database file immediately. After deleting or
archiving large transcripts, run
`openclaw doctor --session-sqlite compact --session-sqlite-all-agents` to
checkpoint WAL files, run `VACUUM`, and report before/after sizes. Compaction
needs a regular file with the current agent schema and owner metadata.

`import`, `compact`, `recover` and `restore` change files: stop the Gateway first;
they fail instead of racing live writes or other maintenance. `inspect`, `dry-run`
and `validate` are read-only. A `--session-sqlite-store` target for a changing
mode must be inside the active state directory; set `OPENCLAW_STATE_DIR` to the
store's state directory to maintain another installation. Hard-linked targets
(including WAL, shared-memory and journal sidecars) are rejected.

Each import writes a manifest under
`~/.openclaw/session-sqlite-migration-runs/` before moving transcripts into the
archive, so an interrupted import stays restorable. If an explicit import fails
after files moved, keep the Gateway stopped and run recovery:

```bash
openclaw doctor --session-sqlite recover --github-issue
```

Use `--yes` to authorize issue creation during noninteractive recovery. Without
it, redirected input, `--non-interactive`, and JSON output skip the prompt and
record why issue creation was skipped.

Recovery restores the latest failed manifest's archived files, validates the
affected targets, and writes sanitized `.failure.md` and `.failure.json` reports
when issues remain. Reports include the run ID, failure timestamp (or
`not recorded`), target, and failure code and error. JSON keeps the combined
`issues` and adds `recoveryIssues` for inspected targets. A recovery with zero
current issues does not open a GitHub issue; repeating a completed recovery is a
no-op.

When no failed manifest exists, recovery checks the selected SQLite databases
(`quick_check`, `integrity_check`, `foreign_key_check`) on temporary copies. It
repairs corrupt required indexes in place after schema and owner checks. Schema,
owner and I/O errors, and failed index repairs, leave the database in place with
a diagnostic. Other confirmed corruption or orphaned sidecars renames the DB, WAL,
SHM and rollback-journal set with one `.corrupt-<timestamp>` suffix.

With `--github-issue --yes`, doctor creates the issue in `openclaw/openclaw` with
the GitHub CLI. If the CLI is unavailable or GitHub rejects the request, doctor
can open the sanitized report in a browser when its URL is small enough. Without
confirmation, doctor writes the local report and skips issue creation. The issue
body omits transcript contents, raw environment, secrets and unbounded config.
Doctor never files the same report twice. JSON output includes the issue status
but not the private receipt or prefilled URL.

`restore` is the lower-level undo. It moves archived files back from manifest
`sourcePath -> archivePath` records only when the original path is missing,
reports conflicts for existing originals, and leaves SQLite in place. When several
manifests recorded the same path, identical archives are treated as duplicates and
one nonempty `sessions.json` can supersede empty copies; distinct nonempty indexes
or transcripts, invalid archives, and archives missing without a recorded restore
block the operation.

Reimporting an unchanged, restored index keeps current SQLite session metadata
(labels, activity timestamps, current session) and reconciles transcript history.
A changed restore receipt leaves that target's originals in place with a warning.
If recovery history is unreadable, Doctor reconciles each session and moves
conflicting or malformed history with a verified owner to the archive as protected
input; unverified ownership leaves originals in place. Compare the named events
with a verified backup, and use `--session-sqlite restore` before correcting an
archived source and retrying Doctor. Keep recovery manifests with their original
files.

After verifying the migration and current history, use
`openclaw update cleanup --dry-run` to inspect retained recovery data without
stopping the Gateway. Apply with `openclaw update cleanup` or
`openclaw update cleanup --yes --json` only after stopping the Gateway, other
SQLite maintenance, and all database readers (including session-listing watchers)
for the same profile/state directory. This permanently retires eligible rollback
originals; it does not remove current SQLite history or operator backups.
Interrupted cleanup can be resumed. See [Update cleanup](/cli/update#update-cleanup).

### Hard-linked legacy artifacts

Doctor refuses a legacy `sessions.json` or transcript artifact when another hard
link shares its inode. The diagnostic names the path, device, inode and link count
(`nlink`). Doctor does not search for the other links.

For a legacy source rejected before it was recorded for archival, stop the Gateway
and create a verified backup. Copy the contents to a **new** regular file in the
same directory, keeping permissions. Verify identical contents and a link count of
one, rename it over the reported path, and rerun the same Doctor command. Do not
overwrite the source in place or create another hard link.

If an earlier migration was interrupted or the path is an archived recovery
artifact, keep the files and manifests and run
`openclaw doctor --session-sqlite recover` with the same profile and selectors
first. Replacing recorded artifacts with copies can prevent restoration. If
recovery still refuses, keep the evidence for support.

### Downgrading after session SQLite migration

Follow [Downgrade](/install/updating#downgrade) before starting an older release.
With writers stopped, `openclaw doctor --session-sqlite restore
--session-sqlite-all-agents` restores manifest-recorded legacy transcript
artifacts to their original paths. This supports recovery from retained originals;
it does not reverse SQLite schema migrations or replace a pre-update backup.

Restoring also brings back chats you deleted. If a session with the same ID was
created in the meantime, the restored files cannot be imported and the Gateway
does not start. Stop it and move those files out of the agent's `sessions`
folder.

Run recovery before `openclaw update cleanup` retires those originals. After
cleanup, restore reports intentional disposal and cannot recreate them. A refused
restore leaves the shared database and its WAL unchanged. Sessions created only in
SQLite will not appear to an older file-backed runtime. If you upgrade again, use
the validation sequence above to compare restored artifacts with SQLite rows
before importing.
