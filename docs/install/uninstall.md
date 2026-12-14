---
doc-schema-version: 1
summary: "Uninstall OpenClaw completely (CLI, service, state, workspace)"
read_when:
  - You want to remove OpenClaw from a machine
  - The gateway service is still running after uninstall
title: "Uninstall"
---

Remove the service and selected local data first, then [any remaining CLI install](#remove-the-cli). State deletion can also remove installation files nested inside that directory. Choose:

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

Default unit name is `openclaw-gateway.service` (or `openclaw-gateway-<profile>.service`). A pre-rename `clawdbot-gateway.service` unit may still exist on machines upgraded from very old installs. When uninstalling the default Gateway, `openclaw uninstall` / `openclaw gateway uninstall` also removes it from the usual systemd user configuration directory if its definition, effective command, and state/config paths identify the selected Gateway, including its historical `~/.clawdbot` defaults. An unrelated or unreadable same-name service, a separate instance, an unverified or missing custom launcher, and any unverified backup are left untouched. Cleanup rejects directory aliases into shared systemd locations while allowing private, user-owned directory aliases. Doctor reports every removed unit and backup by its actual path, including completed removals when a later cleanup step fails. A backup with an unverified service namespace or unresolved environment specifier is retained without blocking removal of a separately verified unit. An orphaned backup is also retained when applicable drop-ins exist or cannot be inspected; cleanup never restores or loads it to infer ownership. Default Linux Gateway uninstall checks the current definition and legacy ownership before its first stop or disable. It refuses any nonempty current-unit `[Install] Also=` setting, including in drop-ins, even when the companion is unloaded or installed in a shared directory. It also checks the current unit’s effective shutdown hooks, manager actions, and stop dependencies before removing either unit; ordinary generated units and dependencies without a stop effect remain supported. Native disable is limited to the selected private user configuration directory after inspecting its enablement links; a foreign same-name link, unresolved link, or mismatched default-unit load path requires manual cleanup. Explicit service selections keep their existing behavior. Bun launchers with implicit dotenv selection and backups with unresolved `%h` or other specifiers are retained rather than guessed. A removable legacy backup must also be a regular, user-owned file without group or other write access; symlinked and foreign-owned recovery artifacts are preserved. An unverified live service namespace, unresolved command environment expansions, effective shutdown or transition handlers, manager-exit actions (including job-timeout actions), and systemd dependencies that could stop another unit block removal. This includes forward dependencies with `StopWhenUnneeded=yes`; ordinary dependencies without that stop policy remain allowed. The namespace and stop-dependency checks use the running manager's version so supported older systemd releases do not require newer properties. On systemd 249 and 250, an `Upholds=` relationship in the unit or its drop-ins remains unverified and blocks removal. Cleanup does not reload pending companion-unit changes before stopping the legacy Gateway. Running services also require their selected-state owner or historical config lock to match the systemd process; exec-time environment values and a process title alone are not enough. Current OpenClaw ignores `CLAWDBOT_*` selectors, so an OpenClaw launcher still carrying those selectors is preserved rather than guessed to be an older release. Old services without a matching readable lock, including those started with a different temporary directory, require manual inspection and stop before retrying. If a same-name service cannot be safely ruled out as a running Gateway, uninstall reports the service to inspect and blocks state and workspace deletion. Named profiles, explicit service selections, and node services do not run this additional cleanup.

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
