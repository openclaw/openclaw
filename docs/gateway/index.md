---
summary: "Runbook for the Gateway service, lifecycle, and operations"
read_when:
  - Running or debugging the gateway process
title: "Gateway runbook"
---

Use this page for day-1 startup and day-2 operations of the Gateway service.

<CardGroup cols={2}>
  <Card title="Deep troubleshooting" icon="siren" href="/gateway/troubleshooting">
    Symptom-first diagnostics with exact command ladders and log signatures.
  </Card>
  <Card title="Configuration" icon="sliders" href="/gateway/configuration">
    Task-oriented setup guide + full configuration reference.
  </Card>
  <Card title="Secrets management" icon="key-round" href="/gateway/secrets">
    SecretRef contract, runtime snapshot behavior, and migrate/reload operations.
  </Card>
  <Card title="Secrets plan contract" icon="shield-check" href="/gateway/secrets-plan-contract">
    Exact `secrets apply` target/path rules and ref-only auth-profile behavior.
  </Card>
</CardGroup>

## 5-minute local startup

<Steps>
  <Step title="Start the Gateway">

```bash
openclaw gateway --port 18789
# debug/trace mirrored to stdio
openclaw gateway --port 18789 --verbose
# force-kill listener on selected port, then start
openclaw gateway --force
```

  </Step>

  <Step title="Verify service health">

```bash
openclaw gateway status
openclaw status
openclaw logs --follow
```

Healthy baseline: `Runtime: running`, a successful connectivity check, and a `Capability` line that matches what you expect. Use `openclaw gateway status --require-rpc` for read-scope RPC proof, not just reachability.

  </Step>

  <Step title="Validate channel readiness">

```bash
openclaw channels status --probe
```

With a reachable gateway this runs live per-account channel checks and optional audits. If the gateway is unreachable, the CLI falls back to config-only channel summaries.

  </Step>
</Steps>

<Note>
Gateway config reload watches the active config file path (resolved from profile/state defaults, or `OPENCLAW_CONFIG_PATH` when set). Default mode is `gateway.reload.mode="hybrid"`. After the first successful load, the running process serves the active in-memory config snapshot; a successful reload swaps that snapshot atomically.
</Note>

## Runtime model

- One always-on process for routing, control plane, and channel connections.
- Single multiplexed port for:
  - WebSocket control/RPC
  - HTTP APIs (`/v1/models`, `/v1/embeddings`, `/v1/chat/completions`, `/v1/responses`, [`/tools/invoke`](/gateway/tools-invoke-http-api))
  - Plugin HTTP routes, such as optional `/api/v1/admin/rpc`
  - Control UI and hooks
- Default bind mode: `loopback`. Inside a detected container environment the effective default is `auto` (resolves to `0.0.0.0` for port-forwarding), unless Tailscale serve/funnel is active, which always forces `loopback`.
- Auth is required by default. Shared-secret setups use `gateway.auth.token` / `gateway.auth.password` (or `OPENCLAW_GATEWAY_TOKEN` / `OPENCLAW_GATEWAY_PASSWORD`), and non-loopback reverse-proxy setups can use `gateway.auth.mode: "trusted-proxy"`.

Worker startup recovery retries transient SQLite locks during tool recovery,
stale turn-claim cleanup, and workspace-journal pruning, logging each retry.
Workspace recovery must finish
before worker placements start. If the lock persists through five attempts,
startup stops with guidance to run `openclaw doctor` or
`openclaw gateway status --deep`; it does not bypass workspace rollback safety.

### Module compile cache

The packaged Gateway main thread normally runs without Node's on-disk module
compile cache. Node flushes cached bytecode synchronously, which can stall the
event loop during startup or shutdown. This default trades main-thread cache
reuse for responsive lifecycle handling. Gateway workers and child processes
retain the cache and flush startup and newly loaded database operation modules
on their own threads.

Worker cache entries live outside the release directory, under the operating
system's temporary directory by default, namespaced by package version and build
identity. Keep `NODE_COMPILE_CACHE` unset for a launcher-managed Gateway service;
see the [update recovery steps](/install/updating#startup-tuning-blocks-updates)
if earlier tuning added it. `NODE_DISABLE_COMPILE_CACHE=1` disables caching for
the Gateway and its workers. An unavailable cache produces a diagnostic and
startup continues.

Outside the launcher, an inherited active cache can require a startup respawn to
leave the main thread uncached; platforms with `execve` preserve the serving PID.
A launcher-connected process instead keeps its inherited cache to preserve the
private readiness channel. Node's permission model also retains an already-active
caller cache when it may forbid replacement. Packaged one-shot CLI commands can
opt in to a persistent cache through a command-scoped `NODE_COMPILE_CACHE`;
explicit release prewarming still populates worker caches. See
[compile-cache environment policy](/help/environment#temporary-compile-cache).

Deployment systems can
warm a candidate's worker caches before cutover by booting and cleanly stopping it with isolated
state, a loopback port, the runtime user, and the same cache root. Warm it at its
final release path: moving the release after warming can prevent Node from
reusing its entries. Recent build caches coexist, including the serving release
and a prepared candidate. Detached cleanup targets 512 MiB and 4,096 files across
the combined cache, expires bytecode older than seven days, and continues after
short commands exit. Large backlogs are pruned over bounded passes; see the
[maintenance policy](/help/environment#temporary-compile-cache).

## OpenAI-compatible endpoints

OpenClaw supports these widely used API endpoints:

- `GET /v1/models`
- `GET /v1/models/{id}`
- `POST /v1/embeddings`
- `POST /v1/chat/completions`
- `POST /v1/responses`

Why this set matters:

- Most Open WebUI, LobeChat, and LibreChat integrations check `/v1/models` first.
- Many RAG and memory pipelines expect `/v1/embeddings`.
- Agent-native clients increasingly prefer `/v1/responses`.

`/v1/models` is agent-first: it returns `openclaw`, `openclaw/default`, and `openclaw/<agentId>` for every configured agent. `openclaw/default` is the stable alias that always maps to the configured default agent. Send `x-openclaw-model` when you want a backend provider/model override; otherwise the selected agent's normal model and embedding setup stays in control.

All of these run on the main Gateway port and use the same trusted operator auth boundary as the rest of the Gateway HTTP API.

Admin HTTP RPC (`POST /api/v1/admin/rpc`) is a separate, default-off plugin route for host tooling that cannot use WebSocket RPC. See [Admin HTTP RPC](/plugins/admin-http-rpc).

### Port and bind precedence

| Setting      | Resolution order                                                                      |
| ------------ | ------------------------------------------------------------------------------------- |
| Gateway port | `--port` → `OPENCLAW_GATEWAY_PORT` → `gateway.port` → named-profile default → `18789` |
| Bind mode    | CLI/override → `gateway.bind` → `loopback` (or `auto` in containers)                  |

The named-profile default is `19001` for `dev` and a port derived from the profile name for other named profiles (`--profile <name>` or `OPENCLAW_PROFILE`). When `--profile dev` selects the profile and `OPENCLAW_GATEWAY_PORT` is unset, the CLI sets `OPENCLAW_GATEWAY_PORT=19001`, so `19001` takes precedence over `gateway.port`.

Installed gateway services record the resolved `--port` in supervisor metadata. After changing `gateway.port`, run `openclaw doctor --fix` or `openclaw gateway install --force` so launchd/systemd/schtasks starts the process on the new port.

Gateway startup uses the same effective port and bind when it seeds local Control UI origins for non-loopback binds. For example, `--bind lan --port 3000` seeds `http://localhost:3000` and `http://127.0.0.1:3000` before runtime validation runs. Add any remote browser origins, such as HTTPS proxy URLs, to `gateway.controlUi.allowedOrigins` explicitly.

### Hot reload modes

| `gateway.reload.mode` | Behavior                                   |
| --------------------- | ------------------------------------------ |
| `off`                 | No config reload                           |
| `hybrid` (default)    | Hot-apply when safe, restart when required |

The earlier `hot` and `restart` modes were retired in `v2026.7.2-beta.4`, stable from `v2026.8.1`. [`openclaw doctor --fix`](/cli/doctor) maps both to `hybrid`.

## Operator command set

```bash
openclaw gateway status
openclaw gateway status --deep   # adds a system-level service scan
openclaw gateway status --json
openclaw gateway install
openclaw gateway restart
openclaw gateway stop
openclaw secrets reload
openclaw logs --follow
openclaw doctor
```

`gateway status --deep` is for extra service discovery (LaunchDaemons/systemd system units/schtasks), not a deeper RPC health check.

## Multiple gateways (same host)

Most installs should run one gateway per machine. A single gateway can host multiple agents and channels. You only need multiple gateways when you intentionally want isolation or a rescue bot.

Useful checks:

```bash
openclaw gateway status --deep
openclaw gateway probe
```

What to expect:

- `gateway status --deep` can report `Other gateway-like services detected (best effort)` and print cleanup hints when stale launchd/systemd/schtasks installs are still around.
- `gateway probe` can warn about `multiple reachable gateway identities` when distinct gateways answer, or when OpenClaw cannot prove reachable targets are the same gateway. An SSH tunnel, proxy URL, or configured remote URL to the same gateway is one gateway with multiple transports, even when transport ports differ.
- If that is intentional, isolate ports, config/state, and workspace roots per gateway.

Checklist per instance:

- Unique `gateway.port`, with base ports at least 120 apart to avoid derived-port overlap
- Unique `OPENCLAW_CONFIG_PATH`
- Unique `OPENCLAW_STATE_DIR`
- Unique `agents.defaults.workspace`

Example:

```bash
OPENCLAW_CONFIG_PATH=~/.openclaw/a.json OPENCLAW_STATE_DIR=~/.openclaw-a openclaw gateway --port 19001
OPENCLAW_CONFIG_PATH=~/.openclaw/b.json OPENCLAW_STATE_DIR=~/.openclaw-b openclaw gateway --port 19121
```

Detailed setup: [/gateway/multiple-gateways](/gateway/multiple-gateways).

## Remote access

Preferred: Tailscale/VPN.
Fallback: SSH tunnel.

```bash
ssh -N -L 18789:127.0.0.1:18789 user@gateway-host
```

Then connect clients locally to `ws://127.0.0.1:18789`.

<Warning>
SSH tunnels do not bypass gateway auth. For shared-secret auth, clients still
must send `token`/`password` even over the tunnel. For identity-bearing modes,
the request still has to satisfy that auth path.
</Warning>

See: [Remote Gateway](/gateway/remote), [Authentication](/gateway/authentication), [Tailscale](/gateway/tailscale).

## Supervision and service lifecycle

Native service-control commands receive only the operating-system environment
needed for executable lookup, account identity, locale, and service-manager
routing. They do not inherit application credentials or arbitrary shell
variables. The Gateway payload and its installed service definition retain
their separately configured environments.

Use supervised runs for production-like reliability.

<Tabs>
  <Tab title="macOS (launchd)">

```bash
openclaw gateway install
openclaw gateway status
openclaw gateway restart
openclaw gateway stop
```

Use `openclaw gateway restart` for restarts. Do not chain `openclaw gateway stop` and `openclaw gateway start` as a restart substitute.

On macOS, `gateway stop` uses `launchctl bootout` and verifies that the LaunchAgent is unloaded and its process has exited before reporting success. This removes the LaunchAgent from the current boot session without persisting a disable, so KeepAlive auto-recovery still works after unexpected crashes and `gateway start` re-enables cleanly. To also persistently suppress auto-respawn across reboots, pass `--disable`: `openclaw gateway stop --disable`.

If shutdown cannot be verified, the command fails with the exact `launchctl bootout gui/<uid>/<label>` command to run from an external terminal in the service owner's logged-in macOS session. A free Gateway port alone does not prove that the service is stopped.

LaunchAgent labels are `ai.openclaw.gateway` (default) or `ai.openclaw.<profile>` (named profile). `openclaw doctor` audits and repairs service config drift.

On macOS, service restarts preserve multiline environment values, including PEM keys, embedded quotes, and trailing newlines. If an older restart already truncated a value in the generated service environment, another restart cannot reconstruct it. Restore the complete value in its authored configuration or environment and reinstall with `openclaw gateway install --force`.

### Existing system LaunchDaemons

OpenClaw installs and manages a per-user LaunchAgent. It does not install or manage system LaunchDaemons. If a custom LaunchDaemon already uses the same gateway label, OpenClaw refuses to write, start, restart, or repair a user LaunchAgent because two `KeepAlive` managers can repeatedly restart the same gateway.

The ownership check reads `launchctl print system/<label>` and also checks installed plists under `/Library/LaunchDaemons`. It rejects the operation when system ownership cannot be verified, and `--force` does not bypass it. `openclaw gateway status` reports a loaded same-label system job; add `--deep` to scan installed system service files.

The runtime and standalone updater parse captured plist bytes with the native parser. If endpoint protection denies pathname parsing during a detached restart, its ownership scan tries a bounded read and parses the captured bytes instead. Actual permission-denied reads are skipped, while malformed data and other read failures still block activation. Loaded same-label jobs remain blocked; an unloaded same-label plist hidden by read denial cannot be detected. The detached restart fallback uses macOS's `/usr/bin/perl`; if that reader is unavailable, the scan still refuses unverifiable activation. This does not change endpoint-protection policy or suppress its alerts.

Choose one lifecycle owner before retrying:

- To keep the custom system LaunchDaemon, remove any competing user LaunchAgent and set `OPENCLAW_SERVICE_REPAIR_POLICY=external` when running Doctor so it remains diagnostic-only for service lifecycle.
- To return to the supported user LaunchAgent, unload the system job with `sudo launchctl bootout system/<label>`, remove or relocate its actual plist, sign in to the macOS desktop as the target user, then run `openclaw gateway install`.

For the default profile, `<label>` is `ai.openclaw.gateway`. Named profiles use `ai.openclaw.<profile>`.

  </Tab>

  <Tab title="Linux (systemd user)">

```bash
openclaw gateway install
systemctl --user enable --now openclaw-gateway[-<profile>].service
openclaw gateway status
```

For persistence after logout, enable lingering:

```bash
sudo loginctl enable-linger $(whoami)
```

On a headless server without a desktop session, also make sure `XDG_RUNTIME_DIR` is set (`export XDG_RUNTIME_DIR=/run/user/$(id -u)`) before retrying `systemctl --user` commands.

Service inspection preserves an explicit `DBUS_SESSION_BUS_ADDRESS` that reaches
the user manager. Otherwise it tries `$XDG_RUNTIME_DIR/bus`, then the private
manager socket for inspection. Install, status, and update admission reuse the
selected route; `gateway status --deep` shows it. Update admission rechecks routes
that timed out during earlier discovery. A socket's existence alone does
not replace a working custom bus. If no route reaches the manager, check
`XDG_RUNTIME_DIR`, log in once
or enable lingering, and verify `systemctl --user status`. On Debian/Ubuntu,
`dbus-user-session` provides the user bus; start it with
`systemctl --user start dbus.socket` if needed. An absent unit is safe to install;
an unreadable existing definition must be repaired by its owner first.

Manual user-unit example when you need a custom install path:

```ini
[Unit]
Description=OpenClaw Gateway
After=network-online.target
Wants=network-online.target
StartLimitBurst=10
StartLimitIntervalSec=300

[Service]
ExecStart=/usr/local/bin/openclaw gateway --port 18789
Restart=always
RestartSec=5
RestartPreventExitStatus=78
TimeoutStopSec=330
TimeoutStartSec=30
SuccessExitStatus=0 143
OOMPolicy=continue
KillMode=mixed

[Install]
WantedBy=default.target
```

`TimeoutStopSec=330` is the generated unit's outer stop allowance. A committed stop marks running root sessions and aborts work promptly, then bounds persistence and cleanup. The Gateway caps cleanup to the installed unit's effective stop timeout; see [Systemd stop deadlines](/gateway/restart-recovery#systemd-stop-deadlines). To inspect the current managed unit body, run `systemctl --user cat openclaw-gateway.service` (or `systemctl --user cat openclaw-gateway-<profile>.service` for a named profile).

  </Tab>

  <Tab title="Windows (native)">

```powershell
openclaw gateway install
openclaw gateway status --json
openclaw gateway restart
openclaw gateway stop
```

Native Windows managed startup uses a Scheduled Task named `OpenClaw Gateway`
(or `OpenClaw Gateway (<profile>)` for named profiles). If Scheduled Task
creation is denied, OpenClaw falls back to a per-user Startup-folder launcher
that points at `gateway.cmd` inside the state directory. New installs use a hidden VBS launcher.
Reinstalling an older generated CMD login item keeps that file, so the Gateway
can still start at sign-in when Windows Script Host is disabled. If a CMD and VBS already exist for the same Gateway
in Startup, reinstall leaves both files in place, including operator edits.

  </Tab>

  <Tab title="Linux (system service)">

Use a system unit for multi-user/always-on hosts.

Start with the user-unit example, install it under
`/etc/systemd/system/openclaw-gateway[-<profile>].service`, adjust
`ExecStart=` if your `openclaw` binary lives elsewhere, and add `User=` to
its `[Service]` section:

```ini
[Service]
User=<user>
```

Replace `<user>` with the non-root account that owns the OpenClaw state and
configuration. A system unit without `User=` runs as root. Running the Gateway
and its agent commands as root is unsafe and unsupported for this setup.

When `Group=` is omitted, systemd uses the selected account's primary group.
By default, `User=` also supplies that account's `HOME`, which OpenClaw uses
for normal state and configuration lookup. For intentional custom locations,
set `OPENCLAW_STATE_DIR` and `OPENCLAW_CONFIG_PATH` in the unit environment.
Do not copy configuration into root's home as a workaround. On a single-user
host, the user unit above with `loginctl enable-linger` is the supported way
to keep the Gateway running without a login session.

Do not also let `openclaw doctor --fix` install a user-level gateway service for the same profile/port. Doctor refuses that automatic install when it finds a system-level OpenClaw gateway service; use `OPENCLAW_SERVICE_REPAIR_POLICY=external` when the system unit owns the lifecycle.

`openclaw gateway status --deep` inspects the installed system unit and reports
`systemd system`. Run Doctor from the non-root `User=` account with the same state
and config paths. For offline repair, stop the unit through its system service
owner first, run `openclaw doctor --fix`, then start the unit through that owner.
Doctor can verify a stopped system unit without rewriting its definition or
creating a competing user service. An unavailable manager or an unverified
service account still blocks maintenance.

After writing the unit, reload systemd and enable it:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now openclaw-gateway[-<profile>].service
```

  </Tab>
</Tabs>

Invalid configuration errors exit with code `78`. Direct-Gateway Linux systemd units use `RestartPreventExitStatus=78` to stop relaunching until the config is fixed. For launcher-managed installs outside a trial, exit `78` restarts the child with crash backoff (1, 2, 5, 10, then 30 seconds indefinitely). launchd and Windows Task Scheduler do not have an equivalent per-exit-code stop rule, so the Gateway also persists rapid unclean boot history and suppresses channel/provider account auto-start after repeated startup failures. In that safe mode the control plane still starts for inspection and repair, config hot reloads and `secrets.reload` refuse automatic channel restarts, and an explicit operator `channels.start` request can override the suppression. Step-by-step recovery lives in [Restart recovery](/gateway/restart-recovery#safety-valves-and-observability).

When a systemd service starts on state that needs migration while another OpenClaw process holds that state, the Gateway waits for it and then exits with code `1`, not `78`, so systemd retries instead of leaving the service down.

## Dev profile quick path

```bash
openclaw --dev setup
openclaw --dev gateway --allow-unconfigured
openclaw --dev status
```

Defaults include isolated state/config and base gateway port `19001`.

## Protocol quick reference (operator view)

- First client frame must be `connect`.
- Gateway returns a `hello-ok` frame with a `snapshot` (`presence`, `health`, `stateVersion`, `uptimeMs`) plus `policy` limits (`maxPayload`, `maxBufferedBytes`, `tickIntervalMs`).
- `hello-ok.features.methods` / `events` are a conservative discovery list, not
  a generated dump of every callable helper route.
- Requests: `req(method, params)` → `res(ok/payload|error)`.
- Common events include `connect.challenge`, `agent`, `chat`,
  `session.message`, `session.operation`, `session.tool`, opt-in
  `session.approval`, `sessions.changed`, `presence`, `tick`, `health`,
  `heartbeat`, pairing/approval lifecycle events, and `shutdown`.

Agent runs are two-stage:

1. Immediate accepted ack (`status:"accepted"`)
2. Final completion response (`status:"ok"|"error"`), with streamed `agent` events in between.

See full protocol docs: [Gateway Protocol](/gateway/protocol).

## Operational checks

### Liveness

- Open WS and send `connect`.
- Expect `hello-ok` response with snapshot.

### Readiness

```bash
openclaw gateway status
openclaw channels status --probe
openclaw health
```

### Gap recovery

Events are not replayed. On sequence gaps, refresh state (`health`, `system-presence`) before continuing.

## Common failure signatures

| Signature                                                      | Likely issue                                                                  |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `refusing to bind gateway ... without auth`                    | Non-loopback bind without a valid gateway auth path                           |
| `another gateway instance is already listening` / `EADDRINUSE` | Port conflict                                                                 |
| `Gateway start blocked: set gateway.mode=local`                | Config set to remote mode, or `gateway.mode` is missing from a damaged config |
| `unauthorized` during connect                                  | Auth mismatch between client and gateway                                      |

For full diagnosis ladders, use [Gateway Troubleshooting](/gateway/troubleshooting).

## Safety guarantees

- Gateway protocol clients fail fast when Gateway is unavailable (no implicit direct-channel fallback).
- Invalid/non-connect first frames are rejected and closed.
- Graceful shutdown emits `shutdown` event before socket close.

## Related

- [Configuration](/gateway/configuration)
- [Gateway troubleshooting](/gateway/troubleshooting)
- [Background exec and process tool](/gateway/background-process) — the agent-facing exec and process tool, not a Gateway service control
- [Health](/gateway/health)
- [Doctor](/gateway/doctor)
- [Authentication](/gateway/authentication)
- [Remote access](/gateway/remote)
- [Secrets management](/gateway/secrets)
- [CLI backends](/gateway/cli-backends) — running an external CLI agent as a Gateway backend

## Resource profile and worker diagnostics

Use `gateway.resources.profile` to select `auto` (default), `standard`, or `lean`.
Auto selects lean below 8 GiB for cgroup v2 limits, or below 7.5 GiB for host RAM
(so nominal 8 GiB VMs with firmware/kernel reservations select standard), regardless
of CPU count. Lean runs the core SQLite, transcript, state-read and
catalog workers as endpoints of one shared host worker and admits extra workers only within
a memory budget (85% of a container limit, 40% of host RAM without one, or
`gateway.resources.memoryBudgetMiB`), queueing work on existing workers otherwise.
Standard keeps the existing worker layout and behavior.
`openclaw status` reports the running Gateway's decision and live direct-worker
census; `--json` exposes the same facts under `resources`. See
[resource profile configuration](/gateway/config-gateway#gateway.resources.profile)
for limit detection, overrides and diagnostic coverage.
