---
summary: "CLI reference for `openclaw dashboard` (securely open the Control UI)"
read_when:
  - You want to open or re-pair the Control UI from the Gateway host
  - You want to print the URL without launching a browser
title: "Dashboard CLI"
---

# `openclaw dashboard`

Open the Control UI in your browser and pair that browser as an administrator. The browser stays paired, so you can open the dashboard later without a token. Run the command again to pair another browser or to repair limited access.

```bash
openclaw dashboard
openclaw dashboard --no-open
openclaw dashboard --json --browser-only
openclaw dashboard --yes
```

| Flag             | Description                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------ |
| `--no-open`      | Print the URL without opening a browser.                                                         |
| `--yes`          | Install or start the Gateway without asking.                                                     |
| `--json`         | Print one JSON object and do nothing else. The output can contain the Gateway token or password. |
| `--browser-only` | With `--json`, leave out the Gateway token and password and return a one-time pairing link.      |

The printed URL and SSH tunnel instructions only give network access. The pairing link goes to the browser or the clipboard. It works once and expires after ten minutes.

## Pair from a headless host

If no browser opens and the clipboard does not work, run this on the Gateway host:

```bash
openclaw dashboard --json --browser-only
```

Open `browserUrl` within ten minutes. It is a credential, so do not put it or the JSON output in logs or support requests.

## Browser selection

OpenClaw opens your default browser. If that version is too old for the Control UI, it explains this and opens another installed browser for this session: Chrome, Firefox, Edge, or then Safari (macOS) or Chromium (Linux). It does not change your default browser.

In SSH and headless sessions it prints instructions instead. If you have no suitable browser, use an up-to-date one or `openclaw tui`.

If the browser asks you to confirm another Gateway, check the address before you pair.

## Troubleshooting

- **The link expired or was used:** run `openclaw dashboard` again.
- **It asks to install a service:** the dashboard needs a running Gateway. You can install the background service or run the Gateway in a terminal.
- **The port is busy but the Gateway cannot be checked:** run `openclaw gateway status --deep`.
- **A newer database schema is reported:** this build cannot read your state. Use a matching build, or set `OPENCLAW_STATE_DIR` to a new directory to start fresh. See [database compatibility](/reference/database-schemas#troubleshooting).

<a id="machine-readable-output" />

## Desktop integrations

`openclaw dashboard --json` returns:

| Field                         | Meaning                                                                    |
| ----------------------------- | -------------------------------------------------------------------------- |
| `url`                         | Dashboard address. Can contain the Gateway token.                          |
| `browserUrl`                  | One-time pairing link for a browser.                                       |
| `browserBootstrapExpiresAtMs` | When `browserUrl` expires.                                                 |
| `httpUrl`, `wsUrl`, `port`    | Gateway addresses without credentials. TLS Gateways use `https` and `wss`. |
| `tokenIncluded`               | Whether `url` contains the token.                                          |
| `gatewayPassword`             | The password, in password mode.                                            |

Tokens and passwords that come from a SecretRef are never included. With `--browser-only`, `url` equals `httpUrl`, `tokenIncluded` is `false`, and `gatewayPassword` is left out. Open `browserUrl` in a browser; use `url` only for native clients that need the Gateway credential.

If the Gateway is not ready, the command exits nonzero with `{"ok":false,"error":{"type":"cli_error","message":"..."},"reason":"..."}` and prints the next step to stderr.

## Related

- [CLI reference](/cli)
- [Dashboard](/web/dashboard)
