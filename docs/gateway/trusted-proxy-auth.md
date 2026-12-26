---
summary: "Delegate gateway authentication to a trusted reverse proxy (Pomerium, Caddy, nginx + OAuth)"
title: "Trusted proxy auth"
sidebarTitle: "Trusted proxy auth"
read_when:
  - Running OpenClaw behind an identity-aware proxy
  - Setting up Pomerium, Caddy, or nginx with OAuth in front of OpenClaw
  - Fixing WebSocket 1008 unauthorized errors with reverse proxy setups
  - Deciding where to set HSTS and other HTTP hardening headers
---

<Warning>
**Security-sensitive feature.** This mode delegates authentication entirely to your reverse proxy. Misconfiguration can expose your Gateway to unauthorized access. Read this page carefully before enabling.
</Warning>

## When to use

Use it when all of these hold:

- An **identity-aware proxy** (Pomerium, Caddy + OAuth, nginx + oauth2-proxy, Traefik + forward auth) authenticates every user and passes identity in a header.
- The proxy is the only path to the Gateway.

It also fixes WebSocket `1008 unauthorized` errors where browsers can't pass tokens.

## When NOT to use

- Your proxy doesn't authenticate users (just a TLS terminator or load balancer).
- Any path to the Gateway bypasses the proxy.
- You're unsure whether the proxy strips or overwrites forwarded headers.
- You only need personal single-user access. Use Tailscale Serve + loopback instead.

<a id="how-it-works" />

## Configuration

```json5
{
  gateway: {
    // Trusted-proxy auth expects the proxy's source IP to be non-loopback by default
    bind: "lan",

    // CRITICAL: Only add your proxy's IP(s) here
    trustedProxies: ["10.0.0.1", "172.17.0.1"],

    auth: {
      mode: "trusted-proxy",
      identityScopes: {
        "admin@company.org": ["operator.admin"],
      },
      trustedProxy: {
        // Header containing authenticated user identity (required)
        userHeader: "x-forwarded-user",

        // Optional: headers that MUST be present (proxy verification)
        requiredHeaders: ["x-forwarded-proto", "x-forwarded-host"],

        // Optional: restrict to specific users (empty = allow all)
        allowUsers: ["nick@example.com", "admin@company.org"],

        // Optional: allow a same-host loopback proxy after explicit opt-in
        allowLoopback: false,

        // Optional: let authenticated proxy users enroll UI devices and upgrade scopes
        deviceAutoApprove: {
          enabled: false,
          scopes: ["operator.read", "operator.write", "operator.approvals", "operator.questions"],
        },
      },
    },
  },
}
```

The Gateway checks each request in this order:

1. The source IP must match `gateway.trustedProxies`, and the client-address headers must resolve to a non-loopback client. Otherwise it rejects with `proxy_attribution_required`. Plugin-authenticated webhook routes may still handle the request, using the socket address for limits.
2. The proxy must overwrite `X-Forwarded-For`. With `gateway.allowRealIpFallback = true`, `X-Real-IP` is accepted when `X-Forwarded-For` is absent; enable this only if the proxy removes client-supplied `X-Real-IP`.
3. Loopback sources (`127.0.0.1`, `::1`) need `allowLoopback = true` and the loopback address in `trustedProxies` (`trusted_proxy_loopback_source`).
4. Other addresses of the Gateway host itself are rejected (`trusted_proxy_local_interface_source`, or `trusted_proxy_local_interface_check_failed` when the check cannot run).
5. `requiredHeaders` and `userHeader` must be present and non-blank.
6. `allowUsers`, if non-empty, must include the user.

<Warning>
With `allowLoopback`, any local process that can connect to the Gateway can impersonate the proxy by sending identity headers. Enable it only when the proxy is the sole local listener for user traffic, direct Gateway access is firewalled, and you trust local processes. The proxy must strip or overwrite client-supplied identity headers; required headers alone do not distinguish it from another process.
</Warning>

**Local clients.** Clients that bypass the proxy should use `gateway.auth.password` / `OPENCLAW_GATEWAY_PASSWORD`. `openclaw gateway status` uses that password automatically without `--url`. Update and restart health checks can also reuse the CLI's existing paired device credentials. A loopback request that carries `Forwarded`, any `X-Forwarded-*`, `X-Real-IP`, or Tailscale identity headers does not count as local. While OpenClaw ID is on (`gateway.openclawId.enabled`), the same applies to Cloudflare Access identity headers, `Remote-User`, `X-Remote-User`, and the configured `userHeader` and `requiredHeaders`; see [access coexistence](/gateway/remote#openclaw-id-alongside-existing-access).

**Browser origins.** Omit `gateway.controlUi.allowedOrigins` to use `gateway.publicOrigin`, or set an explicit list that overrides it. Browser OAuth sign-in uses the HTTPS `gateway.publicOrigin`, even when the proxy rewrites `Host`; another allowlisted origin does not qualify as a callback address. Operator MCP sign-in requires administrator access.

### Configuration reference

| Key                                                   | Type                       | Default                                                                           | Meaning                                                                                                                                                                                                                                                     |
| ----------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway.trustedProxies`                              | `string[]`                 | Required                                                                          | Proxy IPs or CIDRs to trust. IPv4 ranges may use the mapped IPv6 form (`::ffff:10.0.0.0/104` equals `10.0.0.0/8`). `::ffff:0:0/96` covers all of IPv4, including loopback, which still needs `allowLoopback`. Native IPv6 peers never match a mapped range. |
| `gateway.auth.mode`                                   | `string`                   | Required                                                                          | Must be `"trusted-proxy"`.                                                                                                                                                                                                                                  |
| `gateway.auth.identityScopes`                         | `record<string, string[]>` | None                                                                              | Session-only operator scopes per verified identity. Unknown scope names fail validation. See [per-identity scope grants](#per-identity-scope-grants).                                                                                                       |
| `gateway.auth.trustedProxy.userHeader`                | `string`                   | Required                                                                          | Header with the authenticated user identity.                                                                                                                                                                                                                |
| `gateway.auth.trustedProxy.requiredHeaders`           | `string[]`                 | None                                                                              | Additional headers that must be present.                                                                                                                                                                                                                    |
| `gateway.auth.trustedProxy.allowUsers`                | `string[]`                 | Empty                                                                             | Allowed users; empty allows all authenticated users. Email-shaped identities (containing `@`) match case-insensitively, others exactly.                                                                                                                     |
| `gateway.auth.trustedProxy.allowLoopback`             | `boolean`                  | `false`                                                                           | Allow a same-host loopback proxy.                                                                                                                                                                                                                           |
| `gateway.auth.trustedProxy.deviceAutoApprove.enabled` | `boolean`                  | `false`                                                                           | Auto-approve operator devices. See [automatic device approval](#automatic-device-approval).                                                                                                                                                                 |
| `gateway.auth.trustedProxy.deviceAutoApprove.scopes`  | `string[]`                 | `["operator.read", "operator.write", "operator.approvals", "operator.questions"]` | Maximum scopes for an auto-approved device.                                                                                                                                                                                                                 |
| `gateway.auth.trustedProxy.narrowToDeviceGrant`       | `boolean`                  | `false`                                                                           | Connect approved CLI and TUI devices within their grant. See [approved CLI and TUI grants](#approved-cli-and-tui-grants).                                                                                                                                   |

### Configure with the wizard

Run `openclaw configure --section gateway` and select **Trusted Proxy**. If an address or range includes loopback, the wizard shows the security warning and asks whether to allow loopback authentication. **Yes** saves `gateway.auth.trustedProxy.allowLoopback: true`. **No** (the default for a new configuration) leaves it unset, or revokes it when reconfiguring, and loopback proxy requests fail with `trusted_proxy_loopback_source`. `deviceAutoApprove` is preserved.

### Changes that apply without a restart

With live configuration reload, changes to `gateway.trustedProxies`, `gateway.allowRealIpFallback`, `gateway.auth.allowTailscale`, `gateway.auth.identityScopes`, and `gateway.auth.trustedProxy` apply without a restart. Clients may need to reconnect; accepted runs continue. Removing an identity from `allowUsers`, disabling its auth method, or changing its own scope grant applies from its next message or run. The exception is a changed scope grant when no roles are set up: the person's automations keep the access they were last saved with. To stop one, edit, switch off, or delete it, or use roles. See [Who a job runs as](/automation/cron-jobs/managing-jobs#who-a-job-runs-as). After you put an identity back in `allowUsers`, its chats and automations work again, except that automations that came due in the meantime can stay off. To stop an automation for good, turn it off or delete it.

## Enterprise browser delegation

OpenClaw Enterprise (OCE) can authorize each browser request without copying its user roster into `allowUsers`. When native browser access is enabled for an OCE-managed Agent, OCE generates these `gateway.auth.trustedProxy` settings and mounts the credential file in the Gateway. No manual configuration is required:

```json5
{
  userHeader: "x-occ-identity",
  delegation: {
    credentialFile: "/var/run/openclaw/browser-delegation/browser-key",
  },
}
```

The file contains 64 lowercase hexadecimal characters (32 random bytes). The proxy sends:

| Header              | Value                                                                                     |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `x-occ-browser-key` | The credential file's value.                                                              |
| `x-occ-identity`    | The verified subject: the fixed prefix `oce:v1:` and 64 lowercase hexadecimal characters. |
| `x-openclaw-scopes` | Exactly `operator.admin` or `operator.sessions.write`.                                    |

- Trusted-source, required-header, and browser-origin checks still apply. Ingress must strip client-supplied copies of these headers.
- Delegated scopes are the maximum authority. Roles and session sharing can narrow them; `identityScopes`, device grants, and `deviceAutoApprove` cannot widen them. Delegated connections never enroll devices or issue device tokens.
- Session-only operators can use authorized sessions and read their own profile, but not administrative methods. Separate profiles do not isolate Agent tools, files, or credentials.
- Each OCE account keeps one Gateway profile, even with several sign-in methods. Keep Gateway storage to keep profiles and attribution.
- Invalid credentials, subjects, or scopes are refused with no fallback to other authentication. Replacing or removing the credential file ends existing connections; reconnect with a current grant.

## Organization co-author defaults

You can import a commit-credit name and email from your identity-aware proxy, including for people without a verified GitHub account. Credit fields never grant access, create sign-in aliases, or prove GitHub account ownership.

```json5
{
  gateway: {
    auth: {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-authenticated-subject",
        gitCoauthor: {
          nameHeader: "x-coauthor-name",
          emailHeader: "x-coauthor-email",
          emailVerifiedHeader: "x-coauthor-email-verified",
        },
      },
    },
  },
}
```

Add this to your existing trust, allowlist, origin, and scope configuration. Name and email must both be present and valid. If configured, `emailVerifiedHeader` must contain exactly `true`; omit the setting only when your organization accepts the proxy's email without a verification claim.

For an OpenClaw Enterprise Agent, set `nameHeader` to `x-occ-git-coauthor-name`, `emailHeader` to `x-occ-git-coauthor-email`, and `emailVerifiedHeader` to `x-occ-git-coauthor-email-verified` in the Agent's `gitCoauthor` configuration. Organization credit is imported only with this exact mapping and a valid signed claim. Sign-in still works without it. The verified name replaces generated profile names, and Settings → Profile shows the SSO email read-only.

For Keycloak with OAuth2 Proxy:

1. Populate each user's name and email, and emit `name`, `email`, and, when required, `email_verified` claims.
2. Configure OAuth2 Proxy to overwrite the three headers from those claims on HTTP requests and WebSocket upgrades, and strip client-supplied copies. Keep the issuer-qualified subject as the principal.
3. Configure the matching `gitCoauthor` header names in OpenClaw and sign in again.
4. Each person must enable **Git co-author credit** before their address is published in commits. Importing claims does not enable it.

Each sign-in refreshes the pair; missing or unverified claims clear it. Removing the mapping returns to the GitHub fallback. Changing it requires a new sign-in and renewed consent. See [Git co-author credit](/concepts/user-model#gateway-profile-and-github-credit).

## Per-identity scope grants

Use `gateway.auth.identityScopes` to give verified users additional operator scopes without widening their persistent device grant:

```json5
{
  gateway: {
    auth: {
      mode: "trusted-proxy",
      identityScopes: {
        "admin@example.com": ["operator.admin"],
        "operator@example.com": ["operator.read", "operator.write"],
      },
      trustedProxy: {
        userHeader: "x-forwarded-user",
      },
    },
  },
}
```

The key is the verified trusted-proxy identity or Tailscale WhoIs login. Email matching is case-insensitive; other identities match exactly. On each connection, OpenClaw adds these scopes to the device's scopes, then applies any `x-openclaw-scopes` cap.

Grants are session-only and create no pairing records. Token, password, and no-auth connections never receive one. Each grant writes an `info` security log record with the identity, added scopes, method, and connection id, so keep `logging.level` at `info` or more verbose. This log is separate from the [activity audit ledger](/gateway/audit).

## Automatic device approval

Trusted-proxy auth can use the proxy identity to approve new browser and native UI operator devices and same-key scope upgrades:

```json5
{
  gateway: {
    auth: {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-forwarded-user",
        allowUsers: ["operator@example.com"],
        deviceAutoApprove: {
          enabled: true,
          scopes: ["operator.read", "operator.write", "operator.approvals", "operator.questions"],
        },
      },
    },
  },
}
```

- **Who qualifies:** connections authenticated through `trusted-proxy` by a user that passes `allowUsers`. Token, password, Tailscale, and unauthenticated connections never do.
- **What qualifies:** browser operator devices (Control UI, WebChat), native macOS, Linux, iOS, and Android clients in UI mode with a signed device identity, and scope upgrades for the same device key. Node connections, role upgrades, and changes to pinned platform or device-family metadata do not. A known device ID with a different key is rejected.
- **Granted scopes:** the requested scopes that are also in `deviceAutoApprove.scopes`. A request without scopes receives the whole list. With the default list, `operator.questions` is added even when an older client does not request it. An [`x-openclaw-scopes`](#control-ui-pairing-behavior) header also limits the **persistent** grant; an empty header yields no scopes.
- **Admin:** `operator.admin` is granted only when you list it. Every proxy-authenticated user can then receive full admin, including requests without scopes. `openclaw security audit` reports the CRITICAL `gateway.trusted_proxy_device_auto_approve_admin` finding, and the Gateway warns at startup. Prefer a targeted [`identityScopes`](#per-identity-scope-grants) admin grant.

<Warning>
This delegates operator device enrollment to the reverse-proxy identity. A compromised proxy account can enroll a persistent device with every configured scope. Keep the Gateway reachable only through the proxy, require strong proxy authentication, overwrite identity headers, and use a narrow `allowUsers` list.
</Warning>

## Approved CLI and TUI grants

An administrator can approve a CLI or TUI device for fewer scopes than its client requests, for example a guest with only `operator.sessions.write`. By default, each such connection files a scope-upgrade request. Set `narrowToDeviceGrant` to connect within the approved grant instead:

```json5
{
  gateway: {
    auth: {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-forwarded-user",
        narrowToDeviceGrant: true,
      },
    },
  },
}
```

- The connection receives only scopes in both the request and the grant, with no pairing request or audit entry. A request that shares no scope with the grant still files the upgrade request.
- It applies only to operator devices whose paired key matches and that send no browser `Origin`.
- The TUI also receives and stores a device token, as the CLI already does. When [named operator roles](/gateway/operator-scopes#named-operator-roles) are enforced, a human identified by the proxy receives none but still connects within the grant.
- Set `gateway.roles.default` only to limit people across all their devices.

<Warning>
The device token authenticates a direct Gateway connection without the proxy identity until it is revoked. Keep the proxy as the only ingress, and run `openclaw devices remove <deviceId>` when a guest's access ends. `openclaw security audit` reports `gateway.trusted_proxy_narrow_to_device_grant` while the option is on.
</Warning>

## Control UI pairing behavior

Browsers attach a device identity on every origin, including plain HTTP. A first connection is approved by [`deviceAutoApprove`](#automatic-device-approval), or once on the Gateway host. Only browsers that cannot supply a device identity connect without one; their requested scopes are cleared to `[]`, and they receive only a matching `identityScopes` grant.

If methods fail with `missing scope` after connecting, reload so the browser pairs its device identity, or approve the pending request. See [Control UI insecure HTTP](/web/control-ui/connect-and-pair#insecure-http).

If the proxy sends `x-openclaw-scopes` on the WebSocket upgrade, it caps both device requests and final session scopes; it never grants scopes. Scope implications hold: an `operator.write` grant with an `operator.read` header keeps read access.

Your proxy policy and `allowUsers` are the effective access control, so keep Gateway ingress locked to trusted proxy IPs.

Custom WebSocket clients, including `client.mode: "backend"`, are not Control UI sessions. Use device identity/pairing, the reserved direct-local `client.id: "gateway-client"` backend helper path, or the [admin HTTP RPC plugin](/plugins/admin-http-rpc).

## Operator scopes header

On HTTP API requests, callers may declare operator scopes with a comma-separated `x-openclaw-scopes` header, for example `x-openclaw-scopes: operator.read,operator.write`. On WebSocket upgrades the header is only a [cap](#control-ui-pairing-behavior).

| Header                                      | Result                                                                                                                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Present                                     | The declared scopes apply.                                                                                                                                  |
| Present but empty                           | **No** operator scopes.                                                                                                                                     |
| Absent, HTTP APIs                           | The defaults: `operator.admin`, `operator.read`, `operator.write`, `operator.approvals`, `operator.questions`, `operator.pairing`, `operator.talk.secrets`. |
| Absent, gateway-auth **plugin HTTP routes** | `operator.write` only.                                                                                                                                      |

Send the header to narrow a request, or when a plugin route needs more than write scope. Browser-origin HTTP requests must still pass `gateway.controlUi.allowedOrigins` (or deliberate Host-header fallback mode).

## TLS termination and HSTS

Use one TLS termination point and apply HSTS there.

<Tabs>
  <Tab title="Proxy TLS termination (recommended)">
    Set the header at the proxy for your domain. OpenClaw can stay on HTTP behind it.

    ```text
    Strict-Transport-Security: max-age=31536000; includeSubDomains
    ```

  </Tab>
  <Tab title="Gateway TLS termination">
    If OpenClaw itself serves HTTPS directly (no TLS-terminating proxy), set:

    ```json5
    {
      gateway: {
        tls: { enabled: true },
        http: {
          securityHeaders: {
            strictTransportSecurity: "max-age=31536000; includeSubDomains",
          },
        },
      },
    }
    ```

    `strictTransportSecurity` accepts a string header value, or `false` to disable explicitly.

  </Tab>
</Tabs>

### Rollout guidance

- Start with a short max age (for example `max-age=300`), then increase it (for example `max-age=31536000`) once traffic is validated.
- Add `includeSubDomains` only if every subdomain is HTTPS-ready.
- Use preload only if your full domain set meets its requirements.

## Proxy setup examples

Cloudflare Access is covered end to end, including the tunnel and node routes, in
[Cloudflare Tunnel and Access](/gateway/cloudflare-access).

<AccordionGroup>
  <Accordion title="Pomerium">
    Pomerium passes identity in `x-pomerium-claim-email` (or other claim headers) and a JWT in `x-pomerium-jwt-assertion`.

    ```json5
    {
      gateway: {
        bind: "lan",
        trustedProxies: ["10.0.0.1"], // Pomerium's IP
        auth: {
          mode: "trusted-proxy",
          trustedProxy: {
            userHeader: "x-pomerium-claim-email",
            requiredHeaders: ["x-pomerium-jwt-assertion"],
          },
        },
      },
    }
    ```

    Pomerium config snippet:

    ```yaml
    routes:
      - from: https://openclaw.example.com
        to: http://openclaw-gateway:18789
        policy:
          - allow:
              or:
                - email:
                    is: nick@example.com
        pass_identity_headers: true
    ```

  </Accordion>
  <Accordion title="Caddy with OAuth">
    Caddy with the `caddy-security` plugin can authenticate users and pass identity headers.

    ```json5
    {
      gateway: {
        bind: "lan",
        trustedProxies: ["10.0.0.1"], // Caddy/sidecar proxy IP
        auth: {
          mode: "trusted-proxy",
          trustedProxy: {
            userHeader: "x-forwarded-user",
          },
        },
      },
    }
    ```

    Caddyfile snippet:

    ```caddy
    openclaw.example.com {
        authenticate with oauth2_provider
        authorize with policy1

        reverse_proxy openclaw:18789 {
            header_up X-Forwarded-User {http.auth.user.email}
        }
    }
    ```

  </Accordion>
  <Accordion title="nginx + oauth2-proxy">
    oauth2-proxy authenticates users and passes identity in `x-auth-request-email`.

    ```json5
    {
      gateway: {
        bind: "lan",
        trustedProxies: ["10.0.0.1"], // nginx/oauth2-proxy IP
        auth: {
          mode: "trusted-proxy",
          trustedProxy: {
            userHeader: "x-auth-request-email",
          },
        },
      },
    }
    ```

    nginx config snippet:

    ```nginx
    location / {
        auth_request /oauth2/auth;
        auth_request_set $user $upstream_http_x_auth_request_email;

        proxy_pass http://openclaw:18789;
        proxy_set_header X-Auth-Request-Email $user;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
    }
    ```

  </Accordion>
  <Accordion title="Traefik with forward auth">
    ```json5
    {
      gateway: {
        bind: "lan",
        trustedProxies: ["172.17.0.1"], // Traefik container IP
        auth: {
          mode: "trusted-proxy",
          trustedProxy: {
            userHeader: "x-forwarded-user",
          },
        },
      },
    }
    ```
  </Accordion>
</AccordionGroup>

## Mixed token configuration

Gateway startup rejects trusted-proxy auth if a shared token is also configured (`gateway.auth.token` or `OPENCLAW_GATEWAY_TOKEN`), because the token would bypass the proxy identity. The error is like `gateway auth mode is trusted-proxy, but a shared token is also configured`. Remove the shared token, or set `gateway.auth.mode` to `"token"`.

Internal callers can use `gateway.auth.password` / `OPENCLAW_GATEWAY_PASSWORD` instead. Token fallback is not supported.

## Restrict a separate Gateway to one owner

Use a [separate Gateway](/gateway/security/trust-model) when one owner needs a different trust boundary. A separate workspace, or a Gateway process under the same OS user, does not isolate credentials and state.

- The proxy must reject every other user **before forwarding any HTTP request or WebSocket upgrade**, on all routes including plugin routes. Do not create an unprotected node route.
- Bind that policy to a verified immutable identity, such as an issuer-qualified OIDC subject, overwrite `userHeader` with it, and set `allowUsers` to the same value as a second check. The Gateway compares the header text; it does not verify a JWT or make an email immutable.
- Do not rely on `allowUsers` alone to revoke access. Paired devices and bootstrap credentials have their own WebSocket authentication, and existing connections need explicit revocation.
- For a proxy-only Gateway, omit token and password configuration and their environment variables, and keep `allowLoopback: false` when the proxy has a separate address.
- The host administrator remains trusted.

## Security checklist

- [ ] **Proxy is the only path**: the Gateway port is firewalled from everything else, including when `gateway.auth.password` is set for internal callers.
- [ ] **trustedProxies is minimal**: only your proxy IPs, not entire subnets.
- [ ] **Loopback is deliberate**: `allowLoopback` is on only for a same-host proxy.
- [ ] **Proxy overwrites headers**: it overwrites (not appends) `x-forwarded-*` and rebuilds `X-Forwarded-For` with the original non-loopback client address.
- [ ] **TLS termination**: users connect via HTTPS.
- [ ] **Browser origins are configured**: `gateway.publicOrigin`, or an explicit `gateway.controlUi.allowedOrigins`.
- [ ] **allowUsers is set** (recommended).
- [ ] **No shared token** is configured.
- [ ] **Device auto-approval is deliberate**: its scope list is non-admin and minimal.

## Security audit

`openclaw security audit` always flags trusted-proxy auth with a **critical** finding, `gateway.trusted_proxy_auth`, as a reminder that the proxy owns your security. It also checks for missing `trustedProxies` or `userHeader`, empty `allowUsers`, and enabled `allowLoopback`, device auto-approval, or `narrowToDeviceGrant`. Control UI origin findings apply too. See [security audit checks](/gateway/security/audit-checks).

## Troubleshooting

### Control UI says Proxy authentication required

The Gateway is reachable but rejected proxy authentication or the forwarded identity. `AUTH_IDENTITY_HEADER_REQUIRED` means a required proxy header was missing or blank.

Open the proxy or SSO dashboard URL and sign in there instead of visiting the Gateway's loopback URL. If the error persists, ask the administrator to verify identity headers on **WebSocket upgrade requests** and that your account is permitted.

A Gateway token cannot replace proxy authentication. Do not send identity headers from the browser, broaden `trustedProxies`, or remove `allowUsers` as a workaround.

<AccordionGroup>
  <Accordion title="trusted_proxy_untrusted_source">
    The request didn't come from an IP in `gateway.trustedProxies`. Check for a changed container IP or a load balancer in front of the proxy. Find actual IPs with `docker inspect` or `kubectl get pods -o wide`.
  </Accordion>
  <Accordion title="trusted_proxy_loopback_source">
    The request came from `127.0.0.1` / `::1`. Choose one:

    - For internal same-host clients, use a local password.
    - Route through a non-loopback proxy address in `gateway.trustedProxies`.
    - For a deliberate same-host proxy, set `gateway.auth.trustedProxy.allowLoopback = true`, keep the loopback address in `gateway.trustedProxies`, and make sure the proxy overwrites identity headers.

  </Accordion>
  <Accordion title="trusted_proxy_local_interface_source / trusted_proxy_local_interface_check_failed">
    The source IP is one of the Gateway host's own non-loopback addresses, or the interface check itself failed. Either a host process bypasses the proxy, or the proxy shares the Gateway's network namespace. Route proxy traffic through an address the Gateway host does not own, or use `allowLoopback` for a genuine same-host proxy.
  </Accordion>
  <Accordion title="trusted_proxy_user_missing">
    The user header was empty or missing. Check that the user is signed in at the proxy, that the proxy passes identity headers, and that the header name is spelled correctly.
  </Accordion>
  <Accordion title="trusted_proxy_missing_header_*">
    A required header wasn't present. Check the proxy configuration and whether something in the chain strips it.
  </Accordion>
  <Accordion title="trusted_proxy_access_invalid / trusted_proxy_access_user_mismatch / trusted_proxy_access_keys_unavailable">
    Only with [Cloudflare Access JWT verification](/gateway/cloudflare-access#verify-the-access-jwt) on. `invalid`: the `cf-access-jwt-assertion` is not signed by the configured team, is for another application (`audience`), or has expired; check `issuer` and `audience`. `user_mismatch`: the user header differs from the assertion's signed email, so something other than Access set it. `keys_unavailable`: the Gateway could not load usable keys from `<issuer>/cdn-cgi/access/certs` and has no cached set younger than 24 hours. Check outbound HTTPS and the issuer's certs response.
  </Accordion>
  <Accordion title="trusted_proxy_user_not_allowed">
    The user is authenticated but not in `allowUsers`. Sign in with a permitted account or ask the Gateway administrator to review the intended access policy. Do not remove the allowlist as a connectivity workaround.
  </Accordion>
  <Accordion title="trusted_proxy_no_proxies_configured / trusted_proxy_config_missing">
    `gateway.auth.mode` is `"trusted-proxy"` but `gateway.trustedProxies` is empty, or `gateway.auth.trustedProxy` itself is missing. Every request is rejected until both are set.
  </Accordion>
  <Accordion title="trusted_proxy_origin_not_allowed">
    The browser `Origin` did not pass Control UI origin checks. Add the exact origin to `gateway.controlUi.allowedOrigins`. Avoid wildcards, and set `gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback=true` only if you deliberately use Host-header fallback.
  </Accordion>
  <Accordion title="Connection succeeds but methods report missing scope">
    `chat.history`, `sessions.list`, or `models.list` fails with `missing scope: operator.read`.

    - **Control UI without a device identity:** reload the dashboard so the browser pairs (works over HTTP too), or add an `identityScopes` grant.
    - **Custom automation:** use device identity/pairing, the reserved direct-local `gateway-client` path, or [admin HTTP RPC](/plugins/admin-http-rpc).
    - **Narrow `x-openclaw-scopes` on the WebSocket upgrade:** widen it. An empty value yields no scopes.
    - Do not add the retired `gateway.controlUi.dangerouslyDisableDeviceAuth` key; it is ignored and `openclaw doctor --fix` removes it.

  </Accordion>
  <Accordion title="WebSocket still failing">
    Make sure the proxy supports WebSocket upgrades (`Upgrade: websocket`, `Connection: upgrade`), passes identity headers on upgrade requests, and has no separate auth path for WebSockets.
  </Accordion>
</AccordionGroup>

## Migration from token auth

1. Configure the proxy to authenticate users and pass headers, and test it independently with curl.
2. Update OpenClaw config with trusted-proxy auth and remove the shared token.
3. Restart the Gateway.
4. Test WebSocket connections from the Control UI.
5. Run `openclaw security audit` and review findings.

## Related

- [Configuration](/gateway/configuration) — config reference
- [Operator scopes](/gateway/operator-scopes) — roles, scopes, and approval checks
- [Remote access](/gateway/remote) — other remote access patterns
- [Security](/gateway/security) — full security guide
- [Tailscale](/gateway/tailscale) — simpler alternative for tailnet-only access
- [Security audit checks](/gateway/security/audit-checks) — the catalog entry for the trusted-proxy findings
