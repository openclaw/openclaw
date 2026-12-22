---
summary: "Switching install types, the source-server script, re-running the installer, and manual npm/pnpm/bun updates"
read_when:
  - You want to switch an install between a package manager and a git checkout
  - You run a gateway directly from a git checkout on a server
  - You need to update or recover OpenClaw with npm, pnpm, or bun directly
title: "Other update methods"
sidebarTitle: "Update methods"
---

Ways to install or update OpenClaw other than a plain [`openclaw update`](/install/updating).

An update [requested in chat](/install/updating#from-chat) uses the built-in updater on standard installs. A Gateway served directly from a Git checkout can use its documented in-place procedure, if the host allows it. The request does not authorize switching the install method.

## Switch between npm and git installs

Your state, config, credentials, and workspace in `~/.openclaw` stay in place. Preview first:

```bash
openclaw update --channel dev --dry-run
openclaw update --channel stable --dry-run
```

Then switch:

```bash
# npm package install -> Git source checkout and built release
openclaw update --channel dev

# git checkout -> npm package install
openclaw update --channel stable
```

| Channel           | Result                                                                                                                                                           |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dev`             | Creates or reuses a Git checkout and builds a release from it. Needs an npm-owned package; for pnpm or Bun installs use the [Git installer](/install/installer). |
| `stable`, `beta`  | Package install. On a Git install, only an explicit `--channel` switches. A saved channel or Gateway `update.run` stays on Git.                                  |
| `extended-stable` | Package install. Rejected on a Git checkout.                                                                                                                     |

- The old Gateway serves until the new release is verified, then restarts. With `--no-restart`, a Git or switched release stays pending until the next Gateway start. Doctor maintenance can still restart the service.
- A failed candidate leaves the previous install working. A schema migration or config edit after activation prevents [automatic rollback](/cli/update/repair-and-recovery#automatic-schema-neutral-rollback). See also [failed update recovery](/gateway/restart-recovery#recovery-after-a-failed-update).
- Git updates build in a separate worktree and do not move your checkout's `HEAD` or its `dist`. Local commits are rebased or merged onto the target. If the newest commit conflicts, the updater tries up to ten commits. No Git name or email is needed.
- If another managed Gateway shares the installation, the update refuses. Stop it through its own service manager or Startup entry, retry, then start it again.
- If the Gateway service uses a different package root than your CLI, see [managed-service updates](/install/updating#recommended-openclaw-update). A Bun service is updated at its own root and needs Bun 1.4.4+ with WAL-safe `node:sqlite`. On Node, the Node version must satisfy the target's `engines.node`.
- On macOS, if Doctor reports a disabled Gateway LaunchAgent after an interrupted update, finish the update or Doctor first. Then run the printed `openclaw gateway start` command with the same profile and overrides. `doctor --fix` does not start a stopped Gateway.

## Source-checkout servers (reference script)

To run local source changes directly from a checkout, stop every Gateway that serves its `dist`, rebuild, and start them again. `openclaw update` does not rebuild this `dist`; for a plain single-user source install, prefer `openclaw update --channel dev`.

```bash
openclaw gateway stop &&
git pull --ff-only &&
pnpm install --frozen-lockfile &&
pnpm build &&
openclaw doctor --fix &&
openclaw gateway start
```

- Omit `git pull` and `pnpm install` when you rebuild local changes only.
- The build refuses while a live managed Gateway uses that output, including other profiles. Follow the printed stop commands. For a launchd job, use the printed domain, job, and plist; for a Startup-only Gateway, use its Startup entry.
- The check cannot find every service, for example extra systemd template instances. Stop those yourself.
- `gateway stop` and `gateway restart` do not rebuild. If the CLI cannot run because `dist` is missing, use the native service commands.
- `dist`, `dist-runtime`, and package `dist` directories must be real directories, not symbolic links.

### Update a server with the script

`scripts/update-gateway.sh` updates a server that runs a Gateway from a checkout. It requires **Corepack**; without it, use the [installers](/install/installer).

```bash
ssh you@server 'cd /path/to/openclaw && scripts/update-gateway.sh'
```

The script refuses tracked local changes, builds the target in a private checkout, and checks your config and state before it stops the service. A refusal leaves the Gateway running. `main` must fast-forward; other branches are rebased onto `main` with `--rebase-merges`. Stop other Gateways that share the checkout first; the script does not manage them.

| Variable                                                  | Effect                                                                                                                                                     |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `OPENCLAW_UPDATE_STOP_CMD`, `OPENCLAW_UPDATE_RESTART_CMD` | Commands for a custom service. Set both. The default stop is `openclaw gateway stop --force`.                                                              |
| `OPENCLAW_UPDATE_RESTART_CMD=''`                          | Manual mode. Stop the Gateway yourself before the script and start it afterward. No automatic stop, restart, or build rollback. Do not set a stop command. |
| `OPENCLAW_RUN_NODE_SKIP_DTS_BUILD=0`                      | Also build TypeScript declarations for plugin development.                                                                                                 |

```bash
OPENCLAW_UPDATE_STOP_CMD='systemctl --user stop openclaw-gateway.service' \
OPENCLAW_UPDATE_RESTART_CMD='systemctl --user restart openclaw-gateway.service' \
  scripts/update-gateway.sh
```

If publishing fails after the stop, the script restores the previous revision and output before it restarts the service. It does not restore configuration or data. If only the restart fails, the new version stays in place. Inspect the paths it reports, and remove its temporary pnpm directory only after all update processes have stopped.

If the target's pnpm version cannot run, fix the target's pin or install a compatible Corepack, then retry.

<Warning>
A running older updater or server script keeps its old code, even after it checks out newer files. If it uses your ambient pnpm, select a pnpm that works for both the target and your rollback version before you update across a pnpm version change.
</Warning>

The 2026.9.4 script builds before its final restart. If that restart fails after a successful build, recover the service yourself.

### Git update fails at git-update-history

Git installs on stable releases before **2026.12.1** can fail to update to dev with `fetch-failed` and `outputLimitExceeded: true` at `git-update-history` ([#214174](https://github.com/openclaw/openclaw/issues/214174)). **2026.12.1-beta.1** and later do not.

Recover once from a clean checkout at a release tag. Check that `origin` is the official OpenClaw repository and `git status --short` is empty. Keep the same service account and profile, and stop other Gateways that share the checkout.

```bash
mkdir -p "$HOME/openclaw-backups" &&
openclaw backup create --output "$HOME/openclaw-backups" --verify &&
git fetch --no-tags origin refs/heads/main &&
target=$(git rev-parse 'FETCH_HEAD^{commit}') &&
openclaw gateway stop --force &&
git switch --detach "$target" &&
pnpm install --frozen-lockfile &&
pnpm build &&
openclaw doctor --fix --non-interactive &&
openclaw gateway start &&
openclaw gateway health &&
openclaw update --channel dev &&
openclaw gateway status --deep
```

Fetch rather than pull: a release tag need not be an ancestor of main. If a step fails, stop there and keep the [verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup). Switching Git back does not undo a database migration.

## Alternative: re-run the installer

```bash
curl -fsSL https://openclaw.ai/install.sh | bash
```

Add `--no-onboard` to skip onboarding. To force an install type, add `--install-method git --no-onboard` or `--install-method npm --no-onboard`.

If `openclaw triage` cannot start after a failed npm update, the installer can recover the install. Keep an unverified Gateway stopped meanwhile. Omit `--version` for the latest release:

```bash
curl -fsSL https://openclaw.ai/install.sh | bash -s -- --install-method npm --version <version-or-dist-tag>
```

## Homebrew formula installs

`openclaw update` leaves the `openclaw-cli` formula unchanged and prints these commands. Back up and stop a running Gateway first, and run `openclaw doctor --fix` before you restart it:

```bash
brew upgrade openclaw-cli
openclaw gateway restart
```

If a service still points at a versioned `Cellar` path, run `openclaw gateway install --force` from the upgraded CLI. It then uses the stable `opt/openclaw-cli` path. Global npm packages under the Homebrew prefix still update through npm.

## System-package and image-based installs

When the operating system owns the package, nothing runs Doctor for you.

1. [Create a verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup).
2. Update through the system. `openclaw update` skips only pacman and FreeBSD pkg installs. It does not detect bootc or rpm-ostree images, so do not run it there.
3. Run `openclaw doctor --fix`.

An image-based system reboots straight into the new release. If state needs a migration, the Gateway exits with status 78. The generated systemd unit sets `RestartPreventExitStatus=78`, so it stays `failed` until you run Doctor. The log names the cause:

```text
OpenClaw agent database /home/user/.openclaw/agents/main/agent/openclaw-agent.sqlite uses schema version 24; stop active agents and run openclaw doctor --fix to upgrade it to schema version 38 before using it.
```

After each image upgrade:

```bash
# Is the unit failed? The log tail names the cause.
systemctl --user status openclaw-gateway.service
# Migrate state and restart the Gateway.
openclaw doctor --fix --non-interactive
```

Doctor backs up the database beside it, migrates, and restarts the managed Gateway. For a system service, use `sudo systemctl status` on its unit, and run Doctor as the service account with its profile and `OPENCLAW_STATE_DIR` or `OPENCLAW_CONFIG_PATH`. If the unit does not restart, use `sudo systemctl restart`.

`bootc rollback` and `rpm-ostree rollback` do not roll back migrated state. Restore a verified backup with its matching release; see [Downgrade](/cli/update/repair-and-recovery#downgrade).

To be notified of a failed unit, add your own drop-in. `openclaw gateway install --force` never removes it:

```ini
# ~/.config/systemd/user/openclaw-gateway.service.d/10-on-failure.conf
[Unit]
OnFailure=openclaw-gateway-failed@%n.service
```

```ini
# ~/.config/systemd/user/openclaw-gateway-failed@.service
[Unit]
Description=Notify that %i failed

[Service]
Type=oneshot
ExecStart=/path/to/notify-script "%i failed"
```

Then run `systemctl --user daemon-reload`. For a system service, use the matching `/etc/systemd/system` paths and drop `--user`.

## Alternative: manual npm, pnpm, or bun

Prefer `openclaw update`, which coordinates the swap with the running Gateway. Use this procedure when a message sends you here, for example to get past an older installed updater once.

1. Create a [verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup).
2. Stop the Gateway, so it cannot load files mid-swap.
3. Install the target with the package manager that owns the installation.
4. Run `openclaw doctor --fix`.
5. If a message sent you here so that a newer CLI can run `openclaw update repair`, run it now, before the Gateway starts.
6. Refresh and start the service with `openclaw gateway install --force`.
7. Confirm with `openclaw gateway start` and `openclaw gateway status --deep`.

```bash
openclaw gateway stop
npm i -g openclaw@latest --allow-scripts=openclaw
openclaw doctor --fix
openclaw gateway install --force
openclaw gateway start
openclaw gateway status --deep
```

Run each command only after the previous one succeeds. Keep the same service account, package manager, prefix, profile, and state/config overrides. Replace `latest` with an exact version when a message names one. In a non-interactive shell, `openclaw gateway stop` requires `--force`. Stop and start a custom supervisor or foreground Gateway through its owner instead.

| Package manager                | Install command                                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------------------- |
| npm 12 or npm 11.16+           | `npm i -g openclaw@latest --allow-scripts=openclaw`                                                   |
| npm 11.15 and earlier          | `npm i -g openclaw@latest`                                                                            |
| npm, root-owned prefix (Linux) | `sudo /usr/bin/npm i -g openclaw@latest --allow-scripts=openclaw`, with the npm that owns that prefix |
| pnpm                           | `pnpm add -g --allow-build=openclaw openclaw@latest`                                                  |
| Bun                            | `bun add -g --trust openclaw@latest`                                                                  |

- **npm**: use the root-owned form when `openclaw update` fails with `EACCES`. For local tarballs on npm 12, the file name and every parent directory must be comma-free; see [Installer path requirements](/install/installer).
- **pnpm**: if OpenClaw shares a global install group with another package, `openclaw update` refuses. Update the original comma-separated group manually. It also refuses when the `pnpm` on `PATH` owns a different global root, or the install is orphaned; use the pnpm that owns the installation. OpenClaw 2026.7.1 installed by pnpm 11 needs the manual command once.
- **Bun on Windows**: `openclaw update` refuses. Use `bun add -g --trust openclaw@<resolved-target-version>`, then verify with `openclaw update status`.

If you started the Gateway before `openclaw update repair`, repair can refuse with `Handoff descendants remain alive or unverified`. Run `openclaw gateway stop`, `openclaw update repair`, then `openclaw gateway start`. See [`update repair`](/cli/update/repair-and-recovery#update-repair).

Check `openclaw update status` for unfinished plugin upgrades and their repair commands. For a deeper check:

```bash
openclaw --version
curl -fsS http://127.0.0.1:18789/readyz
openclaw plugins list --json
openclaw gateway status --deep --json
openclaw doctor --lint --json
```

If you replace the package while the Gateway runs, the Gateway detects it, finishes active work, and restarts through its service manager. A foreground Gateway exits and tells you to run `openclaw gateway run` again. With `--ignore-scripts`, a `.openclaw-lifecycle-pending` marker stays until the next `openclaw` command; restart the Gateway after it.

OpenClaw-managed npm updates ignore npm's `min-release-age` (and older `before`) quarantine for the selected release. If the install fails, the updater retries once with `--omit=optional`.

### Installed versions that need the manual procedure

A newer target cannot repair the updater that is already running. Install the target once with the procedure above:

| Installed version    | Symptom                                                                                                                                                                                                                       |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026.9.3, 2026.9.4   | `Installation recovery is unverified`, `Package rollback verification timed out`, or `retained package tree changed`                                                                                                          |
| 2026.9.7, 2026.9.8   | `Package publication recovery permissions are unsafe` at `package-swap`. Keep the `.openclaw.package-activation-<key>.control` receipt. Permission changes, `openclaw doctor --fix`, and `openclaw update repair` do not help |
| 2026.10.10–2026.11.2 | `spawnSync node ETIMEDOUT`, or `Could not determine whether backup files are SQLite databases` with `Invalid string length`                                                                                                   |

For `spawnSync node ETIMEDOUT` on 2026.10.10 through 2026.11.2, first try warming the file cache. Add any workspace directories outside the state directory:

```bash
find "${OPENCLAW_STATE_DIR:-$HOME/.openclaw}" -type f -exec head -c 16 {} + > /dev/null
openclaw update
```

Removing regenerable directories such as `node_modules` from workspaces also helps, and is the only option for `Invalid string length` besides the manual procedure. For its backup step, use `openclaw backup create --no-include-workspace --verify` and preserve workspaces separately. If that also times out, stop the Gateway and other writers and take a verified filesystem or volume snapshot of the state, config, credentials, agent, and workspace directories. Do not copy only the main file of a live SQLite database. Fixed in 2026.11.3 and 2026.11.5-beta.1.

### Package lifecycle and operator state

Installing a package does not migrate state or plugins. `openclaw update` runs Doctor for you; after a manual install, run `openclaw doctor --fix` before you restart the Gateway. Doctor also updates official npm plugins to match the installed release, and keeps non-default tags and newer pins. It does not change third-party plugins. If a plugin is unavailable, restore registry access and rerun it.

`OPENCLAW_DISABLE_BUNDLED_PLUGIN_POSTINSTALL=1` skips package postinstall cleanup only. Doctor migrations stay enabled.

<Warning>
Older packages, including `2026.8.1`, can migrate the state database during installation even with that variable set. Back up before upgrading. To try such a package safely, use a disposable environment with separate home, config, and state directories. A different npm prefix does not isolate state.
</Warning>

### Stuck on 2026.9.3

The 2026.9.3 updater has a fixed five-minute limit. Use the [manual procedure](#alternative-manual-npm-pnpm-or-bun) once.

If the installed release still prints **Fix each drifted plugin** after `openclaw doctor --fix` (2026.9.5 and earlier), run its printed `openclaw plugins update` commands before you start the Gateway.

### Advanced npm install topics

<AccordionGroup>
  <Accordion title="Read-only package tree">
    OpenClaw does not write to its global package directory at runtime, so root-owned locations such as `/usr/lib/node_modules/openclaw` work. Plugins install under the user config directory.

  </Accordion>
  <Accordion title="Hardened systemd units">
    Give OpenClaw write access to its config and state roots, so plugin installs, updates, and Doctor can save changes:

    ```ini
    ReadWritePaths=/var/lib/openclaw /home/openclaw/.openclaw /tmp
    ```

  </Accordion>
  <Accordion title="Disk-space preflight">
    | Check | When space is low |
    | --- | --- |
    | Package volume, before updates and plugin installs | Warns and continues |
    | Candidate database copies (all databases, plus the largest, plus 64 MiB) | Refuses if no location has room |
    | Pre-migration snapshot | Warns, skips it, and continues. **The previous version then cannot be restored after the migration** |
    | Migration on the database volume (largest database plus 64 MiB) | Refuses and names how much to free |

    A refusal lists the required and free bytes. An interactive update offers to remove old recovery copies ([details](/cli/update/how-updates-run)). `openclaw update status --json` lists database sizes. Builds and plugins can use more space later, so leave a margin.

    For candidate copies, free the named volume or set `TMPDIR`, for example `TMPDIR="$HOME/.cache" openclaw update`. `TMPDIR`, `TMP`, and `TEMP` from your shell override the service's values. Changing `TMPDIR` does not help the other checks:

    | Data | Location |
    | --- | --- |
    | Candidate copies, plugin captures, retained updater runtime | `TMPDIR` when set |
    | SQLite inspection snapshots | `XDG_CACHE_HOME`, then `TMPDIR` during updates |
    | Original-state captures | `<state-dir>.update-captures` |
    | Doctor migration backups | Beside the database |
    | Package candidates and rollback images | Beside the package-manager installation |
    | Installed plugins | npm and git roots in the state directory |
    | npm cache | npm's own location; move it with `npm_config_cache` |

    Do not delete recovery journals or captures to free space. After a failed update, run the reported command or `openclaw update repair`.

  </Accordion>
</AccordionGroup>
