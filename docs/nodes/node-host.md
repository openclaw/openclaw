---
summary: "Start a headless or service node host, pair it, and use its system commands"
read_when:
  - Running commands on a machine other than the Gateway host
  - Installing the node host as a service or over an SSH tunnel
  - Checking node host identity state or system command behavior
title: "Run a node host"
sidebarTitle: "Node host"
---

## Remote node host (system.run)

Use a **node host** when your Gateway runs on one machine and you want commands to execute on another. The model still talks to the **gateway**; the gateway forwards `exec` calls to the **node host** when `host=node` is selected.

| Role         | Responsibility                                                                           |
| ------------ | ---------------------------------------------------------------------------------------- |
| Gateway host | Receives messages, runs the model, routes tool calls.                                    |
| Node host    | Executes `system.run`/`system.which` on the node machine.                                |
| Approvals    | Enforced on the node host via `~/.openclaw/state/openclaw.sqlite#exec_approvals_config`. |

An approved node run executes the exact command, working directory, and session the approval covered. For interpreter or runtime commands, OpenClaw also binds one concrete local script file and denies the run if that file changes before execution. If it cannot identify exactly one such file, approval-backed execution is denied; use sandboxing, separate hosts, or an explicit trusted allowlist/full workflow for broader interpreter use.

### Gateway deployments that cannot host nodes

A Gateway can remain healthy for browser users while node hosting is unavailable. Run `openclaw doctor` on the Gateway before onboarding nodes, and check these preconditions:

- **Machine authentication:** Tailscale identity headers do not authenticate node-role connections. In `gateway.auth.mode: "trusted-proxy"`, a new node also cannot supply the proxy's user identity headers. To use a shared token, switch to token mode and configure `gateway.auth.token` with a SecretRef; trusted-proxy mode rejects mixed token configuration. A trusted-proxy Gateway can use `gateway.auth.password` only for clean loopback/direct callers. See [trusted-proxy mixed token configuration](/gateway/trusted-proxy-auth#mixed-token-configuration).
- **Node onboarding URL:** With only the default `gateway.bind: "loopback"` and no advertised endpoint, `openclaw devices join-code` reports that the Gateway is only bound to loopback and recommends `gateway.publicOrigin`. For public HTTPS ingress, set it to the proxy's reachable origin. Tailscale Serve, `gateway.remote.url`, bind-derived addresses, and `plugins.entries.device-pair.config.publicUrl` take precedence; `publicOrigin` is the loopback fallback. Remote join URLs require TLS; LAN bind alone does not enable plaintext remote join URLs. Explicit loopback endpoints can produce HTTP join URLs that the joining machine must reach, for example through a local tunnel. Plaintext LAN pairing can use a setup code directly.
- **Node onboarding support:** Join codes and `/j` redemption are core Gateway features and do not require the `device-pair` plugin. See [Join codes](/cli/devices#openclaw-devices-join-code) for the printed `npx -y openclaw connect <url> --service --session-host` command and the command-only alternative.
- **Device session runtime:** Paired-device runners support the embedded OpenClaw runtime and explicitly authorized Codex `remote-exec`; ACPX routes cannot dispatch to a paired device. Codex requires `codex.exec-server.stdio.v1` in `gateway.nodes.commands.allow` plus its normal pairing and invocation approvals. Set runtime policy on provider/model routes, not whole-agent runtime keys. Multi-agent rosters must also set `agents.ownership: "explicit"`. See [Codex paired-device placement](/plugins/codex-harness/placement#run-codex-on-a-paired-device) and [runtime policy](/gateway/config-agents/runtime-and-cli-backends#runtime-policy).
- **Edge routing:** When a reverse proxy or access edge fronts the Gateway, the node must satisfy edge auth on the join request, its main Gateway WebSocket, and the worker WebSocket. Keep WebSocket upgrade enabled for `/__openclaw__/worker`. You can instead exempt `/j/*` and `/__openclaw__/worker` from edge identity auth because both routes enforce their own short-lived credentials. See [worker protocol](/gateway/protocol/handshake#worker-role-and-closed-protocol).

For a Cloudflare Access-fronted Gateway:

1. In Cloudflare Zero Trust, create an Access service token. Copy its Client ID and Client Secret when Cloudflare displays them.
2. Add a **Service Auth** policy that accepts the token on the Access application protecting the Gateway. If `/j/*` and `/__openclaw__/worker` are separate Access applications, add the same policy to both.
3. On the node, provide the conventional environment fallback and connect:

   ```bash
   export CF_ACCESS_CLIENT_ID="<client-id>"
   export CF_ACCESS_CLIENT_SECRET="<client-secret>"
   openclaw connect https://gateway.example/j/<code> --service
   ```

The node connection keys are `gateway.cloudflareAccess.clientId` and `gateway.cloudflareAccess.clientSecret`; both accept SecretInput values. The environment fallback saves them as env SecretRefs, and installed nodes keep the values in the managed service environment file. The credentials are sent only to the configured Gateway origin, not across redirects, and are refused on plaintext `http://` or `ws://` routes.

### Start a node host (foreground)

On the node machine:

```bash
openclaw node run --host <gateway-host> --port 18789 --display-name "Build Node"
```

For one-paste setup, create a **Node host** setup link from the Control UI
Devices page, then run its copyable command on the node machine:

```bash
openclaw node run --pair "oc-pair://<setup-code>"
```

The link is single-use and expires after 10 minutes. It supplies the endpoint,
bootstrap token, TLS mode, and certificate pin when available. Explicit
gateway flags override the corresponding `--pair` values. The link approves the
device and its first declared command surface, including `system.run` and
`system.which` when declared; later expansions still need approval. Gateway
command policy and the node host's [exec approvals](/tools/exec-approvals)
still apply. Local exec approvals default to `full` with `ask: "off"`; configure
them before using the link if that access is too broad. See
[Node pairing](/gateway/pairing#one-paste-node-pairing).

`node run` also accepts `--pair`, `--context-path` (Gateway WS context path), `--tls`, `--tls-fingerprint <sha256>`, and `--node-id` (override the legacy client instance ID; this does not reset pairing). On macOS, pass `--share-installed-apps` to advertise `device.apps`; sharing is off by default. Use `--no-share-installed-apps` to disable a previously saved opt-in.

Pass `--session-host` to enable worker hosting for this foreground process without changing the saved preference. Automatic restarts preserve this choice.

### Remote gateway via SSH tunnel (loopback bind)

If the Gateway binds to loopback (`gateway.bind=loopback`, default in local mode), remote node hosts cannot connect directly. Create an SSH tunnel and point the node host at the local end of the tunnel.

Example (node host -> gateway host):

```bash
# Terminal A (keep running): forward local 18790 -> gateway 127.0.0.1:18789
ssh -N -L 18790:127.0.0.1:18789 user@gateway-host

# Terminal B: export the gateway token and connect through the tunnel
export OPENCLAW_GATEWAY_TOKEN="<gateway-token>"
openclaw node run --host 127.0.0.1 --port 18790 --display-name "Build Node" --auth-from-env
```

Notes:

- Reconnecting to the saved Gateway endpoint uses the paired device token, not ambient credentials from another Gateway.
- `--auth-from-env` explicitly selects `OPENCLAW_GATEWAY_TOKEN` / `OPENCLAW_GATEWAY_PASSWORD`, including when a paired token exists. Use the same flag with `openclaw node install` to persist this choice for a service.
- Without a pairing, normal environment/config auth remains available. See [node-host authentication](/cli/node#gateway-auth-for-node-host) for precedence and SecretRef behavior.

### Restrict the node command surface

Pass `--commands <ids>` to `openclaw node run`, `openclaw node install`, or
`openclaw connect` to advertise only an explicit comma-separated list of exact
command IDs. For example, a [Session Share](/plugins/session-share) node can
publish sessions without exposing execution or other machine capabilities:

```bash
openclaw connect <join-url> --service \
  --commands openclaw.sessions.list.v1,openclaw.sessions.read.v1
```

The flag is repeatable. The allowlist is saved in the node's durable machine
state, including for installed services; omitting it on a later start keeps
the saved list. The node advertises only commands that are both available
and allowlisted, with only their required capabilities. Startup fails if no
requested command is available. The Gateway pairing approval shows exactly
the declared commands; Gateway command policy still applies to invocation.

An explicit allowlist also disables computer use, skill scanning and
publication, plugin-tool publication, MCP servers, and worker hosting. An
allowlist does not enable a disabled plugin or make an unavailable command
available.

Restore the full default surface with `openclaw node run --all-commands` in
the foreground or `openclaw node install --force --all-commands` for an
installed service. When enrolling with `openclaw connect`, add `--all-commands`
and optionally `--service`. This durably removes the saved allowlist and
replaces the service's `--commands` arguments. Do not combine `--all-commands`
with `--commands`.

### Start a node host (service)

```bash
openclaw node install --host <gateway-host> --port 18789 --display-name "Build Node"
openclaw node start
openclaw node restart
```

`node install` also accepts `--context-path`, `--tls`, `--tls-fingerprint`, `--node-id` (legacy client instance ID only), `--share-installed-apps` / `--no-share-installed-apps`, `--runtime <node|bun>` (default: `node`), and `--force` to reinstall. Bun requires version 1.4.3+ with WAL-reset-safe `node:sqlite` and is an explicit opt-in; Node remains recommended. `node status`, `node stop`, and `node uninstall` are also available.

Use `openclaw --profile <name> node install` to run a separate node service for a
named profile. Its service name is `ai.openclaw.node.<name>` on macOS,
`openclaw-node-<name>.service` on Linux, or `OpenClaw Node (<name>)` on Windows.
Use the same `--profile` for status and lifecycle commands. The default profile
keeps its existing service name.

For `npx openclaw node install` or `npx openclaw connect <join-url> --service`,
OpenClaw installs the selected release into `<state-dir>/npm` (respecting
`OPENCLAW_STATE_DIR` and profiles) so the service survives npm cache cleanup.
Installation prints the package version, runtime, service command, and a node
update command:

```bash
npx -y openclaw@latest node install --force
```

Use the same profile and state-directory settings. Replace `latest` with `beta`
or an exact version when needed. This rewrites the service and reuses the saved
pairing; reinstalling the same version repairs missing package files.

If a command reports `Node disconnect cleanup failed`, reconnect the node to
retry cleanup before sending another command.

### Session-host workspace permissions

On Unix, a node started with `--session-host` requires the state directory
(`OPENCLAW_STATE_DIR`, or `~/.openclaw`) and its resolved ancestors to be free of
group- or world-writable directories without sticky protection. A sticky system
temporary directory is fine.

The node log and `environments.list` name the offending directory. Run
`chmod go-w '<reported-path>'` on the node and restart the node host, or move
node state under a private directory. See
[Writable volume ancestors](/nodes/session-hosting#writable-volume-ancestors)
for dedicated storage.

Until you fix it, the node stays connected with its other commands, and
`environments.list` reports `sessionHost: false` with the diagnostic.

### Automatic node updates

Packaged headless nodes check for updates hourly and on every reconnect, in
foreground and service mode. They wait until node work is idle, then restart
with the same identity, pairing, and launch options. A node update does not
replace the global CLI package or a co-located Gateway. Activations are at
least 12 hours apart, and busy work can defer an update.

Set `nodeHost.autoUpdate.enabled: false` on the node to opt out. The shared
`update.checkOnStart: false` and `OPENCLAW_NO_AUTO_UPDATE=1` opt-outs also apply.
Source checkouts, native app nodes, private workers, `dev`, and
`extended-stable` installs do not auto-apply. Releases requiring database
migrations defer to the normal update workflow. See
[Headless node updates](/install/updating/automatic-updates#headless-node-updates)
for the idle-work rules and configuration.

### Pair + name

On the Gateway host, approve the device request:

```bash
openclaw devices list
openclaw devices approve <deviceRequestId>
```

If the node retries with changed auth details, re-run `openclaw devices list` and approve the current `requestId`.

The node keeps reconnecting while approval is pending (backoff capped at 30
seconds). After approval, its next reconnect creates a separate command-surface
request. On the Gateway:

```bash
openclaw nodes pending
openclaw nodes approve <nodeRequestId>
openclaw nodes describe --node <id|name|ip>
```

If a node reports that reconnect is paused, restart it with
`openclaw node restart`, or rerun its foreground `openclaw node run` command.

The device and node request IDs are distinct. An initial unapproved surface has
no effective commands. SSH-verified and bootstrap enrollment can approve the
first surface automatically; trusted-network device approval alone does not.
Later expansions need approval, while previously approved commands that remain
declared and allowed can still run. [Gateway command policy](/nodes/command-policy)
and node-local exec approvals remain separate gates.

Naming options:

- Use `--display-name` with `openclaw node run` or `openclaw node install` to save the name on the node.
- `openclaw nodes rename --node <id|name|ip> --name "Build Node"` (gateway override).

### Headless identity state

The node saves its client instance ID, display name, and Gateway connection
metadata under `nodeHost.config` in its shared-state store. The signed device
keypair and paired role tokens stay in the node's local
`client/credentials.sqlite`. Pairing uses the device ID, so changing `--node-id`
does not reset pairing. See
[Identity and pairing state](/cli/node#identity-and-pairing-state) for the
revoke-and-re-pair flow.

Retired `identity/device.json` and `identity/device-auth.json` files, and
pending device auth or exec approvals from them, are imported by Doctor, not at
startup. Stop the node host and run `openclaw doctor --fix`. A valid stored
identity takes precedence over stale `identity/device.json` data.

## System commands (node host / mac node)

The macOS node and headless node host both expose `system.run.prepare`, `system.run`, `system.which`, and `system.execApprovals.get/set`; the macOS node also exposes `system.notify`.

Examples:

```bash
openclaw nodes notify --node <idOrNameOrIp> --title "Ping" --body "Gateway ready"
openclaw nodes invoke --node <idOrNameOrIp> --command system.which --params '{"bins":["git"]}'
```

Notes:

- `system.run` returns stdout/stderr/exit code in the payload.
- Shell execution goes through the `exec` tool with `host=node`. `nodes invoke` does not expose `system.run` or `system.run.prepare`.
- `system.notify` respects notification permission state on the macOS app; supports `--priority <passive|active|timeSensitive>` and `--delivery <system|overlay|auto>`.
- Unrecognized node `platform` / `deviceFamily` metadata uses a conservative default allowlist that excludes `system.run` and `system.which`. If you intentionally need those commands for an unknown platform, add them explicitly via `gateway.nodes.commands.allow`.
- A `system.run` request supports `cwd`, an `env` map, `timeoutMs`, and `needsScreenRecording` — these are fields of the request payload carried on the exec path (see above), not `nodes invoke` CLI flags.
- For shell wrappers (`bash|sh|zsh ... -c/-lc`), request-scoped `env` values are reduced to an explicit allowlist (`TERM`, `LANG`, `LC_*`, `COLORTERM`, `NO_COLOR`, `FORCE_COLOR`).
- For allow-always decisions in allowlist mode, known dispatch wrappers (`env`, `flock`, `nice`, `nohup`, `stdbuf`, `timeout`) persist inner executable paths instead of wrapper paths. If unwrapping is not safe, no allowlist entry is persisted automatically.
- On Windows node hosts in allowlist mode, shell-wrapper runs via `cmd.exe /c` require approval even when the inner command matches an allowlist entry. `ask: on-miss` prompts; `ask: off` denies without a prompt. Saved approvals still apply unless `ask: always` requires a new decision.
- Node hosts ignore `PATH` overrides in `env` and strip interpreter/shell startup variables (for example `NODE_OPTIONS`, `PYTHONPATH`, `BASH_ENV`, `DYLD_*`, `LD_*`). `tools.exec.pathPrepend` on the Gateway does not reach node hosts; exec results warn when it is set. For extra PATH entries, configure the node host service environment or install tools in standard locations.
- On macOS node mode, `system.run` is gated by exec approvals in the macOS app (Settings → Exec approvals). Ask/allowlist/full behave the same as the headless node host; denied prompts return `SYSTEM_RUN_DENIED`.
- On headless node host, `system.run` is gated by the local SQLite exec approvals row; on macOS specifically, see the exec-host routing env vars under [Headless node host](#headless-node-host-cross-platform) below.

## Headless node host (cross-platform)

OpenClaw can run a **headless node host** (no UI) that connects to the Gateway WebSocket and exposes `system.run` / `system.which`. This is useful on Linux/Windows or for running a minimal node alongside a server.

Start it:

```bash
openclaw node run --host <gateway-host> --port 18789
```

Notes:

- Device pairing and command-surface approval are still required; follow [Pair + name](/nodes/node-host#pair-+-name) through both stages.
- Client instance metadata, signed device identity, and pairing auth use separate state records; see [Headless identity state](#headless-identity-state).
- The node enforces its local [exec approvals](/tools/exec-approvals) using policy from its configured shared-state store.
- On macOS, the headless node host executes `system.run` locally by default. Set `OPENCLAW_NODE_EXEC_HOST=app` to require the companion app exec host, with no local fallback. `OPENCLAW_NODE_EXEC_FALLBACK` does not change current routing.
- Add `--tls` / `--tls-fingerprint` when the Gateway WS uses TLS.

## Mac node mode

- The macOS menubar app connects to the Gateway WS server as a node (so `openclaw nodes …` works against this Mac).
- In remote mode, the app opens an SSH tunnel for the Gateway port and connects to `localhost`.

## Existing-folder sessions

Configure `nodeHost.workerRuns.folders` on the device, not the Gateway. See
[Work in an existing device folder](/nodes/session-hosting#work-in-an-existing-device-folder).
