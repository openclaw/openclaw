---
summary: "How `doctor --fix` migrates legacy file-backed state into SQLite"
title: "Legacy state migration"
read_when:
  - Doctor reports a blocked or interrupted legacy state migration
  - You need to reconcile a migration conflict before rerunning `doctor --fix`
---

`openclaw doctor --fix` owns the persistent file-to-SQLite migrations. This page
describes each migration source and what to do when one stays blocked.

General rules:

- Doctor validates each recognized source, writes and verifies current-format
  rows, records a migration receipt, then archives or removes the source.
  Existing SQLite values win over legacy values.
- Original bytes are kept in `.migrated` archives (often
  `<source>.migrated.<sha256>.<unique-id>`) or a reported recovery path. Do not
  delete a retained source or archive to silence a warning.
- Before rewriting stored data (auth profiles, session rows), Doctor saves and
  reports a verified backup of the owning SQLite or PostgreSQL store.
- Legacy text must be valid UTF-8. Malformed sources are skipped with a warning;
  recover the text from a verified backup before retrying. Invalid Skill Workshop
  proposal or rollback files never restore text into workspace skills.
- Independent migrations continue when one source is blocked. Repair failures
  stop Doctor rather than becoming optional warnings. Rerunning
  `openclaw doctor --fix` resumes from committed work.
- The updater runs the same repairs in the candidate Doctor.

After an interrupted legacy session import, rerun `openclaw doctor --fix` against
the same state directory. Already imported events are not duplicated and a
verified missing suffix is appended. Genuine content conflicts keep the affected
store and originals and show the blocking finding. Interrupted-run manifests are
recovery evidence; you do not need to delete them before retrying.

Paths that resolve to the same physical database count as one store, including
case variants on case-insensitive filesystems (for example, `agents/BA-EA` can
serve the configured `ba-ea` agent).

## Sources by area

| Source                                                                                                                                                 | What Doctor does                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credentials/<channel>-<account>-allowFrom.json` for an account no longer discovered                                                                   | Moves it to the `.migrated` path (numbered if taken), warns with both paths, and continues. Not assigned to another account. Malformed allowlists for configured accounts and ambiguous account identities still block.                                                                                                                       |
| Matrix inbound dedupe state                                                                                                                            | One-time scan only when Matrix is configured or legacy Matrix state exists.                                                                                                                                                                                                                                                                   |
| Pre-June iMessage caches, Active Memory session toggles, Nostr bus/profile state, Microsoft Teams conversations, polls, SSO tokens, feedback learnings | Not imported. Doctor keeps the files and directs you to [upgrade through `2026.9.5`](/install/updating#upgrading-very-old-versions) and run its migrations first.                                                                                                                                                                             |
| Pre-July Telegram bot-info, sticker, thread-binding, update-offset, message, sent-message and topic-name JSON sidecars                                 | Not inspected or archived; files are left untouched. To keep their state, restore a pre-update backup and run `openclaw doctor --fix` on `2026.9.5` first. The Telegram JSON ingress-spool migration still imports pending updates, processing claims and failed tombstones.                                                                  |
| Pre-July Voice Wake settings, current-conversation bindings, plugin-binding approvals                                                                  | Imported into SQLite.                                                                                                                                                                                                                                                                                                                         |
| OAuth credential sidecars and `credentials/oauth.json`                                                                                                 | Imported through the auth migration. Doctor tries the historical key files and, in an interactive terminal, the macOS Keychain entry. If decryption fails, run `openclaw models auth login --provider openai`; restoring the archive does not replay a completed migration.                                                                   |
| Microsoft Teams `msteams-delegated.json`                                                                                                               | Delegated OAuth tokens imported and verified before archiving; a differing existing SQLite token is kept.                                                                                                                                                                                                                                     |
| Retired delivery queues, ACP replay ledgers, restart notifications, JSON plugin install index, sandbox container/browser registries                    | Archived byte-for-byte with recovery instructions. Delivery payloads are never resent automatically; inspect and resend only what was not delivered. Reinstall missing plugins from the package spec in the index archive. Recreate sandbox containers with `openclaw sandbox recreate --all`.                                                |
| Cron job definitions and runtime state; `cron/runs/*.jsonl`                                                                                            | Jobs imported (current SQLite jobs win on ID collisions); run logs archived. Run `openclaw doctor --fix` before updating. On a SQLite error the sources stay for retry and update admission refuses until import succeeds. Malformed input is archived.                                                                                       |
| `subagents/runs.json`                                                                                                                                  | Ignored and left untouched.                                                                                                                                                                                                                                                                                                                   |
| Session records needing the retired `room` → `groupChannel` conversion                                                                                 | Refused without changes. Install `2026.9.5`, run `openclaw doctor --fix`, then upgrade again. A current `groupChannel` with an ignored `room` field is fine.                                                                                                                                                                                  |
| Session `provider` / `lastProvider` aliases                                                                                                            | Repaired with a SQLite backup; required before runtime reads.                                                                                                                                                                                                                                                                                 |
| Session-row pending-delivery, model-fallback and memory-flush fields (written by `v2026.7.2-beta.5`, kept by `v2026.8.1`)                              | Converted to structured state, in existing databases and in `sessions.json` imports. Meaning is preserved and current values win; obsolete retry and error details stay in the reported backup. A Doctor preview lists affected rows and defers further session inspection until `doctor --fix` runs.                                         |
| Legacy workspace setup files                                                                                                                           | Imported during preflight; an existing SQLite setup record wins and differing milestones are printed (`legacy=... canonical=...`). Invalid files and workspace identity/version conflicts stay blocked.                                                                                                                                       |
| Skill Workshop proposals                                                                                                                               | Exported as drafts (see [Skill Workshop proposals](#skill-workshop-proposals)).                                                                                                                                                                                                                                                               |
| Device Pair JSON                                                                                                                                       | Imported only if the namespace has capacity and all keys verify in SQLite; otherwise the source stays with a warning. Resolve capacity, then rerun.                                                                                                                                                                                           |
| `<state-dir>/mcp-oauth/*.json`                                                                                                                         | Stop the Gateway first. Valid credentials go to `<state-dir>/state/openclaw.sqlite`; an existing SQLite session wins; a recreated stale file cannot restore logged-out credentials. A retired `.lock` sidecar blocks import: if Doctor reports a stale owner, confirm no older OpenClaw process runs, remove the sidecar, and rerun.          |
| Memory reindex shadows `<database>.tmp-<uuid>`                                                                                                         | Removed (with SQLite companions) once the primary is archived as `.migrated`, no primary remains, and every file is a regular file at least 24 hours old. Each file is listed on stderr before removal. Live indexes, current `.memory-reindex-<uuid>` shadows, configured import sources and unresolved legacy recovery files are untouched. |
| Retired QMD memory backend                                                                                                                             | See [Migrating from QMD](/concepts/memory-builtin#migrating-from-qmd).                                                                                                                                                                                                                                                                        |

## Legacy state migration

Runtime uses `~/.openclaw/openclaw.json` unless you select explicit paths.
Doctor resolves the default layout from `HOME` or `USERPROFILE`, falling back to
the operating system home. For a default-layout install with only `~/.clawdbot`,
Doctor stops the managed Gateway and renames that directory to `~/.openclaw`, and
renames `clawdbot.json` inside it to `openclaw.json` when that file is absent.
These are same-filesystem moves; `.env` and other files stay in the directory.

If both directories exist, Doctor names both and leaves them for manual
reconciliation; it never merges them. Explicit `OPENCLAW_HOME`,
`OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` selectors are unchanged.

Published `2026.9.7` keeps its original rollback paths, so a later failed update
can refuse automatic rollback after relocation. It keeps the moved state and
snapshots; follow its candidate-Doctor recovery guidance before restarting or
downgrading.

Gateway boot runs the existing migration owners in place; node-host and local CLI
startup leave legacy repair to Doctor. The container image entrypoint starts the
Gateway against the mounted state and config, converges supported schemas and
legacy state before readiness, and converges plugin packages after readiness. An
unsafe required store exits with code 78 and its reason. Refused default or system
agents never report healthy readiness. Unused legacy stores, including loose
`agent/settings.json` files without an agent owner, stay untouched and are
reported as advisories.

If Doctor is interrupted during an agent schema or media migration, stop other
OpenClaw processes using that state and rerun `openclaw doctor --fix`. Uncommitted
changes roll back and pre-migration backups are kept. If another connection
commits before the media repair starts, Doctor refuses with
`source changed before migration transaction`; stop other processes and rerun.

Doctor reports agent schema upgrades with the database path and before and after
versions, and media rewrites with transcript-session and trajectory-row counts.
Missing file copies of stored SQLite transcript archives produce a warning with a
count and at most five example paths per database; they do not block migration or
readiness. SIGINT and SIGTERM stop further repair batches; Doctor then tries to
restart the managed Gateway it stopped and reports any failure.

### Refusal receipts

A step blocked only by an earlier refusal has
`refusal.code: "blocked-by-prior-refusal"` and an `originatingRefusal` with the
first refusal's `stepId`, reason `code` and `message`. Fix that originating
failure first. These fields are in `stepReceipts` (separate from the persisted
`migration_runs` and `migration_sources` receipts); older receipts may omit
`originatingRefusal`. A blocked step that can validate its input without writing
(for example, legacy TUI last-session JSON) reports a malformed input with its own
`step-refused` receipt.

`doctor --fix` includes the failing check, refusal code and reason in its halt
message and health warnings, matching `openclaw update repair`. The summary lists
original refusals before derived blocked steps.

### Workspace setup state

Doctor imports `<workspace>/openclaw-workspace-state.json` and interrupted claims
from every resolved agent workspace, active sandbox workspace, and configured
`agents.defaults.workspace` root. It does not move persona or memory files.

Gateway startup and config reloads refuse while a configured workspace still has
these sources. For a sandbox workspace, only a state-directory attestation blocks
the Gateway; a setup file inside the sandbox copy makes that sandbox's turns refuse
until `openclaw doctor --fix` repairs it (checked when the sandbox is first
prepared in a Gateway process).

Repair exits nonzero while retained legacy state still blocks agent turns. An
unready live config candidate is rejected and the last-good runtime stays active.
Stop OpenClaw processes, save the intended workspace path if a live write was
rejected, keep the retained files, and run `openclaw doctor --fix` before
restarting. Readiness checks never import or delete legacy state.

Doctor no longer handles the older `<workspace>/.openclaw/workspace-state.json`
layout; its files stay untouched. Upgrade through `2026.9.7` and run
`openclaw doctor --fix` there first. See the
[migration retention policy](/gateway/doctor/config-migrations#retention-policy).

Update rehearsals write only inside their copied state directory; the real Doctor
runs the import after the candidate is installed.

### Skill Workshop proposals

Doctor exports each pending or quarantined proposal draft, with support files, to
the Workshop [drafts](/tools/skill-workshop#drafts) directory
`<state-dir>/agents/<agentId>/agent/workshop-skills/.drafts/<proposal-id>/`, then
drops the proposal tables. Review drafts with `/learn drafts`. Drafts previously
exported to `workshop-skills/.archive/.retired-proposals/` move to `.drafts/`. An
existing draft with the same id is never overwritten; Doctor warns so you can
compare and delete one.

Doctor keeps the proposal tables and files, with a warning, when no configured
agent owns a proposal, a draft cannot be exported, or a half-finished apply cannot
be undone. Doctor still exits successfully. For an unowned draft, add its agent
back to the config, or save the proposal directory with `/learn` and delete it;
then rerun `openclaw doctor --fix`. Pre-apply contents of a half-finished apply
stay in the `skill_workshop_proposal_rollbacks` table until then.

### Deleted and held agent stores

Agent stores whose deletion kept their files are held back from migration with a
warning naming the agent, database path and `openclaw doctor --fix`. They do not
block active agents or updates. If the shared auth source is held, dependent auth
repairs wait. Restore an intended agent before migrating its store.

When deletion history is missing or unreadable, Doctor reports the number of
unverified stores held back. `openclaw doctor --fix` reconstructs the journal and
quarantines unusable records, saving originals and the held-store inventory to
`<state-dir>/agents/<id>/recovery/deletion-journal-<unique-id>.json`. It restores a
configured agent's matching database automatically after verifying ownership, no
deletion record, and a rollback backup. Quarantined records and unconfigured or
mismatched stores need explicit action: run the noninteractive
`openclaw agents add` command Doctor prints to restore the agent, or
`openclaw agents delete` to confirm deletion (restore an unconfigured agent first).
For a custom database filename, restore the original `session.store` setting
first. The reserved system agents `openclaw` and `crestodian` cannot be added or
deleted; Doctor keeps their stores. Do not assign a preserved system-agent
database to a different agent ID.

Agent-directory discovery uses `openclaw-agent.sqlite` and the reserved
`incognito-openclaw-agent.sqlite` name; custom names need a configured store,
registry entry or recorded deletion path. A file at the incognito reserved path
must be moved or renamed before incognito sessions start. Legacy reindex lock
files left after an upgrade do not mean an agent was deleted.

These holds are warnings, not update refusals. If Doctor cannot verify a custom
store's owner, or the configuration is invalid, the journal stays unavailable:
fix the config or ownership, then rerun `openclaw doctor --fix`. When Doctor
itself migrates the config (such as a legacy `agents.list` roster), it rebuilds
the journal in the same pass, except for configs using `$include`, which need a
second `openclaw doctor --fix`.

The intact shared schema written by `2026.7.35` predates the deletion journal;
Doctor initializes the journal during that schema migration.

### Auth profiles

Doctor reports interrupted auth-profile archive recovery with its cause and keeps
the pending source. An identical source that reappears reuses its verified
archive. `doctor --fix` reimports a completed auth migration only when its old
receipt has no credential fingerprints, none of the migrated credentials remain,
and the archive matches the recorded hash; removing credentials after a verified
migration does not restore them.

Doctor also reports when shared auth still uses the legacy
`agents/main/agent/openclaw-agent.sqlite` owner. `openclaw doctor --fix` copies its
auth profile and runtime-state rows into `state/openclaw.sqlite`, verifies them,
and removes the source rows. After that, deleting `main` no longer risks fleet
credentials. If the target already has identical credentials for every legacy
profile, Doctor keeps the target. Different credentials, source-only profiles,
malformed payloads or differing runtime-state rows are conflicts; Doctor names the
profile IDs and whether credentials differ, are malformed or are missing (never
values).

To reconcile, stop OpenClaw processes and back up both named databases. For each
differing profile, choose the credential to keep and make its entry match in both
stores; copy source-only profiles into the target. Fix malformed payloads and
differing metadata or runtime state, then rerun `openclaw doctor --fix`. Do not
delete either database or the receipts. After relocation, main-agent rows without
a pending relocation receipt are ordinary per-agent overrides.

### Exec approvals

Doctor retires policy-free `exec-approvals.json` stubs (empty `defaults` and
`agents`, including versionless or socket-only stubs and interrupted
`.doctor-importing` stubs), archiving them as
`exec-approvals.json.migrated.<sha256>.<unique-id>`. Existing SQLite policy is
unchanged; with no SQLite row, a nonblank socket path or token is imported.

For malformed `exec-approvals.json`, Doctor keeps the bytes and reports the first
problem, for example
`agents entry #2.allowlist[1].lastUsedAt: expected a finite number`. Agent
entries are numbered from 1 in JavaScript `Object.keys` order; allowlist indices
start at 0. To find entry #2, use `Object.keys(JSON.parse(raw).agents)[1]`, where
`raw` is the file contents. Diagnostics omit agent keys and policy values. JSON
syntax and invalid UTF-8 get separate reasons.

Repair the file locally, then rerun `openclaw doctor --fix` with the same
`OPENCLAW_STATE_DIR` setting (unset if it was unset). Exec approvals stay blocked
and explicit repair exits nonzero until migration succeeds. Do not delete the file
or broaden its policy to bypass validation.

### Repair readiness

After explicit repair (`--fix`, `--repair`, or `--yes`), Doctor verifies runtime
schema readiness for existing configured, default-layout and registered databases
before reporting completion. A blocked required migration exits nonzero; stop the
Gateway and other OpenClaw processes, then rerun. Advisory warnings do not fail
this check, and it never creates missing databases.

Plugin migrations whose declared files are outside the copied state are deferred
as one operation; files and pending markers stay intact. Reef's legacy directory
follows this rule.

## Pending plugin migrations

When Doctor runs inside an update or repair, let that command finish before
following advice from an intermediate plugin warning; the updater may run Doctor
again.

Doctor settles an installation-only deferral once the installed plugin's metadata
shows it has no state migration or inspection, including when its channel is
disabled or it has no config entry. Activation settings and saved config are
kept. An old inspection-only obligation also settles when the package has no
migration contract; Doctor warns with the plugin ID and version. Explicit
state-migration obligations still need the plugin to complete them.

If the installed plugin still has not reported completion, run
`openclaw doctor --fix`. If that cannot complete the migration, report the warning
to the plugin maintainer. Updating the package alone does not prove migration.
Keep retained state and config inputs until the plugin reports completion.

## Plugin migration recovery coverage

The message that pre-repair state was retained at a `manifest.json` path confirms
that Doctor saved a recovery copy. It is informational: keep that copy for manual
recovery; no repair is needed just because the copy exists.

A warning that a plugin's migration recovery coverage is unknown means the plugin
has not declared its additional recovery resources. It does not mean data was
lost or that the plugin's shared SQLite records were excluded. It can reappear on
each new recovery inventory until the plugin supplies a declaration. Deleting an
old recovery copy does not fix it.

Update the plugin to a version with migration backup support. Until then, keep a
separate backup of its configured data before relying on recovery, and ask its
maintainer to add backup support. Plugin authors should declare external files
and databases through `collectBackupResources`; an explicit empty list is
appropriate for migrations that change only core-captured state or have no data
resources. See the [plugin migration contract](/plugins/sdk-migration/compatibility-policy).

Bundled Canvas and Memory Core migrations declare their legacy data sources.
Codex declares its legacy thread-binding sidecars, and Voice Call declares its
SQLite call store, including a custom location. Crabbox's shared SQLite records
are core-captured; the retired Workboard check leaves its legacy rows unchanged.
QMD retirement removes only empty directories and stale locks, so it has nothing
to retain.

Declarations apply only to new recovery copies, not to copies made by an older
installed updater. A recovery copy is evidence for manual recovery; it does not
guarantee automatic rollback.

### Older updater recovery copies

During an update, Doctor reuses and verifies the installed updater's original
recovery copy. If verification fails, Doctor refuses repair; inspect the named
copy with `openclaw update status --json` before retrying.

Do not assume automatic rollback restores external plugin data missing from the
original manifest. For manual recovery, check the manifest and the plugin's
migration docs; migrated files or archives may be in their new locations. Ask the
plugin maintainer to declare undeclared third-party resources.

Standalone Doctor takes a best-effort pre-repair copy, reusing its newest copy
only when config, databases and declared plugin resources match exactly.
`--full-integrity-check` always takes a fresh capture. A Doctor run can take a copy
even when it reports no repairs. Candidate validation uses disposable rehearsal
state and makes no manual recovery copy.

## Retired Dreaming data

This cleanup applies after stable `2026.12.15` and beta `2026.12.18-beta.1`. Those versions and earlier releases still support Dreaming. See [Dreaming release applicability and guides](/concepts/memory#existing-dreaming-data).

On startup, OpenClaw removes recognized Dreaming files under `memory/.dreams/` (generated session excerpts, `daily-ingestion.json`, `session-ingestion.json`, `short-term-recall.json`, `phase-signals.json`) and obsolete SQLite records. Editable diaries and reports are preserved. If cleanup stops, restart OpenClaw or run `openclaw doctor --fix`; don't delete the shared database or workspace. See [Existing Dreaming data](/concepts/memory#existing-dreaming-data).
