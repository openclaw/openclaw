---
summary: "Background exec execution and process management"
read_when:
  - Adding or modifying background exec behavior
  - Debugging long-running exec tasks
title: "Background exec and process tool"
---

OpenClaw runs shell commands through the `exec` tool. Ordinary long-running tasks stay in memory; `background: true` services on a Linux or macOS Gateway run as [durable processes](/gateway/background-process#durable-processes) that survive Gateway restarts. The `process` tool manages background sessions from gateway, sandbox, and worker-local execution. Remote `host=node` calls use synchronous `system.run` and never create a process session, even when `process` is enabled.

## exec tool

Parameters:

| Parameter        | Description                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`        | Required. Shell command to run.                                                                                                                                                                                                                                                                                                                                                                               |
| `workdir`        | Working directory; omit to use the default cwd.                                                                                                                                                                                                                                                                                                                                                               |
| `env`            | Extra environment variables for the command.                                                                                                                                                                                                                                                                                                                                                                  |
| `yieldMs`        | Milliseconds before returning a handle for an ordinary command (default 10000).                                                                                                                                                                                                                                                                                                                               |
| `background`     | Start a deliberately independent service immediately. On a supported Linux or macOS Gateway it survives Gateway restarts.                                                                                                                                                                                                                                                                                     |
| `awaitResults`   | Wait for the result of a bounded command. After two minutes, a command that supports background continuation returns a process handle without stopping. Cannot be combined with `background: true`.                                                                                                                                                                                                           |
| `timeoutSeconds` | Seconds before the call returns (default `tools.exec.timeoutSeconds`; for `background: true`, none unless configured). Below the configured default, with a handle available, it returns the running handle and the process keeps running until the default; with `awaitResults`, on a node host or without the `process` tool it kills the process. Larger values extend the kill deadline; `0` disables it. |
| `pty`            | Run in a pseudo-terminal when available (TTY-required CLIs, coding agents).                                                                                                                                                                                                                                                                                                                                   |
| `elevated`       | Run outside the sandbox if elevated mode is enabled/allowed (`gateway` by default, or `node` when the exec target is `node`).                                                                                                                                                                                                                                                                                 |
| `host`           | Exec target: `auto`, `sandbox`, `gateway`, or `node`.                                                                                                                                                                                                                                                                                                                                                         |
| `node`           | Node id/name, used with `host: "node"`.                                                                                                                                                                                                                                                                                                                                                                       |

### Running and yielding

- Foreground runs return retained output directly and disclose when earlier output exceeded the aggregate cap.
- With `awaitResults: true`, a returned handle follows the usual exit notification if enabled; otherwise collect the result with the handle. In Code Mode, the cell resumes with either the command result or the handle. Run, tool, and process deadlines still apply.
- When backgrounded (explicitly or via the `yieldMs` timeout), the tool returns `status: "running"`, a `sessionId`, and a short output tail.
- `yieldMs` runs inherit `tools.exec.timeoutSeconds` as their kill deadline. A smaller `timeoutSeconds` returns the handle earlier and keeps that deadline; a larger value extends it. `background: true` services have no built-in timeout; an explicit `timeoutSeconds` (the service lifetime) or a configured `tools.exec.timeoutSeconds` still applies. In a subagent or cron run that can wait with `sessions_yield`, the default still bounds that wait. Returning a session ID does not stop the timeout.
- Remote `host=node` execution ignores `background` and `yieldMs`, adds a warning to the execution result, and returns output without a process `sessionId`.
- If the `process` tool is disallowed, local `exec` runs synchronously and ignores `yieldMs` and `background`.
- Launch failures return the operating-system error.
- Spawned commands receive `OPENCLAW_SHELL=exec` for context-aware shell/profile rules.
- Native Windows command shells keep `SystemRoot` when launched with a replacement environment, including on ARM64. Other omitted variables stay absent, and an explicitly supplied `SystemRoot` takes precedence.
- With the [secret egress proxy](/gateway/secrets#secret-egress-proxy) enabled, each non-durable Gateway-hosted command keeps its own proxy access across turns until it exits, is canceled, times out, or the Gateway shuts down. `process kill` stops the command and its proxy access together.
- A quiet foreground command with an unexpired execution allowance is reported as long-running. Once that allowance expires, stalled-session recovery can abort the owning run.

### Services and leftover processes

- Use `background: true` only for a deliberately independent service. One session can run at most 16 services and the Gateway at most 64. At the limit, a new `background: true` start fails; OpenClaw never stops an older process to make room. Use `process list` and `process kill` to free a slot.
- On the Gateway and in its sandbox, a yielded handle does not make an ordinary command independent: the browser's **Stop** button and typed `/stop` cancel the request's commands and wait for cleanup. Completed output remains available, and canceled commands do not emit a completion notification. Stop leaves `background: true` services running, but their completion does not restart the stopped work; use `process log` to check output or `process kill` to stop them.
- Normal turn completion leaves ordinary commands and services running. Resetting, starting a new, deleting or archiving the session stops them. A hidden subagent's services and leftover processes stop when the subagent finishes, fails or is stopped; start the service from the parent session to keep it. When a one-shot `openclaw agent --local` run ends, it leaves its `background: true` services and leftover processes running, prints them, and stops only work still in flight.
- Ordinary non-PTY Gateway-hosted exec on Linux and macOS completes when its root command exits, after up to 250 ms to drain output. Processes the command deliberately left running (`cmd &`, `nohup`, `setsid`, `disown`, or a self-forking daemon such as `nginx` or `sshd`) keep running. Each becomes a background session: the tool result names its process ID and session ID as a warning ahead of the output (`warningText` for Code Mode callers), `process list` shows it, and `process kill` stops it. These leftover processes do not count toward the service limit. OpenClaw stops them on session reset, delete or archive, at the end of the hidden subagent that started them, and when the Gateway stops. Their later output is discarded, so redirect it to a file to keep it.
- On macOS, a process that leaves the command's process group (`setsid`, double fork, `tmux new -d`) is not tracked and keeps running after session reset, subagent end, and Gateway stop. Exec reports the command's own exit with a note that a detached process may still be running. It does not keep the command's [secret egress proxy](/gateway/secrets/secret-store-and-egress) access open, so later requests can fail with `407`.
- A process whose stop OpenClaw cannot confirm (for example, a signal is denied, or the recorded process identity is unreadable) stays tracked, and the result says so. Retry `process kill` when inspection is available again.
- When a host command requires process-tree cleanup, a `pty` request falls back to a non-PTY child process and reports a warning; commands that need a terminal may fail. OpenClaw cloud workers always take this fallback.
- Deleting an automation that runs in its own session stops the commands and services its runs started. Turning it off leaves them running.

### Output retention

- Output stays in memory up to the per-session aggregate cap until the session is polled or cleared.
- Finished sessions expire after their configured TTL, measured from completion, using the retention setting of the agent that started them. The registry also keeps at most 50 finished sessions and 2,000,000 total retained output characters, evicting the oldest first. The newest completed session keeps its capped output even when it alone exceeds the global limit. In a one-shot run, a finished command whose result the run has not yet given to the model is kept until delivered.

### Completion wakes

- Automatic completion wake (when enabled) continues the originating conversation after the command exits, including a success with no output. New output while it runs does not start another turn. Completion turns have no count limit. Background exec is not a saved, restartable automation.
- To wait inside the current conversation for a condition or a time, run one background command that loops until it holds, exits non-zero on failure states, and prints the result. To wait on a change you caused, pin the expected state, for example the exact commit you pushed, and exit non-zero if it moved. If only waiting remains and an exit wake is available, end the turn. The wake includes the exit code, duration, and last 2,000 characters of output. Use cron, not `sleep` loops or repeated polling, for saved reminders, recurring work, or cross-session follow-ups.
- The agent is instructed to report requested results not yet delivered, meaningful outcome changes, or new actionable failures, and to stay silent for routine, duplicate, or superseded results. A completion without captured output, such as a command that redirected to a file, continues the same way so the agent can read the file. A silent completion turn is valid in every conversation; subagent runs still require a short visible result.
- Raw exec completion notices stay in the agent's transcript but are hidden from the Control UI chat. The agent's reply remains visible.
- A completion turn runs in its conversation with its session history and replies to the captured account, chat, and topic. It waits behind existing work in that session, independently of heartbeat cadence, active hours, and delivery settings. A command started in an automatically silent run stays silent. An explicit tool allow list on the launching turn also limits its completion turn. Current session permissions and tool restrictions can tighten these further.
- Completions are batched: after about one second (or one second after an earlier completion turn in the same conversation settles), every waiting completion from the same request and agent run shares one turn, with each process ID, status, exit code, duration and output tail. One turn carries at most about 8,000 characters of results. A waiting completion can start after a human message queued in `followup` or `collect` mode.
- When a channel owner started the command, its completion turn keeps owner-only tools such as `openclaw` and `gateway`. Owner status is rechecked against the current config; commands started by other senders do not get these tools.
- Isolated cron exec completions stay on the originating run's session, including jobs with `delivery.mode: "announce"`, and never wake the agent main session. A completion accepted while that run is active waits for it to finish. Completions arriving after the run ends cannot start another turn; use `process poll` or `process log`. Jobs with `delivery.mode: "none"` keep completion wakes disabled.
- A failed background command wakes its originating session even when other sessions or automations are busy, and waits if that session is still running. Timeouts also wake the session, with guidance to verify external side effects before retrying.
- Manually canceled commands do not notify. Cleanup failures from `process kill` still notify; request Stop reports cleanup failures in its error response. Request Stop also retires the command's queued or running completion turn, so a stopped continuation cannot deliver a late reply.
- A completion that wakes its conversation is saved with the requester who started the command. If the Gateway restarts before the turn runs, it runs after the restart as that requester, admitted again against current access, and a configured channel owner against the current `commands.ownerAllowFrom`. A requester who lost access gets the saved completion shown as not run, with its cause. A completion saved by an older version runs with the session principal's current authority. If the turn cannot start, OpenClaw retries once, then shows it as not run. An active Goal waits for the completion turn first.
- If OpenClaw temporarily cannot check access for a private completion, it retries once; if that fails, use `process log`. The command is not run again.
- In the Control UI, a chat that yields to wait for a background command stays in Current Work and is marked as waiting while the command runs. It remains in `sessions.list` with `activeOnly: true` without claiming a model run is executing. The indicator is not restored after a Gateway restart.
- If automatic completion wake is unavailable, or `tools.exec.notifyOnExitEmptySuccess=false` keeps silent successes quiet, poll with `process`.
- Hidden subagent runs and isolated cron runs end with their final reply, so their running results say to call `sessions_yield` if only waiting remains. `sessions_yield` awaits the wake-armed commands this run started, bounded by each command's `timeoutSeconds`, and the first exit resumes the run. If a hidden subagent's command already exited and nothing else runs, `sessions_yield` returns that result instead. Without the yield, the subagent's final reply ends its task and OpenClaw stops the command. Visible spawned sessions are woken like other sessions.
- A hidden subagent's final reply also stops its commands. If it already yielded for a command that is still running, a plain reply keeps the task open instead. The command's exit wakes it, and its parent receives that reply together with the final one. Services never keep a task open.
- Ordinary background processes, including every yielded command, end with the Gateway, and their handles are not restored. Use `background: true` for work that must survive a restart; on a supported Linux or macOS Gateway it runs as a [durable process](#durable-processes). While an automatic update restart is pending and not on hold, each turn that could start a durable process tells the agent, for that turn only, to use `background: true` for unattended `exec` work expected to take over 2 minutes that needs no input and may outlive a request Stop. Check saved output and side effects before repeating work whose outcome is unknown.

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

When the Gateway restarts, including after a crash, while an ordinary background
command is running and its exit would wake the conversation, the next Gateway start
sends that conversation a notice for each such command, which starts a turn. The
notice names the command's process handle and start time so the agent can decide
whether to run it again. It runs as the requester who started the command,
admitted again against current access. Reset, archived, hidden subagent, and ended
cron sessions get no notice, incognito sessions are never recorded, and disabling
`tools.exec.notifyOnExit` suppresses the notice. A surviving durable process is not
reported as lost.

What happened to the command depends on how the Gateway stopped:

- A graceful stop or restart stops ordinary commands. The notice says the command was stopped.
- On Linux, a Gateway that crashes or is killed also takes its ordinary commands with it. The notice says the command was stopped.
- On macOS, a killed Gateway can leave a command running until it next writes output. The notice says the command may still be running but its result will not wake the conversation. Other platforms get the same cautious notice after a crash.
- A command that ran in a sandbox container gets the same cautious notice.

The notice carries no command text or output. If the Gateway cannot record the
command, it still runs normally; only the restart notice is missing.

### Disable automatic completion turns

Completion notifications are enabled by default. They can run a model turn marked
`[OpenClaw exec completion]` even when recurring automation jobs are disabled. To
keep background commands running without automatic completion turns:

```bash
openclaw config set tools.exec.notifyOnExit false
```

An agent's `agents.entries.<id>.tools.exec.notifyOnExit` overrides the global
setting; set it to `false` too, or remove it to inherit. Newly started commands use
the updated setting; running commands keep the setting they started with. Restart
wakes check the current setting, so disabling it suppresses pending durable
completion and lost-process wakes. Use `process poll` or `process log` to collect
results. This does not disable `background: true` or the `process` tool.

A successful `process kill` on an active process acknowledges the request:
`cancellationRequested: true` and `terminationConfirmed: false` mean exit and
cleanup still need confirmation. Use `process poll` until the terminal result
arrives, then `process clear` if you no longer need the record. Stopping a saved automation does not cancel
separate processes created while preparing it; stop those process IDs too.

### Durable processes

A Gateway-hosted `background: true` service runs as a durable process and keeps
running across Gateway restarts:

```json
{ "tool": "exec", "command": "npm run build", "background": true }
```

Requirements, checked at each launch:

- **Linux**: systemd 250 or newer and a reachable user manager for the Gateway's
  user, with `XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS` available.
- **macOS**: the Gateway runs in a logged-in user's GUI session
  (`launchctl managername` reports `Aqua`; an SSH-only session does not qualify).

Otherwise the service runs as an ordinary background process with no error, and a
restart reports it as [lost](#lost-background-commands). Durable mode never
applies to sandbox, remote `host=node`, worker, or Windows execution, a Gateway
running as a system service account without a reachable user manager, incognito
sessions, `pty: true`, or any service while the secret-egress proxy is enabled.
Yielded commands always run ordinary. OpenClaw does not enable linger; logging out
(macOS) or a host reboot or user manager shutdown ends durable services. This is
not a saved automation or a command-restart policy.

Durable services follow the same session lifecycle as other services: session
reset, new, delete or archive, and the end of a hidden subagent stop them. A
durable command completes when its root command exits, like ordinary exec.
Processes it left running (`cmd &`, `nohup`) become ordinary background sessions
that do not survive a Gateway restart. `process kill` on a running durable command
and `timeoutSeconds` stop the entire tree.

On Linux, each command runs as a transient `openclaw-proc-<opaque id>` user service
outside the Gateway's cgroup, with `RemainAfterExit=yes` and
`KillMode=control-group`. `process kill` stops it through `systemctl --user stop`.
`timeoutSeconds` maps to `RuntimeMaxSec`. Durable work shares the
[host-exec memory budget](/tools/exec#host-memory-protection) with ordinary
commands, and each new unit has hard RAM and swap bounds equal to the full shared
allowance. If a cleared unit still holds processes, its log stays at its original
path until the unit is empty.

On macOS, each command is a transient `ai.openclaw.durable-proc.<opaque id>`
launchd job in the user's `gui/<uid>` domain, loaded from a plist under
`$OPENCLAW_STATE_DIR/processes/` rather than `~/Library/LaunchAgents`, so it is
never reloaded at login. A small wrapper runs the command in its own process group,
enforces `timeoutSeconds`, and records the exit status. `process kill` stops the
group (SIGTERM, then SIGKILL after 10 seconds). A descendant that leaves the
process group (`setsid`, `tmux new -d`, a self-daemonizing program) is neither
tracked nor stopped. If the wrapper itself is killed, the outcome is reported as
unknown and the stop as unconfirmed. The job runs as its own process for macOS
privacy permissions, so access granted to the Gateway or app (for example Full
Disk Access) may not apply.

Durable commands have no interactive input: `process write`, `send-keys`,
`submit`, and `paste` are refused. Start a service with `pty: true` when it needs
input; it then runs ordinary. Exec security policy, approvals, environment
preparation, cwd restrictions, and timeouts still apply; `timeoutSeconds: 0`
disables the lifetime bound. Durable processes do not block safe Gateway restart
or cooperative suspension.

A [managed GitHub identity](/gateway/config-tools/github-identity) remains
available to durable commands. `gh` and `git` invoked through `PATH` pick up
credential refreshes while the command runs; the command's own `$GH_TOKEN` keeps its
launch value. Secret-egress proxy grants are never persisted.

Stdout and stderr append to a per-process log under `$OPENCLAW_STATE_DIR/processes/`.
The in-memory output caps do not limit the log size, and the log can contain
whatever the command prints. A row in the
[shared state database](/reference/database-schemas/layout#durable-background-processes)
records the process, owning agent and session, unit, cwd, log path, start time,
notification policy, outcome, and the requester's saved source. It contains no
environment values, credentials, command arguments, or output. The Processes panel
keeps the launch title across restarts, or shows a recognized executable name or a
generic label with the process ID.

On Gateway startup, live units become tracked background sessions again under the
same process IDs, so `process list`, `poll`, `log`, `kill`, and the Processes panel
work as before. A unit that exited while the Gateway was down keeps its real exit
status. A missing unit is recorded as lost with an unknown outcome; check saved
output and side effects before repeating work. Adoption never re-executes the
command.

An adopted completion or lost-process outcome wakes the owning session as the
requester who started the command, admitted again against current access. If that
requester lost access, the outcome is shown as not run with its cause. A record
from an older version wakes under the session principal's current authority. Reset
or archived sessions, incognito sessions, ended cron runs, and disabled
notifications get no restart wake, and neither does a hidden subagent unless it is
waiting in `sessions_yield`. Empty successful outcomes follow the captured
`notifyOnExitEmptySuccess` policy. Completed records and logs expire under the
captured retention setting; restarting does not renew it.

## Worker environments

For managed background work on a paired device, enable [session hosting](/nodes/session-hosting) and select that device for an OpenClaw session. Use the worker's local `exec` with `background: true` and its `process` tool when permitted by the session's tool and exec policy. This runs the session on the device instead of sending individual remote `host=node` commands.

On a paired-node or node-backed cloud worker, background processes belong to the
session's environment. Finishing a turn leaves them running, and a later turn can
use `process` to poll, send input, or stop them. Cancelling an active worker turn
stops its background commands and releases the worker after cleanup.

The retained worker occupies one node worker slot. Output from a command that
finishes between turns remains available to the next turn, subject to normal output
limits and TTL. Once a turn finishes with no live background commands, the worker
exits unless idle retention keeps it ready. See
[node session hosting](/nodes/session-hosting) for idle limits and eviction.
Moving or retiring the environment, or stopping the node, stops its processes.
Process handles do not survive a worker or node restart. If the node's pairing is
revoked or its provider no longer recognizes the lease, the session placement
fails.

Worker completion does not wake the Gateway session automatically; use
`process poll` in a later turn. Closing a portal closes its proxy, not the
development server: stop the server with `process kill`.

## Control UI

The chat side panel offers a separate **Processes** tab through its **+** menu and
the chat header's **Panels** menu. **Subagents** remains its own tab. Processes
shows the current conversation's background commands and retained finished
records, including status, duration, exit information, and recent output. Reading
output does not drain pending agent output or acknowledge completion
notifications. **Stop** requests termination of that exact process instance.

An automation's chat also shows commands from its runs, including after you turn the automation off, except from runs you can't open.

The list is bounded, prioritizes running processes, and refreshes while visible.
Disconnected workers and uncertain cleanup show an error. It does not provide an
interactive terminal or list unrelated operating-system processes.

## Process cleanup

Timeout, cancellation, `process kill`, and a failed launch stop the whole process
tree. Request Stop also stops tracked children of its ordinary commands. The local
TUI shell and managed workers stop everything when a command exits. Sandbox runtime
lifetimes remain with the [sandbox backend](/gateway/sandboxing#modes-scope-and-backend).
Managed sandbox workspace finalization bounds each container inspection, pause, and
resume command to 30 seconds; a failed or timed-out operation keeps its recovery
receipt rather than treating the pause or resume as successful.

A live ordinary background session blocks cooperative host suspension and safe
Gateway restart until its exit is confirmed.
Graceful Gateway shutdown stops ordinary process trees and waits for cleanup.
After an abrupt crash, raw detached processes and native PTY descendants may
survive. A lost handle does not establish that the process stopped.

A supervised command's timeout also covers startup. The timeout result can return
while cleanup continues; when cleanup is uncertain, it is reported as a failure
rather than proof the command stopped.

On Linux with the default Node runtime, the Gateway spawns commands through a small
spawn broker so each command does not copy the Gateway's memory. On hosts with
1 GiB of RAM or less, or a process memory limit of 1 GiB or less, or if the broker
fails to start, it spawns in-process instead and logs the reason. If the broker is
lost after startup, affected commands fail rather than rerun.

Process helpers drop inherited instrumentation hooks (`--import`, `--require`,
`-r`, `--loader`, and `--experimental-loader`) from `NODE_OPTIONS` and keep other
options such as `--max-old-space-size`. Executed commands keep their environment.
Source installations whose loader runs its own child reaper must build their
process helpers. Portable workers use the native helper from their Node host; in
environments that prohibit process-group signaling, use matching current host and
worker builds, because an unsupported cleanup contract fails before launch.

When spawning long-running child processes outside the exec/process tools (CLI respawns, gateway helpers), attach the child-process bridge helper so termination signals forward and listeners detach on exit/close. This avoids orphaned processes on systemd and keeps shutdown consistent across platforms.

## process tool

Actions:

| Action      | Effect                                                                        |
| ----------- | ----------------------------------------------------------------------------- |
| `list`      | Running + finished sessions.                                                  |
| `poll`      | Drain new output for a session (also reports exit status).                    |
| `log`       | Read aggregated output and input-recovery hints. Supports `offset` + `limit`. |
| `write`     | Send stdin (`data`, optional `eof`).                                          |
| `send-keys` | Send explicit key tokens or bytes to a PTY-backed session.                    |
| `submit`    | Send a carriage return (CR) to a terminal or a line feed (LF) to a pipe.      |
| `paste`     | Send literal text, optionally wrapped in bracketed paste mode.                |
| `kill`      | Request termination, or return retained terminal facts if already finished.   |
| `clear`     | Drop a finished session and schedule its log cleanup; refuses a running one.  |

Notes:

- Only backgrounded sessions are listed. Ordinary records are lost on Gateway restart; durable records are adopted and keep their handle. Looking up a lost ordinary handle advises checking saved output and side effects before rerunning.
- `process` sees its own session's processes and those started by ancestor sessions of the same agent, not sibling sessions, unrelated session trees, or other agents. A sandboxed session can manage an ancestor's process only in the session's sandbox runtime. Participating turns can only list, poll, and read logs for the invited session itself.
- Resetting, starting a new, deleting or archiving a session stops everything it still runs, and so does the end of a hidden subagent's task (a subagent waiting in `sessions_yield` keeps the commands it waits on): in-flight commands, `background: true` services, and leftover processes (SIGTERM, then SIGKILL). It also clears the session's completed records. Other sessions and untracked processes are not affected.
- After an explicit `kill` or task cancellation, `list`, `poll`, `log`, and a repeated `kill` report a confirmed stop as completed, with the signal and cancellation reason. Unexpected termination, timeouts, and cleanup failures remain errors; `finalizationFailed: true` identifies cleanup failure. A repeated `kill` of a finished session returns its terminal facts without signaling. An unknown or cleared session ID does not confirm termination.
- Process output enters chat history when a `poll` or `log` result is recorded, or, in a one-shot run such as `agent --local`, when the run gives the model the tail of a command it did not collect.
- Process context shown at turn start is a snapshot; later `process` results supersede it.
- Reading a finished command with `poll` or `log` in the chat that started it acknowledges its completion. A child can read the same result without canceling the parent's notification.
- Use `log` before recovering an interactive CLI, so the transcript, stdin state, and input-wait hint are visible together. Use `write`, `send-keys`, `submit`, `paste`, or `kill` when you need input or intervention.
- `process list` includes a derived `name` (command verb + target) for quick scans.
- `list`, `poll`, and `log` report `waitingForInput` only when the session has writable stdin and has been idle longer than the input-wait threshold (default 15000 ms, `OPENCLAW_PROCESS_INPUT_WAIT_IDLE_MS`).
- `process log` uses line-based `offset`/`limit`. When both are omitted, it returns the last 200 lines with a paging hint. When `offset` is set and `limit` isn't, it returns from `offset` to the end (not capped to 200).
- `poll` and `log` distinguish output discarded at the aggregate cap from output merely omitted from the pending buffer or retained tail. When earlier output is saved, the note names the [output file](/tools/exec) or, for a durable command, its log. Workspace-only `read` can page a durable log from the transcript that started the command.
- `poll`'s `timeout` waits up to that many milliseconds (clamped to 30000) and returns as soon as new output or completion arrives.
- `process poll` and `process log` are exempt from [loop detection](/tools/loop-detection). When a command's exit will wake the agent, an empty poll says to end the turn (or call `sessions_yield`) instead of polling. Use cron for work that should happen later.

Conversational requests can stop an authorized process or remove its retained
status by exact ID without another confirmation. The current record and scope are
checked immediately before acting, and every later action needs its own
authorization. A stop request does not confirm termination; poll to confirm exit
and cleanup before reporting it stopped.

In [Code Mode](/tools/code-mode), `process` returns its structured details directly.
For `action: "log"`, `output` contains the requested log page, including paging,
retention, and input-recovery hints. Invalid actions and unknown session IDs include
an `error` message alongside `status: "failed"`. Terminal process failures keep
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
filename for each run you want to keep. Redirection follows the
[exec approval policy](/tools/exec-approvals) and may require approval.

Use `yieldMs` for ordinary long-running work, then collect the returned handle when
needed. On a persistent Gateway workspace, the log file remains after process-result
expiry or a Gateway restart; sandbox or worker workspace cleanup can still remove
it. Log files can contain sensitive output: remove them when no longer needed.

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

In confirmed Linux canonical mode, OpenClaw rejects an entire PTY write if
a plain text line would exceed 4,095 bytes across writes. Input stays open.
Newlines and carriage returns end lines. Raw input and writes containing
other control keys pass through unchanged and reset the count. Use a file
for longer lines or edited input.

Set `eof: true` to finish input. On macOS and Linux, canonical PTY commands
such as `cat` and `wc` receive the final partial line and EOF without an added newline.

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
