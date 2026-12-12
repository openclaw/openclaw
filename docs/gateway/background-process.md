---
summary: "Background exec execution and process management"
read_when:
  - Adding or modifying background exec behavior
  - Debugging long-running exec tasks
title: "Background exec and process tool"
---

OpenClaw runs shell commands through the `exec` tool. Ordinary long-running tasks stay in memory; `background: true` services on a Linux or macOS Gateway run as [durable processes](/gateway/background-process#durable-processes) that retain ownership across Gateway restarts. The `process` tool manages background sessions from gateway, sandbox, and worker-local execution. Remote `host=node` calls use synchronous `system.run` and never create a process session, even when `process` is enabled.

## exec tool

Parameters:

| Parameter        | Description                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`        | Required. Shell command to run.                                                                                                                                                                                                                                                                                                                                                                               |
| `workdir`        | Working directory; omit to use the default cwd.                                                                                                                                                                                                                                                                                                                                                               |
| `env`            | Extra environment variables for the command.                                                                                                                                                                                                                                                                                                                                                                  |
| `yieldMs`        | Milliseconds before returning a handle for an ordinary command (default 10000).                                                                                                                                                                                                                                                                                                                               |
| `background`     | Start a deliberately independent service immediately. On a supported Linux or macOS Gateway it survives Gateway restarts.                                                                                                                                                                                                                                                                                     |
| `timeoutSeconds` | Seconds before the call returns (default `tools.exec.timeoutSeconds`; for `background: true`, none unless configured). Below the configured default, with a handle available, it returns the running handle and the process keeps running until the default; with `awaitResults`, on a node host or without the `process` tool it kills the process. Larger values extend the kill deadline; `0` disables it. |
| `pty`            | Run in a pseudo-terminal when available (TTY-required CLIs, coding agents).                                                                                                                                                                                                                                                                                                                                   |
| `elevated`       | Run outside the sandbox if elevated mode is enabled/allowed (`gateway` by default, or `node` when the exec target is `node`).                                                                                                                                                                                                                                                                                 |
| `host`           | Exec target: `auto`, `sandbox`, `gateway`, or `node`.                                                                                                                                                                                                                                                                                                                                                         |
| `node`           | Node id/name, used with `host: "node"`.                                                                                                                                                                                                                                                                                                                                                                       |

Behavior:

- Foreground runs return retained output directly and disclose when earlier output exceeded the aggregate cap.
- Set `awaitResults: true` when a command result is needed to finish the task. It stays an owned tool call through process settlement and terminal collection instead of returning an uncollected background handle. This works with `notifyOnExit=false`; no completion notification is enabled. `awaitResults: true` cannot be combined with `background: true`, which explicitly selects an independently running service. Run, tool, and process deadlines still apply. In OpenClaw Code Mode, the cell retains required calls and resumes on their settlement without model polling.
- When backgrounded (explicit or via `yieldMs` timeout), the tool returns `status: "running"` + `sessionId` and a short output tail. On the Gateway and in its sandbox, a yielded handle does not make an ordinary command independent: the browser's **Stop** button and typed `/stop` cancel the selected request's commands. Stop waits for process cleanup and reports when cleanup could not be confirmed. Completed output remains available, and canceled commands do not emit a new completion notification. Managed workers retain the separate behavior described below.
- One session can run at most 16 services, and the Gateway at most 64. Services are `background: true` sessions. At the limit, a new `background: true` start fails. Processes that a foreground command leaves running are always tracked, but they do not count toward the limit and OpenClaw never stops one for capacity. OpenClaw never stops an older process to make room. A `background: true` start holds its slot from admission until it is running, so concurrent starts cannot pass the limit. A process whose stop OpenClaw cannot confirm (for example, a signal is denied) stays tracked, and the result says so. Use `process list` and `process kill` to free a slot.
- Use `background: true` only for a deliberately independent service. Request Stop leaves that service running; use its process handle to stop it separately. Resetting, starting a new, deleting or archiving the session stops it, because nothing would manage it afterwards. A hidden subagent's services and leftover processes stop when the subagent finishes, fails or is stopped; start the service from the parent session to keep it. Normal turn completion also preserves ordinary commands that are still running. Request Stop cancels ordinary commands and the processes already tracked for that request; only explicitly independent `background: true` services keep running. When a one-shot `openclaw agent --local` run ends, it hands its `background: true` services off without stopping them, and stops only work that is still in flight.
- Launch failures return the operating-system error and release worker cleanup even when no process starts.
- Ordinary non-PTY Gateway-hosted exec on Linux and macOS completes when its root command exits, after up to 250 ms to drain output. Later descendant output is discarded. Completion does not terminate processes that the command deliberately left running (`cmd &`, `nohup`, `setsid`, `disown`, or a daemon that forks itself away, such as `nginx` or `sshd`). Each one, and each of its descendants, becomes a background session: the tool result names its process ID and session ID as a warning ahead of the command output (`warningText` for Code Mode callers), `process list` shows it, and `process kill` stops it by process identity. OpenClaw drops a session when its process exits (checked every 5 seconds), stops these processes when the session is reset, deleted or archived, or when the hidden subagent that started them ends, and stops them when the Gateway stops. Only a one-shot `openclaw agent --local` run leaves them running when it exits, and it prints them. OpenClaw discards their later output to the command's stdout and stderr, so send it to a file to keep it. The original command owner remains while it owns live descendants, even after their output pipes close. See [Child process bridging](/gateway/background-process#child-process-bridging) for Stop and single-process kill behavior. On macOS, a process that leaves the command's process group (`setsid`, double fork) is not visible to OpenClaw: it is not tracked, and it keeps running after session reset, subagent end and Gateway stop, as in other agent harnesses. Keep long-running work in the foreground of the shell when you need its eventual output.
- Native Windows command shells retain `SystemRoot` when launched with a replacement environment, including on ARM64. Other omitted variables stay absent, and an explicitly supplied `SystemRoot` takes precedence.
- Managed sandbox workspace finalization bounds each container inspection, pause, and resume command to 30 seconds. A failed or timed-out operation preserves its recovery receipt rather than treating an uncertain pause or resume as successful.
- `yieldMs` runs inherit `tools.exec.timeoutSeconds` as their kill deadline. An explicit `timeoutSeconds` below it returns the handle earlier and leaves that deadline in place; a larger value extends it. `background: true` services have no built-in timeout; an explicit `timeoutSeconds` (the service lifetime) or a configured `tools.exec.timeoutSeconds` still applies. In a subagent or cron run that can wait for the command with `sessions_yield`, the default still bounds that wait.
- With the [secret egress proxy](/gateway/secrets#secret-egress-proxy) enabled, each non-durable Gateway-hosted command retains its own proxy access across turns. Process exit, cancellation, timeout, or Gateway shutdown revokes that access and closes its connections. Use `process kill` to stop a background command and its proxy access together.
- Returning a background session ID does not stop an explicit process timeout. Stop a persistent service with `process` action `kill` when finished. Host and worker lifecycle limits still apply.
- Output stays in memory up to the per-session aggregate cap until the session is polled or cleared.
- Finished sessions expire after their configured TTL, measured from completion. Each exec captures its agent's retention setting when admitted; using another agent's process tool does not change existing results' lifetimes. The registry also retains at most 50 finished sessions and 2,000,000 total retained output characters, evicting the oldest records first. The newest completed session retains its capped per-session aggregate even when that record alone exceeds the global limit.
- Remote `host=node` execution ignores `background`/`yieldMs`. Explicit `background: true` or `yieldMs` requests produce a warning with the execution result, not while approval is pending. The call returns output without a process `sessionId`.
- If the `process` tool is disallowed, local `exec` also runs synchronously and ignores `yieldMs`/`background`.
- Spawned exec commands receive `OPENCLAW_SHELL=exec` for context-aware shell/profile rules.
- For long-running work that starts now: start it once. Automatic completion wake (when enabled) happens after the command exits, including a success with no output. New output while it is still running does not start another turn. Ending the turn does not stop the command; use `process kill` when it is no longer needed. Completion and the configured timeout still apply; background exec is not a saved, restartable automation.
- To wait inside the current conversation for a condition or a time, run one background command that loops until it holds, exits non-zero on failure states and prints the result. To wait on a change you caused, pin the expected state, for example the exact commit you pushed, and exit non-zero if it moved. If only waiting remains and an exit wake is available, end the turn. The wake includes the exit code, duration, and last 2,000 characters of output.

- A completion wake lets the agent continue outstanding work; it does not require a new chat message. The agent is instructed to report requested results not yet delivered, meaningful outcome changes, or new actionable failures, and stay silent for routine, duplicate, superseded, or already-recovered results. A completion without captured output, such as a command that redirected its output to a file, continues the same way, so the agent can read that file and report. This is a model instruction, not a rule-based notification filter, and it does not disable the completion turn. A silent completion turn is valid in every conversation, including Control UI chats; subagent runs still require a final result, so their wake asks for a short visible result instead of offering silence.
- Raw exec completion notices stay in the agent's transcript but are hidden from the Control UI's chat history and live message updates. The agent's user-facing reply remains visible.
- A host command started in a chat conversation completes through ordinary execution in that conversation: the completion turn runs with its session history, and any reply goes back to the captured account, chat, and topic. It waits behind existing work in that session, independently of heartbeat cadence, active hours, and delivery settings. A command started in an automatically silent run keeps that restriction for its completion. Current session permissions and tool restrictions can tighten the captured permissions before execution.
- A completion waits about one second, or until an earlier completion turn in the same conversation settles and about one second more, then every completion waiting by then shares one turn: the agent gets every waiting result (each with its process ID, status, exit code, duration and output tail) in one message instead of one turn per command. One shared turn carries at most about 8,000 characters of results; later results start the next turn. Only completions of commands started by the same request and the same agent run share a turn: a request Stop retires the whole shared turn, and the turn's input provenance names one launching run. A waiting completion can start after a human message queued in `followup` or `collect` mode.
- After 20 completion turns since the last human message in a conversation, later completions do not start a turn: the conversation gets one notice that automatic follow-ups are paused, and each later completion shows as not run. This stops a command whose completion turn starts another command from waking the conversation forever. The next human message resets the count; `process log` keeps each command's output.
- Before a Gateway restart, when a channel owner started the command, its completion turn keeps that owner's owner-only tools, such as `openclaw` and `gateway`, so the agent can finish the task without a new message. OpenClaw rechecks owner status against the current config each time; if the sender is no longer an owner, the tools stay unavailable. Commands started by other senders do not inherit those owner-only tools. After restart, durable outcomes run as the requester who started the command, as described below.
- Isolated cron exec completions stay on the originating run's session, including jobs with `delivery.mode: "announce"`. They never wake the agent main session. A completion accepted while that run is active waits for it to finish before starting a follow-up turn. Completions not yet accepted when the originating run ends cannot start another turn; retained output remains available through `process poll` or `process log`. Jobs with `delivery.mode: "none"` keep automatic completion wakes disabled. The cron job's normal announcement delivery is unchanged.
- A failed background command wakes its originating session even when other sessions or automations are busy. If that session is still running, the completion waits until it is free. This also applies when a watcher exits before the work it was watching finishes.
- Ordinary Gateway-hosted background processes, including every yielded command, still end with the Gateway, and their in-memory handles and requester continuations are not restored after restart. A command whose exit would wake its conversation is reported after the restart instead; see [lost background commands](#lost-background-commands). Start work that must survive a restart with `background: true`: on a supported Linux or macOS Gateway it runs as a [durable process](#durable-processes). A surviving durable process is not reported as lost. Check saved output and side effects before repeating work whose outcome is unknown.
- A completion that wakes its conversation is saved in that conversation when the command exits, before its turn starts, together with the requester who started the command. The turn appends it to the transcript once. If the Gateway restarts first, the completion turn runs after the restart as that requester, admitted again against current access: a requester who lost session write access gets the saved completion shown as not run, with its cause. A configured channel owner is admitted again against the current `commands.ownerAllowFrom`; a sender no longer listed gets the saved completion shown as not run. A completion saved by an older version runs with the session principal's current authority. If the completion turn cannot start, OpenClaw tries one more time from the saved completion; if that also fails, the saved completion shows as not run with its cause. An active Goal waits for a saved completion: the completion turn runs first, then the Goal continues.
- If OpenClaw temporarily cannot check access for a private completion, a later channel message does not pick up the command output. OpenClaw retries the original notification once before it starts; if that still fails, use `process log` to inspect retained output. The command itself is not run again.
- Timeouts also wake the session when the command produced no output. The completion includes retry-safety guidance: verify any external side effects before retrying.
- Manually canceled commands do not trigger completion notifications, even when they produced output. Retained output remains available through `process poll` or `process log`. Cleanup failures from `process kill` still notify; request Stop reports cleanup failures through its error response without starting a completion turn.
- Request Stop also retires the ordinary command's queued or running completion turn, including after its retained process output expires. A stopped continuation cannot deliver a late reply or retry itself. Unrelated queued events and later human requests remain eligible to run.
- In the Control UI, a chat that yields to wait for a background command is marked as waiting while the command runs. Detached commands the chat did not yield for do not show this status. The waiting indicator is not restored after a Gateway restart, even when a durable command continues running.
- If automatic completion wake is unavailable, or `tools.exec.notifyOnExitEmptySuccess=false` keeps silent successes quiet, poll with `process`.
- Hidden subagent runs and isolated cron runs end with their final reply, so their running results say to call `sessions_yield` if only waiting remains. `sessions_yield` awaits the wake-armed commands this run started, bounded by each command's `timeoutSeconds`, and the first exit resumes the same run with the exit result. If a hidden subagent's command already exited and nothing else runs, `sessions_yield` returns that command's result instead, and the turn continues. Without that yield, the subagent's final reply ends its task and OpenClaw stops the command. Visible spawned sessions are woken like other sessions.
- A quiet foreground command with an unexpired execution allowance is reported as long-running. Once that allowance expires, stalled-session recovery can abort the owning run; elapsed idle time alone is not progress. `process poll` and `process log` are exempt from [loop detection](/tools/loop-detection); when a command's exit will wake the agent, a poll with no new output says to end the turn (or call `sessions_yield`) instead of polling, and from the second consecutive empty poll it also says that further polls return nothing new until the command prints or exits.
- Don't emulate saved reminders, recurring work or cross-session follow-ups with `sleep` loops or repeated polling; use cron for those. A one-time wait in the current conversation is one background command.

### Env overrides

| Variable                                 | Effect                                                                                                           |
| ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `OPENCLAW_BASH_YIELD_MS`                 | Default yield before backgrounding (ms). Default 10000, clamped 10-120000.                                       |
| `OPENCLAW_BASH_MAX_OUTPUT_CHARS`         | In-memory aggregate cap in characters. Default 200000, clamped 1000-200000.                                      |
| `OPENCLAW_BASH_PENDING_MAX_OUTPUT_CHARS` | Pending stdout/stderr cap per stream. Default 30000, clamped 1000-200000 and limited by the aggregate cap.       |
| `OPENCLAW_BASH_JOB_TTL_MS`               | TTL for finished sessions (ms), bounded to 1m-3h.                                                                |
| `OPENCLAW_PROCESS_INPUT_WAIT_IDLE_MS`    | Idle-output threshold before writable background sessions are marked as likely waiting for input. Default 15000. |

### Config (preferred over env overrides)

| Key                                   | Default | Effect                                                                                                           |
| ------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `tools.exec.backgroundMs`             | 10000   | Same as `OPENCLAW_BASH_YIELD_MS`.                                                                                |
| `tools.exec.timeoutSeconds`           | 1800    | Default per-call timeout.                                                                                        |
| `tools.exec.cleanupMs`                | 1800000 | Same as `OPENCLAW_BASH_JOB_TTL_MS`.                                                                              |
| `tools.exec.notifyOnExit`             | true    | Continue backgrounded host exec through an ordinary turn in its originating session on exit.                     |
| `tools.exec.notifyOnExitEmptySuccess` | true    | Also wake the session when a backgrounded run succeeds with no output. Set false to keep silent successes quiet. |

### Lost background commands

When the Gateway restarts while an ordinary background command is still running and its
exit would wake the conversation, the next Gateway start sends that conversation a
notice for each such command, which starts a turn. The notice names the command's process handle and start time, so
the agent can find the command in its transcript and decide whether to run it again.
This covers crashes too, not only graceful restarts. The notice runs as the requester who
started the command, admitted again against current access, like a durable completion. Reset, archived, hidden subagent and ended cron sessions
get no notice, incognito sessions are never recorded, and disabling
`tools.exec.notifyOnExit` suppresses the notice.
A command whose exit would not wake the conversation, such as a service started with
`notifyOnExit` off, gets no notice.

What happened to the command depends on how the Gateway stopped:

- A graceful stop or restart stops ordinary commands. The notice says the command was stopped.
- On Linux, a Gateway that crashes or is killed also takes its ordinary commands with it. The notice says the command was stopped.
- On macOS, a killed Gateway can leave a command running: it keeps going until it next writes output, then ends. The notice says the command may still be running but its result will not wake the conversation. Other platforms get the same cautious notice after a crash.
- A command that ran in a sandbox container gets the same cautious notice, because the Gateway cannot observe the container.

The stored row carries no command text or output. If the Gateway cannot record the
row, the command still runs normally; only the restart notice is missing. Start the
command with `background: true` when it must survive a restart.

### Disable automatic completion turns

Background exec completion notifications are enabled by default. They can run a
model turn marked `[OpenClaw exec completion]` even when recurring automation
jobs are disabled. A periodic schedule does not own completion follow-ups.

To keep background commands running without automatic completion turns, set:

```bash
openclaw config set tools.exec.notifyOnExit false
```

An agent's `agents.entries.<id>.tools.exec.notifyOnExit` overrides the global
setting. Set that override to `false` too, or remove it to inherit the global
value. Newly started commands use the updated setting; commands already running
retain the setting they started with. Durable restart wakes also check the current setting,
so disabling notifications suppresses any pending durable completion or lost-process wake. Use `process poll` or `process log` to
collect their results on demand. This disables the completion event and its
automatic model call without disabling `background: true` or the `process` tool.

For an active process, a successful `process kill` result acknowledges the cancellation request. Its
`cancellationRequested: true` and `terminationConfirmed: false` fields mean that
exit and backend cleanup still need confirmation. Use `process poll` until the
terminal result arrives, and report any cleanup failure. `process remove` also
hides the process record immediately, so use `kill` followed by `poll` when you
need to verify a stop. Stopping a saved automation does not cancel separate
ordinary processes created while preparing it; stop related process IDs too,
while leaving unrelated work running.

### Durable processes

A Gateway-hosted `background: true` service runs as a durable process and keeps running
across Gateway restarts:

```json
{ "tool": "exec", "command": "npm run build", "background": true }
```

This requires either Linux, systemd 250 or newer, and a reachable user manager for the
Gateway's user, with `XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS` available; or macOS
with the Gateway running in a logged-in user's GUI session (`launchctl managername`
reports `Aqua`; an SSH-only session does not qualify). OpenClaw checks this at each
launch. When it does not hold, the service runs as an ordinary background process with
no error, and a restart reports it as [lost](#lost-background-commands). This applies to
sandbox, remote `host=node`, worker, and Windows execution, a Gateway that runs as a
system service account without a reachable user manager, incognito sessions,
`pty: true`, and every service while the secret-egress proxy is enabled (see below).
Yielded commands (`yieldMs` or the exec timeout) always run ordinary. OpenClaw does not
enable linger or keep the user manager alive after logout; on macOS, logging out
ends the GUI session and its durable jobs. A host reboot or user
manager shutdown still ends transient services; this is not a saved automation or
an automatic command-restart policy.

Durable services follow the same session lifecycle as other services: session reset,
new, delete or archive, and the end of a hidden subagent stop them.

The existing background-process registry remains the owner. A durable command completes
when its root command exits, the same as ordinary exec: the registry records the exit
status at that moment and wakes the owning session. Completion does not stop processes
the command left running (`cmd &`, `nohup`). Each one becomes an ordinary background
session: the completion names its process ID and session ID, `process list` shows it,
and `process kill`, session reset and Gateway stop end it. These processes do not
survive a Gateway restart; only the root command does. `process kill` on a running
durable command and `timeoutSeconds` still stop the entire tree.

During shutdown, OpenClaw cancels pending status polls for durable commands.
An interrupted turn waits for its durable launch to settle and leaves the saved
command to the next Gateway. On startup, OpenClaw checks the service manager
again for the command's outcome. An accepted Stop still records its outcome.

On Linux the registry launches a transient `openclaw-proc-<opaque id>` user service
outside the Gateway's cgroup. When the root command exits, the unit stays loaded
(`RemainAfterExit=yes`) with the real exit status, whatever that status is, so processes
the command left running keep running in the unit's cgroup. `KillMode=control-group`
lets `process kill` stop the entire tree through `systemctl --user stop` while the root
runs. Clearing or expiring the completed command removes it from the process list.
If its unit still holds processes, the log keeps its name so you can inspect their output.
The registry releases the unit and removes the expired log once the cgroup is empty.
On macOS, each durable command is a transient `ai.openclaw.durable-proc.<opaque id>` launchd job
in the user's `gui/<uid>` domain, loaded from a plist under `$OPENCLAW_STATE_DIR/processes/`
rather than `~/Library/LaunchAgents`, so it is never reloaded at login. launchd starts a
small OpenClaw wrapper that runs the command in its own process group, records that
group, enforces `timeoutSeconds`, and records the exit status in a status file the
returning Gateway reads when the command exits. The registry reads job state from
`launchctl list`; a failed or unreadable listing is retried, never treated as a finished
or missing job. `process kill` signals the wrapper, which stops the group (SIGTERM, then
SIGKILL after 10 seconds). macOS has no cgroups: a descendant that leaves the process
group (for example `setsid`, `tmux new -d`, or a self-daemonizing program) is neither
tracked nor stopped. If the wrapper itself is killed, the registry checks the recorded
command and reports the outcome as unknown once it has exited; `process kill` can no longer
stop that group and reports the stop as unconfirmed. The job runs as its own
process for macOS privacy permissions, so access the Gateway or app was granted (for
example Full Disk Access) may not apply to a durable command.

Durable commands have no interactive input: `process write`, `send-keys`, `submit`,
and `paste` are refused; start a service with `pty: true` when it needs input, and it
runs ordinary. Exec security policy, approvals, managed environment preparation, cwd
restrictions, and process timeouts remain in effect. On Linux, `timeoutSeconds` maps to
`RuntimeMaxSec`; on macOS the wrapper enforces it. Like an ordinary timeout, it ends when
the root command exits. `timeoutSeconds: 0` disables that lifetime bound. On Linux, durable work shares the automatic
[host-exec memory budget](/tools/exec#host-memory-protection) with ordinary commands.
The shared sampler accounts the unit's cgroup usage, including descendants, while the
root command runs. Each new unit also has hard RAM and swap bounds equal to the
full shared allowance. Durable processes do not block safe Gateway
restart or cooperative suspension. Ordinary background processes retain their
existing restart and suspension behavior.

[Secret-egress proxy](/gateway/secrets#secret-egress-proxy) grants end with the Gateway,
so while the proxy is enabled every service runs as an ordinary background process and
keeps its proxy access; no grant or binding is persisted. A
[managed GitHub identity](/gateway/config-tools/github-identity) remains available to
durable commands. OpenClaw sets the credential and Git author environment at launch.
On Linux and macOS, `gh` and `git` invoked through `PATH` automatically pick up credential
refreshes while the command runs. The command's own `$GH_TOKEN` keeps its launch value.

Stdout and stderr append to a per-process log under
`$OPENCLAW_STATE_DIR/processes/`. A small ownership row in the
[shared state database](/reference/database-schemas/layout#durable-background-processes)
records the process, owning agent and session generation, unit identity, cwd, log
path, start time, notification policy, terminal outcome, and the requester's saved
source (the same record a queued message keeps; never a grant). It contains no
environment values, credentials, command arguments, or output. The Processes panel
keeps the title supplied at launch across restarts. Without a usable title, it
shows a recognized executable name and the process ID, or a generic label and
the ID. Older records without a saved title keep their generic name.
Logs are named local artifacts and can contain whatever the command prints. The
in-memory output caps do not limit a running command's log file size.

On Gateway startup, the registry adopts persisted records under the same process
IDs and session scope. Live units become tracked background sessions again, so
`process list`, `poll`, `log`, and `kill`, along with the Processes panel, use the
same registry observations. The registry reads a bounded log tail into its normal
output buffers and checks unit state through its existing observation owner. A
unit that exited while the Gateway was down retains its real exit status until
the registry records it and cleans up the unit. A missing unit is recorded as a
lost process with an unknown outcome; check saved output and side effects before
repeating work. Adoption never re-executes the command.

An adopted completion or lost-process outcome wakes the owning session as the
requester who started the command, admitted again against current access. If that
requester lost access, the saved outcome stays in the conversation, shown as not run
with its cause. A record written by an older version has no saved requester and
wakes under the session principal's current authority. Reset or archived
sessions, incognito sessions, ended cron runs, and disabled completion
notifications receive no restart wake, and neither does a hidden subagent unless it is
waiting in `sessions_yield`: then the exit resumes its paused task, as it would have
without the restart. Empty successful outcomes follow the
captured `notifyOnExitEmptySuccess` policy. The registry checks these conditions
when it adopts the process and again when it exits. A still-running adopted
process whose exit will wake its session says so in `process poll`. Before
restart, ordinary live-requester completion behavior stays unchanged. Completed
durable records and their logs expire under the captured completion-relative
retention setting and normal registry limits; restarting does not renew
retention.

## Worker environments

For managed background work on a paired device, enable [session hosting](/nodes/session-hosting) and select that device for an OpenClaw session. Use the worker's local `exec` with `background: true` and its `process` tool when permitted by the session's tool and exec policy. This runs the session on the device instead of sending individual remote `host=node` commands.

On a paired-node or node-backed cloud worker, background processes belong to the
session's environment. Finishing a turn leaves already-backgrounded commands running.
A later turn in the same environment can use `process` to poll, send input, or stop
them. Cancelling an active worker turn also stops its retained background commands
and releases the worker after process cleanup completes.

The retained worker occupies one node worker slot. Reusing it needs no additional
slot. If a command finishes between turns, its retained output remains available
to the next turn, subject to the normal process output limits and TTL. Once a turn
finishes with no live background commands, the worker exits unless negotiated
idle retention keeps it ready for a follow-up. See [node session hosting](/nodes/session-hosting)
for idle limits and eviction. Moving or retiring
the environment, replacing its ownership, or stopping the node also stops its
processes. Process handles do not survive a worker or node restart.

If the node's pairing is revoked or its provider no longer recognizes the lease,
the session placement fails. Physical cleanup can remain pending until OpenClaw
confirms that the exact worker has stopped; an unconfirmed stop does not release
its ownership record.

Worker completion does not currently wake the Gateway session automatically;
use `process poll` in a later turn to inspect the result. Closing a portal closes
its proxy, not the development server: stop the server with `process kill`.

## Control UI

The chat side panel offers a separate **Processes** tab through its **+** menu
and the chat header's **Panels** menu. **Subagents** remains its own tab.
Processes shows the current conversation's background exec commands and retained
finished records, including status, duration, exit information, and recent output.
Reading the output does not drain pending agent output or acknowledge completion
notifications. **Stop** requests termination of the exact observed process instance.

The list is bounded, prioritizes running processes, and follows the existing
in-memory retention limits. It refreshes while visible. A connected node returns
an empty list after confirming that the worker has fully retired and no launch
is still active for that environment. Disconnected workers and uncertain cleanup show
an error. It does not provide an interactive terminal or enumerate unrelated
operating-system processes.

## Child process bridging

An unreadable previously recorded process identity does not prove exit. OpenClaw keeps
that process tracked and reports its stop as unconfirmed instead of signaling an
unverified PID. Retry `process kill` when process inspection is available again.

A completed ordinary host exec reports its result and observed survivors without
ending their original owner. Stopping the active request uses that owner, including
children reported while the launcher finishes. A later Stop can retry unfinished
cleanup; healthy survivors do not reopen a completed request. Normal turn completion
leaves them running. Linux native custody
signals and reaps direct/adopted children, including escaped children. Adoption
after TERM grace can receive KILL directly. On macOS it signals the original
group, including forks during grace, not escaped processes. Tracking observed
escapees remains separate. A listed survivor's `process kill` stops only that
process. On Linux, a target still owned by its living parent cannot be signaled
individually through kernel custody. OpenClaw reports that attempt as unconfirmed
and leaves its parent and siblings running. Retry after the parent exits, or stop
the active request to end the whole command. A target already confirmed gone reports
stopped. Lost owner/control means unconfirmed cleanup, never PID-based recovery.
Manual kill and request Stop share the original owner's signal reservation. On
macOS, Stop waits for an already accepted manual kill to confirm that its target
is gone before signaling the remaining group, which then receives its full normal
TERM grace. This can add the remaining manual-cleanup time to Stop. If the target's
exit cannot be confirmed, Stop reports cleanup unconfirmed and keeps custody;
it does not send another TERM to that target or hard-kill siblings that have not
received TERM. The owner preserves this uncertainty even if its control channel
is lost. Explicit force, memory protection, and hard shutdown budgets remain
separate authorities.
A one-shot CLI deliberately releases survivors, but cannot discard an accepted
manual cleanup whose result is still unconfirmed. Timeout, pre-completion
cancellation, and failed launch keep their existing tree cleanup.
Scopes that require full cleanup (the local TUI shell and managed workers) also still stop
everything when the command exits. To continue ordinary work across turns, let the
long-running command yield a handle with `yieldMs` and use `process` to collect its
result. Request Stop still cancels it on the Gateway or in its sandbox. Reserve
`background: true` for a deliberately independent service. Sandbox runtime
lifetimes remain with the sandbox backend.

When spawning long-running child processes outside the exec/process tools (CLI respawns, gateway helpers), attach the child-process bridge helper so termination signals forward and listeners detach on exit/close. This avoids orphaned processes on systemd and keeps shutdown consistent across platforms.

For retained Linux process-group cleanup, adopted zombies are reaped after the
tracked root exits. Active groups share asynchronous direct-child discovery,
woken by child-exit signals with a one-second fallback while descendants remain.
Cleanup stops when the groups disappear or their cleanup budgets expire; it does
not periodically scan the host's process table.

On Linux with the default Node runtime, the Gateway starts a small spawn broker
before loading its main runtime. On hosts with 1 GiB of RAM or less, or a process
memory limit of 1 GiB or less, it uses in-process spawning instead. This leaves
more memory for requests but retains Linux's per-command fork cost. Commands
spawned in-process do not use the broker's optional agent-exec cgroup placement;
shared command memory monitoring still applies. Native database resource brokers
keep their separate ownership and cleanup.
If initial broker startup fails, the Gateway logs the failure reason and runtime
entry path, then uses in-process spawning for the rest of that Gateway process.
A new Gateway process tries the broker again.
When the broker is ready, exec commands, shell-snapshot capture and validation,
and helpers using the shared command runner spawn from it, so Linux does not copy
the Gateway's page tables for each command. The broker belongs to the Gateway's
lifetime, so detached work also uses it after leaving a request's async context.
Asynchronous child-runtime probes, including readiness and health observations,
also launch through the broker when available. Each observation still launches
the runtime to detect removed executables and shared-library loader failures.
Git workspace imports and file-backed media probes use the broker when available.
The broker verifies the input file's identity before handing its descriptor to
the child. If the file was replaced or can no longer be opened, the launch fails.
Explicit native-only scopes still keep their local transport. The existing process supervisors and
service relays still own cancellation, output, and cleanup. After the broker first
becomes ready, broker loss fails affected commands rather than rerunning them; later commands use the restarted
broker. One-shot CLI commands, native file-descriptor inputs, and independently
launched applications keep their local process transport, as do Bun, macOS, and Windows.
The broker has its own process group, which the Gateway terminates on broker loss;
service relays also retain their own parent-loss cleanup.
When the host denies group signals, the broker's own process group and the worker's retained
detached groups are signaled member by member, and their extinction is confirmed from the process
table. A detached child lost with the broker before its group identity was recorded can only be
confirmed, not signaled.
Broker cleanup grace periods use elapsed time and are unaffected by system-clock corrections.
A detached child can survive a broker crash before its PID is reported, matching
the existing residual for directly spawned children when the Gateway crashes.

Readers of stored credentials also use the broker. If it confirms that a reader
never started, the read falls back once to a local process with the original
environment and working directory. Cancellation, timeouts, uncertain launches, and
cleanup failures do not trigger a retry. Snapshot-backed credential readers keep
their local process transport.

A supervised command's timeout also covers startup, including blocked private-input
delivery. The timeout result can return while cleanup continues. Scope retirement
and Gateway shutdown wait for the cleanup owner separately; when that owner reports
uncertainty, they report failure instead of treating the timeout as proof that the
command has stopped.

Managed exec on Linux with Node or Bun uses a dedicated
child subreaper. It acquires kernel child ownership before launch, adopts orphaned
descendants, and stops and reaps them even if they create another process group
or session. Negotiated worker workspace commands use the same owner through their
Node host. Completion requires the kernel to report no remaining children, the
matching owner receipt, and output drain. It does not depend on group-directed
signals, a process-table census, or inherited-pipe closure alone.

Portable workers use the native helper supplied by their admitted Node host; the
portable archive does not acquire native dependencies. Use matching current host
and worker builds in environments that prohibit process-group signaling. An
unsupported ownership contract fails before launch instead of downgrading to
transport-only cleanup. A source loader with an independent child reaper cannot
share this ownership; source installations using one must build their process helpers.
Process helpers discard inherited instrumentation hooks (`--import`, `--require`,
`-r`, `--loader`, and `--experimental-loader`) from `NODE_OPTIONS`, while retaining
other options such as `--max-old-space-size`. The Gateway and executed commands
keep their instrumentation environment. An explicit source loader needed to run
an unbuilt helper still prevents it from claiming Linux child ownership.
Admission uses the runtime's standalone identity and startup hooks, including
`--import`, `--require`, and loader flags in argv or `NODE_OPTIONS`. A TypeScript
filename alone does not require a source loader: native TypeScript execution and
compiled helpers can retain their source filenames without installing one.

The node journal records Linux descendant extinction separately from older
lineage receipts. A surviving owner can publish that fact after its host stops.
After restart, a missing certificate or uncertain owner identity retains the
physical reservation; restarting is not proof that old descendants stopped.
Older builds do not reinterpret the new certificate as lineage completion.

macOS and retained Bun process-group owners still require kernel group
disappearance. Permission-denied checks never prove absence. A completed command
or closed output pipe alone does not establish that its descendants stopped.
When cleanup must stop the whole tree (cancellation or a strict scope), a
descendant that leaves the process group, such as a daemonized tmux server,
can outlive cleanup there. Exec then still reports the command's own exit, adds a
note that a detached process may still be running, and records the cleanup as
uncertain; a failed or canceled command keeps reporting the cleanup failure.
Local TUI shell shutdown uses the same cleanup owner for its own commands.
If the host was busy, cleanup processes queued native completion events before
reporting a timeout.

One-shot tool cleanup keeps configured sandbox runtimes on their
[session, agent, or shared lifetime](/gateway/sandboxing#modes-scope-and-backend). It joins the local
command transport and backend cleanup for that command. It does not stop a shared
sandbox or claim that every remote descendant has exited. Host commands, including
elevated commands from sandboxed sessions, still require owned process-tree cleanup.

When a host command requires process-tree cleanup, a `pty` request falls back to
the child-process path before starting a native PTY and reports a warning. Commands
that require a terminal may fail under that fallback. OpenClaw cloud workers always
take this fallback, because their portable runtime does not ship the native PTY
module. Cleanup failures remain uncertain rather than being reported as a clean
shutdown.

## process tool

Actions:

| Action      | Effect                                                                        |
| ----------- | ----------------------------------------------------------------------------- |
| `list`      | Running + finished sessions.                                                  |
| `poll`      | Drain new output for a session (also reports exit status).                    |
| `log`       | Read aggregated output and input-recovery hints. Supports `offset` + `limit`. |
| `write`     | Send stdin (`data`, optional `eof`).                                          |
| `send-keys` | Send explicit key tokens or bytes to a PTY-backed session.                    |
| `submit`    | Send Enter/carriage return to a PTY-backed session.                           |
| `paste`     | Send literal text, optionally wrapped in bracketed paste mode.                |
| `kill`      | Request termination, or return retained terminal facts if already finished.   |
| `clear`     | Remove a finished retained session and schedule its durable log for cleanup.  |
| `remove`    | Kill if running, otherwise clear if finished.                                 |

Notes:

- Only backgrounded sessions are listed. Ordinary records stay in memory and are lost on process restart; durable records are adopted from SQLite. New handles include an opaque boot suffix so old handles cannot select a different process after restart. A durable process keeps its original handle when adopted. Looking up a lost ordinary handle advises checking saved output and side effects before rerunning. Older handles without a boot suffix cannot distinguish restart from expiry or removal.
- Graceful Gateway shutdown stops ordinary supervised process trees and waits for their cleanup; durable processes keep running under the systemd user manager (Linux) or launchd (macOS). Restart interruption signals active requests' ordinary commands after saving restart markers, so their cleanup grace overlaps request draining. Accepted finalizers still finish before database sealing. If earlier Gateway cleanup fails, the spawn broker remains available while command results, output, and process-tree cleanup settle. The shutdown caller still obeys its existing deadline and reports incomplete cleanup. After an abrupt crash, ordinary service-managed child processes have parent-loss cleanup; raw detached processes and native PTY descendants may survive. A lost handle does not establish that the process stopped.
- Resetting, starting a new, deleting or archiving a session stops everything that session still runs, and so does the end of a hidden subagent's task (it finishes, fails, times out or is stopped; a subagent waiting in `sessions_yield` keeps the commands it waits on): in-flight commands, `background: true` services and processes its commands left running (SIGTERM, then SIGKILL, by process identity). It also clears the session's completed records. Durable processes, other sessions and explicit shared scopes are not affected. Processes that OpenClaw never tracked, such as a daemon that left the process group on macOS, keep running.
- A live ordinary background session blocks cooperative host suspension and safe Gateway restart until the process owner confirms its actual exit. Durable processes do not block either operation.
- `process remove` can hide a running session immediately after requesting termination; ordinary processes keep suspension and restart blocked until exit confirmation.
- Process output enters chat history only when a `process poll`/`log` result is recorded. Durable commands also retain their local log artifact until the process record is retired.
- `process` sees its own session’s processes and processes started by ancestor sessions belonging to the same agent. It cannot access sibling sessions, unrelated session trees, or another agent’s processes. A sandboxed session can manage an ancestor’s process only when it runs in the session’s sandbox runtime. Visibility follows the recorded session tree; handles do not need to be copied. Participating turns are limited to listing, polling, and reading logs for the invited session itself; an invite does not grant access to ancestor processes.
- After an explicit `kill` or task cancellation, `list`, `poll`, `log`, and a repeated `kill` report a confirmed requested stop as a completed observation, retaining the process's signal and cancellation reason. Unexpected termination, timeouts, and cleanup failures remain errors; `finalizationFailed: true` identifies cleanup failure.
- A repeated `kill` of a retained finished session returns its terminal facts without sending another signal or consuming output. An unknown or cleared session ID does not confirm termination.
- Process context shown at turn start is a snapshot. Later `process` results supersede it; the snapshot is not refreshed during the turn.
- Use `poll`/`log` for status, logs, or completion confirmation when automatic completion wake is unavailable.
- Reading a finished command with `poll` or `log` in the chat that started it acknowledges its completion. A child can read the same result without canceling the parent chat's notification.
- Use `log` before recovering an interactive CLI, so the current transcript, stdin state, and input-wait hint are visible together.
- Use `write`/`send-keys`/`submit`/`paste`/`kill` when you need input or intervention.
- `process list` includes a derived `name` (command verb + target) for quick scans.
- `process list`, `poll`, and `log` report `waitingForInput` only when the session still has writable stdin and has been idle longer than the input-wait threshold (default 15000 ms, `OPENCLAW_PROCESS_INPUT_WAIT_IDLE_MS`).
- `process log` uses line-based `offset`/`limit`. When both are omitted, it returns the last 200 lines with a paging hint. When `offset` is set and `limit` isn't, it returns from `offset` to the end (not capped to 200).
- `process poll` and `process log` distinguish output discarded at the aggregate retention cap from output merely omitted by the pending buffer or retained tail. Paged logs can inspect only the retained portion. When earlier output is saved, the note names the [output file](/tools/exec) or, for a durable command, its existing log. Workspace-only `read` can page a new durable log from the transcript that started the command. Older logs without a transcript owner stay outside the workspace. On Linux, if the durable unit still holds processes when you clear the record, the log remains at its original path until the unit is empty.
- `poll`'s `timeout` waits up to that many milliseconds before returning; values above 30000 are clamped to 30000. The wait ends as soon as the process owner records new output or completion.
- Polling is for on-demand status, not wait-loop scheduling. If the work should happen later, use cron.

Conversational requests can stop an authorized process or remove its retained status by its exact ID without another confirmation. The process owner checks the current record and scope immediately before acting. A stop request does not confirm termination; inspect the resulting process state before reporting it stopped.

Refusal applies to the individual operation. Every later action still requires its
own current authorization and policy checks, including actions from the same
request. Runtime observations describe recorded operation outcomes; they do not
guarantee that all assistant narration is consistent with those outcomes.

Stopping a process reports that termination was requested; use a later poll to
confirm exit and cleanup. Work already admitted follows its own lifecycle.

In [Code Mode](/tools/code-mode), `process` returns its structured details directly.
For `action: "log"`, `output` contains the requested log page, including paging,
retention, and input-recovery hints. Invalid actions and unknown session IDs include
an `error` message alongside `status: "failed"`. Terminal process failures retain
their exit facts, including `finalizationFailed: true` when cleanup failed.

## Preserving diagnostic output

For a build or service startup that you may need to investigate later, redirect
stdout and stderr to a file before starting it. `process log` can only read the
retained in-memory output; increasing the TTL does not preserve it across a
Gateway restart.

Use the project's directory as `exec.workdir`. For a POSIX shell:

```bash
mkdir -p .dev-runtime && npm run build > .dev-runtime/build.log 2>&1
```

For PowerShell on Windows:

```powershell
New-Item -ItemType Directory -Force .dev-runtime -ErrorAction Stop | Out-Null
npm.cmd run build > .dev-runtime/build.log 2>&1
exit $LASTEXITCODE
```

The Windows example uses `npm.cmd` and preserves its exit code so a failed build
still reports failure. These examples overwrite `build.log`; choose a distinct
filename for each run you want to keep. Redirection follows the existing
[exec approval policy](/tools/exec-approvals) and may require approval.

Use `yieldMs` for ordinary long-running work, then collect the returned process
handle when needed. Redirected commands can be quiet while running. Read the log
file to investigate a failure and include its path with the result. On a persistent
Gateway workspace, the file remains after process-result expiry or a Gateway
restart; sandbox or worker workspace cleanup can still remove it. Log files are
user-managed and can contain sensitive output: remove them when no longer needed.

## Examples

Run a task longer than the default 10000 ms yield window and poll later:

```json
{ "tool": "exec", "command": "sleep 30 && echo done" }
```

```json
{ "tool": "process", "action": "poll", "sessionId": "<id>" }
```

Inspect an interactive session before sending input:

```json
{ "tool": "process", "action": "log", "sessionId": "<id>" }
```

Yield an ordinary build after one second:

```json
{ "tool": "exec", "command": "npm run build", "yieldMs": 1000 }
```

Send stdin:

```json
{ "tool": "process", "action": "write", "sessionId": "<id>", "data": "y\n" }
```

To finish input, set `eof: true` on a `write` action. On macOS and Linux,
canonical PTY commands such as `cat` and `wc` receive the final partial line
and EOF without an added newline:

```json
{ "tool": "process", "action": "write", "sessionId": "<id>", "data": "abc", "eof": true }
```

Send PTY keys:

```json
{ "tool": "process", "action": "send-keys", "sessionId": "<id>", "keys": ["C-c"] }
```

Submit current line:

```json
{ "tool": "process", "action": "submit", "sessionId": "<id>" }
```

Paste literal text:

```json
{ "tool": "process", "action": "paste", "sessionId": "<id>", "text": "line1\nline2\n" }
```

## Related

- [Exec tool](/tools/exec)
- [Exec approvals](/tools/exec-approvals)
