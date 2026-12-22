---
doc-schema-version: 1
summary: "`openclaw backup` reference for archives, snapshots, Git history, and schedules"
read_when:
  - Archive local state or preview paths before reset or uninstall
  - Create a compact, verified single-database SQLite snapshot
  - Schedule versioned database backups in your Git repository
  - Encrypt offsite archives, manage retention, or record external backup status
  - Restore a `.tar.gz` archive created by `openclaw backup`
title: "Backup"
---

# `openclaw backup`

Back up state, config, auth profiles, channel/provider credentials, sessions,
and optionally workspaces locally or to a named [storage location](/concepts/storage-locations).
SQLite snapshots and Git history cover databases only. See [Backups](/install/backups) for recovery.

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

Archive `create`, `list`, `verify`, `restore`, `record`, and `sqlite` subcommands
accept `--json` for one JSON result on stdout. Only text output escapes control
characters (`\n`, `\t`, `\r`). Paths, stored records, and JSON retain original
values. Required paths can't be blank. `~/` expands from the effective OpenClaw home.

## Create an archive

| Option                                            | Meaning                                                                           |
| ------------------------------------------------- | --------------------------------------------------------------------------------- |
| `--output <path>`                                 | File or directory. Keeps local copy with `--to`.                                  |
| `--to <location>`                                 | Upload verified archive [offsite](#offsite-archives).                             |
| `--namespace <name>`                              | Offsite namespace (default sanitized hostname).                                   |
| `--claim-namespace`                               | Take over the namespace for this installation.                                    |
| `--keep-daily`, `--keep-weekly`, `--keep-monthly` | Offsite [retention](#offsite-retention) counts.                                   |
| `--dry-run`                                       | Print plan without archiving. Reads shared-state metadata in place.               |
| `--verify`                                        | Verify after writing (automatic with `--to`).                                     |
| `--json`                                          | JSON output, progress on stderr.                                                  |
| `--no-include-workspace`                          | Omit workspaces. Keep state, config, credentials, and agent databases.            |
| `--only-config`                                   | Active JSON config only, **excluding** `$include` files.                          |
| `--local-companion`                               | [Local restart checkpoint](#local-companion-checkpoints) without PostgreSQL rows. |
| `--exclude-worktree-templates`                    | Omit registered, regenerable worktree templates. Keep live checkouts.             |
| `--exclude-migration-backups`                     | Omit Doctor's [pre-migration originals](#pre-migration-originals).                |

- OpenClaw defaults to a timestamped `.tar.gz` (local time with UTC offset) in the
  current directory, falling back to your home directory when inside a source.
  It rejects overwrites and destinations inside sources.
- Full archives preserve active config and required `$include` files as written,
  even outside the state directory, without resolving secrets. Symlinked configs
  include link and target. Unresolved includes, unsafe include aliases, or
  mid-capture changes abort creation. Fix the file, use regular files for
  includes, or pause edits and retry.
- `--only-config` can't fully restore modular configs or combine with `--local-companion`.
- Snapshots are individually consistent. Config and databases aren't captured atomically.
- OpenClaw skips FIFOs and special files. If a file becomes a FIFO during
  capture, backup fails. Retry when the workspace is idle.
- Ctrl-C or SIGTERM removes partial archives and preserves published ones.

### Verify an archive

`openclaw backup verify <archive>` checks for exactly one root `manifest.json`,
rejects traversal paths and unsafe or nested symbolic links, confirms each
declared payload exists, and validates every SQLite snapshot (integrity, role,
agent identity, no sidecars) and PostgreSQL capture (manifest hash, exports,
anchors). Other files stay opaque. Legacy archives without a snapshot inventory
report `sqliteInventoryVerified: false`.

Archives nest `payload/` under a timestamped root. Searching for `.openclaw/agents/`
finds nothing. Check the root `manifest.json` (`sqliteSnapshots`) or use `backup verify`.
A path marked `covered by` is included through its parent.

## What gets backed up

- State directory (usually `~/.openclaw`), active config, and external `credentials/`
- All configured agent directories, including custom `agentDir` roots, with
  auth profiles in `openclaw-agent.sqlite`
- Configured workspaces unless `--no-include-workspace`
- Activated plugins' durable resources declared through
  [`backupResources`](/plugins/manifest/surfaces#backupresources-reference)

Nested roots appear once. Missing paths show as skipped. Agents sharing a
database file block backup. Explicit config, credentials, workspace,
agent, and plugin-included paths override all exclusions below.

### Omitted paths

| Path                                                                                   | Recovery                                                                  |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| State `dev/`, `git/`, `npm/`, `npm-runtime/`, `plugin-runtime-deps/`, `tmp/`, `tools/` | Commit or copy local `dev/` edits. Reinstall or update runtime or plugin. |
| State `.pnpm-store/`                                                                   | `pnpm install` refills it. Offline installs need cached packages.         |
| `extensions/**/node_modules/`, `plugin-skills/`                                        | [Plugin recovery](#restore-a-full-archive).                               |
| `agents/<agentId>/agent/**/{tmp,.tmp}/`                                                | Regenerable.                                                              |
| Registered managed chat worktrees                                                      | Recorded checkout paths only.                                             |
| `<stateDir>.update-captures/` and marked capture directories                           | [Private update captures](#private-update-captures).                      |
| Legacy raw audit files and `.quarantined-*`                                            | Archives keep sanitized replacements and SQLite audit history.            |

<a id="pre-migration-originals"></a>

Backups include these files beside each database by default. They're the only
way to undo the last migration. Use `--exclude-migration-backups` only with a
separate pre-upgrade backup. It marks only these files as `excluded`.

- `<database>.pre-startup-migration-<id>.bak`
- `<database>.pre-startup-migration-<id>.scoped.bak`
- `<database>.pre-startup-migration-<id>.postgres.bak` (directory)
- `<database>.pre-startup-migration-restart-recovery-<id>.bak`

`--exclude-worktree-templates` omits recorded template generations under current,
previous, and custom worktree roots, listed as `regenerable`.

### Volatile files

| State-relative scope                                                     | Skipped entries                                       |
| ------------------------------------------------------------------------ | ----------------------------------------------------- |
| `sessions/**`, `agents/<agentId>/sessions/**`, `cron/runs/**`, `logs/**` | `.jsonl`, `.log`                                      |
| `delivery-queue/**`, `session-delivery-queue/**`                         | `.json`, `.delivered`, `.tmp`                         |
| `browser/<profile>/user-data/`                                           | `SingletonCookie`, `SingletonLock`, `SingletonSocket` |
| `sandbox/skills-workspaces/**`                                           | All entries                                           |
| Any archived root, including agent workspaces                            | `.sock`, `.pid`, `.tmp`, and `.tmp.*`                 |

Save completed transcripts and logs separately if needed. They count toward
`skippedVolatileCount` and appear in `skipped` as `volatile`. Files lost mid-run
show `vanished`. Permission and I/O errors fail the archive.

### Databases

OpenClaw snapshots managed SQLite databases online, compacts them with `VACUUM`,
sanitizes them, and checks role and owner. These include shared and quarantine
stores, all agent databases (config, registry, or default path, including removed
agents), plugin `backupResources` with `disposition: "include"`, and activated Codex
databases in each agent's `codex-home` (excluding custom `sqlite_home`).
Headers identify `.db`, `.sqlite3`, and extensionless SQLite files.
OpenClaw embeds referenced [cold transcripts](/install/backups#cold-transcript-backups).
Missing or corrupt transcripts abort creation.

OpenClaw copies other SQLite files byte-for-byte with an `opaque` warning.
For consistency, use their owner's backup tool. Unsafe ownership or aliasing,
missing SQLite features required by plugin databases, or databases still
appearing after three attempts block backup. So do hardlinked databases
outside the inventory or with multiple nonempty WALs. On Windows, close programs
holding files with persistent `EBUSY` or `EPERM` errors.

### Symbolic links

OpenClaw preserves symlinks without following them and lists targets outside
the state directory in `externalSymbolicLinks`. Review unchanged absolute targets
before restoring elsewhere. Older releases, including v2026.9.4, can't restore
such archives.

### Private update captures

Archives, SQLite snapshots, Git backups, and support exports exclude
`<stateDir>.update-captures/`. Selecting a file inside it fails the backup.
Copies stay excluded with a valid `.openclaw-private-update-capture` marker
(`openclaw-private-update-capture-v1` plus a newline). Malformed markers block export.

## Secrets in full archives

Full archives include saved model sign-ins: shared credentials in
`state/openclaw.sqlite` (`config_machine_state` keys `authProfiles.store` and
`authProfiles.state`) and agent profiles in
`agents/<agentId>/agent/openclaw-agent.sqlite` (`auth_profile_store`,
`auth_profile_state`). See the
[credential storage map](/gateway/security/secrets-and-storage#credential-storage-map).

Protect archives like the state directory. Archives offer **no credential redaction**.
Even `--only-config` can contain credentials. `--exclude-secrets` covers only
[Git backups](#versioned-git-backups). To avoid restoring sign-ins, start fresh.

## PostgreSQL stores

Archives and Git backups capture PostgreSQL stores online, one at a time, using
`REPEATABLE READ READ ONLY` snapshots. Keep each anchor, sanitized SQLite export,
and format-2 manifest (no DSN) together. Before upgrading, keep a verified backup
from the release you might revert to. Releases like 2026.11.3 reject `typed-v1` exports.
See [PostgreSQL operator guide](/gateway/postgresql#backup-and-restore).

Archives predating capsule inventories restore only global and agent stores. Back up
the source again to recover plugin stores.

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

Configure encryption and credentials for built-in `filesystem` or
[Cloudflare R2](/plugins/cloudflare) with [Storage CLI](/cli/storage).
`create --to` verifies, uploads, then deletes the local copy unless you specify
`--output`, which keeps a plaintext copy.

Backups never initialize storage. Uninitialized locations cause a recorded failure.
Reconnect the disk or fix the bucket. Run `openclaw storage init <name>`
only for new destinations. Keep the encryption passphrase and root marker for recovery.

Namespaces allow 1–128 letters, digits, `.`, `_`, or `-` (except `.` and `..`).
Keys resemble `backups/<namespace>/20260930T120000Z-a1b2c3d4.tar.gz`.
Keep namespaces stable across host renames.

The first upload records the Gateway device ID in `owner.json`, blocking other
owners. Separate namespaces by installation, including concurrent clones.
Stop retired installations before reclaiming namespaces with `--claim-namespace`.

### Offsite retention

After successful uploads, retention prunes timestamped keys in the namespace.
Each `--keep-*` policy selects the newest backup per day, week (starting Monday),
or month across the most recent nonempty UTC periods. Counts are nonnegative
integers. All selections and the latest backup stay. Without `--keep-*`, nothing expires.

### List and verify remote archives

```bash
openclaw backup list --from offsite --namespace gateway --json
openclaw backup verify --from offsite --namespace gateway latest
```

`list` requires `--from`. It shows keys newest first with plaintext and stored
sizes, plus namespaces unless you specify `--namespace`. From any machine,
`verify` and `restore` need only read access to storage. Pass a namespace-relative
key or `latest`, or a local path without `--from`.

## Restore a full archive

```bash
openclaw backup restore <archive.tar.gz> --target <fresh-directory>
```

| Option                             | Meaning                                                                |
| ---------------------------------- | ---------------------------------------------------------------------- |
| `--target <dir>`                   | Required. New or empty directory outside live state and agent folders. |
| `--from <location>`                | Storage location for a key or `latest`.                                |
| `--namespace <name>`               | Defaults to sanitized hostname.                                        |
| `--local-companion`                | Require a local-companion checkpoint.                                  |
| `--postgres-connection-env <name>` | Override archived PostgreSQL DSN with this variable for import.        |
| `--json`                           | JSON output.                                                           |

Restore verifies first, never restores in place, has no `--force`, and cleans up
on failure. PostgreSQL restores use fresh namespaces. Provide the archived
config's connection secret first. With `--postgres-connection-env`, OpenClaw
reads the variable through the archived `secrets.defaults.env` provider (or
`default`). In that case, repoint the restored config before activation.
If the source Gateway is running, follow the
[isolated restore drill](/gateway/postgresql#run-an-isolated-restore-drill).

<Warning>
  Rollback can desynchronize messaging-channel credentials with ratchet state,
  especially WhatsApp's. You may need to relink. Approvals and delivery/dedupe
  state also roll back. Review pending approvals before resuming the Gateway.

Archives omit plugin `node_modules` and the generated `plugin-skills/` symlink
index. After activation, run `openclaw plugins update <id>` or reinstall with
`openclaw plugins install <spec> --force`. Run `openclaw skills list` or start
an agent session to rebuild the index from plugin metadata.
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

Snapshot directories contain `manifest.json` and a compacted, verified
`database.sqlite`. Choose one source. Snapshots reject PostgreSQL anchors.
Use `backup create` for those. Global snapshots omit delivery queue rows. Protect repositories
like the state directory.

Copy only completed snapshots. Live `.sqlite`, `-wal`, `-shm`, or `-journal` files
omit [trajectory logs](/tools/trajectory), which snapshots and Git backups include.

Verification checks the manifest, SHA-256, integrity, foreign keys, schema version,
and role. Older supported schemas migrate on open. OpenClaw rejects newer schemas.
Verification copies snapshots to private scratch beside the repository.
Disallow writes by others. Sticky `/tmp`-style parents work. Network shares don't.
For read-only storage, pass `--scratch`. Restore requires a fresh target without
sidecars or a `<target>.trajectories/` directory.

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

Offsite schedules reuse [archive options](#create-an-archive) `--to <location>`,
`--namespace <name>` (default sanitized hostname), `--no-include-workspace`, and
[retention](#offsite-retention) flags `--keep-daily`, `--keep-weekly`, `--keep-monthly`.
`--claim-namespace` takes over the namespace every run.

| Git option                               | Meaning                                                               |
| ---------------------------------------- | --------------------------------------------------------------------- |
| `--repository <path>`                    | Repository directory.                                                 |
| `--push`                                 | Push each backup to the required `origin` remote.                     |
| `--global-only`, `--agent <id>`          | Narrow the default all-databases scope.                               |
| `--exclude-secrets`, `--include-secrets` | Omit or keep credential tables. Pushed schedules default to omission. |

Both modes use `--every <duration>` (default `24h`) with a 24-hour run budget.
Repeating `enable` updates `openclaw-backup-offsite-scheduled` or
`openclaw-backup-scheduled`, resetting `cron edit` overrides. `disable` removes both
jobs unless limited with `--offsite` or `--git`. Both commands require a local
Gateway. For remote Gateways, use `openclaw cron add`.

## Recorded runs and freshness

Except for dry runs, `create` records outcomes in the shared state database.
Recording failures only trigger warnings. Gateway RPC `backup.status` and
**Settings → Agent Defaults → Session → Backups** in the Control UI show this history.
`openclaw status` shows the latest offsite result. `openclaw doctor` warns if
no success was recorded in 14 days or an offsite schedule's last run
failed or is older than three intervals.

### Record external backup jobs

```bash
openclaw backup record --status failed --target host-restic --error "Backup destination unavailable"
```

Pass `--status <status>` (`ok` or `failed`) and a stable `--target <label>`, optionally
`--bytes <n>` (nonnegative decimal bytes) and `--error <text>` (failure details).
Record against the Gateway's state directory to group outcomes. Recording
`kind: "external"` neither runs nor verifies jobs.

## Invalid config behavior

Backup skips the normal config preflight, but state archives still need agent and
plugin ownership. Malformed JSON5 blocks `create` and `--dry-run`. Copy the broken
file elsewhere (the `$include` file if named, not the config after
`Invalid config at`), fix it, run `openclaw config validate`, and retry.

## Size and performance

Verification and restore cap uncompressed SQLite images at **64 GiB**.
PostgreSQL exports also count toward a separate 64 GiB limit. If verification
runs short of temporary space, allow snapshot size plus **256 MiB**. On Linux
and macOS, set `TMPDIR` to a private directory outside sources.

Destinations must support no-overwrite hard links. Writes stalled five minutes
fail. Workspaces dominate size. Shrink archives with `--no-include-workspace`
or `--only-config`.

`openclaw doctor --fix` clears leftover `openclaw-backup-owned-*` and
`openclaw-backup-retired-*` scratch. Stop old backup processes before manually
removing older `openclaw-backup-verify-*` folders.

## Related

- [Backups](/install/backups)
- [CLI reference](/cli)
- [Migrating an OpenClaw install](/install/migrating)
- [Storage locations](/concepts/storage-locations)
- [Storage CLI](/cli/storage)
