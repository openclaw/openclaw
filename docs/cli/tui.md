---
summary: "CLI reference for `openclaw tui` (Gateway-backed or local embedded terminal UI)"
read_when:
  - You want a terminal UI for the Gateway (remote-friendly)
  - You want to pass url/token/session from scripts
  - You want to run the TUI in local embedded mode without a Gateway
  - You want to use openclaw chat or openclaw tui --local
title: "openclaw tui"
---

# `openclaw tui`

Open the terminal UI for a Gateway, or run an agent locally without one. For using
the interface itself, see [TUI](/web/tui).

```bash
openclaw tui
openclaw tui movies-a1166b81
openclaw tui --session main --deliver
openclaw tui --url ws://127.0.0.1:18789 --token <token>
openclaw tui https://gateway.example/dashboard/main/movies-a1166b81
openclaw chat
openclaw chat --message "Compare my config to the docs and tell me what to fix"
```

`openclaw chat` and `openclaw terminal` are the same as `openclaw tui --local`.

`openclaw tui [target]` accepts a session target:

| Target                             | Gateway                           |
| ---------------------------------- | --------------------------------- |
| Control UI session URL             | The one in the URL                |
| `host/agent/ref`                   | The named host                    |
| Short reference, `movies-a1166b81` | The configured or default Gateway |
| Full session key, `agent:...`      | The configured or default Gateway |

You can also pass a session URL directly: `openclaw <url>`. That form accepts
`--token`, `--password`, `--tls-fingerprint`, `--deliver`, `--thinking`,
`--screen-reader`, `--message`, `--timeout-ms`, and `--history-limit`.

## Options

| Flag                         | Default                                   | Description                                                                        |
| ---------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------- |
| `--local`                    | `false`                                   | Run against the local embedded agent runtime instead of a Gateway.                 |
| `--url <url>`                | `gateway.remote.url` from config          | Gateway WebSocket URL.                                                             |
| `--token <token>`            | (none)                                    | Gateway token if required.                                                         |
| `--password <pass>`          | (none)                                    | Gateway password if required.                                                      |
| `--tls-fingerprint <sha256>` | `gateway.remote.tlsFingerprint`           | Expected TLS certificate fingerprint for a pinned `wss://` Gateway.                |
| `--session <key>`            | `main` (or `global` when scope is global) | Session key. Inside an agent workspace it auto-selects that agent unless prefixed. |
| `--deliver`                  | `false`                                   | Deliver assistant replies through configured channels.                             |
| `--screen-reader`            | `ui.tui.screenReader`, otherwise off      | Enable [screen reader mode](/web/tui#screen-reader-mode).                          |
| `--thinking <level>`         | (model default)                           | Thinking level override.                                                           |
| `--message <text>`           | (none)                                    | Send an initial message after connecting.                                          |
| `--timeout-ms <ms>`          | `agents.defaults.timeoutSeconds`          | Agent timeout. Invalid values log a warning and are ignored.                       |
| `--history-limit <n>`        | `200`                                     | History entries to load on attach.                                                 |

Pass only one Gateway target. A session target cannot be combined with `--session`
or `--local`, and a URL target cannot be combined with `--url`.

<a id="notes"></a>

## Connect to a Gateway

Without a target, `tui` uses the running local Gateway, or the one selected by
`--url`, `OPENCLAW_GATEWAY_URL`, `OPENCLAW_GATEWAY_PORT`, or remote config. If no
local Gateway runs, it stops and suggests `openclaw chat`.

**A new Gateway from a URL or host target.** Your configured credentials and
`OPENCLAW_GATEWAY_TOKEN` / `OPENCLAW_GATEWAY_PASSWORD` are not sent to it. The first
time, pass `--token` or `--password`, approve the pairing request in that Gateway's
Control UI, and retry. Later connections use the stored device token. See
[Devices](/cli/devices). Do the same to chat from a node host. Session URLs that
contain a token or password are rejected.

**Behind an identity-aware proxy.** Set `gateway.remote.edgeAuth` for the configured
remote Gateway. With trusted-proxy auth you do not need a token: approve the pairing
request in the Control UI.

**Limited device permissions.** A device paired with only `operator.sessions.*`
scopes can chat, but the command list and pending approvals stay empty. If every
start is refused once behind a trusted proxy, enable
[`gateway.auth.trustedProxy.narrowToDeviceGrant`](/gateway/trusted-proxy-auth#approved-cli-and-tui-grants).

## Local mode

`--local` runs the agent without a Gateway, so Gateway features are not available.
It refuses to start while a Gateway or another local session uses the same state
directory. Omit `--local`, or run `openclaw gateway stop` first.

- It cannot be combined with `--url`, `--token`, `--password`, or
  `--tls-fingerprint`.
- `/auth [provider]` signs in to a provider.
- Tools that need approval still ask you in the terminal.
- Requests to store a [secret](/tools/secrets) do not work. Use
  `openclaw secrets store`, or the Control UI with a running Gateway.

## Session target errors

| Failure                                    | Recovery                                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| The Gateway predates short-link resolution | Copy the full session key from that Gateway's Control UI.                                                                                        |
| Session missing or short ref ambiguous     | For the configured/local Gateway, run `openclaw sessions list`; for a URL/host target, choose a longer or full key in that Gateway's Control UI. |
| Gateway unreachable                        | The error names the address. For a `*.ts.net` host, connect Tailscale and confirm the Gateway is reachable on the tailnet.                       |
| Identity-aware proxy rejected the upgrade  | Configure `gateway.remote.edgeAuth` for the configured remote Gateway.                                                                           |
| Stored device token revoked or rotated     | Rotate it with `openclaw devices rotate --device <deviceId> --role operator`, then reconnect.                                                    |
| TLS certificate pin mismatch               | Verify the configured or explicit fingerprint before retrying.                                                                                   |

## Config repair loop

Local mode can help you repair your config. If `openclaw config validate` already
fails, run `openclaw doctor --fix` or `openclaw configure` first, because
`openclaw chat` does not start with an invalid config.

Start `openclaw chat`, then run commands with `!`:

```text
!openclaw config file
!openclaw docs gateway auth token secretref
!openclaw config validate
!openclaw doctor
```

Fix problems with `openclaw config set` or `openclaw configure`, then validate
again. See [Config](/cli/config).

## Related

- [CLI reference](/cli)
- [TUI](/web/tui)
- [Control UI URLs](/web/urls)
- [Devices](/cli/devices)
- [Goal](/tools/goal)
- [`openclaw attach`](/cli/attach) — launch Claude Code with a temporary session-scoped Gateway MCP grant
- [`openclaw resume`](/cli/resume) — attach this TUI to an existing Gateway session
