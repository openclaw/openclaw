---
summary: "What `doctor --fix` migrates from older OpenClaw files, and how to unblock a migration"
title: "Legacy state migration"
read_when:
  - Doctor reports a blocked or interrupted legacy state migration
  - You need to reconcile a migration conflict before rerunning `doctor --fix`
---

`openclaw doctor --fix` moves state from older OpenClaw files into SQLite. This
page lists what it migrates and what to do when a migration stays blocked.

- Existing SQLite values win over values from old files.
- Doctor keeps the originals as `.migrated` archives or at a path it reports. Do
  not delete them to silence a warning.
- Doctor backs up the database before it rewrites stored data, and prints the
  backup path.
- Files that are not valid UTF-8 are skipped with a warning. Recover the text from
  a verified backup before retrying.
- If Doctor is interrupted, stop other OpenClaw processes and run
  `openclaw doctor --fix` again. It continues where it stopped and does not
  duplicate imported events. Do the same for
  `source changed before migration transaction`.

## Sources by area

| Source                                                                                                                                                 | What Doctor does                                                                                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Channel allowlist `credentials/<channel>-<account>-allowFrom.json` for an account that no longer exists                                                | Archives it and warns with both paths. A malformed allowlist for a configured account blocks the migration.                                                                                                                             |
| Pre-June iMessage caches, Active Memory session toggles, Nostr bus/profile state, Microsoft Teams conversations, polls, SSO tokens, feedback learnings | Not imported. [Upgrade through `2026.9.5`](/install/updating#upgrading-very-old-versions) and run its Doctor first.                                                                                                                     |
| Pre-July Telegram bot-info, sticker, thread-binding, update-offset, message, sent-message and topic-name JSON files                                    | Not imported. To keep them, restore a pre-update backup and run `openclaw doctor --fix` on `2026.9.5` first. Queued Telegram updates are still imported.                                                                                |
| Pre-July Voice Wake settings, conversation bindings, plugin-binding approvals                                                                          | Imported.                                                                                                                                                                                                                               |
| OAuth credential files and `credentials/oauth.json`                                                                                                    | Imported. If decryption fails, run `openclaw models auth login --provider openai`.                                                                                                                                                      |
| Microsoft Teams `msteams-delegated.json`                                                                                                               | Imported, unless SQLite already has a different token.                                                                                                                                                                                  |
| Old delivery queues, ACP replay ledgers, restart notifications, JSON plugin index, sandbox registries                                                  | Archived with recovery instructions. Queued deliveries are never resent; resend only what was not delivered. Reinstall missing plugins from the package spec in the archive. Recreate sandboxes with `openclaw sandbox recreate --all`. |
| Cron jobs and `cron/runs/*.jsonl`                                                                                                                      | Jobs are imported and run logs archived. Run `openclaw doctor --fix` before updating; updates are refused until the import succeeds.                                                                                                    |
| `subagents/runs.json`                                                                                                                                  | Ignored.                                                                                                                                                                                                                                |
| Session records that still use `room` instead of `groupChannel`                                                                                        | Refused. Install `2026.9.5`, run `openclaw doctor --fix`, then upgrade again.                                                                                                                                                           |
| Older session fields, including records from `v2026.7.2-beta.5` and `v2026.8.1`                                                                        | Converted, with a backup.                                                                                                                                                                                                               |
| Workspace setup files                                                                                                                                  | Imported. See [Workspace setup state](#workspace-setup-state).                                                                                                                                                                          |
| Skill Workshop proposals                                                                                                                               | Exported as drafts. See [Skill Workshop proposals](#skill-workshop-proposals).                                                                                                                                                          |
| Device Pair JSON                                                                                                                                       | Imported if there is capacity. Otherwise free capacity and rerun.                                                                                                                                                                       |
| `<state-dir>/mcp-oauth/*.json`                                                                                                                         | Imported, unless SQLite already has a session. Stop the Gateway first. If Doctor reports a stale `.lock` file, confirm that no older OpenClaw process runs, remove the file, and rerun.                                                 |
| Leftover memory index files `<database>.tmp-<uuid>`                                                                                                    | Removed when they are at least 24 hours old and the index they belonged to is already migrated.                                                                                                                                         |
| QMD memory backend                                                                                                                                     | See [Migrating from QMD](/concepts/memory-builtin#migrating-from-qmd).                                                                                                                                                                  |

## Legacy state migration

If only `~/.clawdbot` exists, Doctor stops the managed Gateway, renames the
directory to `~/.openclaw`, and renames `clawdbot.json` to `openclaw.json`. Other
files, including `.env`, stay in the directory.

If both directories exist, Doctor names them and changes nothing. Merge them
yourself. Paths set with `OPENCLAW_HOME`, `OPENCLAW_STATE_DIR`, or
`OPENCLAW_CONFIG_PATH` are left alone.

After this rename, a failed update from `2026.9.7` may refuse to roll back
automatically. Follow the recovery guidance it prints before you restart or
downgrade.

Gateway startup, including the container image, migrates supported state before it
becomes ready. If it cannot, it exits with code 78 and prints the reason. Node
hosts and local CLI commands leave repairs to Doctor.

If Doctor is stopped with Ctrl+C or SIGTERM, it tries to restart the Gateway it
stopped and reports any failure.

### Refusal receipts

One blocked step can block the steps after it. Doctor lists the original failures
first; fix those.

In JSON output, `stepReceipts` marks a dependent step with
`refusal.code: "blocked-by-prior-refusal"`. Its `originatingRefusal` gives the
`stepId`, `code`, and `message` of the first failure.

### Workspace setup state

Doctor imports `<workspace>/openclaw-workspace-state.json` from every agent
workspace, active sandbox workspace, and `agents.defaults.workspace`. It does not
move persona or memory files. If SQLite already has different values, those win and
Doctor prints both (`legacy=... canonical=...`).

The Gateway refuses to start, or rejects a config reload, while a configured
workspace still has this file. A sandbox workspace with the file refuses its own
turns. To fix it, stop OpenClaw, keep the files, and run `openclaw doctor --fix`.
If a config change was rejected, save the workspace path you wanted first.

The older `<workspace>/.openclaw/workspace-state.json` is not imported. Upgrade
through `2026.9.7` and run `openclaw doctor --fix` there first. See the
[migration retention policy](/gateway/doctor/config-migrations#retention-policy).

### Skill Workshop proposals

Doctor exports pending and quarantined proposals to the Workshop
[drafts](/tools/skill-workshop#drafts) directory
`<state-dir>/agents/<agentId>/agent/workshop-skills/.drafts/<proposal-id>/`.
Review them with `/learn drafts`. An existing draft with the same id is never
overwritten; compare the two and delete one.

If Doctor warns that no configured agent owns a proposal, add the agent back to
the config, or save the proposal with `/learn` and delete it. Then rerun
`openclaw doctor --fix`.

### Deleted and held agent stores

When you delete an agent but keep its files, Doctor does not migrate its database.
It warns with the agent, the path, and the command to run. Other agents and
updates are not affected.

When Doctor cannot tell whether a database belongs to a deleted agent, it holds it
back too. `openclaw doctor --fix` restores a configured agent's database when it
can verify the owner. For the rest:

- To restore the agent, run the `openclaw agents add` command that Doctor prints.
- To confirm the deletion, run `openclaw agents delete`. Restore an unconfigured
  agent first.
- For a custom database filename, restore the original `session.store` setting
  first.

Doctor saves the original records to
`<state-dir>/agents/<id>/recovery/deletion-journal-<unique-id>.json`.

The system agents `openclaw` and `crestodian` cannot be added or deleted. Do not
assign one of their databases to another agent.

If the config is invalid, fix it and rerun `openclaw doctor --fix`. Configs that
use `$include` can need a second run.

### Auth profiles

`openclaw doctor --fix` moves shared credentials from
`agents/main/agent/openclaw-agent.sqlite` to `state/openclaw.sqlite`. After that
you can delete `main` without losing them. Credentials you removed after the move
are not restored.

If the two databases disagree, Doctor names the profile IDs and whether their
credentials differ, are malformed, or are missing. To reconcile them:

1. Stop OpenClaw and back up both databases.
2. For each named profile, choose the credential to keep and make both entries
   match. Copy profiles that exist only in the old database to the new one.
3. Fix malformed entries, then rerun `openclaw doctor --fix`.

Do not delete either database.

### Exec approvals

Doctor imports `exec-approvals.json` and archives it. Existing SQLite policy wins.

If the file is malformed, Doctor reports the first problem, for example
`agents entry #2.allowlist[1].lastUsedAt: expected a finite number`. Agent entries
are numbered from 1 and allowlist entries from 0. To find the agent, use
`Object.keys(JSON.parse(raw).agents)[1]` for entry #2.

Repair the file and rerun `openclaw doctor --fix` with the same
`OPENCLAW_STATE_DIR`. Exec approvals stay blocked until it succeeds. Do not delete
the file or broaden its policy to get past the check.

### Repair readiness

After `--fix`, `--repair`, or `--yes`, Doctor checks that the databases are ready
to use. If a required migration is still blocked, it exits nonzero. Stop the
Gateway and other OpenClaw processes, then rerun. Warnings alone do not fail the
command.

## Pending plugin migrations

If the warning appears during an update or repair, let that command finish first.
It may run Doctor again.

If a plugin still has not finished its migration, run `openclaw doctor --fix`. If
that does not help, report the warning to the plugin maintainer. Keep the old
files and settings until the plugin finishes. Updating the package alone does not
migrate the data.

## Plugin migration recovery coverage

A message that pre-repair state was kept at a `manifest.json` path is
informational. Doctor saved a recovery copy; keep it.

A warning that a plugin's migration recovery coverage is unknown means the
recovery copy may not include that plugin's own files. No data was lost. Update
the plugin to a version with migration backup support. Until then, keep a separate
backup of its data. Deleting old recovery copies does not remove the warning.

Plugin authors declare those files with `collectBackupResources`. See the
[plugin migration contract](/plugins/sdk-migration/compatibility-policy).

### Older updater recovery copies

If Doctor cannot verify the recovery copy made by the updater, it refuses to
repair. Inspect the copy with `openclaw update status --json` before retrying.

Automatic rollback does not restore plugin data missing from that copy. For manual
recovery, check the manifest and the plugin's migration docs.

Outside an update, Doctor makes its own copy before repairs and reuses the newest
one when nothing changed. `--full-integrity-check` always makes a new one.

## Retired Dreaming data

Stable `2026.12.15`, beta `2026.12.18-beta.1`, and earlier releases still support
Dreaming. Later versions remove its generated files under `memory/.dreams/` and its
SQLite records at startup. Diaries and reports you can edit are kept.

If the cleanup stops, restart OpenClaw or run `openclaw doctor --fix`. Do not
delete the shared database or workspace. See
[Existing Dreaming data](/concepts/memory#existing-dreaming-data).

## Related

- [`openclaw doctor`](/cli/doctor)
- [SQLite maintenance and session migration](/cli/doctor/sqlite-maintenance)
- [Updating](/install/updating)
