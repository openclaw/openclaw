---
doc-schema-version: 1
summary: "CLI reference for `openclaw backup` (local and offsite archives, SQLite snapshots, Git history, and schedules)"
read_when:
  - You want a first-class backup archive for local OpenClaw state
  - You need a compact, verified snapshot of one OpenClaw SQLite database
  - You want scheduled, versioned database backups in an operator-owned Git repository
  - You want encrypted offsite archives, retention, or external backup status
  - You want to preview which paths would be included before reset or uninstall
  - You want to restore from a `.tar.gz` archive previously created by `openclaw backup`
title: "Backup"
---

# `openclaw backup`

Back up OpenClaw state, config, auth profiles, channel/provider credentials,
sessions, and optionally workspaces, locally or to a named
[storage location](/concepts/storage-locations). SQLite snapshots and Git history
are database-only alternatives. For recovery procedures, see
[Backups](/install/backups).

```bash
openclaw backup create --verify
openclaw backup create --dry-run --json
openclaw backup create --to offsite --keep-daily 7 --keep-weekly 4 --keep-monthly 12
openclaw backup list --from offsite
openclaw backup verify ./2026-03-09T08-00-00.000+08-00-openclaw-backup.tar.gz
openclaw backup restore --from offsite latest --target ./restored-openclaw
openclaw backup sqlite create --agent main --repository ~/Backups/openclaw-sqlite
openclaw backup sqlite list --repository ~/Backups/openclaw-sqlite
openclaw backup git create --repository ~/Backups/openclaw-git --all --push
openclaw backup enable --to offsite --every 24h --keep-daily 7
openclaw backup disable
openclaw backup record --status ok --target host-restic --bytes 1048576
```

Archive `create`, `list`, `verify`, `restore`, `record`, and the `sqlite`
subcommands accept `--json` for one machine-readable result on stdout. Text output
escapes control characters (`\n`, `\t`, `\r`); paths, stored records, and JSON keep
original values. Required paths must not be blank; `~/` expands from the
effective OpenClaw home.

## Create an archive

| Option                                            | Meaning                                                                                  |
| ------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `--output <path>`                                 | Archive path or destination directory. With `--to`, also keep a local copy.              |
| `--to <location>`                                 | Upload the verified archive to an [offsite location](#offsite-archives).                 |
| `--namespace <name>`                              | Offsite namespace. Default: sanitized hostname.                                          |
| `--claim-namespace`                               | Deliberately take over the offsite namespace for this installation.                      |
| `--keep-daily`, `--keep-weekly`, `--keep-monthly` | Offsite [retention](#offsite-retention) counts.                                          |
| `--dry-run`                                       | Print the backup plan without writing the archive; reads shared-state metadata in place. |
| `--verify`                                        | Verify the archive after writing it. Always on with `--to`.                              |
| `--json`                                          | Output JSON. Progress goes to stderr.                                                    |
| `--no-include-workspace`                          | Omit workspace files; keep state, config, credentials, and agent databases.              |
| `--only-config`                                   | Archive only the active JSON config file, **not** its `$include` files.                  |
| `--local-companion`                               | [Local restart checkpoint](#local-companion-checkpoints) without PostgreSQL rows.        |
| `--exclude-worktree-templates`                    | Omit registered, regenerable worktree templates; live checkouts stay.                    |
| `--exclude-migration-backups`                     | Omit Doctor's [pre-migration originals](#pre-migration-originals).                       |

- Default output is a timestamped `.tar.gz` (local time with UTC offset) in the
  current directory, or your home directory if the current directory is inside a
  backed-up source. Existing files are never overwritten; output inside a source
  tree is rejected.
- Full archives include the active config and all required `$include` files, even
  outside the state directory, as authored (no resolved secrets). Symlinked configs
  keep the link plus the resolved file. Unresolved includes, unsafe include
  aliases, and files changing during capture fail creation: fix the file, use
  regular-file include paths, or pause edits and retry.
- `--only-config` is not a complete modular-config recovery point and cannot be
  combined with `--local-companion`.
- Each database snapshot is consistent on its own; the archive is not one atomic
  snapshot across config and all databases.
- FIFOs and special files are skipped. A file that becomes a FIFO during capture
  fails the backup; retry when the workspace is idle.
- Ctrl-C or SIGTERM removes the partial archive. An already published archive is
  kept.

### Verify an archive

`openclaw backup verify <archive>` checks for exactly one root `manifest.json`,
rejects traversal paths and unsafe or nested symbolic links, confirms each
declared payload exists, and validates every SQLite snapshot (integrity, role,
agent identity, no sidecars) and PostgreSQL capture (manifest hash, exports,
anchors). Other files stay opaque. Legacy archives without a snapshot inventory
report `sqliteInventoryVerified: false`.

Archive members live under a timestamped root and `payload/`, so searching for
`.openclaw/agents/` finds nothing. Use the root `manifest.json` (`sqliteSnapshots`)
or `backup verify` instead. A path `covered by` another asset is included through
that parent.

## What gets backed up

- The state directory (usually `~/.openclaw`) and the active config file
- `credentials/` when it is outside the state directory
- Every configured agent directory, including custom `agentDir` roots, which hold
  `openclaw-agent.sqlite` with auth profiles
- Workspaces from the current config, unless `--no-include-workspace`
- Durable resources declared by activated plugins through
  [`backupResources`](/plugins/manifest/surfaces#backupresources-reference)

Nested roots are not duplicated. Missing paths are reported as skipped. Distinct
agents sharing one database file refuse the backup. Explicit config, credentials,
workspace, agent, and plugin-included paths override every exclusion below.

### Omitted paths

| Path                                                                                   | Recovery                                                                      |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| State `dev/`, `git/`, `npm/`, `npm-runtime/`, `plugin-runtime-deps/`, `tmp/`, `tools/` | Reinstall or update the runtime or plugin. Commit or copy local `dev/` edits. |
| State `.pnpm-store/`                                                                   | `pnpm install` refills it; offline installs need cached packages.             |
| `extensions/**/node_modules/`                                                          | `openclaw plugins update <id>` or `openclaw plugins install <spec> --force`.  |
| `plugin-skills/`                                                                       | `openclaw skills list` or a new agent session rebuilds it.                    |
| `agents/<agentId>/agent/**/{tmp,.tmp}/`                                                | Regenerable.                                                                  |
| Registered managed chat worktrees                                                      | Recorded checkout paths only.                                                 |
| `<stateDir>.update-captures/` and marked capture directories                           | [Private update captures](#private-update-captures).                          |
| Legacy audit raw files and `.quarantined-*`                                            | Sanitized replacements and SQLite audit history are included.                 |

<a id="pre-migration-originals"></a>

`--exclude-migration-backups` omits only these files beside each database. They
are included by default because they are the only way to undo the last migration;
omit them only if you keep a separate pre-upgrade backup. They are listed as
`excluded`.

- `<database>.pre-startup-migration-<id>.bak`
- `<database>.pre-startup-migration-<id>.scoped.bak`
- `<database>.pre-startup-migration-<id>.postgres.bak` (directory)
- `<database>.pre-startup-migration-restart-recovery-<id>.bak`

`--exclude-worktree-templates` omits recorded template generations under current,
previous, and custom worktree roots, listed as `regenerable`.

### Volatile files

| State-relative scope                          | Skipped entries                                       |
| --------------------------------------------- | ----------------------------------------------------- |
| `sessions/**`                                 | `.jsonl`, `.log`                                      |
| `agents/<agentId>/sessions/**`                | `.jsonl`, `.log`                                      |
| `cron/runs/**`                                | `.jsonl`, `.log`                                      |
| `logs/**`                                     | `.jsonl`, `.log`                                      |
| `delivery-queue/**`                           | `.json`, `.delivered`, `.tmp`                         |
| `session-delivery-queue/**`                   | `.json`, `.delivered`, `.tmp`                         |
| `browser/<profile>/user-data/`                | `SingletonCookie`, `SingletonLock`, `SingletonSocket` |
| `sandbox/skills-workspaces/**`                | All entries                                           |
| Any archived root, including agent workspaces | `.sock`, `.pid`, `.tmp`, and `.tmp.*`                 |

This also omits completed transcripts and logs, so keep those separately if
needed. They appear in `skipped` with reason `volatile` and in
`skippedVolatileCount`. Files that vanish mid-run appear with reason `vanished`;
permission and I/O errors fail the archive.

### Databases

Managed SQLite databases are captured online, compacted with `VACUUM`, sanitized,
and checked for role and owner. They include the shared database, the quarantine
store, every agent database (from config, the agent registry, or the default
path, including removed agents), plugin `backupResources` with
`disposition: "include"`, and activated Codex databases in each agent's
`codex-home` (not a custom Codex `sqlite_home`). SQLite headers identify
databases named `.db`, `.sqlite3`, or with no extension. Referenced cold transcripts are embedded; a missing or corrupt one
fails creation ([cold transcripts](/install/backups#cold-transcript-backups)).

Other SQLite files are copied as raw bytes with an `opaque` warning; use their
owner's backup tool for consistent copies. The backup refuses when ownership or
aliasing is unsafe, a plugin database needs unavailable SQLite features,
hardlinked databases are outside the inventory or have more than one nonempty
WAL, or databases keep appearing after three attempts. On Windows, close programs
holding files that still fail with `EBUSY` or `EPERM`.

### Symbolic links

Links are stored as links, never followed; targets outside the state directory
are listed in `externalSymbolicLinks`. Absolute targets are kept as-is, so review
them before restoring on another host. Older releases, including v2026.9.4,
cannot restore such archives.

### Private update captures

`<stateDir>.update-captures/` is excluded from archives, SQLite snapshots, Git
backups, and support exports; selecting a file in it as a source refuses the
backup. Copied directories stay excluded if they keep their
`.openclaw-private-update-capture` marker (content
`openclaw-private-update-capture-v1` plus a newline). A malformed marker refuses
export.

## Secrets in full archives

Full archives include saved model sign-ins: shared credentials in
`state/openclaw.sqlite` (`config_machine_state` keys `authProfiles.store` and
`authProfiles.state`) and agent profiles in
`agents/<agentId>/agent/openclaw-agent.sqlite` (`auth_profile_store`,
`auth_profile_state`). See the
[credential storage map](/gateway/security/secrets-and-storage#credential-storage-map).

Archives have **no credential-redaction option**. `--exclude-secrets` applies only
to [Git backups](#versioned-git-backups), and `--only-config` can still contain
credentials. Protect archives like the state directory. To give another
installation no saved sign-ins, start it fresh instead of restoring.

## PostgreSQL stores

Archives and Git backups capture each PostgreSQL store online from a
`REPEATABLE READ READ ONLY` snapshot, one store at a time. A capture holds the
anchor, a sanitized SQLite export, and a format-2 manifest without the DSN; keep
them together. Before upgrading, keep a verified backup from the release you
might roll back to: releases such as 2026.11.3 reject `typed-v1` exports. See
[PostgreSQL operator guide](/gateway/postgresql#backup-and-restore).

Archives made before capsule inventories restore only global and agent stores;
re-run backup on the source to recover plugin stores.

## Local companion checkpoints

When every portable database family uses PostgreSQL,
`backup create --local-companion --verify` archives local files, local SQLite
databases, and PostgreSQL anchors without PostgreSQL rows. It skips Codex's
`codex-home/logs_2.sqlite`. `restore --local-companion` refuses any other archive.

This is **not disaster recovery**: PostgreSQL rows do not roll back. Stop the
Gateway before activation, keep the same PostgreSQL database, run
`openclaw doctor`, and never run both installations with the same credentials.
Checkpoints refuse pending legacy audit migrations and PostgreSQL export folders.

## Offsite archives

```bash
openclaw storage init offsite
openclaw storage test offsite
openclaw backup create --to offsite
```

Use the built-in `filesystem` provider or [Cloudflare R2](/plugins/cloudflare).
Storage configuration owns encryption and credentials ([Storage CLI](/cli/storage)).
`create --to` verifies and uploads, then deletes the local copy; an `--output` copy
is plaintext. Backups never initialize storage: an uninitialized location fails
and records the attempt. Reconnect the disk or fix the bucket; run
`openclaw storage init <name>` only for a new destination. Keep the encryption
passphrase and root marker for recovery.

Namespaces use 1–128 letters, digits, `.`, `_`, or `-` (not `.` or `..`). Keys look
like `backups/<namespace>/20260930T120000Z-a1b2c3d4.tar.gz`. Set a stable
namespace if the host may be renamed.

The first upload writes `owner.json` with this Gateway's device ID. A different
owner refuses the run. Use one namespace per installation; to take over a retired
one, stop it and pass `--claim-namespace`. A concurrently running clone needs its
own namespace.

### Offsite retention

After a successful upload, retention prunes timestamped keys in the namespace.
Each `--keep-*` policy keeps the newest backup in its most recent nonempty UTC
days, weeks (from Monday), or months, and the union is kept. The newest backup
always stays. Counts are nonnegative integers. Without `--keep-*`, nothing is
deleted.

### List and verify remote archives

```bash
openclaw backup list --from offsite --namespace gateway --json
openclaw backup verify --from offsite --namespace gateway latest
```

`list` requires `--from` and shows keys newest first with plaintext and stored
sizes; without `--namespace`, it also lists namespaces. `verify` and `restore`
take a key relative to the namespace or `latest`. These are read-only and work
from any machine. Without `--from`, they take local paths.

## Restore a full archive

```bash
openclaw backup restore <archive.tar.gz> --target <fresh-directory>
```

| Option                             | Meaning                                                                 |
| ---------------------------------- | ----------------------------------------------------------------------- |
| `--target <dir>`                   | Required. New or empty directory outside live state and agent folders.  |
| `--from <location>`                | Read a key or `latest` from a storage location.                         |
| `--namespace <name>`               | Namespace. Default: sanitized hostname.                                 |
| `--local-companion`                | Require a local-companion checkpoint.                                   |
| `--postgres-connection-env <name>` | Import PostgreSQL through this variable's DSN instead of the archive's. |
| `--json`                           | Output JSON.                                                            |

Restore verifies first, never restores in place, has no `--force`, and cleans up
after failure. PostgreSQL stores go into fresh namespaces using the archived
config, so make its connection secret available first. With
`--postgres-connection-env`, the variable is read through the archived
`secrets.defaults.env` provider (or `default`); repoint the archived connection
before activating. With the source Gateway running, use the
[isolated restore drill](/gateway/postgresql#run-an-isolated-restore-drill).

<Warning>
  Restoring an archive is time travel. Messaging-channel credentials with
  ratchet state, especially WhatsApp, may desynchronize after rollback and need
  relinking. Approvals and delivery/dedupe state also roll back, so review
  pending approvals before resuming the Gateway. Plugin `node_modules` trees
  are not archived; after activation, run `openclaw plugins update <id>` or
  reinstall with `openclaw plugins install <spec> --force`. The generated
  `plugin-skills/` symlink index is also omitted; run `openclaw skills list` or
  start an agent session after activation to rebuild it from plugin metadata.
</Warning>

To activate, stop the Gateway, move the restored state into place or set
`OPENCLAW_STATE_DIR`, restore custom `agentDir` roots using `manifest.json`, and
run `openclaw doctor`. See [Restore a full archive](/install/backups#restore-a-full-archive).

## SQLite snapshots

```bash
openclaw backup sqlite create --global --repository <dir>
openclaw backup sqlite create --agent <id> --repository <dir>
openclaw backup sqlite verify <snapshot-directory> [--scratch <private-dir>]
openclaw backup sqlite restore <snapshot-directory> --target <new-database-path>
```

Each snapshot is a directory with `manifest.json` and `database.sqlite`, compacted
and verified. Pick one source; PostgreSQL anchors are refused (use
`backup create`). Global snapshots drop delivery queue rows. Copy only completed
snapshots: live `.sqlite`, `-wal`, `-shm`, or `-journal` files omit
[trajectory logs](/tools/trajectory), which snapshots and Git backups include.
Protect repositories like the state directory.

Verification checks the manifest, SHA-256, integrity, foreign keys, schema
version, and role. Older supported schemas migrate when opened; newer ones are
refused. Verification copies the snapshot to private scratch beside the
repository, which must not be writable by other users (sticky `/tmp`-style
parents are fine; network shares are not). For read-only storage, pass
`--scratch`. Restore writes only to a fresh target without sidecars or a
`<target>.trajectories/` directory.

## Versioned Git backups

`openclaw backup git` stores per-table JSONL dumps in your own Git repository
under `global/`, `agents/<agentId>/`, and `stores/`.

```bash
openclaw backup git init --repository ~/Backups/openclaw-git --remote <private-git-url>
openclaw backup git create --repository ~/Backups/openclaw-git --all --push
openclaw backup git log --repository ~/Backups/openclaw-git
openclaw backup git verify --repository ~/Backups/openclaw-git --global
openclaw backup git restore --repository ~/Backups/openclaw-git --store workboard --target ./restored/workboard.sqlite
```

| Option                | Commands                | Meaning                                                 |
| --------------------- | ----------------------- | ------------------------------------------------------- |
| `--repository <path>` | all                     | Required. Repository directory.                         |
| `--remote <url>`      | init                    | Add as `origin`.                                        |
| `--all`               | create                  | Shared state, all agents, and PostgreSQL plugin stores. |
| `--global`            | create, verify, restore | Shared state database.                                  |
| `--agent <id>`        | create, verify, restore | Agent database; repeatable for create.                  |
| `--store <id>`        | verify, restore         | Plugin or extra store.                                  |
| `--push`              | create                  | Push the current branch to `origin`.                    |
| `--exclude-secrets`   | create                  | Omit credential-bearing tables.                         |
| `--limit <n>`         | log                     | Maximum commits. Default: `20`.                         |
| `--ref <commit>`      | verify, restore         | Default: `HEAD`.                                        |
| `--target <path>`     | restore                 | Required. Fresh path.                                   |

Verify and restore take one of `--global`, `--agent`, or `--store`. Create makes
one commit `openclaw backup <ISO8601>` or prints `no changes`. A failed push is a
warning.

Use a dedicated repository owned by you and not writable by others
(`chmod 700 <repository>`). OpenClaw commits only its own manifest, schema, and
table files. A conflicting file or link, or an unfinished merge or rebase,
refuses the backup. A hook that changes artifacts fails the run. With `--all`,
removed agents are pruned, and a broken agent database is reported as degraded
while others proceed. Restoring a PostgreSQL store needs the Gateway stopped.

Keep backup artifacts out of Git LFS. Verification and restore read Git blobs
directly and cannot use LFS pointers. For paths that match an LFS rule, creation
checks that Git stages the original bytes. A pointer, another change to the
data, or a missing or failed required driver stops creation before files are
replaced. An optional clean command can fail without blocking a backup if Git
preserves the original bytes. Unrelated rules can stay in place.

Edit or override the matching rule in the working tree, or use a separate
backup repository. If you delete a committed `.gitattributes` file, commit its
deletion before retrying. Staging the deletion alone leaves the rule visible
in the private index OpenClaw builds from `HEAD`. Create and verify a new backup
after changing the rule.

Verification restores into scratch and checks row counts, hashes, and integrity.
Restore refuses sidecars; search and memory indexes rebuild after restore. Run
`openclaw doctor --fix` when adopting an older database. If `log` hits its
16 MiB output limit, lower `--limit`.

<Warning>
  Git history is durable. Without `--exclude-secrets`, snapshots include
  credential material and any pushed remote must be private.

`--exclude-secrets` omits these shared-state tables: `audit_identity_keys`,
`apns_registrations`, `channel_ingress_events`, `channel_pairing_requests`,
`clawhub_promotion_claims`, `config_revision_keys`, `device_auth_tokens`,
`device_bootstrap_tokens`, `device_identities`, `device_pairing_browser_requests`,
`device_pairing_join_codes`, `device_pairing_paired`,
`gateway_origin_device_tokens`, `mcp_oauth_pending_authorizations`,
`mcp_oauth_stores`, `native_hook_relay_bridges`, `secret_store_entries`,
`web_push_approval_deliveries`, `web_push_subscription_openclaw_id_grants`,
`web_push_subscriptions`, and
`worker_environment_credentials`. It also omits `config_machine_state` keys starting `authProfiles.`,
`nodeHost.`, or `webPush.vapidKeys`, agent `auth_profile_state`,
`auth_profile_store`, and `session_suggestions`, model catalog API keys, and
bundled plugin credential scopes (`STATE_SECRET_PLUGIN_SCOPES`). Custom plugin
data is not scanned; an unclassified plugin's `credentials` namespace stays included. The manifest
records `excludedTables` and `excludedConfigStateKeyPrefixes`. After restoring,
sign in again and recreate hosted media links.
</Warning>

## Schedule backups

```bash
openclaw backup enable --to offsite --every 24h --keep-daily 7 --keep-weekly 4 --keep-monthly 12
openclaw backup enable --repository ~/Backups/openclaw-git --every 24h --push
openclaw backup disable --offsite
```

| Option                                            | Mode    | Meaning                                               |
| ------------------------------------------------- | ------- | ----------------------------------------------------- |
| `--every <duration>`                              | both    | Interval. Default: `24h`.                             |
| `--to <location>`                                 | offsite | Storage location.                                     |
| `--namespace <name>`                              | offsite | Default: sanitized hostname.                          |
| `--claim-namespace`                               | offsite | Take over the namespace on every run.                 |
| `--no-include-workspace`                          | offsite | Exclude workspaces.                                   |
| `--keep-daily`, `--keep-weekly`, `--keep-monthly` | offsite | [Retention](#offsite-retention).                      |
| `--repository <path>`                             | Git     | Repository directory.                                 |
| `--push`                                          | Git     | Push after each backup. Needs an `origin` remote.     |
| `--global-only`, `--agent <id>`                   | Git     | Narrow the default all-databases scope.               |
| `--exclude-secrets`                               | Git     | Omit credential tables. Default for pushed schedules. |
| `--include-secrets`                               | Git     | Keep credential tables in pushed schedules.           |
| `--offsite`, `--git`                              | disable | Remove only that job. Default: both.                  |

Re-running `enable` updates the job (keys `openclaw-backup-offsite-scheduled` and
`openclaw-backup-scheduled`) and resets `cron edit` overrides. Runs have a 24-hour
budget. Both commands need a local Gateway; for a remote one use
`openclaw cron add`.

## Recorded runs and freshness

Each non-dry-run create records its outcome in the shared state database.
`openclaw status` shows the newest offsite result. `openclaw doctor` hints when
no success is recorded or the last one is older than 14 days, or when an offsite schedule's last run
failed or is older than three intervals. Gateway RPC `backup.status` and
**Settings → Agent Defaults → Session → Backups** in the Control UI show the
same history. Recording failures only print a warning.

### Record external backup jobs

```bash
openclaw backup record --status failed --target host-restic --error "Backup destination unavailable"
```

| Option              | Meaning                             |
| ------------------- | ----------------------------------- |
| `--status <status>` | Required. `ok` or `failed`.         |
| `--target <label>`  | Required. Stable label for the job. |
| `--bytes <n>`       | Nonnegative decimal byte count.     |
| `--error <text>`    | Failure details.                    |

It records a `kind: "external"` outcome only; it does not run or verify the job.
Use a stable target label and run it against the Gateway's state directory so
outcomes appear together.

## Invalid config behavior

Backup skips the normal config preflight, but state archives still need agent and
plugin ownership. Malformed JSON5 blocks `create` and `--dry-run`. Copy the broken
file elsewhere (the `$include` file if named, not the config after
`Invalid config at`), fix it, run `openclaw config validate`, and retry.

## Size and performance

Verification and restore allow at most **64 GiB** of uncompressed SQLite images;
PostgreSQL exports also count toward a separate 64 GiB PostgreSQL limit. If
verification reports insufficient temporary space, use a temporary directory
with room for the snapshots plus **256 MiB**; on Linux and macOS, set `TMPDIR`
to a private directory outside the sources. Archive writes stalled for five minutes fail. The destination must
support no-overwrite hard links. Workspaces dominate size; use
`--no-include-workspace` or `--only-config` for smaller archives.

`openclaw doctor --fix` removes leftover `openclaw-backup-owned-*` and
`openclaw-backup-retired-*` scratch; older `openclaw-backup-verify-*` folders need
manual removal after stopping old backup processes.

## Related

- [Backups](/install/backups)
- [CLI reference](/cli)
- [Migrating an OpenClaw install](/install/migrating)
- [Storage locations](/concepts/storage-locations)
- [Storage CLI](/cli/storage)
