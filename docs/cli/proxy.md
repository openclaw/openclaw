---
summary: "CLI reference for `openclaw proxy`, including operator-managed proxy validation and the local debug proxy capture inspector"
read_when:
  - You need to validate operator-managed proxy routing before deployment
  - You need to capture OpenClaw transport traffic locally for debugging
  - You want to inspect debug proxy sessions, blobs, or built-in query presets
title: "Proxy"
---

# `openclaw proxy`

Test your outbound proxy, or capture OpenClaw's network traffic for debugging.

```bash
openclaw proxy validate [--json] [--proxy-url <url>] [--proxy-ca-file <path>] [--allowed-url <url>] [--denied-url <url>] [--apns-reachable] [--apns-authority <url>] [--timeout-ms <ms>]
openclaw proxy start [--host <host>] [--port <port>]
openclaw proxy run [--host <host>] [--port <port>] -- <cmd...>
openclaw proxy coverage [--json]
openclaw proxy sessions [--limit <count>] [--json]
openclaw proxy query --preset <name> [--session <id>] [--json]
openclaw proxy blob --id <blobId>
openclaw proxy purge [--json]
```

## Validate

`validate` tests the forward proxy that you run. It uses `--proxy-url`, then `proxy.proxyUrl` in config, then
`OPENCLAW_PROXY_URL`. By default it checks that `https://example.com/` is allowed and that a local loopback
address is blocked. It exits with `1` when a check fails.

### Options

| Flag                     | Effect                                                                                                              |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `--json`                 | JSON output.                                                                                                        |
| `--proxy-url <url>`      | Test this proxy instead. Use `https://` when the proxy itself uses TLS.                                             |
| `--proxy-ca-file <path>` | Trust this PEM CA file for an `https://` proxy.                                                                     |
| `--allowed-url <url>`    | Destination that must work (repeatable).                                                                            |
| `--denied-url <url>`     | Destination that must be blocked (repeatable). For custom URLs, any response or unclear network error is a failure. |
| `--apns-reachable`       | Also check that Apple push (APNs) is reachable. `403 InvalidProviderToken` is a pass.                               |
| `--apns-authority <url>` | APNs server to check (default `https://api.sandbox.push.apple.com`; production is `https://api.push.apple.com`).    |
| `--timeout-ms <ms>`      | Timeout per request.                                                                                                |

See [Network Proxy](/security/network-proxy) for deployment guidance.

## Debug proxy

`start` runs a capturing proxy and prints its URL, CA certificate, and capture database. It binds to
`127.0.0.1` unless you pass `--host`. Stop it with Ctrl+C.

`run` starts the proxy and runs a command through it:

```bash
openclaw proxy run -- openclaw agent --agent main --message "hello"
```

If the command changes OpenClaw state, start the Gateway first.

<Warning>
Captures contain your traffic. Values from sensitive request headers are masked, but other content is not. Run
`openclaw proxy purge` when you finish.
</Warning>

| Command    | Effect                                                               |
| ---------- | -------------------------------------------------------------------- |
| `coverage` | Report which kinds of traffic are captured.                          |
| `sessions` | List recent captures (`--limit`, default 20).                        |
| `query`    | Run a built-in query. Limit it to one capture with `--session <id>`. |
| `blob`     | Print one captured payload.                                          |
| `purge`    | Delete all captured data.                                            |

Query presets: `double-sends`, `retry-storms`, `cache-busting`, `ws-duplicate-frames`, `missing-ack`, and
`error-bursts`.

`coverage`, `sessions`, `query`, and `purge` print JSON by default. With `--json`, `sessions` and `query` put their rows
under `sessions` and `rows`.

When OpenClaw's managed proxy is active, the debug proxy does not connect directly to destinations. Set
`OPENCLAW_DEBUG_PROXY_ALLOW_DIRECT_CONNECT_WITH_MANAGED_PROXY=1` only for approved local tests.

If a capture command reports that the Gateway is too old, update the Gateway or stop it.

## Related

- [CLI reference](/cli)
- [Network Proxy](/security/network-proxy)
- [Trusted proxy auth](/gateway/trusted-proxy-auth)
