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
| `openclaw health`                             | The Gateway's latest health report.                                                                                                           |
| `openclaw health --verbose` (alias `--debug`) | Forces a live check and prints gateway connection details.                                                                                    |
| `openclaw health --json`                      | Machine-readable health snapshot.                                                                                                             |
| `/status` as a standalone chat message        | Status reply without invoking the agent.                                                                                                      |
| `openclaw logs --follow`                      | Filter for `web-heartbeat`, `web-reconnect`, `web-auto-reply`, `web-inbound`. Add `--profile <profile>` after `openclaw` for a named profile. |

Session rows do not show whether a channel is connected. `openclaw sessions`,
`sessions.list`, and the agent `sessions_list` tool read stored conversations, and
a provider can reconnect before any new session row exists.

## Deep diagnostics

- **Slow startup with many agents:** `openclaw health --json` reports `modelRuntime.degraded: true`. `pendingAgents` names the agents that are not ready yet. The other agents work. If an agent asks for a Gateway restart, restart it.
- **Sample age:** `ts` is when the report was collected. `ts: 0` means the first one is not ready yet.
- **WhatsApp creds on disk:** `ls -l ~/.openclaw/credentials/whatsapp/<accountId>/creds.json` (mtime should be recent).
- **Session store:** `ls -l ~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`.
- **Relink WhatsApp:** `openclaw channels logout --channel whatsapp && openclaw channels login --channel whatsapp --verbose` when status codes 409-515 or `loggedOut` appear in logs. For a named account, add `--account <id>` to both commands.
- **Stability history:** `openclaw gateway stability` shows recent memory, CPU, and queue problems. After a crash, use `openclaw gateway stability --bundle latest`. See [Diagnostics export](/gateway/diagnostics#stability-recorder).
- **Bug reports:** run `openclaw gateway diagnostics export` and attach the zip. See [Diagnostics Export](/gateway/diagnostics) for its contents and redaction.

## Health monitor config

- `channels.<provider>.healthMonitor.enabled`: disables health-monitor restarts for one channel while global monitoring stays enabled.
- `channels.<provider>.accounts.<accountId>.healthMonitor.enabled`: per-account override that wins over the channel setting.
- Available for Discord, Google Chat, iMessage, IRC, Microsoft Teams, Signal, Slack, Telegram, and WhatsApp.
- A crashing channel first uses its own auto-restart backoff (`auto-restart attempt N/10` in the logs). The health monitor takes over after `giving up after 10 restart attempts`.

## Inbound ingress health

A channel can sometimes send messages but not receive them. `openclaw channels status` then reports:

```text
Channel cannot admit inbound events; its durable ingress queue is unavailable. Outbound may still work.
```

The Gateway restarts the channel by itself and logs `health-monitor: restarting (reason: ingress-unavailable)`. If the restarts repeat, fix the queue error in the log, for example a plugin that is denied the `openChannelIngressQueue` capability. A quiet channel is not reported as unhealthy.

<a id="http-probes" />

## HTTP checks

The Gateway exposes three unauthenticated `GET`/`HEAD` check pairs:

| Endpoints               | Meaning                                                                            | Use                                               |
| ----------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------- |
| `/health`, `/healthz`   | The HTTP server is live.                                                           | Process liveness and restart decisions.           |
| `/startup`, `/startupz` | Startup is complete and the Gateway is not shutting down. Does not check channels. | Startup-phase monitoring and update verification. |
| `/ready`, `/readyz`     | The Gateway can accept new chats, and the configured channel accounts work.        | Sending traffic and alerting.                     |

The checks use the Gateway port and stay at the server root even when `gateway.controlUi.basePath` is set. They need no login.

The port is closed during startup, after shutdown, and briefly during a restart. Allow for this in your supervisor: one refused connection does not mean that the Gateway is stuck. Use `/readyz` to decide whether it can work; `/healthz` and `/startupz` do not prove it.

If a reverse proxy serves an error page while the Gateway restarts, limit it to page requests. API and WebSocket requests must pass through.

### Startup responses

| `/startupz` | Body                                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------------------ |
| `503`       | `status: "starting"`; `pendingReason: "agent-database-inspection"` while agent databases are being inspected |
| `503`       | `status: "draining"`                                                                                         |
| `200`       | `status: "started"`                                                                                          |

To find out which process answered, send `GET /startupz` over loopback with the header `X-OpenClaw-Startup-Boot-Id: 1`, without credentials or an Origin header. The response includes `gatewayBootId`, the same ID as in the WebSocket `hello-ok`.

### Readiness responses

Details are shown only to local or authenticated callers. `coreReady` is the result without channel health.

| Detail                                       | Meaning and action                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `failing: ["agent-database:<id>"]`           | The database of the default or system agent is not ready. `agentDatabases` gives the reason and the repair. Other agents keep running. |
| `failing: ["child-runtime"]`                 | Node.js was upgraded or removed while the Gateway ran. See [Missing Node runtime](#missing-node-runtime).                              |
| `failing: ["state-database"]`                | See [Shared-state integrity failure](#shared-state-integrity-failure).                                                                 |
| `failing: ["plugin-reload"]`                 | See [Plugin replacement recovery](#plugin-replacement-recovery).                                                                       |
| `failing: ["whatsapp"]` (or another channel) | An enabled account is disconnected, blocked, or cannot receive messages. Check `openclaw channels status --probe`.                     |
| `degraded: ["discord"]` (or another channel) | The channel is reconnecting. Status stays `200` for two minutes, then readiness fails.                                                 |
| `agentDeletions` (code `agent-deletion`)     | An agent is being deleted. This does not fail readiness.                                                                               |

Accounts that are disabled or not set up do not fail readiness.

While agents start, `sessions.list`, `sessions.resolve`, `sessions.describe`, and `models.list` can wait up to 20 seconds, then return `UNAVAILABLE` with `retryable: true` and `retryAfterMs: 250`.

A proxy in `gateway.trustedProxies` can read the overall result. Details still need the client address and a login.

### Missing Node runtime

If you upgrade or remove Node.js while the Gateway runs, it may not be able to start new work. `openclaw health` reports `childRuntime.available: false`, and `/readyz` returns `503`.

A Gateway that runs as a service restarts itself once if the new Node works. Otherwise the log says `report-only` with the reason. Repair the Node runtime of the service, then run `openclaw gateway restart`.

### Shared-state integrity failure

`failing: ["state-database"]` means that the shared database is damaged and the Gateway cannot work. `stateDatabase.reason` explains why. `/healthz` stays up, so monitor `/readyz` to detect this. Run `openclaw doctor`.

### Plugin replacement recovery

`/readyz` returns `503` while a plugin reloads. `pluginReload` names the `pluginIds`, the `phase` (`reloading`, `recovering`, or `failed`), and the `reason`. If the phase is `failed`, follow the reported repair. See [Config hot reload](/gateway/configuration/hot-reload#when-a-change-does-not-apply).

### CPU pressure and event-loop delay

Detailed readiness and the `health` RPC include an `eventLoop` sample. It does not change the readiness result by itself. `degraded` is `true` after one pause of a second or longer, under sustained load, or when shorter pauses of at least 250 ms keep repeating: 12 or more one-second samples with such a pause within a minute. `openclaw health` shows the same state.

| Field                                | Meaning                                                               |
| ------------------------------------ | --------------------------------------------------------------------- |
| `cpuCoreRatio`                       | CPU use of the whole Gateway process, in cores. `1` is one full core. |
| `cpuBreakdown.hostUtilization`       | How busy the host is, from `0` to `1`, including other processes.     |
| `cpuBreakdown.mainThreadCoreRatio`   | CPU of the Gateway main thread.                                       |
| `cpuBreakdown.workerCoreRatio`       | CPU of its workers. Not available on Bun.                             |
| `cpuBreakdown.otherThreadsCoreRatio` | Estimate of the rest. Not available on Bun.                           |

A missing field means that the value is not available, not zero. The **Gateway CPU** box in the Control UI shows the same data. It excludes builds and tools that agents start.

#### Main-thread stall logs

The log line `main-thread stall` means that one operation blocked the Gateway for at least 250 ms. `task` names the operation when it is known, and `composition` lists the tasks that took the most time. A `main-thread stall profile` line can follow with stack samples.

`task="plugin:<id>"` names the plugin whose call led to the work. `task="plugin:<id>:native-spawn"` means the plugin tried to start a program with `node:child_process`. This can block a Gateway that uses a lot of memory. Plugins should start programs through [`api.runtime.system.runCommandWithTimeout`](/plugins/sdk-runtime/state-and-system) instead. On Linux, it uses a small helper process when one is available.

Occasional stalls are normal under load. If they repeat, run `openclaw gateway diagnostics export` and attach the file to a bug report. On Linux, the `kernel` field shows what the process waited for:

| Evidence                                       | Points to                                |
| ---------------------------------------------- | ---------------------------------------- |
| `state=D` with `folio_wait` or `filemap_fault` | Slow disk reads, or memory paged to disk |
| `compact_zone` or `try_to_compact_pages`       | Low or fragmented memory                 |
| Writeback or fsync symbols                     | Slow disk writes                         |
| `state=R`                                      | Running, or waiting for a free CPU       |

## Uptime monitoring

Point external monitors at `GET /health`. It returns `200` with
`{"ok":true,"status":"live"}` while the HTTP server is live, with no session or LLM call.

Do not monitor `/v1/chat/completions`. Each request can create a session and call a model, which costs money.

### Monitoring service setup examples

In BetterStack, UptimeRobot, or any HTTP monitor, set the URL to
`https://<your-gateway-host>:<port>/health`.

## When something fails

- WhatsApp `logged out` or status 409-515 -> relink with `openclaw channels logout --channel whatsapp` then `openclaw channels login --channel whatsapp`. For a named account, add `--account <id>` to both commands.
- Gateway unreachable -> start it: `openclaw gateway --port 18789` (add `--force` if another program uses the port).
- No inbound messages -> confirm the linked phone is online and the sender is allowed (`channels.whatsapp.allowFrom`); for group chats, check that allowlist + mention rules match (`channels.whatsapp.groups`, `agents.entries.*.groupChat.mentionPatterns`).

## Dedicated "health" command

`openclaw health` returns a report that is at most about a minute old. It exits non-zero when the Gateway is unreachable or the call times out.

- `--json`: machine-readable JSON output
- `--timeout <ms>`: override the default 10s Gateway connection timeout
- `--verbose`: force a live check and print gateway connection details
- `--debug`: alias for `--verbose`

The report includes `ok`, `ts`, `durationMs`, the status of each channel and agent, a session summary, and queue warnings.

Clients also get a `health` event when health changes. Use `tick` to check that a connection is alive.

### Queue warnings

`ok: true` does not mean that all messages were delivered. Check these fields too:

- `deliveryQueues.ingressPressure`: inbound messages that are stuck and may block later ones. It shows the channel account, the counts, and the age of the oldest message. It is missing when nothing is stuck.
- `deliveryQueues.failed`: deliveries that failed, with the time of the oldest one. `retainedCount` of these are kept only as history. OpenClaw does not retry them, and a record does not prove that the message arrived.

If a queue-health read fails, `deliveryQueues.unavailable` identifies the unavailable
read (`outbound`, `ingressFailed`, or `ingressPressure`). The endpoint remains
available, but an empty fallback is not a successful zero count. Both
`openclaw health` and `openclaw gateway health` report the queue warning; the
Gateway command uses a `WARN` headline instead of green `OK`. The warning names
the affected check and suggests `openclaw health --verbose` to retry diagnostics,
not message delivery. Normal healthy text output is unchanged. JSON remains a
snapshot passthrough: failed reads add the optional `deliveryQueues.unavailable`
field and may include `deliveryQueues` where it was previously omitted. Raw
storage errors, message IDs, and content are not returned.
A permanent terminal receipt still does not prove delivery or acknowledge an
incident. These diagnostics alone do not authorize deletion or blind retry, and
do not create automatic owner follow-up or a global stop for other work.
Reconciliation of delivery effect and necessary duplicate protection is separate;
unknown effect blocks only the affected message from blind repetition.

## Related

- [Gateway runbook](/gateway)
- [Diagnostics export](/gateway/diagnostics)
- [Gateway troubleshooting](/gateway/troubleshooting)
- [`openclaw health`](/cli/health) — request this snapshot over RPC from the CLI
