---
summary: "CLI reference for `openclaw node` (headless node host)"
read_when:
  - Running the headless node host
  - Pairing a non-macOS node for system.run
title: "Node"
---

# `openclaw node`

Run a **headless node host** so that agents can run commands on this machine. The node connects to
the Gateway WebSocket and offers `system.run` and `system.which` by default.

Use it for remote Linux and Windows machines such as build servers, lab machines, and NAS boxes.
[Exec approvals](/tools/exec-approvals) on the node control what can run.

On macOS, the menu bar app already includes a node host. Use `openclaw node run` on a Mac only when
you want a node without the app. Running both creates two nodes for one machine.

A node can also publish plugin tools, and tools from MCP servers in `nodeHost.mcp.servers`, to agents. See
[Node-hosted MCP servers](/nodes/mcp-and-skills#node-hosted-mcp-servers). To turn this off, set
`gateway.nodes.pluginTools.enabled: false` on the Gateway.

## Browser proxy (zero-config)

A node lets agents automate its browser unless `browser.enabled` is `false` on the node.

| Key on the node                       | Effect                                                                                         |
| ------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `nodeHost.browserProxy.enabled`       | Set to `false` to turn the browser proxy off.                                                  |
| `nodeHost.browserProxy.allowProfiles` | Allow only these browser profiles. This also blocks creating and deleting persistent profiles. |

## Join with OpenClaw ID

The Gateway owner can send you an `openclaw-node://` invitation. You need no account and no Gateway token.

```bash
openclaw node join "openclaw-node://join#<invitation>" --display-name "Build Node"
```

1. Quote the full link. It contains a single-use secret.
2. Compare the **entire code** in the terminal with the code in the owner's approval dialog. It is two groups of four characters, or six digits for a v1 invitation.
3. The owner reviews the requested commands and clicks **Approve**. If the codes differ, deny the request.

<Warning>
Keep the invitation secret. The code comparison does not protect you if an attacker has the link.
If the link leaks, do not approve any request made with it.
</Warning>

After approval, the node runs in the foreground. The invitation cannot be used again: reconnect with
`openclaw node run` or the installed service. To change the commands of an enrolled node, the owner
removes it on the Access page and sends a new link. Do the same if you lose the node's keys.

| Flag                    | Effect                                                                                                                                                                                             |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--service`             | Install and run the node as an OS service after approval.                                                                                                                                          |
| `--display-name <name>` | Node name shown during approval.                                                                                                                                                                   |
| `--commands <ids>`      | Offer only these comma-separated command IDs (repeatable). Omit to keep the saved list.                                                                                                            |
| `--all-commands`        | Forget the saved list and offer the full default set. Cannot be combined with `--commands`.                                                                                                        |
| `--discovery-url <url>` | Discovery API origin. Needed only when the invitation or the node's configuration does not supply one. HTTPS origin only, without credentials, path, query, or fragment. HTTP works for localhost. |

[`openclaw connect <openclaw-node-link>`](/cli/connect#openclaw-id-invitations) does the same thing.
OpenClaw ID invitations do not support `--ephemeral` or `--session-host`.

### Labs: OpenClaw ID tunnel targets

A node enrolled with OpenClaw ID connects through an encrypted tunnel instead of a LAN address,
Tailscale, or SSH. This is a Labs feature.

- After enrollment, `openclaw node run` without `--host` or `--port` uses the tunnel. With those flags it uses a normal WebSocket connection. A failed tunnel never falls back to a direct connection.
- It supports Unix hosts with native-process workers, on Node. Windows, container-isolated workers, and Bun are not supported.
- Do not delete or copy `$OPENCLAW_STATE_DIR/node-openclaw-id/endpoint.key`. A new key needs a new enrollment.
- If the node stops with **“re-join this node”**, or prints how to re-join, ask the owner for a new link.
- If a saved target has no Discovery URL, ask the owner to remove the node, then join again with a new link and `--discovery-url`.

## Run (foreground)

```bash
openclaw node run --host <gateway-host> --port 18789
```

Or paste a short-lived setup link from the Control UI **Devices** page:

```bash
openclaw node run --pair "oc-pair://<setup-code>"
```

[`openclaw connect`](/cli/connect) accepts every kind of link and setup code, and then runs the same node host.

<a id="connection-options" />

These options work with both `node run` and `node install`:

| Flag                                                  | Effect                                                                                                                                                                                  |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--host <host>`                                       | Gateway host (default `127.0.0.1`).                                                                                                                                                     |
| `--port <port>`                                       | Gateway port (default `18789`).                                                                                                                                                         |
| `--context-path <path>`                               | Path appended to the WebSocket URL, for example `/openclaw-gw`.                                                                                                                         |
| `--tls`, `--no-tls`                                   | Force TLS on or off for the Gateway connection.                                                                                                                                         |
| `--tls-fingerprint <sha256>`                          | Expected TLS certificate fingerprint.                                                                                                                                                   |
| `--node-id <id>`                                      | Change the client instance ID. This does not reset pairing.                                                                                                                             |
| `--display-name <name>`                               | Change the node's display name.                                                                                                                                                         |
| `--commands <ids>`                                    | Save an exact list of commands to offer (comma-separated, repeatable). This turns off computer use, skills, plugin tools, MCP servers, and worker hosting. Omit to keep the saved list. |
| `--all-commands`                                      | Forget the saved list and offer the full default set. Cannot be combined with `--commands`.                                                                                             |
| `--share-installed-apps`, `--no-share-installed-apps` | On macOS, share or hide the list of installed apps (`device.apps`).                                                                                                                     |
| `--auth-from-env`                                     | Use Gateway credentials from the environment instead of the saved pairing.                                                                                                              |

These work only with `node run`:

| Flag                             | Effect                                                                                                                                        |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `--pair <code-or-url>`           | Read the endpoint, one-time token, TLS mode, and certificate pin from a setup code or `oc-pair://` URL. Explicit flags win.                   |
| `--pair-if-needed <code-or-url>` | Like `--pair`, but uses the saved pairing when there is one. Use it for a supervised process that restarts. Cannot be combined with `--pair`. |
| `--session-host`                 | Host worker sessions for this process only.                                                                                                   |

## Gateway auth for node host

A setup code is valid for 10 minutes and works once. After pairing, the node reconnects with its own
device credential. Keep the node's state directory, because it holds that credential.

<Warning>
An administrator's setup code approves the device and its first set of commands, including
`system.run`. Local exec approvals default to `full` with `ask: "off"`. Configure
[exec approvals](/tools/exec-approvals) before you use a setup link if that access is too broad.
</Warning>

Commands added later still need `openclaw nodes approve`. `node install` has no `--pair` option: pair
first, then install.

### Which credential the node uses

A paired node reconnecting to the same host, port, TLS mode, and context path always uses its saved
pairing. Environment variables and local Gateway config do not override it.

To use a shared token or password instead, set `OPENCLAW_GATEWAY_TOKEN` or
`OPENCLAW_GATEWAY_PASSWORD` for the target Gateway and pass `--auth-from-env`:

```bash
openclaw node run --auth-from-env
openclaw node install --auth-from-env --force
```

The install command saves these credentials for restarts. Pass the flag again when you reinstall.

Without a saved pairing for the endpoint, the node looks in this order. There are no `--token` or `--password` flags.

1. `OPENCLAW_GATEWAY_TOKEN` or `OPENCLAW_GATEWAY_PASSWORD`. A `.env` file in the working directory cannot set these.
2. `gateway.auth.token` or `gateway.auth.password` in the local config. If this is a SecretRef that cannot be resolved, authentication stops.
3. `gateway.remote.token` or `gateway.remote.password`, only with `gateway.mode: "remote"`.

### Cloudflare Access

Set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` together before you run `openclaw connect`,
`openclaw node run`, or `openclaw node install`. The node saves references to them under
`gateway.cloudflareAccess.clientId` and `gateway.cloudflareAccess.clientSecret`. They require HTTPS/WSS. See
[Gateway deployments that cannot host nodes](/nodes/node-host#gateway-deployments-that-cannot-host-nodes).

### Plaintext connections

A plaintext `ws://` Gateway is accepted on loopback, private IP addresses, `.local`, and Tailnet
`*.ts.net` hosts. For another trusted private DNS name, set `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1` in
the environment. Otherwise use `wss://`, an SSH tunnel, or Tailscale. `openclaw node install` saves
this variable for the service and keeps it on later reinstalls to the same Gateway URL. A node
pointed at a different Gateway must set it again. To remove it, reinstall with it set to an empty
value; in PowerShell or Command Prompt use a single space, as for `OPENCLAW_WRAPPER` below. If you
added it to the node's `node.systemd.env` file yourself, it stays there until you remove it.

## Service (background)

Install the node host as a user service: launchd on macOS, systemd on Linux, or Task Scheduler on Windows.

```bash
openclaw node install --host <gateway-host> --port 18789
```

`node install` accepts the [shared options](#connection-options) and these:

| Flag                                | Effect                                                                                                                                                                          |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--runtime <node\|bun\|standalone>` | Service runtime (default `node`, recommended). Bun must be 1.4.4 or later with a WAL-reset-safe `node:sqlite`. `standalone` is for the [standalone build](/install/standalone). |
| `--runtime-path <path>`             | Use this absolute Node or Bun executable. Quote paths that contain spaces.                                                                                                      |
| `--force`                           | Reinstall if already installed.                                                                                                                                                 |
| `--json`                            | JSON output.                                                                                                                                                                    |

A `--runtime-path` stays in effect across restarts and reinstalls, and fails if the executable is
missing or unsupported. To return to automatic selection, run
`openclaw node install --runtime node --force`.

To start the node through your own executable, set `OPENCLAW_WRAPPER` to its path. It receives
`node run` and the connection arguments, and must pass them to OpenClaw. The service
keeps the wrapper when you reinstall it, including with
`npx -y openclaw@latest node install --force`, and the wrapper takes precedence over `--runtime`
and `--runtime-path`. To stop using it, reinstall with `OPENCLAW_WRAPPER` set to an empty value:
`OPENCLAW_WRAPPER= openclaw node install --force`. In PowerShell, set
`$env:OPENCLAW_WRAPPER = " "` first; in Command Prompt, `set "OPENCLAW_WRAPPER= "`. Remove the
variable afterwards so a later Gateway install in the same window doesn't clear its wrapper too.

If the node service reads its config from a file set with `OPENCLAW_CONFIG_PATH`, set the same path
when you reinstall the node or change its settings. A reinstall or `openclaw connect --service` from
a shell that uses a different config file stops without changing the service and shows the command
to run. The check is skipped for a node that starts through a wrapper, and for a relative path when
the unit doesn't settle its working directory; for those setups, check the path before you
reinstall.

For a config `$include` outside its directory, set `OPENCLAW_INCLUDE_ROOTS` when installing.
The service keeps explicitly saved roots during maintenance and reinstalls for the same state and
config file. Approvals supplied only by `.env` or a service environment file remain controlled by
that file; reinstalling does not copy them into the service. With a custom wrapper or an unresolved
service working directory, keep setting the roots in the invoking shell.

To move the node to another config file, set the variables in the message again in this shell,
such as `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1`. If you use [Cloudflare Access](#cloudflare-access),
set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` before you uninstall. Run
`openclaw node uninstall`, then `openclaw node install` with the new path or without
`OPENCLAW_CONFIG_PATH` for the default config. If the service reads the path from an environment
file such as `node.systemd.env` in the state directory, change it there first.

If an older node service starts through a file that is missing or can't be identified, the
reinstall stops without changing the service. Set `OPENCLAW_WRAPPER` to the wrapper or to an
empty value, then reinstall.

If installation reports a runtime check failure, check the executable and working directory named in
the error. With `runuser`, first change to a directory that the target user can read.

<Note>
On Linux, run `sudo loginctl enable-linger <user>` after you install. Without it, systemd stops the
node when your last SSH session ends.
</Note>

Manage the service:

```bash
openclaw node status
openclaw node start
openclaw node stop
openclaw node restart
openclaw node uninstall
```

All accept `--json`. `start` and `restart` exit nonzero when no node service is installed.

To remove a saved command list, run `openclaw node install --force --all-commands`, or
`openclaw node run --all-commands` in the foreground.

On Linux, if a command reports that the selected service is not a node service, an older Gateway
service uses the same name. Move that Gateway service to its current name first.

The node reconnects by itself after a Gateway restart or network loss. If authentication fails, it
exits nonzero so the service manager can restart it with current credentials. Startup failures print
`[openclaw] Reason:`. Set `OPENCLAW_DEBUG=1` for stack traces.

`node run` exits with `78` when the database is newer than this version supports. Install a compatible
version before you restart it.

## Automatic updates

Packaged `node run` processes and installed services check for updates every hour and when they
reconnect. A node updates only when it is idle, at most once every 12 hours, and keeps its pairing and
settings. The global CLI and a Gateway on the same machine are not changed. To update a connected node
now, use [**Update** in New Session](/install/updating/automatic-updates#update-a-node-now).

To turn this off on the node machine:

```bash
openclaw config set nodeHost.autoUpdate.enabled false
```

`update.checkOnStart: false` and `OPENCLAW_NO_AUTO_UPDATE=1` also turn it off. The Gateway's
`update.auto.enabled` is a separate setting. Source checkouts, native app nodes, private workers, and
the `dev` and `extended-stable` channels do not update automatically. A release that migrates the shared state database
waits for a normal update. See
[Headless node updates](/install/updating/automatic-updates#headless-node-updates).

## Pairing

A new node needs two approvals on the Gateway: one for the device and one for its commands. The two
request IDs are different.

```bash
openclaw devices list
openclaw devices approve <deviceRequestId>

# After the node reconnects by itself:
openclaw nodes pending
openclaw nodes approve <nodeRequestId>
openclaw nodes describe --node <idOrNameOrIp>
```

If the node does not reconnect within about 30 seconds, run `openclaw node restart` or rerun
`openclaw node run`. If the node retries with changed details, its request ID changes, so list again
before you approve.

When a node later offers more commands, the approved ones keep working while the new ones wait.

### Automatic approval

- **SSH check (on by default):** if the Gateway host can log in to the node over SSH without a prompt, it verifies the node's key and approves both steps. To turn it off, set `gateway.nodes.pairing.sshVerify: false`. See [SSH-verified device auto-approval](/gateway/pairing#ssh-verified-device-auto-approval-default).
- **Trusted networks (off by default):** set `gateway.nodes.pairing.autoApproveCidrs`, for example `["192.168.1.0/24"]`, to approve new node devices from those addresses. This does not approve commands, other client types, or changes to an existing device.

### Identity and pairing state

Print the device ID and public key that the Gateway verifies:

```bash
openclaw node identity --json
```

Use `--identity node` or `--identity shareExtension` for those native app identities (default `primary`).

The node's keypair and pairing tokens are in `client/credentials.sqlite` under `$OPENCLAW_STATE_DIR`
(default `~/.openclaw`). Keep this file private. Connection settings are in `state/openclaw.sqlite`.

To revoke and re-pair a node:

1. On the Gateway, run `openclaw nodes remove --node <id|name|ip>`.
2. On the node, run `openclaw node restart`, or stop and rerun `openclaw node run`. If the node reports `AUTH_DEVICE_TOKEN_MISMATCH` and no request appears in `openclaw devices list`, restart it once more.
3. On the Gateway, approve the device and then its commands, as shown above.

Changing `--node-id` does not reset pairing.

### Upgrade from older state files

Older releases kept node state in `node.json`, `identity/device.json`, and
`identity/device-auth.json`. Credentials migrate when the node starts, and pairing is kept. For the
rest, run `openclaw doctor --fix`. If Doctor reports malformed text, back up the file, fix its encoding
to UTF-8, and rerun the command before you start the node.

## Exec approvals

The node enforces its own [exec approvals](/tools/exec-approvals). Manage them from the Gateway:

```bash
openclaw approvals get --node <id|name|ip>
openclaw approvals set --node <id|name|ip> --file <path>
```

An approval covers exactly the command and working directory that were shown. If they change after the
request, the run is rejected. See the [Approvals CLI](/cli/approvals).

## Related

- [CLI reference](/cli)
- [Connect a device](/cli/connect)
- [Nodes](/nodes)
