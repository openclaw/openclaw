---
summary: "CLI reference for `openclaw reset` (reset local state/config)"
read_when:
  - You want to wipe local state while keeping the CLI installed
  - You want a dry-run of what would be removed
title: "Reset"
---

# `openclaw reset`

Reset local config/state (keeps the CLI installed).

```bash
openclaw reset
openclaw reset --dry-run
openclaw reset --scope config --yes --non-interactive
openclaw reset --scope config+creds+sessions --yes --non-interactive
openclaw reset --scope full --yes --non-interactive
```

## Options

- `--scope <scope>`: `config`, `config+creds+sessions`, or `full`
- `--yes`: skip the ordinary reset confirmation, not the choice to skip incompatible databases
- `--allow-partial`: accept a `config+creds+sessions` reset that skips session history in incompatible databases
- `--non-interactive`: disable prompts. Requires `--scope` and `--yes`.
- `--dry-run`: print actions without removing files

## Scopes

| Scope                   | Removes                                                                                                                                                        | Stops gateway first |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `config`                | config file only                                                                                                                                               | no                  |
| `config+creds+sessions` | config file, OAuth/credentials dir, stored SQLite session history and its archive files                                                                        | yes                 |
| `full`                  | state dir (including the shared SQLite database) plus workspace directories (no separate target for `<stateDir>.update-captures/`; kept in the default layout) | yes                 |

`config+creds+sessions` and `full` stop a running managed gateway service before deleting state.

The sessions scope removes current and archived sessions, retained transcript generations,
cold history, and session-owned artifacts from configured and discovered agent stores,
including agents no longer in config. It keeps the per-agent database files because they
also contain auth profiles, memory, and other agent state. Workspace files and auth
profiles survive. There is no standalone `--scope sessions` option.

`--dry-run` lists the databases, session keys, transcript/archive counts, and owned
archive files selected for removal without writing SQLite state. Legacy JSON/JSONL
imports remain owned by Doctor; reset does not recursively delete session directories.

## Notes

- Run `openclaw backup create` first for a restorable snapshot before removing local state.
- A full reset shows progress in the terminal without recreating logs in the state directory. If `logging.file` points outside that directory, the CLI continues writing to it.
- `--scope full` has no separate cleanup target for update recovery captures. In the default layout they stay in `<stateDir>.update-captures/`, beside the resolved state directory (by default `~/.openclaw.update-captures/`; after a state-directory move, older captures stay beside the old location). If a configured workspace directory contains that sibling path, `--scope full` still removes it as part of the workspace. Those captures can contain copies of original config files, database snapshots, plugin migration resources, and secrets from their sources. [`update cleanup`](/cli/update/repair-and-recovery#update-cleanup) retires older eligible captures while always retaining the newest sealed standalone Doctor capture; remove remaining captures manually only if you no longer need recovery. See [Secrets on disk](/gateway/security/secrets-and-storage#secrets-on-disk).
- Both scopes that remove sessions require exclusive state ownership, except with `--dry-run`. If an unmanaged or externally supervised Gateway is still running, reset refuses before removing any selected data and asks you to stop it first.
- Before stopping the managed gateway, `config+creds+sessions` warns that an older version may lead to a partial reset and offers **Continue** or **Cancel** (default). If you continue, it lists the databases it skips. Continue removes config, credentials, and compatible session history. If the shared state database is incompatible, all session history depends on it and is kept. Cancel changes nothing.
- In non-interactive mode, a partial reset requires `--scope config+creds+sessions --yes --non-interactive --allow-partial`. Without explicit opt-in it exits nonzero before cleanup. An agreed skip is not an error: reset reports a partial reset and exits 0 if the remaining removals succeed. Unrelated removal failures still exit nonzero.
- Workspace setup state and attestations are rows in the shared SQLite database. `full` removes them with the state directory. There are no current attestation sidecar files to remove separately.
- If archive-file removal fails after session rows are deleted, reset reports the exact remaining files for manual cleanup. It never deletes unrelated files merely because their names look like session archives.
- Once reset acquires ownership, a failure in one session store does not skip cleanup of other stores, config, or the OAuth directory. Failed stores retain any history whose removal was refused.
- Without `--scope`, `openclaw reset` prompts interactively for the scope to remove.
- `--non-interactive` is only valid when both `--scope` and `--yes` are set.
- `config+creds+sessions` and `full` print `Next: openclaw onboard --install-daemon` after a complete reset.
- Failed removals or session-directory inspection exit nonzero. Resolve the reported errors, then retry the reset; incomplete resets do not print the onboarding completion hint.

## Related

- [CLI reference](/cli)
- [`openclaw backup`](/cli/backup) — archive state before resetting it
- [`openclaw onboard`](/cli/onboard) — set the install up again after a reset
- [`openclaw uninstall`](/cli/uninstall) — remove the install instead of resetting it
