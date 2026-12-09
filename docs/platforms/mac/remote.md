---
summary: "macOS app flow for controlling a remote OpenClaw Gateway"
read_when:
  - Setting up or debugging remote mac control
  - Signing in to a Gateway from the Mac app or opening it from a website
title: "Remote control"
---

The macOS app can control an OpenClaw Gateway running on another host. It connects directly to trusted Gateway URLs, or through an SSH tunnel when the remote Gateway is loopback-only.

## Connect with your browser

Add a saved Gateway to use its dashboard and native chat with your personal
account. This is separate from the primary Gateway, which owns Mac node
capabilities and Talk Mode.

1. On first launch, choose **Connect to an existing Gateway**. In a configured
   app, open **Connection… → Gateways → Add Gateway**.
2. Enter the Gateway's address, such as `gateway.example.com` or
   `https://gateway.example.com/operator/`. Include the full base path if it has
   one. A hostname defaults to HTTPS.
3. Click **Connect**. For a Gateway protected by Cloudflare Access, finish
   sign-in in your default browser, and check which account it shows. If the
   browser does not appear, choose **Open browser**.
4. Return to OpenClaw. The Gateway's dashboard opens with your account name in
   the sidebar footer. Open more windows from **File → New Gateway Window…**.

Browser sign-in supports Cloudflare Access only. For a shared token or password,
expand **Token or password**. A new device may still need approval on the
Gateway; see
[automatic device approval](/gateway/trusted-proxy-auth#automatic-device-approval).

The session is stored in Keychain. The app renews it before it expires, which may open
your browser. If it does expire, choose **Sign in again**, or **Reconnect** in
**Connection… → Gateways**. Signing in with a different account uses a separate chat
cache and queue; messages queued earlier stay with their original account.

To sign out, choose **Remove** for that Gateway in **Connection… → Gateways**. This
deletes its saved credentials and dashboard browser data. To revoke account access,
use your identity provider.

If you deny a Keychain request, the app stops asking until you choose **Connect** or
**Reconnect**, or restart it.
or **Reconnect**, or restart it.

### Open the Mac app from a website

In the browser dashboard, open **Get the apps** from the account menu and choose
**Open in Mac app**. **Add Gateway** opens with the address filled in; review it
and click **Connect**. Websites can use the same link:

```text
openclaw://gateway/add?url=https%3A%2F%2Fgateway.example.com%2Foperator%2F&name=Research
```

`url` (required) is the percent-encoded HTTPS Gateway base URL, with its port and
base path when needed. `name` is an optional label. The address cannot contain
credentials, a query, or a fragment, and the link does not authorize access.

`openclaw://gateway?host=…` sets up the primary Gateway instead.

## Modes

- **Local (this Mac)**: everything runs on this Mac.
- **Remote over SSH (default)**: the app connects with your SSH identity and a local port-forward.
- **Remote direct (ws/wss)**: the app connects to the Gateway URL (LAN, Tailscale, Tailscale Serve, or a public HTTPS reverse proxy).

## Remote transports

**Direct.** The Gateway sees the Mac's real client IP.

**SSH tunnel.** The Gateway sees the node's IP as `127.0.0.1`.

| `gateway.remote.*` key | Purpose                                                                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `sshTarget`            | The SSH target. Discovery never replaces it. Use a MagicDNS or LAN hostname to follow address changes |
| `url`                  | The tunnel's local end, for example `ws://127.0.0.1:18789`                                            |
| `remotePort`           | The Gateway port on the remote host, when it differs from the local tunnel port                       |
| `sshHostKeyPolicy`     | `"strict"` (default) or `"openssh"`                                                                   |

`gateway.port` controls only a Gateway running on this Mac.

Host keys are checked strictly because Gateway credentials travel through the tunnel. Add the host to your known-hosts file first. Set `"openssh"` only for an SSH alias whose trust policy you accept, after checking matching `Host *` and system configuration. Changing the target resets the policy to `strict`.

Dashboard widgets and MCP Apps also need the remote widget sandbox port (Gateway port plus one), which the app forwards when that port is free on this Mac. A custom remote `mcp.apps.sandboxPort` is not forwarded; set `mcp.apps.sandboxOrigin` on the remote Gateway instead.

You do not need a CLI on this Mac, except for optional [cookie sync](/platforms/macos#sync-cookies-to-a-remote-computer).

## Run a local Gateway alongside a remote primary

In **Connection… → Connection**, with **Remote** selected, turn on **Also run a
Gateway on this Mac**. **This Mac** then appears in the Gateways menu, the
dashboard Gateway picker, and `openclaw-mac gateway list`. It cannot become the
primary from there. The menu bar status, node capabilities, and Talk Mode keep
following the remote Gateway. Pausing stops local hosting.

The local Gateway needs its own port. If `gateway.port` collides with the SSH
tunnel's port, the app changes the local port once and reports it; the remote
connection keeps its ports. If another process uses the port, resolve the conflict
shown.

If you run a Gateway independently with `gateway.mode` set to `local`, choosing
**Remote** in the app leaves that setting in place. The `openclaw` CLI still
uses the local Gateway by default. If the app manages the local Gateway,
choosing **Remote** switches both the app and the CLI to the remote Gateway.

If `gateway.mode` is `remote`, the CLI targets the remote Gateway. To reach the
local Gateway, use its own credentials and the port shown in Connection.
Use `wss://` if local TLS is enabled.

```bash
OPENCLAW_GATEWAY_URL=ws://127.0.0.1:18789 \
OPENCLAW_GATEWAY_TOKEN="<local-gateway-token>" \
openclaw health
```

## Prereqs on the remote host

1. Install the OpenClaw CLI with `npm install -g openclaw@latest --allow-scripts=openclaw` (omit `--allow-scripts=openclaw` on npm 11.15 and earlier).
2. Put `openclaw` on PATH for non-interactive shells (symlink into `/usr/local/bin` or `/opt/homebrew/bin` if needed).
3. For SSH transport: set up key-based SSH auth. Tailscale IPs are recommended off-LAN.

## macOS app setup

Use `openclaw-mac` to inspect or change the running app's connections from
Terminal or over SSH. If it is not on your `PATH`, run
`/Applications/OpenClaw.app/Contents/MacOS/openclaw-mac`.

```bash
openclaw-mac status --json
openclaw-mac primary show
openclaw-mac gateway list
```

Configure the primary Gateway over SSH:

```bash
openclaw-mac primary set \
  --ssh-target user@gateway-host \
  --remote-port 18789 \
  --token-file /path/to/gateway-token
```

Omit `--local-port` to let the app choose a port for the SSH tunnel. If you
specify one, avoid ports reserved by your local Gateway and the port needed
for remote widgets (usually the remote Gateway port plus one).

For a trusted LAN or Tailnet endpoint, replace the SSH and port flags with
`--direct-url ws://192.168.0.202:18789`.

Changing targets clears the previous SSH identity, project root, and CLI path;
pass `--identity /path/to/key` again. `--ssh-host-key-policy openssh` opts into
the alias's trust policy. Use `primary set --local` for a Gateway on this Mac, or
`primary clear` to unconfigure the primary. Saved Gateways are not affected.

### Add and manage saved Gateways

For a Gateway protected by Cloudflare Access:

```bash
openclaw-mac gateway add Research \
  --url https://gateway.example.com/operator/ \
  --browser
```

The command prints `Complete sign-in in your browser…` and waits up to 300
seconds. You can start it over SSH, but the browser opens on the Mac.

For a shared token or password, replace `--browser` with
`--token-file /path/to/gateway-token` or
`--password-file /path/to/gateway-password`. If this connection attempt fails, the
Gateway is still saved and the command exits with `0`, reporting `disconnected`.

```bash
openclaw-mac gateway reconnect Research
openclaw-mac gateway remove Research --yes
```

Pass a Gateway ID or a unique name. Reconnect renews browser sign-in. Remove
deletes the saved credentials and browser data; it requires `--yes` when not run
in an interactive terminal.

**Sign in as yourself over Tailscale.** For a saved Gateway at a Tailscale Serve
address (`wss://<host>.<tailnet>.ts.net`), turn on **Sign in with my Tailscale
account** in **Settings → Gateways**. Chat windows and the Dashboard then use your
Tailscale identity instead of the saved token or password, with no fallback. The
Mac must already be paired. For the Gateway on this Mac, add its own Serve address
as a saved Gateway.

### Secrets, profiles, and app launch

- **Secrets:** use `--token-file`, `--token-stdin`, `--password-file`, or
  `--password-stdin`. `primary set` and `gateway add` reject `--token` and
  `--password`. Output never contains credentials.
- **Exit codes:** `0` success, `1` usage error, `2` app unreachable, `3` operation
  failed. With `--json`, failures print
  `{ "ok": false, "error": { "code": "…", "message": "…" } }` to stderr.
- **Profiles:** `--profile <name>` wins over `OPENCLAW_PROFILE`. Use
  `--profile default` to override a named environment profile.
- **App launch:** the CLI starts the app when needed. `--no-launch` requires it to
  be running already.
- **Timeouts:** `--timeout <ms>` defaults to 15 seconds, or 310 seconds for
  `gateway add` and `gateway reconnect`.
- **Control socket:** `~/.openclaw/mac-control.sock`, or
  `~/.openclaw-<name>/mac-control.sock` for a named profile. `OPENCLAW_STATE_DIR`
  and `OPENCLAW_CONFIG_PATH` do not move it.

### Offline preconfiguration

`configure-remote` prepares a primary connection before the app first starts and
marks onboarding complete. It cannot manage saved Gateways or a running app; use
`primary set` for that.

```bash
openclaw-mac configure-remote \
  --ssh-target user@gateway-host \
  --local-port 18789 \
  --remote-port 18789 \
  --token-file /path/to/gateway-token
```

It also accepts `--direct-url`, `--identity`, `--ssh-host-key-policy`,
`--project-root`, `--cli-path`, `--json`, and the secret options above; only one
secret can come from standard input. Ports default to `18789`. Its `--token` and
`--password` arguments are deprecated because they expose credentials in process
arguments.

`connect`, `wizard`, and `configure-remote` use the config from
`OPENCLAW_CONFIG_PATH`, then `$OPENCLAW_STATE_DIR/openclaw.json`, then the
selected profile. App defaults always follow the profile:
`ai.openclaw.mac.profile.<name>`, or `ai.openclaw.mac` and `ai.openclaw.mac.debug`
for the default profile.

### Configure in the app

1. Choose **Connection…** from the menu bar and select the **Connection** tab.
2. Under **OpenClaw runs**, pick **Remote (another host)**, or choose **Change connection…**. A **Nearby Gateways** row opens the same editor but does not fill in any details.
3. Enter details from the Gateway owner through a source you trust:
   - **Gateway address or setup code**: paste a URL, such as `wss://gateway.example.ts.net`, or a setup code. Local/LAN `ws://` URLs are supported.
   - **SSH tunnel**: enter **SSH target** as `user@host` (optional `:port`) and **Gateway port on the remote host**. **SSH details** has **Identity file**, **Project root**, and **CLI path**.
4. Enter the **Gateway token** or **Gateway password** when required. Leave both empty if the connection uses a SecretRef, is already paired, or the setup code supplies one.
5. Choose **Save connection**, then **Test** to check SSH, authentication, pairing, and Gateway health.

A setup code supplies its address and any TLS certificate pin, but this editor does not use its one-time bootstrap token. If a code lacks the pin for a self-signed certificate, ask the owner for a new code, use a trusted HTTPS endpoint such as Tailscale Serve, or use SSH.

`OPENCLAW_GATEWAY_TOKEN` or `OPENCLAW_GATEWAY_PASSWORD` in the app's environment overrides the form, so update them before connecting to a different Gateway. `gateway.remote.token` and `gateway.remote.password` [SecretRefs](/gateway/secrets/secretref-contract) are read on this Mac; if the Dashboard can't read them, unlock your vault and choose **Reload**.

With a direct connection, approve new nodes in the approval panel.

<a id="web-chat" />

## WebChat

WebChat uses the same connection as the app: the SSH tunnel or the Gateway URL. There is no separate WebChat HTTP server.

## Debug connection actions

With developer tools enabled:

- **Reset SSH tunnel** reconnects a remote primary that uses SSH.
- **Restart Gateway** is available only when the primary runs on this Mac.
- **Check gateway ports** inspects the SSH tunnel's local port and any local Gateway. A direct remote primary needs no local port.

## Permissions

The remote host needs its own macOS approvals (Automation, Accessibility, Screen Recording, Microphone, Speech Recognition, Notifications). Run onboarding on that machine once to grant them. `node.list` / `node.describe` show each node's permission state.

## Security notes

- Prefer loopback binds on the remote host, reached through SSH, Tailscale Serve, or a trusted Tailnet/LAN URL. For a non-loopback bind, require a token, a password, or `gateway.auth.mode: "trusted-proxy"`.
- For `wss://`, the app pins the certificate on first use if macOS trusts it. It accepts a replacement certificate automatically when macOS trusts it for the same host and port, including through administrator-installed roots. An untrusted, expired, or wrong-host replacement is rejected; declined renewals are logged under subsystem `ai.openclaw`, category `gateway.tls-repair`.
- Set `gateway.remote.tlsFingerprint` for a fixed pin, which never renews automatically. A self-signed endpoint needs a configured pin or explicit trust.
- See [Security](/gateway/security) and [Tailscale](/gateway/tailscale).

## WhatsApp login flow (remote)

Run `openclaw channels login --channel whatsapp --verbose` **on the remote host** and scan the QR with your phone. Run it again if auth expires.

## Troubleshooting

The Dashboard error page shows the attempted address. Check the host, port, and path, then choose **Connection Settings…** to repair the connection.

| Symptom                                          | Cause / fix                                                                                                                                                                                                              |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `exit 127` / not found                           | `openclaw` is not on PATH for non-login shells. Add it to `/etc/paths` or your shell rc, or symlink it into `/usr/local/bin`/`/opt/homebrew/bin`.                                                                        |
| Health check failed                              | Check SSH reachability, PATH, and that WhatsApp is logged in (`openclaw status --json`).                                                                                                                                 |
| WebChat stuck                                    | Confirm the Gateway is running on the remote host and the forwarded port matches the Gateway port.                                                                                                                       |
| Node IP shows `127.0.0.1`                        | Expected with the SSH tunnel. Save a direct URL if you want the Gateway to see the real client IP.                                                                                                                       |
| Dashboard works but Mac capabilities are offline | The node connection is down. Check the menu bar device section for `paired · disconnected`. If you set `gateway.remote.tlsFingerprint`, update it after reviewing the new certificate, or switch to **Remote over SSH**. |
| Voice Wake                                       | Trigger phrases forward automatically in remote mode.                                                                                                                                                                    |

## Notification sounds

Choose a sound per notification; there is no app-wide default:

```bash
openclaw nodes notify --node <id> --title "Ping" --body "Remote gateway ready" --sound Glass
```

## Related

- [macOS app](/platforms/macos)
- [Remote access](/gateway/remote)

### Open a conversation from a shortcut

Use `openclaw://session?sessionKey=<encoded-full-session-key>` to open an
existing conversation on the primary Gateway. The app asks for confirmation
by default. This link does not send a message or run an agent.

To opt into unattended navigation, generate a separate key locally and store
it in the macOS app's preferences:

```sh
navigation_key="$(openssl rand -hex 32)"
defaults write ai.openclaw.mac openclaw.sessionNavigationKey -string "$navigation_key"
```

Relaunch the app, then add `&navigationKey=<your-navigation-key>` to links in
your local shortcuts. Use `ai.openclaw.mac.profile.<name>` instead for a named
app profile. Don't paste keyed URLs into shared links or logs; never use the
agent deep-link key here. To turn unattended navigation back off, remove
`openclaw.sessionNavigationKey` from the same preferences domain and relaunch.
