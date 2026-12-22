---
summary: "CLI reference for `openclaw qr` (generate mobile pairing QR + setup code)"
read_when:
  - You want to pair a mobile node app with a gateway quickly
  - You need setup-code output for remote/manual sharing
title: "QR"
---

# `openclaw qr`

Print a QR code and setup code that connect the mobile app to your Gateway.

```bash
openclaw qr
openclaw qr --setup-code-only
openclaw qr --json
openclaw qr --remote
openclaw qr --limited
openclaw qr --voice-node
openclaw qr --url wss://gateway.example/ws
```

<Warning>
Anyone with the QR image or setup code can connect while it is valid. Share it only with the device you want to
pair.
</Warning>

The official iOS and Android apps connect automatically. If a request stays pending, approve it:

```bash
openclaw devices list
openclaw devices approve <requestId>
```

## Options

| Flag                    | Effect                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `--limited`             | Pair without administrator access.                                                                                       |
| `--voice-node`          | Pair a voice client with only `operator.read` and `operator.talk`. Cannot be combined with `--limited`.                  |
| `--remote`              | Get the code from the Gateway at `gateway.remote.url`. If that is not set, use the Tailscale Serve/Funnel address.       |
| `--url <url>`           | Gateway URL to put in the code.                                                                                          |
| `--public-url <url>`    | Public URL to put in the code.                                                                                           |
| `--token <token>`       | Gateway token to use. Cannot be combined with `--password`.                                                              |
| `--password <password>` | Gateway password to use.                                                                                                 |
| `--setup-code-only`     | Print only the setup code. `--json` wins if you pass both.                                                               |
| `--no-ascii`            | Do not draw the QR code.                                                                                                 |
| `--json`                | Print `setupCode`, `gatewayUrl`, optional `gatewayUrls`, `auth`, `access`, optional `accessDowngraded`, and `urlSource`. |

The older [`openclaw clawbot qr`](/cli/clawbot) command accepts the same flags.

<a id="setup-code-contents" />

## Access that a code gives

The code contains a short-lived token, not your Gateway token or password.

| Access  | When                                              | Operator scopes                                                                                        |
| ------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Full    | Default over `wss://` or on the same host         | `operator.admin`, `operator.approvals`, `operator.read`, `operator.talk.secrets`, and `operator.write` |
| Limited | `--limited`, or any plaintext `ws://` LAN address | The same, without `operator.admin`                                                                     |
| Voice   | `--voice-node`                                    | `operator.read` and `operator.talk`                                                                    |

Every code also pairs the device as a node. To get full access from a LAN setup, configure `wss://` or
Tailscale Serve and create a new code.

## Gateway certificate

If you replaced the Gateway's TLS certificate and `openclaw qr` reports a mismatch, restart the Gateway and run
the command again.

## Gateway URL resolution

Plain `ws://` works for private LAN addresses and `.local` hosts only. For Tailscale or public addresses, use
Tailscale Serve/Funnel or a `wss://` URL.

Without `--url`, `--public-url`, or `--remote`, the command uses the first of these:

1. `gateway.publicOrigin`, when `gateway.roles.default` is set and the origin is not a loopback address. This does not apply to `--voice-node`.
2. `plugins.entries.device-pair.config.publicUrl`
3. Tailscale Serve/Funnel, when `gateway.tailscale.mode` is `serve` or `funnel`
4. `gateway.remote.url`
5. The address from `gateway.bind`, with the running Gateway's port. `OPENCLAW_GATEWAY_PORT` overrides the port.
6. `gateway.publicOrigin`

`--remote` needs `gateway.remote.url`, or `gateway.tailscale.mode` set to `serve` or `funnel`.

A Tailscale Serve route that you created yourself is not used. If an older setup used `gateway.bind=lan` with
such a route, run `openclaw doctor` for guidance. Then remove the old route, set `gateway.bind=loopback` and
`gateway.tailscale.mode=serve`, and restart the Gateway.

<a id="auth-resolution-no-remote" />

## Auth resolution

For the local Gateway, the command uses `gateway.auth.token` or `gateway.auth.password`, as set by
`gateway.auth.mode`. If both are configured and the mode is not set, it fails: set `gateway.auth.mode`.

With `gateway.auth.mode="trusted-proxy"` you need no shared secret. The phone must still pass the proxy's own
login.

<a id="auth-resolution-remote" />

With `--remote`, the command uses `--token`, `--password`, or the `gateway.remote` credentials. You must be
allowed to administer that Gateway. It never sends your local Gateway's credentials there. If the remote Gateway
refuses or is offline, no code is printed. The remote Gateway must support `device.pair.setupCode`.

## Related

- [CLI reference](/cli)
- [Devices](/cli/devices)
- [Pairing](/cli/pairing)
