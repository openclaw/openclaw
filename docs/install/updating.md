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
  Automatic config copies are not a full backup.
- Preview the update with `openclaw update --dry-run`.

## Check local inference scripts

When upgrading from 2026.11.7 or earlier, check scripts and cron jobs that use
`openclaw infer model run --local` or the `openclaw capability model run` alias.
From 2026.11.8, `--local` exits with an error while a Gateway uses the same state
directory.

Remove `--local` and keep your other arguments, so the running Gateway handles
the request:

```bash
openclaw infer model run --prompt "ping" --json
```

With no Gateway running, this command still runs locally. If you need `--local`,
stop the Gateway first. Run local model commands that share a state directory one
at a time; concurrent local runs fail. See [Inference CLI behavior](/cli/infer#behavior).

## Update OpenClaw

<a id="recommended-openclaw-update" />

For Git checkouts and npm, pnpm, or Bun global installs, run:

```bash
openclaw update
openclaw update status
```

`openclaw update` detects the install type and prepares the new release while the
old Gateway keeps serving. Then it restarts the Gateway, which migrates state when
it starts. If the new Gateway fails to start, the previous release is restored. See
[How an update runs](/cli/update/how-updates-run).

Switch channels or target a version:

```bash
openclaw update --channel beta
openclaw update --channel extended-stable
openclaw update --channel dev
openclaw update --tag <version>
openclaw update --dry-run
```

| Option                      | Behavior                                                                                                                           |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `--channel beta`            | Installs the newer of npm `beta` and `latest`, and saves `update.channel`.                                                         |
| `--tag beta`                | One-off update to the npm `beta` tag. The saved channel does not change.                                                           |
| `--channel extended-stable` | Package installs only. Never falls back to `latest`. Does not accept `--tag`.                                                      |
| `--channel dev`             | Persistent GitHub `main` checkout for npm-owned package installs and existing Git checkouts. Package installs reject `--tag main`. |
| `--tag <version>`           | Explicit target, including a downgrade (asks for confirmation).                                                                    |
| `--dry-run`                 | Previews planned actions without changing anything.                                                                                |
| `--json`                    | Structured result.                                                                                                                 |
| `--no-restart`              | Prepares the release and leaves the running Gateway alone.                                                                         |
| `--timeout <seconds>`       | Overall update budget. Release checks share it.                                                                                    |

`openclaw update` has no `--verbose` flag (the installer does). Use
`--dry-run`, `--json`, or `openclaw update status --json` for diagnostics.

A saved `update.channel` applies to future updates and automatic checks. A direct
`npm install -g` does not change it. See [Release channels](/install/development-channels).
Lookups for `stable`, `beta`, and `--tag` use your `.npmrc`, including mirrors.
`extended-stable` always reads the public npm registry.

The first switch to `--channel dev` builds and starts the current dev commit. If that
commit does not build or cannot read your databases, the package stays installed and
the command prints the next step.

### Prepared releases and restarts

- After `--no-restart`, run `openclaw gateway restart` to apply the release, or
  `openclaw gateway run` if you run the Gateway yourself. You cannot start another
  update until then.
- `npm i -g openclaw@<version>` replaces the npm package, not the running Gateway.
  Run `openclaw update` or `openclaw gateway restart` to apply it.
- On Linux, a [named profile that starts its own launcher](/install/updating/legacy-linux-profiles)
  leaves the shared `openclaw` command unchanged.
- An older npm package does not downgrade a newer Gateway. Use
  `openclaw update --tag <version>`.
- If the CLI times out or loses its connection, the update can still be running. Run
  `openclaw update status`; do not start another update. With `--json`, a pending
  update reports `status: "running"` and `phase: "activating"`, so exit code 0 alone
  does not prove it finished.

`openclaw update status` shows the CLI version, the selected release, and the running
Gateway separately. See [`update status`](/cli/update#update-status).

Plugin problems are warnings, not failed updates. The summary names the recovery
command, for example `openclaw plugins update <id>` or `openclaw doctor --fix`. A
plugin that cannot load stays off; `openclaw status` lists it under
**Plugins not loaded**. If an official runtime such as Codex is reported as
unavailable, run `openclaw update repair`, or stop the Gateway, run
`openclaw plugins update codex`, and start the Gateway again. You update plugins
from `plugins.load.paths` yourself.

### Installs that update elsewhere

| Installation                                                          | How to update                                                                                                                |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| macOS app (`owner: "macos-app"`)                                      | Use the app updater (bundled Gateway + runtime), or [switch to npm](/platforms/mac/switch-to-npm).                           |
| Official container image (`owner: "container-image"`)                 | Pull the new image and recreate the container. See [Upgrading container images](/install/docker#upgrading-container-images). |
| Docker, Podman, Kubernetes                                            | Replace the image. The first start migrates supported state.                                                                 |
| [Standalone builds](/install/standalone#update-the-complete-artifact) | Update the desktop app that contains it, or replace the complete directory.                                                  |
| Distro packages, bootc, rpm-ostree                                    | See [System-package and image-based installs](/install/updating/update-methods#system-package-and-image-based-installs).     |
| Linux system service (root-owned npm install)                         | See [below](#linux-system-service-run-by-another-account).                                                                   |

For the macOS app, official container images, and standalone builds, `openclaw update`
and `openclaw update repair` change nothing and print how to update. Packagers mark an
app-owned install with `openclaw-install-owner.json` at the package root. An npm, pnpm,
Bun, or Git install that you set up inside a container yourself updates normally.

For other update methods (installer, manual npm/pnpm/bun, switching between npm
and Git), see [Other update methods](/install/updating/update-methods).

<a id="host-prerequisites" />

## Common refusals

A refusal happens before anything changes, unless noted.

| Situation                                                                                                                            | What to do                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node too old, Git or npm missing, or less than about 1.5 GB free on the installation filesystem                                      | Install or free what the refusal names. npm must be next to the Node.js executable the updater uses, or on the updater's `PATH`. That is normally the Gateway service's, but your shell's when the update runs in the terminal, such as with `--no-restart` or `--tag`.      |
| macOS: `/usr/bin/git` with no active developer directory                                                                             | Run `xcode-select --install`, or select an installed Xcode, then retry.                                                                                                                                                                                                      |
| `preflight-node-runtime-incompatible`                                                                                                | The target needs a newer Node than the Gateway service uses. Upgrade the service's Node, not only the one in your shell.                                                                                                                                                     |
| `database-migration-owner-live`: a node host service on the same state directory holds `state/openclaw.sqlite`                       | Run `openclaw node stop`, rerun `openclaw update`, then `openclaw node start`. Older updaters fail with `database is locked`: run `openclaw node stop`, `openclaw update repair`, then `openclaw node start`.                                                                |
| The refusal names an older Mac app's node worker                                                                                     | Quit OpenClaw.app, rerun `openclaw update`, and reopen the app.                                                                                                                                                                                                              |
| `database-migration-owner-live`: a foreground Gateway is using state that needs migration                                            | Stop the Gateway with Ctrl+C. Repeat your original update command, including any `--profile`, `--channel` or `--tag` options. Then restart the Gateway.                                                                                                                      |
| Linux: masked unit (`masked` or `masked-runtime`), `RefuseManualStart=yes`, or a disabled, inactive unit with no start path          | Unmask with `systemctl --user unmask openclaw-gateway.service`, then retry. Use the unit and scope that `openclaw gateway status --deep` reports. See [Linux maintenance holds](/cli/gateway/service#linux-maintenance-holds).                                               |
| Linux: the unit's `ExecStart` points directly to an installed release instead of the launcher                                        | Restore the launcher path shown in the error in the unit or its `ExecStart` drop-in, reload the same systemd manager, then retry.                                                                                                                                            |
| `service-membership-unverified`, `inside-gateway-service`, or `inside-gateway-process-tree`                                          | Run the update from an external terminal under the installation's owning account, or use `update.run`, `/update`, or the Control UI. If that is not possible: `openclaw gateway stop && openclaw update --yes && openclaw gateway start`. Repeat any `--channel` or `--tag`. |
| `global-install-permission-denied`                                                                                                   | The npm directory is not writable. The refusal names the directory, owner, and next action. See [Node and global install permissions](/cli/update/repair-and-recovery#node-and-global-install-permissions).                                                                  |
| `launcher-node-unavailable`                                                                                                          | Restart the Gateway with a supported Node.js installation. If the update was already prepared, for example with `--tag`, the restart finishes it. Otherwise, retry the update.                                                                                               |
| `restart-unavailable`                                                                                                                | See [Update never finishes or rolls back](#startup-tuning-blocks-updates).                                                                                                                                                                                                   |
| `plugins.load.paths: plugin path not found` (updaters before 2026.7.2-beta.5, including 2026.6.34–2026.6.35 and 2026.7.33–2026.7.35) | Restore the custom plugin directory or remove its configured path, then update. `openclaw doctor --fix` repairs recognized bundled-path aliases.                                                                                                                             |
| `managed-service-stop-failed` from the Control UI                                                                                    | Update once from an external terminal using the same installation owner, then retry the Control UI update.                                                                                                                                                                   |

Without a service manager, for example on Linux without systemd, the update continues
with a warning and skips the restart. Restart the Gateway yourself. If an update rolls
back and leaves your terminal Gateway stopped, retry the update before starting it.

If a service override keeps the Gateway on a different installation, only that
installation is updated. Use the Gateway's CLI, or update your shell CLI to the
same version. To change a systemd `ExecStart` override:

1. Run `openclaw gateway status --deep` to find the service.
2. Inspect it with `systemctl --user cat openclaw-gateway.service`.
3. Update or remove the launcher override, keeping unrelated settings.
4. Run `systemctl --user daemon-reload`. If needed, reinstall from the CLI you
   want the Gateway to use, then check with `openclaw gateway status --deep`.

For system services, omit `--user`; for profiles, use the reported unit name.

Switching Node versions can leave you with a second OpenClaw that the service does not
use. `openclaw status`, `openclaw doctor`, and `openclaw gateway status` show both
install roots. Run `openclaw update`, or use the CLI from the service's install root.

<a id="startup-tuning-blocks-updates" />

### Update never finishes or rolls back after 20 minutes

`OPENCLAW_NO_RESPAWN=1` or `NODE_COMPILE_CACHE` in the Gateway environment can stop an
update from finishing. Current builds refuse such an update with `restart-unavailable`.
After two rollbacks of the same version, automatic updates stop trying it; a newer
version or `openclaw update` tries again.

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

For [Bun or pnpm](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun),
skip `openclaw gateway install --force`. Stop and start the unit with `systemctl`;
run Doctor as the service account.

**Root-owned global npm installs:** [check executables and package trees](/gateway#supervision-and-service-lifecycle) before updating as root.
State stays in the service account's `HOME` or `OPENCLAW_STATE_DIR`. Select versions
with `--tag <version>`.

- Standard prefix: `sudo openclaw update --yes`. Multiple units:
  `sudo env OPENCLAW_SYSTEMD_UNIT=<unit> openclaw update --yes`.
- Custom prefix: as root, run the [absolute-path command](/gateway#supervision-and-service-lifecycle)
  without `sudo`, setting `OPENCLAW_SYSTEMD_UNIT` to your unit name.

Root replaces the package and restarts the unit. The service migrates its state.
Run plugin maintenance and Doctor as the service account with the
unit's profile and state settings, **never as root**. Updates by another non-root account
are refused.

- `runuser` from util-linux must be installed.
- After restart, OpenClaw waits up to 20 minutes for [`/startupz`](/gateway/health#http-checks).
  If startup fails, it tries to restore the previous package, not migrated state.
  If restoration is unverified, check the unit status and journal below. If the old
  version cannot start, restore your backup.
- With `--no-restart`, only the package changes; restart the unit yourself.
- Automatic core updates require service-account write access to the package.
  Check `openclaw update status` as that account.

```bash
sudo systemctl status openclaw-gateway.service
sudo journalctl -u openclaw-gateway.service
```

For npm updates, `ExecStart=` must start with an absolute Node or compatible Bun path,
not a launcher or wrapper. See [launcher recovery](/gateway#supervision-and-service-lifecycle).
Move environment-only wrapper values to an operator-owned `EnvironmentFile=`
drop-in; for other wrappers, follow the refused update's instructions.

Before a significant update, create a verified backup as the service account.

### Operator-owned update timer

OpenClaw does not install this timer; an administrator can create it. Use absolute,
root-owned paths for Node and `openclaw.mjs`. The service account must not be able to
write to their parent directories or to the package manager on `PATH`.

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

Do not copy `EnvironmentFile=`, state, config, or profile settings from the Gateway
unit. The service account must not be able to write root's `.env` or npm configuration.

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
but leaves the install incomplete. If the install is interrupted, run the same
commands again. Substitute your account, paths, package manager, prefix, target,
and unit name.

Do not run `openclaw doctor` or `openclaw update repair` as root against the
service's state.

## Local packaged-code overrides

If you edited files in `dist`, save your edits outside the installation before you
update, then reapply them by hand. Automatic rollback does not restore manual edits.

On the first switch from a global package to dev, `--reapply-local-overrides` can do
this for you. If an edit conflicts, none are applied and the package stays intact. Other
updates refuse the flag. See
[Local packaged overrides](/cli/update/how-updates-run#local-packaged-overrides).

## Upgrading very old versions

`openclaw doctor --fix` directly migrates pre-July cron jobs, Voice Wake settings,
conversation bindings, and OAuth credentials. See
[Doctor state migrations](/cli/doctor/state-migrations).

For other retired formats and config keys on installations older than July 2026,
upgrade to **`2026.9.5` first**, run its Doctor migrations, then upgrade to
`latest`. The bridge release imports the old `tasks/runs.sqlite`,
`flows/registry.sqlite`, and `plugin-state/state.sqlite` databases, pre-June plugin
JSON state (Telegram, iMessage, Active Memory, Nostr, and Microsoft Teams), and
retired config keys. Current releases do not. If you already installed the latest
version, Doctor stops on retired keys and directs you to the bridge.

If the update refuses an old memory index (`meta`, `files`, and `chunks` tables), keep
the original state and config, then use **`2026.9.7`** to migrate a copy of it.

If a newer release has already upgraded your SQLite databases, use a compatible
pre-update backup for the bridge, and follow
[downgrade recovery](/reference/database-schemas/integrity-and-recovery#downgrade-recovery)
first. Back up the state and use a [supported Node version](/install/node)
(Node 24.16.0+ on 24.x, or 26.1.0+; 24.24.0+ or 26.15.1+ recommended). Keep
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
installed plugins and enabled channels and accounts. If something is missing, enable
it while the Gateway is stopped, rerun Doctor, then restore the setting. Then install
the current release with the [manual update procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun).

Omit `--allow-scripts=openclaw` on npm 11.15 and earlier. For pnpm, use
`pnpm add -g --allow-build=openclaw openclaw@2026.9.5`; for Bun,
`bun add -g --trust openclaw@2026.9.5`. Keep any `--profile` on every command. Stop
and start a custom service or foreground Gateway the way you normally do.

### Updating from 2026.9.2 across a schema bump

Doctor can report that it is waiting to finish a schema change. It completes at least
five minutes after the old update finished. See
[Database schemas](/reference/database-schemas#schema-bumps-and-older-updaters).

If the update stops with `update-schema-bump-unfenced`:

- **Before the new package is installed:** let the failed update restore the previous
  package. 2026.9.2 leaves the Gateway stopped, so start it again.
- **After the new package is installed:** run `openclaw doctor --fix`, then
  `openclaw gateway start`. Going back to the old package does not undo migrated state.
- **If the new package still needs installing:** follow the
  [manual update procedure](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun)
  from a shell outside the Gateway, with the exact version from the refusal instead of
  `latest`.

For a Git checkout, wait for the updater to exit, then follow the recovery commands it
prints. Restoring source alone does not restore state.

### Upgrading after a legacy Linux Gateway crash

If Doctor reports that it cannot verify Gateway ownership after a crash, follow the
[explicit recovery guidance](/gateway/gateway-lock#recovering-an-older-legacy-record)
with the same state and profile, then retry. Do not remove the lock record while any container or host process might still use that state.

### Retired tenant-container management

The `openclaw fleet` command is not available. Existing tenant containers and data
are left untouched, and their images are not updated. Back up each tenant, record its
container settings and environment (treat that record as a secret), and manage tenants
with Docker or Podman. See [container image updates](/install/docker#upgrading-container-images),
[backups](/install/backups), and the [downgrade limitation](/cli/update/repair-and-recovery#downgrade).

### Known issues with older installed updaters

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

For every manual update, back up first, keep the same account, prefix, and
state/config paths, and stop the Gateway first. Run Doctor after replacing the package,
then start the Gateway again.

## Update from chat or the Control UI

<a id="check-for-updates-in-settings" />

In the Control UI, **Settings → Updates → Check for updates** looks for a new version
even when background checks are off. It installs nothing. The **Update available** card
in **Notifications** shows the available update. An update you start there asks first,
and its progress report survives the Gateway restart.

### From chat

Ask the agent to update OpenClaw, or send `/update` from a connected chat. `/update`
works even when no model does. Both use your configured update channel and never switch
the install method. For a Gateway that runs directly from a Git checkout, the agent may
need you to name an exact revision.

The agent's `gateway` tool can also `restart` the Gateway and run `update.cleanup`, which
permanently removes old rollback copies when you ask. `dryRun: true` previews it.

The sender must be in [`commands.ownerAllowFrom`](/tools/slash-commands#configuration)
or have a [verified channel link to a current Gateway administrator](/concepts/user-model#channel-identity-links).
Chat updates and restarts require `commands.restart` (enabled by default).
Operator-created scheduled automations can call `update.run`; jobs created by
external chat users and webhook turns cannot.

The chat can receive an acknowledgement, progress notices, and a final report. A
systemd or launchd restart can cut off the notices in between. Notices go only to the
requesting conversation, to `commands.ownerAllowFrom`, or to a linked administrator, and
follow the account's `actions.sendMessage` policy. Updates started from Settings or a
terminal do not post to chat.

Run `openclaw update status` on the Gateway host to read the latest report. See
[Run history and reports](/cli/update#run-history-and-reports) and
[Automatic updates](/install/updating/automatic-updates).

## After updating

A successful `openclaw update` already restarts and checks the Gateway. Use these steps after a manual install or when checking a reported problem.

<Steps>

### Run doctor

```bash
openclaw doctor
```

Doctor migrates config, audits DM policies, and checks Gateway health and plugin
versions. Resolve any plugin warning before you restart. See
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

If `openclaw update` says another update still owns the installation, `openclaw update repair`
clears it once the old updater has exited, or exits with code 2 and names the blocker.
From 2026.9.2, upgrade first, then run it. See
[`update repair`](/cli/update/repair-and-recovery#update-repair).

## Retire update recovery data

Once you have verified the update and your conversations, ask the agent to clean
up recovery copies (`update.cleanup`, no Gateway stop needed), or preview from a
terminal:

```bash
openclaw update cleanup --dry-run
```

To apply, stop the Gateway and database readers, then run
`openclaw update cleanup`. Confirmation defaults to **No**; automation must pass
`--yes`, including with `--json`. **You cannot roll back to the removed copies.** Keep a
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
