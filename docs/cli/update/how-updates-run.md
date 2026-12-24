---
doc-schema-version: 1
summary: "What happens during `openclaw update`: channel switching, checks, the restart handoff, rollback, Git releases, and plugin sync"
read_when:
  - You want to know what an update does before you run one
  - You are debugging a restart handoff or a control-plane update response
  - You maintain a source checkout and need the Git update and plugin sync steps
title: "How an update runs"
---

What happens between `openclaw update` and a working Gateway. For flags, status
fields, and reason codes, see [`openclaw update`](/cli/update). For failures, see
[Repair and recovery](/cli/update/repair-and-recovery).

## What it does

`--channel` sets the release channel and installs from the matching source:

| Channel           | Source                                                                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stable`          | npm `latest`.                                                                                                                                                                             |
| `extended-stable` | npm `extended-stable`, with no fallback. Not available for Git checkouts.                                                                                                                 |
| `beta`            | npm `beta`, or `latest` when beta is missing or older than stable.                                                                                                                        |
| `dev`             | A Git checkout that OpenClaw builds. Default `~/openclaw`, or `$OPENCLAW_HOME/openclaw` when `OPENCLAW_HOME` is set. Override with `OPENCLAW_GIT_DIR`, which must be empty or a checkout. |

If you already have the target version, only plugins are updated. When nothing changes,
the run finishes `skipped` with reason `already-current`.

## Validation and activation

When the Gateway prepares an update, automatic restarts for plugin or config
reloads wait. One restart applies both changes when the release is ready.
If preparation fails, the pending restart can still proceed. An explicit
restart can interrupt the update.

The old Gateway keeps serving until `activating`:

| Phase        | What happens                                                                              |
| ------------ | ----------------------------------------------------------------------------------------- |
| `requested`  | Checks the installation, service, config, and databases.                                  |
| `staging`    | Installs or builds the new release beside the old one.                                    |
| `validating` | Checks that the new release can run and supports your databases.                          |
| `activating` | Stops the service, replaces the package, and runs the required `doctor --fix` migrations. |
| `restarting` | Starts the service on the new release.                                                    |
| `verifying`  | Checks the service, its port, version, build, health, and readiness (`/readyz`).          |
| `finished`   | Records the result.                                                                       |

If activation or the restart fails, the updater restores the previous release and, when
it is safe, its databases. An update that does not fit on disk is refused before it
starts.

These are warnings and do not fail an update:

- Channel problems. Run `openclaw channels status --probe`.
- Plugin problems. Run the command that `openclaw update status` shows.
- Doctor warnings and failed cleanup. Run `openclaw doctor --fix`.

If the Gateway is still starting when time runs out, the run finishes `skipped` with
reason `gateway-readiness-unverified` or the warning `still-starting`. Check it with
`openclaw gateway status --deep` before you remove any backups.

### Owed steps

A failed follow-up step does not fail the update. It is recorded as owed, and
`openclaw update status` lists it:

| Step id              | What failed                                               | How to finish it                                                |
| -------------------- | --------------------------------------------------------- | --------------------------------------------------------------- |
| `shell-completion`   | Shell completion was not refreshed.                       | The next `openclaw update`, or `openclaw completion --install`. |
| `service-definition` | The service does not start from the updated installation. | `openclaw update repair`, or the next successful update.        |
| `plugin-convergence` | Plugins were not updated. They keep their old versions.   | The next `openclaw update`, or `openclaw update repair`.        |
| `post-plugin-doctor` | Doctor did not finish after a plugin update.              | `openclaw update repair`.                                       |

A newly installed plugin that needs settings is left disabled. Set
`plugins.entries.<id>.config`, then run `openclaw plugins enable <id>`.

<a id="durable-serving-recovery" />
<a id="legacy-package-rollback" />

### Recovery limits

Automatic rollback is a safety net, not a backup. Create a
[verified backup](/cli/update/repair-and-recovery#before-updating-create-a-verified-backup)
before a significant update.

Rollback puts back the previous package and config. It restores databases only when
nothing has written to them since the update started. Otherwise you get one of these:

- `state-migrated-no-rollback`: config or databases changed. The new version stays.
  Follow the printed `openclaw doctor` step.
- `rollback-state-unverified`: OpenClaw could not tell whether the old version can read
  the databases. The new version stays. Run `openclaw update repair`.
- A `database snapshot` warning during the update: there was no room for a database
  backup, so a failed update stays on the new version.

Git release updates take no database backup. Databases migrate when the new Gateway
starts.

A successful rollback finishes `rolled-back` and shows which check failed. Snapshots are
removed after a successful update and kept after a rollback, a failure, or
`--no-restart`.

## Restart handoff

When an agent runs `openclaw update` inside the Gateway service on Linux or macOS, a
separate process does the update. The CLI exits with code `75`, which means "accepted",
not "finished". The agent's shell can end when the Gateway stops. Run the printed
`openclaw update status` command for the result.

- Updates from chat stop if the requester loses permission before they start.
- A foreground Gateway can restart when [automatic updates](/install/updating/automatic-updates#auto-updater)
  are enabled. An externally supervised Gateway only shows update hints.
- `restart-unavailable` means `OPENCLAW_NO_RESPAWN` is set. Remove it, or update from a
  terminal.
- `launcher-node-unavailable` means the launcher can no longer run Node.js. The Gateway
  stays up. For a foreground Gateway, press Ctrl+C, run `openclaw gateway run` with the
  current Node.js, then retry `openclaw update` from another terminal.
  If only plugins changed, the changes stay installed. The CLI exits with code 1 and
  keeps the `skipped` result for the core update. Check `origin.nextAction` in `--json`.
- On `extended-stable`, automatic checks run at startup and every 24 hours when
  `update.checkOnStart` is on. They only print hints and never install.

<a id="candidate-validation-and-service-definitions" />

### Service managers

| Platform                        | Behavior                                                                                                                            |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Any managed service             | OpenClaw updates its own outdated service settings and keeps yours. Success prints `Gateway: restarted and verified.`               |
| Linux systemd                   | Keeps your drop-ins and custom values. Inspect them with `systemctl --user cat`. System units under `/etc/systemd` are not changed. |
| Linux without a service manager | Updates the code. Restart a Gateway you started yourself.                                                                           |
| macOS LaunchAgent               | On failure, exits non-zero with the restart log path and rollback instructions.                                                     |
| Windows Scheduled Task          | Autostart is off until the updated Gateway is active. It is restored if you cancel early.                                           |

If another account owns the systemd user unit of the default profile, OpenClaw warns and
leaves it unchanged. A named profile with such a unit cannot update.

If the service's Node.js cannot run the new version, the update stops and names the
path and required version. Run `openclaw doctor --fix` with a supported Node.js, or
set it explicitly:

```bash
openclaw gateway install --force --runtime node --runtime-path /path/to/supported/node
```

### When restart is skipped or fails

The command prints `Gateway: restart skipped (...)` or `Gateway: restart failed: ...`
with the next step.

- With `--no-restart`, the new release becomes active at the next start. A package
  Gateway can restart itself when it sees the new files.
- `agent-database-lease-active` means another OpenClaw process uses a database. The
  message shows its PID. Let it finish, then run `openclaw update repair`.
- If Doctor failed while a foreground Gateway was running, stop that Gateway, then run
  `openclaw update repair --yes --no-restart --json`.

### Control-plane response shape

The `update.run` RPC reports whether the update started, not whether it succeeded:

| Response                                                                                                                | Meaning                                                                           |
| ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `ok: true`, `result.status: "skipped"`, `result.reason: "managed-service-handoff-started"`, `handoff.status: "started"` | The update started in the background.                                             |
| `ok: false`, `result.reason: "managed-service-handoff-unavailable"`, `handoff.status: "unavailable"`                    | It cannot run from here. Run `handoff.command` in a terminal outside the Gateway. |
| `ok: false`, `result.reason: "managed-service-handoff-failed"`                                                          | The background updater could not start.                                           |

The `sentinel` carries `stats.runId`, and `stats.reason: "restart-health-pending"` until
the new Gateway is checked. Meanwhile `openclaw status` shows an `Update restart` row.

## Git checkout flow

### Channel selection

- `stable`: latest non-beta tag.
- `beta`: latest `-beta` tag, or the latest stable tag when beta is missing or older.
- `dev`: `main`, with your local commits rebased on top.
- `extended-stable`: not supported.

### Update steps

<Steps>
  <Step id="verify-clean-worktree" title="Inspect the checkout">
    Uncommitted edits are allowed and never overwritten.
  </Step>
  <Step title="Resolve the target">
    Fetches the tracking remote and selects the tag or branch. A failed fetch reports `fetch-failed`.
  </Step>
  <Step id="build-a-candidate" title="Build the update">
    Builds the release in `<state>/git-install/releases/<id>/openclaw`. On `dev`, if the latest commit does not build, it tries up to 10 earlier ones. Set `OPENCLAW_RUN_NODE_SKIP_DTS_BUILD=0` to build type declarations, or `OPENCLAW_UPDATE_PREFLIGHT_LINT=1` to run lint.
  </Step>
  <Step id="validate-the-candidate" title="Check the update">
    A failure leaves the old Gateway serving. See [Validation and activation](#validation-and-activation).
  </Step>
  <Step title="Activate and verify">
    Points `<state>/git-install/openclaw` at the new release and restarts the Gateway, which migrates the databases. With `--no-restart`, this happens at the next `openclaw gateway start`.
  </Step>
  <Step title="Sync plugins">
    Updates plugins for the channel: bundled for dev, npm or ClawHub for stable and beta.
  </Step>
</Steps>

### Git checkouts that run from releases

The Gateway runs from a built release, not from your checkout. If a new release fails to
start twice, the previous one is used again. Old releases are removed by a later update,
at least 24 hours after they were replaced.

- `git-release-fallback-unavailable`: OpenClaw cannot tell which commit is running. Run
  `openclaw triage`, then `openclaw update`. Do not restart the Gateway first.
- `git-release-selection-changed`: the release changed during the update. Run the update
  again.

## Plugin sync details

- Beta uses the newer of a plugin's `beta` and `latest`. Extended-stable installs
  official plugins at the exact OpenClaw version.
- Pins, ranges, and tags you chose are kept.
- A plugin that does not support the new OpenClaw version is reported, and the update
  continues.
- `plugin-target-unavailable`: the registry could not be reached, so the old plugin
  stays. Stop the Gateway, run `openclaw plugins update <id>`, then start the Gateway
  again.
- If a pinned plugin's integrity does not match, it is not installed. Reinstall it only
  after you verify it.
- If a plugin's settings cannot be migrated, they are kept. Run `openclaw doctor --fix`.

In JSON, plugin problems show as `postUpdate.plugins.status: "warning"` with `guidance`
for each one. `"error"` means the config is not valid; run `openclaw plugins doctor` and
`openclaw doctor --fix`.

## Package-manager installs

npm, pnpm, and Bun global installs are prepared beside the current package, then swapped
in.

- On Windows, Bun installs cannot update this way. Use a
  [manual update](/install/updating#alternative-manual-npm-pnpm-or-bun).
- A pnpm or Bun install cannot switch to `--channel dev`, or away from a linked
  checkout. Use `openclaw triage` to switch.
- If an interrupted update leaves a `.openclaw.update-stage-*` directory in the global
  `node_modules`, remove it once no updater is running.

### Replacing the package directory

If an updater is killed during the swap, the next `openclaw update` or
`openclaw update repair` finishes the work. When it cannot, it stops with
`Update <id> has unfinished recovery`. See
[Unfinished publication and rollback](/cli/update/repair-and-recovery#unfinished-publication-and-rollback).

If `openclaw` itself is missing, the old package is in
`.openclaw.package-backup-<pid>-<time>`. Check the `version` in its `package.json`, rename
the directory back to `openclaw`, and update again.

`package-backup-retention` means a leftover backup link could not be removed. Remove only
the link: `rm <link>` without a trailing slash, or `rmdir <link>` on Windows.

### Release directories on OpenClaw-owned prefixes

On macOS and Linux, installs from `install-cli.sh` and the service copy at
`<state dir>/npm` keep each release in `releases/<release>`. The package path
`lib/node_modules/openclaw` links to the active one. `openclaw update status` lists them.

- If that link is missing after a killed update, rename
  `lib/node_modules/.openclaw.release-link-*` to `lib/node_modules/openclaw`.
- If the service starts a path inside one release, run `openclaw gateway install --force`.

### Local packaged overrides

An update does not keep your edits to packaged `dist` files. Save them outside the
installation first, and reapply them afterwards.

When you first switch from a package to dev, you can carry them over:

```bash
openclaw update --channel dev --reapply-local-overrides
```

The edits are saved under `update-recovery/` in the state directory. If they conflict
with the new version, they stay there and are not applied. Remove the saved copy when you
no longer need it.

## Related

- [`openclaw update`](/cli/update)
- [Repair and recovery](/cli/update/repair-and-recovery)
- [Updating](/install/updating)
