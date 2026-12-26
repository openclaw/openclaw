---
summary: "CLI reference for `openclaw reset` (reset local state/config)"
read_when:
  - You want to wipe local state while keeping the CLI installed
  - You want a dry-run of what would be removed
title: "Reset"
---

# `openclaw reset`

Remove local config and state, and keep the CLI installed. Make a backup first with `openclaw backup create`.

```bash
openclaw reset
openclaw reset --dry-run
openclaw reset --scope config --yes --non-interactive
openclaw reset --scope config+creds+sessions --yes --non-interactive
openclaw reset --scope full --yes --non-interactive
```

## Options

| Flag                | Effect                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------- |
| `--scope <scope>`   | What to remove. Asks when omitted.                                                                       |
| `--dry-run`         | Show what would be removed, including databases, sessions, and archive files.                            |
| `--yes`             | Skip the confirmation.                                                                                   |
| `--non-interactive` | Disable prompts. Requires `--scope` and `--yes`.                                                         |
| `--allow-partial`   | With `config+creds+sessions`, continue when some databases are incompatible and their history must stay. |

## Scopes

| Scope                   | Removes                                                                                                                                                   | Stops the Gateway first |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `config`                | Config file only                                                                                                                                          | no                      |
| `config+creds+sessions` | Config file, credentials directory, and session history for every agent                                                                                   | yes                     |
| `full`                  | The whole state directory, including all databases, and all workspaces (no separate target for `<stateDir>.update-captures/`; kept in the default layout) | yes                     |

`config+creds+sessions` keeps workspaces, model auth profiles, and memory. There is no scope for sessions
alone.

## Notes

- `--scope full` has no separate target for update recovery captures. In the default layout they stay in `<stateDir>.update-captures/`, beside the resolved state directory (by default `~/.openclaw.update-captures/`; after a state-directory move, older captures stay beside the old location). If a configured workspace contains that sibling path, `--scope full` still removes it with the workspace. Captures can contain copies of original config files, database snapshots, plugin migration resources, and secrets from their sources. [`update cleanup`](/cli/update/repair-and-recovery#update-cleanup) retires older eligible captures while retaining the newest sealed standalone Doctor capture; delete remaining captures by hand only if you no longer need recovery. See [Secrets on disk](/gateway/security/secrets-and-storage#secrets-on-disk).
- Reset stops a Gateway that runs as an OpenClaw service. If you run the Gateway another way, stop it yourself first. Reset refuses while it runs, except with `--dry-run`.
- If a database comes from an incompatible version, `config+creds+sessions` asks before it continues and lists the history it will keep. In a script, pass `--allow-partial`, or it exits nonzero and removes nothing.
- If something cannot be removed, reset continues with the rest and exits nonzero. Fix the reported errors and run it again. Delete any archive files it lists by hand.

## Related

- [CLI reference](/cli)
- [`openclaw backup`](/cli/backup) — archive state before resetting it
- [`openclaw onboard`](/cli/onboard) — set the install up again after a reset
- [`openclaw uninstall`](/cli/uninstall) — remove the install instead of resetting it
