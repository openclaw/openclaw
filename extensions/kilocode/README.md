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

On a remote, SSH, or headless host, OpenClaw shows
`https://uts.kiloapps.io/device` and a one-time code instead. Open that page
on any device, enter the code, and approve the sign-in. Never enter a code
that a website or another person gave you.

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
