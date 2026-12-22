---
summary: "Gateway dashboard (Control UI) access and auth"
read_when:
  - Changing dashboard authentication or exposure modes
title: "Dashboard"
---

The Gateway dashboard is the browser [Control UI](/web/control-ui). On the Gateway computer, run:

```bash
openclaw dashboard
```

You can also open [http://127.0.0.1:18789/](http://127.0.0.1:18789/). With `gateway.tls.enabled: true`, use `https://127.0.0.1:18789/`. If you set `gateway.controlUi.basePath`, add it to the URL.

<Warning>
The Control UI is an **admin surface** (chat, config, exec approvals). Do not expose it publicly. Prefer localhost, Tailscale Serve, or an SSH tunnel.
</Warning>

## Fast path (recommended)

- After onboarding, the CLI opens the dashboard and prints a link. On a fresh setup, your agent greets you first.
- `openclaw dashboard` opens or repairs the dashboard at any time. Its single-use link gives administrator access to the browser that opens it.
- If the browser does not open and the link was not copied, run `openclaw dashboard --json --browser-only` on the Gateway host. Open the `browserUrl` within ten minutes. Treat the URL and JSON output as credentials: do not share them in logs or support requests.
- If the UI asks for a **Gateway secret**, enter the configured token or password.
- A plain URL or SSH tunnel gives network access only. You still need to sign in.

## Auth basics (local vs remote)

| Method          | Setting                                                | How you sign in                                                              |
| --------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Browser link    | None                                                   | Run `openclaw dashboard`. Also works when the token is a SecretRef.          |
| Token           | `gateway.auth.token` or `OPENCLAW_GATEWAY_TOKEN`       | Enter it in **Gateway secret**. The browser keeps it for this tab.           |
| Password        | `gateway.auth.password` or `OPENCLAW_GATEWAY_PASSWORD` | Enter it in **Gateway secret**. The browser does not keep it after a reload. |
| Tailscale Serve | `gateway.auth.allowTailscale: true`                    | Your Tailscale identity signs you in.                                        |
| Trusted proxy   | `gateway.auth.mode: "trusted-proxy"`                   | Your identity-aware proxy signs you in.                                      |

If you set both a token and a password, `gateway.auth.mode` selects which one applies.

**No token configured.** If startup says it generated a runtime token, you cannot recover that token. Run `openclaw doctor --generate-gateway-token`, restart the Gateway, then run `openclaw gateway auth-token --show` in an interactive terminal and paste the output into **Gateway secret**.

**From another computer.** Use Tailscale Serve, an SSH tunnel, a trusted proxy, or a non-loopback bind with a shared secret. See [Web surfaces](/web) and [Tailscale](/gateway/tailscale). HTTP APIs have their own auth rules; see [Gateway configuration](/gateway/configuration).

## Automatic browser handoff

This section is for hosting providers. An HTTPS host that already knows the user can sign the browser in automatically.

When a first connection has no credentials, the Control UI requests `GET /.well-known/openclaw/browser-bootstrap` from the same origin, under the base path if you configured one. Your authenticated proxy must provide this endpoint; OpenClaw does not. It must:

1. Verify the browser's identity and authorization.
2. Run `openclaw dashboard --json --browser-only` on the host.
3. Return only the single-use browser credential:

```json
{ "bootstrapToken": "<single-use-browser-bootstrap>", "bootstrapProfile": "owner" }
```

Use `Content-Type: application/json` and `Cache-Control: no-store`. Reject cross-origin requests, and never return the shared Gateway token. The UI refuses redirects, responses larger than 8 KiB, and tokens longer than 4096 printable ASCII characters. It waits up to 45 seconds. If the request fails, the normal login screen stays available.

## Open in Telegram

Send `/controlui` to your bot in a DM to open the Control UI as a Telegram Mini App. The separate `/dashboard` command creates or updates a session dashboard. See [upgrading from `/dashboard`](/channels/telegram/mini-app#upgrading-from-dashboard).

Requirements:

- An HTTPS `gateway.publicOrigin` in the Control UI origin allowlist, or `gateway.tailscale.mode: "serve"` or `"funnel"`. See [publishing the Mini App](/channels/telegram/mini-app#publish-the-mini-app).
- You must be the bot owner: your numeric Telegram user ID is in `commands.ownerAllowFrom` or the account's `channels.telegram.allowFrom`.
- A Telegram app. The Telegram Web iframe is not supported.
- On Docker with Serve or Funnel, run the Gateway container with `network_mode: host`. Mount the host `tailscaled` socket (`/var/run/tailscale`) and the `tailscale` CLI into it.

The Mini App does not get the administrator access that `openclaw dashboard` links give.

<a id="if-you-see-unauthorized-1008"></a>

## If you see "unauthorized" / 1008

First check that the Gateway is reachable. Locally, run `openclaw status`. Remotely, run `ssh -N -L 18789:127.0.0.1:18789 user@gateway-host` and open `http://127.0.0.1:18789/`.

| Error                                                                | Fix                                                                                                                                                                                                                        |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_TOKEN_MISMATCH`                                                | Enter the current secret. If it still fails, follow the [token drift checklist](/cli/devices#token-drift-recovery-checklist).                                                                                              |
| `AUTH_SCOPE_MISMATCH`                                                | Pair the browser again, or approve the new scopes. Do not rotate the Gateway token.                                                                                                                                        |
| **Proxy authentication required** or `AUTH_IDENTITY_HEADER_REQUIRED` | Open the proxy or SSO dashboard URL and sign in there. A Gateway token cannot override trusted-proxy mode. See [Trusted proxy troubleshooting](/gateway/trusted-proxy-auth#control-ui-says-proxy-authentication-required). |
| `retry later`                                                        | Too many failed attempts. Wait, then try once with the correct secret.                                                                                                                                                     |

To get the configured secret, use the Gateway host:

- **Token:** run `openclaw gateway auth-token --show` in an interactive terminal. If a SecretRef fails to resolve, repair the secret provider and run it again.
- **Password:** check `gateway.auth.password` or `OPENCLAW_GATEWAY_PASSWORD`.

Enter it in **Gateway secret**, then connect.

## Related

- [Control UI](/web/control-ui)
- [WebChat](/web/webchat)
- [`openclaw dashboard`](/cli/dashboard) — securely open the Control UI from the CLI
