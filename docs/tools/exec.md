---
summary: "Run shell commands with the exec tool: parameters, hosts, background work, and config"
read_when:
  - Using or modifying the exec tool
  - Debugging stdin or TTY behavior
title: "Exec tool"
---

The `exec` tool runs shell commands. Commands can create, edit, or delete files wherever the host or sandbox allows it.
Disabling `write`, `edit`, or `apply_patch` does not make `exec` read-only. To control what may run, see
[Exec approvals](/tools/exec-approvals).

- A finished command returns its output. `aggregated` contains exactly what the command wrote. Notes from OpenClaw are in
  `warningText`, and errors are in `message`.
- A command that still runs returns a `sessionId`. Use the `process` tool to follow it. See
  [Background process](/gateway/background-process).
- Commands on a node (`host=node`) always run in the foreground.
- If the `process` tool is not allowed, commands run in the foreground and `yieldMs` and `background` are ignored.
- After a Gateway restart, the agent continues from saved results. It does not run commands again.

## Host memory protection

On Linux, commands on the Gateway host share one automatic memory limit that protects the Gateway. The limit depends on the
machine's memory and what the Gateway uses. You do not need to configure anything.

If commands exceed the limit, OpenClaw stops a large one and the result says `memory-limit`. Run fewer commands at once or use smaller
input, and check what already completed before you retry.

This does not apply to sandboxes (they have their own limits), `host=node`, Codex-native shell commands, or other operating systems.
Terminal (`pty`) commands are tracked less completely; for long work with child processes, use `background: true` without `pty`.

## Host I/O isolation

On Linux, commands also share a disk I/O limit when the Gateway service has CPU, I/O, and memory delegation. If it does not, startup shows
a warning with instructions. On file systems such as ZFS, only the I/O limit is skipped.

Commands on a Linux host need `prlimit` from util-linux. They do not write core dumps. Docker sandboxes also default to no core dumps;
change this with `docker.ulimits`.

## Parameters

<ParamField path="command" type="string" required>
Shell command to run.
</ParamField>

<ParamField path="workdir" type="string" default="cwd">
Working directory. Relative paths start at the session's default directory. `~` is not expanded. If the default directory was deleted, set an absolute path to an existing directory.
</ParamField>

<ParamField path="env" type="object">
Extra environment variables.
</ParamField>

<ParamField path="yieldMs" type="number" default="10000">
Return after this many milliseconds, at most 120000, and let the command continue. The Stop button and `/stop` cancel it. The end of the agent's turn does not.
</ParamField>

<ParamField path="awaitResults" type="boolean" default="false">
Wait for the result instead of polling, for example for a test or build. A command that still runs after two minutes returns a process
handle if it can continue in the background. Takes precedence over `yieldMs`. Cannot be combined with `background: true`.

In [Code Mode](/tools/code-mode/tool-surface#required-results), set `awaitResults: true` on the outer cell.
</ParamField>

<ParamField path="background" type="boolean" default="false">
Start a service and return immediately. The Stop button does not end it. Stop it with `process` action `kill`. Session reset, new, delete, or
archive also stops it.

On these hosts, a service without `pty: true` also survives Gateway restarts (see
[durable processes](/gateway/background-process#durable-processes)):

- Linux with systemd 250 or later and a user session (`XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS`)
- macOS in a logged-in desktop session

Such a service accepts no input; use `pty: true` if it needs input. Its output is saved under `$OPENCLAW_STATE_DIR/processes/`. A managed
GitHub token is not refreshed while it runs. Everywhere else, including sandboxes, nodes, workers, Windows, incognito sessions, and when the
[secret-egress proxy](/gateway/secrets#secret-egress-proxy) is on, it is an ordinary background process.

On Linux, processes of the same user can read the service's environment with `systemctl --user show`.
</ParamField>

<ParamField path="timeoutSeconds" type="number" default="tools.exec.timeoutSeconds">
Time limit in seconds. `0` turns it off for this call.

- **Normal commands** (Gateway or sandbox, with the `process` tool): a value below the configured timeout only ends the wait, and the command
  keeps running until the configured timeout. A higher value gives the command more time.
- **On a node, with `awaitResults: true`, or without the `process` tool**: the command is stopped. On a
  [saved SSH machine](#saved-ssh-machines), only the wait ends; the command may still run.
- **`background: true`**: the lifetime of the service. For a service that runs until you stop it, use `0`.

For Codex, see [Codex timeouts](/plugins/codex-harness/timeouts).
</ParamField>

<ParamField path="pty" type="boolean" default="false">
Run in a terminal, for programs that need one. On a Linux node, the command gets a terminal but no later input. In a sandbox, on an unsupported
node, or on a cloud worker, it runs without a terminal and returns a warning.
</ParamField>

<ParamField path="host" type="'auto' | 'sandbox' | 'gateway' | 'node'" default="auto">
Where to run. Omit it to use the configured host. `auto` means `sandbox` when a sandbox is active, otherwise `gateway`. A session that
requires a sandbox stays sandboxed.
</ParamField>

<ParamField path="ask" type="'off' | 'on-miss' | 'always'">
Ask for approval. This can only make the configured policy stricter. For calls from channels, it is ignored when the effective host ask is `off`.
</ParamField>

<ParamField path="node" type="string">
Device name or ID. For a [saved SSH machine](/nodes/node-exec#ssh-machines), use its full ID, such as `ssh:Lab`. Omit `host` or set it to `node`.
</ParamField>

<ParamField path="elevated" type="boolean" default="false">
Run outside the sandbox when [elevated mode](/tools/elevated) is enabled for the session.
</ParamField>

## Behavior

### Host selection

- Sandboxing is **off by default**, so commands run on the Gateway host. `host=sandbox` is rejected when no sandbox is active.
- While a sandbox is active, `auto` keeps commands in it and rejects `host=node` and `host=gateway` per call. Set `tools.exec.host` or
  `/exec host=...` to run there.
- `host=node` uses the only connected device that can run commands. If there are several, set `tools.exec.node`, the agent's `exec.node`, or
  `/exec node=...`. SSH machines are never selected automatically.
- If the node or Gateway is not available, `host=node` fails. It never runs the command locally instead.
- For background work on another device, use an [OpenClaw worker session](/nodes/session-hosting).
- `exec denied: executable could not be resolved` means OpenClaw did not find the program. Check the spelling and the Gateway's `PATH`, or
  use an absolute path.

### Shell and environment

- On macOS and Linux, exec uses `SHELL`. If that is not usable, or is `fish`, it uses `bash` or `sh`. On Windows, it prefers PowerShell 7
  (`pwsh`), then Windows PowerShell 5.1.
- On a macOS or Linux Gateway, bash and zsh commands get your shell's aliases, functions, and tool environments such as Conda, asdf, pyenv, and
  rbenv. Variables that look like secrets are left out. Set `OPENCLAW_EXEC_SHELL_SNAPSHOT=0` in the Gateway environment to turn this off.
- `env.PATH` and loader variables (`LD_*`, `DYLD_*`) are rejected on hosts.
- Git paging is off. Custom `GIT_PAGER`, `PAGER`, and `MANPAGER` values are blocked.
- Commands get `OPENCLAW_SHELL=exec`. Runs from a channel also get sender and chat ids in `OPENCLAW_CHANNEL_CONTEXT`, if the channel provides
  them. For nodes, see [node execution context](/nodes/node-exec#channel-and-subagent-context).
- `exec` cannot run `openclaw channels login` or `/approve`. Run channel login in a terminal on the Gateway host, or use a login tool such as
  `whatsapp_login`.

### Git in shared clones

On a macOS or Linux Gateway and in its Docker and Podman sandboxes, OpenClaw adds a Git wrapper to the agent's `PATH`. It avoids slow downloads in
partial clones and makes heavy commands in a shared clone take turns. It is not a security boundary. For a second checkout, use `git worktree add`.

What you may notice:

- **A commit seems to be missing.** `git cat-file -e/-t`, `git rev-parse --verify`, and `git merge-base --is-ancestor` check only local
  objects. Run `git fetch origin <sha> --negotiation-tip=origin/main`, then check with `git rev-parse --verify <sha>^{commit}`.
- **A history command stops because files are missing.** Put `--` before paths and use a narrower path. You can also set `--since`, or a
  revision range for `blame`.
- **A command waits.** Heavy commands in the same clone wait up to 30 seconds for each other.
- **An option is refused.** In clones with linked worktrees that share `.git/shallow`, `git fetch` and `git pull` refuse `--depth`, `--deepen`,
  `--shallow-since`, `--shallow-exclude`, `--unshallow`, and `--update-shallow`. Fetch without them. For older history, run
  `openclaw doctor --fix`. Shared partial clones also refuse `--no-filter`.

### Secrets and identity

- Shared-store `env` entries are plain text. Commands on the Gateway host get them from the next agent run. Sandboxes, nodes, ACP, and
  Codex-native shell commands do not. With Codex, use `gateway_exec`.
- With the optional [secret egress proxy](/gateway/secrets#secret-egress-proxy), commands get placeholders instead of `secret` entries. The proxy
  replaces them in outgoing HTTPS requests.
- With a [managed GitHub identity](/gateway/config-tools#tools.github), commands on the Gateway host use that profile's credential. If the profile
  is not available, the command fails and tells you to reconnect. Sandboxes do not get the identity unless you set
  `agents.entries.<id>.tools.github.allowInSandbox: true` (Docker and Podman only; the security audit warns about it). See
  [sandbox GitHub identity](/gateway/config-tools/github-identity#sandbox-opt-in).

### One-time stdin from Discord

For a one-time value, request Gateway `exec` with `protectedInput: true`. Provide one
absolute executable path and literal, space-separated arguments. Do not include the
value in the command. This mode does not support shell syntax, environment overrides,
PTYs, elevation, background jobs, Windows, or execution on a node.

The command requires a human **Allow once** decision even if ordinary exec would not
ask for approval. OpenClaw then sends a link to an HTTPS Control UI form from the
originating Discord conversation. The requester signs in and enters the value in
the masked field, not in Discord chat. The prompt expires with the approval.

The Gateway hands the value to the approved command on stdin without saving it to the
secret store. It redirects stdout and stderr before the command starts and reports
only its exit status. Only approve commands you trust to handle the value; this mode
does not prevent an approved command from writing to its own files or using the network.

### Commands exec rejects

In every mode, including `full`, `exec` rejects commands that it cannot check:

- **Control characters:** carriage returns, vertical tabs, or form feeds outside quotes. Convert CRLF to LF, or use `printf '\r'`. Windows
  accepts CRLF.
- **Size:** more than 131,072 characters, or more than two shell wrappers such as `bash -c` inside each other. Use a script file.
- **All commands**, if the command parser cannot load. Restart OpenClaw. If that does not help, reinstall or update it.

### Long-running work and output

- Start long-running work once. When a background command ends, the agent gets a new turn with the exit code, the duration, and the last 2,000
  characters of output. If there is more, the message includes `Full output: <path>`.
- Output files in the Gateway host's temporary directory are limited to 64 MiB. They are deleted with the conversation, or after
  [30 days without activity](/tools#large-tool-results) in it. Files of running commands stay. Sandboxes and nodes have no output file.
- To turn these turns off, set `tools.exec.notifyOnExit=false`. The agent must then collect the result with `process poll`. To skip only
  successful commands without output, set `tools.exec.notifyOnExitEmptySuccess=false`.
- Hidden sub-agents and isolated cron runs must call `sessions_yield` to wait for a background command. Cron jobs with delivery `none` do not
  report the end of a command.
- For reminders and recurring work, use [automations](/automation/cron-jobs), not sleep or polling loops.

## Config

| Key                                   | Type                                               | Default                  | Description                                                                                                                  |
| ------------------------------------- | -------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `tools.exec.timeoutSeconds`           | number                                             | `1800`                   | Default per-command timeout in seconds. `0` disables it. See [Parameters](#parameters).                                      |
| `tools.exec.host`                     | string                                             | `auto`                   | `auto`, `sandbox`, `gateway`, or `node`. `auto` resolves to `sandbox` when a sandbox runtime is active, otherwise `gateway`. |
| `tools.exec.mode`                     | string                                             | host-derived             | Saved execution mode. See [Modes](#modes).                                                                                   |
| `tools.exec.reviewer.model`           | string                                             | configured agent primary | Provider/model for `mode=auto` review.                                                                                       |
| `tools.exec.reviewer.timeoutMs`       | number                                             | `30000`                  | Reviewer time limit. After that, a human is asked.                                                                           |
| `tools.exec.reviewer.thinking`        | `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | provider default         | Reviewer reasoning effort. Not inherited from the main agent.                                                                |
| `tools.exec.reviewer.fastMode`        | boolean                                            | provider default         | Request Fast (priority) processing on supported OpenAI Responses and ChatGPT/OAuth routes. May cost more.                    |
| `tools.exec.node`                     | string                                             | unset                    | Device for `host=node`, by name or ID. Use the full ID for an SSH machine. Needed when several devices qualify.              |
| `tools.exec.notifyOnExit`             | boolean                                            | `true`                   | Give the agent a new turn when a background command ends.                                                                    |
| `tools.exec.notifyOnExitEmptySuccess` | boolean                                            | `true`                   | Do this also for successful commands without output.                                                                         |
| `tools.exec.approvalRunningNoticeMs`  | number                                             | `10000`                  | Emit one "running" notice when an approval-gated exec runs longer than this. `0` disables it.                                |
| `tools.exec.strictInlineEval`         | boolean                                            | `false`                  | See [Inline eval](#inline-eval-strictinlineeval).                                                                            |
| `tools.exec.commandHighlighting`      | boolean                                            | `false`                  | Highlight parts of the command in approval prompts.                                                                          |
| `tools.exec.pathPrepend`              | string[]                                           | unset                    | Directories to put first on `PATH`. Not used on nodes.                                                                       |
| `tools.exec.safeBins`                 | string[]                                           | unset                    | Stdin-only safe binaries that run without allowlist entries. See [Safe bins](/tools/exec-approvals#safe-bins-stdin-only).    |
| `tools.exec.safeBinTrustedDirs`       | string[]                                           | `/bin`, `/usr/bin`       | Extra trusted directories for `safeBins` path checks. `PATH` entries are never auto-trusted.                                 |
| `tools.exec.safeBinProfiles`          | object                                             | unset                    | Custom argv policy per safe bin (`minPositional`, `maxPositional`, `allowedValueFlags`, `deniedFlags`).                      |
| `tools.exec.applyPatch.enabled`       | boolean                                            | `true`                   | Enable [`apply_patch`](/tools/apply-patch).                                                                                  |
| `tools.exec.applyPatch.workspaceOnly` | boolean                                            | `false`                  | Restrict patches to the workspace for host execution.                                                                        |
| `tools.exec.applyPatch.allowModels`   | string[]                                           | unset                    | Model ids allowed to use `apply_patch`, raw (`gpt-5.4`) or full (`openai/gpt-5.4`). Unset allows all models.                 |

Per-agent overrides live under `agents.entries.<id>.tools.exec`. By default, commands on the Gateway and nodes run without approval (`mode=full`). To change this, see [Modes](#modes). To turn exec off, use `tools.deny: ["exec"]`, globally or per agent.

```json5
{
  tools: {
    exec: {
      pathPrepend: ["~/bin", "/opt/oss/bin"],
      reviewer: { model: "openai/gpt-5.6-terra", thinking: "low", fastMode: true },
    },
  },
}
```

### Modes

`tools.exec.mode` sets what may run and when to ask.

| Mode        | security    | ask       | Behavior                                                                                                        |
| ----------- | ----------- | --------- | --------------------------------------------------------------------------------------------------------------- |
| `deny`      | `deny`      | `off`     | Exec is denied.                                                                                                 |
| `allowlist` | `allowlist` | `off`     | Only allowlisted or safe-bin commands run; nothing else is asked.                                               |
| `ask`       | `allowlist` | `on-miss` | Allowlist matches run directly; everything else asks a human.                                                   |
| `auto`      | `allowlist` | `on-miss` | Allowlist and safe-bin matches run directly; eligible misses get an `allow`, `deny`, or `ask` reviewer verdict. |
| `full`      | `full`      | `off`     | No ordinary policy prompts; see [strict inline eval](#inline-eval-strictinlineeval).                            |

These modes do not apply to ACP harnesses started with `sessions_spawn`. To block those, use `tools.deny: ["exec"]` or `acp.enabled: false`; see
[ACP sandbox compatibility](/tools/acp-agents/delivery#sandbox-compatibility).

To require approval for one run, send `/exec ask=always` with your message. For a whole session, use
[session permission modes](/gateway/permission-modes).

In `auto` mode, a reviewer model decides on each command that the allowlist does not cover:

- `allow` runs a low- or medium-risk command once.
- `deny` gives the agent a reason. It must choose something safer or ask you.
- `ask` asks a human. This also happens when the reviewer fails or times out.

The reviewer sees the command and the names of environment variables, but not their values and not the conversation. Some commands always go to
a human, such as `bash -lc ...`, `env` with assignments, and Codex app-server commands. See
[Interpreter/runtime commands](/tools/exec-approvals#interpreter%2Fruntime-commands).

Revoking the host policy blocks a command that has not started. It does not stop a running one.

### Inline eval (`strictInlineEval`)

Set `tools.exec.strictInlineEval: true` to require approval for code passed on the command line, even when policy allows `full`/`off`. The default is
`false`.

It covers `python -c`, `node -e`, `ruby -e`, `perl -e`, `php -r`, `lua -e`, `osascript -e`, and forms of `awk`, `find -exec`, `git`, `make`, `sed`, and
`xargs`. For Git, it covers options that can run commands, such as `-c` shell aliases, `core.pager`, `core.sshCommand`, `core.editor`,
`core.fsmonitor`, `core.hooksPath`, `--config-env` with these keys, `--upload-pack`, `--receive-pack`, and `--exec`.

- In `mode=auto`, the reviewer may allow a low- or medium-risk command.
- `allow-always` does not save these commands, and `askFallback: "full"` does not allow them.

<Warning>
The check does not apply on the Gateway in a full-permission session, or in elevated-full mode when both policies are `full`/`off`. See
[Session permission modes](/gateway/permission-modes) and [Elevated mode](/tools/elevated).
</Warning>

### PATH handling

- `host=gateway`: uses your login shell's `PATH`, with `tools.exec.pathPrepend` first.
- `host=sandbox`: uses the container's `PATH`, with `tools.exec.pathPrepend` first.
- `host=node`: `tools.exec.pathPrepend` does not apply, and the result shows a warning. Set `PATH` in the node's service, or install tools in standard
  locations.
- Local Codex commands also use `tools.exec.pathPrepend`. A per-agent list replaces the global one.

The `openclaw` command inside `exec` controls the running Gateway, so `openclaw status` and `openclaw gateway restart` work. Commands do not get the
Gateway's port, token, or password as environment variables. To reach the Gateway with a different state directory or config, pass `--port` and `--token`.

### Device binding

In **Settings → Devices → Device binding**, choose a default device or set one for an agent. **Any device** clears the default; **Use default** clears an agent's override. A device that is gone is marked **Unavailable**.

From the CLI, replace `main` with the agent ID:

```bash
openclaw config get agents.entries
openclaw config set 'agents.entries.main.tools.exec.node' "node-id-or-name"
```

### Saved SSH machines

Everyone on the same Gateway shares the [saved SSH machines](/nodes/node-exec#ssh-machines). Anyone who can use an agent can ask it to run commands on that agent's allowed machines, as the SSH account saved for the machine. Access limits apply per agent, not per person.

To restrict an agent, open **Settings → Agents**, choose the agent, then open **Tools → SSH machines**. **All saved machines** includes future additions. With **Selected only**, choose the allowed machines; leave them all off to allow none.

Ask the agent to list available nodes, then choose a machine. For example, `{"node":"ssh:Lab","command":"hostname"}` runs one command on Lab. In the Control UI, admins can [add an SSH machine to a request](/nodes/node-exec#ssh-machines) with `/devices`. SSH runs foreground commands only, without `env` overrides or `pty`.

Your exec approval settings apply. In `full` mode, ordinary SSH commands run without a prompt. In `ask` and `auto` modes, a person must approve each SSH command, even if it is on the allowlist.

If a command times out, check the remote machine before retrying. The command may still be running.

### macOS Local Network access

A Gateway running as a macOS LaunchAgent can fail to reach LAN devices even when the same command works in Terminal. If commands fail with `EHOSTUNREACH`, check [Local Network permission for the Gateway runtime](/platforms/mac/permissions#local-network-access-for-the-gateway), or run the command on a node that has access with `host=node`.

### Python environments (`uv`)

Set `PYTHONPLATLIBDIR` in Gateway `env.vars` or the shared store, the node service environment for direct execution, or the macOS app environment for companion execution. Workspace `.env` files and host exec overrides cannot set it. Alternatively, select a Python interpreter packaged for your layout.

In [uv projects](https://docs.astral.sh/uv/guides/projects/), set `workdir` to the project directory. To avoid `ModuleNotFoundError` from the host's Python, add this to `AGENTS.md`:

```md
- Run Python scripts with `uv run python3 script.py`.
```

## Session overrides (`/exec`)

Send `/exec host=... node=...` on its own to set where commands run in this session. `security` and `ask` apply to the **current message only**, so
send them together with the task. Send `/exec` alone to see the current values.

```text
/exec host=node node=worker-1
/exec security=allowlist ask=always inspect the build output
```

Only **authorized senders** can use `/exec` (channel allowlists, pairing, and access groups). Internal Gateway and webchat clients need
`operator.admin` to save where commands run. `/exec` does not change the config.

For a session-wide policy, use a [permission mode](/gateway/permission-modes). With one set, `/exec` can only make the policy stricter. In the API, set
`permissionMode` (`read-only`, `guarded`, `workspace`, or `full`). `sessions.patch` and `sessions.patchMany` reject `execSecurity` and `execAsk` with
`INVALID_REQUEST`.

## Exec approvals (companion app / node host)

When a command needs approval, the call waits and returns the result after you approve. Some flows return `status: "approval-pending"` with an approval id
instead; the command has not started yet. If you deny it or it times out, it does not run. See [Exec approvals](/tools/exec-approvals).

## Allowlist + safe bins

In allowlist mode, every part of a pipeline or chain (`;`, `&&`, `||`) must be on the allowlist or be a safe bin. Redirections are not supported.

`safeBins` is only for small filters that read stdin. Do not add interpreters such as `python3`, `node`, or `bash`. See
[Allowlist](/tools/exec-approvals#allowlist-per-agent), [Safe bins](/tools/exec-approvals#safe-bins-stdin-only), and
[Safe bins versus allowlist](/tools/exec-approvals#safe-bins-versus-allowlist).

## Examples

Foreground:

```json
{ "tool": "exec", "command": "ls -la" }
```

Wait for a test or build:

```json
{ "tool": "exec", "command": "npm run build", "awaitResults": true, "timeoutSeconds": 120 }
```

Follow a command that is still running (`timeout` is at most 30000 ms):

```json
{"tool":"exec","command":"npm run build"}
{"tool":"process","action":"poll","sessionId":"<id>","timeout":30000}
```

Start background work:

```json
{ "tool": "exec", "command": "npm run build", "background": true }
```

Send keys. Wait for the first output before you send arrow keys, Home, or End:

```json
{"tool":"process","action":"send-keys","sessionId":"<id>","keys":["Enter"]}
{"tool":"process","action":"send-keys","sessionId":"<id>","keys":["C-c"]}
{"tool":"process","action":"send-keys","sessionId":"<id>","keys":["Up","Up","Enter"]}
```

Use `literal` for text and `hex` for exact bytes. They are sent in the order text, bytes, keys:

```json
{
  "tool": "process",
  "action": "send-keys",
  "sessionId": "<id>",
  "literal": "hello ",
  "hex": ["c3", "a9"],
  "keys": ["Enter"]
}
```

Submit the current line:

```json
{ "tool": "process", "action": "submit", "sessionId": "<id>" }
```

Paste text. Set `bracketed: true` or `false` to force bracketed paste on or off:

```json
{ "tool": "process", "action": "paste", "sessionId": "<id>", "text": "line1\nline2\n" }
```

## apply_patch

[`apply_patch`](/tools/apply-patch) edits several files in one step. It is on for every model by default. Configure it under `tools.exec.applyPatch`:

```json5
{
  tools: {
    exec: {
      applyPatch: { workspaceOnly: true, allowModels: ["gpt-6-astra"] },
    },
  },
}
```

`allow: ["write"]` also allows `apply_patch`, but `deny: ["write"]` does not deny it. To deny it, use `deny: ["apply_patch"]` or `deny: ["group:fs"]`.

## Related

- [Exec Approvals](/tools/exec-approvals) — approval gates for shell commands
- [Sandboxing](/gateway/sandboxing) — running commands in sandboxed environments
- [Background Process](/gateway/background-process) — long-running exec and process tool
- [Security](/gateway/security) — tool policy and elevated access
- [Code Mode](/tools/code-mode) — a runtime where the model writes a program that calls the hidden tool catalog
- [`apply_patch`](/tools/apply-patch) — apply a structured edit instead of shelling out
- [Tokenjuice](/tools/tokenjuice) — compacting large command output
