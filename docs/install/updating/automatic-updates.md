---
summary: "The auto-updater, per-channel automatic behavior, and how update campaigns apply and report an update"
read_when:
  - You want unattended updates on a managed Gateway service
  - You want to control automatic updates of a headless node host
  - You need to know when an automatic update applies and how to postpone it
  - You are turning update checks or automatic updates off
title: "Automatic updates"
---

Automatic updates for headless nodes and managed Gateway services, including
when a new version can restart each process. Part of the [Updating](/install/updating) guide.

## Headless node updates

Long-running packaged headless nodes update automatically by default. This
includes foreground `openclaw node run` and installed node services. After its
first authenticated connection, the node checks for a newer release and repeats
the check hourly. Each later reconnect to the Gateway starts the next check
early, unless a check is already running. It prepares a separate copy of its program
files and dependencies, and activates it only when the node is idle. The global
CLI package and any Gateway using that package are not replaced by a node update.

Idle means the node no longer owns active commands, background execution,
terminal sessions, worker sessions, plugin work, pending output, or cleanup.
The node stops accepting new commands before activation so work cannot start
between the idle check and restart. Busy work can postpone the update
indefinitely. Automatic activations are at least 12 hours apart; this limit never
forces a busy node to restart.

Plugins must explicitly report that their retained work is idle. An older plugin
without the idle-work callback postpones automatic activation, even after its
last command returns. Update that plugin to a compatible version, or finish its
work and use `openclaw update` followed by a node restart.

The replacement process reconnects with the same identity, pairing, settings,
and launch options. The separate runtime changes program files, not the node's
state directory. Activation requires the candidate to reconnect successfully;
if startup fails, the launcher falls back to the previous runtime.
When a node starts, it keeps its own runtime, the selected runtime, one earlier
version for rollback, and any newer staged runtime under
`node-runtime/releases`, and removes older runtimes.

With Node.js on macOS and Linux, packages that advertise `byte-pipe-v1` use a private,
length-prefixed JSON stream between the launcher and node. This channel carries
bootstrap, readiness, and restart messages without transferring file descriptors.
Each message is limited to 1 MiB; queued writes are limited to 256 messages and
4 MiB. An invalid frame closes the channel, and loss of the launcher stops the
node. Bun, Windows, and installed packages without this capability keep native IPC.

If the node shares its state directory with a Gateway installed before node
automatic updates were introduced, update that Gateway once first. Older
Gateways reject a local node whose version differs from their own. Updated
Gateways accept a newer local node when its protocol is compatible, so later
node updates can leave the Gateway running at its existing version.

Automatic node updates require matching state and agent schema versions and an
exact match for the candidate's required database shapes. Matching numeric
versions alone is insufficient. A release that needs a migration or startup
repair is deferred with instructions to use the normal
[update workflow](/install/updating). The managed replacement consumes existing
state without running shared Doctor or startup repairs. The normal update
workflow owns those repairs, migration, and rollback, including coordination
with a Gateway sharing the state directory.

If shared state or client credentials later need repair, for example after a
restored state database, the managed node refuses to start and names the
installation that owns the state. Run `openclaw doctor --fix` with that
installation; the managed node retries automatically. An optional credential
metadata upgrade does not block the managed node; the owning installation
applies it the next time it starts or runs Doctor.

Native app nodes and private worker processes continue to use their existing
update owners. Source checkouts and `dev` installs also remain owner-managed.
Nodes follow `update.channel` for `stable` and `beta` releases; an
`extended-stable` pin never applies an update automatically.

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

The shared opt-outs `update.checkOnStart: false` and
`OPENCLAW_NO_AUTO_UPDATE=1` also disable node update checks and automatic
activation. `update.auto.enabled` controls Gateway updates; it does not control
this node-specific default.

To check the connected node's runtime version, run `openclaw nodes status --json`
from a CLI connected to its Gateway and inspect `nodes[].version`.
`openclaw --version` reports that CLI's installed version, which can differ
after a node update.

Installed node services must launch through `openclaw.mjs` (or `dist/entry.js`),
which starts the update supervisor. If an older service points directly at
`dist/index.js`, run `openclaw doctor --fix` on that node machine to repair its
entrypoint while preserving the installed connection options. A node started
through the old entrypoint logs a warning when automatic updates are enabled.

Look in the foreground node's stderr or its service logs for update preparation,
busy deferral, activation, and fallback messages. If an update is deferred for
schema migration or repair, stop the node with `openclaw node stop` (or end
the foreground `openclaw node run` command), run `openclaw update` on the node
machine, then start it again with `openclaw node start` or relaunch
`openclaw node run`. A running node keeps the state database open, so
`openclaw update` refuses while its service runs.

If the launcher reports a stale `node-runtime/activation.lock`, confirm that no
node update is running before removing the exact lock path from the message.
Then restart the node. Preserve the runtime selector and its recovery backup;
the launcher uses them to recover the previously selected runtime after an
interrupted activation.

## Auto-updater

Gateway automatic updates are off by default. Enable them in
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

You can also choose the update channel and enable automatic updates from
**Settings → Updates** (`/settings/updates`) in the Control UI.
**Check for updates** controls the existing `update.checkOnStart` setting.
When it is off, **Automatic updates** is disabled but keeps your saved preference;
turning checks back on resumes discovery and any enabled automatic-update policy.
This does not change your separate feature-statistics preference.
Recorded failures on that page include typed **Check status** and **Retry
update** actions when the connected Gateway supports them. See [Update
troubleshooting](/cli/update/repair-and-recovery) for reason codes, guided
recovery, CLI fallbacks, and diagnostics to collect.
For a `dev` git install, opening this page refreshes the tracked upstream and
shows whether the checkout is current, ahead, diverged, unavailable, or a
specific number of commits behind. It also shows exact and relative build,
verified install, and last-commit times. Existing checkouts show an unknown
install time until their next verified successful update.

Automatic installation requires a managed Gateway service that can hand off
the update and restart safely. A Gateway running directly in a terminal can
still show update hints, but it does not automatically replace its running
installation. Stop that Gateway, run `openclaw update`, and launch it again
afterward, or [install a managed service](/cli/gateway#manage-the-gateway-service) for
unattended updates.

| Channel           | Behavior                                                                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stable`          | After a built-in delay with a repeatable offset to spread the rollout, announces an update campaign.                                                                |
| `extended-stable` | Checks for a read-only update hint on startup and every 24 hours when `checkOnStart` is enabled. Never applies automatically.                                       |
| `beta`            | Checks on a built-in interval and announces an update campaign as soon as a newer release is available.                                                             |
| `dev`             | With `auto.enabled`, git installs check hourly. When upstream commits are available, the Gateway announces an update campaign pinned to the exact announced commit. |

### Choose an automatic-update schedule

In **Settings → Updates → Update schedule**, choose **Hourly (default)**,
**Daily**, **Weekly**, or **Custom cron**. Daily lets you choose an hour and
minute; weekly also lets you choose the day of the week. Times use the
**Gateway host's timezone**, not the browser's timezone.

Only one optional config field is stored for the schedule. For example, to start
automatic updates at 03:30 every Monday:

```json5
{ update: { auto: { enabled: true, schedule: "30 3 * * 1" } } }
```

To let an overnight update wait for an idle gap across a longer quiet window
instead of forcing after 15 minutes, pair `update.auto.schedule` with
`update.auto.window` (a duration between `15m` and `24h`, such as `"4h"`). It
extends the scheduled start window after each cron occurrence and sets the
forced-apply deadline to the end of that window (at least 15 minutes from
announcement). For example, to give a daily 04:00 update until 08:00:

```json5
{ update: { auto: { enabled: true, schedule: "0 4 * * *", window: "4h" } } }
```

Omit `update.auto.schedule` to keep the existing hourly cadence, including
startup discovery (without `update.auto.schedule`, `update.auto.window` has no
effect). A configured cron expression opens a
one-minute start window by default, or `update.auto.window` when set. Startup,
restart, and **Check for updates** do not catch up missed windows, though startup,
restart, or a scheduled check inside an active window can still start a campaign for the
remaining window. Changes take effect without restarting the Gateway. Invalid
cron expressions are rejected, keeping the saved schedule unchanged.

The schedule controls campaign starts, not completion time. Stable rollout
delay and jitter still apply; if a release is not eligible in one window, it
waits for a later one. Once announced, the idle/countdown policy below can
finish outside that start window. **Hold 1 h** and manual **Update Gateway** retain
their explicit override behavior. Changing the schedule or window cancels a pending
campaign (including an active hold) without interrupting an update already
applying; if a new window is currently open, a fresh campaign can start.

Cron timing uses the same owner as automations: nonexistent local times at
the spring daylight-saving transition are skipped, and repeated local times
run at their first occurrence. Missed windows after downtime or a forward
clock jump are skipped. This setting does not change headless-node updates,
manual updates, or extended-stable's read-only behavior.

### Update campaigns

When an automatic update is due, the campaign waits for active work to finish,
then starts a one-minute countdown. By default, once that countdown starts, new
work does not reset it or return the campaign to waiting. When
`update.auto.window` is set above 15 minutes, work observed during the countdown
returns the campaign to waiting until the next idle countdown or the deadline.
A 15-minute hard deadline (or the end of `update.auto.window` when paired with a
schedule) starts the update even if work remains, using the normal
restart drain and session-recovery path. Open terminal sessions do not defer the
countdown or apply. The Gateway restart ends these process-local PTYs, and
terminal sessions are not recovered afterward.

An admin can use **Hold 1 h** once to postpone the campaign and shift its hard
deadline (without shortening a longer `update.auto.window` deadline), or choose
**Update Gateway** from the sidebar update card or
**Update Gateway…** in **Settings → Updates**. For a `dev` git install, the campaign installs the exact
commit it announced. The displayed list previews up to five commits from that
fixed target and does not move if upstream `main` advances during the countdown.

### Owed plugin steps

An update can finish while it still owes
[plugin convergence](/cli/update/how-updates-run#owed-steps), for example when
plugin sync threw before it changed any plugin. With automatic updates on, the
Gateway retries that step for you. At the first eligible hourly check, or the
first eligible window of a configured schedule, when the registry's current
release for the channel is the installed version, the Gateway announces a
campaign for that same version.
The campaign uses the same idle wait, countdown, hard deadline, and **Hold 1 h**
as a normal update. A held retry resumes when the hold ends, even outside the
schedule window. It runs `openclaw update` for the installed version, which
converges plugins again and settles the step when convergence completes. The
core is not reinstalled.

This applies only to `stable` and `beta` package installs with a managed
Gateway service. It waits at least an hour after the recorded start of the
automatic update that installed the version, counted in elapsed time even when
schedule windows are closer together, and while any update is running. Just before it applies,
the Gateway checks again that the step is still owed and that no update is
running. If you settle the step first, for example with `openclaw update repair`,
the campaign ends without an update. A newer release replaces a pending or held
retry.

Each owed step gets one automatic retry per version. If the retry fails or still
owes the step, the Gateway does not retry it again; `openclaw update status`
keeps the warning. The next release, `openclaw update`, or
`openclaw update repair` can settle it. An owed post-plugin Doctor step does not
start a retry, because an update settles it only after changing plugins.

During the campaign, the Control UI shows the countdown without a target
version, since no newer version is available. To turn this off, turn off
automatic updates, or use either opt-out below.

Every failed apply ends the campaign so the UI does not remain on
**Updating…**. Failures after a managed-service handoff starts are also recorded
in the restart sentinel and surface after the Gateway returns.

When automatic runs for the same target keep failing the same way, the Gateway
backs off instead of retrying every hour. Two identical activation failures
(Doctor, post-update verification, or Gateway startup on the new version) pause
automatic updates for that target. Other identical failures, such as a refusal
before anything changed, retry after 1 hour, then 2, 4, 8, and 16 hours, and then
once a day. The Gateway log names the next attempt time. A new release, a
successful update, or a manual `openclaw update` resets the backoff.

`update.checkOnStart: false` disables all automatic update checks, feature
statistics, and update notices, even when `update.auto.enabled` is `true`.
`OPENCLAW_NO_AUTO_UPDATE=1` also disables automatic checks and applies.
With either opt-out, Gateway startup does not probe Git or package managers for
installation details. When checks are enabled, discovery starts with the first
scheduled check. Explicit update and status requests still discover installation
details on demand.
External-supervisor mode disables automatic applies; startup update hints can
still run unless `update.checkOnStart` is also disabled. See
[Usage telemetry and update checks](/gateway/telemetry) for the information
sent by the daily check and optional anonymous feature statistics.

Disabling checks also cancels unfinished discovery and its campaign; a late
response from the previous settings cannot start an update afterward.

Gateway shutdown or replacement cancels unfinished update discovery and waits
for its Git processes and temporary preflight cleanup to settle. Updates already
handed off to the managed service updater remain under that separate updater’s
control.

The gateway also logs an update hint on startup (disable with
`update.checkOnStart: false`). Stored extended-stable selections use this
read-only hint path and the existing 24-hour hint interval, but never invoke
automatic installation, handoff, restart, stable delay/jitter, or beta polling.

Package-manager updates requested through the live Gateway control-plane
(`update.run`) do not replace the package tree inside the running Gateway
process. On managed service installs, the Gateway starts a detached handoff
that runs the normal `openclaw update --yes --json` CLI path. The old Gateway
keeps serving through candidate validation; the helper parks it only for
activation. The CLI swaps the package, applies required migrations, refreshes
service metadata, starts and verifies the Gateway, and recovers an
installed-but-unloaded macOS LaunchAgent when possible. If the Gateway cannot
make that handoff safely,
`update.run` reports a safe shell command instead of running the package
manager in-process.

When `update.run` has a routable chat session, the Gateway sends an update
acknowledgement before starting the handoff or in-process update. It waits up to
10 seconds for delivery; a failed chat send does not block the update. The RPC
response includes `ackDelivered` so clients can distinguish a delivered
acknowledgement from an unavailable or failed route. Restart, verification,
and completion notices follow the durable run state, as described in
[From chat](/install/updating#from-chat).

The Control UI includes its active session in the update request. Any run with an
existing internal/webchat origin session receives its report in that session's
transcript, whether or not the caller supplied a delivery context. Sessions with
an external delivery route receive a durable notice in that channel. Updates
without an originating session send their notice through the system main
session's external route when available. Otherwise, recovery keeps the
system-session wake without an outbound chat notice. Session-less recovery never
resumes a supplied continuation as another chat's turn.

The Control UI sidebar update card shows **Update Gateway** when it will start
this `update.run` flow directly. This covers browser-hosted Control UI, remote
Gateways, and manually managed local Gateways.

Manual updates started from the Control UI always ask first. The first click on
the sidebar update card or on **Settings → Updates → Update Gateway…** opens a
confirmation titled **Update and restart?**, naming the target, the installed and
available versions when known, and the restart impact. It sends nothing until you
choose **Update and restart**.
Cancel, Escape, and dismissing the dialog leave the Gateway untouched. Automatic
campaigns, the CLI, and `update.run` API clients are unaffected.

After confirmation, the dialog shows the live phase list, step details, and
verification results. It stays open during restart and resumes from the Gateway's
run record after reconnecting. Success and failure both leave a final report in
the dialog and **Settings → Updates**. See [Control UI updates](/web/control-ui/settings#updates).

In the signed macOS app, a local app-owned Gateway changes that card to
**Update Mac app + Gateway**. Sparkle updates the app first; after relaunch, the
app runs `openclaw update --tag <app-version> --json`, restarts its Gateway,
and verifies health in a setup-style progress window. The window appears only
when that managed Gateway needs update, repair, or installation; app-only updates relaunch
directly into the app. Failure details stay visible with Retry, [Update guide](/install/updating), and
[Get support](https://community.openclaw.ai/) actions. The app never uses this coordinated
path for a remote or externally managed Gateway, never downgrades a newer
Gateway, and never overrides an `extended-stable` channel pin.

When the update succeeds, the app queues a one-time welcome event for the most
recent top-level direct session with a real user/channel interaction. Cron runs,
heartbeats, and background-only session updates do not move that selection. In
remote mode, the app updates only its local Mac node runtime and sends the event
only when the connected remote Gateway is at least as new as the app.
