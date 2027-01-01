---
summary: "CLI reference for attaching the TUI to a recent Gateway session"
read_when:
  - You want to continue an existing Gateway session in the terminal
  - You want to find a recent session by key, display name, or label
  - You connect the TUI to a remote Gateway
title: "Resume"
---

# `openclaw resume`

Continue an existing Gateway session in the terminal [TUI](/cli/tui).

```bash
# Choose from recent sessions
openclaw resume

# Exact session key
openclaw resume agent:main:bugfix

# Part of a display name, label, or key
openclaw resume bugfix

# Another Gateway
openclaw resume bugfix --url wss://gateway.example.com --token <token>

# Command copied from the Control UI
openclaw resume --handoff <payload>
```

Without a query, it lists up to 50 sessions from the last seven days. A full key opens the saved
session even if it is older. Find its key with [`openclaw sessions`](/cli/sessions).
Partial queries search only recent sessions. Use `openclaw resume /` to search for a literal slash in session names, labels, or keys.
If several match, OpenClaw prints the candidates and exits with `1`.

`global` sessions are not in the list. Use the full key, such as `openclaw resume agent:main:global`.

`resume` does not start a Gateway. Start it first.

## Options

| Flag                         | Default                          | Description                                                                  |
| ---------------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| `--handoff <payload>`        | (none)                           | Session and Gateway copied from the Control UI. Not with a query or `--url`. |
| `--url <url>`                | `gateway.remote.url` from config | Gateway WebSocket URL.                                                       |
| `--token <token>`            | (none)                           | Gateway token if required.                                                   |
| `--password <pass>`          | (none)                           | Gateway password if required.                                                |
| `--tls-fingerprint <sha256>` | `gateway.remote.tlsFingerprint`  | Expected TLS certificate fingerprint for a pinned `wss://` Gateway.          |

Without `--handoff` or `--url`, the target is `OPENCLAW_GATEWAY_URL`, then `gateway.remote.url` when
`gateway.mode` is `remote`, then the local Gateway. `OPENCLAW_GATEWAY_PORT` sets the local port.

If you pass `--url`, also pass `--token` or `--password`. OpenClaw does not send your configured credentials to
another address.

## Continue from the Control UI

Open the session's header menu, choose **Continue in terminal…**, and run the command it shows.

- The command contains only the session key and Gateway URL, never credentials. Your terminal signs in by itself.
- Your configured credentials are used only when the Gateway URL exactly matches one in your current profile. Otherwise pass `--token` or `--password`. `OPENCLAW_GATEWAY_TOKEN` and `OPENCLAW_GATEWAY_PASSWORD` are ignored.
- For a public address with a pinned certificate, pass `--tls-fingerprint`.
- If the payload is invalid or the session was deleted, copy a new command.
- The menu does not offer this when the Gateway URL has a query string. Use `openclaw resume <key> --url <url>` with a token or password.

## Related

- [TUI](/cli/tui)
- [Sessions](/cli/sessions)
- [TUI guide](/web/tui)
