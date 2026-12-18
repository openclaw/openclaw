---
summary: "Integrated Tailscale Serve/Funnel for the Gateway dashboard"
read_when:
  - Exposing the Gateway Control UI outside localhost
  - Automating tailnet or public dashboard access
title: "Tailscale"
---

OpenClaw can auto-configure Tailscale **Serve** (tailnet) or **Funnel** (public) for the Gateway dashboard and WebSocket port. This keeps the gateway bound to loopback while Tailscale provides HTTPS, routing, and (for Serve) identity headers.

<Note>
Looking for the step-by-step setup? See [Give your Gateway a stable HTTPS URL](/gateway/stable-https-url).
</Note>

## Modes

`gateway.tailscale.mode`:

| Mode            | Behavior                                                                    |
| --------------- | --------------------------------------------------------------------------- |
| `serve`         | Tailnet-only Serve via `tailscale serve`. The gateway stays on `127.0.0.1`. |
| `funnel`        | Public HTTPS via `tailscale funnel`. Requires a shared password.            |
| `off` (default) | No Tailscale automation.                                                    |

Status and audit output use **Tailscale exposure** for this OpenClaw Serve/Funnel mode. `off` means OpenClaw is not managing Serve or Funnel. It does not mean the local Tailscale daemon is stopped or logged out.

## Config examples

### Tailnet-only (Serve)

```json5
{
  gateway: {
    bind: "loopback",
    tailscale: { mode: "serve" },
  },
}
```

Open: `https://<magicdns>/` (or your configured `gateway.controlUi.basePath`)

Managed Serve also claims a separate tailnet-only HTTPS port for isolated
widgets, such as Canvas documents and MCP Apps. The port matches
`mcp.apps.sandboxPort` (by default, the Gateway port plus one). Tailnet grants or
ACLs must allow that HTTPS port as well as the main UI port. The sandbox route
serves only the isolated sandbox, not the Gateway UI or API. OpenClaw releases
the claim when the Gateway stops.

If the sandbox HTTPS port is already in use, OpenClaw leaves the existing route
alone. The main UI remains available, but widgets that need the isolated host
show an error with a Retry button instead of loading over managed Serve. Choose
a free sandbox port or configure a dedicated sandbox origin manually, then
restart. If you added a manual Serve route for the sandbox port before this
feature, remove it or keep your explicit `mcp.apps.sandboxOrigin`.

An explicit `mcp.apps.sandboxOrigin` takes precedence over the automatic
sandbox route. Setting or removing it while the Gateway runs releases or claims
the automatic route without a restart. Local access, externally managed proxies,
and Funnel retain their existing behavior.

### Tailnet-only (bind to Tailnet IP)

Use this to have the gateway listen directly on the Tailnet IP, with no Serve/Funnel:

```json5
{
  gateway: {
    bind: "tailnet",
    auth: { mode: "token", token: "your-token" },
  },
}
```

Connect a native or CLI client from another Tailnet device:

- WebSocket: `ws://<tailscale-ip>:18789`

The browser Control UI can create and sign device identity over the direct plain-HTTP address using pure-JavaScript Ed25519. With token/password auth, the shared secret still does not replace browser device identity.

Plain HTTP remains a downgraded transport: identity signing does not encrypt the page, shared secret, or Gateway traffic. Prefer Tailscale Serve for HTTPS. See [Insecure HTTP](/web/control-ui/connect-and-pair#insecure-http).

Loading the Control UI from the Tailnet address itself is a private same-origin request and needs no `gateway.controlUi.allowedOrigins` entry. Public or cross-origin browser deployments need an allowed origin.

<Note>
When a bindable Tailnet IPv4 is present, the Gateway also requires `http://127.0.0.1:18789` for authenticated same-host clients. If no Tailnet address is available at startup, it falls back to loopback only. Restart after Tailscale becomes available to add direct Tailnet access. Neither path adds LAN or public exposure.
</Note>

### Public internet (Funnel + shared password)

```json5
{
  gateway: {
    bind: "loopback",
    tailscale: { mode: "funnel" },
    auth: { mode: "password", password: "replace-me" },
  },
}
```

Prefer `OPENCLAW_GATEWAY_PASSWORD` over committing a password to disk.

The Funnel URL also remains usable from devices inside the tailnet. Tailscale marks public
requests as Funnel traffic but sends tailnet peers through its Serve identity path instead.
OpenClaw recognizes both paths on its dedicated listener and still requires the configured
Funnel password.

## Headscale and external HTTPS

[Headscale](https://headscale.net/stable/) coordinates Tailscale clients. Its
login URL needs a valid HTTPS certificate. Choose the control server when
enrolling the client, before starting the Gateway:

```bash
tailscale up --login-server=https://headscale.example.com
tailscale status
```

OpenClaw uses the client's existing network connection; it does not enroll the
client or select its control server. On a host with a Tailscale network interface,
the [direct Tailnet bind](/gateway/tailscale#tailnet-only-bind-to-tailnet-ip) works with standard
token or password auth.

For a private HTTPS dashboard with your own certificate, leave OpenClaw's
Serve/Funnel automation off and use an HTTPS reverse proxy:

```text
Headscale-connected browser
  -> private tailnet address:443
  -> HTTPS reverse proxy
  -> Gateway at 127.0.0.1:18789
```

1. Point a hostname such as `openclaw.example.com` at the Gateway host's tailnet
   address. Keep the proxy reachable only through the private network.
2. Obtain a certificate for that hostname and configure the proxy to forward
   HTTP and WebSocket traffic to `http://127.0.0.1:18789`. ACME DNS-01 validation
   can issue a certificate without a public HTTP listener.
3. Configure the Gateway as below, set `OPENCLAW_GATEWAY_TOKEN` in its service
   environment to a persistent random secret, and restart the Gateway.

```json5
{
  gateway: {
    bind: "loopback",
    tailscale: { mode: "off" },
    auth: { mode: "token" },
    trustedProxies: ["127.0.0.1"],
    controlUi: {
      allowedOrigins: ["https://openclaw.example.com"],
    },
  },
}
```

This example trusts a same-host proxy connecting over IPv4 loopback. For a proxy
on another host, use its actual immediate source address and a Gateway listener
it can reach. The proxy must overwrite forwarded headers, including
`X-Forwarded-For` with the original client's tailnet address and
`X-Forwarded-Proto` with `https`. See [reverse proxy configuration](/gateway/security/network-exposure#reverse-proxy-configuration).

Keep token or password authentication enabled. This route uses ordinary Gateway
auth; it does not gain managed Serve identity-header auth from
`gateway.auth.allowTailscale`.

### Containers and Kubernetes

A userspace Tailscale sidecar does not create a bindable tailnet interface in the
Gateway container. Keep the Gateway on loopback and put the TLS proxy in the same
pod or shared network namespace. Forward the sidecar's tailnet TCP port `443` to
the proxy's loopback TLS listener. Preserve the original client address across
that TCP hop, for example with PROXY protocol supported by both the forwarder
and proxy, before setting `X-Forwarded-For`.

Persist the Tailscale client's state and make its state directory writable and
owned by its runtime user. In Kubernetes, [cert-manager DNS-01](https://cert-manager.io/docs/configuration/acme/dns01/)
can provide the hostname's certificate. Mount the certificate Secret as a
directory, not a `subPath`, and configure the proxy to reload renewed
certificates. See [Kubernetes deployment](/install/kubernetes).

TCP forwarding configuration is not a port firewall. Userspace Tailscale can also
forward connections to other local listeners, including port `18789`. Use
Headscale access controls to restrict peers and ports when required.

### Verify access and pair the browser

From another Headscale-connected device:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://openclaw.example.com/
```

Expect `200` and a valid certificate without `--insecure`. Open the same URL in
the browser, authenticate with your Gateway token, and complete device approval
on the Gateway host:

```bash
openclaw devices list
openclaw devices approve <requestId>
```

Verify that the pending request belongs to your browser before approving it.
See [Control UI pairing](/web/control-ui/connect-and-pair).

Headscale's HTTPS Serve capabilities depend on its version and certificate
configuration. Check [Headscale feature compatibility](https://headscale.net/stable/about/features/)
before choosing managed Serve. Tailscale Funnel depends on Tailscale's public
ingress infrastructure and is not provided by Headscale.

## CLI examples

```bash
openclaw gateway --tailscale serve
openclaw gateway --tailscale funnel --auth password
```

## Auth

`gateway.auth.mode` controls the handshake:

| Mode              | Use case                                                                            |
| ----------------- | ----------------------------------------------------------------------------------- |
| `none`            | Private ingress only                                                                |
| `token` (default) | Shared token via `OPENCLAW_GATEWAY_TOKEN` or config                                 |
| `password`        | Shared secret via `OPENCLAW_GATEWAY_PASSWORD` or config                             |
| `trusted-proxy`   | Identity-aware reverse proxy; see [Trusted Proxy Auth](/gateway/trusted-proxy-auth) |

When `gateway.auth.mode` is unset, a resolved password selects password mode. Without one, token is the default. If both `gateway.auth.token` and `gateway.auth.password` are configured, set the mode explicitly.

When token mode has no credential, loopback startup generates a runtime-only token without writing it to config. A separate `openclaw qr` command still needs usable configured or supplied token/password authentication. That startup-only token does not configure pairing. See [QR auth resolution](/cli/qr).

### Tailscale identity headers (Serve only)

When `tailscale.mode: "serve"` and `gateway.auth.allowTailscale` is `true`, Control UI/WebSocket auth can use Tailscale identity headers (`tailscale-user-login`) instead of a token/password. OpenClaw verifies the header by resolving the request's `x-forwarded-for` address via the local Tailscale daemon (`tailscale whois`) and matching it to the header login before accepting it. A request only qualifies when it reaches OpenClaw's dedicated managed-Tailscale listener with Tailscale's `x-forwarded-for`, `x-forwarded-proto`, and `x-forwarded-host` headers. Those headers never establish managed Serve provenance or tokenless auth on the ordinary Gateway listener.

This tokenless flow assumes the gateway host is trusted. If untrusted local code may run on the same host, set `gateway.auth.allowTailscale: false` and require token/password auth instead.

Scope of the bypass:

- Applies to the Control UI WebSocket auth surface and read-only `GET`/`HEAD` requests for Control UI profile avatars. Other HTTP API endpoints (`/v1/*`, `/tools/invoke`, `/api/channels/*`, etc.) never use Tailscale identity-header auth. They always follow the gateway's normal HTTP auth mode.
- For Control UI operator sessions that already carry browser device identity, a verified Tailscale identity skips the bootstrap-token/QR pairing round trip.
- A native app that reconnects through Serve with its paired device token keeps the verified Tailscale identity, so [named operator roles](/gateway/operator-scopes) apply to that person.
- It does not bypass device identity itself: device-less clients are still rejected, and node-role connections still go through normal pairing and auth checks.

### Externally managed Serve and Funnel

You can point a native Tailscale Serve or Funnel route at the ordinary Gateway listener when another service owns the route. Configure the route's immediate source narrowly in `gateway.trustedProxies`, and check that it overwrites or safely rebuilds `X-Forwarded-For`. OpenClaw then treats the request as generic `trusted-proxy` ingress, uses the forwarded client address for rate limits, and applies the configured gateway auth mode normally. Because Funnel is public, Gateway-protected routes reject externally managed Funnel ingress when `gateway.auth.mode` is `none`. Configure token, password, or trusted-proxy authentication. The aggregate health, readiness, and startup checks retain their existing unauthenticated responses, without exposing detailed readiness or startup data. See [Health and readiness](/gateway/health).

This compatibility path does not grant managed Tailscale semantics. `gateway.auth.allowTailscale` cannot provide tokenless auth. OpenClaw does not call `tailscale whois`. It does not own or clean up the external route. Without an explicitly trusted source and a valid non-loopback forwarded client address, Gateway-authenticated routes fail with `proxy_attribution_required`. If the proxy connects over loopback, adding `127.0.0.1` to `trustedProxies` explicitly trusts same-host processes to supply proxy attribution. Keep token or password auth enabled unless every process on the host belongs to the same trust boundary.

## Notes

- Tailscale Serve/Funnel requires the `tailscale` CLI installed and logged in.
- Ordinary `openclaw doctor` checks the configured local Serve/Funnel backend before maintenance and repair prompts. It names stopped, logged-out, approval-pending, starting, or unavailable backends and prints the next action. This prerequisite check does not enable Tailscale, change routes, or modify exposure/authentication settings. Update-driven Doctor defers this advisory until ordinary Doctor runs after the update, because shipped updaters restrict candidate config reads; repairs remain best effort. A running backend alone does not prove the Serve/Funnel route or Gateway is ready.
- `tailscale.mode: "funnel"` refuses to start unless auth mode is `password`, to avoid public exposure.
- OpenClaw holds Serve/Funnel as a foreground Tailscale claim. Gateway startup normally succeeds only after the claim is active, and stopping or losing the Gateway releases it automatically. If Serve explicitly reports that it is not enabled on the tailnet, including when it waits for enablement until the startup deadline, OpenClaw confirms claim cleanup, warns, and keeps the authenticated loopback Gateway available. Remote Serve access remains unavailable; configuration and tailnet policy are unchanged. Restore the intended Serve policy and restart the Gateway to retry. Funnel denials, unknown failures, cancellation, and unconfirmed cleanup still stop startup.
- Stopping during startup releases the claim before readiness. If Tailscale requires `sudo -n`, cleanup uses `sudo -n /bin/kill` for the process group OpenClaw started.
- Tailscale operator access (`sudo tailscale set --operator=$USER`) is usually enough for a proxy. If another Serve route uses a file path or Unix socket, Tailscale checks that handler too. Even a configured operator can receive a `must be root` error. OpenClaw retries once with `sudo -n`. If that fails, check `tailscale serve status --json` for other handlers and review the Gateway user's permissions with the host administrator.
- If an active foreground claim exits, for example during a Tailscale daemon restart, OpenClaw withdraws its published origin and retries the same managed backend with exponential backoff from about one second to one minute. The authenticated local Gateway remains available. A successful replacement republishes the origin without restarting the Gateway. Recovery stops if another owner holds the HTTPS port; that route remains untouched. Gateway shutdown cancels pending recovery and releases any replacement claim before completing.
- With managed ingress enabled, startup can adopt a predecessor background HTTPS root route on its managed port. It adopts the route when the target is exactly `http://127.0.0.1:<configured-gateway-port>`, or the equivalent `localhost` URL with an optional trailing slash. Startup then replaces the route with the dedicated managed listener and logs the adoption. Routes to other targets, or roots sharing their port with other handlers or hostnames, remain untouched. Startup reports the conflicting HTTPS port and recovery guidance. Doctor leaves externally managed configuration unchanged.
- Named Tailscale Services are not supported by managed ingress because Tailscale requires them to run as persistent background routes. Existing `gateway.tailscale.serviceName` installs must run `openclaw doctor --fix`. Doctor disables managed ingress and removes the key. Inspect the retained Service route, clear it with `tailscale serve clear <service-name>`, then enable device Serve with `gateway.tailscale.mode: "serve"` if desired.
- Older releases could advertise an externally configured default HTTPS Serve route that targeted a `gateway.bind: "lan"` listener. That route does not automatically gain trusted ingress provenance. Run `openclaw doctor` to inspect it. Doctor leaves the configuration unchanged, because it cannot prove who owns the route. The route may belong to the current Tailscale hostname and be stale from an older OpenClaw release. If you confirm that, remove only its root handler with `tailscale serve --yes --https=443 --set-path=/ off` or `tailscale funnel --yes --https=443 --set-path=/ off`. Then configure `gateway.bind: "loopback"` plus `gateway.tailscale.mode: "serve"` manually, and restart the Gateway. If another service must retain ownership, leave managed Tailscale ingress off and use the explicit `trustedProxies` compatibility path above.
- `gateway.tailscale.preserveFunnel: true` is a deprecated migration guard. It detects an externally configured `tailscale funnel` route before reapplying Serve. If that route still targets the ordinary Gateway listener, OpenClaw leaves it unchanged and warns because the route is not managed ingress. Gateway-authenticated routes work only through the explicit `trustedProxies` compatibility path above and continue to require the configured auth. Plugin-authenticated webhook routes such as Google Chat and SMS keep using their own signature and auth checks. To migrate, first configure a durable `gateway.auth.password` (prefer a SecretRef) or `OPENCLAW_GATEWAY_PASSWORD`. Set `gateway.auth.mode` to `password`. Run `openclaw config set gateway.tailscale.mode funnel`. Then run `openclaw config unset gateway.tailscale.preserveFunnel`.
- `gateway.bind: "tailnet"` uses a direct Tailnet bind (no HTTPS, no Serve/Funnel) plus required local `127.0.0.1` when a Tailnet IPv4 is available. Otherwise it falls back to loopback only.
- `gateway.bind: "auto"` uses `0.0.0.0` in detected containers and prefers loopback otherwise. Use `tailnet` to limit direct network exposure to the Tailnet while retaining same-host loopback access.
- The main Serve/Funnel route exposes the **Gateway Control UI + WS**. Nodes connect over that same WS endpoint. [Portals](/gateway/portals#managed-private-tailscale-serve) allocate separate private Serve HTTPS ports; they never inherit Funnel exposure. Tailnet grants or ACLs must allow the portal ports as well as the Gateway port. Externally managed routes do not automatically allocate portal ingress.

### Tailscale prerequisites and limits

- Serve requires HTTPS enabled for your tailnet. The CLI prompts if it is missing.
- Tailnet Serve traffic injects Tailscale identity headers. Public Funnel traffic uses a Funnel
  marker instead, while tailnet access to the same Funnel URL follows the Serve identity path.
- OpenClaw-managed Serve/Funnel proxy to a dedicated `127.0.0.1:<ephemeral-port>` listener while ordinary local clients keep the configured Gateway port. Startup stops rather than sharing listener provenance, and the foreground claim releases the route when its Gateway owner disappears.
- When the Gateway starts at boot before the local Tailscale daemon has connected (`tailscale status` reports `NoState` or `Starting`, or the daemon is not accepting connections yet), the managed claim waits up to 90 seconds for it, logging progress. Any other daemon state stops startup immediately.
- A daemon reporting `Stopped` still prevents Gateway startup. Completed failures with that explicit status do not trigger channel crash-loop suppression after the Tailscale connection is restored. OpenClaw never starts a deliberately stopped Tailscale daemon. Unknown startup failures and unclean exits retain the normal breaker protection.
- Hostname discovery accepts status output up to 16 MiB, including peer lists on large tailnets. If discovery fails, the Gateway logs a warning and keeps its active Serve/Funnel claim, but managed portals remain unavailable. Check `tailscale status --json` on the Gateway host, resolve the reported error, and restart the Gateway to publish its hostname.
- Funnel requires Tailscale v1.38.3+, MagicDNS, HTTPS enabled, and a funnel node attribute.
- Funnel only supports ports `443`, `8443`, and `10000` over TLS.
- Funnel on macOS requires the open-source Tailscale app variant.

## Recover an orphaned foreground claim

Older Gateways could leave a foreground Tailscale claim running after a forced
shutdown or an interrupted sudo-backed start. Updating fixes cleanup for new
claims but does not automatically remove existing claims with unproven ownership.

If startup reports an occupied HTTPS port, run `tailscale serve status --json`.
Check `Foreground` for the reported session, hostname, path, and proxy target.
On macOS or Linux, inspect candidate CLI processes with
`ps -axo pid,ppid,args | grep '[t]ailscale'`. Confirm which process created that
route before stopping it with `kill -TERM <confirmed-pid>` (or `sudo kill -TERM <confirmed-pid>` for a root process). Tailscale status does
not report the claimant PID. A backend listener PID or an orphaned parent alone
does not prove ownership. If another application owns the claim, leave it alone
and keep OpenClaw managed ingress off until you resolve the conflict.

Verify that the foreground session disappears from `tailscale serve status
--json`, then restart the Gateway. `tailscale serve --https=443 --set-path=/ off`
removes a background Web handler. It does not release a foreground claim.

## Browser control (remote Gateway + local browser)

To run the Gateway on one machine but drive a browser on another, run a **node host** on the browser machine. Keep both machines on the same tailnet. The Gateway proxies browser actions to the node. No separate control server or Serve URL is needed.

Avoid Funnel for browser control. Treat node pairing like operator access.

## Learn more

- Tailscale Serve overview: [https://tailscale.com/kb/1312/serve](https://tailscale.com/kb/1312/serve)
- `tailscale serve` command: [https://tailscale.com/kb/1242/tailscale-serve](https://tailscale.com/kb/1242/tailscale-serve)
- Tailscale Funnel overview: [https://tailscale.com/kb/1223/tailscale-funnel](https://tailscale.com/kb/1223/tailscale-funnel)
- `tailscale funnel` command: [https://tailscale.com/kb/1311/tailscale-funnel](https://tailscale.com/kb/1311/tailscale-funnel)

## Related

- [Remote access](/gateway/remote)
- [Discovery](/gateway/discovery)
- [Authentication](/gateway/authentication)
