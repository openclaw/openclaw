---
summary: "Check a running Gateway, export diagnostics, call RPC methods, and suspend or resume it"
read_when:
  - Checking whether a Gateway is healthy, ready, or reachable
  - Exporting Gateway diagnostics or a support bundle
  - Calling a Gateway RPC method or suspending a Gateway
title: "Query a running Gateway"
sidebarTitle: "Query"
---

Check, inspect, and call a running Gateway. Part of the
[`openclaw gateway`](/cli/gateway) reference.

## Query a running Gateway

| To                                        | Run                                                            |
| ----------------------------------------- | -------------------------------------------------------------- |
| Check the service and the connection      | [`gateway status`](#gateway-status)                            |
| Find out why you cannot connect           | [`gateway probe`](#gateway-probe)                              |
| Check health                              | [`gateway health`](#gateway-health)                            |
| See usage and cost                        | [`gateway usage-cost`](#gateway-usage-cost)                    |
| Look at recent errors and memory pressure | [`gateway stability`](#gateway-stability)                      |
| Collect files for a bug report            | [`gateway diagnostics export`](#gateway-diagnostics-export)    |
| Call any RPC method                       | [`gateway call`](/cli/gateway/query#gateway-call-%3Cmethod%3E) |
| Pause the Gateway for a host snapshot     | [`gateway suspend`](#gateway-suspend)                          |

<a id="shared-options" />
<a id="output-modes" />

`health`, `usage-cost`, `stability`, `call`, `suspend`, and `resume` share these
options:

| Flag                    | Default | Description                                                                                                                         |
| ----------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `--url <url>`           | config  | Gateway WebSocket URL. Pass `--token` or `--password` with it; config and environment credentials are not used.                     |
| `--port <port>`         | config  | Local loopback Gateway on this port. Overrides `OPENCLAW_GATEWAY_URL` and `OPENCLAW_GATEWAY_PORT`. Cannot be combined with `--url`. |
| `--token <token>`       | config  | Gateway token.                                                                                                                      |
| `--password <password>` | config  | Gateway password.                                                                                                                   |
| `--timeout <ms>`        | `10000` | How long the CLI waits. Overrides [gateway.callTimeoutMs](/gateway/config-gateway#gateway-field-details).                           |
| `--expect-final`        | off     | Wait for the final response of an agent-style call.                                                                                 |
| `--json`                | off     | Print JSON, with no colors or spinner.                                                                                              |

`--no-color` or `NO_COLOR=1` turns off colors in text output.

A connection that times out reports `ETIMEDOUT`. With `--json`, connection
failures have `error.type: "gateway_transport_error"`.

If the CLI cannot read this computer's device identity, it stops before
connecting. Check access to the state directory and run `openclaw doctor --fix`.

### `gateway health`

```bash
openclaw gateway health --port 18789
```

For HTTP checks, `/healthz` reports that the server is running. `/readyz` stays
red until startup plugins, channels, and hooks are ready. Local or authenticated
`/readyz` responses include an `eventLoop` block with delay, utilization, CPU
ratio, and a `degraded` flag.

### `gateway usage-cost`

```bash
openclaw gateway usage-cost
openclaw gateway usage-cost --days 7
openclaw gateway usage-cost --agent work --json
openclaw gateway usage-cost --all-agents
```

| Flag            | Default | Description                                              |
| --------------- | ------- | -------------------------------------------------------- |
| `--days <days>` | `30`    | Number of days to include.                               |
| `--agent <id>`  | none    | One configured agent.                                    |
| `--all-agents`  | off     | Total for all agents. Cannot be combined with `--agent`. |

The command warns when totals may be incomplete. Run it again later for updated
totals. Scripts can check `cacheStatus` in the JSON output.

The Gateway spends at most 15 seconds on the request. `--timeout` only sets how
long the CLI waits, 10 seconds by default, and that time includes connecting. Pass
a value well above 15 seconds, such as `--timeout 60000`, to receive the reply sent
at that deadline:

| Totals at the deadline | Exit code | Text output               | JSON output                                                            |
| ---------------------- | --------- | ------------------------- | ---------------------------------------------------------------------- |
| Complete               | `0`       | The totals.               | The totals. `cacheStatus.status` is `fresh`.                           |
| Possibly incomplete    | `1`       | The totals and the error. | An `UNAVAILABLE` error, with totals in `error.details.partialSummary`. |
| None available         | `1`       | The error.                | An `UNAVAILABLE` error without `partialSummary`.                       |

These totals come from an earlier request for the same query, or from what the
Gateway had already added up when it started waiting for recently changed sessions.
With `--all-agents`, that second kind is returned only when it covers every agent.

In text output, totals go to stdout and the error goes to stderr. If the totals are
incomplete, run the command again later. `openclaw gateway call usage.cost` and other
clients of the method get the same error, but `gateway call` prints the totals only
with `--json`.

Exit code `0` does not mean the totals are complete: a reply sent before the
deadline can also be incomplete. `cacheStatus.status` is `fresh` when the totals
cover all recorded usage, but some of that usage can still have no known price. A
script that needs the full cost should also require `totals.missingCostEntries` to
be `0`.

### `gateway stability`

Show recent diagnostic events from a running Gateway, or read the report it saved
when it crashed.

```bash
openclaw gateway stability
openclaw gateway stability --type payload.large
openclaw gateway stability --bundle latest
openclaw gateway stability --bundle latest --export
```

| Flag                | Default | Description                                                                                          |
| ------------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `--limit <limit>`   | `25`    | Maximum number of events, up to `1000`.                                                              |
| `--type <type>`     | all     | Event type, for example `payload.large` or `diagnostic.memory.pressure`.                             |
| `--since-seq <seq>` | none    | Only events after this sequence number.                                                              |
| `--bundle [path]`   | off     | Read a saved report instead of the running Gateway. With no path, or `latest`, reads the newest one. |
| `--export`          | off     | Write a support zip instead of printing.                                                             |
| `--output <path>`   | auto    | Path for the `--export` zip.                                                                         |

<a id="privacy-and-bundle-behavior" />

Events contain names, counts, sizes, memory readings, and ids for approvals,
channels, and plugins. They do not contain chat text, tool output, request bodies,
credentials, hostnames, or raw session ids. To turn recording off, set
`diagnostics.enabled: false`.

When the Gateway crashes, cannot shut down in time, or cannot restart, it saves a
report to `~/.openclaw/logs/stability/openclaw-stability-*.json`. The report
includes the error and stack with secrets removed. For failed shutdown steps, look
at `evidence.shutdown` in `--bundle latest --json`.

### `gateway diagnostics export`

Write a zip for a bug report. For its contents and privacy rules, see
[Diagnostics Export](/gateway/diagnostics).

```bash
openclaw gateway diagnostics export
openclaw gateway diagnostics export --output openclaw-diagnostics.zip
```

| Flag                                                      | Default         | Description                                                           |
| --------------------------------------------------------- | --------------- | --------------------------------------------------------------------- |
| `--output <path>`                                         | state directory | Zip path. For an existing directory, the file is named automatically. |
| `--log-lines <count>`                                     | `5000`          | Maximum log lines to include.                                         |
| `--log-bytes <bytes>`                                     | `1000000`       | Maximum log bytes to read.                                            |
| `--url <url>`, `--token <token>`, `--password <password>` | config          | Gateway to read health from.                                          |
| `--timeout <ms>`                                          | `3000`          | Time allowed for status and health.                                   |
| `--no-stability-bundle`                                   | off             | Leave out the saved stability report.                                 |
| `--json`                                                  | off             | Print the path, size, and file list as JSON.                          |

Set `timeouts["cli.gateway.diagnostics"]` in `openclaw.json` to change the export timeout. An explicit `--timeout` takes precedence.

### `gateway status`

Show the installed service (launchd, systemd, or Task Scheduler) and check the
connection to the Gateway.

```bash
openclaw gateway status
openclaw gateway status --deep --require-rpc
openclaw gateway status --port 19001
```

| Flag                                       | Default | Description                                                                                                                                |
| ------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `--url <url>`                              | service | Check this WebSocket URL. Cannot be combined with `--port`.                                                                                |
| `--port <port>`                            | service | Check a local Gateway on this port.                                                                                                        |
| `--token <token>`, `--password <password>` | config  | Credentials for the check.                                                                                                                 |
| `--timeout <ms>`                           | `10000` | Limit for each check, not for the whole command. Windows Task Scheduler checks allow 60 seconds unless you set this.                       |
| `--no-probe`                               | off     | Show the service only, with no connection check.                                                                                           |
| `--require-rpc`                            | off     | Also run a read check and exit non-zero if it fails. Waits for a Gateway that is still starting. Cannot be combined with `--no-probe`.     |
| `--deep`                                   | off     | Also look for other installed Gateway services, plugin version problems, plugin config warnings, and recent crashes.                       |
| `--runtime-intent-only`                    | off     | Print only the configured service runtime, as JSON. Works when the Gateway or PostgreSQL is down. Cannot be combined with `--require-rpc`. |
| `--json`                                   | off     | Print JSON.                                                                                                                                |

<a id="status-semantics" />

What the result means:

- Exit code `0` means the command finished, not that the Gateway is healthy. In
  scripts and after repairs, use `gateway status --deep --require-rpc`. It exits
  non-zero when the read check fails.
- The default check proves that the Gateway accepts a connection and shows what
  your credentials allow. It does not prove that channels and plugins work.
- Status never starts, restarts, or changes the Gateway, and it never creates a
  device pairing.
- The local check always uses loopback. To check another address, use `--url` with
  explicit credentials.
- It still works when the config is missing or invalid, and prints how to fix it.
- `rpc.authWarning` in JSON means that a SecretRef for the credentials could not
  be resolved. Pass `--token` or `--password`, or fix the secret source.
- Text output shows the log file and the config paths of the CLI and the service.
  If they differ, you are looking at another profile or state directory.
- A missing service is not an error when the Gateway uses a non-default state
  directory.
- `gateway.version` in JSON is the version of the running Gateway.
- `Gateway heap:` (`service.gatewayHeap` in JSON) shows the configured heap limit
  and the recommended one, not current memory use.

With `--deep`, plugin version problems come with the commands to fix them. If npm
cannot confirm a version, retry later and leave the Gateway running. When more
than one Gateway service is found, status suggests what to remove. Most computers
need only one.

<a id="linux-systemd-auth-drift-checks" />

On Linux, `Systemd reload: pending` means that the unit or a drop-in changed on
disk. Run `systemctl --user daemon-reload`, or `sudo systemctl daemon-reload` for a
system service.

Status compares the service token with your config, and reads `Environment=` and
`EnvironmentFile=` entries. Put one unquoted absolute path in each
`EnvironmentFile=` line.

### `gateway probe`

Use this command when you cannot connect. It checks localhost, your configured
remote Gateway, and the `--url` target if you pass one.

```bash
openclaw gateway probe
openclaw gateway probe --json
openclaw gateway probe --port 18789
```

| Flag                                       | Default | Description                                                                               |
| ------------------------------------------ | ------- | ----------------------------------------------------------------------------------------- |
| `--url <url>`                              | none    | Also check this URL.                                                                      |
| `--port <port>`                            | config  | Loopback port and SSH tunnel remote port. Without `--url`, checks only the local Gateway. |
| `--token <token>`, `--password <password>` | config  | Credentials for all checks.                                                               |
| `--timeout <ms>`                           | `3000`  | Limit for all checks together.                                                            |
| `--ssh <target>`                           | none    | Connect through SSH: `user@host` or `user@host:port` (default port `22`).                 |
| `--ssh-identity <path>`                    | none    | SSH identity file.                                                                        |
| `--ssh-auto`                               | off     | Use the first discovered Gateway host as the SSH target.                                  |
| `--json`                                   | off     | Print JSON.                                                                               |

Set `timeouts["cli.gateway.probe"]` in `openclaw.json` to change the overall probe timeout. If unset, the probe uses `timeouts["commands.gateway-status.command"]` or, if neither is set, 3000 ms. An explicit `--timeout` takes precedence.

<a id="interpretation" />

- `Reachable: yes` means at least one target accepted a connection.
- `Capability` shows what your credentials allow: `read-only`, `write-capable`,
  `admin-capable`, `pairing-pending`, or `connect-only`.
- **Degraded** means the connection worked but a read check failed, timed out, or
  lacked the `operator.read` scope.
- The exit code is non-zero only when no target is reachable.

<a id="json-output" />

| JSON field                               | Meaning                                                                                                                     |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `ok`                                     | At least one target is reachable.                                                                                           |
| `degraded`                               | At least one target connected but did not complete the read checks.                                                         |
| `capability`                             | Best result: `read_only`, `write_capable`, `admin_capable`, `pairing_pending`, `connected_no_operator_scope`, or `unknown`. |
| `primaryTargetId`                        | Preferred target, in this order: explicit URL, SSH tunnel, configured remote, local loopback.                               |
| `warnings[]`                             | `code`, `message`, and optional `targetIds`.                                                                                |
| `network`                                | Suggested loopback and tailnet URLs.                                                                                        |
| `discovery.timeoutMs`, `discovery.count` | Discovery time limit and number of results.                                                                                 |
| `targets[].connect`                      | `ok` (connected), `rpcOk` (read checks passed), `scopeLimited` (missing operator scope).                                    |
| `targets[].auth`                         | `role`, `scopes`, and `capability`.                                                                                         |

<a id="common-warning-codes" />

| Warning code                    | Meaning                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------- |
| `ssh_tunnel_failed`             | The SSH tunnel failed, so targets were checked directly.                                  |
| `multiple_gateways`             | Different gateways answered, or the command could not tell whether they are the same one. |
| `auth_secretref_unresolved`     | A SecretRef for a failed target could not be resolved.                                    |
| `probe_scope_limited`           | Connected, but `operator.read` is missing.                                                |
| `local_tls_runtime_unavailable` | Local TLS is on, but the certificate fingerprint could not be loaded.                     |

#### Remote over SSH (Mac app parity)

To reach a remote Gateway that listens only on loopback, connect through SSH, like
the macOS app's "Remote over SSH" mode:

```bash
openclaw gateway probe --ssh user@gateway-host
```

You can save defaults in `gateway.remote.sshTarget` and
`gateway.remote.sshIdentity`.

OpenClaw uses only the SSH client that comes with the operating system. On
Windows, install the **OpenSSH Client** optional feature.

If the SSH target matches a configured `wss://` route, its saved certificate
fingerprint is still enforced.

### `gateway call <method>`

Call any Gateway RPC method.

```bash
openclaw gateway call status
openclaw gateway call health --port 18999
openclaw gateway call logs.tail --params '{"limit": 200}'
```

Takes the [shared options](#shared-options) and:

| Flag                 | Default | Description                                                                                    |
| -------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `--params <json>`    | `{}`    | Method parameters as a JSON object. Unknown fields are rejected.                               |
| `--admin`            | off     | Request the `operator.admin` scope. The Gateway must approve it.                               |
| `--expect-url <url>` | none    | Fail if the call would go to a different URL. Use `gateway.url` from `openclaw status --json`. |

By default the CLI requests only the scopes the method needs.
After connecting, `gateway call` waits 10 seconds for a response. A longer handshake timeout does not extend that wait. `openclaw.setup.detect` defaults to 40 seconds instead, adjustable with `timeouts["cli.gateway.setup-detect"]`. `gateway.callTimeoutMs` overrides those defaults, and `--timeout` takes precedence over both.

To send a message to a session:

```bash
openclaw gateway call sessions.send --params '{"key":"<session-key>","message":"Status update"}' --timeout 10000
```

A `started` response means that the Gateway accepted the message. The reply may
come later. `timeoutMs` inside the JSON for `sessions.send` and `chat.send` limits
how long the agent may run; `--timeout` limits how long the CLI waits.

Subagent shells cannot call `sessions.send`, `sessions.steer`, or `chat.send` from
the CLI. Agents use the
[`sessions_send` tool](/concepts/session-tool#sending-cross-session-messages)
instead. See [Sub-agent tool policy](/tools/subagents/tool-policy).

To add a repository to the Control UI's Place picker, see
[Register an existing repository](/web/control-ui/sessions-and-sidebar#register-an-existing-repository).

### `gateway suspend`

Pause an idle Gateway before you freeze or snapshot its host.

```bash
openclaw gateway suspend
openclaw gateway suspend --request-id snapshot-2026-08-11 --wait 30
```

Takes the [shared options](#shared-options) and:

| Flag                | Default | Description                                                    |
| ------------------- | ------- | -------------------------------------------------------------- |
| `--wait <seconds>`  | none    | Keep trying for this long while work finishes. `0` tries once. |
| `--request-id <id>` | auto    | Request id. Reuse it when you retry the same request.          |

The output includes the suspension ID, when it expires, and the resume command. If
you used `--url`, pass the same URL and credentials to resume.

If work is still active, the command exits nonzero and lists what is blocking it,
with run IDs and session keys. Stopping the command with Ctrl+C does not undo a
suspension that already succeeded; it prints the ID so that you can resume.

### `gateway resume <suspensionId>`

Resume the Gateway after the snapshot, or when you cancel it. Takes the
[shared options](#shared-options).

```bash
openclaw gateway resume <suspensionId>
```

Resuming an expired or already resumed suspension succeeds and does nothing. A
different suspension ID is rejected. You cannot resume a Gateway that has started
to shut down.

## Related

- [`openclaw gateway`](/cli/gateway)
- [`openclaw health`](/cli/health)
- [Gateway health](/gateway/health)
- [Gateway troubleshooting](/gateway/troubleshooting)
