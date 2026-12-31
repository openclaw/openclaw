---
summary: "CLI reference for `openclaw uninstall` (remove gateway service + local data)"
read_when:
  - You want to remove the gateway service and/or local state
  - You want a dry-run first
title: "Uninstall CLI"
---

# `openclaw uninstall`

Remove the Gateway service and local data. The CLI itself stays; see
[Remove the CLI](/install/uninstall#remove-the-cli).

<Warning>
Deleted state and workspaces cannot be recovered. Run `openclaw backup create`
first if you may want them back.
</Warning>

```bash
openclaw backup create
openclaw uninstall --dry-run
openclaw uninstall
openclaw uninstall --service --yes --non-interactive
openclaw uninstall --state --workspace --yes --non-interactive
openclaw uninstall --all --yes
```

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

With no scope flags, the command asks what to remove. The Gateway service is
selected by default.

## What each scope keeps

- `--state` keeps workspaces unless you add `--workspace`. It also removes shell
  completion entries from your shell profiles.
- `--workspace` alone keeps credentials and sessions. If it reports a path that it
  cannot verify, follow the
  [same-path recovery steps](/install/uninstall#workspace-only-removal).
- On macOS, `--state` alone keeps the Gateway service and the files needed to remove
  it. Run `openclaw uninstall --service` to remove those too.
- Update recovery copies stay in `<stateDir>.update-captures/`. They can contain
  secrets; delete that directory yourself. See
  [Secrets on disk](/gateway/security/secrets-and-storage#secrets-on-disk).

## Partial cleanup

The command exits non-zero when part of the cleanup fails or is blocked.

| Message or cause                           | Fix                                                                                                                                                                        |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Gateway is still running                 | Stop it, then retry.                                                                                                                                                       |
| The service cannot be inspected or removed | State and workspaces are kept. Fix the service error first.                                                                                                                |
| A shell profile cannot be read or updated  | Fix the named profile, then retry.                                                                                                                                         |
| `Retained config`                          | A custom workspace is inside the state directory. Move it out, update the config, and retry `--state`. Or run `--state --workspace` to delete the workspace and its files. |

On retry, set the same `OPENCLAW_CONFIG_PATH`, `OPENCLAW_STATE_DIR`, and
`OPENCLAW_WORKSPACE_DIR` again. The files that supplied them may be gone.

## Related

- [CLI reference](/cli)
- [Uninstall](/install/uninstall)
