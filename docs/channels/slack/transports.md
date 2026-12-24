---
summary: "Socket Mode, HTTP Request URLs, and relay mode compared"
read_when:
  - Choosing between Socket Mode, HTTP Request URLs, and relay mode
  - Running several Gateway replicas behind a load balancer
  - Understanding Slack reconnect behavior
title: "Slack transports"
sidebarTitle: "Transports"
---

## Choosing a transport

Socket Mode and HTTP Request URLs support the same features. Pick by deployment.

| Concern                      | Socket Mode (default)                                                                                           | HTTP Request URLs                                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Public Gateway URL           | Not required                                                                                                    | Required (DNS, TLS, reverse proxy or tunnel)                                                                   |
| Outbound network             | Outbound WSS to `wss-primary.slack.com` must be reachable                                                       | No outbound WS; inbound HTTPS only                                                                             |
| Tokens needed                | Bot identity: bot token + App-Level Token with `connections:write`; user identity: user token + App-Level Token | Bot identity: bot token + Signing Secret; user identity: user token + Signing Secret                           |
| Dev laptop / behind firewall | Works as-is                                                                                                     | Needs a public tunnel (ngrok, Cloudflare Tunnel, Tailscale Funnel) or staging Gateway                          |
| Horizontal scaling           | One Socket Mode session per app per host; multiple Gateways need separate Slack apps                            | Stateless POST handler; multiple Gateway replicas can share one app behind a load balancer                     |
| Multi-account on one Gateway | Supported; each account opens its own WS                                                                        | Supported; each account needs a unique `webhookPath` (default `/slack/events`) so registrations do not collide |
| Slash command transport      | Delivered over the WS connection; `slash_commands[].url` is ignored                                             | Slack POSTs to `slash_commands[].url`; field is required for the command to dispatch                           |

<Note>
  **Pick Socket Mode** for single-Gateway hosts, dev laptops, and on-prem networks that can reach `*.slack.com` outbound but cannot accept inbound HTTPS.

**Pick HTTP Request URLs** when running multiple Gateway replicas behind a load balancer, when outbound WSS is blocked but inbound HTTPS is allowed, or when you already terminate Slack webhooks at a reverse proxy.
</Note>

<Warning>
  Slack can maintain multiple Socket Mode connections for one app and may deliver each payload to any connection. Separate OpenClaw gateways that share a Slack app therefore need equivalent routing and authorization configuration. Otherwise, use a separate Slack app per gateway, a single relay ingress, or HTTP Request URLs behind a load balancer. See [Using Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode#using-multiple-connections).
</Warning>

### Relay mode

Relay mode separates Slack ingress from the OpenClaw gateway. A trusted router holds the Slack Socket Mode connection and forwards each event to a gateway over an authenticated WebSocket. The gateway still uses its own bot token to call Slack.

```json5
{
  channels: {
    slack: {
      mode: "relay",
      botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
      relay: {
        url: "wss://router.example.com/gateway/ws",
        authToken: { source: "env", provider: "default", id: "SLACK_RELAY_AUTH_TOKEN" },
        gatewayId: "team-gateway",
      },
    },
  },
}
```

The relay URL must use `wss://` unless it targets localhost. Protect the bearer token and the router's route table: OpenClaw treats routed events as authorized. The router can set the default outbound username and icon with `slack_identity`.

Relay connections use the Gateway host's proxy environment (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, lowercase variants, and `NO_PROXY`). If the proxy fails, OpenClaw does not connect directly.

<a id="socket-mode-transport-tuning" />

## Reconnects

Socket Mode and relay connections reconnect on their own after network failures.
Invalid credentials, revoked tokens, and missing scopes stop the account; fix the
credential to reconnect. There are no timing settings to tune.

If your config still has `channels.slack.socketMode`, run
`openclaw doctor --fix` to remove its retired fields, and delete any other key
inside it by hand.
