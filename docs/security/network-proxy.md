---
summary: "How to route OpenClaw runtime HTTP and WebSocket traffic through an operator-managed filtering proxy"
title: "Network proxy"
read_when:
  - You want defense-in-depth against SSRF and DNS rebinding attacks
  - Configuring an external forward proxy for OpenClaw runtime traffic
---

OpenClaw can send its HTTP and WebSocket traffic through a forward proxy that you run. This optional protection gives you one place to control and log outbound traffic, and helps against SSRF and DNS rebinding because the proxy checks the destination when it connects.

OpenClaw does not ship, start, configure, or certify a proxy.

## Configuration

```bash
openclaw config set proxy.proxyUrl http://127.0.0.1:3128
openclaw gateway install --force
openclaw gateway start
```

| Key                  | Type                                 | Default        | Notes                                                                                                                         |
| -------------------- | ------------------------------------ | -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `proxy.proxyUrl`     | string                               | unset          | `http://` or `https://` forward proxy URL. Setting it turns routing on. URL credentials are redacted from snapshots and logs. |
| `proxy.enabled`      | boolean                              | unset          | Set to `false` to keep the URL stored without using it.                                                                       |
| `proxy.tls.caFile`   | string                               | unset          | CA bundle for an `https://` proxy endpoint signed by a private CA.                                                            |
| `proxy.loopbackMode` | `gateway-only` \| `proxy` \| `block` | `gateway-only` | See [Gateway loopback mode](#gateway-loopback-mode).                                                                          |

For a foreground run, you can use an environment variable instead. `proxy.proxyUrl` takes precedence:

```bash
OPENCLAW_PROXY_URL=http://127.0.0.1:3128 openclaw gateway run
```

To use the variable with an installed service, put it in `$OPENCLAW_STATE_DIR/.env` (default `~/.openclaw/.env`), then reinstall the service. A restart alone does not pick it up.

### Remote PDFs and images

To route only HTTPS downloads by `pdf` and `view_image`, set
`tools.media.remoteProxyUrl` to an HTTP or HTTPS forward proxy URL.
Leave it unset to keep the existing download route. This setting does not
change model requests, local file access, or sandbox restrictions.

If managed routing is active (for example, through `proxy.proxyUrl` or
`OPENCLAW_PROXY_URL`), leave `tools.media.remoteProxyUrl` unset. With both
enabled, `pdf` and `view_image` reject remote downloads before connecting.

Use a trusted proxy that checks the destination after DNS resolution and
blocks private networks. OpenClaw still applies the configured SSRF policy
to the requested URL and redirects. The explicit proxy requires HTTPS targets
and rejects redirects to plain HTTP. A failed download does not retry directly.

### HTTPS proxy endpoint with a private CA

```yaml
proxy:
  proxyUrl: https://proxy.corp.example:8443
  tls:
    caFile: /etc/openclaw/proxy-ca.pem
```

`proxy.tls.caFile` verifies only the proxy's own certificate. If a TLS-inspection system re-signs destination certificates, set `NODE_EXTRA_CA_CERTS` before OpenClaw starts; it makes the whole process trust that CA.

## How routing works

With a proxy URL set, these commands use the proxy: `openclaw gateway run`, `openclaw node run`, `openclaw agent --local`, `openclaw chat`, `openclaw terminal`, `openclaw tui --local`, and bare `openclaw` when it opens onboarding or the local TUI. Plugin HTTP clients cannot bypass it with their own Node agents.

HTTPS destinations go through a `CONNECT` tunnel, so your proxy must support `CONNECT`. An `https://` proxy URL encrypts the connection to the proxy itself.

While managed routing is active, OpenClaw ignores your `no_proxy`/`NO_PROXY` values. Without it, environment-only proxy routing honors them, and lowercase takes precedence.

### Gateway loopback mode

`proxy.loopbackMode` controls traffic to `localhost` and literal loopback IPs. LAN, tailnet, private-network, and public hosts always use the proxy, and SSRF checks still apply.

| Mode                     | Behavior                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway-only` (default) | Loopback HTTP and WebSocket traffic connects directly, including Gateway, browser CDP, health checks, and the native Codex inference relay. |
| `proxy`                  | Loopback traffic goes through the proxy. A remote proxy resolves `127.0.0.1`/`localhost` against itself, so this can break local listeners. |
| `block`                  | OpenClaw denies Gateway control-plane, browser CDP, and guarded local-provider loopback connections. Other requests use the proxy.          |

<Warning>
In `gateway-only` mode, child processes get `no_proxy`/`NO_PROXY` set to `127.0.0.1,localhost,localhost.,::1,127.0.0.0/8`. Some child HTTP clients ignore the bare `::1` form and send `http://[::1]:port` requests, with their headers, to your proxy. Use `127.0.0.1` or `localhost` for local services that must stay direct. The other modes clear both variables.
</Warning>

### WebChat or Codex fails after upgrading

`502 Bad Gateway`, `Handshake not finished`, or `stream disconnected before completion` for a `127.0.0.1` Responses URL means the native Codex relay (added in 2026.9.4) is going through your proxy. Run `openclaw doctor` to test loopback, check `openclaw config get proxy`, and restore the default mode:

```bash
openclaw config set proxy.loopbackMode gateway-only
openclaw gateway restart
```

If an older version still fails, update it. As a temporary workaround, set `proxy.enabled` to `false`, point `HTTP_PROXY`/`HTTPS_PROXY` to your proxy, set `NO_PROXY=127.0.0.1,localhost,::1` in the Gateway service environment, and restart the Gateway.

### Containers

`openclaw --container ...` passes `OPENCLAW_PROXY_URL` into the container. The URL must be reachable from there, so loopback URLs are rejected unless you set `OPENCLAW_CONTAINER_ALLOW_LOOPBACK_PROXY_URL=1`.

## Related proxy terms

| Setting or command                   | Purpose                                                                                            |
| ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `proxy.*`                            | Outbound proxy for OpenClaw traffic (this page)                                                    |
| `gateway.auth.mode: "trusted-proxy"` | Inbound reverse-proxy sign-in. See [Trusted proxy auth](/gateway/trusted-proxy-auth)               |
| `openclaw proxy`                     | Proxy validation, and a local debug proxy. See [openclaw proxy](/cli/proxy)                        |
| `tools.web.fetch.useTrustedEnvProxy` | Lets an env proxy resolve DNS for `web_fetch`. See [Web fetch](/tools/web-fetch#trusted-env-proxy) |
| Channel or provider proxy settings   | Override one transport. Prefer the managed proxy for central control                               |

## Validating the proxy

Your proxy's destination policy is the security boundary. OpenClaw cannot check it for you. Configure the proxy to:

- Listen only on loopback or a private trusted interface that only OpenClaw can reach.
- Resolve destinations itself and block by IP at connect time, for plain HTTP and `CONNECT`.
- Reject bypasses for loopback, private, link-local, metadata, multicast, reserved, and documentation ranges.
- Avoid hostname allowlists unless you fully trust DNS resolution.
- Log destination, decision, status, and reason, but never request bodies, authorization headers, cookies, or other secrets.

Keep the policy under version control and review changes as security-sensitive. Validate from the same host, container, and service account that runs OpenClaw:

```bash
openclaw proxy validate --proxy-url http://127.0.0.1:3128
openclaw proxy validate --proxy-url https://proxy.corp.example:8443 --proxy-ca-file /etc/openclaw/proxy-ca.pem
```

| Flag                     | Purpose                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------- |
| `--proxy-url <url>`      | Validate this URL instead of the one in config or env.                                   |
| `--proxy-ca-file <path>` | CA bundle for an HTTPS proxy endpoint.                                                   |
| `--allowed-url <url>`    | Destination expected to succeed (repeatable).                                            |
| `--denied-url <url>`     | Destination expected to be blocked (repeatable).                                         |
| `--apns-reachable`       | Also check an APNs tunnel. `403 InvalidProviderToken` means it reached Apple and passes. |
| `--apns-authority <url>` | Override the APNs authority checked with `--apns-reachable`.                             |
| `--timeout-ms <ms>`      | Per-request timeout.                                                                     |
| `--json`                 | Machine-readable output.                                                                 |

By default, `https://example.com/` must succeed and a temporary loopback server must be blocked. The command exits `1` on any failure and redacts proxy credentials.

A custom `--denied-url` fails on any HTTP response, and also on a transport error, because OpenClaw cannot tell a proxy denial from another failure. See [`openclaw proxy`](/cli/proxy).

To check by hand, the first request should succeed and the proxy should block the others:

```bash
curl -x http://127.0.0.1:3128 https://example.com/
curl -x http://127.0.0.1:3128 http://127.0.0.1/
curl -x http://127.0.0.1:3128 http://169.254.169.254/
```

## Recommended blocked destinations

OpenClaw does not enforce these in your proxy. Add any other metadata hosts or reserved ranges your cloud provider documents.

| Range or host                                                                        | Why to block                                      |
| ------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `127.0.0.0/8`, `localhost`, `localhost.localdomain`                                  | IPv4 loopback                                     |
| `::1/128`                                                                            | IPv6 loopback                                     |
| `0.0.0.0/8`, `::/128`                                                                | Unspecified / this-network addresses              |
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`                                      | RFC 1918 private networks                         |
| `169.254.0.0/16`, `fe80::/10`                                                        | Link-local, including common cloud metadata paths |
| `169.254.169.254`, `metadata.google.internal`                                        | Cloud metadata services                           |
| `100.64.0.0/10`                                                                      | Carrier-grade NAT shared address space            |
| `198.18.0.0/15`, `2001:2::/48`                                                       | Benchmarking ranges                               |
| `192.0.0.0/24`, `192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`, `2001:db8::/32` | Special-use and documentation ranges              |
| `224.0.0.0/4`, `ff00::/8`                                                            | Multicast                                         |
| `240.0.0.0/4`                                                                        | Reserved IPv4                                     |
| `fc00::/7`, `fec0::/10`                                                              | IPv6 local/private ranges                         |
| `100::/64`, `2001:20::/28`                                                           | IPv6 discard and ORCHIDv2 ranges                  |
| `64:ff9b::/96`, `64:ff9b:1::/48`                                                     | NAT64 prefixes with embedded IPv4                 |
| `2002::/16`, `2001::/32`                                                             | 6to4 and Teredo with embedded IPv4                |
| `::/96`, `::ffff:0:0/96`                                                             | IPv4-compatible and IPv4-mapped IPv6              |

## Limits

This covers JavaScript HTTP and WebSocket clients, plus direct APNs. It is not an OS-level network sandbox.

- **IRC is not proxied.** It uses raw TCP/TLS. Set `channels.irc.enabled: false` if all egress must use the proxy.
- **Raw `net`, `tls`, and `http2` sockets, native addons, and other programs** may bypass the proxy unless they honor proxy environment variables. OpenClaw's own child CLIs inherit the proxy settings.
- **The debug proxy's direct upstream forwarding** is off while the managed proxy is active. Enable it only for approved local diagnostics.

## Related

- [Threat model](/security/THREAT-MODEL-ATLAS)
- [Security](/gateway/security)
- [Proxy](/cli/proxy)
