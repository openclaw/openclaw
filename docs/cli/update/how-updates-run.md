---
doc-schema-version: 1
summary: "What happens during `openclaw update`: channel switching, checks, the restart handoff, rollback, Git releases, and plugin sync"
read_when:
  - You want to know what an update does before you run one
  - You are debugging a restart handoff or a control-plane update response
  - You maintain a source checkout and need the Git update and plugin sync steps
title: "How an update runs"
---

What happens between `openclaw update` and a verified Gateway. Flags, status
fields, and reason codes are in the [`openclaw update`](/cli/update) reference.
Recovery after a failure is in [Repair and recovery](/cli/update/repair-and-recovery).

## What it does

`--channel` sets the release channel and keeps the install method aligned:

| Channel           | Install method                                                                                                                                                                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stable`          | npm `latest`.                                                                                                                                                                                                                                                 |
| `extended-stable` | Resolves the npm `extended-stable` selector, verifies the exact package, and installs that version. No fallback to another selector. Rejected for Git checkouts.                                                                                              |
| `beta`            | npm dist-tag `beta`, or `latest` when beta is missing or older than stable.                                                                                                                                                                                   |
| `dev`             | Creates or reuses a Git checkout and builds its first release. Default `~/openclaw`, or `$OPENCLAW_HOME/openclaw` when `OPENCLAW_HOME` is set. Override with `OPENCLAW_GIT_DIR`. The checkout stays the source; the CLI and service run the release launcher. |

Fresh clones are validated before use. If the destination is replaced during
validation, the update stops without touching it. Choose an empty
`OPENCLAW_GIT_DIR` and retry.

If the target equals the installed version and nothing else changes, plugin
convergence still runs. When plugins and runtime artifacts are unchanged, the
run finishes `skipped` with reason `already-current`. A same-version explicit
`--channel` or install-method change finishes successfully.

## Validation and activation

When the Gateway prepares an update, automatic restarts for plugin or config
reloads wait. One restart applies both changes when the release is ready.
If preparation fails, the pending restart can still proceed. An explicit
restart can interrupt the update.

An update moves through these phases. The old Gateway keeps serving until
`activating`.

| Phase        | What happens                                                                                                                                                                                                                                    |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requested`  | Admission: installation ownership, service checks, and config and database schema preflight.                                                                                                                                                    |
| `staging`    | The new release is installed or built beside the serving one.                                                                                                                                                                                   |
| `validating` | The new version's recovery code loads once (`update-migrated-finalize --check`, step `candidate-recovery`) and reports the database schema versions it supports. A candidate that cannot load it is refused with `runtime-verification-failed`. |
| `activating` | The managed service stops. Package replacement, required `doctor --fix` migrations, and state checks run offline.                                                                                                                               |
| `restarting` | The service starts on the new release.                                                                                                                                                                                                          |
| `verifying`  | The service must be running, own its port, pass health checks, report the expected version and build, and pass HTTP liveness and core readiness (`/readyz`).                                                                                    |
| `finished`   | Outcome recorded.                                                                                                                                                                                                                               |

Before activation, the updater captures a baseline of every SQLite schema it
may migrate. If activation Doctor or the restarted Gateway fails, it restores
the previous release and that baseline. With `--no-restart`, the updater starts
the new release once on a private loopback port (`activated-gateway-startup`)
with channels and side services off, and rolls back if it does not become
ready. It skips that boot for remote-only profiles, TLS Gateways, and when
another Gateway owns the state.

Before staging, `snapshot-space-preflight` refuses when the backup or rollback
cannot fit. An interactive update can offer to remove old recovery copies
(default no); `--yes`, `--json`, non-TTY, and Control UI updates never do.

Updates do not need model credentials.

These are warnings, not failures:

- Channel probe failures, stopped channels, and health collection timeouts.
  Run `openclaw channels status --probe` or `openclaw health --json`.
- Plugin activation or load failures when core checks pass.
- A channel-only HTTP 503 when `/readyz` reports `coreReady: true`.
- Doctor warnings, and failed cleanup of disposable copies, retired caches, or
  Git upstream tracking. Run the warning's command or `openclaw doctor --fix`.

A Gateway still starting when the readiness allowance ends finishes `skipped`
with reason `gateway-readiness-unverified` (or warning `still-starting`). The
process keeps running and recovery backups are kept. Check it with
`openclaw gateway status --deep` before removing backups.

### Owed steps

Some follow-up steps are not needed for the new version to run. When one fails
and the update otherwise succeeds, the update records it as owed, prints a
warning, and exits 0. `openclaw update status` lists owed steps.

| Step id              | Fails when                                                                                               | Settled by                                                                                                                                                                                                                                                                                                |
| -------------------- | -------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shell-completion`   | The completion cache or shell profile could not be refreshed.                                            | The next `openclaw update`, or `openclaw completion --install` for a slow-loading profile.                                                                                                                                                                                                                |
| `service-definition` | The service installer failed, or the definition still points outside the installation.                   | After an update activates a new version (for a release update, once its Gateway is ready), a service that starts the updated installation, directly or through the release launcher; or `openclaw update repair`. Non-default settings, such as a Windows task on interactive logon, do not keep it owed. |
| `plugin-convergence` | Plugin sync, update, or repair threw before publishing changes. Plugins stay on their previous versions. | The next `openclaw update` or `openclaw update repair` when convergence completes.                                                                                                                                                                                                                        |
| `post-plugin-doctor` | The updater failed around a started post-plugin Doctor.                                                  | An update that changes plugins and completes its Doctor, or `openclaw update repair`.                                                                                                                                                                                                                     |

Migrations, config refusals, Doctor refusals, and readiness are never owed. A
failed or rolled-back update owes nothing.

A newly installed plugin with missing required settings is recorded disabled
(and added to a non-empty `plugins.allow`). Set `plugins.entries.<id>.config`,
then run `openclaw plugins enable <id>`.

<a id="durable-serving-recovery" />

### Recovery limits

Package updates save verified SQLite backups of the shared and every agent
database before live migrations, in `<package-backup>.databases`. Its
`sources.json` maps each file (for example `payload/0.sqlite`) to the original
path. A backup that does not fit is skipped with a `database snapshot` warning;
the update continues, but a failed update then stays on the new version and is
fixed forward. The update refuses only when the volume cannot hold the
migration itself (the largest database plus 64 MiB). Git release updates take
no snapshot; databases migrate when the new Gateway starts.

Successful activation removes this update's snapshots and old package backup.
Rollback, failure, and `--no-restart` runs keep them. Doctor reports older
snapshot directories with their size and removal command.

Database restore needs proof that nothing else wrote the databases since
capture. Any unaccounted change reports `state-migrated-no-rollback`, keeps the
current databases, and names the snapshot directory and the `openclaw doctor`
step. Migrated files move aside as `<database>.migrated-<runId>`.

<a id="legacy-package-rollback" />

#### Package rollback

Automatic rollback needs the retained package, unchanged config since the
activation Doctor pass, and compatible SQLite `user_version` values. Rollback
restores the main config to its captured bytes with `0600` permissions.
Separate `$include` files must be unchanged. Unknown schema state refuses with
`rollback-state-unverified`; changed config or migrated databases refuse with
`state-migrated-no-rollback`. A successful rollback finishes `rolled-back` and
keeps the failing check as its reason. Validation snapshots are not a full
backup; create a [verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup)
before a significant update.

## Restart handoff

When an agent runs `openclaw update` inside a systemd user service or macOS
LaunchAgent Gateway, the CLI hands the update to a managed-service helper,
prints the helper log path and follow-up commands, and exits with code `75`
(`EX_TEMPFAIL`). That means the work was accepted, not finished. The helper
stages and validates outside the service while the old Gateway serves, then
stops it only at `activating`. Stopping the service can end the surrounding
exec shell (SIGTERM, exit 143). Use the printed `openclaw update status`
command for the result.

Control-plane `update.run` uses the same detached updater for package and Git
installs, including a foreground Gateway. Chat updates keep the requester's
original grant: revoking it stops the pending update. The Gateway auto-updater
needs a managed service; a foreground Gateway gets update hints only. Stop it,
run `openclaw update`, and start it again.

A Gateway with `OPENCLAW_NO_RESPAWN` outside the resident launcher refuses
`update.run` and automatic updates with `restart-unavailable`. Relaunch without
it, or update from a terminal.

Stored `extended-stable` selections get read-only startup and 24-hour update
hints when `update.checkOnStart` is on. These hints never apply an update.

<a id="candidate-validation-and-service-definitions" />

### Service managers

| Platform                        | Behavior                                                                                                                                                                                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any managed service             | Before restart, finalization repairs recognized stale policy, backs up the definition, and keeps custom settings. Activation runs `gateway restart --preserve-definition`. Success prints `Gateway: restarted and verified.`                                  |
| Linux systemd                   | Refreshes outdated managed policy with `daemon-reload` and keeps operator drop-ins and custom values. Recognized old defaults change, for example `TimeoutStopSec=30` becomes `330`; `TimeoutStartSec=45` stays. Unit names match with or without `.service`. |
| Linux without a service manager | Proceeds when no service, lock, or listener exists and reports that there is no Gateway to restart. Restart a manually launched Gateway yourself.                                                                                                             |
| macOS LaunchAgent               | Verifies the agent is loaded and its loopback port is healthy. Re-bootstraps a loaded-but-unsupervised plist once. On failure, exits non-zero with the restart log path and rollback instructions.                                                            |
| Windows Scheduled Task          | Autostart stays suspended until the updated Gateway activates, and is restored if you cancel early.                                                                                                                                                           |
| Shell installers                | If service refresh is denied, the code installs, the service is left alone, and guidance prints.                                                                                                                                                              |

Code updates don't need permission to rewrite the service definition. On Linux, the default profile's sealed user service, such as a root-owned unit or drop-in, stays unchanged with a warning, and its existing command starts the new release. A named profile's sealed user service that runs the shared package still refuses the update. Units under `/etc/systemd`, `/usr/lib/systemd`, and `/lib/systemd` keep their existing command without conversion.

If the managed service's Node cannot run the target, the update refuses before
staging and names the service Node path, version, and required range. Run
`openclaw doctor --fix` under a supported Node, or replace a saved pin with
`openclaw gateway install --force --runtime node --runtime-path /path/to/supported/node`.
A package update that refreshes the service and allows a restart can reuse a
security-patched Node that OpenClaw's private installer already selected, when
the updater runs it from the same installation and major version as the
service. Explicit runtime pins, user-managed Node, previews, and `--no-restart`
are unchanged. If a compatible Node is below the recommended patch level,
upgrade it and restart affected processes; OpenClaw does not download a runtime
just to clear the warning.
Inspect drop-ins with `systemctl --user cat`. When a package install's Linux user
unit has a description or directives OpenClaw does not manage, staging changes
only `ExecStart` and the warning lists the kept settings.

### When restart is skipped or fails

The command prints `Gateway: restart skipped (...)` or
`Gateway: restart failed: ...` with guidance. With `--no-restart`, packages are
still replaced but the Gateway is not stopped; a package Gateway can restart
itself when it sees new files. Git updates leave the new release pending for
the next start.

If another OpenClaw process holds state or an agent database, update Doctor
waits and prints the holder PID every 30 seconds. At the deadline it stops with
`agent-database-lease-active` or a deferred-maintenance warning; let the process
finish, then run `openclaw update repair`.

If the package was replaced and Doctor failed on a live foreground Gateway, stop
that Gateway, then run `openclaw update repair --yes --no-restart --json` from
the updated installation.

### Control-plane response shape

`update.run` reports the handoff separately from the update itself:

| Response                                                                                                                | Meaning                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `ok: true`, `result.status: "skipped"`, `result.reason: "managed-service-handoff-started"`, `handoff.status: "started"` | The detached helper runs `openclaw update --yes --json`. The update has not finished.                             |
| `ok: false`, `result.reason: "managed-service-handoff-unavailable"`, `handoff.status: "unavailable"`                    | No safe service boundary (systemd needs `OPENCLAW_SYSTEMD_UNIT`). Run `handoff.command` from outside the Gateway. |
| `ok: false`, `result.reason: "managed-service-handoff-failed"`                                                          | The helper could not start.                                                                                       |

The restart `sentinel` can carry `stats.reason: "restart-health-pending"` until
the helper verifies health, and carries `stats.runId`. `openclaw status` and
`openclaw status --all` show an `Update restart` row while it is pending or
failed.

## Git checkout flow

### Channel selection

- `stable`: latest non-beta tag.
- `beta`: latest `-beta` tag, or the latest stable tag when beta is missing or older.
- `dev`: fetch `main` and rebase local commits on the candidate.
- `extended-stable`: unsupported for Git checkouts.

### Update steps

<Steps>
  <Step id="verify-clean-worktree" title="Inspect the source and serving release">
    Reads the checkout `HEAD` and the serving release. A clean checkout is not required; local edits are never overwritten.
  </Step>
  <Step title="Resolve the target">
    Selects the channel's tag or branch and fetches only the tracking remote. A failed fetch reports `fetch-failed`. Transient fetch errors retry after 1, 5, and 15 seconds. A verified release that already matches the target reports `already-current`.
  </Step>
  <Step id="build-a-candidate" title="Build the update">
    Builds a detached release worktree at `<state>/git-install/releases/<id>/openclaw` while the old Gateway serves. Dev replays local commits and can walk back up to 10 commits to find a buildable one. pnpm checkouts bootstrap `pnpm` through `corepack` when needed. Under Bun, the updater picks a compatible Node for pnpm and build scripts, checking later `PATH` entries and system installations when the first is incompatible; the Gateway stays on Bun. Out of disk space stops with `preflight-insufficient-space`. Set `OPENCLAW_RUN_NODE_SKIP_DTS_BUILD=0` to build type declarations, or `OPENCLAW_UPDATE_PREFLIGHT_LINT=1` to run lint.
  </Step>
  <Step id="validate-the-candidate" title="Check the update">
    Runs the checks described in [Validation and activation](#validation-and-activation). A failure leaves the old Gateway serving.
  </Step>
  <Step title="Activate and verify">
    Checks that the service Node can run the release, then points `<state>/git-install/openclaw` at it (a symlink, or a junction on Windows). The service and `openclaw` on PATH start through `<state>/git-install/openclaw-launcher.mjs`. The next Gateway start loads the release and migrates state. With `--no-restart`, the release stays pending, however long that takes; `openclaw update repair` leaves it pending and points to `openclaw gateway start`.
  </Step>
  <Step title="Sync plugins">
    Syncs plugins to the channel: bundled for dev, npm or ClawHub for stable and beta. A normal update runs it from the new release after the restarted Gateway is ready and reloads changed plugins without a restart when possible. A schema-compatible downgrade runs it before the restart. When `already-current`, it restarts if plugins changed, unless `--no-restart` is set. Changed plugins run a fresh Doctor.
  </Step>
</Steps>

### Git checkouts that run from releases

Each release is a detached worktree under `<stateDir>/git-install/releases/`.
An update builds the target, switches the link, and arms a trial in
`releases/.trial`. If the Gateway fails to start twice, the launcher switches
back to the previous release. A ready Gateway ends the trial. Releases are
removed by a later update once deselected for 24 hours. A killed update can
leave a `.staging-*` directory under `releases/`; the first Gateway start after
24 hours removes it.

If the serving commit cannot be proven, the update fails with
`git-release-fallback-unavailable`; run `openclaw triage`, then `openclaw update`,
without restarting into the release link. A release that changed during the
update fails with `git-release-selection-changed`. The `git-release-placement`
note names the releases involved.

## Plugin sync details

- Stable updates repair a configured official plugin that lost its install
  record during plugin maintenance. Unavailable targets are warnings.
- Each updated plugin's settings migration runs. A failed migration keeps the
  plugin's settings with a warning; run `openclaw doctor --fix` to retry.
- Eligible official release pins resume the catalog default after an update.
  Other pins, ranges, and explicit tags keep their selector.
- Beta channel npm and ClawHub plugins take the newer of `beta` and `latest`.
- Extended-stable installs official plugins at the exact core version.
- A plugin whose `openclaw.compat.pluginApi` or `openclaw.install.minHostVersion`
  excludes the target records a notice; the core update continues.
- An unreachable registry keeps the installed plugin and records
  `plugin-target-unavailable`. Retry with `openclaw plugins update <id>`.
- A pinned plugin artifact whose integrity differs from its install record is
  not installed. Reinstall it only after you verify it.
- Each updated plugin's settings migration runs. A failed migration keeps the
  plugin's settings with a warning; run `openclaw doctor --fix` to retry.

Plugin problems never fail a successful core update. JSON keeps `status: "ok"`
with `postUpdate.plugins.status: "warning"`; follow
`postUpdate.plugins.warnings[].guidance`. An invalid config snapshot returns
`postUpdate.plugins.status: "error"`: in-place updates exit nonzero, and the
release updater records it on the run's `plugins` step and keeps the core
result. For config conflicts,
run `openclaw plugins doctor` and `openclaw doctor --fix`.

## Package-manager installs

npm global installs stage the package in a `.openclaw.update-stage-*` directory
inside the global `node_modules`, let its `preinstall` check Node, and verify the
packaged `dist` before swapping it in. If an interrupted update leaves a stage,
remove that exact directory only after no updater is running. An npm download
that stops with `ECONNRESET`, `EIDLETIMEOUT`, or `read ETIMEDOUT` runs once more
for the same version within the update deadline; other npm failures are not
repeated.

On Linux, a package service still starting the old package is staged onto the
release launcher without a restart. If the user unit has settings OpenClaw does
not manage, staging changes only `ExecStart` and the warning lists the kept
settings.

When building a separate release, an npm download that stops with `ECONNRESET`,
`EIDLETIMEOUT`, or `read ETIMEDOUT` runs once more for the same version within
the update deadline. Other npm failures are not repeated.

pnpm and Bun on macOS and Linux stage their owning global project. Windows Bun
updates are refused; use a [manual update](/install/updating#alternative-manual-npm-pnpm-or-bun).
Switching a pnpm- or Bun-owned install to Git with `--channel dev`, or away from
a pnpm or Bun link to a checkout, is refused. Use `openclaw triage` to switch.

### Replacing the package directory

On macOS and Linux the swap is one atomic exchange (`renameat2` with
`RENAME_EXCHANGE`, or `renamex_np` with `RENAME_SWAP`). The `package-swap`
step reads `published by an atomic exchange (<tool>)`. Elsewhere, or when the
exchange is unavailable, it uses two moves; between them `openclaw` cannot start.

If an updater dies between two moves, the old package is under
`.openclaw.package-backup-<pid>-<time>`. Check its `package.json` `version`,
rename it back, and update again. The next `openclaw update` or
`openclaw update repair` settles an interrupted journaled publication and records
`package-publication-recovery`, `interrupted-update-recovery`, or
`interrupted-update-finalization`. When it cannot, it stops with
`Update <id> has unfinished recovery` and names `openclaw update repair`. See
[Unfinished publication and rollback](/cli/update/repair-and-recovery#unfinished-publication-and-rollback).

A retained backup link the filesystem refuses to remove records
`package-backup-retention`. Remove the link only: `rm <link>` without a trailing
slash, or `rmdir <link>` on Windows.

### Release directories on OpenClaw-owned prefixes

On macOS and Linux, the `install-cli.sh` prefix (`<prefix>/tools/node-v<version>`)
and the service copy at `<state dir>/npm` keep each release in
`releases/<release>`. The package path `lib/node_modules/openclaw` is a link to
the selected release, so updates and rollback are one rename. `openclaw update status`
lists active and retained releases. If the layout cannot be used, the update
falls back to the swap above with a warning. If a dead updater left
`lib/node_modules/.openclaw.release-link-*`, rename it onto
`lib/node_modules/openclaw`. If the service starts a path inside a release, run
`openclaw gateway install --force`.

### Local packaged overrides

Release updates don't save or carry local `dist` edits. The edits stay in the
previous release, which is removed after its retention window. Save them
outside the installation before you update, then reapply them by hand after you
verify the updated Gateway. Automatic rollback restores the previous release,
not manual edits.

On the first forward switch from a global package to dev,
`--reapply-local-overrides` saves trusted edits in a bundle under the state
directory's `update-recovery/` folder and replays them on the built Git
worktree. Remove the bundle manually after you check the update:

```bash
openclaw update --channel dev --reapply-local-overrides
```

Replay needs the new package's baseline to match. A conflict keeps the whole set
in the bundle. Packages without a content inventory keep edits for manual
inspection only. Git checkouts follow the [Git checkout flow](#git-checkout-flow)
instead.

## Related

- [`openclaw update`](/cli/update)
- [Repair and recovery](/cli/update/repair-and-recovery)
- [Updating](/install/updating)
