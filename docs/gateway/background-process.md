---
summary: "Run commands in the background, keep services running, and manage them with the process tool"
read_when:
  - Adding or modifying background exec behavior
  - Debugging long-running exec tasks
title: "Background exec and process tool"
---

Agents run shell commands through the `exec` tool. A slow command moves to the background and returns a session ID. The `process` tool lists, reads, and stops background commands.

- **Ordinary commands** end when the Gateway stops.
- **Services** started with `background: true` on a Linux or macOS Gateway can [survive a restart](#durable-processes).

Commands sent to a remote node (`host=node`) run to completion and never create a background session.

## exec tool

| Parameter        | Description                                                                                                                          |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `command`        | Required. Shell command to run.                                                                                                      |
| `workdir`        | Working directory; omit to use the default.                                                                                          |
| `env`            | Extra environment variables for the command.                                                                                         |
| `yieldMs`        | Milliseconds before an ordinary command returns a session ID (default 10000).                                                        |
| `background`     | Start an independent service immediately.                                                                                            |
| `awaitResults`   | Wait for a bounded command. After two minutes it returns a session ID and keeps running. Cannot be combined with `background: true`. |
| `timeoutSeconds` | Time limit. Default `tools.exec.timeoutSeconds`; services have none unless configured. `0` disables it. See [Timeouts](#timeouts).   |
| `pty`            | Run in a pseudo-terminal when available, for CLIs that need a terminal.                                                              |
| `elevated`       | Run outside the sandbox if elevated mode is allowed (`gateway` by default, or `node` when the exec target is `node`).                |
| `host`           | Exec target: `auto`, `sandbox`, `gateway`, or `node`.                                                                                |
| `node`           | Node id or name, used with `host: "node"`.                                                                                           |

### Running and yielding

- A backgrounded command returns `status: "running"`, a `sessionId`, and a short output tail.
- With `host=node`, `background` and `yieldMs` are ignored with a warning.
- If tool policy blocks `process`, `exec` ignores `yieldMs` and `background` and runs to completion.
- Commands receive `OPENCLAW_SHELL=exec`, so shell profiles can detect them.

### Timeouts

- Moving to the background does not stop the timer. An ordinary command is still killed at `tools.exec.timeoutSeconds`.
- A larger `timeoutSeconds` extends that limit.
- A smaller `timeoutSeconds` only returns the session ID earlier. It kills the command instead when `awaitResults` is set, on a node host, or without the `process` tool.
- For a service, `timeoutSeconds` is its lifetime.
- After a timeout, check for side effects before running the command again.

### Services and leftover processes

- Use `background: true` only for an independent service. The limits are 16 services per session and 64 per Gateway. At the limit, new services fail to start; stop one with `process kill`.
- **Stop** and `/stop` cancel ordinary commands but leave services running.
- Resetting, starting a new, deleting, or archiving a session stops everything it started.
- Deleting an automation that runs in its own session stops the commands and services its runs started. Turning it off leaves them running.
- A hidden subagent's services stop when the subagent finishes. To keep a service, start it from the parent session.
- When a one-shot `openclaw agent --local` run ends, its services keep running and are printed.
- Processes a command leaves behind (`cmd &`, `nohup`, `setsid`, `disown`, or a daemon such as `nginx`) are reported with a session ID, so you can stop them. Their later output is discarded; redirect it to a file to keep it.
- In Docker and Podman sandboxes, leftover processes from one command share one session ID. Custom images need `tr` and `grep`; without them, leftover processes are not tracked or stopped. A process that switches to another user can also be missed, and then counts as stopped.
- If **Stop** or `process kill` cannot confirm that a leftover sandbox session stopped, the session stays open so you can retry. Automatic checks pause after three failures in a row; **Stop** still works. If OpenClaw cannot check the sandbox when a command finishes, it warns you and does not create a session. You can still archive the session or delete the agent, even if a process is running. If the request that ran the command is still active, the first attempt can fail; try again after it stops.
- Each sandbox process check is limited to 4.5 seconds, including any wait for the workspace. A lower setting applies to checks only; stopping processes always gets at least 4.5 seconds. On a slow container engine, raise [`timeouts."sandbox.process-scan"`](/gateway/configuration-reference#operation-timeouts).
- On macOS, a process that leaves the command's process group (`setsid`, `tmux new -d`) is not tracked. Stop it yourself. It does not keep the command's [secret egress proxy](/gateway/secrets/secret-store-and-egress) access open, so later requests can fail with `407`. If it needs no stored secret, start it with [`secretProxy: false`](/gateway/secrets/secret-store-and-egress#run-a-command-without-the-proxy).
- A `pty` request can fall back to a non-terminal process with a warning. OpenClaw cloud workers always do.

### Output retention

- Each session keeps up to 200,000 characters of output. A [long-running MCP job](/cli/mcp/transports#long-running-jobs) keeps its result on top of that, up to 800,000 characters.
- Finished sessions normally expire after `tools.exec.cleanupMs`. Retention targets are 50 finished sessions and 2,000,000 characters total. Results from jobs the turn is waiting for are kept until delivery; count and output pruning also keeps the newest result.

### Completion wakes

When a background command exits, OpenClaw continues the conversation that started it. The agent receives the exit code, duration, and the last 2,000 characters of output. It may stay silent when the result needs no action.

- New output does not start a turn; only the exit does.
- Results that finish together share one turn. A result that OpenClaw could not save gets its own turn.
- Failures and timeouts also wake the session. Commands you cancel do not.
- Isolated cron runs are woken only while the run is active. Jobs with `delivery.mode: "none"` are never woken.
- Subagents and isolated cron runs end with their final reply. They must call `sessions_yield` to wait for a command.
- A hidden subagent's final reply also stops its commands. If it already yielded for a command that is still running, a plain reply keeps the task open instead. The command's exit wakes it, and its parent receives that reply together with the final one. Services never keep a task open.
- The turn runs with the permissions of the person who started the command, checked again at that time. If they lost access, the completion is shown as not run.

To wait for a condition, run one background command that loops until it holds and exits non-zero on failure. Use [cron](/automation/cron-jobs) for reminders and recurring work.

### Env overrides

| Variable                                 | Effect                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `OPENCLAW_BASH_YIELD_MS`                 | Default yield before backgrounding (ms). Default 10000, clamped 10-120000.                      |
| `OPENCLAW_BASH_MAX_OUTPUT_CHARS`         | Output kept per session. Default 200000, clamped 1000-200000.                                   |
| `OPENCLAW_BASH_PENDING_MAX_OUTPUT_CHARS` | Unread output kept per stream. Default 30000, clamped 1000-200000 and limited by the cap above. |
| `OPENCLAW_BASH_JOB_TTL_MS`               | How long finished sessions are kept (ms), bounded to 1m-3h.                                     |
| `OPENCLAW_PROCESS_INPUT_WAIT_IDLE_MS`    | Idle time before a session is marked as likely waiting for input. Default 15000.                |

### Config (preferred over env overrides)

| Key                                   | Default | Effect                                                     |
| ------------------------------------- | ------- | ---------------------------------------------------------- |
| `tools.exec.backgroundMs`             | 10000   | Same as `OPENCLAW_BASH_YIELD_MS`.                          |
| `tools.exec.timeoutSeconds`           | 1800    | Default per-call timeout.                                  |
| `tools.exec.cleanupMs`                | 1800000 | Same as `OPENCLAW_BASH_JOB_TTL_MS`.                        |
| `tools.exec.notifyOnExit`             | true    | Continue the conversation when a background command exits. |
| `tools.exec.notifyOnExitEmptySuccess` | true    | Also continue it when a command succeeds with no output.   |

### Lost background commands

If the Gateway restarts or crashes while an ordinary command is running, the conversation gets a notice after startup. The notice names the session ID and start time and starts a turn, so the agent can decide whether to run the command again.

After a crash on macOS or Windows, or for a command in a sandbox container, the notice says the command may still be running. Check before you repeat it.

Reset, archived, incognito, hidden subagent, and ended cron sessions get no notice.

### Disable automatic completion turns

Completion turns are model turns marked `[OpenClaw exec completion]`. To keep background commands but stop these turns:

```bash
openclaw config set tools.exec.notifyOnExit false
```

`agents.entries.<id>.tools.exec.notifyOnExit` overrides the global value for one agent. Commands already running keep the setting they started with. Read results with `process poll` or `process log`.

### Durable processes

A `background: true` service on the Gateway host keeps running across Gateway restarts:

```json
{ "tool": "exec", "command": "npm run build", "background": true }
```

Requirements:

- **Linux**: systemd 250 or newer and a reachable user manager for the Gateway's user, with `XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS` set.
- **macOS**: the Gateway runs in a logged-in user's GUI session. `launchctl managername` must report `Aqua`.

Otherwise the service runs as an ordinary command with no error, and a restart reports it as [lost](#lost-background-commands). This also applies to:

- sandbox, node, worker, and Windows execution
- incognito sessions
- `pty: true`
- any service that uses the [secret egress proxy](/gateway/secrets#secret-egress-proxy). To survive a restart, start it with [`secretProxy: false`](/gateway/secrets/secret-store-and-egress#run-a-command-without-the-proxy)

What to expect:

- After a restart, `process` commands work with the same session IDs. The command is never run twice.
- Removing a member of an OpenClaw ID v2 claw stops the services they started, also after a restart. The Gateway logs a warning if one may still run. Services started before this was recorded can lack a known starter. They keep running, and the warning lists their units and the command to stop them.
- A host reboot, or logging out on macOS, ends durable services. OpenClaw does not enable linger.
- Interactive input is refused. Use `pty: true` if the service needs input; it then runs as an ordinary command.
- Output goes to a log under `$OPENCLAW_STATE_DIR/processes/`. The log has no size limit and can contain anything the command prints, including secrets. It is deleted when the finished session expires.
- On Linux, each service is a transient `openclaw-proc-<id>` user unit and shares the [host memory budget](/tools/exec#host-memory-protection).
- On macOS, permissions granted to the Gateway or app, such as Full Disk Access, may not apply to the service.
- With a [managed GitHub identity](/gateway/config-tools/github-identity), `gh` and `git` pick up refreshed credentials. The command's own `$GH_TOKEN` keeps its launch value.

## Worker environments

To run managed background work on a paired device, enable [session hosting](/nodes/session-hosting) and select that device for the session.

- Background commands keep running between turns. Later turns can poll, send input, or stop them.
- Cancelling an active turn stops them. So does moving the session, or restarting or stopping the node.
- Completions do not wake the session. Use `process poll` in a later turn.
- Closing a portal does not stop the development server. Use `process kill`.

## Control UI

Open **Processes** from the chat side panel's **+** menu or the header's **Panels** menu. It shows this conversation's running and recently finished commands with their status, duration, and output. **Stop** ends one process. An automation's chat also shows commands from its runs, including after you turn the automation off, except from runs you can't open.

## Process cleanup

Timeouts, cancellation, and `process kill` stop the whole process tree. A running ordinary command blocks safe Gateway restart and host suspension until it exits. Durable services do not.

After a crash, detached processes may survive. Check for them before you repeat work.

## process tool

| Action      | Effect                                                                 |
| ----------- | ---------------------------------------------------------------------- |
| `list`      | Running and finished sessions.                                         |
| `poll`      | Read new output and exit status. `timeout` waits up to 30000 ms.       |
| `log`       | Read all kept output. Supports line-based `offset` and `limit`.        |
| `write`     | Send stdin (`data`, optional `eof`).                                   |
| `send-keys` | Send key tokens or bytes; Enter uses CR for terminals, LF for pipes.   |
| `submit`    | Send Enter: a carriage return to a terminal, or a line feed to a pipe. |
| `paste`     | Send literal text, optionally wrapped in bracketed paste mode.         |
| `kill`      | Request termination.                                                   |
| `clear`     | Remove a finished session. Refuses a running one.                      |

- `process` sees commands from its own session and parent sessions of the same agent. It does not see sibling sessions or other agents. Participants can only list, poll, and read logs.
- `kill` returns `cancellationRequested: true` before the process has stopped. Use `poll` to confirm. `finalizationFailed: true` means cleanup failed.
- Use the full session ID, including the suffix after `:`. If you leave the suffix out, `process` does nothing and lists the full IDs of the matching commands you can access.
- An unknown session ID does not prove that the command stopped or had no side effects. Use `process list` to find the original command. If you can identify it, use its full ID with `poll` or `log`. Check saved output and external state before retrying. Repeat the command only when safe.
- `waitingForInput` appears when a session accepts input and has been idle for 15 seconds. Read `log` first, then send input.
- `log` without `offset` and `limit` returns the last 200 lines. With only `offset`, it returns everything from that line.
- In [Code Mode](/tools/code-mode), failures include an `error` message alongside `status: "failed"`.

## Preserving diagnostic output

`process log` reads only output kept in memory, which an ordinary command loses on restart. To keep a build log, redirect it to a file:

```bash
mkdir -p .dev-runtime && npm run build > .dev-runtime/build.log 2>&1
```

PowerShell on Windows:

```powershell
New-Item -ItemType Directory -Force .dev-runtime -ErrorAction Stop | Out-Null
npm.cmd run build > .dev-runtime/build.log 2>&1
exit $LASTEXITCODE
```

Use a different filename for each run you want to keep. Redirection may need [exec approval](/tools/exec-approvals). Sandbox and worker cleanup can remove the file. Delete logs that contain sensitive output.

## Examples

Run a task longer than the yield window and poll later:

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

Move a build to the background after one second:

```json
{ "tool": "exec", "command": "npm run build", "yieldMs": 1000 }
```

Send stdin:

```json
{ "tool": "process", "action": "write", "sessionId": "<id>", "data": "y\n" }
```

On Linux terminals, a line longer than 4,095 bytes is rejected. Use a file for longer input.

Set `eof: true` to finish input:

```json
{ "tool": "process", "action": "write", "sessionId": "<id>", "data": "abc", "eof": true }
```

Send terminal keys:

```json
{ "tool": "process", "action": "send-keys", "sessionId": "<id>", "keys": ["C-c"] }
```

Submit the current line:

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
