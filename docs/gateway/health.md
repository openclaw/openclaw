---
doc-schema-version: 1
summary: "Health check commands and gateway health monitoring"
read_when:
  - Diagnosing channel connectivity or gateway health
  - Understanding health check CLI commands and options
title: "Health checks"
---

Verify Gateway and channel health from the CLI, over HTTP, and with uptime monitors.

## Quick checks

| Command                                       | What it does                                                                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `openclaw status`                             | Local summary: gateway reachability/mode, update hint, linked channel auth age, sessions, recent activity.                                    |
| `openclaw status --all`                       | Full local diagnosis (read-only, safe to paste for debugging).                                                                                |
| `openclaw status --deep`                      | Live check from the running gateway (`health` with `probe:true`), including per-account channel checks when supported.                        |
| `openclaw status --usage`                     | Model provider usage/quota snapshots.                                                                                                         |
| `openclaw health`                             | The gateway's health snapshot (WS-only; no direct channel sockets from the CLI).                                                              |
| `openclaw health --verbose` (alias `--debug`) | Forces a live check and prints gateway connection details.                                                                                    |
| `openclaw health --json`                      | Machine-readable health snapshot.                                                                                                             |
| `/status` as a standalone chat message        | Status reply without invoking the agent.                                                                                                      |
| `openclaw logs --follow`                      | Filter for `web-heartbeat`, `web-reconnect`, `web-auto-reply`, `web-inbound`. Add `--profile <profile>` after `openclaw` for a named profile. |

Session rows do not show whether a channel is connected. `openclaw sessions`,
`sessions.list`, and the agent `sessions_list` tool read stored conversations, and
a provider can reconnect before any new session row exists.

Per-agent session counts include only that agent's sessions, even in a shared
store. Status counts each physical store once. The top-level health session
summary covers the default agent, or the first configured agent; it is not a fleet
total.

## Deep diagnostics

- **Startup of large fleets:** `openclaw health --json` reports `modelRuntime.degraded: true` when model preparation exceeds the startup budget. `pendingAgents` names the agents still preparing and `stage` the current phase. Completed agents remain usable, and the status clears when all runtimes are ready. If an agent's refusal asks for a Gateway restart, restart it; no database repair is needed.
- **Sample age:** the `health` RPC returns live core readiness and the latest completed diagnostic sample. `ts` records when it was collected; `ts: 0` means the first sample is pending. The macOS app waits for `coreReady`.
- **PostgreSQL credential owner:** if `agents.defaults.authInheritance.agentId` names an owner whose database is still preparing, other agents start with their own credentials. Inherited credentials arrive when that owner is ready.
- **WhatsApp creds on disk:** `ls -l ~/.openclaw/credentials/whatsapp/<accountId>/creds.json` (mtime should be recent).
- **Session store:** `ls -l ~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`.
- **Relink:** `openclaw channels logout && openclaw channels login --verbose` when status codes 409-515 or `loggedOut` appear in logs. The QR login flow restarts once for status 515 after pairing.
- **Diagnostic events** are enabled by default (`diagnostics.enabled: false` disables them). They record memory pressure, event-loop and CPU saturation, session counts, and the sizes and limits of oversized payloads. They never record message text, attachment contents, webhook bodies, raw request/response bodies, tokens, cookies, or secret values.
- **Stability recorder:** `openclaw gateway stability` (or the `diagnostics.stability` RPC). Fatal exits, shutdown timeouts, and restart startup failures save the latest snapshot under `~/.openclaw/logs/stability/`. Inspect it with `openclaw gateway stability --bundle latest`.
- **Bug reports:** run `openclaw gateway diagnostics export` and attach the zip. See [Diagnostics Export](/gateway/diagnostics) for its contents and redaction.

## Health monitor config

- `channels.<provider>.healthMonitor.enabled`: disables health-monitor restarts for one channel while global monitoring stays enabled.
- `channels.<provider>.accounts.<accountId>.healthMonitor.enabled`: per-account override that wins over the channel setting.
- Available for Discord, Google Chat, iMessage, IRC, Microsoft Teams, Signal, Slack, Telegram, and WhatsApp.
- A crashing channel first uses its own auto-restart backoff (`auto-restart attempt N/10` in the logs). The health monitor takes over after `giving up after 10 restart attempts`.
- During slow startup, the monitor waits for channel startup even after its 60-second grace. Stopping a waiting account cancels that start.

## Inbound ingress health

A channel can send replies normally while its durable ingress queue is unavailable, so no inbound message is admitted.

- `openclaw channels status` reports `Channel cannot admit inbound events; its durable ingress queue is unavailable. Outbound may still work.`
- The account is **unhealthy** regardless of transport state, and readiness reports it as failing.
- Recovery is automatic. Restarts log as `health-monitor: restarting (reason: ingress-unavailable)`.
- If restarts keep repeating, check the logged ingress failure. A plugin denied the `openChannelIngressQueue` capability, for example, needs operator action.
- A quiet channel is never marked unhealthy for having received nothing.

<a id="http-probes" />

## HTTP checks

The Gateway exposes three unauthenticated `GET`/`HEAD` check pairs:

| Endpoints               | Meaning                                                                                                                                                                                       | Use                                               |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `/health`, `/healthz`   | The HTTP server is live.                                                                                                                                                                      | Process liveness and restart decisions.           |
| `/startup`, `/startupz` | Startup sidecars and agent database preparation have settled, and the Gateway is not draining. Channel health is not consulted.                                                               | Startup-phase monitoring and update verification. |
| `/ready`, `/readyz`     | Startup and fresh-chat admission are ready, the Gateway is not draining, required agent databases were admitted without failures, and configured channel accounts pass deep readiness checks. | Traffic admission and operator monitoring.        |

The checks share the Gateway HTTP listener and stay at the server root even when
`gateway.controlUi.basePath` is set. Connection refusal or reset is expected before
the initial bind, after shutdown, and briefly during an in-process restart with the
same PID.

Supervisors should combine HTTP checks with process and exit information, allow
bounded startup/restart grace, and honor the shutdown budget. One refusal does not
prove a wedged Gateway, and a living PID does not justify indefinite grace. Only
`/readyz` certifies readiness; `/healthz` `200` and `/startupz` `200` do not.

While the listener is up, the Control UI loads and shows its connection state. If
its assets are unavailable, a `503` page retries automatically. A fresh browser
gets no Gateway page while the listener is stopped; a reverse proxy can serve a
retryable HTML error page then, but must leave API and WebSocket handling intact.

### Startup responses

| `/startupz` | Body                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| `503`       | `status: "starting"`; `pendingReason: "agent-database-inspection"` while agent databases are being inspected |
| `503`       | `status: "draining"`                                                                                         |
| `200`       | `status: "started"`                                                                                          |

A settled inspection failure does not keep startup pending; readiness reports it.

A direct loopback `GET /startupz` with the header `X-OpenClaw-Startup-Boot-Id: 1`
returns `gatewayBootId` after startup settles, the same ID as in WebSocket hello.
Use a loopback Host without credentials or an Origin header. Requests from
addresses in `gateway.trustedProxies` omit the ID.

### Readiness responses

HTTP status and `ready` include channel health. Detailed responses also include
`coreReady`, which excludes it, so updates can complete with channel warnings.

| Detail                                       | Meaning and action                                                                                                                                                                                                                                                  |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failing: ["agent-database:<id>"]`           | The default or system agent database is pending (`agent-database-inspection-pending`) or was refused. `agentDatabases` holds the reason and repair hint. Other agents keep running.                                                                                 |
| `failing: ["child-runtime"]`                 | Node.js was upgraded or removed while the Gateway ran. See [Missing Node runtime](#missing-node-runtime).                                                                                                                                                           |
| `failing: ["state-database"]`                | See [Shared-state integrity failure](#shared-state-integrity-failure).                                                                                                                                                                                              |
| `failing: ["plugin-reload"]`                 | See [Plugin replacement recovery](#plugin-replacement-recovery).                                                                                                                                                                                                    |
| `failing: ["whatsapp"]` (or another channel) | An enabled, configured account has a terminal disconnect, blocked lifecycle, or unavailable ingress. Terminal and blocked accounts need operator action; the monitor does not restart them.                                                                         |
| `degraded: ["discord"]` (or another channel) | A previously connected channel is reconnecting within its two-minute grace. Status stays `200`; channel status shows `connected: false`, `lifecycle: "recovering"`, `healthState: "reconnect-grace"`. Readiness fails if it has not recovered when the window ends. |
| `agentDeletions` (code `agent-deletion`)     | An agent is being deleted. This does not fail readiness.                                                                                                                                                                                                            |

Disabled, unconfigured, and ordinarily unlinked accounts do not fail readiness.
Unexpected channel exits restart with backoff; a failed restart leaves the account
stopped with `restartPending: false` and the failure in `lastError`.

`sessions.list` for one agent, `sessions.resolve`, `sessions.describe`, and
`models.list` wait up to 20 seconds for the selected agents to finish startup.
Requests refused for pending inspection return `UNAVAILABLE` with
`retryable: true` and `retryAfterMs: 250`. Inspection failures and ownership
mismatches are not retryable.

Remote unauthenticated startup responses contain only `ok` and `status`. Local-direct
and authenticated callers also receive `version`, `uptimeMs`, `pendingReason`, and
readiness details. Proxies in `gateway.trustedProxies` can request the aggregate
result without forwarded client headers; details still require client attribution
and authorization.

### Missing Node runtime

If Node.js is upgraded or removed while the Gateway is running, it may stop
launching child workers. Health and status then report `childRuntime.available` as
`false`, and `/readyz` returns `503`. Clients without `operator.admin` see
`[redacted]` in `childRuntime.execPath`.

A service-managed Gateway requests one graceful restart if the service command's
Node works (and, on macOS, the loaded launchd job matches its definition). It stays
up in report-only mode when:

- the service Node is also unusable, or the command or recent restart history cannot be verified
- runtime recovery was the most recent shutdown within five minutes
- the Gateway is unmanaged, embedded, or under a supervisor without a verifiable native service command
- `OPENCLAW_NO_RESPAWN=1` is set outside the resident launcher

The log records `restart-requested` or `report-only` with the reason. In report-only
mode, repair the service runtime, then use `openclaw gateway restart` or your process
owner's restart.

### Shared-state integrity failure

A terminal shared-state failure makes `/ready` and `/readyz` return `503`, including
failures discovered after startup. Detailed responses include
`failing: ["state-database"]` and `stateDatabase.reason`. `/healthz` still reports
liveness, so supervisors that need to detect a running Gateway that cannot admit
work must monitor `/readyz`.

### Plugin replacement recovery

During plugin replacement or recovery, `/readyz` returns `503`. Detailed responses
include `failing: ["plugin-reload"]` and a `pluginReload` object with the affected
`pluginIds`, the `phase` (`reloading`, `recovering`, or `failed`), and any recovery
`deadlineAtMs` and actionable `reason`.

After a successful rollback, the previous plugin configuration restarts its channels.
`phase: "failed"` means automatic recovery reached its deadline; follow the reported
repair or retry. See [Config hot reload](/gateway/configuration/hot-reload).

### CPU pressure and event-loop delay

Detailed readiness and the `health` RPC can include the latest `eventLoop` sample.
Samples complete once per second under load and every ten seconds when idle, when
`delayP99Ms` is zero. The sample does not change the readiness result by itself.

| Field                                | Meaning                                                                                                                               |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `cpuCoreRatio`                       | CPU time of the whole Gateway process, including workers, in cores: `1` is one fully occupied core, and parallel work can exceed `1`. |
| `cpuBreakdown.hostUtilization`       | Busy fraction of the host from `0` to `1` across `hostCpuCount` logical CPUs. Includes other processes; not a container quota.        |
| `cpuBreakdown.mainThreadCoreRatio`   | CPU of the Gateway main thread.                                                                                                       |
| `cpuBreakdown.workerCoreRatio`       | CPU of tracked workers. Excludes subprocesses and remote workers. Omitted on Bun.                                                     |
| `cpuBreakdown.otherThreadsCoreRatio` | **Estimated residual**: process CPU minus the measured main and worker CPU. Omitted on Bun.                                           |

Missing fields mean unavailable, not zero. A `cpu` degradation reason reports process
CPU pressure together with delay; it does not identify the thread or prove a
main-thread hang.

The Control UI's **Gateway CPU** box reads the same sampler through
`system.info.eventLoop`. Its headline is in cores (`2.58 cores`) and excludes build
and tool subprocesses. The **Host** reading uses `100%` for all logical CPUs; process
and thread percentages in the detail overlay use `100%` for one core.

#### Main-thread stall logs

Instrumented synchronous work lasting at least 250 ms and unattributed event-loop
gaps longer than one second log `main-thread stall`.

| Field                                                    | Meaning                                                                                                                                              |
| -------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`                                                   | Code-owned task label where available.                                                                                                               |
| `composition`                                            | Up to four task origins ranked by synchronous time (`syncMs`).                                                                                       |
| `scopedSyncMs`, `taskCalls`                              | Totals for labeled work. Compare `scopedSyncMs` with `elapsedMs` to see how much of the gap has a label. `originsCapped` marks more than 32 origins. |
| `promiseContinuations`, `workerMessages`, `outboundHttp` | Promise jobs, worker messages, and outbound HTTP body traffic in the interval.                                                                       |

An additional `main-thread stall profile` line, at most 2 KiB, gives evidence about
the stack:

- On Node 26 it lists the top inclusive frames and the `deepest` stacks from a CPU profile sampled every 25 ms. Inclusive counts overlap. `[async task:...]` is a captured task label, not a call frame.
- On Node 24 it uses interrupted JavaScript stacks (`sampleMode=interrupt`). These are point observations, so self times are `null`.
- `truncated=true` marks incomplete evidence, and `reportTruncated=true` marks log-size trimming.
- `samples=0` means no timestamped sample fell in the interval. It does not prove the process stopped.
- `cpuProfile=unavailable` means only kernel evidence exists. Bun and processes started with conflicting profiling, tracing, or debugger options are not profiled.

On Linux, `kernel` holds up to three snapshots from `/proc/self/task/<pid>`, taken one
second apart:

| Evidence                                                          | Points to                                                                                                                                              |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `state=D` with `folio_wait` or `filemap_fault` in `wchan`/`stack` | Page or file-backed waits                                                                                                                              |
| `compact_zone` or `try_to_compact_pages`                          | Memory compaction                                                                                                                                      |
| Writeback/fsync symbols, or the `syscall` number                  | Write waits                                                                                                                                            |
| Futex symbols                                                     | A lock or `Atomics.wait`                                                                                                                               |
| `state=R`                                                         | Runnable, possibly running. Compare `sched` (CPU runtime and run-queue wait, in nanoseconds) across snapshots before concluding scheduling starvation. |

`at` is milliseconds from the stall start. `io` is rchar, wchar, syscr, syscw,
read_bytes, write_bytes, cancelled_write_bytes; `ctxt` is voluntary/nonvoluntary
switches; `rssKb` is VmRSS; `psi` is system-wide I/O, memory, and CPU pressure, each
as some/full cumulative microseconds. Permission errors appear as `?EACCES` or
`?EPERM`. Snapshots are best-effort and contain no syscall arguments, memory
addresses, or user data. For stacks captured after a wait, see
[slow reply preparation](https://github.com/openclaw/openclaw/blob/main/contributing/gateway/logging.md#slow-reply-preparation).

## Uptime monitoring

Point external monitors at `GET /health`. It returns `200` with
`{"ok":true,"status":"live"}` while the HTTP server is live, with no session or LLM call.

Do not monitor `/v1/chat/completions`. Without an `x-openclaw-session-key` header or
`user` field, each request creates a new session and makes an LLM call, so a 15-minute
interval adds about 96 sessions a day.

### Monitoring service setup examples

In BetterStack, UptimeRobot, or any HTTP monitor, set the URL to
`https://<your-gateway-host>:<port>/health`.

## When something fails

- `logged out` or status 409-515 -> relink with `openclaw channels logout` then `openclaw channels login`.
- Gateway unreachable -> start it: `openclaw gateway --port 18789` (use `--force` if the port is busy).
- No inbound messages -> confirm the linked phone is online and the sender is allowed (`channels.whatsapp.allowFrom`); for group chats, check that allowlist + mention rules match (`channels.whatsapp.groups`, `agents.entries.*.groupChat.mentionPatterns`).

## Dedicated "health" command

`openclaw health` returns a cached snapshot that the gateway refreshes at most once a
minute; `--verbose` forces a live check. Live checks have their own deadline, so a slow
account returns a structured timeout while other accounts still report. The command
exits non-zero if the gateway is unreachable or the call times out.

- `--json`: machine-readable JSON output
- `--timeout <ms>`: override the default 10s Gateway connection timeout; it does not widen the Gateway's internal live-check deadline
- `--verbose`: force a live check and print gateway connection details
- `--debug`: alias for `--verbose`

The snapshot includes `ok` (boolean), `ts` (timestamp), `durationMs` (check time),
per-channel status with linked auth age when available, agent availability, a
session-store summary, and optional delivery-queue warnings. It covers loaded and
configured channels; stored credentials alone do not add a channel.

The passive WebSocket `health` event is sent only when health changes, not for new
timestamps, counters, or samples. Event-loop degradation must last at least one
minute to trigger it. Clients advertising `health-summary` receive it without agent
heartbeat configuration and session activity summaries. Use `tick` for connection
liveness and the `health` RPC for current readings.

### Queue warnings

Top-level `ok: true` means the Gateway produced the snapshot, not that every delivery
queue is clear.

- `deliveryQueues.ingressPressure` lists durable inbound lanes that may block later events. A lane appears when an active row has at least eight attempts and a recorded error, or a claim that has not refreshed for 30 minutes. Each entry groups by channel account and gives pressured lane, pending, claimed, and blocked counts plus the oldest receive time, without lane IDs, payloads, or errors. The field is omitted when there is no pressure.
- `deliveryQueues.failed` counts outbound and session failures and the oldest failure time. `retainedCount` is the share kept only as receipts, and `oldestUnresolvedAt` is the oldest remaining failure, if known. Receipts are history, not queued retries; a receipt does not confirm that the original message arrived.

## Related

- [Gateway runbook](/gateway)
- [Diagnostics export](/gateway/diagnostics)
- [Gateway troubleshooting](/gateway/troubleshooting)
- [`openclaw health`](/cli/health) — request this snapshot over RPC from the CLI
