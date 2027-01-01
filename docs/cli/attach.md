---
summary: "CLI reference for `openclaw attach` (launch Claude Code with a scoped Gateway MCP grant)"
read_when:
  - You want Claude Code to use OpenClaw Gateway MCP tools
  - You need a temporary session-bound MCP grant for an external harness
title: "Attach CLI"
---

`openclaw attach` starts Claude Code with temporary access to the tools of one Gateway session. Access ends when Claude Code exits. Your other Claude Code MCP servers are not loaded.

```sh
openclaw attach
openclaw attach https://gateway.example/dashboard/main/movies-a1166b81
openclaw attach movies-a1166b81
openclaw attach --session agent:main:telegram:123 --ttl 600000
openclaw attach --print-config
```

## Target

`openclaw attach [target]` accepts:

- a Control UI session URL or `host/agent/ref`, which also selects the Gateway
- a short reference or an `agent:...` session key on the configured Gateway

Without a target it uses the main session. The session must exist. Pass a target or `--session`, not both. For lookup errors, see [session target errors](/cli/tui#session-target-errors).

## Options

| Flag                         | Description                                                                                                                       |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `--session <key>`            | Gateway session. Default: the main session.                                                                                       |
| `--url <url>`                | Gateway for a short reference or `--session`. Do not combine it with a URL target.                                                |
| `--token <token>`            | Gateway token.                                                                                                                    |
| `--password <password>`      | Gateway password.                                                                                                                 |
| `--tls-fingerprint <sha256>` | Pin the Gateway TLS certificate.                                                                                                  |
| `--ttl <ms>`                 | Access lifetime in milliseconds. The Gateway can apply a lower limit.                                                             |
| `--bin <path>`               | Claude Code binary. Default: `claude`.                                                                                            |
| `--print-config`             | Write the `.mcp.json` file and print the launch command and environment without starting Claude Code. Access lasts until the TTL. |

## Connect to another Gateway

A URL or host target does not use your configured credentials, `OPENCLAW_GATEWAY_TOKEN`, or `OPENCLAW_GATEWAY_PASSWORD`. It uses the device token saved for that Gateway, or `--token` or `--password`.

The first time, pass one of those credentials, approve the pairing request in that Gateway's Control UI, and run the command again. See [Devices](/cli/devices). URLs that contain credentials are rejected.

## Questions from tools

If an attached tool asks a structured question, answer it in the Control UI or a native app. A text reply in the channel does not answer it. See [Ask user](/tools/ask-user).

## Related

- [Control UI URLs](/web/urls)
- [Devices](/cli/devices)
- [Gateway CLI](/cli/gateway)
- [MCP CLI](/cli/mcp)
- [ACP CLI](/cli/acp)
