---
summary: "Exec tool usage, stdin modes, and TTY support"
read_when:
  - Using or modifying the exec tool
  - Debugging stdin or TTY behavior
title: "Exec tool"
---

Run shell commands in the workspace. `exec` is a mutating shell surface: commands can create, edit, or delete files wherever the selected host or sandbox filesystem permits. Disabling filesystem tools such as `write`, `edit`, or `apply_patch` does not make `exec` read-only.

Gateway, sandbox, and worker-local execution support foreground and background execution through `process`. Remote `host=node` execution is synchronous and never creates a `process` session. If `process` is disallowed, local `exec` also runs synchronously and ignores `yieldMs`/`background`. Background sessions are scoped to their originating session; child sessions in the same agent can also manage ancestor processes (a sandboxed child only when the process runs in its sandbox runtime). See [Background process](/gateway/background-process) for the `process` tool, completion wakes, and durable processes.

Completed calls return command output directly. Use `process` only when `exec` reports that a command is still running and returns a `sessionId`; an identifier printed by the command is ordinary output, not a process handle.

On the Gateway or in its sandbox:

- Workdir errors and failed foreground results include a concise diagnostic in `message`, separate from command output in `aggregated`.
- A successful foreground command returns exactly what it wrote in `aggregated`. Notes OpenClaw adds about the call are in `warningText`.
- A foreground command that ran for 10 seconds or more (without timing out) ends its model-visible text with its duration, such as `(took 1m14s)`. `durationMs` carries the exact value.

Headless node-host commands terminated by a signal include the signal name in the result. Output printed before termination does not mean the command succeeded.

After a Gateway restart, the agent continues your request from saved results and reports unknown outcomes without replaying commands.

## Host memory protection

On Linux, Gateway-hosted foreground, PTY, background, and durable exec commands share one automatic memory budget. One command can use the whole unused allowance; more commands do not multiply it. No configuration is required.

- **RAM allowance:** computed from physical memory or the Gateway's cgroup limits (including parent slices), whichever is smaller, minus a host reserve (the larger of 256 MiB or one eighth of capacity) and a Gateway reserve (the larger of one eighth of capacity or 1.5 times the Gateway's resident usage). On small hosts it is never less than the smaller of one quarter of capacity and half the RAM left after the Gateway's resident usage. It is recomputed when each command starts.
- **Swap allowance:** the smallest of host swap, the inherited swap limit, and one quarter of capacity. Swap does not enlarge the RAM allowance.
- **Accounting:** each process is charged its proportional share (PSS) of RAM and swap. Durable units also get hard RAM and swap bounds equal to the shared allowance.
- **Soft limit:** with writable Linux service delegation, ordinary commands share a `memory.high` limit equal to the RAM allowance, so cache-heavy work can slow under reclaim. If the policy cannot be applied, exec continues with a warning. Changing service delegation requires a Gateway restart.
- **Enforcement:** usage is sampled every one to five seconds. On excess, OpenClaw cancels a large contributor and the result reports `memory-limit`, with a RAM and swap diagnostic in the process output.

Sampled enforcement can overshoot during rapid allocation. PTY commands track only the live command's descendants; for supervised long-running work whose children daemonize, use `background: true` without PTY. Dedicated Azure Sandbox workers use the provider's outer memory boundary instead.

This policy does not apply to sandbox backends (they keep their own limits), remote `host=node`, Codex-native shell commands, or non-Linux hosts. If work exceeds the allowance, reduce concurrency or input size and inspect completed side effects before retrying.

## Host I/O isolation

When a Linux Gateway service delegates CPU, I/O, and memory controllers, ordinary Gateway-hosted commands run below a shared I/O ceiling that protects the Gateway database. Commands with the same session key share a child ceiling of half that bandwidth and IOPS budget; commands without a session key share one separate ceiling. Cancellation and memory enforcement still target only the owned command tree. Startup reports unavailable delegation with Doctor guidance.

On a state filesystem without a block device (such as ZFS), only the I/O ceiling is skipped, with a startup warning; CPU weighting and memory protection still apply.

Linux host command processes and their descendants receive `RLIMIT_CORE=0`. Host execution requires `prlimit` from util-linux in a trusted system directory (including the NixOS system profile). Docker sandboxes default to `core=0` through `docker.ulimits`; an explicit configured core limit wins. Durable commands get the same zero limit on Linux and macOS. Cores piped to a collector follow the collector's policy.

## Parameters

<ParamField path="command" type="string" required>
Shell command to run. Gateway-hosted commands containing a literal NUL (U+0000) return an error before launch. Empty arguments, newlines, and literal backslash-zero text are valid.
</ParamField>

<ParamField path="workdir" type="string" default="cwd">
Working directory. For local execution, relative paths resolve against the session's default cwd. `~` is not expanded.
</ParamField>

<ParamField path="env" type="object">
Environment overrides merged on top of the inherited environment.
</ParamField>

<ParamField path="yieldMs" type="number" default="10000">
Return a running process handle after this delay (ms), at most 120000; larger values are capped and the result says so. On the Gateway and in its sandbox, a yielded command stays owned by its request: the browser's Stop button and `/stop` cancel it. Normal model completion leaves it running.
</ParamField>

<ParamField path="awaitResults" type="boolean" default="false">
Wait for output from a bounded test or build instead of polling. If the command still runs after two minutes and supports background continuation, exec returns its process handle; follow the result's guidance to collect output. Otherwise exec keeps waiting. Takes precedence over `yieldMs`. Cannot be combined with `background: true`.

In [Code Mode](/tools/code-mode/tool-surface#required-results), set `awaitResults: true` on the outer cell to apply the same wait to nested shell commands.
</ParamField>

<ParamField path="background" type="boolean" default="false">
Start a deliberately independent service immediately. Request Stop leaves it running; stop it with `process` action `kill`. Use `yieldMs` for ordinary work. Session reset, new, delete, or archive stops it.

A Gateway-hosted service without `pty: true` runs as a [durable process](/gateway/background-process#durable-processes) and survives Gateway restarts on Linux with systemd 250 or newer and a reachable user manager (`XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS`), or on macOS in a logged-in GUI session (`launchctl managername` reports `Aqua`). Elsewhere it runs as an ordinary background process with no error: sandbox, node, worker, and Windows execution, hosts without a user manager (for example a service account without linger), incognito sessions, `pty: true`, and while the [secret-egress proxy](/gateway/secrets#secret-egress-proxy) is enabled. Yielded commands always stay ordinary.

A durable service has no interactive input (`process write`, `send-keys`, `submit`, and `paste` are refused); use `pty: true` when it needs input. A managed GitHub identity token is injected at launch and is not refreshed. Output appends under `$OPENCLAW_STATE_DIR/processes/`.

On Linux, a durable unit's launch environment is held in user-manager unit properties that the same Unix user can read with `systemctl --user show`. On macOS it is written to a private (`0600`) spec file under `$OPENCLAW_STATE_DIR/processes/` that the wrapper deletes before the command starts; it is never placed in the launchd job definition. Launch environment values are not copied into OpenClaw state-database records or logs.
</ParamField>

<ParamField path="timeoutSeconds" type="number" default="tools.exec.timeoutSeconds">
Seconds before this call returns:

- **Handle available** (gateway or sandbox host, `process` tool available, no `awaitResults`): a value below the configured timeout only ends the wait; the command keeps running until the configured timeout. A larger value extends the kill deadline.
- **No handle** (paired node, `awaitResults: true`, no `process` tool): the timeout limits command runtime. On a [saved SSH machine](#saved-ssh-machines) it ends only the local wait; the remote command may still be running. [Mac companion approval](/platforms/mac/xpc) can add waiting time before launch.
- **`background: true`**: the call returns at once, so the value is the service lifetime.

The kill deadline applies even after `background` or `yieldMs` returns a session ID. `timeoutSeconds: 0` disables the timeout for that call; for a persistent service, use `background: true` with `timeoutSeconds: 0` and stop it with `process` action `kill`. Codex foreground `node_exec` inherits this budget; see [Codex timeouts](/plugins/codex-harness/timeouts).
</ParamField>

<ParamField path="pty" type="boolean" default="false">
Run in a pseudo-terminal when available, for TTY-only CLIs, coding agents, and terminal UIs. On a paired Linux node that supports PTYs, the command gets a terminal but cannot receive follow-up input. In a sandbox, on an unsupported paired device, or on an OpenClaw cloud worker, the command runs without a PTY and returns a warning; use noninteractive flags.
</ParamField>

<ParamField path="host" type="'auto' | 'sandbox' | 'gateway' | 'node'" default="auto">
Where to execute. Omit or use `auto` to inherit the configured exec host, including agent and session overrides. A configured `auto` resolves to `sandbox` when a sandbox runtime is active and `gateway` otherwise. A session that requires a sandbox stays sandboxed. The tool schema lists only hosts the session's policy permits. Hostname-like values are rejected.
</ParamField>

<ParamField path="ask" type="'off' | 'on-miss' | 'always'">
The baseline comes from `tools.exec.mode` and host approvals. A per-call `ask` can only harden it. For channel-origin calls, it is ignored when the effective host ask is `off`.
</ParamField>

<ParamField path="node" type="string">
Device name or ID. For a [saved SSH machine](/nodes/node-exec#ssh-machines), use its full ID, such as `ssh:Lab`. Omit `host` or set it to `node`; any other explicit host, including `auto`, is rejected. The usual host policy and approvals apply.
</ParamField>

<ParamField path="elevated" type="boolean" default="false">
Escape the sandbox onto the configured host path (`gateway`, or `node` when `tools.exec.host=node` or the session default is `host=node`) when [elevated mode](/tools/elevated) is enabled for the session. Elevated `full` skips approvals only when the effective security and ask policy already allow `full` and `off`.
</ParamField>

## Behavior

### Host selection

- Sandboxing is **off by default**, so `host=auto` resolves to `gateway`. Explicit `host=sandbox` is rejected when no sandbox runtime is active.
- While a sandbox runtime is active, `auto` keeps exec in the sandbox and rejects per-call `host=node` and `host=gateway`. Set `tools.exec.host` (or `/exec host=...`) to run there.
- `gateway` and `node` approvals are controlled by the [host approvals file](/tools/exec-approvals).
- With `host=node` and no target or binding, exec selects the only connected device that supports `system.run`. If several qualify, set `tools.exec.node`, the agent's `exec.node`, or `/exec node=...`. It never selects an SSH machine automatically or uses the active Canvas target. Results identify the device.
- If the Gateway is unreachable (for example `openclaw agent --local` with no Gateway running) or the target is unavailable, `host=node` is refused and never falls back to local execution. To use the configured host instead, omit both `node` and `host`.
- Remote `host=node` calls ignore `background`/`yieldMs` and return a warning with the result. For background work on a paired device, use an [OpenClaw worker session](/nodes/session-hosting); see [Worker environments](/gateway/background-process#worker-environments).
- In Gateway allowlist mode, `exec denied: executable could not be resolved` means static analysis could not locate the executable. Check spelling and the Gateway's `PATH`, or use an absolute path.

### Shell and environment

- On non-Windows hosts, exec uses `SHELL`. If `SHELL` is unset or a placeholder such as `/usr/sbin/nologin` or `/usr/bin/false`, it uses `bash` from `PATH`, then `sh`. If `SHELL` is `fish`, it prefers `bash` or `sh`. The `shell=` field in the runtime prompt names the shell host exec uses.
- On Windows, exec prefers PowerShell 7 (`pwsh`) and falls back to Windows PowerShell 5.1. Native Windows shells keep `SystemRoot` when launched with a replacement environment.
- On non-Windows gateway hosts, bash and zsh commands source a startup snapshot of aliases, functions, and a safe environment set (including Conda, micromamba, asdf, pyenv, and rbenv state) stored under `$OPENCLAW_STATE_DIR/cache/shell-snapshots/`. Secret-looking variables are excluded. Sandbox and node exec do not use it. Set `OPENCLAW_EXEC_SHELL_SNAPSHOT=0` in the Gateway environment to disable it.
- Host execution rejects `env.PATH` and loader overrides (`LD_*`/`DYLD_*`).
- `GIT_PAGER` and `PAGER` values of exactly `"cat"` or empty are normalized to empty, which disables Git paging. Other pager values and `MANPAGER` overrides are blocked.
- Spawned commands receive `OPENCLAW_SHELL=exec`. Channel-origin runs also receive sender and chat ids in `OPENCLAW_CHANNEL_CONTEXT` when the channel provides them. Nodes receive routing context separately; see [node execution context](/nodes/node-exec#channel-and-subagent-context).
- Gateway, container sandbox, and node POSIX shells receive the command through an environment variable instead of `-c` argv, so `pgrep -f` or `pkill -f` inside a command does not match its own shell. `ps e` still shows it. Saved SSH machines, SSH and OpenShell sandboxes, and Windows shells pass the command as argv. Without a shell snapshot, bash reports a signal-killed final command as exit code 128+N.
- `exec` cannot run `openclaw channels login` or `/approve`. Run channel login in a terminal on the gateway host or use a channel login tool such as `whatsapp_login`.

### Git in shared clones

On POSIX Gateway hosts and their Docker/Podman sandboxes, a Git wrapper on the agent's `PATH` avoids expensive lazy fetches in partial clones and paces heavy history walks in shared blobless clones. It is a performance default, not a security boundary: absolute Git paths, shell aliases, native harness shells, node execution, and SSH/Crabbox sandboxes bypass it. For a second checkout, use `git worktree add` or the repository's checkout workflow instead of an independent clone.

**Offline probes.** `git cat-file -e/-t`, `git rev-parse --verify`, and `git merge-base --is-ancestor` never fetch. A failed probe means the object is not local, not that it does not exist upstream.

**Batched blob fetches.** In shared blobless clones, content and history commands (`show`, `diff`, `log -p`, `log -S/-G`, `blame`, `grep` on revisions, `restore`, `checkout`) fetch missing objects from `origin` before running.

- Put `--` before pathspecs so preparation stays bounded. Discovery stops after about five seconds, 2,048 objects, 128 KiB of IDs, or 8 MiB of raw records. `git merge-tree [--trivial-merge] <base> <ours> <theirs>` uses the same limits. A `log -S/-G` search with an explicit pathspec continues past them in batches.
- If required blobs stay missing, the command stops. Add a narrower pathspec, use `git grep` on specific revisions, or set a `--since` bound (a revision range for `blame`).
- `git merge`, `git rebase`, and commits with a pre-commit hook reuse local blobs and request only missing ones. Requests over 2,048 IDs or 128 KiB, and a custom `GIT_EXEC_PATH`, keep normal Git behavior.

**Memory limits and waits.** Git pack mappings are limited to 32 MiB each and 256 MiB total; explicit Git settings win. With `flock` or `lockf`, heavy operations in the same clone also wait up to 30 seconds for each other, then proceed.

| Operation                                                                                                                     | Pack limits | Waits                      | Skips the wait                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `git log`                                                                                                                     | Yes         | Full `--all` walks         | A positive result limit, unless the search filters by message, author, committer, merges, `-S`/`-G`, or path; a zero count; `--no-walk`; `--stdin` |
| `git bundle verify` on a file                                                                                                 | Yes         | Yes                        |                                                                                                                                                    |
| Detached HEAD to another full commit ID (`git checkout --detach`, `git switch --detach`/`-d`)                                 | Yes         | Yes                        | Quiet checkouts                                                                                                                                    |
| New branch from detached HEAD (`git switch -c topic main`, `git checkout -b topic main`)                                      | Yes         | Yes                        | Starting at the current commit, or no start point                                                                                                  |
| `git fetch` from one source with a filter, a full object ID, a destination ref or `tag <name>`, or from an absolute directory | No          | Yes                        | `--stdin`                                                                                                                                          |
| `git fetch` from a local bundle                                                                                               | Yes         | Yes                        | `--stdin` (also skips the pack limits)                                                                                                             |
| `git for-each-ref --sort` by committer, author, creator, or tagger date                                                       | No          | Yes, even with `--count=1` | Ref patterns                                                                                                                                       |
| Missing blobs during merge, rebase, or a pre-commit hook                                                                      | No          | Yes                        | Blobs already local                                                                                                                                |
| `git show --format= -U0 <full-commit-id>`                                                                                     | Yes         | No                         |                                                                                                                                                    |

For `git show`, use one full hexadecimal ID with `-U0` or `--unified=0`. Only `--format`, `--pretty`, `--no-color`, and `-p`/`--patch` can be added; a ref such as `HEAD`, a path filter, or any other argument skips the pack limits. The wrapper's own fetch for missing revisions uses the pack limits too.

**Refused options.**

- When linked worktrees share `.git/shallow`, `git fetch` and `git pull` refuse `--depth`, `--deepen`, `--shallow-since`, `--shallow-exclude`, `--unshallow`, and `--update-shallow` in every checkout. Fetch without them to get new tips. For older history, use the GitHub API or ask the operator to run `openclaw doctor --fix`.
- Shared blobless clones refuse `--no-filter`. For `--filter`, use a named remote instead of an absolute directory path.

Standalone repositories, including sandbox projections, keep normal shallow and filter behavior.

**Get a missing commit.** Run `git fetch origin <sha> --negotiation-tip=origin/main`, then retry. Verify it with `git rev-parse --verify <sha>^{commit}`; a bare `<sha>` can echo an unchecked ID. To check GitHub instead, use `gh api repos/<owner>/<repo>/commits/<sha>` or `gh api repos/<owner>/<repo>/compare/<base>...<head>`.

### Secrets and identity

- With the default-off [secret egress proxy](/gateway/secrets#secret-egress-proxy), non-durable Gateway-hosted exec receives shared-store `secret` entries as sentinels that the proxy replaces at outbound HTTPS request time. Access ends when the process exits, is canceled, times out, or the Gateway shuts down. The proxy sets `NODE_USE_ENV_PROXY=1` so Node.js `fetch` honors it.
- Shared-store `env` entries are plaintext and reach Gateway-hosted exec from the next agent run, but not sandbox, `node`, ACP, or Codex-native shell execution. Under the Codex harness, use `gateway_exec` for them.
- With a [managed GitHub identity](/gateway/config-tools#tools.github), Gateway-hosted exec binds the profile's credential at each launch. An unavailable profile blocks execution with reconnect guidance instead of falling back to native credentials. Running commands keep their launch token. Codex-native shell does not use this binding. Sandboxed exec excludes the identity unless `agents.entries.<id>.tools.github.allowInSandbox: true`. That opt-in covers Docker and Podman, is refused for shared sandbox scope, and triggers a security audit warning; see [sandbox GitHub identity](/gateway/config-tools/github-identity#sandbox-opt-in).

### Commands exec rejects

In every security mode, including `full`, `exec` rejects commands it cannot inspect reliably:

- Raw carriage returns, vertical tabs, or form feeds in ambiguous shell text. On POSIX, a simple command can pass them inside an ordinary quoted argument. Convert CRLF to LF or use escapes such as `printf '\r'`. Windows exec accepts CRLF line endings in PowerShell and CMD commands.
- Commands longer than 131,072 UTF-16 code units or nested more than two shell wrappers deep (such as `bash -c`). Split the command or use a script file.
- Every command while the Bash command parser cannot load. The next call retries; if failures persist, restart OpenClaw, then reinstall or update it.

Exec does not read or lint script files. When a chain or pipeline runs Python or Node from a file or stdin, approval policy on the Gateway host treats it as an allowlist miss where it asks (`security=allowlist` with `ask=on-miss`).

### Long-running work and output

- Start long-running work once. When the command's exit will wake the conversation, the running result says so with its deadline (`times out in 29m59s`); end the turn instead of polling. To wait for a condition, run one command that loops until it holds and exits non-zero on failure. Repeated empty `process poll` calls report the count and tell the agent to end the turn (or call `sessions_yield`).
- The exit wake carries the exit code, duration, and last 2,000 characters of output. For longer Gateway-host output, it ends with `Full output: <path> (<N> bytes)`; read the needed part with `read`.
- Gateway-host commands write stdout and stderr to an owner-only file in the conversation's temp folder, up to 64 MiB. The file is kept only when a result omits output, and is removed with the conversation. Durable commands use their saved log instead. Sandbox and node commands have no output file. With `tools.fs.workspaceOnly`, `read` still opens these files.
- With `tools.exec.notifyOnExit=false`, or `tools.exec.notifyOnExitEmptySuccess=false` for silent successes, the running result gives manual-collection guidance in its text and structured `followUp`. Collect the result with `process poll` and a timeout before ending the turn.
- Results keep execution warnings in structured `warningText`, including processes a foreground command left running and cleanup OpenClaw could not confirm.
- Hidden subagent runs and isolated cron runs are one-shot. Their running result tells the agent to call `sessions_yield`, which waits for the run's commands and resumes the same run with the exit result. A command with `timeoutSeconds: 0` gets manual-collection guidance instead. Without `sessions_yield`, a hidden subagent sees the exit only in its next turn, and a finished cron run gets no completion turn. A cron job with delivery `none` suppresses exec completion.
- A background command's continuation uses the original requester's current authority. Revoked authority prevents further execution. Durable completions adopted after a Gateway restart run under the session owner's current authority instead.
- Approved asynchronous commands continue with the normal agent run timeout from `agents.defaults.timeoutSeconds`.
- Saved reminders, recurring work, and cross-session follow-ups belong in [automations](/automation/cron-jobs), not sleep or polling loops.

## Config

| Key                                   | Type                                               | Default                  | Description                                                                                                                                      |
| ------------------------------------- | -------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tools.exec.timeoutSeconds`           | number                                             | `1800`                   | Default per-command timeout in seconds. `0` disables it. See [Parameters](#parameters).                                                          |
| `tools.exec.host`                     | string                                             | `auto`                   | `auto`, `sandbox`, `gateway`, or `node`. `auto` resolves to `sandbox` when a sandbox runtime is active, otherwise `gateway`.                     |
| `tools.exec.mode`                     | string                                             | host-derived             | Saved execution mode. See [Modes](#modes).                                                                                                       |
| `tools.exec.reviewer.model`           | string                                             | configured agent primary | Provider/model for `mode=auto` review.                                                                                                           |
| `tools.exec.reviewer.timeoutMs`       | number                                             | `30000`                  | Timeout for each of reviewer model preparation and completion before human fallback.                                                             |
| `tools.exec.reviewer.thinking`        | `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | provider default         | Reviewer reasoning effort. Not inherited from the main agent. Also applies to model-backed widget reviews, not Codex's native Guardian reviewer. |
| `tools.exec.reviewer.fastMode`        | boolean                                            | provider default         | Request Fast (priority) processing on supported OpenAI Responses and ChatGPT/OAuth routes. May cost more.                                        |
| `tools.exec.node`                     | string                                             | unset                    | Device for `host=node`, by name or ID. Use the full ID for an SSH machine. Needed when several devices qualify.                                  |
| `tools.exec.notifyOnExit`             | boolean                                            | `true`                   | Continue backgrounded host exec through a turn in its originating session on exit.                                                               |
| `tools.exec.notifyOnExitEmptySuccess` | boolean                                            | `true`                   | Also wake on a silent success.                                                                                                                   |
| `tools.exec.approvalRunningNoticeMs`  | number                                             | `10000`                  | Emit one "running" notice when an approval-gated exec runs longer than this. `0` disables it.                                                    |
| `tools.exec.strictInlineEval`         | boolean                                            | `false`                  | See [Inline eval](#inline-eval-strictinlineeval).                                                                                                |
| `tools.exec.commandHighlighting`      | boolean                                            | `false`                  | Highlight parser-derived command spans in approval prompts. Global or per agent; does not change policy.                                         |
| `tools.exec.pathPrepend`              | string[]                                           | unset                    | Directories prepended to `PATH` for gateway, sandbox, and owned local native Codex commands.                                                     |
| `tools.exec.safeBins`                 | string[]                                           | unset                    | Stdin-only safe binaries that run without allowlist entries. See [Safe bins](/tools/exec-approvals#safe-bins-stdin-only).                        |
| `tools.exec.safeBinTrustedDirs`       | string[]                                           | `/bin`, `/usr/bin`       | Extra trusted directories for `safeBins` path checks. `PATH` entries are never auto-trusted.                                                     |
| `tools.exec.safeBinProfiles`          | object                                             | unset                    | Custom argv policy per safe bin (`minPositional`, `maxPositional`, `allowedValueFlags`, `deniedFlags`).                                          |
| `tools.exec.applyPatch.enabled`       | boolean                                            | `true`                   | Enable [`apply_patch`](/tools/apply-patch).                                                                                                      |
| `tools.exec.applyPatch.workspaceOnly` | boolean                                            | `false`                  | Restrict patches to the workspace for host execution.                                                                                            |
| `tools.exec.applyPatch.allowModels`   | string[]                                           | unset                    | Model ids allowed to use `apply_patch`, raw (`gpt-5.4`) or full (`openai/gpt-5.4`). Unset allows all models.                                     |

Per-agent overrides live under `agents.entries.<id>.tools.exec`. No-approval host exec (`mode=full`) is the default for gateway and node; see [YOLO mode](/tools/exec-approvals#yolo-mode-no-approval) to tighten it. To hard-disable exec, deny it through tool policy (`tools.deny: ["exec"]` or per agent).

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

`tools.exec.mode` is the saved execution mode. Runtime security and ask behavior derive from it.

| Mode        | security    | ask       | Behavior                                                                                                        |
| ----------- | ----------- | --------- | --------------------------------------------------------------------------------------------------------------- |
| `deny`      | `deny`      | `off`     | Exec is denied.                                                                                                 |
| `allowlist` | `allowlist` | `off`     | Only allowlisted or safe-bin commands run; nothing else is asked.                                               |
| `ask`       | `allowlist` | `on-miss` | Allowlist matches run directly; everything else asks a human.                                                   |
| `auto`      | `allowlist` | `on-miss` | Allowlist and safe-bin matches run directly; eligible misses get an `allow`, `deny`, or `ask` reviewer verdict. |
| `full`      | `full`      | `off`     | No ordinary policy prompts; see [strict inline eval](#inline-eval-strictinlineeval).                            |

These modes do not apply to ACP harnesses started with `sessions_spawn`; they run under their own sandbox and approvals, so `deny` does not stop them. To block them, use `tools.deny: ["exec"]` or `acp.enabled: false`; see [ACP sandbox compatibility](/tools/acp-agents/delivery#sandbox-compatibility).

Use `/exec ask=always` with a message to require human approval for that run only. Use [session permission modes](/gateway/permission-modes) for session-wide policy.

In `auto` mode, the reviewer's verdict applies once:

- `allow` runs a low- or medium-risk command once.
- `deny` returns a reason to the agent, which must choose a materially safer alternative or ask the user. A detected prompt-injection attempt also returns a high-risk `deny`.
- `ask` requests human approval. Reviewer failures, timeouts, invalid responses, and exhausted output budgets also ask a human.

The reviewer sees environment variable names but not values, and no conversation history, tool results, or transcript excerpts. Reasoning reviewers get a bounded thinking allowance on top of the 1,024-token verdict budget.

Before review, the Gateway binds each wrapper and final executable to its resolved path (and content hash for writable files) and re-checks the binding before launch. A changed resolution, including a new executable earlier on `PATH`, denies the approved run. Host approval policy is also re-checked at launch: revoking it blocks a pending launch but does not stop a running process. Heredocs, unresolved executables, and missing script operands are rejected. Commands rebuilt from an approval plan do not load shell startup snapshots.

These forms go to human approval instead of the reviewer:

- Shell `-c` wrappers, `env` with assignments, `xcrun`, BusyBox/Toybox applets, and shell `builtin`/`command`/`exec` dispatch report `Exec auto-review skipped: dispatch chain cannot be bound`.
- POSIX login or interactive shell wrappers such as `bash -lc 'printf ok'`.
- Explicit `ask=always` and commands above the review candidate limit.
- Codex app-server command approvals not already decided by runtime or native policy.

On node hosts, auto-review accepts a prepared pinned direct command; bare executable names, unquoted globs, and user-supplied wrappers need human approval. See [Interpreter/runtime commands](/tools/exec-approvals#interpreter%2Fruntime-commands).

### Inline eval (`strictInlineEval`)

`tools.exec.strictInlineEval` defaults to `false`. When ordinary host approval evaluation runs, `true` requires reviewer or explicit approval for recognized inline interpreter-eval forms, even when policy allows `full`/`off`. Examples: `python -c`, `node -e`, `ruby -e`, `perl -e`, `php -r`, `lua -e`, `osascript -e`, and carriers such as `awk`, `find -exec`, `git`, `make`, `sed`, and `xargs`.

Recognized Git forms include `-c` shell aliases (values starting with `!`), command-bearing settings (`core.pager`, `core.sshCommand`, `core.editor`, `core.fsmonitor`, `core.hooksPath`), `--config-env` with those keys, and `--upload-pack`, `--receive-pack`, and `--exec`. Ordinary settings such as `git -c user.name=x commit` are not affected.

In `mode=auto`, the reviewer may allow a low- or medium-risk one-off command. Direct node-host `system.run` calls still need explicit approval. `allow-always` does not persist inline-eval forms, and `askFallback: "full"` does not satisfy this check.

`tools.exec.mode: "full"` alone does not skip the check. Gateway execution skips host approval evaluation, and with it this check, when:

- A full-permission session keeps effective security `full` and ask `off`.
- Elevated-full execution is permitted and both exec policy and host approvals allow `full`/`off`.

Tightening a full session's ask mode restores the check. See [Session permission modes](/gateway/permission-modes) and [Elevated mode](/tools/elevated).

### PATH handling

Gateway-hosted commands get an `openclaw` launcher tied to the running Gateway's installation. They do not inherit the Gateway's port, token, password, or service markers; the launcher adds them back only when the command uses the Gateway's own state directory and config path, so `openclaw status`, `openclaw update`, and `openclaw gateway restart` reach the running Gateway. Pass `--port`, `--token`, or an explicit `env` entry to target it from elsewhere.

- `host=gateway`: merges your login-shell `PATH` into the exec environment. The daemon itself runs with a minimal `PATH` (macOS: `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`; Linux: `/usr/local/bin`, `/usr/bin`, `/bin`). `tools.exec.pathPrepend` entries are prepended inside the command after shell startup, so files such as `~/.zshenv` cannot override them.
- `host=sandbox`: runs `sh -lc` in the container, so `/etc/profile` may reset `PATH`. `env.PATH` and `tools.exec.pathPrepend` are applied after profile sourcing.
- Native Codex on an owned local process: the prefix and Gateway CLI shim go ahead of the configured native shell `PATH`. Per-agent `pathPrepend` overrides the global list, including an empty list. Codex's `allow_login_shell = false` opts out of login-profile startup. Host PATH entries are not forwarded to sandbox, remote-workspace, or socket-backed Codex execution.
- `host=node` on a paired device: `env.PATH` and `tools.exec.pathPrepend` do not apply; results carry a warning when `pathPrepend` is set. Configure the node host service environment (systemd/launchd) or install tools in standard locations.

### Device binding

In **Settings → Devices → Device binding**, choose a default device or set one for an agent. **Any device** clears the default; **Use default** clears an agent's override. A saved device that disappears, or that the agent can no longer use, is marked **Unavailable** and can still be cleared.

From the CLI, replace `main` with the agent ID:

```bash
openclaw config get agents.entries
openclaw config set 'agents.entries.main.tools.exec.node' "node-id-or-name"
```

### Saved SSH machines

Everyone on the same Gateway shares the [saved SSH machines](/nodes/node-exec#ssh-machines). Anyone who can use an agent can ask it to run commands on that agent's allowed machines, as the SSH account saved for the machine. Access limits apply per agent, not per person.

To restrict an agent, open **Settings → Agents**, choose the agent, then open **Tools → SSH machines**. **All saved machines** includes future additions. With **Selected only**, choose the allowed machines; leave them all off to allow none.

Ask the agent to list available nodes, then choose a machine. For example, `{"node":"ssh:Lab","command":"hostname"}` runs one command on Lab. An admin can also select Lab in **New session**; the chat and workspace stay on the Gateway. SSH runs foreground commands only, without `env` overrides or `pty`.

Your exec approval settings apply. In `full` mode, ordinary SSH commands run without a prompt. In `ask` and `auto` modes, a person must approve each SSH command, and saved allowlist entries don't authorize it. OpenClaw checks the destination and the agent's access again before connecting.

If a command times out, check the remote machine before retrying. The command may still be running.

### macOS Local Network access

A Gateway running as a macOS LaunchAgent can fail to reach LAN devices even when the same command works in Terminal. If Gateway-hosted commands fail with `EHOSTUNREACH`, check [Local Network permission for the Gateway runtime](/platforms/mac/permissions#local-network-access-for-the-gateway), or run the command on a node that has access with `host=node`.

### Python environments (`uv`)

In a [uv-managed project](https://docs.astral.sh/uv/guides/projects/), a bare `python` uses the interpreter on the exec host's `PATH` and can fail with `ModuleNotFoundError`. Set `workdir` to the project directory and run `uv run python3 script.py`. Record the convention in the workspace `AGENTS.md`:

```md
- Run Python scripts from this project with `uv run python3 script.py` so they use its dependencies.
```

## Session overrides (`/exec`)

Send `/exec host=... node=...` on its own to set **per-session** placement defaults. `security` and `ask` apply to the **current message only**, so include them with the task. Send `/exec` with no arguments to show the resolved defaults.

```text
/exec host=node node=worker-1
/exec security=allowlist ask=always inspect the build output
```

`/exec` is honored only for **authorized senders** (channel allowlists, pairing, and access groups). It does not write config. Authorized external channel senders may persist placement defaults; internal gateway and webchat clients need `operator.admin`. A standalone `/exec security=deny` starts no run and does not affect the next message.

`sessions.patch` and `sessions.patchMany` reject `execSecurity` and `execAsk` (including `null`) with `INVALID_REQUEST`. Set `permissionMode` (`read-only`, `guarded`, `workspace`, or `full`) for session-wide policy.

With a session permission mode, `/exec` overrides can only tighten security and approval policy; for example, `/exec security=deny` blocks exec for that turn even in a full-access session. Full-access sessions bypass host approval-file floors only while effective security stays `full`.

## Exec approvals (companion app / node host)

See [Exec approvals](/tools/exec-approvals) for policy, allowlists, safe bins, and the approval UI.

When a human approval can be delivered, Gateway and node exec calls wait within the tool call and return the result after approval. Flows that request asynchronous follow-up return `status: "approval-pending"` with an approval id; the command has not started yet. Approved asynchronous runs emit `Exec running` and `Exec finished` system events. Denied or timed-out approvals are final. See [System events and denials](/tools/exec-approvals#system-events-and-denials).

On channels with native approval buttons, rely on them; include a manual `/approve` command only when the tool result says chat approvals are unavailable.

## Allowlist + safe bins

With `security=allowlist`, every pipeline and chained (`;`, `&&`, `||`) segment must be allowlisted or a safe bin, even after `allow-always`. Redirections are unsupported. Allowlist entries match resolved binary paths or bare command names; a bare name such as `rg` matches only commands invoked through `PATH`, not `./rg`. For strict explicit trust, keep `autoAllowSkills` disabled.

`safeBins` is for small stdin-only stream filters, not a generic allowlist:

- Do not add interpreters or runtimes such as `python3`, `node`, `ruby`, or `bash`. Use explicit allowlist entries with approval prompts, and enable [`strictInlineEval`](#inline-eval-strictinlineeval).
- `jq` is denied as a safe bin even when listed, because it can read environment data and load code.
- `openclaw security audit` warns about interpreter entries without profiles and broad-behavior bins. `openclaw doctor --fix` can scaffold missing `safeBinProfiles` entries.

See [Allowlist](/tools/exec-approvals#allowlist-per-agent), [Safe bins](/tools/exec-approvals#safe-bins-stdin-only), and [Safe bins versus allowlist](/tools/exec-approvals#safe-bins-versus-allowlist).

## Literal content in shell commands

Use file tools to write literal Markdown, JSON, or source code only when they can
write to the intended destination. A workspace file tool may not reach a connected
node. If the destination shell supports POSIX heredocs and the execution policy
permits them, quote the delimiter to pass literal text:

```bash
cat <<'OPENCLAW_LITERAL'
# Example
Run `printf hello` to print a greeting.
{"example":"$HOME", "expression":"$(printf hello)"}
OPENCLAW_LITERAL
```

This prints the content without expanding its backticks, variable references, or
command substitutions. Choose a delimiter that does not appear on a line by
itself in the content. An unquoted delimiter allows shell expansion before the
receiving program sees the text; a Python raw string inside it does not prevent
that expansion.

Quoting does not change [exec policy](/tools/exec-approvals) or
[sandbox restrictions](/gateway/sandboxing): heredocs can still require approval
or be denied. CMD and PowerShell do not use POSIX heredoc syntax.

## Examples

Foreground:

```json
{ "tool": "exec", "command": "ls -la" }
```

Bounded tests or builds needed before continuing:

```json
{ "tool": "exec", "command": "npm run build", "awaitResults": true, "timeoutSeconds": 120 }
```

Collect a running handle instead of restarting the command:

```json
{"tool":"exec","command":"npm run build"}
{"tool":"process","action":"poll","sessionId":"<id>","timeout":30000}
```

Noninteractive work that survives a Gateway restart on a supported Linux or macOS host:

```json
{ "tool": "exec", "command": "npm run build", "background": true }
```

Pass a timeout of at most 30000 ms to `process poll`. In Code Mode, `process poll` returns unread stdout and stderr in `output`; `aggregated` is the rolling combined log.

Send keys (tmux-style). Wait for the terminal's first output before sending arrow keys, Home, or End:

```json
{"tool":"process","action":"send-keys","sessionId":"<id>","keys":["Enter"]}
{"tool":"process","action":"send-keys","sessionId":"<id>","keys":["C-c"]}
{"tool":"process","action":"send-keys","sessionId":"<id>","keys":["Up","Up","Enter"]}
```

Use `literal` for text and `hex` for exact bytes. A mixed request sends literal text, hex bytes, then named keys:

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

Submit (send CR only):

```json
{ "tool": "process", "action": "submit", "sessionId": "<id>" }
```

Paste text. In a terminal, paste markers are added when the terminal requests bracketed paste or the text contains a control character; set `bracketed: true` or `false` to force it:

```json
{ "tool": "process", "action": "paste", "sessionId": "<id>", "text": "line1\nline2\n" }
```

## apply_patch

[`apply_patch`](/tools/apply-patch) is a subtool of `exec` for structured multi-file edits. It is enabled for every model by default; configure it under `tools.exec.applyPatch`:

```json5
{
  tools: {
    exec: {
      applyPatch: { workspaceOnly: true, allowModels: ["gpt-6-astra"] },
    },
  },
}
```

Tool policy still applies: `allow: ["write"]` implicitly allows `apply_patch`, but `deny: ["write"]` does not deny it. Deny `apply_patch` explicitly or use `deny: ["group:fs"]`.

## Related

- [Exec Approvals](/tools/exec-approvals) — approval gates for shell commands
- [Sandboxing](/gateway/sandboxing) — running commands in sandboxed environments
- [Background Process](/gateway/background-process) — long-running exec and process tool
- [Security](/gateway/security) — tool policy and elevated access
- [Code Mode](/tools/code-mode) — a runtime where the model writes a program that calls the hidden tool catalog
- [`apply_patch`](/tools/apply-patch) — apply a structured edit instead of shelling out
- [Tokenjuice](/tools/tokenjuice) — compacting large command output
