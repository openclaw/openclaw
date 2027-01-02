---
summary: "Integrated Tailscale Serve/Funnel for the Gateway dashboard"
read_when:
  - Exposing the Gateway Control UI outside localhost
  - Automating tailnet or public dashboard access
title: "Tailscale"
---

OpenClaw can set up Tailscale **Serve** (your tailnet only) or **Funnel** (public) for the Control UI and WebSocket. The Gateway stays on loopback, and Tailscale provides HTTPS.

<Note>
For step-by-step setup, see [Give your Gateway a stable HTTPS URL](/gateway/stable-https-url).
</Note>

## Modes

| `gateway.tailscale.mode` | Behavior                                                                               |
| ------------------------ | -------------------------------------------------------------------------------------- |
| `serve`                  | HTTPS on your tailnet only.                                                            |
| `funnel`                 | Public HTTPS. Requires `gateway.auth.mode: "password"`, or the Gateway does not start. |
| `off` (default)          | OpenClaw does not manage Tailscale.                                                    |

`openclaw status` shows this setting as **Tailscale exposure**. It does not show whether Tailscale itself is running.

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

Open `https://<magicdns>/`, or your configured `gateway.controlUi.basePath`.

Serve also uses a second HTTPS port for isolated widgets, such as canvas documents and MCP Apps. The port is `mcp.apps.sandboxPort`, by default the Gateway port plus one. Allow it in your tailnet policy too. If another service uses that port, widgets show an error with a **Retry** button while the main UI works. Choose a free port, or set `mcp.apps.sandboxOrigin` to your own URL, then restart.

### Tailnet-only (bind to Tailnet IP)

The Gateway listens directly on the tailnet IP, without HTTPS:

```json5
{
  gateway: {
    bind: "tailnet",
    auth: { mode: "token", token: "your-token" },
  },
}
```

Connect from another tailnet device with `ws://<tailscale-ip>:18789`. The browser Control UI works too, but plain HTTP does not encrypt the page or your token. Prefer Serve. See [Insecure HTTP](/web/control-ui/connect-and-pair#insecure-http).

The Gateway also listens on `127.0.0.1:18789`. If Tailscale is not connected at startup, it listens there only; restart it once Tailscale is up.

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

Prefer `OPENCLAW_GATEWAY_PASSWORD` to a password in config. Devices on your tailnet can use the Funnel URL too, with the same password.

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

If `gateway.auth.mode` is unset, a configured password selects password mode; otherwise token is used. If both a token and a password are configured, set the mode explicitly.

If token mode has no token, a loopback Gateway creates one for that run only. `openclaw qr` cannot use it, so set a token or password first. See [QR auth resolution](/cli/qr).

### Tailscale identity headers (Serve only)

With `tailscale.mode: "serve"` and `gateway.auth.allowTailscale: true`, people on your tailnet can open the Control UI without a token or password. OpenClaw checks the `tailscale-user-login` header against `tailscale whois`. This is on by default with token auth.

It covers:

- The Control UI WebSocket, profile pictures, and [your own background, theme art and installed plugin, tool and provider icons](/gateway/protocol/auth).
- Browser sessions with a device identity, which skip the pairing step.
- Native apps with a paired device token. [Operator roles](/gateway/operator-scopes) apply to that person.

It does not cover HTTP API endpoints (`/v1/*`, `/tools/invoke`, `/api/channels/*`), node connections, or clients without a device identity.

<Warning>
This trusts every process on the Gateway host. If untrusted code may run there, set `gateway.auth.allowTailscale: false`.
</Warning>

### Externally managed Serve and Funnel

You can run your own Serve or Funnel route to the normal Gateway port. OpenClaw treats it like any reverse proxy:

- Add the address the route connects from to `gateway.trustedProxies`, and check that it overwrites `X-Forwarded-For`. Without this, requests fail with `proxy_attribution_required`.
- Use token, password, or trusted-proxy auth. Tailscale sign-in without a token does not work here. With auth mode `none`, requests from Funnel are rejected.
- Trusting `127.0.0.1` also trusts every process on the host, so keep auth on.
- OpenClaw does not create or remove the route.

<a id="notes" />

## Tailscale prerequisites and limits

- The `tailscale` CLI must be installed and logged in on the Gateway host.
- Serve needs HTTPS enabled for your tailnet.
- Funnel needs Tailscale 1.38.3 or newer, MagicDNS, HTTPS, and the funnel node attribute. It supports ports `443`, `8443`, and `10000` only. On macOS it needs the open-source Tailscale app.
- [Portals](/gateway/portals#managed-private-tailscale-serve) use their own Serve ports and are never public. Allow those ports in your tailnet policy.
- Named Tailscale Services are not supported. If you set `gateway.tailscale.serviceName`, run `openclaw doctor --fix`, clear the route with `tailscale serve clear <service-name>`, then set `gateway.tailscale.mode: "serve"`.

## Troubleshooting

Run `openclaw doctor` first. It reports when Tailscale is stopped, logged out, or waiting for approval, and tells you what to do.

| Symptom                                                         | Fix                                                                                                              |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Gateway does not start and Tailscale is `Stopped` or logged out | Connect Tailscale, then start the Gateway. At boot, the Gateway waits up to 90 seconds for Tailscale to connect. |
| Gateway runs, but warns that Serve is not enabled               | Enable Serve for your tailnet, then restart the Gateway. Local access works meanwhile.                           |
| Permission or `sudo` error                                      | Run `sudo tailscale set --operator=$USER` as the Gateway's user.                                                 |
| `must be root` even for an operator                             | Another Serve route points to a file or socket. Find it with `tailscale serve status --json`.                    |
| HTTPS port is in use                                            | See [Free an occupied HTTPS port](#free-an-occupied-https-port).                                                 |
| Portals are unavailable                                         | Check `tailscale status --json` on the Gateway host, fix the error, and restart the Gateway.                     |

If Tailscale restarts, OpenClaw reconnects the route by itself.

<a id="recover-an-orphaned-foreground-claim" />

### Free an occupied HTTPS port

OpenClaw does not replace a route it did not create. Run `tailscale serve status --json` to see what uses the port.

**A background route** stays after its program stops. If it is an old OpenClaw route, remove it:

```bash
tailscale serve --yes --https=443 --set-path=/ off
# or, for Funnel
tailscale funnel --yes --https=443 --set-path=/ off
```

**A foreground route** appears under `Foreground` and belongs to a running process. On macOS or Linux:

1. Find the process with `ps -axo pid,ppid,args | grep '[t]ailscale'`.
2. Confirm that it created that route. Do not stop another application's process.
3. Stop it with `kill -TERM <confirmed-pid>`, or with `sudo` for a root process.

Then set `gateway.bind: "loopback"` and `gateway.tailscale.mode: "serve"`, and restart the Gateway.

### Migrate from `preserveFunnel`

`gateway.tailscale.preserveFunnel: true` is deprecated. It leaves an existing Funnel route unchanged, and that route then works only as an [externally managed route](#externally-managed-serve-and-funnel). To switch to a managed Funnel:

1. Set `OPENCLAW_GATEWAY_PASSWORD` or `gateway.auth.password`, and set `gateway.auth.mode` to `password`.
2. Run:

   ```bash
   openclaw config set gateway.tailscale.mode funnel
   openclaw config unset gateway.tailscale.preserveFunnel
   ```

3. Restart the Gateway.

## Browser control (remote Gateway + local browser)

To control a browser on another machine, run a [node host](/tools/browser/remote) there and keep both machines on the same tailnet. You do not need a second Serve URL. Do not use Funnel for browser control, and treat node pairing like operator access.

## Learn more

- Tailscale Serve overview: [https://tailscale.com/kb/1312/serve](https://tailscale.com/kb/1312/serve)
- `tailscale serve` command: [https://tailscale.com/kb/1242/tailscale-serve](https://tailscale.com/kb/1242/tailscale-serve)
- Tailscale Funnel overview: [https://tailscale.com/kb/1223/tailscale-funnel](https://tailscale.com/kb/1223/tailscale-funnel)
- `tailscale funnel` command: [https://tailscale.com/kb/1311/tailscale-funnel](https://tailscale.com/kb/1311/tailscale-funnel)

## Related

- [Remote access](/gateway/remote)
- [Discovery](/gateway/discovery)
- [Authentication](/gateway/authentication)
