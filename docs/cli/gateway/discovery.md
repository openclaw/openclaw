---
summary: "Find gateways on your network with `openclaw gateway discover`"
read_when:
  - Discovering gateways via Bonjour (local + wide-area DNS-SD)
title: "Discover gateways (Bonjour)"
sidebarTitle: "Discovery"
---

Find gateways on your local network or in a wide-area DNS-SD domain. Part of the
[`openclaw gateway`](/cli/gateway) reference.

## Discover gateways (Bonjour)

`gateway discover` lists gateways that advertise `_openclaw-gw._tcp`. Gateways
advertise by default. The command scans `local.` and the wide-area domain, if you
configured one. To set up a domain, see [Bonjour](/gateway/bonjour).

### `gateway discover`

```bash
openclaw gateway discover
openclaw gateway discover --timeout 4000
openclaw gateway discover --json | jq '.beacons[].wsUrl'
```

| Flag             | Default | Description                              |
| ---------------- | ------- | ---------------------------------------- |
| `--timeout <ms>` | `2000`  | Time allowed for browsing and resolving. |
| `--json`         | off     | Print JSON, with no colors or spinner.   |

Set `timeouts["cli.gateway.discover"]` in `openclaw.json` to change the default
without passing a flag. An explicit `--timeout` takes precedence.

In JSON, `wsUrl` comes from the resolved service address, not from the TXT hints.

Each gateway publishes these TXT hints:

| Hint                             | Meaning                                      |
| -------------------------------- | -------------------------------------------- |
| `role`                           | Gateway role.                                |
| `transport`                      | Transport, for example `gateway`.            |
| `gatewayPort`                    | WebSocket port, usually `18789`.             |
| `tailnetDns`                     | MagicDNS hostname, when available.           |
| `gatewayTls`, `gatewayTlsSha256` | Whether TLS is on, and the cert fingerprint. |
| `sshPort`, `cliPath`             | Only with `discovery.mdns.mode: "full"`.     |

The default `discovery.mdns.mode` is `"minimal"`. Clients then use SSH port `22`.

## Related

- [`openclaw gateway`](/cli/gateway)
- [Discovery overview](/gateway/discovery)
- [Bonjour](/gateway/bonjour)
