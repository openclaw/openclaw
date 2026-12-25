---
summary: "Every Gateway rate limit, what it applies to, the error it returns, and which ones you can change"
read_when:
  - A client sees `rate limit exceeded for <method>`, `AUTH_RATE_LIMITED`, or lockout errors
  - You want to tune `gateway.auth.rateLimit`
  - You are checking brute-force protection on an exposed Gateway
title: "Rate limiting"
---

<a id="operational-notes" />

The Gateway has several separate limits. When an error includes a wait time, wait that long before you retry.

| Surface                                 | Default limit                    | Counted by                            | Setting                                   |
| --------------------------------------- | -------------------------------- | ------------------------------------- | ----------------------------------------- |
| Unauthenticated WebSocket connections   | 128 at once                      | Client IP                             | `OPENCLAW_MAX_PREAUTH_CONNECTIONS_PER_IP` |
| Failed logins (token, password, device) | 10 per 60s, then a 5 min lockout | Client IP and credential type         | `gateway.auth.rateLimit`                  |
| Failed logins from a browser            | Same, loopback included          | Client IP, or page origin on loopback | `gateway.auth.rateLimit`                  |
| Failed `/hooks` auth                    | 20 per 60s, then a 60s lockout   | Client IP                             | Fixed                                     |
| Admin write RPCs                        | 30 per 60s for each method       | Device and client IP                  | Fixed                                     |
| ACP session creation                    | 120 per 10s                      | ACP connection process                | Fixed                                     |
| Gateway restarts                        | One per 30s                      | Gateway process                       | Fixed                                     |

Counters are kept in memory and are not shared between Gateways. Restarting the Gateway process clears its counters. The ACP limit resets when the ACP process restarts.

## Unauthenticated WebSocket connections

Each client IP can have **128 open WebSocket connections that have not authenticated yet**. Authenticated clients do not count. Loopback is not exempt.

Over the limit, the Gateway returns HTTP `503` with the body `Too many unauthenticated sockets`. Spread out reconnects so earlier ones can finish.

Clients behind one NAT share a budget. Behind a proxy, the Gateway uses the client IP from `X-Forwarded-For` if the proxy is in `gateway.trustedProxies`. `CF-Connecting-IP` is not used; see [Cloudflare Tunnel and Access](/gateway/cloudflare-access).

To change the limit, set the variable to a positive integer and restart:

```bash
OPENCLAW_MAX_PREAUTH_CONNECTIONS_PER_IP=32 openclaw gateway run
```

## Authentication attempts (pre-auth)

Only _wrong_ credentials count. A missing credential does not. A successful login resets the counter for that credential type. Loopback is exempt by default, so local CLI sessions are not locked out.

During a lockout, connections fail with:

```json
{
  "code": "INVALID_REQUEST",
  "message": "unauthorized: too many failed authentication attempts (retry later)",
  "retryable": true,
  "retryAfterMs": 297000,
  "details": {
    "code": "AUTH_RATE_LIMITED",
    "authReason": "rate_limited",
    "recommendedNextStep": "wait_then_retry"
  }
}
```

Other client IPs are not affected.

| Key                                     | Type      | Default  | Meaning                           |
| --------------------------------------- | --------- | -------- | --------------------------------- |
| `gateway.auth.rateLimit.maxAttempts`    | `number`  | `10`     | Failures allowed in one window.   |
| `gateway.auth.rateLimit.windowMs`       | `number`  | `60000`  | Window length.                    |
| `gateway.auth.rateLimit.lockoutMs`      | `number`  | `300000` | Lockout length.                   |
| `gateway.auth.rateLimit.exemptLoopback` | `boolean` | `true`   | Do not lock out loopback clients. |

Repeated `AUTH_RATE_LIMITED` entries in the log can mean that someone is guessing credentials. See the [exposure runbook](/gateway/security/exposure-runbook).

### Browser-origin connections

Browser connections are never exempt, even on loopback, because a malicious page in your own browser could guess credentials. On loopback, each page origin has its own counter. You cannot change this.

### Unconfigured same-host reverse proxies

If a proxy on the Gateway host is not in `gateway.trustedProxies`, the Gateway cannot tell clients apart and rejects the request. HTTP returns `403` with error type `proxy_attribution_required`; WebSocket auth gives the same reason. Webhooks with their own signature still work.

Add the proxy's address to `gateway.trustedProxies` and make it overwrite the forwarding headers. See [Reverse proxy configuration](/gateway/security/network-exposure#reverse-proxy-configuration). The same applies to [Serve and Funnel routes you manage yourself](/gateway/tailscale#externally-managed-serve-and-funnel).

<Warning>
Do not use a plain TCP forwarder on the Gateway host for remote access. Its traffic looks like a local connection, so it gets the loopback exemption. Use Tailscale, SSH, or an HTTP reverse proxy.
</Warning>

### Webhooks

Failed `/hooks` auth returns HTTP `429 Too Many Requests` with a `Retry-After` header in seconds. Loopback is not exempt. If an integration hits this limit, fix its credentials.

## Control-plane writes (post-auth backstop)

Admin write methods, such as `config.apply`, `config.patch`, `plugins.install`, `plugins.setEnabled`, `plugins.uninstall`, `update.run`, `worktrees.*`, and `gateway.restart.request`, each allow 30 requests per 60 seconds. This stops runaway loops; normal use does not reach it.

HTTP controllers have no device ID, so all controllers behind one IP share a budget. See [External apps](/gateway/external-apps).

```json
{
  "code": "UNAVAILABLE",
  "message": "rate limit exceeded for config.patch; retry after 35s",
  "retryable": true,
  "retryAfterMs": 34539,
  "details": { "method": "config.patch", "limit": "30 per 60s" }
}
```

## ACP session creation

Over the limit, the request fails with this message. There is no `retryAfterMs` field:

```
ACP session creation rate limit exceeded for <method>; retry after <n>s.
```

## Restart cooldown

A restart requested within 30 seconds of the last one is delayed, not rejected.
