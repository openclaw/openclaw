---
summary: "CLI reference for `openclaw uninstall` (remove gateway service + local data)"
read_when:
  - You want to remove the gateway service and/or local state
  - You want a dry-run first
title: "Uninstall CLI"
---

# `openclaw uninstall`

Uninstall the Gateway service and/or local data. There is no separate CLI-removal scope.
Remove any remaining CLI through the [installation-specific steps](/install/uninstall#remove-the-cli).

## Options

| Flag                | Default | Description                                          |
| ------------------- | ------- | ---------------------------------------------------- |
| `--service`         | `false` | Remove the Gateway service.                          |
| `--state`           | `false` | Remove state and config.                             |
| `--workspace`       | `false` | Remove workspace directories.                        |
| `--app`             | `false` | Remove the macOS app.                                |
| `--all`             | `false` | Shorthand for `--service --state --workspace --app`. |
| `--yes`             | `false` | Skip confirmation prompts.                           |
| `--non-interactive` | `false` | Disable prompts; requires `--yes`.                   |
| `--dry-run`         | `false` | Print planned actions without removing files.        |

With no scope flags, an interactive multiselect prompts for which components
to remove (defaults to the Gateway service only). Take an archive with
[`openclaw backup`](/cli/backup) first if you may want the state back.

## Examples

```bash
openclaw backup create
openclaw uninstall
openclaw uninstall --service --yes --non-interactive
openclaw uninstall --state --workspace --yes --non-interactive
openclaw uninstall --all --yes
openclaw uninstall --dry-run
```

On macOS, `--state` keeps the launch files and saved environment of services that
are still installed. `--service` removes the Gateway’s generated launch files with
the service, so you can remove state and the service in either order. If the
Gateway is running, use `openclaw gateway stop` before the state-first order:
`--state` does not stop or remove the service. To remove both at once, use
`--service --state --yes`. Managed CLI and runtime installation
files are kept for the [separate CLI-removal step](/install/uninstall#remove-the-cli).

## Partial state cleanup

A `Retained config` message means configuration and its required included files
were kept so a later run can still identify custom workspaces inside the state
directory. Other safe state cleanup continues, but the command exits with status
`1` because removal is incomplete. A dry run reports the same partial result
without changing files.

On retry, explicitly supply the same `OPENCLAW_CONFIG_PATH`, `OPENCLAW_STATE_DIR`,
`OPENCLAW_WORKSPACE_DIR`, and any other path-resolution environment settings.
Removed environment files may no longer supply those values.

To finish cleanup, either:

- Move the custom workspaces outside the state directory, update the
  configuration, and retry `--state`.
- Intentionally select `--state --workspace` to remove the workspaces and the
  files they contain.

If the configuration identifying a custom workspace is already gone, uninstall
cannot reliably rediscover that location. Built-in default workspace directories
are rediscovered independently of the agent roster.

## Notes

Uninstall reports each requested scope and exits nonzero if any requested cleanup fails or is blocked. A failed gateway service inspection, stop, or uninstall blocks state and workspace mutation, but independent macOS app cleanup is still attempted. After service teardown is safe, other permitted scopes continue so failures can be reported together. On non-macOS systems, `--app` reports that the scope is not applicable.

- Run `openclaw backup create` first for a restorable snapshot before removing
  state or workspaces.
- Workspace-only removal preserves credentials and session stores. If a retained
  storage or plugin-discovery path cannot be verified, follow the [same-path recovery steps](/install/uninstall#workspace-only-removal)
  before retrying; do not substitute a different credential file.
- Before removing state, `--state` requires exclusive state ownership. If an
  unmanaged or externally supervised Gateway is still running, uninstall
  refuses and asks you to stop it first.
- `--state` preserves configured and built-in default workspace directories
  unless `--workspace` is also selected.
- `--state` has no separate cleanup target for update recovery captures. In the
  default layout they stay in `<stateDir>.update-captures/`, beside the selected
  state directory. See
  [Secrets on disk](/gateway/security/secrets-and-storage#secrets-on-disk).
- Before deleting completion caches, `--state` removes their literal source
  registrations from supported shell profiles, including both Bash startup
  files and both Windows PowerShell profile directories. It preserves other
  state directories' registrations, user-managed portable hooks, orphan
  markers, and unrelated profile content and permissions.
- `--dry-run --state` reports affected profiles without changing them. If a
  profile cannot be read or updated, state removal stops; resolve the reported
  profile error and retry. A concurrent profile edit detected before replacement
  also stops cleanup. Profiles are not changed when state ownership is blocked.
  `reset` does not remove completion registrations.

## Related

- [CLI reference](/cli)
- [Uninstall](/install/uninstall)
