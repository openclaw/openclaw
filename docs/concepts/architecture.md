---
summary: "WebSocket gateway architecture, components, and client flows"
read_when:
  - Working on gateway protocol, clients, or transports
title: "Gateway architecture"
---

## Overview

One long-running **Gateway** per host connects to all your channels, such as
Discord, iMessage, Signal, Slack, Telegram, WebChat, and WhatsApp. Everything else
connects to it over **WebSocket**, by default at `127.0.0.1:18789`.

## Components and flows

<a id="gateway-daemon" />
<a id="clients-mac-app-cli-web-admin" />
<a id="nodes-macos-ios-android-headless" />
<a id="webchat" />

| Component   | What it does                                                                                                                                                                                                              |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Gateway** | Keeps channel and provider connections open. Answers requests and sends events such as `agent`, `chat`, `presence`, `health`, `heartbeat`, and `cron`. Serves hosted widgets at `/__openclaw__/canvas/` on the same port. |
| **Clients** | The macOS app, CLI, web UI, and automations. They send requests such as `health`, `status`, `send`, `agent`, and `system-presence`, and receive events such as `tick`, `agent`, `presence`, and `shutdown`.               |
| **Nodes**   | macOS, iOS, Android, or headless devices that connect with `role: node`. They offer commands such as `camera.*`, `screen.record`, and `location.get`. The macOS app also offers `canvas.*`.                               |
| **WebChat** | A web UI that reads history and sends messages through the Gateway.                                                                                                                                                       |

## Connection lifecycle (single client)

```mermaid
sequenceDiagram
    participant Client
    participant Gateway

    Client->>Gateway: req:connect
    Gateway-->>Client: res (ok)
    Note right of Gateway: or res error + close
    Note left of Client: payload=hello-ok<br>snapshot: presence + health

    Gateway-->>Client: event:presence
    Gateway-->>Client: event:tick

    Client->>Gateway: req:agent
    Gateway-->>Client: res:agent<br>ack {runId, status:"accepted"}
    Gateway-->>Client: event:agent<br>(streaming)
    Gateway-->>Client: res:agent<br>final {runId, status, summary}
```

## Wire protocol (summary)

- Transport: WebSocket, text frames with JSON payloads.
- First frame **must** be `connect`.
- After handshake:
  - Requests: `{type:"req", id, method, params}` → `{type:"res", id, ok, payload|error}`
  - Events: `{type:"event", event, payload, seq?, stateVersion?}`
- `hello-ok.features.methods` and `events` do not list every method you can call.
- `send` and `agent` require an idempotency key, so that a retry does not send or
  run twice.
- Nodes must include `role: "node"` plus caps/commands/permissions in `connect`.
- Events are not replayed. After a gap, refresh the state you need.

Authentication depends on `gateway.auth.mode`:

- **Token or password**: send the secret in `connect.params.auth.token` or
  `connect.params.auth.password`. Either field works.
- **`trusted-proxy`**, or Tailscale Serve with
  `gateway.auth.allowTailscale: true`: the request headers identify the user.
- **`none`**: no shared secret. Do not use this on a public or untrusted network.

## Pairing and local trust

- Every client and node sends a **device identity** when it connects.
- A new device needs pairing approval. The Gateway then gives it a **device token**
  for later connections.
- Direct loopback connections can be approved automatically. Tailnet and LAN
  connections need explicit approval, even from the same host.
- Every connection must sign the `connect.challenge` nonce. If a paired device's
  `platform` or `deviceFamily` changes, it must be paired again.
- Gateway auth (`gateway.auth.*`) applies to **all** connections, local or remote.

Details: [Gateway protocol](/gateway/protocol), [Pairing](/channels/pairing),
[Security](/gateway/security).

<a id="protocol-typing-and-codegen" />

## Remote access

- Preferred: Tailscale or VPN.
- Alternative: SSH tunnel

  ```bash
  ssh -N -L 18789:127.0.0.1:18789 user@gateway-host
  ```

- The same handshake + auth token apply over the tunnel.
- TLS + optional pinning can be enabled for WS in remote setups.

## Operations snapshot

- Start: `openclaw gateway` (foreground, logs to stdout).
- Health: `health` over WS (also included in `hello-ok`).
- Supervision: launchd/systemd for auto-restart.

### Timed work and shutdown

If the machine sleeps, work that came due runs once after it wakes. Missed repeats
are not run again one by one.

Plugins schedule work through the Gateway. See
[Service scheduling](/plugins/sdk-runtime/gateway-and-nodes#service-scheduling).

## Invariants

- Only one Gateway per host can use a WhatsApp session.
- If the first frame is not a valid JSON `connect`, the Gateway closes the connection.

## Related

- [Agent Loop](/concepts/agent-loop) — detailed agent execution cycle
- [Gateway Protocol](/gateway/protocol) — WebSocket protocol contract
- [Queue](/concepts/queue) — command queue and concurrency
- [Security](/gateway/security) — trust model and hardening
- [Network](/network) — the hub for how OpenClaw connects, pairs, and secures devices across localhost, LAN, and tailnet
