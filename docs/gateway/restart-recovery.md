---
doc-schema-version: 1
summary: "Gateway restart recovery for interrupted root executions and recorded yield waits"
read_when:
  - You want to know what happens to agent work when the Gateway restarts
  - A restart interrupted an agent, sub-agent, or background process
  - You are checking shutdown or post-update behavior
title: "Restart recovery"
---

A graceful Gateway stop or restart records which sessions are working or waiting,
then aborts executing work promptly, including accepted turns still preparing their
runtime. At the next startup, each interrupted root execution gets one ordinary
system input asking the agent to inspect current state and continue. The transcript
remains the agent's context; the Gateway does not reconstruct or replay the old
execution, and external effects are not guaranteed exactly once.

Recorded yield waits stay parked when their wake source survives. A lost source
settles a sub-agent with a visible failure, and its completion wakes the requester.
A root with no remaining child settlement or delivery receives the ordinary resume
input instead.

Resumed work runs as the original requester. Startup revalidates the requester's
recorded authentication source and current session access before admitting the
continuation. A session owner, another participant, or an administrator cannot
replace a missing, revoked, or unavailable source. Those runs record a visible
refusal in the conversation and need a new message.

If the Gateway cannot check that access yet, for example while OpenClaw ID is still connecting,
the interrupted work stays saved and continues when the check succeeds. Until then, new messages
from the app return an "unavailable" error; send them again later, or use Stop in the app to end
the interrupted work. Messages from connected channels, including `/stop`, wait until the check
succeeds.

## What survives a restart

| State                                                           | Behavior                                                                                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Conversations and transcripts                                   | Remain in the per-agent SQLite database                                                                |
| Running root session at graceful shutdown                       | Receives one resume input at the next startup                                                          |
| Root session left unfinished by a crash                         | Receives the same single resume input at the next startup                                              |
| Accepted user input still queued when the process stops         | Runs after root resume admission, in FIFO order, with its original source limits and current authority |
| Running sub-agent at graceful shutdown or after a crash         | Resumes itself; its parent is woken once when the resumed run ends                                     |
| Sub-agent waiting for a free slot at graceful shutdown          | Starts with its task after restart and reports to its parent once                                      |
| Running sub-agent whose resume is refused or over budget        | Stops; its parent is woken once with an interrupted outcome                                            |
| Session parked in `sessions_yield` with a surviving wake source | Keeps its recorded wait, including dashboard roots; no startup model request                           |
| Yielded requester whose descendants were stopped                | Receives the root resume input to reconcile their work                                                 |
| Yielded sub-agent whose external continuation source is gone    | Closes with a recorded, visible failure; its requester receives the child settlement                   |
| Background process                                              | Interrupted root resumes; finished root gets a lost-process exit notice if notifications are enabled   |
| Already-produced outbound messages and media                    | Keep the existing delivery queue and delivery reconciliation                                           |
| Scheduled jobs                                                  | Keep cron's own scheduling, catch-up, and interruption policy                                          |
| ACP or external-harness session                                 | Keeps its harness owner's restart policy                                                               |
| Update outcome                                                  | Remains a passive report in the originating conversation                                               |
| Gateway terminal PTY                                            | Ends with the old process                                                                              |

A session counts as running when its own agent loop or a descendant sub-agent is
running. Idle and finished sessions, cron occurrence sessions, and
ACP/external-harness sessions are not marked. Scheduled automation keeps its cron
owner even when it runs in an ordinary conversation; cron owns retry and next-tick
behavior.

A command turn (`openclaw agent --deliver`) whose final reply was already handed
to delivery before shutdown is not resumed. Startup records it as
`reply-completed` and settles the session as finished, with no interruption note
on the next turn; the delivery queue still owns any reply that was not yet sent.

The restart marker is a private field on the session entry. Requester sources and
limits are not included in chat history or model messages.

If the Gateway stops while an agent is processing a subagent result, the agent
continues from the result already saved in its chat history. If the interrupted
turn left a managed workspace pending, the recovery input waits for preparation to
finish. Setup scripts require the recovered caller's current administrator
authority, and setup failures produce the ordinary actionable error. The marker
stays durable until the resumed turn is admitted, so another restart during
preparation recovers it again.

The recovery input stays in the agent transcript but is hidden from the Control
UI chat feed. The continued answer appears as its own turn. The separate update
outcome (`restart-sentinel`) remains visible with any actionable failure guidance.

### Crash recovery

A crash or `SIGKILL` cannot write shutdown markers. Startup instead recovers runs
that were accepted and unfinished when the previous Gateway process ended
unexpectedly. Plain chat input becomes recoverable when it is accepted; commands
such as `/goal` or skill rewrites become recoverable when their runs start. A plain
message that a hook ends without starting a run can keep its marker and be retried
after a crash. Older
orphaned root runs, and roots with missing boot history, receive an interruption
notice in their chat instead. Files, external actions, and tool effects may already
have changed, so the agent checks them before repeating work.

When you start Import from Memory in the dashboard, the Gateway records your
sign-in and selected Memory sources. After a crash, it checks your current access
before continuing the import in the same chat. A running sub-agent uses the
requester saved at spawn. Task and dashboard chats save the original sign-in when
the turn starts. If the original sign-in is missing or access has ended, the chat
shows a refusal. A marker that names a completed run is cleared without starting a
turn.

The restart-loop breaker (three unclean boots within five minutes) is the crash
resume budget. While it is tripped, interrupted roots receive a chat notice and
crashed sub-agents wake their parents once with an interrupted outcome. Graceful
shutdown markers still resume.

### Startup order and logging

Startup recovers each agent database independently. An unavailable database logs
`resume deferred: agent database unavailable` with its agent ID and does not block
other agents. Recovery runs before the same session accepts fresh input; a new
message to a recovering session waits until its resume input and retained queued
inputs are in place. Gateway readiness does not wait for recovered turns to enter
their queues. Catalog and read-only methods such as `models.list`, `mentions.list`,
and `sessions.github.options` use their own data owners' readiness. Startup retries
in the Control UI back off from 500 milliseconds to eight seconds.

The Gateway logs an outcome for each recovery candidate under `restart-resume`.
`waiting-for-access` means the person’s access cannot be checked yet.
The summary counts resumed, skipped, and parked sessions, and includes `pendingShellCalls`
when interrupted shell calls remain unresolved at startup. A resumed outcome means
the continuation input was accepted. A parked outcome identifies a surviving yield
wake. Skipped outcomes distinguish a completed run, a superseded marker, and an
interrupted run outside the legacy recovery rules. Markers resolvable from saved
session metadata are settled first in each session store. The Gateway checks up
to four admissions at a time; conversations with a waiting requester, including
one that gets a new message during recovery, go first. Each group follows arrival
order, and every fourth admission takes the oldest ready candidate across both.
Resumed turns then wait for normal execution capacity. If the session store cannot be
read after a short retry, the Gateway logs the failure and keeps the markers for
the next restart.

### Resume scope

A supervisor can limit resume to a boundary it chooses by setting
`OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE` to an opaque token, for example one per
deployment. Each marker and accepted run records the token. Startup resumes only
work recorded under the current token, including crash recovery, parked yields,
legacy upgrade cycles, child completion wakes, and queued input left by a crash.

Work from another token, or with no token while one is set, is not resumed. Its
marker is cleared, its queued input ends without running (the sender sees that the
Gateway restarted before it ran), its child completions do not wake it, and the
startup summary counts it as `scope-changed`. Runs started before the supervisor
first set a token carry none, so the first start with a token ends them this way.
Without the variable, every graceful restart resumes as described above.

### Upgrade from legacy recovery

On the first upgrade from a version with legacy main-session recovery, startup
adopts an unsettled cycle only when the entry has `abortedLastRun: true`, status
`interrupted`, and an `updatedAt` within the six hours before this process started.
Stale, future-dated, settled, `done`, and `killed` entries do not resume. An
installation stopped for longer than six hours before upgrading loses this one-time
resume; send a new message to continue.

On upgrade from the retired restart-recovery subsystem (through 2026.10.9),
startup and `openclaw doctor --fix` repair tombstoned root sessions. The repair
backs up the original database and warns with the session key. Pending final
delivery is retired with an unknown outcome rather than replayed; its content
remains in the backup. Eligible roots receive one ordinary resume input. When
retained ownership does not match the tombstone's recorded run, Doctor names the
session and asks you to inspect it against the transcript before repairing. For
unmatched sessions that are terminal or archived with no live execution,
`openclaw doctor --fix` backs up and retires the legacy fields without resuming
them; startup reports one count per agent.

## Unexpected exits

The Gateway records each run in its SQLite boot lifecycle. A graceful stop,
drained `SIGTERM`, deployment handoff, or planned update restart closes the run. If
the next startup finds that its predecessor did not close, it records one unexpected
exit and logs `previous Gateway run ended unexpectedly`.

The last ten crash records appear in `openclaw gateway status`, the `health` and
`status` RPC results, local or authenticated `/readyz` details, and the Control
UI's Debug health and status snapshots. Doctor shows a **Fix now** warning for any
crash in the last 24 hours, or at least three in the last seven days. This
diagnostic does not trigger a repair or restart. An unauthenticated remote
readiness probe does not disclose it.

Records include the previous PID, start time, and available version, build,
runtime, and heartbeat facts. After startup, the Gateway asks the supervisor for
exit evidence:

- **systemd**: reads the previous service run's exit record, also in external
  supervisor mode when systemd launched the Gateway directly. If the service
  account cannot read it, the warning gives the previous systemd invocation ID so
  you can look it up in the journal. It also checks for the main-thread stall
  marker below.
- **launchd**: records the daemon's last exit status and reason.

Missing evidence stays `cause unknown`.

Installed supervisors restart the process using their own retry and crash-loop
limits. Foreground `openclaw gateway` does not restart itself. See
[Gateway service and process troubleshooting](/gateway/troubleshooting/gateway-service-and-process#unexpected-gateway-exits)
when crashes repeat.

## A wedged main thread

If the Gateway main thread makes no progress for five continuous minutes, a stall
observer writes `main-thread stall recovery:` to the service's stderr log, including
the PID, elapsed time, threshold, and `signal=SIGKILL`, then kills the process.
Every successful heartbeat resets the deadline. After host sleep, the observer
starts a fresh window. This bound is fixed, with no configuration option.

Systemd, launchd, and the macOS app's child supervisor restart the Gateway, and
eligible runs follow crash recovery. A foreground Gateway or `gateway:watch` needs
an external supervisor to restart automatically.

Look for preceding `main-thread stall in progress:` lines for JavaScript profile
evidence when the runtime supports it; Bun and native stalls may only have the
heartbeat diagnostic. These lines go directly to stderr: use the systemd journal,
launchd stderr log, or macOS app Gateway log rather than only `openclaw logs`.
Recovery is suppressed while an inspector is enabled, including debugger pauses,
and when startup profiling or coverage flags conflict with diagnostics.

<a id="graceful-restarts-drain-first" />

## Graceful shutdown

Once a stop or restart is committed, the Gateway stops admitting requests and
starting or restarting channels, records running sessions, and aborts active
runs. A long model stream, tool call, or background process does not get a full
run-completion drain. Interrupted embedded runs get about two seconds to deliver
their terminal partial reply; accepted transcript writes still drain. Sub-agent
settlement has a ten-second cap. Optional session preview backfill stops; the next
Gateway rebuilds missing previews.

Requests the Gateway did not accept before admission closed receive the ordinary
retryable restart error. Clients keep their submission IDs and reconnect normally.
A disconnected RPC may already have done its work; clients reconcile the existing
receipt rather than replaying arbitrary RPCs.

A plain stop (`SIGTERM` or `SIGINT`) during an in-process restart makes the Gateway
finish shutdown and exit instead of starting again. A duplicate `SIGTERM` during
shutdown is logged once and ignored. Managed update handoffs keep their own stop
handling.

Reversible suspension through `gateway.suspend.*` does not mark or abort sessions.
Preparation with `drain: true` can become ready once persistence is clear; the
committed stop or restart performs the abort.

### Shutdown logs and exit status

Shutdown warns when connection cleanup exceeds five seconds and, after ten seconds,
lists pending maintenance work by producer without session keys or content. Final
cleanup failures are reported as shutdown failures; earlier grace warnings appear
separately as `warnings`. Agent databases that take at least 500 ms to close log
`agent database close settled` with the agent ID and a short hash of the database
path. For an updated Gateway, collect these at the handoff after deployment,
because the outgoing release runs shutdown.

Completed cleanup exits with status `0`; required persistence failures exit
non-zero. A runtime that still owns resources is never reused for an in-process
restart. When pending state writes remain, the Gateway logs
`state custody release is waiting for restart.close.persistence` and waits for them
until the hard deadline. If leaked handles keep the process alive one second after
cleanup, it prints the active resource and handle types to stderr. On Linux and
macOS, a stop with status `0` then ends with `SIGTERM`, which supervisors count as a
clean stop. A recorded cleanup failure with status `1` ends with `SIGUSR2` after one
second. A hung exit ends with `SIGKILL`, and stderr names the pending close steps.
Windows and non-zero statuses keep the report only.

### Maintenance custody observations

Gateway `status` reports its `shutdownBudget`, `activeWork` counts, and a separate
`writeCustody` array. Suspension preparation and status responses can include
`writeCustody` entries with `phase` and `count`, covering migration, backup,
coordinator writes, session lifecycle mutation, and terminal persistence. Ordinary
root requests and cron runs do not by themselves imply write custody. Counts can
overlap. A running Gateway keeps its shutdown behavior until restarted; installing
new files does not change it.

### Systemd stop deadlines

The Gateway reads the running unit's effective `TimeoutStopUSec`, including
drop-ins, and caps cleanup to the remaining stop budget. OpenClaw-managed units
request `TimeoutStopSec=330`; this is an outer safety allowance, not a request to
wait for agent work to finish.

Use `KillMode=mixed` so systemd's initial stop signal reaches the Gateway rather
than every child runtime. `openclaw doctor --fix` and updates refresh outdated
generated unit policy; operator-owned drop-ins remain your responsibility. Inspect
them with:

```bash
systemctl --user cat openclaw-gateway.service
systemctl --user show openclaw-gateway.service -p TimeoutStopUSec
```

Omit `--user` for a system service. If inspection fails, the Gateway logs a warning
and uses a conservative fallback budget. See [Linux services](/platforms/linux).

### Launchd stop deadlines

The macOS Gateway reads the loaded job's effective `exit timeout` with
`launchctl print`. The loaded job, not the plist on disk, sets the deadline.
Editing a plist or using `launchctl kickstart -k` does not reload it; service
replacement does.

Generated LaunchAgents request `ExitTimeOut=330`. Doctor can migrate the retired
20-second generated template after backing it up, but preserves customized values.
A launcher can impose a shorter deadline, so inspect the loaded job. See
[macOS Gateway](/platforms/macos).

## Host sleep and process freezes

When a Gateway host wakes from sleep, a virtual machine resumes, or the process
continues after a long pause, the Gateway detects the freeze within about 30
seconds. It restarts channel connections once tracked Gateway work is idle, then
refreshes cached health and presence. A busy Gateway defers only the channel
restart.

Sleep and backward clock changes do not by themselves revoke state ownership. A
Gateway lock that was removed or replaced during the gap, or that cannot be
renewed, stops state access.

The macOS app and Linux companion suspend a local Gateway before the host sleeps
and resume it after wake. Remote Gateways are not suspended. A deliberate
suspension through `gateway.suspend.*` is reversible: it neither writes restart
markers nor aborts running sessions.

## Recovery after a failed update

After a failed interactive update or repair, OpenClaw finishes cleanup and any
service recovery, then opens [`openclaw triage`](/cli/triage). Triage starts the
first directly launchable coding agent in this order: Claude Code, Codex, OpenCode,
then Pi. It passes the captured failure and installation paths and asks the agent to
diagnose, repair, and verify the installation. The agent keeps its normal
authentication, sandbox, and approval settings.

For a failed Control UI or unattended update, use the command printed on the
Gateway host, or run triage there with the same OpenClaw profile and state/config
paths. Use `--agent` to select a coding agent:

```bash
openclaw triage
openclaw triage --agent codex
```

JSON, `--yes`, and non-interactive update invocations collect diagnostics without
starting a coding agent. `openclaw triage --non-interactive` does the same.
`--update-result <path>` includes an updater's saved failure artifact. Printed
handoff commands keep installation selectors and use PowerShell on Windows or POSIX
shells on macOS, Linux, and WSL.

### Validation and activation

Staging and validation run while the old Gateway serves. The candidate runs Doctor
lint, config and plugin planning, and an isolated canary boot against copied
configuration and database snapshots. A validation failure can enter
[bounded unattended repair](/install/updating#unattended-repair-on-your-own-inference)
while the old Gateway keeps serving. Activation requires the failed check to pass;
otherwise the candidate is discarded. An `already-current` no-op never stops the
Gateway. Older targets without migration continuation use the
[downgrade finalization path](/install/updating#roll-back-a-package-install).

The activation window contains the swap, required live migrations, and service
start. Plugin download and sync run while the Gateway serves. A changed plugin
snapshot adds a second activation window for full Doctor migrations, restart, and
verification.

After activation, the updater verifies that the managed service is running and owns
its port, the hello handshake matches the expected version/build, health checks
pass, plugins and channels are healthy, and `/readyz` returns HTTP 200. Update
verification does not use model inference. Startup gets the update's per-step
`--timeout` budget (1800 seconds by default). When an older updater invokes the new
CLI without that budget, the candidate uses its five-minute startup watchdog. An
exhausted wait reports the last startup phase. Standalone restarts use the
[progress-gated readiness wait](/cli/gateway/restart-and-supervision#restart-the-gateway).
Verification facts and measured downtime go to the
[update run report](/cli/update#run-history-and-reports).

### Rollback

When a package fails verification and the shared and per-agent SQLite `user_version`
values and configuration content are unchanged, the updater restores the previous
package, command shim, service definition, and config writer stamp, starts that
runtime, and verifies it again. The run finishes `rolled-back`, with the failing
check as the reason. See [Automatic rollback](/install/updating#automatic-schema-neutral-rollback).

If configuration or a schema version changed, rollback is refused
(`state-migrated-no-rollback`) and the updater attempts bounded repair on the
installed candidate. An unavailable schema comparison also prevents rollback
(`rollback-state-unverified`). Code rollback cannot reverse state migrations. Git
activation failures before live migrations can restore the previous source and
build; later Git failures keep the candidate for diagnosis.

An update failure does not authorize a candidate restart, and a blocking Doctor
result is not a restart grant. During post-activation repair, the updater starts or
restarts a stopped or unhealthy service once after each repair turn, then reruns
verification. If rollback already restored the previous release, successful repair
finishes `rolled-back` and the command still exits nonzero. The repair agent cannot
issue service lifecycle commands.

Updater exit code `79` keeps the Gateway parked only when the previous generation
cannot be safely restored and verified. When the updater restored it across
unchanged configuration and schemas, the helper starts and verifies it instead
(service liveness, version/build, plugin activation, and channel health, but not a
separate `/readyz` check). Missing recovery proof, migrated state, or failed
restoration requires repair before restart. A cancellation before package mutation
can restore the original service only after it passes the normal restart health
checks. Once the detached helper launches the updater, a missing or malformed
result leaves activation to you.

A terminal failed update exits nonzero even when later service recovery or triage
repair succeeds. Check the final CLI result and the handoff log for the recovery
outcome.

### Platform notes

On Windows, Scheduled Task autostart stays suspended through Doctor finalization.
The updater enables the task for activation and restores suspension if final
verification fails. Task-control failures appear in the update report.

On macOS, a terminated update helper can leave the Gateway LaunchAgent installed
but unloaded and disabled. `openclaw doctor` and `openclaw doctor --fix` diagnose
this state. After a successful standalone repair, `--fix` starts and verifies an
already-stopped managed Gateway that targets the current installation. An explicit
`openclaw gateway stop --disable` keeps the service stopped. After interactive
repairs, Doctor asks whether to turn that Gateway back on (default No). With
`--fix`, `--yes`, or `--non-interactive`, Doctor leaves it stopped and prints the
start command. If the update was interrupted or installation safety is uncertain,
rerun `openclaw update` or use Doctor and triage first. Then run
`openclaw gateway start` (or `openclaw --profile <profile> gateway start`) with the
same state/config and custom-label overrides.

Repair the failed Doctor or installation check before restarting. Triage can
inspect `openclaw gateway status --deep` and the update diagnostics. Avoid
installing older code after a newer release has migrated configuration or
databases. See [Updating and recovery](/install/updating). Restart sentinels report
the outcome; copying one does not grant permission to restart a service.

## Automatic resume

Startup consumes the shutdown marker or orphaned run and sends one resume input.
It does not replay the request or tool call. The input stays in history.

Background commands that were waiting to wake the conversation are reported
separately, with a notice for each command, after any restart, including a crash.
A finished root receives this lost-process exit notice instead of a resume input.
An interrupted root with a notifying background command receives both inputs and
may reply twice. See
[lost background commands](/gateway/background-process#lost-background-commands).

A captured requester source is revalidated against current session access, bounded
by its original scopes, model limits, and current policy. Older markers and
crash-recovered runs without a recorded source do not resume automatically. An
admission failure records a visible interruption notice in the session, with a
redacted diagnostic naming the session, run, and admission stage. Resolve the
reported error, then send a new message to continue. Archived or deleted sessions
are skipped with a log entry. On a Gateway without roles, recovery still requires
the current authority of the recorded device.

WebChat keeps the original prompt and restart input as separate transcript entries.
Channel replies use the current route, except that an unresolved shell command's
reply uses its recorded route and reply anchor or stays local. Recovery does not
replay a browser connection or pending approval. A resumed Control UI task can
update pinned dashboard widgets without a connected browser; inline widgets still
need a connected client.

Accepted queued user messages replay after both graceful restarts and crashes. A
running root's resume input goes first; queued inputs follow in FIFO order. Each
keeps its original grant, scope, and model limits and is revalidated against current
policy; a later sign-in cannot replace it. Missing or unsupported sources end with
`restart-unrecoverable`; revoked sources end with `revoked`. The sender sees the
cause. Temporary authority or dispatch outages leave the input queued for the next
startup.

New messages during a resumed run use ordinary steering and queue rules. Resumed
turns run on the bounded `restart-recovery` lane at `agents.defaults.maxConcurrent`,
independently of interactive and cron capacity. Stop, cancellation, archive, and
reset keep their normal meanings.

### Subagents

Graceful shutdown marks each running child and cancels it. At startup the child
resumes under its saved requester's current authority, and its parent receives one
completion. A refused or failed resume settles the child once as interrupted. After
a crash, a running child resumes the same way. A child with a pending stop request
is not resumed.

A child waiting in `sessions_yield` on a durable background command that survives
the restart stays parked, and so does its requester: the command's exit resumes the
child once. A child that ended with `sessions_yield waitFor:"message"` keeps its
paused task. A fresh continuation from its requester goes through ordinary
admission; if the requester finishes or is released without continuing it, the wait
closes with a visible recorded failure.

A root or nested requester parked in `sessions_yield` keeps its wait when its child
can still complete; startup does not send a resume input or run the model. Each
parked session logs one line with its agent, session key, and `yield-waiting`
reason, counted as `parked` in the summary. A requester whose children were stopped
by the restart receives one resume input to reconcile their work instead.

Collector children keep their captured results. A resumed parent's `agents_wait`
reads these results, including stopped children, without waiting for a new
execution. A child result already committed to the requester's transcript counts
as delivered and is not submitted again. Pending child completions are delivered
under the child's recorded requester source, never the previous process's authority
or a substitute; another restart cannot deliver them twice.

When the requester's access has ended (its grant or access record is gone, or its
profile was deleted), startup settles that child's delivery once. The run record
keeps the result marked discarded, and the requesting chat gets one notice:
"OpenClaw did not deliver a background task's result. The access of the person who
started it has ended. Ask them or a Gateway admin to restore that access, then
start the task again." Results more than 7 days old settle without a notice. A
missing requester source gets a notice that the original sign-in was not saved.
Other failures, such as an unavailable access policy or busy database, leave the
delivery pending for the next restart.

A parent's single resume input covers reconciliation of its children. It can
inspect their transcripts and results with the sub-agent tools, then send new
instructions or spawn replacements. See [Sub-agent operations](/tools/subagents/operations).

### Agent-requested restarts

The restart sentinel keeps the update or restart outcome and its originating route.
It appends the passive outcome report; it does not launch another model turn or
replay an update continuation. If the requesting session was running at graceful
shutdown, its marker sends the one resume input.

Update sentinels keep their `stats.runId` link to `update_runs`, and consuming a
sentinel does not remove update history. See
[Update reports](/cli/update#run-history-and-reports). Retired
`restart-sentinel.json` and `.doctor-importing` files are not runtime inputs.
Installations that need that old import must upgrade through `2026.9.7` and run
`openclaw doctor --fix` first.

## Safety valves and observability

The crash-loop breaker suppresses automatic side-service startup after
three unclean boots within five minutes. The control plane remains available for
inspection. A stable process rechecks after the window drains and starts eligible
deferred channels; manually stopped channels remain stopped.

If the Gateway is reachable but channels stay down, inspect
`openclaw gateway status --deep` and `openclaw channels status --probe`, fix the
startup failure, and use `openclaw doctor` as needed. An authorized operator can
override suppression for one channel:

```bash
openclaw gateway call channels.start --params '{"channel":"<id>"}'
```

This does not disable the breaker for other channels.

Startup migration warnings remain visible in status and Doctor. Unsafe required
state still prevents startup. Run `openclaw doctor --fix` against the same state and
configuration before restarting when the diagnostic asks for repair.

Marker persistence, skipped authority, and shutdown leftovers are reported in logs.
A resume admission proves only that the new input was accepted; use the session
transcript and delivery outcome to check whether work finished.

## Verify recovery after an update

Confirm the Gateway is ready, then inspect each previously running root session. It
should have one resume input and the resulting work or an actionable error. Idle
sessions should have no new model turn. Check queued user messages for normal
transcript consumption or a failed-send outcome. A healthy process alone does not
prove that a reply reached its channel.

## What is not resumed

- Work that was not yet accepted as a run before a crash or `SIGKILL`.
- Idle or finished sessions.
- Sub-agent children independently of their root requester.
- Cron occurrences and ACP/external-harness work, which keep their own owners.
- Deleted or archived sessions, and sessions whose requester cannot be admitted.
- Gateway terminal PTYs and background OS processes.
- Legacy inference queue entries or settled old execution-recovery records.
- Queued `sessions_send` messages can be dropped after `accepted`. The sending chat gets one note naming the target, visible next turn without starting one. If that chat no longer exists, only the Gateway log records the drop.
- Live `sessions_send` peer exchanges: restart does not restore a peer sender or
  start a model turn from a saved completion. The running root's resume input
  inspects pending child or peer work.

The stored conversation remains available after an unclean stop. If no resume input
was admitted, send a new message to continue and inspect uncertain effects before
repeating them.
