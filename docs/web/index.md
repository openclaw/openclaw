---
summary: "Gateway web surfaces: Control UI, bind modes, and security"
read_when:
  - You want to access the Gateway over Tailscale
  - You want the browser Control UI and config editing
title: "Web"
---

The Gateway serves the browser [Control UI](/web/control-ui) from the same port as the Gateway WebSocket. It is on by default.

- Default: `http://<host>:18789/`
- With `gateway.tls.enabled: true`: `https://<host>:18789/`

| Key                          | Default | Effect                                        |
| ---------------------------- | ------- | --------------------------------------------- |
| `gateway.controlUi.enabled`  | `true`  | Serve the Control UI.                         |
| `gateway.controlUi.basePath` | Unset   | Serve it under a prefix, such as `/openclaw`. |

This page covers remote access, security, and other web surfaces.

## Webhooks

With `hooks.enabled=true`, the Gateway also serves a webhook endpoint. See [Hooks](/gateway/config-hooks#hooks) for auth and payloads.

## Admin HTTP RPC

`POST /api/v1/admin/rpc` exposes selected Gateway methods over HTTP. It is off by default and needs the `admin-http-rpc` plugin. See [Admin HTTP RPC](/plugins/admin-http-rpc).

## Tailscale access

<Tabs>
  <Tab title="Integrated Serve (recommended)">
    Keep the Gateway on loopback and let Tailscale Serve proxy it:

    ```json5
    {
      gateway: {
        bind: "loopback",
        tailscale: { mode: "serve" },
      },
    }
    ```

    Start the gateway:

    ```bash
    openclaw gateway
    ```

    Open `https://<magicdns>/` (or your configured `gateway.controlUi.basePath`).

  </Tab>
  <Tab title="Public internet (Funnel)">
    ```json5
    {
      gateway: {
        bind: "loopback",
        tailscale: { mode: "funnel" },
        auth: { mode: "password" }, // or OPENCLAW_GATEWAY_PASSWORD
      },
    }
    ```

    `tailscale.mode: "funnel"` requires `gateway.auth.mode: "password"`; Serve and Funnel both require `gateway.bind: "loopback"`.

  </Tab>
</Tabs>

## Security notes

- Gateway auth is required by default, even on loopback. Onboarding creates a token. Use `--gateway-auth password` or `--gateway-password <value>` for a password instead.
- Non-loopback binds **require** a token, a password, or an identity-aware reverse proxy with `gateway.auth.mode: "trusted-proxy"`.
- With Serve and `gateway.auth.allowTailscale: true`, Tailscale identity signs you in to the Control UI without a secret. This assumes that you trust the Gateway host. Set it to `false` to require credentials. HTTP APIs never use Tailscale identity.
- For public deployments, set `gateway.controlUi.allowedOrigins` to your full origins. Private same-origin loads from loopback, LAN, `.local`, `.ts.net`, and Tailscale addresses need no entry.
- `gateway.controlUi.dangerouslyAllowHostHeaderOriginFallback: true` is a dangerous security downgrade.

For sign-in methods, see [Dashboard](/web/dashboard#auth-basics-local-vs-remote). See also [Tailscale](/gateway/tailscale) and [Security](/gateway/security).

## Building the UI

To build the UI from source, see [Build and develop](/web/control-ui/development).

## Related

- [Control UI](/web/control-ui)
- [Dashboard](/web/dashboard)
- [Control UI URLs](/web/urls)
