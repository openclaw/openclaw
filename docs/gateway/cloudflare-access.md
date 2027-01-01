---
summary: "Publish a loopback Gateway through a Cloudflare Tunnel and authenticate every client with Cloudflare Access"
read_when:
  - You want a public HTTPS Gateway URL without opening a port
  - You want Cloudflare Access (SSO) to authenticate the Control UI
  - Your CLI, TUI, or nodes get HTTP 302 from a Cloudflare-fronted Gateway
title: "Cloudflare Tunnel and Access"
---

Publish the Gateway through a Cloudflare Tunnel and let Cloudflare Access sign people in before they reach OpenClaw. The Gateway stays on loopback, so you open no ports.

Choose this when you want a stable public HTTPS URL with single sign-on. Alternatives are [Tailscale](/gateway/tailscale) and an [SSH tunnel](/gateway/remote).

## Before you begin

- A Cloudflare account with the zone for your hostname, and Cloudflare Zero Trust enabled.
- `cloudflared` installed on the Gateway host, and on any machine that will use the CLI.
- A running Gateway on `127.0.0.1:18789` with `gateway.bind: "loopback"`.
- Familiarity with [trusted-proxy auth](/gateway/trusted-proxy-auth), which this topology uses.

## How the pieces fit

```text
browser / CLI / node  ->  Cloudflare Access (identity)  ->  Tunnel  ->  127.0.0.1:18789
```

Access signs the user in and adds identity headers. The Gateway trusts those headers from the local tunnel.

<Warning>
Other programs on the Gateway host can also send those headers. Turn on [Access JWT verification](#verify-the-access-jwt), or run only trusted software on that host.
</Warning>

## Step 1: Route the tunnel to loopback

Add an ingress rule mapping your hostname to the Gateway port, then run `cloudflared`
as a service on the Gateway host:

```yaml
tunnel: <tunnel-id>
credentials-file: /root/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: gateway.example
    service: http://localhost:18789
  - service: http_status:404
```

See Cloudflare's own documentation for creating the tunnel and DNS record.

## Step 2: Protect the hostname with Access

Create an Access application for `gateway.example` with a policy that allows your users. Access adds two headers that the Gateway reads:

- `cf-access-authenticated-user-email` — the signed-in user.
- `cf-access-jwt-assertion` — a signed proof of the sign-in.

### Email-code sign-in

One-time PIN sign-in matches a person by verified email. It does not give them GitHub credit. Limit the Access policy to the people you want, because Access decides who gets this far.

### OIDC sign-in and existing people

Configure an Access policy that admits your users through that identity provider, for example with a role claim. A GitHub organization policy does not admit people who sign in through another OIDC provider.

OpenClaw checks the identity with Cloudflare and matches the person by email. The same email keeps the person's profile and role. A different email must already be linked to that person. The identity provider must verify email ownership.

### Verified GitHub credit through OIDC

An OIDC provider can also supply a verified GitHub account, so that people get public credit for their work. This is off by default:

```json5
{
  gateway: {
    auth: {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "cf-access-authenticated-user-email",
        requiredHeaders: ["cf-access-jwt-assertion"],
        cloudflareAccessOidc: {
          issuer: "https://example.cloudflareaccess.com",
          providerId: "your-access-identity-provider-id",
          githubAccountIdClaim: "https://openclaw.ai/github-account-id",
        },
      },
    },
  },
}
```

| Key                    | Value                                                                              |
| ---------------------- | ---------------------------------------------------------------------------------- |
| `issuer`               | Your Access team origin, without a trailing slash.                                 |
| `providerId`           | The identity provider's ID in Access, not its name.                                |
| `githubAccountIdClaim` | The claim that holds the numeric GitHub account ID as a string, such as `"12345"`. |

1. Make sure the provider verifies that the person owns the GitHub account.
2. Configure Access to forward the [custom OIDC claim](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/generic-oidc/#custom-oidc-claims).
3. Sign in again and check that the claim appears under `oidc_fields` in `/cdn-cgi/access/get-identity`. OpenClaw reads `custom` only when `oidc_fields` is absent.

If the claim is missing or invalid, or the GitHub lookup fails, the person still signs in by email, without GitHub credit. If your policy requires GitHub access, email sign-in does not satisfy it.

If the GitHub account already belongs to another profile, an administrator must link the email with `users.linkEmail`. OpenClaw never merges profiles by itself. See [Gateway profiles and GitHub credit](/concepts/user-model#gateway-profile-and-github-credit).

## Step 3: Trust those headers in the Gateway

`allowLoopback` is required because `cloudflared` connects from `127.0.0.1`.

```json5
{
  gateway: {
    bind: "loopback",
    publicOrigin: "https://gateway.example",
    trustedProxies: ["127.0.0.1", "::1"],
    auth: {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "cf-access-authenticated-user-email",
        requiredHeaders: ["cf-access-jwt-assertion"],
        allowLoopback: true,
      },
    },
  },
}
```

This checks only that both headers are present. It does not verify the signature.

`publicOrigin` sets the address used in session links. It is also the allowed browser origin unless you set `controlUi.allowedOrigins`, which replaces it. For profiles, roles, and GitHub setup, see [Multiplayer: production deployment](/start/multiplayer#production-deployment).

### Verify the Access JWT

Add `cloudflareAccessJwt` to check the signature on every request. It is off by default.

```json5
{
  gateway: {
    auth: {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "cf-access-authenticated-user-email",
        requiredHeaders: ["cf-access-jwt-assertion"],
        allowLoopback: true,
        cloudflareAccessJwt: {
          issuer: "https://example.cloudflareaccess.com",
          audience: "your-application-aud-tag",
        },
      },
    },
  },
}
```

| Key        | Value                                                                           |
| ---------- | ------------------------------------------------------------------------------- |
| `issuer`   | Your team domain, without a trailing slash.                                     |
| `audience` | The Application Audience (AUD) tag from the Access application's overview page. |

OpenClaw then takes the user from the signed `email` claim, and the user header must match it. Expiry allows 60 seconds of clock skew. The Gateway needs outbound access to `<issuer>/cdn-cgi/access/certs`; if that fails, the last signing keys work for up to 24 hours.

| Error                                   | Meaning                                                       |
| --------------------------------------- | ------------------------------------------------------------- |
| `trusted_proxy_access_invalid`          | The assertion is forged, expired, or for another application. |
| `trusted_proxy_access_user_mismatch`    | The user header does not match the signed email.              |
| `trusted_proxy_access_keys_unavailable` | The Gateway cannot get the signing keys.                      |

You cannot combine this with [enterprise browser delegation](/gateway/trusted-proxy-auth). Nodes that use an Access service token are not affected.

## Step 4: Decide how nodes and workers get in

Access also protects the routes that nodes use. Choose one of these options.

**Recommended: give the node an Access service token.** Add a Service Auth policy to the
application, then on the node host:

```bash
export CF_ACCESS_CLIENT_ID="<client-id>"
export CF_ACCESS_CLIENT_SECRET="<client-secret>"
openclaw connect https://gateway.example/j/<code> --service
```

`openclaw connect` saves these as env SecretRefs under `gateway.cloudflareAccess.clientId` and `clientSecret`. See [Node CLI](/cli/node). Each node needs both values before it can join.

**Alternative: exempt two routes.** Allow `/j/*` and `/__openclaw__/worker` without Access, with WebSocket upgrades enabled on the worker route. Join links then work without extra values, but both routes are public. They are protected only by short-lived credentials. See [Nodes](/nodes/node-host#gateway-deployments-that-cannot-host-nodes).

If you do neither, `openclaw connect` fails because the request is redirected to the Access login page.

These exemptions do not authenticate the main Gateway WebSocket used by mobile
setup codes. With a hostname-only Gateway URL, that socket uses `/`, which is
also the Control UI root. Do not bypass Access for `/` or `/*` to make mobile
pairing work; that also removes Access protection from the Control UI.

## Step 5: Connect each client

**Control UI.** Open `https://gateway.example` and sign in through Access.

If Access expires while a chat is open, new images and files may stop loading. The Control UI tries to renew access by itself. If it cannot, it shows **Sign in to continue loading content**. Choose **Sign in**, finish in the new tab, and return. Your conversation and draft stay open.

**CLI and TUI.** Configure `gateway.remote.edgeAuth` as described in [Remote access](/gateway/remote#gateway-behind-an-identity-aware-proxy), then run `cloudflared access login https://gateway.example`. Run it again when the token expires.

**Nodes.** Follow the choice made in step 4.

**iOS app.** In Gateway settings, scan the QR code to start connecting
automatically, or paste the setup code and tap **Connect**. If prompted to sign
in to your website, tap **Continue**. Sign in through the app's browser, tap
**Done**, then tap **Continue** again to authorize the native connection.
Signing in with Safari alone does not authorize the app.
Normal Gateway pairing and permissions still apply after Access succeeds.
See [iOS Cloudflare Access sign-in](/platforms/ios#cloudflare-access-sign-in) for
reconnection, expiry, and sign-out behavior. Existing service headers or WARP
connections do not need another prompt when the connection check already succeeds.

## Verify

```bash
openclaw tui
```

The TUI should reach `wss://gateway.example` and show `connected`. If it reports `device pairing required`, Access worked. Approve the device in the Control UI under Settings → Devices, or run `openclaw devices approve --latest` on the Gateway host and then the command it prints.

## Production readiness

- Keep `gateway.bind: "loopback"`. A wider bind lets people bypass Access.
- Keep `trustedProxies` limited to loopback.
- `trustedProxy.deviceAutoApprove` pairs devices automatically for anyone who passes Access, with the scopes you list. Enable it only if you accept that.

## Troubleshooting

| Symptom                                                             | Cause and fix                                                                                                                                     |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway rejected websocket upgrade (HTTP 302)` from the CLI or TUI | Access intercepted the upgrade. Configure `gateway.remote.edgeAuth`; see [Remote access](/gateway/remote#gateway-behind-an-identity-aware-proxy). |
| Browser works, `openclaw connect` fails                             | Node routes are still behind Access. Apply one of the options in step 4.                                                                          |
| `Exec provider ... exited with code 1`                              | The exec secret provider runs with a scrubbed environment; `cloudflared` needs `passEnv: ["HOME"]` to read its cached token.                      |
| `secrets.providers.*.command must not be a symlink`                 | Point `command` at the resolved binary, not a package-manager symlink.                                                                            |
| Gateway starts but every request is anonymous                       | `allowLoopback` is unset, so headers from the local `cloudflared` are ignored.                                                                    |

## Related

- [Remote access](/gateway/remote)
- [Trusted-proxy auth](/gateway/trusted-proxy-auth)
- [Nodes](/nodes)
- [Tailscale](/gateway/tailscale)
- [Authentication](/gateway/authentication)
