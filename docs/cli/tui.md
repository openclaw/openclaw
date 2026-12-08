---
summary: "CLI reference for `openclaw tui` (Gateway-backed or local embedded terminal UI)"
read_when:
  - You want a terminal UI for the Gateway (remote-friendly)
  - You want to choose a Gateway or session when opening the TUI
  - You want to run the TUI in local embedded mode without a Gateway
  - You want to use openclaw chat or openclaw tui --local
title: "openclaw tui"
---

# `openclaw tui`

Open the terminal UI connected to the Gateway, or run it in local embedded
mode.

Run `openclaw tui`, `openclaw chat`, and `openclaw terminal` with both standard
input and standard output attached to an interactive terminal.

For a scripted turn through the Gateway, run
`openclaw agent --agent main --message "Summarize status" --json`.
Replace `main` with the ID of an agent configured on your Gateway.
For an embedded turn, add `--local` and use an agent ID from your local
configuration. That mode requires exclusive ownership of the state directory.
See [`openclaw agent`](/cli/agent).

```bash
openclaw tui [target]
```

`target` can be a Control UI session URL, a compact `host/agent/ref`, a bare
short reference such as `movies-a1166b81`, or a literal `agent:...` session key.
A URL or host target authoritatively selects that Gateway; a bare reference
uses the configured or default Gateway. You can also paste a Control UI URL
directly as `openclaw <url>` and place the TUI options before or after it, for example
`openclaw <url> --token <token> --deliver`.

The bare-URL form accepts `--token`, `--password`, `--tls-fingerprint`,
`--deliver`, `--thinking`, `--message`, `--timeout-ms`, and `--history-limit`.
URL-valued messages work in either position, including
`openclaw --message https://example.com/article <url>`.
Use `openclaw tui <url>` when you need another TUI option; `--local`, `--url`,
and `--session` conflict with a session URL.

Related guide: [TUI](/web/tui)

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
| `--thinking <level>`         | (model default)                           | Thinking level override.                                                           |
| `--message <text>`           | (none)                                    | Send an initial message after connecting.                                          |
| `--timeout-ms <ms>`          | `agents.defaults.timeoutSeconds`          | Agent timeout. Invalid values log a warning and are ignored.                       |
| `--history-limit <n>`        | `200`                                     | History entries to load on attach.                                                 |

Aliases: `openclaw chat` and `openclaw terminal` invoke this command with
`--local` implied.

## Notes

- `--local` cannot combine with `--url`, `--token`, `--password`, or `--tls-fingerprint`.
- `--local` refuses while a Gateway owns the state directory. Omit `--local` to connect to that Gateway, or stop it first.
- Pass only one Gateway target. A URL target cannot combine with `--url`, and
  any positional target cannot combine with `--session` or local mode.
- A URL or host target never reuses configured credentials or
  `OPENCLAW_GATEWAY_TOKEN` / `OPENCLAW_GATEWAY_PASSWORD`. It uses the stored
  device token for that exact Gateway origin, or explicit `--token`/`--password`
  credentials. On first contact, pass one of those credentials once, approve
  the pairing request in that Gateway's Control UI, and retry; see
  [Devices](/cli/devices).
- Session URLs must stay credential-free. Userinfo and sensitive query or
  fragment parameters such as `token` and `password` are rejected.
- Short references resolve through the Gateway. If a short reference is
  ambiguous, the CLI prints candidate names and longer ID prefixes without
  attaching to either session.
- With no URL/host target or explicit `--url`, `tui` resolves configured Gateway
  auth SecretRefs for token/password auth when possible (`env`/`file`/`exec`/`store`
  providers).
- When the configured remote Gateway is behind an identity-aware proxy, `tui`
  resolves `gateway.remote.edgeAuth` SecretInputs and sends those headers only
  to that configured Gateway scope. URL or host targets for other origins never
  inherit them. When that Gateway uses trusted-proxy auth, the proxy
  authenticates the connection, so the first connection, with or without
  `--url`, needs no `--token` or `--password`: it sends a pairing request to
  approve in that Gateway's Control UI. A Gateway on token or password auth
  still needs its credential.
- A device paired with only session scopes (`operator.sessions.*`) connects
  within that grant instead of requesting the default operator scopes. Until
  the grant is stored, the first request is refused with a scope-upgrade
  request that reports the approved scopes, and the TUI reconnects within
  them. The TUI stores the grant with the device token the Gateway returns; by
  default a trusted-proxy Gateway returns none to the TUI, so there every start
  is refused once. With
  [`gateway.auth.trustedProxy.narrowToDeviceGrant`](/gateway/trusted-proxy-auth#approved-cli-and-tui-grants)
  on, that Gateway connects the TUI within its grant from the first start; that
  section says when the TUI then keeps a device token. This needs no named
  operator role (`gateway.roles.default`). The command list and
  pending approvals need `operator.read` and `operator.approvals` and stay
  empty.
- With no explicit URL or port, `tui` follows the active local Gateway port
  recorded by the running Gateway. Explicit `--url`, `OPENCLAW_GATEWAY_URL`,
  `OPENCLAW_GATEWAY_PORT`, and remote Gateway config keep precedence.
- With no explicit target and no running local Gateway, `tui` stops before
  connecting and points to `openclaw chat` instead of asking for a token. A
  local Gateway started with a generated token pairs this CLI automatically.
  A node host has no local Gateway: its pairing has the node role, so
  operator chat with its Gateway uses `openclaw tui <Gateway URL>` with
  `--token` or `--password` once, plus a one-time pairing approval.
- Launched from inside a configured agent workspace directory, TUI auto-selects
  that agent for the session key default (unless `--session` is explicitly
  `agent:<id>:...`).
- Local mode uses the embedded agent runtime directly. Most local tools work,
  but Gateway-only features are unavailable.
- Local mode requires exclusive ownership of the configured state directory. It
  refuses to start while a Gateway or another embedded writer owns that state;
  run without `--local` to use the active Gateway, or stop it first with
  `openclaw gateway stop`.
- Local mode adds `/auth [provider]` to the TUI command surface.
- Plugin approval gates still apply in local mode: tools that require approval
  prompt for a decision in the terminal, nothing is silently auto-approved.
- [`ask_user` questions](/web/tui#questions) appear as interactive prompts in
  both modes. Esc collapses a prompt without answering; `/question` reopens it.
- Gateway mode accepts [`secrets`](/tools/secrets) requests in a masked input
  with a read-only allowed-host list. Local mode cannot fulfill store-bound
  requests; use `openclaw secrets store` or the Control UI with a running Gateway.
- Session [goals](/tools/goal) appear in the footer and can be managed with
  `/goal`.

## Session target errors

| Failure                                    | Recovery                                                                                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| The Gateway predates short-link resolution | Copy the full session key from that Gateway's Control UI.                                                                                        |
| Session missing or short ref ambiguous     | For the configured/local Gateway, run `openclaw sessions list`; for a URL/host target, choose a longer or full key in that Gateway's Control UI. |
| Gateway unreachable                        | The error names the selected origin. For a `*.ts.net` host, connect Tailscale and confirm the Gateway is reachable on the tailnet.               |
| Identity-aware proxy rejected the upgrade  | Configure `gateway.remote.edgeAuth` for the configured remote Gateway; the error includes the relevant remote-access docs link.                  |
| Stored device token revoked or rotated     | Rotate it with `openclaw devices rotate --device <deviceId> --role operator`, then reconnect.                                                    |
| TLS certificate pin mismatch               | The original TLS fingerprint error passes through unchanged; verify the configured or explicit pin before retrying.                              |

## Examples

```bash
openclaw chat
openclaw tui --local
openclaw tui
openclaw tui https://gateway.example/dashboard/main/movies-a1166b81
openclaw https://gateway.example/dashboard/main/movies-a1166b81 --token <token>
openclaw tui movies-a1166b81
openclaw tui --url ws://127.0.0.1:18789 --token <token>
openclaw tui --session main --deliver
openclaw chat --message "Compare my config to the docs and tell me what to fix"
# when run inside an agent workspace, infers that agent automatically
openclaw tui --session bugfix
```

## Config repair loop

Use local mode to have the embedded agent inspect the current config, compare
it against the docs, and help repair it from the same terminal.

If `openclaw config validate` is already failing, run `openclaw configure` or
`openclaw doctor --fix` first; `openclaw chat` does not bypass the
invalid-config guard.

```bash
openclaw chat
```

Then inside the TUI:

```text
!openclaw config file
!openclaw docs gateway auth token secretref
!openclaw config validate
!openclaw doctor
```

Apply targeted fixes with `openclaw config set` or `openclaw configure`, then
rerun `openclaw config validate`. See [TUI](/web/tui) and
[Config](/cli/config).

## Related

- [CLI reference](/cli)
- [TUI](/web/tui)
- [Control UI URLs](/web/urls)
- [Devices](/cli/devices)
- [Goal](/tools/goal)
- [`openclaw attach`](/cli/attach) — launch Claude Code with a temporary session-scoped Gateway MCP grant
- [`openclaw resume`](/cli/resume) — attach this TUI to an existing Gateway session
