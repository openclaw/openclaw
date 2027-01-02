---
summary: "Bonjour/mDNS discovery: enable it, use it across networks, and debug it"
read_when:
  - Debugging Bonjour discovery issues on macOS/iOS
  - Changing mDNS service types, TXT records, or discovery UX
title: "Bonjour discovery"
---

OpenClaw can use Bonjour (mDNS/DNS-SD) so apps and nodes find your gateway automatically. Multicast discovery works only on the local network. To discover a gateway across networks, publish the same records through a wide-area DNS-SD domain.

Discovery is best-effort and does not replace SSH or Tailnet connectivity.

The bundled `bonjour` plugin starts automatically on macOS hosts. On Linux and Windows it is opt-in.

## Wide-area Bonjour (Unicast DNS-SD) over Tailscale

Multicast cannot cross networks. To keep the same discovery experience over Tailscale:

1. Run a DNS server on the gateway host, reachable over the Tailnet.
2. Publish DNS-SD records for `_openclaw-gw._tcp` under a dedicated zone, such as `openclaw.internal.`.
3. Configure Tailscale **split DNS** so clients resolve that zone through your DNS server.

You can use any domain. iOS and Android nodes browse both `local.` and your configured domain.

### Gateway config

```json5
{
  gateway: { bind: "tailnet" }, // tailnet-only (recommended)
  discovery: { wideArea: { domain: "openclaw.internal" } },
}
```

Setting `discovery.wideArea.domain` enables publishing. `OPENCLAW_WIDE_AREA_DOMAIN` only sets a default for CLI discovery and DNS setup.

### One-time DNS server setup (gateway host, macOS only)

This needs Homebrew and a running Tailscale connection. Run it without `--apply` first to preview the plan.

```bash
openclaw dns setup --apply
```

It installs CoreDNS, listens on port 53 on the gateway's Tailscale interfaces only, and serves your domain from `~/.openclaw/dns/<domain>.db`.

Validate from a Tailnet-connected machine:

```bash
dns-sd -B _openclaw-gw._tcp openclaw.internal.
dig @<TAILNET_IPV4> -p 53 _openclaw-gw._tcp.openclaw.internal PTR +short
```

### Tailscale DNS settings

In the Tailscale admin console:

- Add a nameserver pointing at the gateway's Tailnet IP (UDP/TCP 53).
- Add split DNS so your discovery domain uses that nameserver.

### Gateway listener security

On regular hosts, the gateway port (default `18789`) binds to loopback by default. For Tailnet-only access, set `gateway.bind: "tailnet"` in `~/.openclaw/openclaw.json`, restart the gateway, and keep auth enabled.

<a id="what-advertises" />
<a id="service-types" />

## TXT keys (non-secret hints)

Only the gateway advertises. It uses one service type, `_openclaw-gw._tcp`, with these TXT keys:

| Key                           | When present                                                          |
| ----------------------------- | --------------------------------------------------------------------- |
| `role=gateway`                | Always.                                                               |
| `displayName=<friendly name>` | Always.                                                               |
| `lanHost=<hostname>.local`    | LAN mDNS only.                                                        |
| `gatewayPort=<port>`          | Always (gateway WS + HTTP).                                           |
| `transport=gateway`           | Always.                                                               |
| `gatewayTls=1`                | When TLS is enabled.                                                  |
| `gatewayTlsSha256=<sha256>`   | When TLS is enabled and a fingerprint is available.                   |
| `gatewayDirectReachable=1`    | When the gateway is reachable without a relay or proxy.               |
| `tailnetDns=<magicdns>`       | When resolved: LAN mDNS in full mode; wide-area DNS-SD in every mode. |
| `sshPort=<port>`              | Full mode only.                                                       |
| `cliPath=<path>`              | Full mode only.                                                       |

Each TXT entry can use up to 255 bytes, including the key and `=`. OpenClaw shortens long display names at a UTF-8 character boundary. If `cliPath` or `tailnetDns` is too long, OpenClaw omits that hint and still advertises the gateway.

TXT records are **unauthenticated**. If you build a client:

- Connect to the resolved service endpoint (SRV + A/AAAA). Treat `lanHost`, `tailnetDns`, `gatewayPort`, and `gatewayTlsSha256` as hints. The same applies to SSH targets.
- Never let an advertised `gatewayTlsSha256` replace a stored pin.
- On iOS and Android, use TLS only and ask the user to confirm a first-time fingerprint.

If a discovered gateway's certificate changes, the iOS app offers **Trust certificate** only when the host is inside the discovery domain. Otherwise, review the certificate, or forget the gateway and pair again.

On macOS, selecting a gateway under **Nearby Gateways** opens the connection editor; it does not connect. Supply a trusted address, SSH target, or setup code, then save. See [Configure in the app](/platforms/mac/remote#configure-in-the-app).

## Debugging on macOS

```bash
# Browse instances
dns-sd -B _openclaw-gw._tcp local.

# Resolve one instance (replace <instance>)
dns-sd -L "<instance>" _openclaw-gw._tcp local.
```

If browsing works but resolving fails, suspect a LAN policy or mDNS resolver issue.

## Debugging in Gateway logs

The gateway prints its log path on startup (`gateway log file: ...`). Look for `bonjour:` lines:

- `bonjour: advertise failed ...`
- `bonjour: suppressing ciao netmask assertion ...`
- `bonjour: ... name conflict resolved` / `hostname conflict resolved`

Suffixes such as `(2)` are normal when several gateways advertise from the same host.

If the system hostname is not a valid DNS label (spaces, underscores), OpenClaw advertises `openclaw.local`. Set `OPENCLAW_MDNS_HOSTNAME=<name>` before starting the gateway to choose a name.

## Debugging on iOS node

Turn on Settings -> Gateway -> Advanced -> **Discovery Debug Logs**. Then open **Discovery Logs** in the same place, reproduce the problem, and tap **Copy**.

<a id="enabling-disabling-configuration" />

## When to enable Bonjour

On Linux or Windows, enable it when you want discovery on the same LAN:

```bash
openclaw plugins enable bonjour
```

`discovery.mdns.mode` controls LAN advertising. Changes apply without a restart.

| Mode                | LAN mDNS behavior                                              |
| ------------------- | -------------------------------------------------------------- |
| `minimal` (default) | Core TXT keys only; omits `sshPort`, `cliPath`, `tailnetDns`.  |
| `full`              | Adds `sshPort` and available `cliPath` and `tailnetDns` hints. |
| `off`               | No LAN multicast. The plugin stays enabled.                    |

In `minimal` mode, a gateway bound to loopback (the default) advertises only when the host accepts SSH on port 22, such as macOS **Remote Login**. If you turn on SSH later, restart the gateway.

Wide-area DNS-SD publishes in every mode, but includes `sshPort` and `cliPath` only in `full`.

| Setting                                              | Effect                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------- |
| `openclaw plugins enable bonjour`                    | Turn on LAN discovery where it is not on by default.                |
| `openclaw plugins disable bonjour`                   | Turn off LAN discovery for this config.                             |
| `OPENCLAW_DISABLE_BONJOUR=1` (or `true`/`yes`/`on`)  | Turn off LAN advertising without changing config.                   |
| `OPENCLAW_DISABLE_BONJOUR=0` (or `false`/`no`/`off`) | Force LAN advertising on, including inside containers.              |
| `OPENCLAW_SSH_PORT`                                  | Override the advertised SSH port (full mode).                       |
| `OPENCLAW_TAILNET_DNS`                               | Override `tailnetDns` (LAN full mode, and wide-area in every mode). |
| `OPENCLAW_CLI_PATH`                                  | Override the advertised CLI path (full mode).                       |

## When to disable Bonjour

Disable it when LAN multicast is unnecessary or blocked: servers, Docker bridge networking, WSL, or networks that drop mDNS. The gateway stays reachable through its URL, SSH, Tailnet, or wide-area DNS-SD.

Use `OPENCLAW_DISABLE_BONJOUR=1` for one deployment, or `openclaw plugins disable bonjour` for the whole config.

<a id="docker-gotchas" />

## Docker

Bonjour turns itself off in detected containers, because bridge networks usually do not forward multicast. This does not change `gateway.bind`; Docker still defaults to `OPENCLAW_GATEWAY_BIND=lan` so the published port works.

Set `OPENCLAW_DISABLE_BONJOUR=0` only with host networking, macvlan, or another network that passes mDNS.

<a id="troubleshooting-disabled-bonjour" />

### A node no longer finds the gateway in Docker

1. Check whether advertising is forced on or off:

   ```bash
   docker compose config | grep OPENCLAW_DISABLE_BONJOUR
   ```

2. Check that the gateway is reachable:

   ```bash
   curl -fsS http://127.0.0.1:18789/healthz
   ```

3. Connect directly instead:
   - Same host: `http://127.0.0.1:18789`
   - LAN: `http://<gateway-host>:18789`
   - Other networks: Tailnet MagicDNS or IP, SSH tunnel, or wide-area DNS-SD

4. If you forced advertising on, test multicast from the host with `dns-sd -B _openclaw-gw._tcp local.`. If nothing appears, set `OPENCLAW_DISABLE_BONJOUR=1` again.

<a id="escaped-instance-names-032" />

## Common failure modes

| Symptom                            | What to do                                                                                               |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Gateway is on another network      | Use Tailnet, SSH, or wide-area DNS-SD.                                                                   |
| Advertiser never finishes starting | Multicast is blocked. Set `discovery.mdns.mode: "off"` or `OPENCLAW_DISABLE_BONJOUR=1`.                  |
| Results vanish after sleep         | macOS can drop mDNS results temporarily; retry.                                                          |
| Browse works but resolve fails     | Use a simple machine name without emoji or punctuation, then restart the gateway.                        |
| Names contain `\032`               | Normal. DNS-SD escapes bytes as decimal `\DDD`; `\032` is a space. Clients should decode it for display. |

## Related

- [Discovery](/gateway/discovery) — discovery policy and transport selection
- [Gateway pairing](/gateway/pairing) — node pairing and approvals
- [`openclaw dns`](/cli/dns) — wide-area DNS-SD setup helper
