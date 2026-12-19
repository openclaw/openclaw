---
doc-schema-version: 1
summary: "Uninstall OpenClaw completely (CLI, service, state, workspace)"
read_when:
  - You want to remove OpenClaw from a machine
  - The gateway service is still running after uninstall
title: "Uninstall"
---

Remove the service and selected local data first, then [any remaining CLI install](#remove-the-cli). On macOS, state cleanup keeps managed CLI and runtime installation files for that separate removal step. Other installation files nested inside the state directory can be removed with state. Choose:

- **Easy path** if `openclaw` is still installed.
- **Manual service removal** if the CLI is gone but the service is still running.

## Easy path (CLI still installed)

The command attempts independent requested cleanup scopes and returns a nonzero status if any scope fails or is blocked. Service teardown remains the safety gate for state and workspace deletion; if that gate fails, those data scopes are preserved while app cleanup is still attempted. Partial cleanup is reported explicitly and is never followed by an unconditional completion result.

On Linux hosts without a service manager, service removal is a no-op only when
OpenClaw can verify that no service or installed definition exists. Selected
state and workspace cleanup can then proceed. A missing or inaccessible user
bus alone is not proof of absence. A running Gateway or other live state owner
still blocks data removal; stop it through its supervisor or terminal first.

Before uninstalling, run `openclaw doctor --fix`. It reclaims retained updater
runtimes (`openclaw-update-runtime-*` directories in the system temporary
directory or beside the installation); `openclaw uninstall` has no scope for
them.

```bash
openclaw uninstall
```

The interactive prompt preselects only the Gateway service. For complete local
removal, also select state, workspace, and app in the prompt, or run
`openclaw uninstall --all`. State removal preserves configured workspace
directories unless you also select `--workspace`.

State removal also removes literal completion-cache registrations for that
state directory before deleting the cache. Registrations for other profiles,
user-managed portable hooks, unrelated shell settings, and shared PATH entries
remain intact. If a shell profile cannot be updated, or a concurrent edit is
detected before replacement, state deletion stops. Resolve the reported profile
error and retry.

Preview what will be removed (safe):

```bash
openclaw uninstall --dry-run --all
```

Non-interactive (automation / npx). Use with caution and only after confirming scopes:

```bash
openclaw uninstall --all --yes --non-interactive
npx -y openclaw uninstall --all --yes --non-interactive
```

Flags: `--service`, `--state`, `--workspace`, `--app` select individual scopes; `--all` selects all four.

Unlike `openclaw uninstall --state`, manual state deletion does not preserve
workspaces. Stop and uninstall the service successfully before deleting files.
Before manual state or prefix deletion, move any configuration you want to keep outside that directory.

1. Stop the gateway service:

```bash
openclaw gateway stop
```

2. Uninstall the gateway service (launchd/systemd/schtasks):

```bash
openclaw gateway uninstall
```

3. Decide whether to preserve the workspace.

Move every configured workspace you want to keep, including `~/.openclaw/workspace`,
outside the state directory before manual deletion. Workspaces inside that directory
will otherwise be deleted with it; they need no separate deletion.

4. Delete state + config:

```bash
rm -rf "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}"
```

If you set `OPENCLAW_CONFIG_PATH` to a custom location outside the state dir, delete that file too.
Restore preserved workspaces after recreating their parent, or configure their new paths on reinstall.

5. Delete an external workspace only if you want to remove its agent files too:

```bash
rm -rf /path/to/external/workspace
```

6. [Remove the CLI](#remove-the-cli) using the installation owner below.

7. If you installed the macOS app:

```bash
rm -rf /Applications/OpenClaw.app
```

- If you used profiles (`--profile` / `OPENCLAW_PROFILE`), repeat steps 3-4 for each state dir (defaults are `~/.openclaw-<profile>`).
- In remote mode, the state dir lives on the **gateway host**, so run steps 1-4 there too.

## Workspace-only removal

`openclaw uninstall --workspace` keeps state, configuration, credentials, and
session stores. Preview and removal refuse a selection that would remove retained
data or whose retained paths cannot be verified.

The same authored-path check covers custom agent directories, session stores,
and paths used to discover plugins. The Gateway and uninstall shell can expand
these values differently. Pin the same existing Gateway location before retrying;
do not substitute the shell's path. Literal relative `session.store` paths remain
relative to the selected state directory, and `{agentId}` templates remain supported.
Plugin discovery requires literal fully qualified load and workspace paths.

For deployment-managed or read-only configuration, update the authoritative
configuration source and regenerate or redeploy it with the same existing absolute
Gateway paths before retrying. Do not change permissions or edit the generated
configuration directly, and do not add `--state` to bypass this check.

This cleanup check also refuses a home-relative workspace when the current shell
expands it to the expected directory: that alone does not establish the retained
Gateway's home. Pin the same workspace path before retrying; ordinary Gateway
configuration continues to support home-relative paths.

When a selected state directory ends in `.openclaw`, cleanup conservatively
protects the sibling `.config/openclaw/gateway.env` as a potential legacy Gateway
environment file. This also applies to a custom state override whose parent is
not the current home; it does not establish that the file is currently loaded.

For a file provider that uses `~`, a relative path, or environment substitutions:

1. Inspect the Gateway's actual service definition or foreground launch context.
   Identify its provider type and the existing credential file it already uses,
   including its working directory, `HOME`, `USERPROFILE`, and `OPENCLAW_HOME`.
   Do not infer these from the current CLI shell. Stop if the context is unknown.
2. In the configuration or include that declares the provider, pin the **same
   provider type** and the **same existing file** using a literal fully qualified
   path: an absolute POSIX path or a drive/UNC-qualified Windows path. Do not
   create, copy, or replace a secret to satisfy cleanup.
3. Retry preview, then remove only after the preview succeeds:

   ```bash
   openclaw uninstall --workspace --yes --non-interactive --dry-run
   openclaw uninstall --workspace --yes --non-interactive
   ```

Pinning does not make a workspace containing the retained file removable. Keep
that workspace while the Gateway still depends on it. File-provider runtime
configuration remains described in the [SecretRef contract](/gateway/secrets/secretref-contract).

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

Default unit name is `openclaw-gateway.service` (or `openclaw-gateway-<profile>.service`). A pre-rename `clawdbot-gateway.service` unit may still exist on machines upgraded from very old installs. For the default Gateway, `openclaw uninstall` and `openclaw gateway uninstall` also remove the old service and its adjacent backup when systemd identifies a matching Gateway under your home directory. A backup with no service file stays in place.

Older default installations may instead use `openclaw.service`. If the uninstall shell cannot find the service because its `XDG_CONFIG_HOME` differs from the user manager’s, uninstall checks the manager for that older name when the current unit is absent. It removes a verified matching Gateway. If it cannot verify the old service, it reports a failure and leaves that service unchanged.

For an original Clawdbot installation, uninstall checks that `~/.clawdbot` and `~/.openclaw` point to the same directory after migration. It leaves separate folders and custom Clawdbot settings for manual inspection.

If you edited the old service or a drop-in after it started, uninstall leaves it running. Reloading systemd alone does not apply a new data folder to a running process. Check which installation the service belongs to before stopping it.

Inspect the old service manually if it uses a linked or shared directory, selects another profile, or could start, stop, or disable another service. This includes units with `Also=` in `[Install]`. Uninstall also skips a running service that reads an `EnvironmentFile=` and a service with a custom stop command or an `OnFailure=` handler. OpenClaw also leaves the service in place if the systemd user manager sets an OpenClaw home, state directory, profile, or config path. If the service check fails, uninstall reports the failure so you can check the service and retry.

If uninstall leaves the old service in place, run `systemctl --user status clawdbot-gateway.service` to check whether it is still running. With `openclaw gateway uninstall --json`, look for the notice in `warnings`.

The data-removal refusal described below first appeared in prerelease `2026.12.18-beta.1`. Published stable `2026.12.15` and extended-stable `2026.11.33` do not include this safeguard. On either release, stop the old service and run `openclaw backup create` before removing state or workspace data.

If the old service is still running or waiting to restart, `openclaw uninstall --all` keeps your state, config, and workspaces and exits with an error. A restart delay still blocks cleanup even when the service has no process yet. The same applies when you combine `--service` with `--state` or `--workspace`. Check which installation the old service belongs to, stop it, and retry.

```bash
systemctl --user disable --now openclaw-gateway.service
rm -f ~/.config/systemd/user/openclaw-gateway.service{,.bak}
systemctl --user daemon-reload
```

### Windows (Scheduled Task)

Default task name is `OpenClaw Gateway` (or `OpenClaw Gateway (<profile>)`).
The task launches a windowless `gateway.vbs` script under your state dir, which in turn
runs `gateway.cmd`; remove both.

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

Remove the Gateway service **before** deleting a checkout, launcher, or prefix. Inspect the resolved command and its target first; if ownership is unclear, leave it in place. Check [Installer internals](/install/installer) for custom checkout and prefix options.

| Installation method                               | CLI owner and removal                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Global npm (`install.sh` / `install.ps1` default) | Run `npm rm -g openclaw` with the npm/prefix that owns this install.                                                                                                                                                                                                                                                                |
| Global pnpm or Bun                                | Run only the matching command: `pnpm remove -g openclaw` or `bun remove -g openclaw`. For a Bun-only shell launcher, first inspect `$(bun pm bin -g)/openclaw` for its `OpenClaw Bun launcher` header and intended package path, then remove that launcher after removing the package; Bun can leave regular launcher files behind. |
| `install.sh --install-method git`                 | Inspect `~/.local/bin/openclaw`; remove that launcher only if it points to the intended checkout, then remove that checkout.                                                                                                                                                                                                        |
| `install.ps1 -InstallMethod git`                  | Inspect `%USERPROFILE%\.local\bin\openclaw.cmd`; remove that launcher only if it points to the intended checkout, then remove that checkout.                                                                                                                                                                                        |
| `install-cli.sh` (npm or Git)                     | Inspect `<prefix>/bin/openclaw`. The prefix defaults to `~/.openclaw`; `--prefix` / `OPENCLAW_PREFIX` overrides it. Remove a dedicated prefix only after preserving data; Git mode also needs its separate checkout removed.                                                                                                        |
| Direct source checkout                            | Remove only your own wrapper/symlink, then the checkout. Keep shims owned by other installations.                                                                                                                                                                                                                                   |

Git checkouts default to `~/openclaw` (`%USERPROFILE%\openclaw` on Windows); use the actual target of the launcher, including custom `--git-dir` / `-GitDir` or `OPENCLAW_GIT_DIR`. On POSIX, `OPENCLAW_HOME` can change the default checkout. Remove state/workspaces only as selected above.

Before deleting a prefix, move any state, configuration, and workspaces you want to keep outside it. **Never delete a shared prefix wholesale**: remove only verified OpenClaw files, preserving shared Node runtimes, packages, and tools.

If an `openclaw-update-runtime-*` directory remains after the CLI is gone, inspect it before removing it. It mirrors the full installation path, so on Windows its entries can exceed 260 characters, which plain `Remove-Item` in Windows PowerShell 5.1 cannot delete. Use the extended-length prefix with the full drive path (for a network path `\\server\share\...`, use `\\?\UNC\server\share\...` instead):

```powershell
Remove-Item -LiteralPath "\\?\$env:TEMP\openclaw-update-runtime-XXXXXX" -Recurse -Force
```

If completion remains after manual state deletion or CLI-only removal, remove only its `# OpenClaw Completion` block and OpenClaw source line from the [selected shell profile](/cli/completion#install-flow). `openclaw uninstall --state` already removes literal registrations for the state it deletes. Remove a legacy `openclaw completion` source/eval line only if it contains no other command; preserve surrounding content.

Remove an installer-added PATH entry only when no other command uses it. Keep shared bin directories such as `~/.local/bin`. On Windows, the same rule applies to portable Node/MinGit and their PATH entries under `%LOCALAPPDATA%\OpenClaw\deps`.

Open a new shell and check `command -v openclaw` (PowerShell: `Get-Command openclaw -ErrorAction SilentlyContinue`). If a command still resolves, inspect it: a second install or foreign wrapper may remain.

## Related

- [Install overview](/install)
- [Migration guide](/install/migrating)
- [`openclaw uninstall`](/cli/uninstall) — command reference and flags
