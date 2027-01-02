---
doc-schema-version: 1
summary: "Uninstall OpenClaw completely (CLI, service, state, workspace)"
read_when:
  - You want to remove OpenClaw from a machine
  - The gateway service is still running after uninstall
title: "Uninstall"
---

Remove the service and local data first, then [any remaining CLI install](#remove-the-cli). Choose:

- **Easy path** if `openclaw` is still installed.
- **Manual service removal** if the CLI is gone but the service is still running.

## Easy path (CLI still installed)

Before uninstalling, run `openclaw doctor --fix`. It removes leftover
`openclaw-update-runtime-*` directories, which `openclaw uninstall` does not.

If you run the Gateway without a service manager, stop it first. Then run:

```bash
openclaw uninstall
```

The prompt preselects only the Gateway service. To remove everything, also select
state, workspace, and app, or run `openclaw uninstall --all`. Removing state keeps
your workspace directories unless you also select `--workspace`.

If the service cannot be removed, state and workspaces are kept and the command exits
with an error. It also stops if it cannot remove shell completion from a shell profile.
Fix the reported problem and retry.

On macOS, removing the service does not delete its log. `openclaw uninstall` and
`openclaw gateway uninstall` print where it is: `~/Library/Logs/openclaw/gateway.log`, or
`gateway-<profile>.log` for a profile. The node service log is `node.log` or
`node-<profile>.log` in the same directory. Delete the file yourself if you do not need it.

Preview what will be removed (safe):

```bash
openclaw uninstall --dry-run --all
```

Non-interactive (automation / npx). Check the preview first:

```bash
openclaw uninstall --all --yes --non-interactive
npx -y openclaw@latest uninstall --all --yes --non-interactive
```

Flags: `--service`, `--state`, `--workspace`, `--app` select individual scopes; `--all` selects all four.

To remove everything by hand instead, follow the steps below. Manual state deletion
**also deletes workspaces and configuration inside that directory**, so move anything
you want to keep first.

1. Stop the gateway service:

```bash
openclaw gateway stop
```

2. Uninstall the gateway service (launchd/systemd/schtasks):

```bash
openclaw gateway uninstall
```

3. Decide whether to preserve the workspace.

Move every workspace you want to keep, including `~/.openclaw/workspace`, outside the state directory.

4. Delete state + config:

```bash
rm -rf "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}"
```

If you set `OPENCLAW_CONFIG_PATH` to a location outside the state dir, delete that file too.

5. Delete an external workspace only if you want to remove its agent files too:

```bash
rm -rf /path/to/external/workspace
```

6. [Remove the CLI](#remove-the-cli).

7. If you installed the macOS app:

```bash
rm -rf /Applications/OpenClaw.app
```

- If you used profiles (`--profile` / `OPENCLAW_PROFILE`), repeat steps 3-4 for each state dir (defaults are `~/.openclaw-<profile>`).
- In remote mode, the state dir lives on the **gateway host**, so run steps 1-4 there too.

## Workspace-only removal

`openclaw uninstall --workspace` keeps state, configuration, credentials, and
sessions:

```bash
openclaw uninstall --workspace --yes --non-interactive --dry-run
openclaw uninstall --workspace --yes --non-interactive
```

The command refuses when the workspace contains data that must be kept, or when it
cannot tell where a kept file is. Uninstall and the Gateway can expand `~`, relative
paths, and environment variables differently. To fix a refusal:

1. Check which paths the Gateway really uses: look at its service definition or launch
   command, including the working directory, `HOME`, `USERPROFILE`, and `OPENCLAW_HOME`.
   Do not assume they match your shell. Stop if you are not sure.
2. In the config that declares the path, write the **same existing location** as a full
   absolute path. This applies to workspaces, agent directories, plugin load paths, and
   [file secret providers](/gateway/secrets/secretref-contract). Do not create, copy, or
   replace a secret file. If the config is generated or read-only, change its source and
   redeploy.
3. Run the preview again, then remove.

A workspace that contains a credential file the Gateway still uses cannot be removed.
Do not add `--state` to get around the check. If the state directory ends in
`.openclaw`, a neighbouring `.config/openclaw/gateway.env` is also protected.

## Manual service removal (CLI not installed)

Use this if the gateway service keeps running but `openclaw` is missing.

### macOS (launchd)

Default label is `ai.openclaw.gateway` (or `ai.openclaw.<profile>` with a profile):

```bash
launchctl bootout gui/$UID/ai.openclaw.gateway
rm -f ~/Library/LaunchAgents/ai.openclaw.gateway.plist
```

If you used a profile, replace the label and plist name with `ai.openclaw.<profile>`.

### Linux (systemd user unit)

Default unit name is `openclaw-gateway.service` (or `openclaw-gateway-<profile>.service`):

```bash
systemctl --user disable --now openclaw-gateway.service
rm -f ~/.config/systemd/user/openclaw-gateway.service{,.bak}
systemctl --user daemon-reload
```

Machines upgraded from very old installs can also have an `openclaw.service` or
`clawdbot-gateway.service` unit. For the default Gateway, `openclaw uninstall` and
`openclaw gateway uninstall` remove it when they can confirm it is yours. They leave it
alone and tell you when they cannot, for example when it was edited after it started, uses
a shared directory or custom stop command, or can affect other services. Then:

1. Run `systemctl --user status clawdbot-gateway.service` (or `openclaw.service`) to see whether it is running.
2. Check which installation it belongs to.
3. Stop it, run `openclaw backup create`, and retry.

`openclaw uninstall --all` keeps your data and exits with an error while the old service is
running or waiting to restart. OpenClaw 2026.12.15 (stable) and 2026.11.33
(extended-stable) do not have this protection: stop the old service and run
`openclaw backup create` before you remove state or workspaces. With `openclaw gateway uninstall --json`, look for the
notice in `warnings`.

### Windows (Scheduled Task)

Default task name is `OpenClaw Gateway` (or `OpenClaw Gateway (<profile>)`).
Also remove the two scripts it runs from your state dir.

```powershell
schtasks /Delete /F /TN "OpenClaw Gateway"
Remove-Item -Force "$env:USERPROFILE\.openclaw\gateway.cmd" -ErrorAction SilentlyContinue
Remove-Item -Force "$env:USERPROFILE\.openclaw\gateway.vbs" -ErrorAction SilentlyContinue
```

If you used a profile, delete the matching task name and the `gateway.cmd` /
`gateway.vbs` files under `~\.openclaw-<profile>`.

<a id="normal-install-vs-source-checkout" />
<a id="normal-install-(install.sh-%2F-npm-%2F-pnpm-%2F-bun)" />
<a id="normal-install-install-sh-/-npm-/-pnpm-/-bun" />
<a id="source-checkout-(git-clone)" />
<a id="source-checkout-git-clone" />

## Remove the CLI

Remove the Gateway service **before** deleting a checkout, launcher, or prefix. Check what the `openclaw` command points to first; if you are not sure it belongs to this install, leave it. See [Installer internals](/install/installer) for custom checkout and prefix options.

| Installation method                               | How to remove it                                                                                                                                                                                          |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Global npm (`install.sh` / `install.ps1` default) | Run `npm rm -g openclaw` with the npm that owns this install.                                                                                                                                             |
| Global pnpm or Bun                                | Run `pnpm remove -g openclaw` or `bun remove -g openclaw`. Bun can leave a launcher at `$(bun pm bin -g)/openclaw`; delete it if it has the `OpenClaw Bun launcher` header.                               |
| Windows npx background setup                      | After removing the service and local data, remove that profile’s `terminal-cli` command and its dedicated `npm`/`git-install` runtime. Remove a default forwarder only if it points to that same profile. |
| `install.sh --install-method git`                 | Remove `~/.local/bin/openclaw` if it points to this checkout, then remove the checkout.                                                                                                                   |
| `install.ps1 -InstallMethod git`                  | Remove `%USERPROFILE%\.local\bin\openclaw.cmd` if it points to this checkout, then remove the checkout.                                                                                                   |
| `install-cli.sh` (npm or Git)                     | Remove its dedicated prefix (`~/.openclaw` by default; `--prefix` / `OPENCLAW_PREFIX` changes it) after moving data out. Git mode also has a separate checkout to remove.                                 |
| Direct source checkout                            | Remove your own wrapper or symlink, then the checkout.                                                                                                                                                    |

Git checkouts default to `~/openclaw` (`%USERPROFILE%\openclaw` on Windows). `--git-dir` / `-GitDir`, `OPENCLAW_GIT_DIR`, and `OPENCLAW_HOME` can change this, so follow the launcher's actual target.

Before deleting a prefix, move any state, configuration, and workspaces you want to keep out of it. **Never delete a shared prefix wholesale**: remove only the OpenClaw files.

If an `openclaw-update-runtime-*` directory remains after the CLI is gone, delete it. On Windows its paths can be too long for plain `Remove-Item`, so use the `\\?\` prefix (`\\?\UNC\server\share\...` for a network path):

```powershell
Remove-Item -LiteralPath "\\?\$env:TEMP\openclaw-update-runtime-XXXXXX" -Recurse -Force
```

If shell completion remains, remove the `# OpenClaw Completion` block and its source line from your [shell profile](/cli/completion#install-flow).

Remove an installer-added PATH entry only when no other command uses it. Keep shared directories such as `~/.local/bin`. On Windows, the same applies to the portable Node/MinGit under `%LOCALAPPDATA%\OpenClaw\deps`.

Open a new shell and check `command -v openclaw` (PowerShell: `Get-Command openclaw -ErrorAction SilentlyContinue`). If it still resolves, a second install may remain.

## Related

- [Install overview](/install)
- [Migration guide](/install/migrating)
- [`openclaw uninstall`](/cli/uninstall) — command reference and flags
