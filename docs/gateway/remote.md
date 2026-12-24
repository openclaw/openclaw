---
summary: "Remote access using Gateway WS, SSH tunnels, and tailnets"
read_when:
  - Running or troubleshooting remote gateway setups
title: "Remote access"
---

Run one Gateway on a host and connect to it from your other devices. The Gateway holds the sessions, credentials, and channels; everything else is a client.

- **You or the macOS app** connect directly over your LAN or tailnet, or through an SSH tunnel.
- **Nodes** (phones and other devices) connect over the same WebSocket.

You can continue the same conversation from any client. See [Session synchronization and attachment](/concepts/session-attachment).

## OpenClaw ID nodes (Labs)

With **OpenClaw ID** enabled in Labs, headless nodes can reach your Gateway through an
encrypted relay. They need no Tailscale, no account, and no shared Gateway token.

1. Set `gateway.openclawId.discoveryUrl` on the Gateway. The relay must be running.
2. In a browser approved as owner, open **Access → Nodes → Add node**, enter a label, and choose **Create invite**. The link works once. It lasts 10 minutes by default and at most one hour.
3. Run the join command on the node. Choose **Use the command line** in the dialog to see it. Add `--discovery-url` only if the link does not contain it:

   ```bash
   openclaw node join '<node-join-link>' --discovery-url https://discovery.example.test
   ```

4. Compare the six-digit code in the node's terminal with the one in the dialog. Review the node's name, platform, commands, and capabilities, then select **Codes match — approve node**. **Deny node** gives no access.

<Warning>
Treat the join link as a secret. Closing the dialog discards the link; pending requests stay under **Nodes**.
</Warning>

A node added this way gets node access only, never owner or operator access. **Remove node**
disconnects it and deletes its pairing. Removing only its pairing in **Devices** leaves its
key accepted: it can still reach the Gateway, but you must approve its pairing again. Members and viewers cannot manage nodes.

See [node pairing](/gateway/pairing#openclaw-id-nodes-labs).

## The core idea

The Gateway WebSocket binds to **loopback** by default, on port `18789` (`gateway.port`). For remote use, either expose it through Tailscale Serve / a trusted LAN-Tailnet bind, or forward the loopback port over SSH.

## Topology options

| Setup                             | Where the Gateway runs                                                                                    | Best for                                                                                                                                          |
| --------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Always-on Gateway in your tailnet | Persistent host (VPS or home server), reached via Tailscale or SSH                                        | Laptops that sleep often but need the agent always-on. See [exe.dev](/install/exe-dev) (easy VM) or [Hetzner](/install/hetzner) (production VPS). |
| Home desktop                      | Desktop; laptop connects remotely via the macOS app's remote mode (Settings → Connection → OpenClaw runs) | Keeping the agent on hardware that stays powered on. Runbook: [macOS remote access](/platforms/mac/remote).                                       |
| Laptop                            | Laptop, exposed safely via SSH tunnel or Tailscale Serve (keep `gateway.bind: "loopback"`)                | Single-machine setups. See [Tailscale](/gateway/tailscale) and [Web](/web).                                                                       |

For the always-on and laptop setups, prefer keeping `gateway.bind: "loopback"` and using **Tailscale Serve** for the Control UI, or a trusted LAN/Tailnet bind with `gateway.remote.transport: "direct"`. SSH tunnel is the fallback that works from any machine.

A tunnel that forwards only the Gateway port does not forward application previews. See [remote access for portals](/gateway/portals#remote-access).

## OpenClaw ID alongside existing access

OpenClaw ID adds another way in. It does not replace Tailscale, Cloudflare Access, or the
Gateway token or password, and each keeps its own permissions:

- OpenClaw ID connections use the device's owner, operator, or viewer role. Viewers are read-only. Members cannot manage People.
- Tailscale Serve and Cloudflare Access users keep their Gateway permissions. A proxy on `127.0.0.1` does not make them the local owner.
- To turn on remote access, sign in as an admin through a personal sign-in such as Tailscale Serve or Cloudflare Access, or [connect over SSH](#set-up-openclaw-id-over-ssh). After that, an OpenClaw ID owner device can also manage People, owner devices, and invites.
- To link or unlink your OpenClaw ID in **Settings → Profile → Identity**, sign in another way, such as Tailscale.

<Warning>
**Removing someone in People revokes only their OpenClaw ID access.** It closes their connections, cancels their runs from those connections, and revokes the related device tokens. It does not remove them from your tailnet or Cloudflare Access, or change a shared token or password. Revoke those separately.

If OpenClaw ID was their only way to sign in, removing them also permanently deletes the automations they own and stops any that are running. The confirmation shows how many. If their profile has another sign-in, such as an email, GitHub, Tailscale or chat account, their automations stay. If that is a chat account that is logged out, such as WhatsApp, their automations stay but are paused at their next run. Link it again, then turn them on. To keep an automation, change its **Owner** on **Automations** first.

Automations of people you removed in an earlier version are paused at their next run, not deleted. To use one again, give it a new **Owner**, then turn it on.
</Warning>

The Gateway cannot tell an SSH port forward from a local process. Anyone with SSH access to
the host has local-machine authority. Do not expose a plain TCP forward to people you do not
trust.

### Set up OpenClaw ID over SSH

Use this on a server when you have no personal sign-in. An SSH forward counts as a local connection.

1. On your computer, run `ssh -N -L 18789:127.0.0.1:18789 user@gateway-host`. Use your Gateway's port on both sides, because the link in the next step includes it.
2. On the Gateway host, run `openclaw dashboard --json --browser-only`.
3. Within ten minutes, open its `browserUrl` in your computer's browser, then turn on remote access. Treat the link like a password.

<a id="openclaw-id-from-a-source-checkout" />

### Build the transport in a source checkout

OpenClaw ID needs a native transport. A build without it cannot turn on OpenClaw ID remote
access; other ways in keep working. In a source checkout, build it yourself. Install [rustup](https://rustup.rs/) and your platform's C/C++ build tools
(Xcode Command Line Tools on macOS), unset `RUSTUP_TOOLCHAIN`, and run:

```bash
pnpm build:iroh
```

Restart the Gateway afterwards. Run the command again after you pull changes to the native
code. If the Gateway runs from a prepared release, run it in that release's `openclaw`
directory. Later updates rebuild it when needed, so keep Rust installed. If that build fails, the update
stops and the current Gateway keeps running.

## Command flow (what runs where)

For example, when a Telegram message needs a tool on a node:

1. Telegram message arrives at the **Gateway**.
2. Gateway runs the **agent**, which decides whether to call a node tool.
3. Gateway calls the **node** over the Gateway WebSocket (`node.invoke` RPC).
4. Node returns the result; Gateway replies to Telegram.

Nodes do not run the Gateway. Run one Gateway per host unless you use separate profiles (see [Multiple gateways](/gateway/multiple-gateways)).

## SSH tunnel (CLI + tools)

```bash
ssh -N -L 18789:127.0.0.1:18789 user@gateway-host
```

With the tunnel up, `openclaw health` and `openclaw status --deep` reach the remote Gateway via `ws://127.0.0.1:18789`. `openclaw gateway status`, `openclaw gateway health`, `openclaw gateway probe`, and `openclaw gateway call` can also target a forwarded URL via `--url`.

To replace per-client SSH tunnels with one private `wss://` endpoint while keeping the Gateway on loopback, follow [Give your Gateway a stable HTTPS URL](/gateway/stable-https-url).

<Note>
The first port is local and the last is the Gateway's port on the remote host. If your Gateway uses another port, change only the last one: `ssh -N -L 18789:127.0.0.1:29443 user@gateway-host`.
</Note>

<Warning>
`--url` never falls back to config or environment credentials. Pass `--token` or `--password` explicitly; without them the client sends no credentials and the connection fails if the target Gateway requires auth.
</Warning>

## CLI remote defaults

Persist a remote target so CLI commands use it by default:

```json5
{
  gateway: {
    mode: "remote",
    remote: {
      url: "ws://127.0.0.1:18789",
      token: "your-token",
    },
  },
}
```

Choose how the client connects:

| Method                        | Settings                                                                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenClaw opens the SSH tunnel | Set `gateway.remote.sshTarget` to `user@host` or `user@host:port`, and keep `url` as the local address. Set `gateway.remote.remotePort` if the remote port differs. |
| You open the SSH tunnel       | Leave `sshTarget` unset, or set `gateway.remote.transport: "direct"`. Open the tunnel before you run commands.                                                      |
| No tunnel                     | Set `gateway.remote.transport: "direct"` and the Gateway's LAN, tailnet, or `wss://` address.                                                                       |

- **Pairing:** with `sshTarget` or a pinned TLS certificate, OpenClaw saves a device token for that Gateway after you approve pairing. For a tunnel you open yourself, set `gateway.remote.token` or `gateway.remote.password`, because the same local port could lead to another Gateway.
- **SSH aliases:** a saved token belongs to the alias. If you point an alias at another Gateway, the token goes there. Use a new alias for a different Gateway.
- **Host keys:** checking is strict by default (`gateway.remote.sshHostKeyPolicy: "strict"`). `"openssh"` uses your own SSH configuration instead; review it first.
- **Changing the URL:** when you run `openclaw configure --section gateway` again, the saved TLS fingerprint and transport settings stay only if the URL is the same.
- **Overrides:** `--url` and `OPENCLAW_GATEWAY_URL` connect to that address and do not open the configured tunnel.

For a Gateway already reachable on a trusted LAN or Tailnet, use direct mode:

```json5
{
  gateway: {
    mode: "remote",
    remote: {
      transport: "direct",
      url: "ws://192.168.0.202:18789",
      token: "your-token",
    },
  },
}
```

## Gateway behind an identity-aware proxy

This section sets up a client: a CLI, TUI, or app that connects through an identity-aware
proxy. To set up the server side, see
[Cloudflare Tunnel and Access](/gateway/cloudflare-access).

Use `gateway.remote.edgeAuth` to send the headers that the proxy needs. Values can come from
`env`, `file`, `exec`, or `store` secret providers. OpenClaw sends them only to the
configured `gateway.remote.url`, only over `wss://`, and never after a redirect.

For Cloudflare Access, get a short-lived token from your installed `cloudflared`. First run
`cloudflared access login <gateway-url>` once.

```json5
{
  secrets: {
    providers: {
      "cloudflare-access": {
        source: "exec",
        command: "/usr/local/bin/cloudflared",
        args: ["access", "token", "-app=https://gateway.example"],
        jsonOnly: false,
        passEnv: ["HOME"],
        trustedDirs: ["/usr/local/bin"],
      },
    },
  },
  gateway: {
    mode: "remote",
    remote: {
      url: "wss://gateway.example",
      edgeAuth: {
        "Cf-Access-Token": {
          source: "exec",
          provider: "cloudflare-access",
          id: "token",
        },
      },
    },
  },
}
```

`command` must be the absolute path of the real `cloudflared` file, not a symlink, and
`trustedDirs` must contain its directory. `passEnv: ["HOME"]` is required, because
`cloudflared` reads its token from your home directory.

For a Cloudflare Access service token, send its two headers:

```json5
{
  secrets: {
    providers: {
      default: { source: "env" },
    },
  },
  gateway: {
    mode: "remote",
    remote: {
      url: "wss://gateway.example",
      edgeAuth: {
        "CF-Access-Client-Id": {
          source: "env",
          provider: "default",
          id: "CF_ACCESS_CLIENT_ID",
        },
        "CF-Access-Client-Secret": {
          source: "env",
          provider: "default",
          id: "CF_ACCESS_CLIENT_SECRET",
        },
      },
    },
  },
}
```

If the Gateway uses [trusted-proxy auth](/gateway/trusted-proxy-auth), you need no Gateway
token or password. Your first `openclaw tui` connection sends a pairing request that an
administrator must approve. If the Gateway uses a token or password, you still need it as
well as `edgeAuth`.

## Credential precedence

Explicit `--token` or `--password` always win. Otherwise the first value found is used:

| Mode   | Credential | Order                                                                           |
| ------ | ---------- | ------------------------------------------------------------------------------- |
| Local  | Token      | `gateway.auth.token`, `OPENCLAW_GATEWAY_TOKEN`, `gateway.remote.token`          |
| Local  | Password   | `gateway.auth.password`, `OPENCLAW_GATEWAY_PASSWORD`, `gateway.remote.password` |
| Remote | Token      | `gateway.remote.token`, `OPENCLAW_GATEWAY_TOKEN`, `gateway.auth.token`          |
| Remote | Password   | `OPENCLAW_GATEWAY_PASSWORD`, `gateway.remote.password`, `gateway.auth.password` |

- `--url` uses no saved credentials. `OPENCLAW_GATEWAY_URL` can use only `OPENCLAW_GATEWAY_TOKEN` and `OPENCLAW_GATEWAY_PASSWORD`.
- Node hosts in local mode check the environment first and ignore `gateway.remote.*`.
- Status, startup, and wizard checks use a configured `gateway.remote.token` or `gateway.remote.password` before the environment. If its SecretRef cannot be resolved, they warn and do not use the environment instead.
- If `gateway.auth.token` or `gateway.auth.password` is a SecretRef that cannot be resolved, the command stops with an error.

## Chat UI remote access

WebChat has no port of its own; it uses the Gateway WebSocket. Forward port `18789` over SSH and connect to `ws://127.0.0.1:18789`, or connect to the Gateway's private `ws://` or `wss://` address. The macOS app does this for you.

## macOS app remote mode

The macOS app can manage the connection, WebChat, and Voice Wake. See [macOS remote access](/platforms/mac/remote).

## Security rules (remote/VPN)

Keep the Gateway **loopback-only** unless you are sure you need a bind.

- **Loopback + SSH/Tailscale Serve** is the safest default (no public exposure).
- Plaintext `ws://` is accepted for loopback, private/LAN (RFC 1918), link-local, CGNAT, `.local`, and `.ts.net` hosts. Public remote hosts must use `wss://`.
- **Non-loopback binds** (`lan`/`tailnet`/`custom`, or `auto` when loopback is unavailable) must use Gateway auth: token, password, or an identity-aware reverse proxy with `gateway.auth.mode: "trusted-proxy"`.
- `gateway.remote.token` and `gateway.remote.password` are for clients. They do not set the Gateway's own auth.
- `gateway.remote.tlsFingerprint` pins the remote TLS cert for `wss://`, including both operator/control traffic and the companion node in macOS direct mode. Without a stored pin, macOS pins on first use only after normal system trust passes; self-signed or private-CA Gateways need an explicit fingerprint or Remote over SSH.
- **Tailscale Serve** can authenticate Control UI/WebSocket traffic via identity headers when `gateway.auth.allowTailscale: true`. HTTP API endpoints do not use that header auth and instead follow the Gateway's normal HTTP auth mode. This tokenless flow assumes the Gateway host is trusted; set it to `false` for shared-secret auth everywhere.
- **Trusted-proxy** auth expects a non-loopback identity-aware proxy by default. Same-host loopback reverse proxies require explicit `gateway.auth.trustedProxy.allowLoopback = true`.
- Treat browser control like operator access: tailnet-only plus deliberate node pairing.

Deep dive: [Security](/gateway/security).

### macOS: persistent SSH tunnel via LaunchAgent

Use an SSH config entry and a LaunchAgent to keep the tunnel open after restarts and crashes.

#### Step 1: add SSH config

Edit `~/.ssh/config`:

```ssh
Host remote-gateway
    HostName <REMOTE_IP>
    User <REMOTE_USER>
    LocalForward 18789 127.0.0.1:18789
    IdentityFile ~/.ssh/id_rsa
```

Replace `<REMOTE_IP>` and `<REMOTE_USER>` with your values.

#### Step 2: copy SSH key (one-time)

```bash
ssh-copy-id -i ~/.ssh/id_rsa <REMOTE_USER>@<REMOTE_IP>
```

#### Step 3: configure the gateway token

```bash
openclaw config set gateway.remote.token "<your-token>"
```

Either field works, also for Gateways in password mode.

#### Step 4: create the LaunchAgent

Save as `~/Library/LaunchAgents/ai.openclaw.ssh-tunnel.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>ai.openclaw.ssh-tunnel</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/bin/ssh</string>
        <string>-N</string>
        <string>remote-gateway</string>
    </array>
    <key>KeepAlive</key>
    <true/>
    <key>RunAtLoad</key>
    <true/>
</dict>
</plist>
```

#### Step 5: load the LaunchAgent

```bash
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/ai.openclaw.ssh-tunnel.plist
```

The tunnel starts at login and restarts if it crashes. Reopen OpenClaw.app, then check the connection with [macOS remote access](/platforms/mac/remote).

<Note>
If you have a leftover `com.openclaw.ssh-tunnel` LaunchAgent from an older setup, unload and delete it.
</Note>

#### Troubleshooting

```bash
# Check if the tunnel is running
ps aux | grep "ssh -N remote-gateway" | grep -v grep
lsof -i :18789

# Restart the tunnel
launchctl kickstart -k gui/$UID/ai.openclaw.ssh-tunnel

# Stop the tunnel
launchctl bootout gui/$UID/ai.openclaw.ssh-tunnel
```

## Related

- [Tailscale](/gateway/tailscale)
- [Authentication](/gateway/authentication)
- [Trusted proxy auth](/gateway/trusted-proxy-auth) — authenticating remote access through a reverse proxy
- [Network](/network) — the hub for how OpenClaw connects, pairs, and secures devices across localhost, LAN, and tailnet
