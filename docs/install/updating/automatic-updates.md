---
summary: "Turn automatic updates on or off, set a schedule, and see when an update restarts the Gateway or a node"
read_when:
  - You want unattended updates on a managed Gateway service
  - You want to control automatic updates of a headless node host
  - You need to know when an automatic update applies and how to postpone it
  - You are turning update checks or automatic updates off
title: "Automatic updates"
---

Headless nodes update automatically by default. Gateway automatic updates are off by
default. Part of the [Updating](/install/updating) guide.

## Headless node updates

Installed node services and foreground `openclaw node run` check for a new release
after they connect, then hourly. The node downloads it separately and switches to it
when idle. A node update does not change the global `openclaw` package or any Gateway.
A node that the Gateway refuses because their protocols no longer match also checks for a
compatible release.

- The node waits for commands, terminals, worker sessions, and plugin work to finish. A busy node can postpone the update indefinitely.
- Automatic restarts are at least 12 hours apart.
- Identity, pairing, settings, and launch options stay the same.
- If the new version cannot reconnect, the node goes back to the previous one.
- Nodes follow `update.channel` for `stable` and `beta`. They do not update automatically on `extended-stable`, `dev`, or source checkouts. Native app nodes update with their app.

To opt out, set this on the node machine:

```json5
{
  nodeHost: {
    autoUpdate: {
      enabled: false,
    },
  },
}
```

`update.checkOnStart: false` and `OPENCLAW_NO_AUTO_UPDATE=1` also turn node updates off.
Opting out only stops future updates; to leave a newer version the node already installed, run `openclaw update` on that machine and restart the node. If the update says that the node keeps its newer version, run the command it prints. Use this only for nodes that start from the `openclaw` installation you update. For `npx`, see [Update a node by hand](#update-a-node-by-hand).
`update.auto.enabled` controls only the Gateway.

### Update a node now

In the Control UI, open New Session and point to a device that runs an older OpenClaw
version than the Gateway or needs an update, then select **Update**. An older device that
is still compatible stays available for chats. The device downloads the release right away, without waiting for the
next hourly check or the 12-hour gap between restarts. A node service whose installed `openclaw` package predates
this feature keeps the 12-hour gap for this button too, until you update that package once. The device still waits for active work to
finish, and it still refuses a release that would change the state database schema.

The device installs the Gateway's version when that version is published, newer than its
own, and allowed on its `update.channel`. Otherwise it installs the newest release on its
channel. If an automatic update is already downloading or waiting, the device uses that one.
It never downgrades. If the new version cannot reconnect, the device goes back
to the previous one and the tooltip shows why. If the new version runs but cannot be saved
for the next start, the tooltip says that the next start may use the previous version.

For a device that needs an update but cannot update itself, the tooltip shows terminal
commands instead. This happens, for example, because it runs an older OpenClaw version, a native app, or a limited
`--commands` list. If updates are turned off on the device, the request fails and names
the setting.

To check a node's running version, run `openclaw nodes status --json` against its Gateway
and read `nodes[].version`. `openclaw --version` shows the installed CLI version, which
can differ.

### Update a node by hand

Run these on the node machine, with the same profile, `OPENCLAW_HOME`, `OPENCLAW_STATE_DIR`, and `OPENCLAW_CONFIG_PATH` as the node.

**Service, with `openclaw` installed.** Run the last command even if the update fails, because the node stays offline until you do:

```bash
openclaw node stop
openclaw update
openclaw node start
```

If `openclaw update` says that a newer OpenClaw release wrote the database, install the version it names or a newer one with the package manager you used for OpenClaw. Then reinstall the service, which also starts the node. With npm (omit `--allow-scripts=openclaw` on npm 11.15 and earlier):

```bash
npm install -g openclaw@<version> --allow-scripts=openclaw
openclaw node install --force
```

For pnpm or Bun, replace the first command with [the one for your package manager](/install/updating/update-methods#alternative-manual-npm-pnpm-or-bun). A second npm on the machine can have a different global folder, so use the one that installed OpenClaw.

If you installed the service with `--auth-from-env`, set the same credentials in the environment and add that flag again.

**Service added with `npx`.** A node can share the Gateway's copy of OpenClaw in the same profile and state directory. If the installer says they share a copy, it stops before replacing it.

To update both, update the Gateway first. Then run the node command below with the same version.

- If a Linux system service runs the Gateway, ask its administrator to update or repair the existing installation and restart the service. Skip `gateway install --force`, which installs a user service.
- Otherwise, for a Gateway installed with `npx`, run `npx -y openclaw@latest gateway install --force`. This restarts the Gateway.

To keep the Gateway on its current version, use that exact version instead of `latest` for the node. If the shared copy needs repair, follow the steps above at that version, then retry the node command.

For a node with its own copy, run only the node command. You can replace `latest` with `beta` or an exact version.

```bash
npx -y openclaw@latest node install --force
```

Pairing, the Gateway address, the name, session hosting, saved Cloudflare Access credentials, the `NODE_EXTRA_CA_CERTS` file path, and the `NODE_USE_SYSTEM_CA` setting are kept. To use another CA file or change the system CA setting, set that variable when you run the command. If you installed the service with `--auth-from-env`, set the same credentials in the environment and add that flag again.

On Linux, the node keeps a proxy you set in the shell with `OPENCLAW_PROXY_URL`. If an older installation uses a different proxy from the one in `.env` or `gateway.env`, set the one you want in the shell on the first reinstall. On macOS and Windows, the service uses the current environment each time you reinstall.

To stop using the [proxy](/security/network-proxy), first remove `proxy.proxyUrl` from config and `OPENCLAW_PROXY_URL` from the state directory's `.env` if present. If you use the default state directory, also remove `OPENCLAW_PROXY_URL` from `~/.config/openclaw/gateway.env` if present. Then clear the service's saved value with `OPENCLAW_PROXY_URL= npx -y openclaw@latest node install --force`.

**Node in a terminal.** Stop it there, run `openclaw update`, then run `openclaw node run`. If the update says that a newer release wrote the database, install that version with your package manager as described above instead, but don't reinstall the service. Repeat other options such as `--session-host`, but leave out pairing codes and join links: the pairing is saved. If you started it with `npx`, skip `openclaw update` and run `npx -y openclaw@latest node run`.

**OpenClaw app.** Update the app.

If the update succeeds but the Gateway still asks for one, the Gateway may need a newer
release than the device's `update.channel` offers. Wait for that release. If you accept
prereleases on the device, you can use `openclaw update --channel beta` in the steps above instead (with `npx`: `openclaw@beta`).

### When a node update does not apply

The node's stderr or service log shows why an update is waiting or was rolled back.

| Problem                                                      | What to do                                                                                                                                                                                        |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The release needs to migrate or repair the state database    | [Update the node by hand](#update-a-node-by-hand).                                                                                                                                                |
| A plugin does not report that it is idle                     | Update the plugin, or finish its work and [update the node by hand](#update-a-node-by-hand).                                                                                                      |
| The node refuses to start and names an installation          | Run `openclaw doctor --fix` with that installation. The node retries by itself.                                                                                                                   |
| The service points directly at `dist/index.js`               | Run `openclaw doctor --fix` on the node machine.                                                                                                                                                  |
| A Gateway on the same state directory rejects the newer node | Update that Gateway once.                                                                                                                                                                         |
| The Gateway refuses the node and it does not update itself   | Check that node updates are on and that the last update was more than 12 hours ago. Otherwise the installed `openclaw` package may be too old: [update the node by hand](#update-a-node-by-hand). |
| A lock message for `node-runtime/activation.lock`            | The node clears a lock left by a crash. If the message stays, confirm that no node update is running, remove the exact path from the message, and restart the node. Keep the other files there.   |

## Auto-updater

Turn on Gateway automatic updates in **Settings → Updates** (`/settings/updates`), or in
`~/.openclaw/openclaw.json`:

```json5
{
  update: {
    channel: "stable",
    auto: {
      enabled: true,
    },
  },
}
```

| Key                    | Default | Effect                                                                                                                     |
| ---------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| `update.auto.enabled`  | `false` | Installs updates automatically.                                                                                            |
| `update.auto.schedule` | hourly  | Cron expression for when an update may start.                                                                              |
| `update.checkOnStart`  | `true`  | `false` turns off all automatic checks, update notices, and feature statistics, even when `update.auto.enabled` is `true`. |

`OPENCLAW_NO_AUTO_UPDATE=1` also turns off automatic checks and updates. See
[Usage telemetry and update checks](/gateway/telemetry) for what the daily check sends.

With automatic updates enabled, both a [managed Gateway service](/cli/gateway#manage-the-gateway-service)
and a Gateway running in a terminal can install an eligible update and restart.
For update hints without automatic installation, leave `update.checkOnStart` on
and set `update.auto.enabled` to `false`.

<Warning>
Do not make `openclaw gateway run` the command that a detached `tmux` or `screen`
session starts, as in `tmux new-session -d "openclaw gateway run"`. The first update
in that session succeeds, but the session can close and the Gateway can stop with it.
This was confirmed with `openclaw update` from 2026.12.16; automatic updates restart the
Gateway the same way.

If the Gateway is down after an update, run the same `openclaw gateway run` command
again, with the profile and options you used before. To prevent this, use a [managed Gateway service](/cli/gateway#manage-the-gateway-service),
or open a shell in `tmux` or `screen` first and run the command there.
</Warning>

A Gateway under an external supervisor only shows update hints. Follow the
[external supervisor update workflow](/cli/gateway/restart-and-supervision#external-supervisors)
to stop the Gateway, replace OpenClaw, and start it again through the supervisor.

| Channel           | Behavior                                                                     |
| ----------------- | ---------------------------------------------------------------------------- |
| `stable`          | Updates after a built-in rollout delay.                                      |
| `extended-stable` | Shows a hint on startup and every 24 hours. Never updates automatically.     |
| `beta`            | Updates as soon as a newer release is found.                                 |
| `dev`             | Git installs check hourly and update to the exact commit that was announced. |

### Choose an automatic-update schedule

In **Settings → Updates → Update schedule**, choose **Hourly (default)**, **Daily**,
**Weekly**, or **Custom cron**. Times use the **Gateway host's timezone**, not the
browser's. For example, to start updates at 03:30 every Monday:

```json5
{ update: { auto: { enabled: true, schedule: "30 3 * * 1" } } }
```

- Changes apply without a restart. Invalid cron expressions are rejected.
- A window lasts one minute. Missed windows are skipped, not caught up.
- The schedule sets when an update may start, not when it finishes. A stable release still in its rollout delay waits for a later window.
- Changing the schedule cancels a pending update, but not one that is already applying.
- The schedule does not affect manual updates or headless nodes.

### Update campaigns

When an update is due, the Gateway waits for active work to finish, then starts a
one-minute countdown. After 15 minutes it updates even if work is still running.

<Warning>
Open terminal sessions do not delay the update, and the restart ends them. They are not
recovered.
</Warning>

An admin can postpone the update once with **Hold 1 h**, or start it immediately with
**Update Gateway** in the sidebar card or **Settings → Updates**.

If the same version keeps failing the same way, the Gateway waits longer between attempts,
up to once a day. If a new version fails to start twice in the same way, automatic updates to it pause. The
Gateway log names the next attempt. A new release, a successful update, or a manual
`openclaw update` resets this.

### Owed plugin steps

An update can finish while a [plugin step](/cli/update/how-updates-run#owed-steps) is still
owed. On `stable` and `beta` package installs with automatic updates on, the Gateway retries
it once per version, with the same countdown and **Hold 1 h**. The Control UI shows that
countdown without a target version. If the retry fails, `openclaw update status` keeps the
warning; run `openclaw update` or `openclaw update repair`.

### Updates from the Control UI

**Update Gateway** in the sidebar card or **Settings → Updates** first asks **Update and
restart?**. Nothing happens until you choose **Update and restart**. The dialog then shows
progress, stays open through the restart, and ends with a report. If an update fails, the
page offers **Check status** and **Retry update**. See
[Control UI updates](/web/control-ui/settings#updates) and
[Update troubleshooting](/cli/update/repair-and-recovery).

If the Gateway cannot update itself safely, `update.run` returns a shell command to run
instead. Its response includes `ackDelivered`, which tells a client whether the chat
acknowledgement was delivered. For chat notices, see [From chat](/install/updating#from-chat).

### Updates from the macOS app

When the signed macOS app owns the local Gateway, the card shows **Update Mac app + Gateway**.
The app updates first, relaunches, then updates and restarts its Gateway. If that fails, the
window offers Retry, this guide, and [Get support](https://community.openclaw.ai/).

The app never updates a remote or externally managed Gateway this way, never downgrades a
newer one, and never overrides an `extended-stable` channel.

## Related

- [Updating](/install/updating)
- [Update recovery and rollback](/cli/update/repair-and-recovery)
- [Release channels](/install/development-channels)
