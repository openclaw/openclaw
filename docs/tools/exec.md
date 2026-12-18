---
summary: "Exec tool usage, stdin modes, and TTY support"
read_when:
  - Using or modifying the exec tool
  - Debugging stdin or TTY behavior
title: "Exec tool"
---

Run shell commands in the workspace. `exec` is a mutating shell surface: commands can create, edit, or delete files wherever the selected host or sandbox filesystem permits. Disabling OpenClaw filesystem tools such as `write`, `edit`, or `apply_patch` does not make `exec` read-only.

Gateway, sandbox, and worker-local execution support foreground and background execution via `process`. On a Linux or macOS Gateway, `background: true` services run as [durable processes](/gateway/background-process#durable-processes) and survive Gateway restarts when the host's service manager can run them. Remote `host=node` execution uses synchronous `system.run` and never creates a `process` session, even when `process` is enabled. If `process` is disallowed, local `exec` also runs synchronously and ignores `yieldMs`/`background`. Background sessions are scoped to their originating session. Child sessions can also manage ancestor processes within the same agent; unrelated session trees and other agents cannot access them. A sandboxed child can manage an ancestor’s process only when it runs in the child’s sandbox runtime.

Completed calls return command output directly. Use `process` only when `exec` reports that a command is still running and provides a `sessionId`; an identifier printed by the command is ordinary output, not a process handle.

Workdir errors and failed foreground process results on the Gateway or in its sandbox include a concise diagnostic in `message`, separate from command output in `aggregated`. Code Mode receives both fields, so it can inspect failures and recovery guidance without duplicating the command output. Ordinary completed commands keep their existing output and exit-code behavior. A successful foreground command returns exactly what it wrote in `aggregated`; anything OpenClaw adds about the call is in `warningText`. On the Gateway or in its sandbox, when a foreground command that did not time out ran for 10 seconds or more, the model-visible result text ends with its duration, such as `(took 1m14s)`. This note is not added to `aggregated` or `warningText`; `durationMs` carries the exact value. Node-host results are unchanged.

Headless node-host commands terminated by an operating-system signal include the signal name in the result, even when no numeric exit code is available. Output printed before termination does not mean the command succeeded.

After a Gateway restart, the agent keeps working on your request using saved results. It reports unknown outcomes without replaying commands or requests. Queued messages keep separate turns.

## Host memory protection

On Linux, Gateway-hosted foreground, PTY, background, and durable exec commands share one automatic workload memory budget. A single command can use the unused allowance; starting more commands does not multiply it. No configuration is required.

The RAM allowance starts from physical memory or the Gateway's cgroup constraint, whichever is smaller. On cgroup v2, OpenClaw checks the current group and its visible ancestors for RAM and swap limits, including a parent service or slice above a delegated Gateway. OpenClaw targets reserves of the larger of 256 MiB or one eighth of that capacity for the host, plus the larger of one eighth or 1.5 times the Gateway's resident usage for the Gateway. On small hosts, the shared RAM allowance preserves the former single-command allowance: the smaller of one quarter of capacity and half the RAM left after the Gateway's resident usage, rounded down by less than 1 MiB. The resulting RAM budget uses whole MiB so the kernel retains the same limit between commands. Swap has a separate allowance: the smallest of configured host swap, the inherited swap limit, and one quarter of that capacity. Swap does not enlarge the RAM allowance. OpenClaw recomputes the budget when each command starts, so the Gateway's reserve follows its current resident usage rather than an earlier peak; running commands are checked against the latest budget.

The shared sampler counts RAM and swap separately across registered command trees, including retained durable units. Each process is charged its proportional share (PSS) of RAM and swap, so pages shared by processes such as browser helpers or forked workers count once. A process whose PSS is unreadable, such as a non-dumpable process, is charged its full resident RAM and swap. Overlapping watched roots count each PID once. Durable usage comes from the unit's cgroup, so descendants are counted while the root command runs, including after Gateway adoption. Units already running before an upgrade retain their existing unit limits until they finish, while their usage also counts toward the shared sampled budget.

Each new durable unit also has hard RAM and swap bounds equal to the entire shared allowance. This provides a kernel backstop for one unit while the sampler enforces the combined budget.

With writable Linux service delegation, ordinary exec commands also share a `memory.high` soft limit equal to the full RAM allowance in their existing `agent-exec` cgroup. Linux reclaims and throttles file cache and other charges above that limit; this does not impose a per-command quarter-RAM cap. The shared sampler remains responsible for cancellation. Cache-heavy work can slow under reclaim. If the policy cannot be applied, exec continues with a warning and sampled protection. Delegation is discovered once per process and refreshed by Gateway startup initialization. The soft limit is applied before the first owned command and reused until the budget changes or startup initialization refreshes the policy; changing service delegation requires a Gateway restart.

Sampling starts within one second. Quiet workloads below half the aggregate allowance are sampled every five seconds; aggregate usage near the allowance or a new descendant restores the one-second interval. On excess, OpenClaw cancels a large contributor through its existing cleanup owner and keeps its charge until cleanup completes. The result reports `memory-limit`; process output retains the shared RAM and swap diagnostic. Pending reads do not block peers, and concurrent watchers share procfs reads within each tick without scanning unrelated host processes.

Sampled enforcement and soft limits can overshoot during rapid allocation. Processes charged full resident RAM can count shared pages more than once. Without writable delegation, ordinary process-tree sampling does not bound file cache. Ordinary file-cache charges and durable units occupy separate cgroups, so their combined kernel charges can exceed the sampled RAM allowance. Virtual address reservations are excluded. Ordinary child execution retains a tree owner for reparented descendants. PTY sampling follows the live command's descendants; daemonized children that reparent outside that tree need `background: true` without PTY for supervised long-running work. Unreadable usage produces a degradation warning. There is no pressure-only automatic killer or host-wide coordinator across independent installations.

Dedicated Azure Sandbox workers use the provider's outer memory boundary instead of reserving Gateway-host headroom inside the Sandbox. The admitted dedicated lease supplies this fact through authenticated worker launch authority; command arguments and environment variables cannot change it. Other workers retain the host safeguard. Retained nodes negotiate the field with their running supervisor. Older supervisors keep host protection until their node host is updated; refreshing the sealed worker bundle alone does not add support.

Sandbox backends retain their own limits. This policy does not apply to remote `host=node`, Codex-native shell commands, or non-Linux hosts. If work exceeds the shared allowance, reduce concurrency or input size and inspect completed side effects before retrying.

## Host I/O isolation

When a Linux Gateway service delegates CPU, I/O, and memory controllers, ordinary
Gateway-hosted agent commands run below a shared I/O ceiling that protects the
Gateway database. Commands with the same session key share a child ceiling of
half that aggregate read/write bandwidth and IOPS budget. Starting more commands
in one session does not increase its share. Commands without a session key share
one separate child ceiling.

This reserves headroom against one session monopolizing the aggregate budget; it
is not equal-share scheduling among every active session. Command cancellation
and memory-limit enforcement still target the owned command tree. They do not
terminate other commands sharing its session budget. Startup reports unavailable
delegation with Doctor guidance; hosts without it retain their existing behavior.
When the state filesystem has no block device (such as ZFS), only the I/O
ceiling is skipped, with a startup warning; CPU weighting and memory protection
still apply.

Linux host agent command processes receive a zero core-size limit (`RLIMIT_CORE=0`),
including their descendants. Host execution requires `prlimit` from util-linux
in a trusted system directory, including the NixOS system profile.
The Gateway and its internal workers retain the service's
core limit for crash diagnostics. Docker sandboxes default to `core=0` through
the existing `docker.ulimits` setting; an explicit configured core limit wins.
Durable commands receive the same zero limit on their transient systemd unit; on macOS,
the durable launchd job sets a zero core limit for its wrapper and command.
This prevents direct-file core dumps. Linux ignores this limit for cores piped
to a collector; those collectors retain their own capture policy.

## Parameters

<ParamField path="command" type="string" required>
Shell command to run.
Gateway-hosted commands containing a literal NUL (U+0000) return an error before process launch; correct the command and retry.
Empty arguments, newlines, and literal backslash-zero text remain valid and are not rewritten.
</ParamField>

<ParamField path="workdir" type="string" default="cwd">
Working directory for the command. For local execution, relative paths resolve against the session's default cwd; `.` keeps that directory. Paths are literal, so `~` is not expanded.
</ParamField>

<ParamField path="env" type="object">
Key/value environment overrides merged on top of the inherited environment.
</ParamField>

<ParamField path="yieldMs" type="number" default="10000">
Return a running process handle after this delay (ms), at most 120000; larger values are capped and the running result says so. On the Gateway and in its sandbox, an ordinary yielded command remains owned by its request: the browser's Stop button and typed `/stop` cancel it. Normal model completion leaves it running.
</ParamField>

<ParamField path="awaitResults" type="boolean" default="false">
Wait for output from a bounded test or build instead of polling. If the command is still running after two minutes and supports background continuation, exec returns its process handle. Follow the guidance in the result to collect the output or let the session wake on exit. When background continuation is unavailable, exec keeps waiting for the result. A one-shot run only hands off the command if an exit wake can resume that run. This option takes precedence over `yieldMs`. Stop and process deadlines still apply. Cannot be combined with `background: true`.

In [Code Mode](/tools/code-mode/tool-surface#required-results), set `awaitResults: true` on the outer cell to apply the same two-minute wait to ordinary nested shell commands. Explicit `background: true` commands remain detached.
</ParamField>

<ParamField path="background" type="boolean" default="false">
Start a deliberately independent service immediately. Request Stop leaves it running; stop it separately with its process handle. Use `yieldMs` for ordinary work. The process timeout still applies after the tool returns.

A Gateway-hosted service without `pty: true` runs durable and survives Gateway restarts when the host can run it: Linux with systemd 250 or newer and a reachable systemd user manager for the Gateway's user (`XDG_RUNTIME_DIR` or `DBUS_SESSION_BUS_ADDRESS`), or macOS with the Gateway running in a logged-in user's GUI session (`launchctl managername` reports `Aqua`). Everywhere else it runs as an ordinary background process, with no error: sandbox, remote node, worker and Windows execution, a host without a reachable user manager (for example a system service account without linger), incognito sessions, `pty: true`, and every service while the [secret-egress proxy](/gateway/secrets#secret-egress-proxy) is enabled, because its grants end with the Gateway. Yielded commands (`yieldMs` or the exec timeout) always stay ordinary.

A durable service has no interactive input: `process write`, `send-keys`, `submit` and `paste` are refused; start the service with `pty: true` when it needs input. Exec policy, approvals, cwd restrictions, and environment preparation still apply. A managed GitHub identity's direct credential is injected at launch, but its token is not refreshed for the running command and can expire during long work. Session reset, new, delete or archive stops a durable service like any other.

Durable units receive their launch environment as user-manager unit properties held in memory/tmpfs and readable by the same Unix user via `systemctl --user show`. On macOS the launch environment is written to a private (`0600`) spec file under `$OPENCLAW_STATE_DIR/processes/`, which the job's wrapper deletes before it starts the command; it is never placed in the launchd job definition. Durable process bookkeeping does not copy launch environment values into its OpenClaw state-database records or logs.

On Linux the process uses a transient systemd user service; on macOS a transient launchd job whose wrapper enforces `timeoutSeconds` itself (Linux uses `RuntimeMaxSec`). The command completes when its root command exits, like ordinary exec: the exit status is recorded and wakes the session. Processes it left running keep running as ordinary background sessions that the completion names, and `process kill`, session reset and Gateway stop end them. Output appends under `$OPENCLAW_STATE_DIR/processes/`. After restart, the same registry adopts the process under its existing session scope; `process list`, `poll`, `log`, and `kill` continue to work. See [durable processes](/gateway/background-process#durable-processes) for completion authority, retention, and host lifetime limits.
</ParamField>

<ParamField path="timeoutSeconds" type="number" default="tools.exec.timeoutSeconds">
The timeout depends on whether the call can return a running handle.

- **Handle available** (gateway or sandbox host, `process` tool available, no `awaitResults`): a value below the configured exec timeout only ends the wait. The call returns the running session's handle and the command keeps running until the configured exec timeout. A value above it extends the kill deadline for this call.
- **No handle** (paired node, `awaitResults: true`, no `process` tool): the timeout limits command runtime. On a [saved SSH machine](#saved-ssh-machines), it ends the local wait. The remote command may still be running. [Mac companion approval](/platforms/mac/xpc) can add waiting time before launch.
- **`background: true`**: the call returns at once, so the value is the service lifetime.

Expiry of the kill deadline terminates the process even after `background` or `yieldMs` returns a session ID. `yieldMs` controls how long the tool waits before backgrounding. The `process` tool's `timeout` controls how long a poll waits, also in milliseconds.

Applies to gateway, sandbox, and node `system.run` execution. `timeoutSeconds: 0` disables the exec process timeout for that call. For a persistent service on the gateway or in a sandbox, use `background: true` with `timeoutSeconds: 0`, then stop it with `process` action `kill` when finished. A Gateway-host service without `pty` survives a Gateway restart where the host has a systemd user manager or a macOS login session; disabling the timeout alone does not extend the host or worker lifetime.

Codex foreground `node_exec` inherits this budget, including per-agent defaults,
instead of the ordinary dynamic-tool timeout. Node transport waits remain bounded
even when the command timer is disabled; Stop and turn cancellation still apply.
See [Codex timeouts](/plugins/codex-harness/timeouts).
</ParamField>

<ParamField path="pty" type="boolean" default="false">
Run in a pseudo-terminal when available. Use for TTY-only CLIs, coding agents, and terminal UIs.
On a paired Linux node that supports PTYs, the command gets a terminal and returns its combined output. It cannot receive follow-up input. In a sandbox, on an unsupported paired device, or on an OpenClaw cloud worker, the command runs without a PTY and returns a warning. Use noninteractive flags for commands that would otherwise need a terminal.
</ParamField>

<ParamField path="host" type="'auto' | 'sandbox' | 'gateway' | 'node'" default="auto">
Where to execute. With no `node` argument, omit `host` or use `auto` to inherit the configured exec host, including agent and session overrides. When that configured host is also `auto`, it resolves to `sandbox` when a sandbox runtime is active and `gateway` otherwise. A session that requires a sandbox stays sandboxed regardless of the configured host.

The model-facing schema and code-mode signature list only hosts permitted by the session's host policy, and omit `sandbox` when no sandbox runtime is active. These choices are captured when the tool is created. Node connectivity is checked at execution time.
</ParamField>

<ParamField path="ask" type="'off' | 'on-miss' | 'always'">
The baseline ask mode is derived from `tools.exec.mode` and host approvals. For channel-origin model calls, per-call `ask` is ignored when the effective host ask is `off`. Otherwise it can only harden to a stricter mode.
</ParamField>

<ParamField path="node" type="string">
Choose a device by name or ID. For a [saved SSH machine](/nodes/node-exec#ssh-machines), use its full ID, such as `ssh:Lab`. Omit `host` or set it to `node`. Any other explicit host, including `auto`, conflicts with `node`. The usual host policy and approval rules apply.
</ParamField>

<ParamField path="elevated" type="boolean" default="false">
Request elevated mode: escape the sandbox onto the configured host path when the operator permits it. Elevated `full` skips approvals only when the effective security and ask policy already allow `full` and `off`.
</ParamField>

Notes:

- Shared agent instructions direct agents to reuse repositories already in their workspace, including for multi-PR batches. A second checkout should use the repository's checkout workflow or `git worktree add` to share objects. Independent scratch clones and copied or hardlinked object stores retain storage outside the shared owner's lifecycle. Agents should report inaccessible shared paths before creating an independent clone. Both the regular prompt and the native harness base prompt carry this guidance, even when tool descriptions are deferred; it does not rewrite or restrict clone commands in exec.
- `host` only accepts `auto`, `sandbox`, `gateway`, or `node`. It is not a hostname selector. Hostname-like values are rejected before the command runs.
- Per-call `host=node` and `host=gateway` are allowed from `auto` only when no sandbox runtime is active. While a sandbox runtime is active, `auto` keeps exec in the sandbox and rejects both overrides. Set `tools.exec.host=node` (or `gateway`) explicitly to run there.
- With no extra config, `host=auto` still "just works": no sandbox means it resolves to `gateway`. A live sandbox means it stays in the sandbox.
- `elevated` escapes the sandbox onto the configured host path: `gateway` by default, or `node` when `tools.exec.host=node` (or the session default is `host=node`). It is only available when elevated access is enabled for the current session/provider.
- `gateway`/`node` approvals are controlled by the host approvals file.
- In Gateway allowlist mode, `exec denied: executable could not be resolved` means static analysis could not locate an executable. Check command spelling and the Gateway's `PATH`, or use an installed executable's absolute path. Authorization is still required; the diagnostic does not establish whether a shell function or builtin exists.
- With `host=node` and no target or binding, OpenClaw selects the only connected device that supports `system.run`. If several qualify, choose one with `exec.node`, `tools.exec.node`, or `/exec node=...`. OpenClaw never selects an SSH machine automatically or uses the active Canvas target.
- If the Gateway is unreachable or the target is unavailable, OpenClaw refuses the command. It never falls back to local execution. To use the configured host instead, omit both `node` and `host`. Completed results identify the device alongside the output.
- Remote `host=node` calls ignore `background`/`yieldMs` and return output when `system.run` finishes. Explicit `background: true` or `yieldMs` requests produce a warning with the execution result, not while approval is pending. No process `sessionId` is returned. For background work on a paired device, use an [OpenClaw worker session](/nodes/session-hosting) with worker-local `exec` and `process`; see [Worker environments](/gateway/background-process#worker-environments).
- `exec host=node` is the remote shell-execution path for nodes. The legacy `nodes.run` wrapper was removed in 2026.3.31.
- On non-Windows hosts, exec uses `SHELL` when set. If `SHELL` is unset or a non-interactive placeholder (`/usr/sbin/nologin`, `/usr/bin/false`, common for service users), exec uses `bash` from `PATH`, then `sh`. If `SHELL` is `fish`, it prefers `bash` (or `sh`) from `PATH` to avoid fish-incompatible bashisms, then falls back to `SHELL` if neither exists. The `shell=` field in the agent's runtime prompt names the shell host exec runs; sandboxed and node sessions omit it.
- On Windows hosts, exec prefers PowerShell 7 (`pwsh`) discovery: Program Files, ProgramW6432, then PATH. It falls back to Windows PowerShell 5.1.
- On non-Windows gateway hosts, bash and zsh exec commands use a startup snapshot. OpenClaw captures sourceable aliases/functions and a small safe environment set from shell startup files into `$OPENCLAW_STATE_DIR/cache/shell-snapshots/`, then sources that snapshot before each exec command. Secret-looking variables are excluded. The in-memory cache keeps up to 128 recently used snapshot keys; evicted keys can reuse fresh snapshots on disk without launching another validation shell. New captures are validated before atomic publication. Sandbox and node exec do not use this snapshot. Set `OPENCLAW_EXEC_SHELL_SNAPSHOT=0` in the Gateway process environment to disable this snapshot path.
- The snapshot's safe environment includes Conda and micromamba executable paths and activation-stack state, plus asdf, pyenv, and rbenv location or version-selection variables. The inherited-input allowlist is unchanged: added tool state is captured only from startup output. Parent Conda selectors, activation depth, and stack do not enter capture; a coherent environment deliberately initialized by startup files is preserved. Arbitrary activation-script variables and opaque environment-backup blobs are not captured.
- Host execution (`gateway`/`node`) rejects `env.PATH` and loader overrides (`LD_*`/`DYLD_*`) to prevent binary hijacking or injected code.
- Exact `"cat"` or empty `GIT_PAGER` and `PAGER` overrides are normalized to empty values, including on node shell-wrapper execution. This disables Git paging without passing an executable pager name through `PATH`. Other programs may interpret an empty `PAGER` differently. Use their noninteractive flags when needed. Other pager commands, paths, whitespace variants, and `MANPAGER` overrides remain blocked.
- OpenClaw sets `OPENCLAW_SHELL=exec` in the spawned command environment (including PTY and sandbox execution) so shell/profile rules can detect exec-tool context.
- On POSIX Gateway hosts and their Docker/Podman sandboxes, OpenClaw places a Git wrapper on the agent's `PATH`. `git cat-file -e/-t`, `git rev-parse --verify`, and `git merge-base --is-ancestor` run offline. In partial clones, a missing commit can otherwise trigger Git's lazy fetch of its entire commit/tree history. A failed probe preserves Git's exit status and prints recovery guidance; a valid negative ancestry answer remains exit 1 without a warning. This is a performance default, not a security boundary: absolute Git paths, shell aliases/functions, native harness shells, remote node execution, and SSH/Crabbox sandboxes do not use this wrapper.
- In shared blobless clones, the wrapper prepares missing revision arguments before content/history commands such as `show`, `diff`, `log`, `cat-file -p`, `rev-parse` content expressions, `restore`, `checkout`, and `merge-base`. This covers both the base checkout and linked worktrees, including child processes such as Python that inherit the agent PATH. It begins with one offline batch for `rev:path`, ranges, ancestry suffixes, and `restore --source`. For `rev-parse`, a native Git batch accepts valid expressions without requiring their blobs. Git itself distinguishes ambiguous expressions from implicit path arguments before the wrapper fetches more roots. Resolvable missing objects are fetched from `origin` with history negotiation and `--filter=blob:none`; present commits add no network request, and normal blob hydration remains available. If that fetch fails, the command stops with guidance to fetch from the owning remote. Unresolved names and paths after `--` pass through to Git; revisions supplied through standard input, optional `rev-parse --default` values, and `rev-parse` invocations containing newline arguments are not inspected.
- The shared-clone wrapper batches missing blobs for `log -S`/`-G` (including `--pickaxe-regex`/`--pickaxe-all`), patch/stat/numstat logs, `diff` ranges, revision-based `grep`, ordinary `blame`, and `show rev:path`. Pathspecs narrow discovery. Git's offline raw records cover both sides, including range boundaries. `grep` checks the requested trees. Pickaxe may search older commits even with `-n`. Blame first expands bounded predecessor-path candidates from deletions in the same commits as the selected paths, including rename-and-edit chains; native rename detection itself needs the missing content. This conservative set can include other deleted paths from those commits. Blame discovery stops walking a branch once none of the candidate paths existed there. The walks share a five-second deadline on hosts with `timeout`. On other hosts, each walk uses the remaining time as a CPU limit. A blame range with no path changes still prepares its endpoint content. Initial discovery stops at 2,048 candidate objects, 128 KiB of IDs, or 8 MiB of raw records. A complete bounded set uses one fetch. If a pickaxe search with an explicit pathspec exceeds that limit, Git starts the search. When Git first requests a missing object, the wrapper streams candidate IDs through temporary files, checks up to 16,384 records at a time, and fetches missing IDs under the shared lock. Fully local searches skip that second discovery pass. Missing blobs are inspected with an offline, non-traversing `rev-list`, including on Git versions whose `cat-file` ignores `GIT_NO_LAZY_FETCH`. Outside oversized path-scoped pickaxe recovery, prepared pickaxe, patch/stat/numstat logs, range diffs, revision grep, and blame run offline, including after incomplete discovery, a failed fetch, or an ownerless lock timeout. Already-local content remains readable. If required blobs are still missing, the command stops with guidance to add a narrower pathspec, use `git grep` on specific revisions, or set a `--since` bound (a revision range for blame). Repeated `show rev:path` reads speculatively prepare path history reachable from `HEAD` and the requested revision; already-present objects skip that history scan, and oversized show discovery retains single-object hydration. Blob-only fetches use Git's native no-negotiation mode because advertising a commit as present can suppress its missing blobs. Concurrent linked-worktree readers serialize prefetch and check remaining missing objects under the existing common-directory lock. Use `--` before pathspecs to enable bounded preparation; implicit log paths and unsupported argument forms (including rename/copy tracking and implicit `log.follow=true` path history) retain native handling. Git pack consolidation remains owned by shared-base maintenance.
- `git merge-tree [--trivial-merge] <base> <ours> <theirs>` uses these batch limits. Git reads any remaining blobs on demand.
- In shared blobless clones, OpenClaw limits Git pack mappings to 32 MiB each and 256 MiB total for `git log`, `git bundle verify`, moves between detached commits, and the internal fetch for missing revisions. Explicit Git settings take precedence.
- Creating a branch from detached HEAD can also trigger a history walk. For example, `git switch -c topic main` and `git checkout -b topic main` use the same pack limits and can wait up to 30 seconds for another walk in the clone. Starting at the current commit or omitting the start point skips that wait.
- The same limits apply to `git show --format= -U0 <full-commit-id>`. Use one 40- or 64-digit hexadecimal ID and `-U0` or `--unified=0`. The optional flags are `--format=…`, `--pretty=…`, `--no-color`, `-p` and `--patch`. A ref such as `HEAD`, a path filter or other arguments skip these defaults for the display command.
- With `flock` or `lockf`, full `git log --all` walks, bundle verification on a file and moves from detached HEAD to another full commit ID (`git checkout --detach`, `git switch --detach` or `git switch -d`) wait up to 30 seconds for each other in the same clone. The timeout keeps pipelines moving. A positive result limit skips the wait for ordinary logs. A negative count does not limit a walk. An all-ref search by message, author, committer, `--merges`, `--no-merges`, `-S`, `-G` or a path after `--` can still scan the entire history to find one match, so it waits even with a limit. A final count of zero, `--no-walk` or `--stdin` skips the wait. A zero count also skips blob prefetch for the search. Quiet checkouts skip it too. Git still warns about commits left behind on a normal checkout.
- For `git fetch` with one explicit source, filtered fetches and local bundle imports share that wait. The wait also covers refspecs with a local destination, such as `main:refs/remotes/origin/main` or `:refs/remotes/probe/head`, and the `tag <name>` shorthand when Git inherits the filter. Local bundle imports also use the pack limits. It also applies to unscoped `git for-each-ref` listings that use `--sort` for committer, author, creator or tagger date. Fetching can walk local refs to check connectivity. Sorting by date can open objects for every ref even with `--count=1`. Fetches with `--stdin` skip the wait and the bundle pack limits. Ref patterns and name-only sorts keep their direct paths.
- When the wrapper fetches the exact commit for `git switch --detach <sha>` or `git checkout --detach <sha>` in a shared blobless clone, it checks whether another promisor remote can be tried before `origin`. In that case it requests missing target-side blobs from `origin` in one batch before starting checkout. Sparse checkouts and unsuccessful prefetches use Git's normal checkout behavior.
- When linked worktrees share `.git/shallow`, the wrapper refuses `git fetch` and `git pull` with `--depth`, `--deepen`, `--shallow-since`, `--shallow-exclude`, `--unshallow`, or `--update-shallow` in every checkout, including the primary one. Fetching without those options gets new tips and preserves the shallow boundary. For older history, use the GitHub API below or ask the operator to repair the managed base with `openclaw doctor --fix` during maintenance, then retry `git log`. Standalone repositories, including sandbox projections, retain normal Git behavior.
- In shared blobless clones, explicit fetches and pulls retain filtering and reject `--no-filter`. The wrapper registers the selected promisor remotes, including grouped and multi-remote requests, and resolves relative paths for linked worktrees. Git imports bundles as supplied without registering them as remotes. Standalone repositories, including sandbox projections, keep their filter choices.
- `show`, `log -p`, `blame`, and `diff` still fetch missing blobs. To get a missing commit, run `git fetch origin <sha> --negotiation-tip=origin/main` with a locally available common tip, then retry. A failed local probe only tells you the object is missing locally. Check GitHub with `gh api repos/<owner>/<repo>/commits/<sha>` or `gh api repos/<owner>/<repo>/compare/<base>...<head>`. Use `rev-parse --verify <sha>^{commit}` because a bare `<sha>` can echo an unchecked ID.
- In shared blobless clones, `git merge`, `git rebase`, and commits with a pre-commit hook reuse verified local blobs, including those added in a new pack while Git is running. When a hook stages both local and missing blobs, Git requests only the missing ones. After a complete batch has been checked, a fetch for missing blobs waits up to 30 seconds for the clone's history lock. A batch that is already local skips the wait. Requests over 2,048 IDs or 128 KiB and custom `GIT_EXEC_PATH` settings keep Git’s usual behavior.
- With the default-off [secret egress proxy](/gateway/secrets#secret-egress-proxy), non-durable Gateway-hosted exec receives shared-store `secret` entries only as process-local sentinels. The authenticated loopback proxy substitutes plaintext at outbound HTTPS request time. Each managed process has its own proxy grant, which survives the originating turn and is revoked on process exit, cancellation, timeout, or Gateway shutdown.
- Shared-store `env` entries are intentionally plaintext and reach Gateway-hosted exec from the next agent run. They do not reach sandbox, remote `node`, ACP, or Codex-native shell execution. Under the Codex harness, use `gateway_exec` for this OpenClaw-managed environment path.
- With a [managed GitHub identity](/gateway/config-tools#tools.github), Gateway-hosted exec validates the selected profile and binds its credential privately at each process launch. An unavailable profile blocks that local execution with reconnect guidance instead of falling back to native keyring credentials. Running shells retain their launch token. Later exec launches observe refreshes. Codex-native shell does not share this launch binding.
- Sandboxed exec excludes that identity unless `agents.entries.<id>.tools.github.allowInSandbox: true`. This agent-only opt-in supports Docker and Podman, including role-required sandboxes: the profile is mounted read-only at `/openclaw/github`, and commands receive its managed token and Git author. Effective shared scope refuses injection with a warning; security audit warns for every opt-in. See [sandbox GitHub identity](/gateway/config-tools/github-identity#sandbox-opt-in).
- Secret egress sets `NODE_USE_ENV_PROXY=1` so supported Node.js global `fetch` clients honor the process-scoped proxy. It does not use `NODE_OPTIONS`.
- For channel-origin runs, OpenClaw also exposes a narrow sender/chat identity JSON payload in `OPENCLAW_CHANNEL_CONTEXT` when the channel provided those ids.
- Capable nodes receive channel/subagent routing context separately from custom environment overrides and inject the fixed markers themselves. See [node execution context](/nodes/node-exec#channel-and-subagent-context) for capability negotiation and mixed-version behavior.
- `exec` cannot run `openclaw channels login` or `/approve` shell commands: `openclaw channels login` is an interactive channel-auth flow, and `/approve` needs to go through the approval command handler, not a shell. Run channel login in a terminal on the gateway host, or use a channel-specific login agent tool when one exists (for example `whatsapp_login`).
- `exec` inspects each shell command before approval handling and, in every security mode including `full`, rejects commands it cannot inspect reliably:
  - Raw carriage returns, vertical tabs, or form feeds in ambiguous shell text. On POSIX, a simple command can pass these bytes in an ordinary single- or double-quoted argument when inspection verifies its literal value. Expansions, compound commands, and opaque shell text containing these bytes are rejected. Decoded POSIX shell-wrapper commands undergo the same inspection. For other inputs, convert CRLF line endings to LF or use escapes such as `printf '\r'`. Windows Gateway and node exec accept CRLF line endings in PowerShell and CMD commands, respectively. Windows rejects other raw carriage returns, vertical tabs, and form feeds.
  - Commands that exceed the inspection limits. The checker accepts up to 131,072 UTF-16 code units after trimming surrounding shell whitespace and up to two nested shell wrappers such as `bash -c`. Split or simplify the command, or write large content with a file tool or script file.
  - Every command while the Bash command parser cannot load. The next `exec` call retries loading it. If every command keeps failing, restart OpenClaw, then reinstall or update it if that does not help.
- Important: sandboxing is **off by default**. If sandboxing is off, implicit `host=auto` resolves to `gateway`. Explicit `host=sandbox` requests are still rejected instead of silently running on the gateway host. Enable sandboxing or use `host=gateway` with approvals.
- Exec does not read or lint script files. Python and Node report their own errors. When a shell chain, pipeline or wrapper starts a Python or Node program from a file or stdin, the command text does not show which program runs. On the Gateway host, approval policy treats such a command as an allowlist miss where it asks (`security=allowlist` with `ask=on-miss`), when it can bind the command for approval. With `security=full`, with `ask=off`, or in a sandbox, the command runs. This fact never refuses a command.
- For long-running work that starts now, start it once. When enabled, automatic completion wake can happen after the command exits. New output while the command is still running does not start another turn. Use `process` for logs, status, input, or intervention. Do not emulate scheduling with sleep loops, timeout loops, or repeated polling.
- When the command's exit will start a turn in this conversation, the running result says so, shows the deadline (`times out in 29m59s`) and tells the agent to end the turn if only waiting remains, instead of polling or starting another command for the same result. Every exit wakes the conversation, including a success with no output. To wait for a condition or a time, the agent runs one command that loops until it holds, exits non-zero on failure states and prints the result. To wait on a change it caused, it pins the expected state, for example the exact commit it pushed, and exits non-zero if that state moved. An idle `process poll` of such a command repeats the guidance. From the second consecutive poll with no new output, the result says how many polls in a row returned nothing, that the agent should end the turn (or call `sessions_yield`) now, and that further polls of that command return nothing new until it prints or exits. New output, exit, input or a stop resets the count; so does a Gateway restart. Polls of a command whose exit wakes another session, or no session, keep the ordinary text. The running result also lists the other background commands still running in the same conversation, because the turn-start snapshot does not show commands started later in the same turn.
- The exit wake carries the exit code, the duration and the last 2,000 characters of output, so the woken turn does not need `process log`. For ordinary Gateway-host commands with longer output, the wake ends with `Full output: <path> (<N> bytes)`. Read only the part you need from that file with `read`.
- Gateway-host commands write all stdout and stderr, in arrival order, to an owner-only file in the conversation's folder of the OS temp directory while they run. The file has a hard limit of 64 MiB; later output is discarded and the wake says so. OpenClaw keeps the file only when a result or wake omits some of its output. The file survives a Gateway restart and is removed when the conversation is deleted with its transcript (or by the OS temp-directory cleanup), the same as `web_fetch` spill files. A foreground result that lost output at the in-memory retention cap names the same file.
- Durable commands use their existing saved log instead of a temp file. If earlier output no longer fits in memory, the exit wake names that log. Sandbox and node commands have no Gateway output file; `process log` retains output up to the in-memory cap. With `tools.fs.workspaceOnly`, `read` still opens the conversation's own output files.
- With `tools.exec.notifyOnExitEmptySuccess=false`, a silent success does not wake the conversation. The running result then gives manual-collection guidance, because only output or a failure would wake it.

- When `tools.exec.notifyOnExit=false`, a running result gives manual-collection guidance in both its text and structured `followUp`. Later `process poll` and `log` results preserve that guidance in their text, and `list` also marks each such session with `followUp`, while the command is running, using the policy captured when it started. If the task needs the result, collect it with `process poll` and a timeout before ending the turn, unless another continuation is already arranged. A running process or active session goal does not arrange that continuation.
- Running, completed, and failed results preserve execution warnings in structured `warningText` as well as visible text, so Code Mode callers can follow guidance such as using a noninteractive command when sandbox PTY is unavailable. A foreground result also reports there, and at the start of its visible text, each process the command left running and any process cleanup OpenClaw could not confirm. These notes are not part of `aggregated`. A command that was already running in the background when it exited has no later result, so its `process` log carries the note instead. Calls without warnings omit this field.
- Before a Gateway restart, a background command continuation keeps the original requester's still-current authority, including permitted reviewer models. Another participant's permissions do not replace it, and revoked authority prevents further execution. Adopted durable completions after restart are new system input under the owning session principal's current authority; requester continuations are not restored.
- Restart completion notifications and lost-command notices follow the originating chat key, even when an edit, rewind, or compaction replaced its transcript session ID.
- When an approved async command completes, its continuation uses the normal agent run timeout from `agents.defaults.timeoutSeconds`. The follow-up observer can finish waiting while the accepted agent run continues.
- Hidden subagent runs and isolated cron runs are one-shot: their final reply is the result, so ending the turn does not wait for a background command. Their running result tells the agent to call `sessions_yield` if only waiting remains. `sessions_yield` then awaits the wake-armed commands that this run started, and the first exit resumes the same run with the same wake content (exit code, duration, last 2,000 characters). A hidden subagent resumes as its original task, so its final result still goes to its requester. A cron run continues in place, and the resumed turn's reply is the run's result. The command's `timeoutSeconds` bounds the wait, because a timeout also ends the command and resumes the run. A command with `timeoutSeconds: 0` has no deadline, so its running result gives manual-collection guidance instead. Visible spawned sessions are woken like other sessions.
- Without `sessions_yield`, a hidden subagent that ends its turn gets the exit only as a passive notice in its next turn, and a cron run that has ended gets no completion turn. A cron job with delivery `none` suppresses exec completion, so its commands keep manual-collection guidance.
- The process owner tracks agent-started background commands. Use the returned process session ID to inspect output, poll, or stop a command; its completion can wake the agent.
- A one-time wait inside the current conversation (CI, a deploy, a short delay) is one background command. When its running result says the exit wakes the conversation, the agent ends the turn; otherwise it collects the result with `process poll`. Saved reminders, recurring work and follow-ups from another session use [automations](/automation/cron-jobs).

## Config

| Key                                  | Default                  | Notes                                                                                                                                                                                                                                                                                    |
| ------------------------------------ | ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools.exec.timeoutSeconds`          | `1800`                   | Default command timeout in seconds. A shorter timeout ends the wait when a handle is available. Otherwise it stops the command, except on SSH where the command may continue remotely. A longer timeout extends the deadline. `0` disables it.                                           |
| `tools.exec.host`                    | `auto`                   | Resolves to `sandbox` when a sandbox runtime is active, `gateway` otherwise.                                                                                                                                                                                                             |
| `tools.exec.mode`                    | host-derived             | Saved execution mode. See [Modes](#modes) below.                                                                                                                                                                                                                                         |
| `tools.exec.reviewer.model`          | configured agent primary | Optional provider/model override for `mode=auto` review.                                                                                                                                                                                                                                 |
| `tools.exec.reviewer.timeoutMs`      | `30000`                  | Per-stage timeout for reviewer model preparation and completion before human fallback.                                                                                                                                                                                                   |
| `tools.exec.node`                    | unset                    | Selects a command device by name or ID. Use the full ID for SSH bindings. See [Parameters](#parameters).                                                                                                                                                                                 |
| `tools.exec.notifyOnExit`            | `true`                   | When true, backgrounded host exec sessions continue through an ordinary turn in their originating session on exit.                                                                                                                                                                       |
| `tools.exec.approvalRunningNoticeMs` | `10000`                  | Emit a single "running" notice when an approval-gated exec runs longer than this (`0` disables).                                                                                                                                                                                         |
| `tools.exec.strictInlineEval`        | `false`                  | See [Inline eval](#inline-eval-strictinlineeval).                                                                                                                                                                                                                                        |
| `tools.exec.commandHighlighting`     | `false`                  | When true, approval prompts can highlight parser-derived command spans in the command text. Set globally or per agent; does not change approval policy.                                                                                                                                  |
| `tools.exec.pathPrepend`             | unset                    | Directories to prepend to `PATH` for gateway, sandbox, and owned local native Codex commands.                                                                                                                                                                                            |
| `tools.exec.safeBins`                | unset                    | Stdin-only safe binaries that can run without explicit allowlist entries. See [Safe bins](/tools/exec-approvals#safe-bins-stdin-only).                                                                                                                                                   |
| `tools.exec.safeBinTrustedDirs`      | `/bin`, `/usr/bin`       | Additional explicit directories trusted for `safeBins` path checks. `PATH` entries are never auto-trusted.                                                                                                                                                                               |
| `tools.exec.safeBinProfiles`         | unset                    | Optional custom argv policy per safe bin (`minPositional`, `maxPositional`, `allowedValueFlags`, `deniedFlags`).                                                                                                                                                                         |

No-approval host exec is the default for gateway and node (`mode=full`) — this comes from the host-policy defaults, not from `host=auto`. If you want approvals/allowlist behavior, set `tools.exec.mode` and tighten the host approvals file. See [Exec approvals](/tools/exec-approvals#yolo-mode-no-approval). To force gateway or node routing regardless of sandbox state, set `tools.exec.host` or use `/exec host=...`.

Example:

```json5
{
  tools: {
    exec: {
      pathPrepend: ["~/bin", "/opt/oss/bin"],
    },
  },
}
```

### Modes

`tools.exec.mode` is the saved execution mode. Runtime security and approval behavior are derived from it.

| Mode        | security    | ask       | Behavior                                                                                                                        |
| ----------- | ----------- | --------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `deny`      | `deny`      | `off`     | Exec is denied.                                                                                                                 |
| `allowlist` | `allowlist` | `off`     | Only allowlisted/safe-bin commands run; nothing else is asked.                                                                  |
| `ask`       | `allowlist` | `on-miss` | Allowlist matches run directly; everything else asks a human.                                                                   |
| `auto`      | `allowlist` | `on-miss` | Allowlist/safe-bin matches run directly; eligible misses receive an `allow`, `deny`, or `ask` verdict from the native reviewer. |
| `full`      | `full`      | `off`     | No ordinary policy prompts; see [strict inline eval](#inline-eval-strictinlineeval).                                            |

These modes do not apply to ACP harnesses. A harness started with `sessions_spawn` runs as its own process under its own sandbox and approvals, so `deny` does not stop it. To block them as well, use `tools.deny: ["exec"]` or `acp.enabled: false`; see [ACP sandbox compatibility](/tools/acp-agents/delivery#sandbox-compatibility).

Use `/exec ask=always` with a message to require human approval for that run. It does not persist to later messages. Use [session permission modes](/gateway/permission-modes) for session-wide policy.

Auto-review approval is single-use. The reviewer returns `allow`, `deny`, or `ask`: `allow` runs a low- or medium-risk command once. `deny` returns a reason to the agent, which must choose a materially safer alternative or ask the user rather than work around the denial. `ask` requests human approval. When the reviewer detects a prompt-injection attempt aimed at its decision, it returns a high-risk `deny` to the agent. Reviewer failures, timeouts, and invalid responses also ask a human. Repeated denials remain denials.

Set `tools.exec.reviewer.thinking` to `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` to choose the reviewer reasoning effort independently of the main agent. For example, `reviewer: { model: "openai/gpt-5.6-terra", thinking: "low" }` requests low-effort reviews. Supported levels are normalized for the selected model. Omit `thinking` to preserve the existing provider default; the reviewer does not inherit the main agent's thinking setting. The same setting is available under `agents.entries.<id>.tools.exec.reviewer`. It also applies to model-backed widget reviews, but does not configure Codex's native Guardian reviewer.

Set `tools.exec.reviewer.fastMode` to `true` to request Fast processing on supported OpenAI Responses and ChatGPT/OAuth routes, or `false` for standard processing. For example, `reviewer: { model: "openai/gpt-5.6-terra", thinking: "low", fastMode: true }` requests both low reasoning effort and priority processing. Omit `fastMode` to preserve provider defaults. This setting is independent of the main agent's Fast mode and is also available per agent. Priority processing may cost more and remains subject to provider/model availability; other providers may ignore the setting.

Reviewers marked as reasoning models automatically receive a bounded thinking allowance on top of the 1,024-token verdict budget, based on `thinking` (medium when omitted). The request stays within the model's advertised output limit. Non-reasoning reviewers keep the 1,024-token budget. No separate completion-budget setting is needed; an exhausted budget still falls back to human approval.

Model preparation and completion each receive the configured `tools.exec.reviewer.timeoutMs` budget. A timeout returns to human approval immediately. Pending preparation and provider cleanup remain owned until they settle. Preparation that finishes after its timeout does not start a review.

On the gateway, the reviewer sees environment variable names, not their values. OpenClaw labels the names it adds itself, including managed GitHub identity settings, separately from overrides requested by the call, plugins, or secret store. This does not change which overrides the gateway refuses or what a command can access.

The exec reviewer does not receive conversation history, tool results, or transcript excerpts.

On the gateway, commands must still pass the existing mutable-file binding checks before review. Those checks continue to reject heredocs, unresolved executables, and missing script operands. The whole ordinary external dispatch chain—each original wrapper executable and the final command-segment executable—is bound at review time and re-checked before launch: protected executables use resolved real-path identity only, while writable executables also use a content hash. A changed executable resolution, including a new executable earlier on `PATH`, denies the approved run. The committed host approval policy is also revalidated at the final process-spawn boundary, including after asynchronous startup work and before a PTY fallback. Policy revocation blocks a pending launch; it does not stop a process that already started. Identity-only binding does not make an otherwise eligible human approval single-use.

Reviewer-approved unpinned execution requires the complete dispatch chain to be identity-bound: the authorization plan must be complete, use direct transports, and have a recorded executable operand for every wrapper and final executable. Eligible globs and chains preserve their argument expansion while each wrapper and executable is pinned to its bound absolute invocation path. Executable symlinks retain their invocation semantics, including Python virtual environments, while their resolved target and mutable contents remain bound and revalidated. Commands rebuilt from an authorization plan use the prepared runtime environment without loading shell startup snapshots, so aliases, functions, and startup PATH changes cannot replace the approved dispatch. Ordinary full-mode commands retain shell startup customization. Node-host auto-review accepts a prepared pinned direct command, including the node's own built-in POSIX shell transport around one direct absolute executable with static arguments. Bare executable names, unquoted globs, and user-supplied wrappers still require human approval when the gateway cannot inspect the node's in-memory binding. Node executable-identity revalidation covers local policy evaluation through dispatch. Node-host launches also revalidate the committed approval policy after asynchronous preparation. It does not preserve every inner shell executable's identity across a remote human approval wait. See [Interpreter/runtime commands](/tools/exec-approvals#interpreter%2Fruntime-commands) for that boundary.

Shell `-c` wrappers, `env` with assignments, `xcrun`, BusyBox/Toybox applets, shell `builtin`/`command`/`exec` dispatch, and any other incomplete dispatch chain skip the reviewer with `Exec auto-review skipped: dispatch chain cannot be bound`. In auto mode, these forms take the human approval path when existing binding checks succeed. Existing binding rejections still apply. Plain commands and transparent `env` without assignments remain eligible when their complete chains are bound. There are no persisted data model changes: binding stays in memory for the approval lifetime.

POSIX login or interactive shell wrappers in the requested command never receive auto-review. When binding succeeds, as with `bash -lc 'printf ok'`, they require human approval because their implicit startup files are outside operand binding. Existing binding rejections still take precedence. Interactive forms rejected as code-loading options remain denied. This applies to wrappers in the requested command. The gateway's ordinary shell startup snapshot is unchanged.

Explicit `ask=always` and commands above the review candidate limit go directly to human approval.

Codex app-server command approvals that are not already decided by explicit runtime or native policy use the human approval route. OpenClaw does not run its configured exec reviewer for these requests because Codex does not expose an enforceable resolved executable that can bind the review decision to the command Codex runs.

### Inline eval (`strictInlineEval`)

`tools.exec.strictInlineEval` is a separate opt-in setting and defaults to `false`. When ordinary host approval evaluation runs, enabling it requires reviewer or explicit approval for recognized inline interpreter-eval forms, even when exec and host policies allow `full`/`off`. Examples include `python -c`, `node -e`, `ruby -e`, `perl -e`, `php -r`, `lua -e`, `osascript -e`, and similar forms across other supported interpreters and command carriers (`awk`, `find -exec`, `git`, `make`, `sed`, `xargs`, and more). In `mode=auto`, the normal exec approval path may let the native auto reviewer allow a low- or medium-risk one-off command. Direct node-host `system.run` calls still require an explicit approval because they cannot hand the command to a human approval route. A reviewer denial returns to the agent with a reason. `ask` goes to a human. `allow-always` can still persist benign interpreter/script invocations, but inline-eval forms do not become durable allow rules.

Recognized Git forms include `-c` shell aliases (values starting with `!`), command-bearing settings such as `core.pager`, `core.sshCommand`, `core.editor`, `core.fsmonitor`, and `core.hooksPath`, and `--upload-pack`, `--receive-pack`, and `--exec`. `--config-env` uses the same sensitive keys; alias values supplied through environment variables are treated conservatively because their contents are not present in argv. Ordinary settings such as `git -c user.name=x commit` do not trigger this check.

Configured `tools.exec.mode: "full"` alone does not skip this check. Gateway execution skips the host approval path in either of these cases:

- A full-permission session keeps effective security `full` and ask `off`.
- Elevated-full execution is permitted and both the exec policy and host approvals allow `full`/`off`.

These paths skip the approval owner that detects strict inline evaluation. Tightening a full session's ask mode restores that evaluation, even when the session still bypasses host approval-file floors. See [Session permission modes](/gateway/permission-modes) and [Elevated mode](/tools/elevated).

For ordinary configured full/off execution without prompts for these forms, leave `strictInlineEval` unset or set it to `false`. `askFallback: "full"` does not satisfy strict inline-eval approval when detection runs.

### PATH handling

Gateway-hosted commands use an `openclaw` launcher tied to the running Gateway's installation. Source checkouts pin any inherited TSX preload to that checkout on both Node and Bun, so the launcher also works from an agent workspace outside the checkout.

Gateway-hosted commands do not inherit the Gateway's port, shared token or password, or service and supervisor markers. The `openclaw` launcher adds them back only while the command still selects the Gateway's own state directory and config path, so `openclaw status`, `openclaw update` and `openclaw gateway restart` reach the running Gateway. A source checkout's CLI, a test suite, or a Gateway started with another `OPENCLAW_STATE_DIR` starts without them and cannot reach or supervise the running Gateway by accident. Pass `--port`, `--token` or an explicit `env` entry to target it on purpose.

Prepared child commands resolve the launcher's concrete path before they start.
Switching an installation symlink during an update does not redirect a command
that was already prepared. A fresh `openclaw` invocation follows the updated link.

- `host=gateway`: merges your login-shell `PATH` into the exec environment. `env.PATH` overrides are rejected for host execution. The daemon itself still runs with a minimal `PATH`:
  - When shell startup leaves inherited PATH entries in order, snapshots use login PATH ordering while preserving startup prepends, appends, and removals. Overlapping startup additions are not doubled. If startup reorders inherited entries, repeats them, or inserts directories between them, snapshots preserve that startup PATH and append missing login-only directories instead; login executables may then remain behind daemon executables. Login PATH is not fed back into startup, so an environment is not activated twice. If a snapshot is unavailable, the prepared login PATH still applies.
  - macOS: `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`, `/bin`
  - Linux: `/usr/local/bin`, `/usr/bin`, `/bin`
  - To prevent user shell configuration (like `~/.zshenv` or `/etc/zshenv`) from overriding priority paths during startup, `tools.exec.pathPrepend` entries are securely prepended to the final `PATH` inside the shell command right before execution.
- `host=sandbox`: runs `sh -lc` (login shell) inside the container, so `/etc/profile` may reset `PATH`. OpenClaw prepends `env.PATH` after profile sourcing via an internal env var (no shell interpolation). `tools.exec.pathPrepend` applies here too.
- Native Codex on an owned local stdio process receives a nonempty configured prefix and Gateway CLI shim ahead of an explicitly configured native shell `PATH`, or the Gateway process `PATH` when no native value is set. Request-level native PATH overrides take precedence over native config files; an explicit empty PATH keeps only the prefix. Per-agent `tools.exec.pathPrepend` overrides the global list, including an empty list. OpenClaw applies this environment to new and resumed native threads without changing native login-shell policy. Codex reapplies the environment after loading a shell snapshot, but shell startup files can still replace `PATH` when snapshots are unavailable or bypassed, or when the command shell starts. Codex's existing `allow_login_shell = false` setting opts out of login-profile startup; it does not suppress every shell startup file. Host PATH entries are not forwarded to sandbox, remote-workspace, or socket-backed Codex execution.
- On a paired device, `host=node` sends only the permitted environment overrides you pass. `env.PATH` overrides are rejected for host execution and ignored by node hosts. `tools.exec.pathPrepend` does not apply either; when it is set, completed `host=node` results, including finished approval follow-ups and delivered node completion events, carry a warning. If you need additional PATH entries on a node, configure the node host service environment (systemd/launchd) or install tools in standard locations. For Linux login-shell commands, the node re-applies its service PATH after profile startup, ahead of profile-provided entries.
- Gateway, container sandbox, and paired node POSIX shells receive the command through an internal environment variable, unset before the command runs, instead of as `-c` argv. A command-line lookup such as `pgrep -f`, `pkill -f`, or `ps -o args | grep` inside a command therefore does not match the command's own shell. Environment-printing lookups such as `ps e` still see it, and processes started by login startup files inherit it. When bash runs the command without a shell snapshot, a final command killed by a signal reports exit code 128+N instead of the signal. Saved SSH machines, SSH and OpenShell sandboxes, and Windows shells still pass the command as argv.

### Device binding

In **Settings → Devices → Device binding**, choose a default device or set one for an agent. Choose **Any device** to clear the default or **Use default** to clear an agent’s override. If a saved device disappears or the agent loses access, the menu marks the binding **Unavailable**. You can still clear it. OpenClaw resolves supported names, addresses and ID prefixes without rewriting the saved reference.

To set a binding from the CLI, replace `main` with the agent ID and `node-id-or-name` with the device ID or name.

```bash
openclaw config get agents.entries
openclaw config set 'agents.entries.main.tools.exec.node' "node-id-or-name"
```

### Saved SSH machines

Everyone on the same Gateway shares the [saved SSH machines](/nodes/node-exec#ssh-machines). Anyone who can use an agent can ask it to run commands on that agent’s allowed machines. Commands run as the SSH account saved for the machine. Access limits apply per agent. You can’t set a different machine list for each person using the same agent.

To restrict an agent, open **Settings → Agents**, choose the agent, then open **Tools → SSH machines**. **All saved machines** includes future additions. With **Selected only**, choose the machines the agent can use. Leave them all off to allow none.

Ask the agent to list available nodes, then choose a machine. For example, `{"node":"ssh:Lab","command":"hostname"}` runs one command on Lab. An admin can also select Lab in **New session**. The chat and workspace stay on the Gateway. SSH runs foreground commands without `env` overrides or a terminal (`pty`).

Your existing exec approval settings apply. In `full` mode, ordinary SSH commands run without a prompt. In `ask` and `auto` modes, a person must approve each SSH command. Saved allowlist entries don’t authorize SSH commands. OpenClaw checks the destination and the agent’s access again before connecting.

If a command times out, check the remote machine before retrying. The command may still be running.

### macOS Local Network access

A Gateway running as a macOS LaunchAgent can fail to reach LAN devices even when
the same command succeeds in Terminal. Check [Local Network permission for the
Gateway runtime](/platforms/mac/permissions#local-network-access-for-the-gateway)
when Gateway-hosted commands fail with `EHOSTUNREACH`. If a connected node already
has access, select that node with `host=node` for the command.

### Python environments (`uv`)

In a [uv-managed project](https://docs.astral.sh/uv/guides/projects/), a bare `python` or `python3` uses the interpreter selected by the exec host's `PATH`. If the project environment is not on that path, imports of dependencies installed there can fail with `ModuleNotFoundError`.

Set `workdir` to the project directory and run `uv run python3 script.py` to use its environment. A bare interpreter also works when the project environment is already on `PATH`.

For repeated agent work, record the project convention in the workspace's `AGENTS.md`, for example:

```md
- Run Python scripts from this project with `uv run python3 script.py` so they use its dependencies.
```

## Session overrides (`/exec`)

Send `/exec host=... node=...` on its own to set **per-session** placement defaults. `security` and `ask` apply to the **current message only**. Include them with the task you want to run. Send `/exec` with no arguments to show the resolved defaults.

Example:

```text
/exec host=node node=worker-1
/exec security=allowlist ask=always inspect the build output
```

`/exec` is only honored for **authorized senders** through channel allowlists/pairing and access groups. Access-group enforcement is always on. It does not write config. Authorized external channel senders may persist placement defaults. Internal gateway/webchat clients need `operator.admin` to do so. Turn-scoped `security` and `ask` do not require that persistence permission.

A standalone `/exec security=deny` acknowledges the run-only setting but starts no agent run and does not affect the next message. Use [session permission modes](/gateway/permission-modes) to keep a policy across messages.

The `execSecurity` and `execAsk` fields in `sessions.patch` and `sessions.patchMany` were retired in 2026.8.1. They remain in the wire schema, but requests containing either field (including `null`) are rejected with `INVALID_REQUEST` and replacement guidance. Set `permissionMode` (`read-only`, `guarded`, `workspace`, or `full`) for session-wide policy, or use `/exec` with a message for a single run.

When a session has a permission mode, per-turn `/exec` overrides can only tighten its security and approval policy. For example, `/exec security=deny` blocks exec for that turn even in a full-access session. An override requesting looser security or fewer approvals leaves the session mode's limits unchanged. Full-access sessions bypass host approval-file floors only while effective security remains `full`. Tightening `ask` alone still applies the requested approval level without restoring those floors.

To hard-disable exec, deny it via tool policy (`tools.deny: ["exec"]` or per-agent). Outside the full-access session exception above, host approval-file floors still apply.

## Exec approvals (companion app / node host)

Sandboxed agents can require per-request approval before `exec` runs on the gateway or node host. See [Exec approvals](/tools/exec-approvals) for the policy, allowlist, and UI flow.

When a human approval can be delivered, ordinary Gateway and node exec calls wait within the current tool call and return the command result after approval. Flows that explicitly request asynchronous follow-up return immediately with `status: "approval-pending"` and an approval id. An `approval-pending` result means the command has not started, so foreground fallback warnings appear only if the approved command actually runs inline. Approved asynchronous runs emit command progress and completion system events (`Exec running` / `Exec finished`). Denied or timed-out approvals are terminal for the host command. See [System events and denials](/tools/exec-approvals#system-events-and-denials) for notification behavior.

On channels with native approval cards/buttons, the agent should rely on that native UI first and only include a manual `/approve` command when the tool result explicitly says chat approvals are unavailable or manual approval is the only path.

## Allowlist + safe bins

Manual allowlist enforcement matches resolved binary path globs and bare command-name globs. Bare names match only commands invoked through PATH, so `rg` can match `/opt/homebrew/bin/rg` when the command is `rg`, but not `./rg` or `/tmp/rg`.

When `security=allowlist`, shell commands are auto-allowed only if every pipeline segment is allowlisted or a safe bin. Chaining (`;`, `&&`, `||`) and redirections are rejected in allowlist mode unless every top-level segment satisfies the allowlist (including safe bins). Redirections remain unsupported. Durable `allow-always` trust does not bypass that rule: a chained command still requires every top-level segment to match.

`autoAllowSkills` is a separate convenience path in exec approvals, not the same as manual path allowlist entries. For strict explicit trust, keep `autoAllowSkills` disabled.

Use the two controls for different jobs:

- `tools.exec.safeBins`: small, stdin-only stream filters.
- `tools.exec.safeBinTrustedDirs`: explicit extra trusted directories for safe-bin executable paths.
- `tools.exec.safeBinProfiles`: explicit argv policy for custom safe bins.
- allowlist: explicit trust for executable paths.

Do not treat `safeBins` as a generic allowlist, and do not add interpreter/runtime binaries (for example `python3`, `node`, `ruby`, `bash`). If you need those, use explicit allowlist entries and keep approval prompts enabled.

`openclaw security audit` warns when interpreter/runtime `safeBins` entries are missing explicit profiles, and `openclaw doctor --fix` can scaffold missing custom `safeBinProfiles` entries. `openclaw security audit` and `openclaw doctor` also warn when you explicitly add broad-behavior bins such as `jq` back into `safeBins` (`jq` can read environment data and load jq code from modules or startup files, so prefer explicit allowlist entries or approval-gated runs instead). `jq` is denied as a safe bin even when it is explicitly listed. If you explicitly allowlist interpreters, enable `tools.exec.strictInlineEval` to require reviewer or explicit approval for recognized inline forms on the [ordinary approval path](#inline-eval-strictinlineeval).

For full policy details and examples, see [Exec approvals](/tools/exec-approvals#safe-bins-stdin-only) and [Safe bins versus allowlist](/tools/exec-approvals#safe-bins-versus-allowlist).

## Examples

Foreground:

```json
{ "tool": "exec", "command": "ls -la" }
```

Bounded tests or builds needed before continuing:

```json
{ "tool": "exec", "command": "npm run build", "awaitResults": true, "timeoutSeconds": 120 }
```

If ordinary work returns a running handle, collect that handle instead of restarting the command:

```json
{"tool":"exec","command":"npm run build"}
{"tool":"process","action":"poll","sessionId":"<id>","timeout":30000}
```

Run noninteractive work that survives a Gateway restart on a supported Linux or macOS host:

```json
{ "tool": "exec", "command": "npm run build", "background": true }
```

Use `process poll` for on-demand status and bounded waits when no automatic completion wake is available. Avoid rapid status loops; pass a timeout (at most 30000 ms) while waiting for a result the current task needs. If only waiting remains and the exit wakes this conversation, end the turn instead of polling. New output while it is still running does not wake the session.

In Code Mode, `process poll` returns the ordinary poll text in `output`, including unread stdout and stderr and any omission notice. `aggregated` is the rolling combined log. A short stderr diagnostic can still be in `output` after later stdout has pushed it out of `aggregated`.

Send keys (tmux-style):

```json
{"tool":"process","action":"send-keys","sessionId":"<id>","keys":["Enter"]}
{"tool":"process","action":"send-keys","sessionId":"<id>","keys":["C-c"]}
{"tool":"process","action":"send-keys","sessionId":"<id>","keys":["Up","Up","Enter"]}
```

When a terminal starts, wait for its first output before sending arrow keys, Home, or End. OpenClaw uses normal cursor keys unless the program requests application mode. In GNU Screen and tmux PTYs such as `screen-256color` and `tmux-256color`, plain Home and End use the terminal's key sequences in both modes.

For text, use `literal`. For exact input bytes, use `hex`. A mixed request sends literal UTF-8 text, hex bytes, then named keys, in that order:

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

Paste sends text unchanged to a pipe. In a terminal, it adds markers when the
terminal requests bracketed paste or the text contains a control character such
as a newline or tab. Set `bracketed: true` to always add paste markers, or
`bracketed: false` to send the text unchanged.

```json
{ "tool": "process", "action": "paste", "sessionId": "<id>", "text": "line1\nline2\n" }
```

## apply_patch

`apply_patch` is a subtool of `exec` for structured multi-file edits. It is enabled by default and available to any model provider. `allowModels` can restrict it. Use config only when you want to disable it or restrict it to specific models:

```json5
{
  tools: {
    exec: {
      applyPatch: { workspaceOnly: true, allowModels: ["gpt-6-astra"] },
    },
  },
}
```

Notes:

- Tool policy still applies. `allow: ["write"]` implicitly allows `apply_patch`.
- `deny: ["write"]` does not deny `apply_patch`. Deny `apply_patch` explicitly or use `deny: ["group:fs"]` when patch writes should also be blocked.
- Config lives under `tools.exec.applyPatch`.
- `tools.exec.applyPatch.enabled` defaults to `true`. Set it to `false` to disable the tool.
- `tools.exec.applyPatch.workspaceOnly` defaults to `false` for host execution. Set it to `true` to restrict patches to the workspace. Required roots, session restrictions, and sandbox filesystem boundaries remain authoritative.
- `tools.exec.applyPatch.allowModels` is an optional allowlist of model ids (raw, like `gpt-5.4`, or full, like `openai/gpt-5.4`). When set, only matching models get the tool. When unset, all models get it.

## Related

- [Exec Approvals](/tools/exec-approvals) — approval gates for shell commands
- [Sandboxing](/gateway/sandboxing) — running commands in sandboxed environments
- [Background Process](/gateway/background-process) — long-running exec and process tool
- [Security](/gateway/security) — tool policy and elevated access
- [Code Mode](/tools/code-mode) — a runtime where the model writes a program that calls the hidden tool catalog
- [`apply_patch`](/tools/apply-patch) — apply a structured edit instead of shelling out
- [Tokenjuice](/tools/tokenjuice) — compacting large command output
