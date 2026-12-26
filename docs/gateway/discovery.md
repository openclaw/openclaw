---
summary: "Node discovery and transports (Bonjour, Tailscale, SSH) for finding the Gateway"
read_when:
  - An app cannot find your Gateway on the network
  - Choosing between a direct connection and SSH
  - Turning network discovery on or off
title: "Discovery and transports"
---

The macOS app and iOS and Android nodes need the address of your Gateway. They can find it on the local network, or you can enter it.

On regular hosts, the Gateway listens only on `127.0.0.1:18789` by default. In containers, it listens on all interfaces by default and requires auth. To accept connections from other devices on a regular host, set `gateway.bind`, or use Tailscale or SSH.

<a id="terms" />

## Why direct and SSH both exist

| Connection     | Use it when                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------ |
| Direct         | The devices are on the same network or tailnet. It supports discovery and needs no shell access. |
| SSH forwarding | There is no direct route. You need only SSH access. See [Remote access](/gateway/remote).        |

## Discovery inputs

### 1) Bonjour / DNS-SD

Bonjour finds Gateways on the same local network. To find them across networks, set up a [wide-area DNS-SD domain](/gateway/bonjour).

The apps show the Gateways they find. Selecting one does not make it trusted: you still confirm the connection. On macOS, enter and save the address in the connection editor. See [Configure in the app](/platforms/mac/remote#configure-in-the-app).

#### Service beacon details

- Service type: `_openclaw-gw._tcp` (Gateway transport beacon).
- TXT keys (non-secret):

  | Key                         | Notes                                                           |
  | --------------------------- | --------------------------------------------------------------- |
  | `role=gateway`              | Always present.                                                 |
  | `transport=gateway`         | Always present.                                                 |
  | `displayName=<name>`        | Operator-configured display name.                               |
  | `lanHost=<hostname>.local`  | Local network only.                                             |
  | `gatewayPort=18789`         | Gateway WS + HTTP port.                                         |
  | `gatewayTls=1`              | Only when TLS is enabled.                                       |
  | `gatewayTlsSha256=<sha256>` | Only when TLS is enabled and a fingerprint is available.        |
  | `tailnetDns=<magicdns>`     | Set when Tailscale is available.                                |
  | `sshPort=<port>`            | Only with `discovery.mdns.mode: "full"`. Otherwise assume `22`. |
  | `cliPath=<path>`            | Path of the CLI. Only with `discovery.mdns.mode: "full"`.       |

<Warning>
Anyone on the network can send these records. If you build a client, treat the values as hints:

- Connect to the resolved service address, not to `lanHost`, `tailnetDns`, or `gatewayPort`.
- Never let `gatewayTlsSha256` replace a certificate fingerprint you already saved.
- Ask the user to confirm the fingerprint before you save it for the first time.

</Warning>

#### Turn discovery on or off

The `bonjour` plugin starts by itself on macOS. On Linux, Windows, and in containers, turn it on with `openclaw plugins enable bonjour`.

| Setting                    | Default     | Effect                                                                                            |
| -------------------------- | ----------- | ------------------------------------------------------------------------------------------------- |
| `discovery.mdns.mode`      | `"minimal"` | `"full"` adds `cliPath` and `sshPort`. `"off"` stops local network advertising.                   |
| `OPENCLAW_DISABLE_BONJOUR` | unset       | `1` turns advertising off. `0` allows it in a container, unless `discovery.mdns.mode` is `"off"`. |
| `OPENCLAW_SSH_PORT`        | -           | SSH port to advertise, in `"full"` mode.                                                          |
| `OPENCLAW_TAILNET_DNS`     | -           | MagicDNS name to advertise.                                                                       |
| `OPENCLAW_CLI_PATH`        | -           | CLI path to advertise, in `"full"` mode.                                                          |

### 2) Tailnet (cross-network)

Bonjour does not work across networks. Connect to the Tailscale MagicDNS name of the Gateway, or to its tailnet IP. Prefer the name, because it follows address changes.

Phones need a secure address (`wss://`) over a tailnet or the internet. The simplest way is [Tailscale Serve](/gateway/tailscale). Plain `ws://` works only on a private local network.

### 3) Manual / SSH target

Without a direct route, forward the Gateway port over SSH. See [Remote access](/gateway/remote).

<a id="transport-selection-client-policy" />
<a id="pairing-and-auth-direct-transport" />
<a id="responsibilities-by-component" />

## Pairing and access

Finding a Gateway does not give access to it. Each device must pair, and the Gateway approves or rejects the request. See [Gateway pairing](/gateway/pairing).

The macOS app uses the direct or SSH connection you saved. It does not switch to another one by itself.

If you build a client, try connections in this order:

1. The paired direct address.
2. A Gateway found on `local.` or your wide-area domain. Ask the user before you save it.
3. The configured tailnet name or IP, over `wss://` for phones.
4. SSH.

## Related

- [Remote access](/gateway/remote)
- [Tailscale](/gateway/tailscale)
- [Bonjour discovery](/gateway/bonjour)
