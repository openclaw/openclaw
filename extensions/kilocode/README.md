# OpenClaw Kilo Gateway Provider

Official OpenClaw provider plugin for Kilo Gateway.

Install from OpenClaw:

```bash
openclaw plugins install @openclaw/kilocode-provider
openclaw gateway restart
```

See <https://docs.openclaw.ai/providers/kilocode> for setup and configuration.

## Sign-in options

Kilo Gateway offers two sign-in methods. You can use either one, and changing
sign-in methods does not remove the other saved credential.

### Sign in to Kilo Gateway (OAuth)

Choose **Sign in to Kilo Gateway** during setup. On a local machine, OpenClaw
opens your browser for sign-in (PKCE loopback on `127.0.0.1`). You pick your
Personal account or an organization on the Kilo consent screen; OpenClaw binds
the sign-in to that choice and refreshes the short-lived access token
automatically. No `X-KiloCode-OrganizationId` header is sent for OAuth
sign-ins, and OAuth credentials only call the approved Kilo Gateway endpoints
(`https://api.kilo.ai/api/gateway` and `https://ai-gateway.kilo.ai/api/v1`).

A Personal sign-in and an organization sign-in for the same user stay distinct
saved accounts: the subject and organization are encoded together in the
credential's `accountId`, which survives storage and reload. OAuth inference
routes to `https://ai-gateway.kilo.ai/api/v1`; a model still configured with
the legacy default `https://api.kilo.ai/api/gateway` is rewritten to the OAuth
base URL at runtime. API-key routing is unchanged.

On a remote, SSH, or headless host, OpenClaw shows
`https://uts.kiloapps.io/device` and a one-time code instead. Open that page
on any device, enter the code, and approve the sign-in. Never enter a code
that a website or another person gave you. If Kilo rate-limits the code
request (HTTP 429), wait for the interval shown and request a fresh code.

### API key

Choose **Kilo Gateway API key**, pass `--kilocode-api-key`, or set
`KILOCODE_API_KEY`. API-key behavior is unchanged by OAuth sign-in.

## Signing out

- **Local logout** (removing the OpenClaw profile) only deletes the credential
  saved on this OpenClaw host. The grant at Kilo stays active until it expires
  or is revoked.
- **Gateway Disconnect** removes the local sign-in and revokes the grant at
  Kilo (`https://uts.kiloapps.io/revoke`).
- You can also review and withdraw consent for connected apps at
  <https://uts.kiloapps.io/signin/apps>.

## Host compatibility

- **OpenClaw `>=2026.12.10`:** API-key setup and inference never load the OAuth
  module and work unchanged. On CLI hosts that provide `tryOpenUrl`, local
  sign-in uses browser PKCE loopback and falls back automatically to device-code
  sign-in when direct host browser launch fails. On hosted UIs that provide
  `prompter.openUrl`, local sign-in uses browser PKCE loopback and keeps the
  displayed browser link usable for manual sign-in instead of switching to
  device code. On older `2026.12.10` CLI hosts without `tryOpenUrl`, OAuth
  sign-in uses the device-code flow directly so it never waits for a callback
  after a silent browser launch failure.
- **Disconnecting:** When the Kilo provider is loaded in the Gateway, Gateway
  Disconnect revokes the selected grant at Kilo (`https://uts.kiloapps.io/revoke`).
  Otherwise, local sign-out removes the profile and consent can be withdrawn at
  <https://uts.kiloapps.io/signin/apps>.
