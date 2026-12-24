---
doc-schema-version: 1
summary: "How Gateway-owned sessions continue across the Control UI, terminal, CLI, mobile clients, and coding harnesses"
read_when:
  - You want to continue a Control UI session in the terminal
  - You want to attach a coding harness to an existing session
  - You are troubleshooting session links, remote pairing, or attachment failures
title: "Session synchronization and attachment"
---

Sessions live on the Gateway. The Control UI, mobile clients, ACP,
`openclaw tui <target>`, and `openclaw attach <target>` all show the same session,
so you can switch between them without exporting or copying a transcript.

Use `openclaw tui` when you want to continue the conversation in a terminal.
Use `openclaw attach` when you want a coding harness beside the session with a
temporary, session-scoped MCP grant.

Embedded local mode is separate: `openclaw tui --local`, `openclaw chat`, and
`openclaw terminal` use the local agent runtime and cannot accept a session
target. See the [TUI CLI reference](/cli/tui#notes) for local-mode behavior.

## One Gateway, many clients

Clients select a session by its key. Most agent session keys use this shape:

```text
agent:<agentId>:<rest>
```

`<rest>` can be a simple name, several colon-separated segments, or a value ending
in a UUID. A Gateway with global session scope uses the `global` session instead.

See [Session management](/concepts/session) for routing, isolation, and resets.

## Session URLs and short links

Control UI chat and dashboard links share this route grammar:

```text
/{chat|dashboard}/<agentId>
/{chat|dashboard}/<agentId>/<slug>-<shortId>
/{chat|dashboard}/<agentId>/<literal-rest-segments...>
```

A configured Control UI base path comes first. The agent-only form opens that
agent's main session. Literal forms encode the part of the session key after
`agent:<agentId>:` as path segments.

A short ID is the first 8 to 32 hexadecimal characters of the session UUID, without
dashes. The name in front of it is only a label, unless two sessions share the same
prefix; then the name decides. If a short ID is ambiguous, the CLI lists up to ten
candidates and you use a longer prefix. See [Control UI URLs](/web/urls) for the
encoding rules.

Clients resolve keys, session IDs, labels, and short IDs with the Gateway method
`sessions.resolve`. You only find sessions you are allowed to see.

<a id="gateway-version-requirement" />

If an older Gateway rejects the `shortId` selector, upgrade it or use a full session
key.

## Choose how to continue

The CLI accepts three target syntaxes:

- A complete Control UI URL, such as
  `https://claw.example.com/dashboard/main/deploy-monitor-6db92d48`.
- Gateway shorthand, such as
  `claw.example.com/main/deploy-monitor-6db92d48`.
- A bare short reference or full key, such as `deploy-monitor-6db92d48` or
  `agent:main:telegram:12345`. Bare references use the configured or default
  Gateway.

Session URLs must not contain credentials. Pass `--token` or `--password`
separately when first pairing with a Gateway origin.

### Continue in the terminal

In the Control UI, open the session header menu and choose **Continue in
terminal…**. The dialog copies an `openclaw resume` command that holds the session
key and Gateway URL, but no credentials. Run it with a CLI profile that is already
set up for that Gateway. If the session no longer exists, the CLI says so and does
not create a new one.

A Gateway URL with a query string cannot produce this command. Use `openclaw tui`
with `--token` or `--password`, or configure a Gateway URL without a query.

You can also choose or query a recent session directly:

```bash
openclaw resume
openclaw resume agent:main:deploy-monitor
```

For Gateway-backed continuation from a URL or short reference, pass the target
to `openclaw tui`:

```bash
openclaw tui https://claw.example.com/dashboard/main/deploy-monitor-6db92d48
openclaw tui deploy-monitor-6db92d48
```

You can also paste a complete session URL directly at the CLI root:

```bash
openclaw https://claw.example.com/dashboard/main/deploy-monitor-6db92d48
```

This does not copy the transcript or create a new session. See [TUI](/cli/tui) for
options and examples.

### Attach a coding harness

Pass the same URL or reference to `openclaw attach`:

```bash
openclaw attach https://claw.example.com/dashboard/main/deploy-monitor-6db92d48
openclaw attach deploy-monitor-6db92d48
```

The coding harness starts with a temporary MCP grant for that session only. The
grant is revoked when the harness exits. With `--print-config` it stays valid until
its TTL expires. See [Attach CLI](/cli/attach) for launch options.

## Pair once per Gateway origin

Device tokens belong to one Gateway origin. OpenClaw never sends saved credentials
from one Gateway to another.

A command from **Continue in terminal…** uses your current CLI profile only when its
Gateway URL matches that profile exactly: a local or public-origin URL in local
mode, or `gateway.remote.url` in remote mode. Otherwise pass `--token` or
`--password`. It ignores `OPENCLAW_GATEWAY_TOKEN` and `OPENCLAW_GATEWAY_PASSWORD`. If
a public origin uses its own certificate, pass `--tls-fingerprint` when you need to
pin it.

On first contact:

1. Run the TUI or attach command with `--token` or `--password` once.
2. Open **Settings > Devices** in that Gateway's Control UI and approve the
   pending request. On the Gateway host, you can instead preview the newest
   request with `openclaw devices approve --latest`, verify it, and run the
   printed `openclaw devices approve <requestId>` command.
3. Retry the original command. OpenClaw saves the device token for that Gateway.
4. Later connections to the same Gateway use the saved token. An explicit
   `--token` or `--password` always wins.

Pair the terminal before you use a copied `openclaw resume` command. If the CLI
rejects the command as invalid or truncated, copy it again from the Control UI; do
not edit it.

Revoke or remove the device from the same Gateway's **Devices** page when that
client should no longer connect. Through an SSH tunnel, read-only checks do not use
the saved device token; pass credentials explicitly.

See [Devices](/cli/devices), [Remote access](/gateway/remote), and
[Gateway security](/gateway/security) for approval, rotation, revocation, and
network guidance.

<a id="failure-taxonomy" />

## Troubleshoot connections

| Failure or kind                    | What it means                                                                            | What to do                                                                                                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Older Gateway short-link rejection | The Gateway does not accept `shortId` in `sessions.resolve`.                             | Copy the full session key from that Gateway's Control UI, or upgrade the Gateway.                                                                               |
| Session missing                    | The selected Gateway cannot find that key or short ID.                                   | For the configured Gateway, run `openclaw sessions list`. For a URL target, choose the session in that Gateway's Control UI.                                    |
| Session reference ambiguous        | More than one visible session shares the prefix and the slug did not select one.         | Use one of the longer ID prefixes shown by the CLI, or copy the full key.                                                                                       |
| `pairing-required`                 | The device is new or an existing device needs a role, scope, or metadata approval.       | Approve the pending request in **Settings > Devices**, or preview it with `openclaw devices approve --latest` and run the printed exact-ID command, then retry. |
| `device-identity-required`         | The Gateway requires a signed device identity for this connection.                       | Use a current OpenClaw client, let it create its device identity, and complete pairing.                                                                         |
| `scope-mismatch`                   | The stored device token is valid but lacks the requested operator scope.                 | Review `openclaw devices list`, approve the pending scope upgrade, and reconnect.                                                                               |
| `auth-rejected`                    | An explicit shared credential is wrong, or a paired-device token was revoked or rotated. | Verify explicit Gateway auth. For a stale device token, rotate it with `openclaw devices rotate --device <deviceId> --role operator` or pair again.             |
| `rate-limited`                     | Too many failed authentication attempts caused a temporary lockout.                      | Wait for the lockout to expire, then retry. Do not rotate credentials merely because the Gateway is rate-limited.                                               |
| `gateway-rejected`                 | The Gateway returned another structured rejection, such as a protocol mismatch.          | Follow the error details. For version skew, update the older client or Gateway before retrying.                                                                 |
| `unreachable`                      | The selected origin cannot be reached.                                                   | Check the Gateway process and route. For a `*.ts.net` host, connect Tailscale and confirm tailnet reachability; for SSH, confirm the tunnel is running.         |
| TLS fingerprint mismatch           | The presented certificate does not match the configured or explicit pin.                 | Verify the certificate and expected fingerprint. Change the pin only after confirming the Gateway identity.                                                     |

<a id="related-pages" />

## Related

- [Session management](/concepts/session)
- [Control UI URLs](/web/urls)
- [TUI](/cli/tui)
- [Attach CLI](/cli/attach)
- [Devices](/cli/devices)
- [Remote access](/gateway/remote)
- [Gateway security](/gateway/security)
