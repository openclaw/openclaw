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

Use a **node host** to run commands on a machine other than the Gateway. The Gateway still receives messages and runs the model; it forwards `exec` calls to the node when `host=node` is selected. The node enforces its own [exec approvals](/tools/exec-approvals), stored in `~/.openclaw/state/openclaw.sqlite#exec_approvals_config`.

An approval covers one exact command, working directory, and session. For interpreter or runtime commands it also covers one local script file, and the run is denied if that file changes or cannot be identified. For broader interpreter use, choose sandboxing, separate hosts, or an explicit trusted allowlist/full workflow.

### Gateway deployments that cannot host nodes

A Gateway can work for browser users but not for nodes. Run `openclaw doctor` on the Gateway first, and check:

- **Authentication:** Tailscale identity headers do not authenticate nodes, and a new node cannot supply `gateway.auth.mode: "trusted-proxy"` headers. To use a shared token, switch to token mode and set `gateway.auth.token` with a SecretRef. A trusted-proxy Gateway accepts `gateway.auth.password` only from direct loopback callers. See [mixed token configuration](/gateway/trusted-proxy-auth#mixed-token-configuration).
- **Join URL:** with only `gateway.bind: "loopback"`, `openclaw devices join-code` has no address to offer. For public HTTPS ingress, set `gateway.publicOrigin` to the proxy's origin. Tailscale Serve, `gateway.remote.url`, bind-derived addresses, and `plugins.entries.device-pair.config.publicUrl` take precedence over it. Remote join URLs require TLS; for plaintext LAN pairing, use a setup code. See [Join codes](/cli/devices#openclaw-devices-join-code).
- **Session runtime:** paired devices support the embedded OpenClaw runtime and authorized Codex `remote-exec`, not ACPX. Codex also needs `codex.exec-server.stdio.v1` in `gateway.nodes.commands.allow`; multi-agent rosters need `agents.ownership: "explicit"`. See [Codex on a paired device](/plugins/codex-harness/placement#run-codex-on-a-paired-device) and [runtime policy](/gateway/config-agents/runtime-and-cli-backends#runtime-policy).
- **Reverse proxy or access edge:** the node must pass edge auth on the join request, the Gateway WebSocket, and the worker WebSocket. Keep WebSocket upgrade enabled for `/__openclaw__/worker`. You can instead exempt `/j/*` and `/__openclaw__/worker`, which check their own short-lived credentials. See [worker protocol](/gateway/protocol/handshake#worker-role-and-closed-protocol).

For a Gateway behind Cloudflare Access:

1. In Cloudflare Zero Trust, create an Access service token and copy its Client ID and Client Secret.
2. Add a **Service Auth** policy that accepts the token to the Access application protecting the Gateway, and to any separate applications for `/j/*` and `/__openclaw__/worker`.
3. On the node, connect with the credentials:

   ```bash
   export CF_ACCESS_CLIENT_ID="<client-id>"
   export CF_ACCESS_CLIENT_SECRET="<client-secret>"
   openclaw connect https://gateway.example/j/<code> --service
   ```

You can also set `gateway.cloudflareAccess.clientId` and `gateway.cloudflareAccess.clientSecret`; both accept SecretInput values. Installed nodes keep the values in the managed service environment file. They are sent only to the configured Gateway origin, and never over plaintext `http://` or `ws://`.

### Start a node host (foreground)

On the node machine:

```bash
openclaw node run --host <gateway-host> --port 18789 --display-name "Build Node"
```

Or create a **Node host** setup link on the Control UI Devices page and run its command:

```bash
openclaw node run --pair "oc-pair://<setup-code>"
```

The link is single-use and expires after 10 minutes. It approves the device and its first declared commands, including `system.run` and `system.which`; later additions need approval. Local exec approvals default to `full` with `ask: "off"`, so configure them first if that access is too broad. See [Node pairing](/gateway/pairing#one-paste-node-pairing).

| `node run` flag                                        | Purpose                                                                 |
| ------------------------------------------------------ | ----------------------------------------------------------------------- |
| `--context-path`                                       | Gateway WebSocket context path                                          |
| `--tls`, `--tls-fingerprint <sha256>`                  | Use TLS and pin the certificate                                         |
| `--node-id`                                            | Override the legacy client instance ID; does not reset pairing          |
| `--share-installed-apps` / `--no-share-installed-apps` | macOS: advertise `device.apps` (off by default), or undo a saved opt-in |
| `--session-host`                                       | Enable [session hosting](/nodes/session-hosting) for this process only  |

Explicit Gateway flags override the values from `--pair`.

### Remote gateway via SSH tunnel (loopback bind)

If the Gateway binds to loopback (`gateway.bind=loopback`, default in local mode), tunnel to it from the node:

```bash
# Terminal A (keep running): forward local 18790 -> gateway 127.0.0.1:18789
ssh -N -L 18790:127.0.0.1:18789 user@gateway-host

# Terminal B: export the gateway token and connect through the tunnel
export OPENCLAW_GATEWAY_TOKEN="<gateway-token>"
openclaw node run --host 127.0.0.1 --port 18790 --display-name "Build Node" --auth-from-env
```

A paired node reconnects with its device token. `--auth-from-env` makes it use `OPENCLAW_GATEWAY_TOKEN` / `OPENCLAW_GATEWAY_PASSWORD` instead; pass it to `openclaw node install` to keep that choice for a service. See [node-host authentication](/cli/node#gateway-auth-for-node-host).

### Restrict the node command surface

Pass `--commands <ids>` to `openclaw node run`, `openclaw node install`, or `openclaw connect` to advertise only the listed command IDs. For example, a [Session Share](/plugins/session-share) node can publish sessions without allowing execution:

```bash
openclaw connect <join-url> --service \
  --commands openclaw.sessions.list.v1,openclaw.sessions.read.v1
```

The flag is repeatable, and the list is saved: omitting it later keeps the saved list. Startup fails if none of the commands is available. An allowlist also disables computer use, skill scanning and publication, plugin-tool publication, MCP servers, and worker hosting. It does not enable a disabled plugin.

To update such a node with the [**Update** button](/install/updating/automatic-updates#update-a-node-now), include `node.update.v1` in the list. Automatic updates work without it.

To restore all commands, run `openclaw node run --all-commands`, `openclaw node install --force --all-commands`, or `openclaw connect` with `--all-commands`. Do not combine it with `--commands`.

### Start a node host (service)

```bash
openclaw node install --host <gateway-host> --port 18789 --display-name "Build Node"
openclaw node start
openclaw node restart
```

`node install` accepts the flags above except `--session-host`, plus `--runtime <node|bun>` (default: `node`) and `--force` to reinstall. Bun requires version 1.4.4+ with WAL-reset-safe `node:sqlite`; Node remains recommended. `node status`, `node stop`, and `node uninstall` are also available.

`openclaw --profile <name> node install` runs a separate service: `ai.openclaw.node.<name>` on macOS, `openclaw-node-<name>.service` on Linux, or `OpenClaw Node (<name>)` on Windows. Use the same `--profile` for its other commands.

`npx openclaw node install` and `npx openclaw connect <join-url> --service` install the release into `<state-dir>/npm`, so the service survives npm cache cleanup. To update or repair it, use the same profile and state directory (`OPENCLAW_STATE_DIR`):

```bash
npx -y openclaw@latest node install --force
```

Replace `latest` with `beta` or an exact version if needed. Pairing is kept.

If a command reports `Node disconnect cleanup failed`, reconnect the node before sending another command.

### Session-host workspace permissions

On Unix, `--session-host` requires the state directory (`OPENCLAW_STATE_DIR`, or `~/.openclaw`) and its ancestors not to be group- or world-writable, unless sticky. Otherwise the node stays connected, but `environments.list` reports `sessionHost: false` and names the directory. Run `chmod go-w '<reported-path>'` on the node and restart the node host, or move node state under a private directory. For dedicated storage, see [Writable volume ancestors](/nodes/session-hosting#writable-volume-ancestors).

### Automatic node updates

Packaged headless nodes check for updates hourly and on every reconnect. They wait until the node is idle, then restart with the same identity, pairing, and launch options, at most once every 12 hours. This does not update the global CLI package or a Gateway on the same machine.

When a connected device is older than the Gateway or needs an update, select **Update** in its New Session tooltip to start one now. The tooltip shows progress and then the result, including the reason if the update fails. See [Update a node now](/install/updating/automatic-updates#update-a-node-now).

To opt out, set `nodeHost.autoUpdate.enabled: false` on the node; `update.checkOnStart: false` and `OPENCLAW_NO_AUTO_UPDATE=1` also apply. Source checkouts, native app nodes, private workers, `dev`, and `extended-stable` installs do not update themselves, and releases that migrate the shared state database wait for a normal update. Agent databases on the machine do not hold back a node update, unless the node shares sessions from them and the new release cannot read them yet. See [Headless node updates](/install/updating/automatic-updates#headless-node-updates).

### Pair + name

A new node needs two approvals on the Gateway host. First approve the device:

```bash
openclaw devices list
openclaw devices approve <deviceRequestId>
```

If the node retries with changed auth details, list again and approve the current `requestId`. The node then reconnects (within 30 seconds) and requests its command surface, which has a different ID:

```bash
openclaw nodes pending
openclaw nodes approve <nodeRequestId>
openclaw nodes describe --node <id|name|ip>
```

Until this approval, the node has no usable commands. SSH-verified and bootstrap enrollment can approve the first surface automatically; trusted-network device approval alone does not. Later additions need approval, while commands already approved keep working. [Gateway command policy](/nodes/command-policy) and node-local exec approvals still apply.

If a node reports that reconnect is paused, run `openclaw node restart` or rerun `openclaw node run`.

Name a node with `--display-name` on `openclaw node run` or `openclaw node install`, or from the Gateway with `openclaw nodes rename --node <id|name|ip> --name "Build Node"`.

### Headless identity state

The node keeps its connection metadata under `nodeHost.config` in its shared-state store, and its device keypair and tokens in `client/credentials.sqlite`. See [Identity and pairing state](/cli/node#identity-and-pairing-state) to revoke and pair again.

To import retired `identity/device.json` and `identity/device-auth.json` files, stop the node host and run `openclaw doctor --fix`. A valid stored identity wins over `identity/device.json`.

## System commands (node host / mac node)

The macOS node and headless node host expose `system.run.prepare`, `system.run`, `system.which`, and `system.execApprovals.get/set`; the macOS node also exposes `system.notify`.

```bash
openclaw nodes notify --node <idOrNameOrIp> --title "Ping" --body "Gateway ready"
openclaw nodes invoke --node <idOrNameOrIp> --command system.which --params '{"bins":["git"]}'
```

- Run shell commands through the `exec` tool with `host=node`. `nodes invoke` does not expose `system.run` or `system.run.prepare`. `system.run` payloads accept `cwd`, `env`, `timeoutMs`, and `needsScreenRecording`, and return stdout, stderr, and exit code.
- `system.notify` respects the macOS app's notification permission and supports `--priority <passive|active|timeSensitive>` and `--delivery <system|overlay|auto>`.
- Nodes with an unrecognized `platform` / `deviceFamily` cannot use `system.run` or `system.which` unless you add them to `gateway.nodes.commands.allow`.
- For shell wrappers (`bash|sh|zsh ... -c/-lc`), only `TERM`, `LANG`, `LC_*`, `COLORTERM`, `NO_COLOR`, and `FORCE_COLOR` are passed from `env`.
- Node hosts ignore `PATH` in `env` and strip startup variables such as `NODE_OPTIONS`, `PYTHONPATH`, `BASH_ENV`, `DYLD_*`, and `LD_*`. `tools.exec.pathPrepend` does not reach nodes. Set extra `PATH` entries in the node service environment.
- Allow-always decisions save the inner executable of `env`, `flock`, `nice`, `nohup`, `stdbuf`, and `timeout`, or nothing when unwrapping is not safe.
- On Windows in allowlist mode, `cmd.exe /c` wrappers require approval even when the inner command is allowlisted. `ask: on-miss` prompts; `ask: off` denies. Saved approvals apply unless `ask: always`.
- In the macOS app, set exec approvals under Settings → Exec approvals. Denied prompts return `SYSTEM_RUN_DENIED`.

## Headless node host (cross-platform)

The headless node host has no UI and runs on macOS, Linux, and Windows. Start it as a [foreground process](#start-a-node-host-foreground) or [service](#start-a-node-host-service), then [pair it](/nodes/node-host#pair-+-name).

On macOS, it runs `system.run` locally by default. Set `OPENCLAW_NODE_EXEC_HOST=app` to require the companion app instead, with no local fallback. `OPENCLAW_NODE_EXEC_FALLBACK` has no effect.

## Mac node mode

The macOS menu bar app connects to the Gateway as a node, so `openclaw nodes …` works against that Mac. In remote mode, it opens an SSH tunnel for the Gateway port.

## Existing-folder sessions

Configure `nodeHost.workerRuns.folders` on the device, not the Gateway. See [Work in an existing device folder](/nodes/session-hosting#work-in-an-existing-device-folder).
