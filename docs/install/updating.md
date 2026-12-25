---
summary: "Updating OpenClaw safely (global install or source), plus rollback strategy"
read_when:
  - Updating OpenClaw
  - Something breaks after an update
title: "Updating"
---

Update OpenClaw, check the result, and roll back if needed. Flags, status fields,
and reason codes are in the [`openclaw update`](/cli/update) reference. Failed
and stuck updates are covered in [Update recovery and rollback](/cli/update/repair-and-recovery).

## Before you update

- Follow the [preflight checklist](/cli/update/repair-and-recovery#before-you-upgrade).
- Before a significant update, [create a verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup).
  Automatic config copies and migration recovery originals are not a full-state
  backup.
- Preview the update with `openclaw update --dry-run`.

## Check local inference scripts

When upgrading from 2026.11.7 or earlier, audit scripts and cron jobs that use
`openclaw infer model run --local` or the `openclaw capability model run` alias.
From 2026.11.8, an explicit `--local` run exits with an error while a Gateway
owns the same state directory, before it calls a provider.

Remove `--local` and keep your other arguments, so the running Gateway handles
the request:

```bash
openclaw infer model run --prompt "ping" --json
```

With a Gateway running, the JSON envelope reports `transport: "gateway"`. With
no Gateway running, the command still runs locally. If you need the local path,
stop the Gateway through its service owner, wait for it to release the state
directory, then rerun with `--local`. Run local model commands that share a
state directory one at a time; concurrent local runs fail.

The refusal prevents a local process from refreshing shared OAuth credentials
while the Gateway keeps stale ones. See [Inference CLI behavior](/cli/infer#behavior).

## Update OpenClaw

<a id="recommended-openclaw-update" />

For Git checkouts and npm, pnpm, or Bun global installs, run:

```bash
openclaw update
openclaw update status
```

`openclaw update` detects the install type, prepares and checks the new release
beside the serving one while the old Gateway keeps serving, then starts a
rollback-protected trial. A configured local Gateway updates its own
installation; without one, the CLI prepares the release itself. The new
Gateway migrates state in place when it starts. If it fails to start, the
launcher restores the previous release. See [How an update runs](/cli/update/how-updates-run).

Switch channels or target a version:

```bash
openclaw update --channel beta
openclaw update --channel extended-stable
openclaw update --channel dev
openclaw update --tag <version>
openclaw update --dry-run
```

| Option                      | Behavior                                                                                                                                                                                                                            |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--channel beta`            | Selects the newer of the npm `beta` and `latest` dist-tags, and saves `update.channel`.                                                                                                                                             |
| `--tag beta`                | One-off package update pinned to the raw npm `beta` dist-tag. The saved channel does not change.                                                                                                                                    |
| `--channel extended-stable` | Package installs only, foreground only. Installs the exact version the verified `extended-stable` selector names. Missing or inconsistent registry data stops the update; it never falls back to `latest`. Does not accept `--tag`. |
| `--channel dev`             | Persistent GitHub `main` checkout for npm-owned package installs and existing Git checkouts. Package installs reject `--tag main`.                                                                                                  |
| `--tag <version>`           | Explicit target, including a downgrade (asks for confirmation).                                                                                                                                                                     |
| `--dry-run`                 | Previews planned actions without changing anything.                                                                                                                                                                                 |
| `--json`                    | Structured result.                                                                                                                                                                                                                  |
| `--no-restart`              | Prepares the release and leaves the running Gateway alone.                                                                                                                                                                          |
| `--timeout <seconds>`       | Overall update budget. Release checks share it.                                                                                                                                                                                     |

`openclaw update` has no `--verbose` flag (the installer does). Use
`--dry-run`, `--json`, or `openclaw update status --json` for diagnostics.

A saved `update.channel` stays the channel for future updates, automatic checks,
and update status. A direct `npm install -g openclaw@extended-stable --allow-scripts=openclaw`
does not change `update.channel` (omit `--allow-scripts=openclaw` on npm 11.15
and earlier). Plugins follow the installed core version where compatibility
requires it; see [Plugin sync details](/cli/update/how-updates-run#plugin-sync-details).
See [Release channels](/install/development-channels) for channel semantics.
`stable`, `beta`, and `--tag` lookups use `npm view`, so `.npmrc` registries,
scopes, and credentials (such as a mirror) apply; `extended-stable` reads the
public npm registry.

On the first switch to `--channel dev`, OpenClaw builds the current dev commit
and starts it as a trial. If that commit does not build, does not support
release updates, or cannot read the package's databases, the switch refuses with
the next command and the package stays installed.

### Prepared releases and restarts

- `--no-restart` prepares the release; the next Gateway start receives the same
  trial and rollback protection. Before another update can proceed, run
  `openclaw gateway restart`, or `openclaw gateway run` if you run the Gateway
  yourself. Waiting alone does not start a Gateway. Running
  `openclaw --container <name> gateway run` targets the container, so the host
  release stays pending.
- After conversion to the resident launcher, `npm i -g openclaw@<version>`
  replaces the npm package, not the running Gateway. Run `openclaw update`, or
  `openclaw gateway start` / `openclaw gateway restart`, to apply it through the
  same checks and trial. `openclaw update --dry-run` from that CLI previews it
  and explains when the global command will follow the managed release. The
  first conversion backs up the user service before switching it to the
  launcher. System-owned services keep their PATH forwarding entries; a
  forwarding entry follows the selected release through automatic rollback. On
  Linux, a [named profile](/install/updating/legacy-linux-profiles) that starts
  its own launcher leaves the shared package command unchanged.
  If the Gateway is already running, `gateway start` leaves it running and reports
  both versions; run `openclaw gateway restart` to apply the prepared release.
- An older npm package does not downgrade a newer managed Gateway. Use
  `openclaw update --tag <version>` for an explicit downgrade.
- If the CLI's time limit ends while the Gateway is switching releases, the
  update continues. Run `openclaw update status`; do not start another update.
  With `--json`, a pending activation reports `status: "running"` and
  `phase: "activating"`. Exit code 0 alone does not prove the update finished.
- If the connection closes before the Gateway acknowledges an update request,
  the CLI does not start another update. Run `openclaw update status`.

`openclaw update status` shows the invoking CLI, selected release, pending
trial, and observed Gateway separately. Saved results are history, not a current
health check. See [`update status`](/cli/update#update-status).

Plugin maintenance failures are warnings, not failed core updates. The summary
names the failed step and its recovery command, for example
`openclaw plugins update <id>` or `openclaw doctor --fix`. A plugin that cannot
load stays off for that boot; `openclaw status` shows it under
**Plugins not loaded**. Local copies selected through `plugins.load.paths` stay
operator-managed and record a `plugin-operator-managed` warning. Explicit
`config unset plugins.entries.<id>` removes a plugin entry with the normal
config backup, but does not settle its pending data migration. Official runtime
versions known to be incompatible, such as Codex before 2026.9.7, are reported
as unavailable; run `openclaw update repair` or `openclaw plugins update codex`,
then restart the Gateway.

Before its checks, the new release compares its bundled dependencies with
`dist/bundled-content-inventory.json` and restores changed files from
`dist/bundled-content-repair.v1.zst` in the staged package. If restoration
fails, the update is refused and the current version keeps running. When the
target Doctor has the node-launcher repair, it replaces a legacy
`dist/index.js node run` service command for a stopped node of the same
installation; running nodes, external supervisors, and wrappers such as
`/usr/bin/env` keep their definition with repair guidance.

### Installs that update elsewhere

| Installation                                                          | How to update                                                                                                                                                                                               |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS app (`owner: "macos-app"`)                                      | Use the app updater (bundled Gateway + runtime), or [switch to npm](/platforms/mac/switch-to-npm).                                                                                                          |
| Official container image (`owner: "container-image"`)                 | Pull the new image and recreate the container. See [Upgrading container images](/install/docker#upgrading-container-images).                                                                                |
| Docker, Podman, Kubernetes                                            | Replace the image; the entrypoint starts the Gateway and boot migrates supported state in place.                                                                                                            |
| [Standalone builds](/install/standalone#update-the-complete-artifact) | Update the owning desktop app, or replace the complete executable and runtime directory. Mixing artifacts from different builds is unsupported.                                                             |
| Distro packages, bootc, rpm-ostree                                    | See [System-package and image-based installs](/install/updating/update-methods#system-package-and-image-based-installs). The first start of a new build applies supported config and automation migrations. |
| Linux system service under another account                            | See [below](#linux-system-service-run-by-another-account).                                                                                                                                                  |

App-owned packages declare their owner in `openclaw-install-owner.json` at the
package root. `openclaw update`, `openclaw update repair`, and Gateway update
requests return the marker's update hint without changing the package. A missing
or invalid marker keeps normal behavior, with a warning for an invalid marker.
An npm, pnpm, Bun, or Git install that you set up inside a container,
devcontainer, or LXC host has no marker and updates normally.

For other update methods (installer, manual npm/pnpm/bun, switching between npm
and Git), see [Other update methods](/install/updating/update-methods).

<a id="host-prerequisites" />

## Common refusals

Refusals happen before anything changes unless noted. Each names what to fix.

| Situation                                                                                                                            | What to do                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node too old, Git or npm missing, or less than 1.4 GB free on the installation filesystem                                            | Install or free what the refusal names. npm must be next to the Node.js executable the updater uses, or on the updater's `PATH`. That is normally the Gateway service's, but your shell's when the update runs in the terminal, such as with `--no-restart` or `--tag`.               |
| macOS: `/usr/bin/git` with no active developer directory                                                                             | Run `xcode-select --install`, or select an installed Xcode, then retry.                                                                                                                                                                                                               |
| `preflight-node-runtime-incompatible`                                                                                                | The target needs a newer Node than the Gateway service uses. The refusal names the service, updater, and `PATH` runtimes. Upgrade the service's Node. Changing only the shell's Node does not change the service.                                                                     |
| A node host service on the same state directory holds `state/openclaw.sqlite`                                                        | Run `openclaw node stop`, rerun `openclaw update`, then `openclaw node start`. Older updaters fail with `database is locked`: run `openclaw node stop`, `openclaw update repair`, then `openclaw node start`.                                                                         |
| An older Mac app's node worker is named during candidate admission                                                                   | Quit OpenClaw.app, rerun `openclaw update`, and reopen the app.                                                                                                                                                                                                                       |
| `database-migration-owner-live`: a foreground Gateway the update cannot stop owns state that needs migration                         | Stop that Gateway with Ctrl+C, rerun `openclaw update`, then restart it. The old Gateway keeps serving until then.                                                                                                                                                                    |
| Linux: masked unit (`masked` or `masked-runtime`), `RefuseManualStart=yes`, or a disabled, inactive unit with no start path          | Unmask with `systemctl --user unmask openclaw-gateway.service`, then retry. Use the unit and scope that `openclaw gateway status --deep` reports. See [Linux maintenance holds](/cli/gateway/service#linux-maintenance-holds).                                                        |
| Linux: the unit's `ExecStart` points directly to an installed release instead of the resident launcher                               | Restore the launcher path shown in the error in the unit or its `ExecStart` drop-in, reload the same systemd manager, then retry.                                                                                                                                                     |
| `service-membership-unverified`, `inside-gateway-service`, or `inside-gateway-process-tree`                                          | Run the update from an external terminal under the installation's owning account, or use `update.run`, `/update`, or the Control UI. When native facts cannot be read: `openclaw gateway stop && openclaw update --yes && openclaw gateway start`. Repeat any `--channel` or `--tag`. |
| `global-install-permission-denied`                                                                                                   | The npm directory is not writable. The refusal names the directory, owner, and next action. See [Node and global install permissions](/cli/update/repair-and-recovery#node-and-global-install-permissions).                                                                           |
| `launcher-node-unavailable`                                                                                                          | Restart the Gateway with a supported Node.js installation. If the update was already prepared, for example with `--tag`, the restart finishes it. Otherwise, retry the update.                                                                                                        |
| `restart-unavailable`                                                                                                                | See [Update never finishes or rolls back](#startup-tuning-blocks-updates).                                                                                                                                                                                                            |
| `plugins.load.paths: plugin path not found` (updaters before 2026.7.2-beta.5, including 2026.6.34–2026.6.35 and 2026.7.33–2026.7.35) | Restore the custom plugin directory or remove its configured path, then update. `openclaw doctor --fix` repairs recognized bundled-path aliases.                                                                                                                                      |
| `managed-service-stop-failed` from the Control UI                                                                                    | Update once from an external terminal using the same installation owner, then retry the Control UI update.                                                                                                                                                                            |

If the service manager is unavailable (including Linux hosts without systemd),
the update continues with a warning, leaves unverified service definitions
unchanged, and skips the automatic restart. If an update rolls back and leaves
your terminal Gateway stopped, retry the update before starting it again.

If a service override keeps the Gateway on a different installation, only that
installation is updated. Use the Gateway's CLI, or update your shell CLI to the
same version. To change a systemd `ExecStart` override:

1. Run `openclaw gateway status --deep` to find the service.
2. Inspect it with `systemctl --user cat openclaw-gateway.service`.
3. Update or remove the launcher override, keeping unrelated settings.
4. Run `systemctl --user daemon-reload`. If needed, reinstall from the CLI you
   want the Gateway to use, then check with `openclaw gateway status --deep`.

For system services, omit `--user`; for profiles, use the reported unit name.

A bare `npm install -g openclaw@<version>` uses the global prefix of the Node/npm
selected by your shell, so switching Node versions can install a second
OpenClaw that the service does not use. Check `openclaw status`,
`openclaw doctor`, or `openclaw gateway status` for both install roots, then run
`openclaw update` or use the CLI from the service's install root. Gateway
startup warns when the `openclaw` on its own `PATH` reports a different version.

<a id="startup-tuning-blocks-updates" />

### Update never finishes or rolls back after 20 minutes

`OPENCLAW_NO_RESPAWN=1` can restart the old Gateway in the same process instead
of starting the prepared release, and an inherited `NODE_COMPILE_CACHE` can make
the new Gateway lose the launcher's readiness connection. Current builds refuse
such an update before downloading and record `restart-unavailable`. A healthy
Gateway alone does not mean the update completed. After two rollbacks of the same
version, automatic updates stop trying it; a newer version or `openclaw update`
tries again.

Remove both variables from the Gateway service environment, including drop-ins.
For the usual systemd user service, run
`systemctl --user edit openclaw-gateway.service` and add:

```ini
[Service]
UnsetEnvironment=NODE_COMPILE_CACHE OPENCLAW_NO_RESPAWN
```

Then run:

```bash
systemctl --user unset-environment NODE_COMPILE_CACHE OPENCLAW_NO_RESPAWN
systemctl --user daemon-reload
systemctl --user restart openclaw-gateway.service
```

Use your actual unit name and scope. Retry the same `openclaw update` command,
including any `--tag` or `--channel`. No reinstall is needed.

## Linux system service run by another account

A common Linux layout has a root-owned global npm package and a systemd system
unit whose `User=` is a service account, with state in that account's `HOME` or
in the unit's `OPENCLAW_STATE_DIR`. Run the update as root:

```bash
sudo openclaw update --yes
```

When the installed unit can be identified as running this package under another
account, root replaces only the package and restarts that unit. This path does
not open OpenClaw databases, run Doctor, create a state snapshot, record an
update run, or change the saved update channel. The service's own boot, running
as `User=`, migrates its state and converges plugins. Run plugin maintenance and
Doctor as the service account with the unit's selectors, never as root.
Non-root cross-account updates are refused.

- Before replacing the package, the CLI runs the unit's runtime `--version`
  through `runuser` as the service account. `runuser` from util-linux must be
  installed. An incompatible runtime refuses before replacement.
- An already-current package skips the restart only when the unit is active and
  its main process started after the package last changed.
- After a restart, the CLI waits up to 20 minutes for the Gateway to answer
  [`/startupz`](/gateway/health#http-checks). If the new package exits,
  crash-loops, or never starts, the CLI restores the previous package and
  restarts the unit on it. Package rollback does not undo state the new version
  already migrated; if the previous version cannot start, restore your backup.
- With `--no-restart`, only the package is replaced; restart and check the unit
  yourself.
- Automatic core updates do not start when the service account cannot write the
  package. Run `openclaw update status` as the service account to see the reason
  and the root command.

```bash
sudo systemctl status openclaw-gateway.service
sudo journalctl -u openclaw-gateway.service
```

If a wrapper script replaces the unit's `ExecStart`, a root update refuses and
prints the stop, install, reset-failed, and start commands for that unit. If the
wrapper only loads secrets or environment values, keep a direct Node/OpenClaw
`ExecStart` and put those values in an operator-owned `EnvironmentFile=` drop-in.
`LoadCredential=` works only where your secret configuration reads the credential
file.

Before a significant update, create a verified backup as the service account
with its existing selectors.

### Operator-owned update timer

OpenClaw does not install this timer. An administrator can create a root-owned
oneshot and timer that run the package-only command on a chosen channel. Use
absolute, root-owned paths for Node and `openclaw.mjs`, and make sure their
parent directories and the package manager on `PATH` are not writable by the
service account.

`/etc/systemd/system/openclaw-update.service`, owned by root:

```ini
[Unit]
Description=Update the OpenClaw package

[Service]
Type=oneshot
User=root
WorkingDirectory=/
Environment=HOME=/root
Environment=PATH=/usr/sbin:/usr/bin:/sbin:/bin
ExecStart=/usr/bin/node /usr/lib/node_modules/openclaw/openclaw.mjs update --yes --tag beta
```

Do not copy `EnvironmentFile=`, state, config, or profile selectors from the
Gateway unit. Keep root's home and selected state free of service-account-writable
`.env` files, npm configuration, and loader hooks.

`/etc/systemd/system/openclaw-update.timer`, owned by root:

```ini
[Unit]
Description=Check for OpenClaw package updates

[Timer]
OnCalendar=hourly
Persistent=true
Unit=openclaw-update.service

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now openclaw-update.timer
sudo systemctl list-timers openclaw-update.timer
sudo journalctl -u openclaw-update.service
```

A release that does not start is rolled back to the previous package, but state
it already migrated stays migrated.

### Older installed updaters

If an updater (2026.11.11 and earlier) refuses this layout, do not repeat the
command. It can leave an empty `/root/.openclaw` folder that is safe to delete.
Replace the package manually:

1. If that run selected the service's state, give root-owned files back to the
   service account:

   ```bash
   sudo find /var/lib/openclaw/.openclaw -xdev -user 0 -exec chown openclaw {} +
   ```

2. Create a verified backup as the service account:

   ```bash
   sudo -u openclaw env HOME=/var/lib/openclaw OPENCLAW_STATE_DIR=/var/lib/openclaw/.openclaw \
     openclaw backup create --verify --output /var/lib/openclaw
   ```

3. Stop the service, replace the package, then start and inspect the unit
   (omit `--allow-scripts=openclaw` on npm 11.15 and earlier):

   ```bash
   sudo systemctl stop openclaw-gateway.service &&
     sudo npm install -g --prefix /usr/local openclaw@latest --allow-scripts=openclaw &&
     (sudo systemctl reset-failed openclaw-gateway.service || true) &&
     sudo systemctl start openclaw-gateway.service
   sudo systemctl status openclaw-gateway.service
   sudo journalctl -u openclaw-gateway.service
   ```

Under npm 12, `--allow-scripts=openclaw` is required: without it, npm exits 0
but leaves the install incomplete. `reset-failed` clears a `start-limit-hit`
state from an earlier failed update. If the install is interrupted, run the same
commands again. Substitute your account, paths, package manager, prefix, target,
and unit name. For pnpm and Bun, preserve both the global project and the
configured bin directory.

Gateway startup migrates the selected state, so no separate Doctor run is
needed. Do not run `openclaw doctor` or `openclaw update repair` as root against
the service's state.

## Local packaged-code overrides

On the first forward switch from a global package to dev, pass
`--reapply-local-overrides` to save trusted local `dist` edits in a recovery
bundle and replay them on the built Git worktree before it is checked and
selected. If an edit conflicts with the build, no edits are replayed; the update
reports the bundle and leaves your package intact. A package without a content
inventory can be saved, but its edits cannot be replayed.

Other prepared-release updates refuse the flag. Save your edits outside the
installation, update without the flag, then reapply them by hand. Keep the saved
edits until you have verified the updated Gateway: automatic rollback restores
the previous release, not manual edits. See [Local packaged overrides](/cli/update/how-updates-run#local-packaged-overrides).

## Upgrading very old versions

Current Doctor migrates pre-July cron jobs, Voice Wake settings, conversation
bindings, and OAuth credentials directly. It archives obsolete delivery queues,
plugin indexes, sandbox registries, and runtime notifications, preserving the
original bytes. Run `openclaw doctor --fix`; these JSON formats do not need an
intermediate release. See [Doctor state migrations](/cli/doctor/state-migrations).

For other retired formats and config keys on installations older than July 2026,
upgrade to **`2026.9.5` first**, run its Doctor migrations, then upgrade to
`latest`. The bridge release imports the old `tasks/runs.sqlite`,
`flows/registry.sqlite`, and `plugin-state/state.sqlite` databases and pre-June
plugin JSON state (Telegram, iMessage, Active Memory, Nostr, and Microsoft
Teams), repairs retired agent and channel config keys, and includes the old
runtime aliases. Current releases leave those files untouched. If you already
installed the latest version, Doctor stops before rewriting config that still
contains retired keys and directs you to the bridge.

The retired same-file memory index (`meta`, `files`, and `chunks`) is refused
before current tables are created. Preserve the original state and config, then
use **`2026.9.7`** to migrate a compatible copy of that index.

If a newer release has already upgraded your SQLite databases, use a compatible
pre-update backup for the bridge, and follow
[downgrade recovery](/reference/database-schemas/integrity-and-recovery#downgrade-recovery)
first. Back up the state and use a [supported Node version](/install/node)
(Node 24.16.0+ on 24.x, or 26.1.0+; 24.24.0+/26.15.1+ strongly recommended). Keep
the same account, prefix, profile, and state/config paths throughout.

For an npm install with an OpenClaw-managed Gateway service:

```bash
openclaw gateway stop &&
  npm install -g openclaw@2026.9.5 --allow-scripts=openclaw &&
  openclaw --version &&
  openclaw doctor --fix
```

Confirm the version is `2026.9.5` and that Doctor imported the task, flow,
plugin, and channel state you need. Doctor imports channel state only for
enabled channels and accounts; temporarily enable them while the Gateway is
stopped if needed, rerun Doctor, then restore their settings. Install affected
plugins before running their migrations. Then install the current release with
the [manual update procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun).

Omit `--allow-scripts=openclaw` on npm 11.15 and earlier. For pnpm, use
`pnpm add -g --allow-build=openclaw openclaw@2026.9.5`; for Bun,
`bun add -g --trust openclaw@2026.9.5`. Keep any `--profile` selector on every
command. For a custom service or foreground Gateway, stop and start it through
its actual owner.

### Updating from 2026.9.2 across a schema bump

Updates driven by 2026.9.2 can cross a shared-state schema bump. The target
applies the migration but defers publishing the new schema version until every
affected update run has been finished for at least five minutes, so the old
updater can finish its report. Doctor explains the deferral. See
[Database schemas](/reference/database-schemas#schema-bumps-and-older-updaters).

Missing state metadata or unverified backup coverage can still produce
`update-schema-bump-unfenced` with recovery instructions:

- Before package commit, let the failed update finish restoring the previous
  package. 2026.9.2 leaves the Gateway service stopped after a failed
  post-install verification.
- After package commit, finish `openclaw doctor --fix` with the installed
  compatible build, then run `openclaw gateway start`. Package rollback cannot
  undo migrated state.
- If the compatible package still needs installing, follow the
  [manual update procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
  from a shell outside the Gateway, using the exact target version from the
  refusal instead of `latest`.

For a Git checkout, a Doctor refusal before state writes prints source recovery
commands when the reflog identifies the previous commit. Wait for the updater to
exit, then follow the printed checkout, `pnpm install`, `pnpm build`, and
service-start guidance. A refusal after state repairs keeps the migration
owner's instructions: restoring source alone does not restore state.

### Upgrading after a legacy Linux Gateway crash

A namespace-less Linux Gateway lock needs explicit recovery. Doctor may report
that it cannot verify Gateway ownership. Follow the
[explicit recovery guidance](/gateway/gateway-lock#recovering-an-older-legacy-record)
from a current OpenClaw CLI with the same state and profile, then retry. Do not
remove the record while any container or host process might still use that state.

### Retired tenant-container management

The experimental `openclaw fleet` command has been removed. Updating the host
CLI leaves existing tenant containers, networks, mounted data, and registry
records untouched and does not update their images. Back up each tenant and
record its container identity, runtime, image, ports, mounts, resource limits,
and environment; protect that record as credentials. Manage tenants with your
Docker or Podman tooling. See [container image updates](/install/docker#upgrading-container-images),
[backups](/install/backups), and the [downgrade limitation](/cli/update/repair-and-recovery#downgrade).

### Known issues with older installed updaters

The installed updater runs first, so a newer release cannot fix its first hop.
More cases are in [Older installed updaters](/cli/update#older-installed-updaters).

| Version                                    | Symptom                                                                                                                             | Fix                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 2026.11.4–2026.11.9 (pnpm)                 | Gateway left stopped with `service-revalidation-failed`, or `openclaw` points into a missing `.openclaw-update-native-*` directory. | Run `openclaw gateway install --force`, then `openclaw gateway restart` (`gateway restart` alone fails). The new package's Doctor repairs the launcher on macOS and Linux. On Windows, or if no new code has run yet, first reinstall the same version with `pnpm add -g --allow-build=openclaw openclaw@<installed-version>`. |
| 2026.11.5, 2026.11.6 Gateway               | Shutdown after an in-place replacement (for example `--no-restart`) can fail without recording sessions to resume.                  | Start the updated Gateway through its service owner.                                                                                                                                                                                                                                                                           |
| 2026.10.7                                  | `preflight-node-runtime-incompatible` before staging.                                                                               | Use the [manual package-manager update](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun) once.                                                                                                                                                                                                             |
| 2026.10.4                                  | `candidate-snapshot-failed` with `SQLite worker queue capacity reached`.                                                            | Keep a verified backup and use the manual package-manager procedure.                                                                                                                                                                                                                                                           |
| Older running Gateways, including 2026.9.6 | `ERR_MODULE_NOT_FOUND` at first shutdown after package replacement, or `retained npm generation cleanup failed`.                    | Start the updated Gateway through its service owner.                                                                                                                                                                                                                                                                           |
| 2026.9.4                                   | `managed-service-preflight` before the target runs.                                                                                 | Use the manual package-manager procedure. `--no-restart` does not help.                                                                                                                                                                                                                                                        |
| 2026.9.4 (macOS)                           | `update.run` or `/update` fails with "This command is running inside the gateway process tree."                                     | Run `openclaw update` once from an independent Terminal with the same account and state.                                                                                                                                                                                                                                       |
| 2026.9.4 (FreeBSD)                         | `managed handoff process start identity is unavailable`.                                                                            | Update pkg or Ports installs through pkg or Ports. For npm installs, use the manual procedure from a separate shell with a release whose notes include the FreeBSD fixes. Check the [FreeBSD model-runtime limitation](/install/installer#install-clish).                                                                      |
| Older pnpm updaters                        | `IO error: not a terminal`.                                                                                                         | Use the manual procedure with `pnpm add -g --allow-build=openclaw openclaw@VERSION </dev/null`.                                                                                                                                                                                                                                |

For every manual hop, back up first, keep the same account, prefix, and
state/config paths, stop and start the Gateway through its actual owner, and run
Doctor after replacing the package.

## Update from chat or the Control UI

<a id="check-for-updates-in-settings" />

For self-managed npm installs on Stable or Beta, **Settings → Updates → Check
for updates** checks the npm registry even when background checks are off. It
does not install anything, restart the Gateway, or change an update hold. In
the Control UI, the **Update available** card in **Notifications** checks the
latest Dev Git target; opening it does not start an update. Update confirmation
belongs to the Gateway and profile that opened it. Once an update starts, its
progress report survives the Gateway restart.

### From chat

Ask the agent to update OpenClaw, or send `/update` from a connected chat. On
standard installations, the agent uses the `gateway` tool's `update.run` action.
For a Gateway served directly from a Git checkout, the agent can use the host's
documented in-place procedure only when the host authorizes maintenance for that
caller; otherwise it needs an explicitly requested exact revision. If the agent
cannot identify the serving installation or an authorized procedure, it reports
the blocker. A request to update does not authorize switching install methods.

`/update` works without a functioning model. The tool's `update.run`, the slash
command, and the Control UI use the same update handler and authorization
checks. The `gateway` tool also exposes `restart` (can be deferred until active
work settles) and `update.cleanup`, which permanently removes eligible rollback
copies on explicit request; `dryRun: true` previews.

The sender must be in [`commands.ownerAllowFrom`](/tools/slash-commands#configuration)
or have a [verified channel link to a current Gateway administrator](/concepts/user-model#channel-identity-links).
Chat updates and restarts require `commands.restart` (enabled by default).
Operator-created scheduled automations can call `update.run`; jobs created by
external chat users and webhook turns cannot. Chat updates use the installation's
configured update channel and install method.

Chats that request an update can receive notices: an acknowledgement,
`⏳ Preparing to restart OpenClaw… The update is not complete yet.`,
`🔁 Checking that OpenClaw is ready…`, and the final report. Managed systemd or
launchd updates can stop the Gateway before an intermediate notice is delivered.
Notices go only to the requesting conversation, to destinations in
`commands.ownerAllowFrom`, or to a linked administrator's direct conversation,
and honor the account's `actions.sendMessage` policy. Updates started from
Settings or a terminal do not post to chat.

Chat, CLI, Control UI, and automatic updates share a durable run ID. Run
`openclaw update status` on the Gateway host to read the latest report. See
[Run history and reports](/cli/update#run-history-and-reports) and
[Automatic updates](/install/updating/automatic-updates).

## After updating

Successful managed `openclaw update` runs already restart and verify the Gateway.
Use these steps after a manual install or when checking a reported problem.

<Steps>

### Run doctor

```bash
openclaw doctor
```

Migrates config, audits DM policies, and checks Gateway health. It also checks
that active official plugins match the package the service will load after
restart. Resolve any plugin restart-readiness warning before continuing. See
[Doctor](/gateway/doctor). For a systemd system unit, stop the unit as its owner
(`sudo systemctl stop <unit>`) and run Doctor as the state-owning account.

If you use the unpacked Chrome extension, also run
`openclaw browser doctor --browser-profile chrome`. For a version-mismatch
warning, reload the extension from `chrome://extensions`.

### Restart the gateway

```bash
openclaw gateway restart
```

### Verify

```bash
openclaw health
openclaw update status
openclaw gateway status --deep
```

</Steps>

### Background exec notifications after an update

Background-command completions can trigger follow-up turns even when recurring
automations are disabled. To avoid these extra model calls, set
`tools.exec.notifyOnExit: false` and check per-agent overrides at
`agents.entries.<id>.tools.exec.notifyOnExit`. Use `process poll` to collect
results. See [Background exec notifications](/gateway/background-process#disable-automatic-completion-turns).

## Stale update history

If update status stays in progress while the Gateway is healthy, confirm no
update is still running, then run on the updated installation:

```bash
openclaw update repair
openclaw update status
```

Repair clears an inactive row after checking that the running Gateway matches
the installed version. Untouched legacy rows older than 24 hours expire on their
own as `legacy-driver-expired`. If `openclaw update` reports that another update
executor owns the installation (cancelled custody), `openclaw update repair`
settles it once the old updater has exited, or exits with code 2 and names the
blocker. 2026.9.2 does not block a new update on an old running row: upgrade,
then run `openclaw update repair`. See [`update repair`](/cli/update/repair-and-recovery#update-repair).

## Retire update recovery data

Once you have verified the update and your conversations, ask the agent to clean
up recovery copies (`update.cleanup`, no Gateway stop needed), or preview from a
terminal:

```bash
openclaw update cleanup --dry-run
```

To apply, stop the Gateway and database readers, then run
`openclaw update cleanup`. Confirmation defaults to **No**; automation must pass
`--yes`, including with `--json`. Cleanup permanently gives up rollback to
eligible originals and is not a substitute for a
[pre-update backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup).
See [`update cleanup`](/cli/update/repair-and-recovery#update-cleanup).

<a id="rollback" />
<a id="roll-back-a-package-install" />
<a id="roll-back-a-source-checkout" />
<a id="downgrading-across-the-session-sqlite-migration" />
<a id="restore-state-only-when-necessary" />
<a id="verify-the-rollback" />

## Roll back

A failed trial rolls back automatically. To go back on purpose to a version that
can read the current state:

```bash
openclaw update --tag <known-good-version> --dry-run
openclaw update --tag <known-good-version>
```

Downgrading does not reverse config or database migrations. If the older release
cannot read the current state, restore a verified pre-update backup with its
matching release. See [Downgrade](/cli/update/repair-and-recovery#downgrade) and
[Automatic schema-neutral rollback](/cli/update/repair-and-recovery#automatic-schema-neutral-rollback).

## Detailed topics

<CardGroup cols={3}>
  <Card title="Other update methods" href="/install/updating/update-methods" icon="shuffle">
    Switching between npm and git installs, source servers, the installer, and manual package managers.
  </Card>
  <Card title="Automatic updates" href="/install/updating/automatic-updates" icon="clock">
    The auto-updater, per-channel behavior, and update campaigns.
  </Card>
  <Card title="Rollback and recovery" href="/cli/update/repair-and-recovery" icon="rotate-left">
    Downgrades, automatic rollback, pre-update backups, and triage.
  </Card>
</CardGroup>

- <a id="switch-between-npm-and-git-installs" />[Switch between npm and git installs](/install/updating/update-methods#switch-between-npm-and-git-installs)
- <a id="source-checkout-servers-(reference-script)" /><a id="source-checkout-servers-reference-script" />[Source-checkout servers (reference script)](/install/updating/update-methods#source-checkout-servers-reference-script)
- <a id="alternative%3A-re-run-the-installer" /><a id="alternative-re-run-the-installer" />[Alternative: re-run the installer](/install/updating/update-methods#alternative-re-run-the-installer)
- <a id="alternative%3A-manual-npm%2C-pnpm%2C-or-bun" /><a id="alternative-manual-npm-pnpm-or-bun" />[Alternative: manual npm, pnpm, or bun](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
  - <a id="package-lifecycle-and-operator-state" />[Package lifecycle and operator state](/install/updating/update-methods#package-lifecycle-and-operator-state)
  - <a id="advanced-npm-install-topics" />[Advanced npm install topics](/install/updating/update-methods#advanced-npm-install-topics)
    - <a id="read-only-package-tree" />[Read-only package tree](/install/updating/update-methods#read-only-package-tree)
    - <a id="hardened-systemd-units" />[Hardened systemd units](/install/updating/update-methods#hardened-systemd-units)
    - <a id="disk-space-preflight" />[Disk-space preflight](/install/updating/update-methods#disk-space-preflight)
- <a id="auto-updater" />[Auto-updater](/install/updating/automatic-updates#auto-updater)
  - <a id="update-campaigns" />[Update campaigns](/install/updating/automatic-updates#update-campaigns)
- <a id="downgrade" />[Downgrade](/cli/update/repair-and-recovery#downgrade)
  - <a id="automatic-checkpoint-recovery" />[Full-state recovery requires a backup](/cli/update/repair-and-recovery#automatic-checkpoint-recovery)
  - <a id="automatic-schema-neutral-rollback" />[Automatic schema-neutral rollback](/cli/update/repair-and-recovery#automatic-schema-neutral-rollback)
  - <a id="before-updating%3A-create-a-verified-backup" /><a id="before-updating-create-a-verified-backup" />[Before updating: create a verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup)
- <a id="if-you-are-stuck" />[If you are stuck](/cli/update/repair-and-recovery#if-you-are-stuck)
  - <a id="unattended-repair-on-your-own-inference" />[Unattended repair on your own inference](/cli/update/repair-and-recovery#unattended-repair-on-your-own-inference)
- <a id="package-publication-recovery" />[Package-publication recovery](/cli/update/repair-and-recovery#package-publication-recovery)
  - <a id="unfinished-publication-and-rollback" />[Unfinished publication and rollback](/cli/update/repair-and-recovery#unfinished-publication-and-rollback)
  - <a id="recover-an-unfinished-publication-after-a-remount" />[Recover an unfinished publication after a remount](/cli/update/repair-and-recovery#recover-an-unfinished-publication-after-a-remount)
  - <a id="recover-a-completed-receipt-with-an-older-updater" />[Recover a completed receipt with an older updater](/cli/update/repair-and-recovery#recover-a-completed-receipt-with-an-older-updater)
  - <a id="npm-plugin-rollback" />[npm plugin rollback](/cli/update/repair-and-recovery#npm-plugin-rollback)
- <a id="dev-checkouts-built-between-2026-11-17-and-2026-11-19" />[Dev checkouts built between 2026-11-17 and 2026-11-19](/cli/update/repair-and-recovery#dev-checkouts-built-between-2026-11-17-and-2026-11-19)
- <a id="inspect-freebsd-service-discovery" />[Inspect FreeBSD service discovery](/cli/update/repair-and-recovery#inspect-freebsd-service-discovery)
- <a id="update-implementation-contract" />[Update implementation contract](https://github.com/openclaw/openclaw/blob/main/src/update/AGENTS.md#update-implementation-contract) (for contributors)

## Related

- [Install overview](/install): all installation methods.
- [Doctor](/gateway/doctor): health checks after updates.
- [Migrating](/install/migrating): major version migration guides.
