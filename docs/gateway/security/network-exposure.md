---
summary: "Bind, firewall, discovery, Gateway auth, Tailscale, reverse proxy, and Control UI exposure settings"
read_when:
  - Binding the Gateway beyond loopback
  - Putting the Gateway behind a reverse proxy or Tailscale Serve
  - Auditing which dangerous flags are enabled
title: "Network exposure"
---

## Network exposure

### Bind, port, firewall

The Gateway serves WebSocket and HTTP on one port, `18789` by default. Change it with `gateway.port`, `--port`, or `OPENCLAW_GATEWAY_PORT`. The port also serves the Control UI and agent-written widgets under `/__openclaw__/canvas`. Treat widgets as untrusted content.

`gateway.bind` sets who can connect:

| Value                                   | Listens on                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `"loopback"` (default on regular hosts) | This machine only.                                                                                              |
| `"auto"` (default in containers)        | All interfaces (`0.0.0.0`) in a container, so port forwarding works. Tailscale Serve and Funnel force loopback. |
| `"lan"`, `"tailnet"`, `"custom"`        | A wider network.                                                                                                |

Any value other than loopback needs Gateway auth, and the Gateway refuses to start without it. In a container, other containers and hosts that can route to it can connect even if you publish no port. Set `gateway.bind: "loopback"` to prevent that.

- Prefer Tailscale Serve to a LAN bind.
- If you must bind to a LAN, limit the port to known source IPs with a firewall. Do not forward it broadly.
- Never expose an unauthenticated Gateway on `0.0.0.0`.

### Docker port publishing with UFW

Published container ports bypass normal UFW rules. Put your rules in the `DOCKER-USER` chain instead:

```bash
# /etc/ufw/after.rules (append as its own *filter section)
*filter
:DOCKER-USER - [0:0]
-A DOCKER-USER -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
-A DOCKER-USER -s 127.0.0.0/8 -j RETURN
-A DOCKER-USER -s 10.0.0.0/8 -j RETURN
-A DOCKER-USER -s 172.16.0.0/12 -j RETURN
-A DOCKER-USER -s 192.168.0.0/16 -j RETURN
-A DOCKER-USER -s 100.64.0.0/10 -j RETURN
-A DOCKER-USER -p tcp --dport 80 -j RETURN
-A DOCKER-USER -p tcp --dport 443 -j RETURN
-A DOCKER-USER -m conntrack --ctstate NEW -j DROP
-A DOCKER-USER -j RETURN
COMMIT
```

If Docker uses IPv6, add matching rules in `/etc/ufw/after6.rules`. Do not name an interface such as `eth0`: if the name is wrong, the deny rule is skipped silently.

Reload and check:

```bash
ufw reload
iptables -S DOCKER-USER
ip6tables -S DOCKER-USER
nmap -sT -p 1-65535 <public-ip> --open
```

Only the ports you meant to expose should be open, usually SSH and your reverse proxy.

### mDNS/Bonjour discovery

The `bonjour` plugin announces the Gateway on your local network (`_openclaw-gw._tcp`, port 5353). It starts automatically on macOS and is opt-in elsewhere. Keep it off unless you need LAN discovery.

`discovery.mdns.mode` sets what it announces:

| Value                 | Announces                                                            |
| --------------------- | -------------------------------------------------------------------- |
| `"minimal"` (default) | Role, port, and transport. Use this on exposed Gateways.             |
| `"full"`              | Also the CLI path, which can reveal your username, and the SSH port. |
| `"off"`               | Nothing.                                                             |

`OPENCLAW_DISABLE_BONJOUR=1` also turns it off.

### Gateway WebSocket auth

Gateway auth is required by default, even on loopback. Onboarding generates a token for you, or run `openclaw doctor --generate-gateway-token`.

```json5
{ gateway: { auth: { mode: "token", token: "your-token" } } }
```

| `gateway.auth.mode` | Use                                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `"token"`           | Shared token. Best for most setups.                                                            |
| `"password"`        | Shared password. Prefer `OPENCLAW_GATEWAY_PASSWORD` to config.                                 |
| `"trusted-proxy"`   | An identity-aware proxy signs users in. See [Trusted Proxy Auth](/gateway/trusted-proxy-auth). |

Use a strong secret, for example from `openssl rand -hex 32`. Startup rejects blank values, `undefined`, `null`, and published example values. The audit warns below 24 characters.

<Note>
`gateway.remote.token` and `gateway.remote.password` are what a client sends. They do not protect this Gateway. Local commands use them only when `gateway.auth.*` is unset. If a SecretRef in `gateway.auth.*` cannot resolve, the command fails instead of using them.
</Note>

**Remote TLS.** Pin the certificate of a `wss://` Gateway with `gateway.remote.tlsFingerprint`. Plain `ws://` works for loopback, private IP addresses, `.local`, and `*.ts.net`. For another trusted private name, set `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1` on the client process. Mobile apps need TLS for everything except loopback, unless you opt in to unencrypted private networks.

**Device pairing.** New devices need approval. A browser or app on the Gateway host is approved automatically after it authenticates, including through a Docker port on `localhost`. LAN and tailnet connections, and connections through a proxy, are not. To require approval for local devices too, set `gateway.nodes.pairing.autoApproveLocal: false`. See [Control UI pairing](/web/control-ui/connect-and-pair#device-pairing-first-connection) and [Gateway pairing](/gateway/pairing).

#### Rotate the token or password

1. Set a new `gateway.auth.token` or `gateway.auth.password`. It applies without a restart if the auth mode stays the same. For a SecretRef, set `gateway.auth.mode` explicitly.
2. Restart the Gateway if you changed the auth mode or an environment variable such as `OPENCLAW_GATEWAY_PASSWORD`.
3. Update `gateway.remote.token` or `gateway.remote.password` on remote clients.
4. Check that the old secret no longer works.
5. Review [`openclaw devices list`](/cli/devices) and [`openclaw nodes list`](/cli/nodes#status). Paired CLI and node tokens keep working after a rotation. Browser tokens created with the old secret are revoked.
6. Remove unknown devices with `openclaw devices remove <deviceId>`, or only a node role with `openclaw nodes remove --node <id>`. `openclaw devices clear --yes` removes all pairings, including trusted ones.
7. If the old secret leaked, [stop running work](#stop-running-work) you don't recognize.

#### Stop running work

Changing the token or password does not stop work that is already running, even if someone else started it with the old secret. In the Control UI:

1. Check your chats, including ones you know. Where a reply you didn't start is running, select **Stop**. Then open **Processes** from the **Panels** menu and stop anything you don't recognize.
2. On the **Automations** page, disable each automation you don't recognize. This stops its current run. If an automation is already paused but still running, use `openclaw automations disable <jobId>`.
3. Commands an automation's agent started can keep running after you disable it. Above the chat list, select **Filter & sort** and turn on **Show automation sessions**, open the automation's chat, and stop anything left in **Processes**. Deleting an automation that runs in its own session also stops them.
4. **Processes** can't show everything. It leaves out commands started by a script automation or by an automation you already deleted, and commands from runs you can't open. If you suspect any are left, restart the computer that runs the Gateway. Restarting only the Gateway can leave [background services](/gateway/background-process#durable-processes) running.

### Tailscale Serve identity headers

With Tailscale Serve and `gateway.auth.allowTailscale: true` (the default with token auth), people on your tailnet can open the Control UI without a token. OpenClaw checks their identity with Tailscale. HTTP API endpoints such as `/v1/*`, `/tools/invoke`, and `/api/channels/*` still need Gateway auth.

This trusts every process on the Gateway host. If untrusted code may run there, set `allowTailscale: false`.

See [Tailscale](/gateway/tailscale#tailscale-identity-headers-serve-only) for the full rules, including [Serve or Funnel routes you manage yourself](/gateway/tailscale#externally-managed-serve-and-funnel).

### HTTP API credentials

<Warning>
A Gateway token or password gives full operator access. It works on `/v1/chat/completions`, `/v1/responses`, `/tools/invoke`, session history, and plugin routes, and `x-openclaw-scopes` does not narrow it. Never give it to an untrusted caller.
</Warning>

`x-openclaw-scopes` applies only with trusted-proxy auth, or with `mode: "none"` on a private network. See [Operator scopes](/gateway/operator-scopes).

### Reverse proxy configuration

Set `gateway.trustedProxies` when the Gateway is behind nginx, Caddy, Traefik, or another proxy. Without it, a proxy on the same host fails: HTTP returns `403` with `proxy_attribution_required`, and WebSocket auth fails with the same advice. Webhooks that use their own signature still work.

```yaml
gateway:
  trustedProxies:
    - "10.0.0.1" # reverse proxy IP
  allowRealIpFallback: false # default false; only enable if your proxy cannot provide X-Forwarded-For
  auth:
    mode: password
    password: ${OPENCLAW_GATEWAY_PASSWORD}
```

The Gateway then reads the client IP from `X-Forwarded-For`. It uses `X-Real-IP` only when `gateway.allowRealIpFallback: true`. Your proxy must **overwrite** these headers, not append to them:

```nginx
# good
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Real-IP $remote_addr;

# bad: preserves/appends untrusted client-supplied values
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
```

List only your proxy's address. Trusting a proxy does not approve node devices; `gateway.nodes.pairing.autoApproveCidrs` controls that and is off by default.

To let the proxy sign users in, use [Trusted Proxy Auth](/gateway/trusted-proxy-auth). A proxy on the same host then also needs `gateway.auth.trustedProxy.allowLoopback = true`.

### Plugin remote Control UI ingress

A trusted plugin such as [MCP Relay](/plugins/mcp-relay) can give one person remote access to the Control UI. Access is limited to the scopes in the grant and to what that person may already do. It works on a token or password Gateway without `gateway.roles`, or on a Cloudflare Access Gateway with roles.

The browser appears in **Devices** and `openclaw devices list`, but it cannot connect to the Gateway directly. To end access, revoke the plugin's grant. The device entry stays in the list. Plugin authors: see [Remote Control UI ingress](/plugins/sdk-gateway-ingress).

### HSTS and origin notes

- If a reverse proxy handles TLS, set HSTS there. If the Gateway serves HTTPS itself, set `gateway.http.securityHeaders.strictTransportSecurity`. See [TLS and HSTS](/gateway/trusted-proxy-auth#tls-termination-and-hsts).
- A Control UI outside loopback needs an allowed browser origin. Set `gateway.publicOrigin`, or list origins in `gateway.controlUi.allowedOrigins`, which replaces the default. Avoid `["*"]`.
- `gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback=true` trusts the `Host` header instead. This weakens protection against DNS rebinding.
- Assistant media does not accept credentials in the URL. Use a bearer header or a media ticket. See [Assistant media route auth](/web/control-ui/security-model#assistant-media-route-auth).
- Loopback clients are not locked out after failed logins, but browser pages are. See [Rate limiting](/gateway/security/rate-limiting).

### Control UI over HTTP

The Control UI can pair over plain HTTP, but HTTP exposes the page and your shared secret to anyone on the network path. Use HTTPS, for example with Tailscale Serve.

- A token or password does not replace pairing. Each browser still pairs once.
- With trusted-proxy auth, a browser that cannot create a device identity can still connect as an operator. See [Control UI pairing behavior](/gateway/trusted-proxy-auth#control-ui-pairing-behavior).

### Insecure/dangerous flags

Keep these flags unset in production. `openclaw security audit` reports each one that is on as `config.insecure_or_dangerous_flags`.

<AccordionGroup>
  <Accordion title="Flags tracked by the audit today">
    - `gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback=true`
    - `hooks.gmail.allowUnsafeExternalContent=true`
    - `hooks.mappings[<index>].allowUnsafeExternalContent=true`
    - `tools.exec.applyPatch.workspaceOnly=false`
    - `browser.ssrfPolicy.dangerouslyAllowPrivateNetwork=true`
    - `tools.web.fetch.ssrfPolicy.dangerouslyAllowPrivateNetwork=true`
    - `cron.webhookSsrfPolicy.dangerouslyAllowPrivateNetwork=true`
    - `plugins.entries.acpx.config.permissionMode=approve-all`

  </Accordion>

  <Accordion title="All dangerous*/dangerously* keys in the config schema">
    Control UI and browser:
    - `gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback`
    - `gateway.controlUi.dangerouslyDisableDeviceAuth` (retired, inert)
    - `browser.ssrfPolicy.dangerouslyAllowPrivateNetwork`

    Channel name-matching (bundled and plugin channels; also per `accounts.<accountId>` where applicable):
    - `channels.discord.dangerouslyAllowNameMatching`
    - `channels.googlechat.dangerouslyAllowNameMatching`
    - `channels.msteams.dangerouslyAllowNameMatching`
    - `channels.slack.dangerouslyAllowNameMatching`
    - `channels.irc.dangerouslyAllowNameMatching` (plugin channel)
    - `channels.mattermost.dangerouslyAllowNameMatching` (plugin channel)
    - `channels.synology-chat.dangerouslyAllowNameMatching` (plugin channel)
    - `channels.synology-chat.dangerouslyAllowInheritedWebhookPath` (plugin channel)
    - `channels.zalouser.dangerouslyAllowNameMatching` (plugin channel)

    Network exposure:
    - `tools.web.fetch.ssrfPolicy.dangerouslyAllowPrivateNetwork`
    - `cron.webhookSsrfPolicy.dangerouslyAllowPrivateNetwork`
    - `channels.telegram.network.dangerouslyAllowPrivateNetwork` (also per account)

    Sandbox Docker (defaults + per-agent):
    - `agents.defaults.sandbox.docker.dangerouslyAllowReservedContainerTargets`
    - `agents.defaults.sandbox.docker.dangerouslyAllowExternalBindSources`
    - `agents.defaults.sandbox.docker.dangerouslyAllowContainerNamespaceJoin`

  </Accordion>
</AccordionGroup>
