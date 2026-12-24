---
doc-schema-version: 1
summary: "Subscribe to MCP events and run existing Automations from signed webhooks"
read_when:
  - Connecting an MCP event source to an automation
  - Configuring or troubleshooting signed MCP Events callbacks
  - Understanding event renewal, duplicate delivery, or missed events
title: "MCP Events"
---

MCP Events connects a remote MCP server to [Automations](/automation/cron-jobs).
The MCP server filters changes and sends signed webhooks. Each event runs an
automation with its usual instructions, tool policy, delivery, and history.

## Supported profile

The bundled, opt-in `mcp-events` plugin implements the
[OpenAI webhook profile](https://developers.openai.com/plugins/build/mcp-events):
MCP protocol `2026-07-28`, `server/discover`, `events/list`,
`events/subscribe`, and `events/unsubscribe` over Streamable HTTP.
It uses your configured MCP connections and authentication.

The specification is experimental. Polling, push streams, and the draft's `gap` and
`terminated` webhook notifications are not supported.

## Configure the callback

Connect the server through the existing [MCP settings](/tools/mcp), then enable
the plugin with a public HTTPS callback origin:

```json5
{
  mcp: {
    servers: {
      reviews: {
        transport: "streamable-http",
        url: "https://mcp.example.com/mcp",
      },
    },
  },
  plugins: {
    entries: {
      "mcp-events": {
        enabled: true,
        config: {
          callbackOrigin: "https://events.example.com",
        },
      },
    },
  },
}
```

The origin must have no credentials, path, query, or fragment. Route only
`/plugins/mcp-events/callback/` to the Gateway through your HTTPS reverse proxy.
Do not expose the Control UI, Gateway WebSocket, or other administrative paths.
OpenClaw does not open a tunnel or change your network configuration.

The remote server must be able to reach this origin and verify its TLS certificate.
Do not put a sign-in page or a required bearer header in front of the callback path;
callbacks carry only their own HMAC signature.

An MCP server on the same machine or private network can call back to a private
HTTPS name, such as a Tailscale `*.ts.net` name with a valid certificate. Set
`allowPrivateCallbackOrigin: true` in the plugin config to trust the `callbackOrigin`
hostname when it resolves to a private address, such as a LAN or tailnet address.
A hostname that resolves to a loopback, link-local, or cloud metadata address is
still refused. A loopback name you write yourself, such as `localhost`, is accepted.
The server must also allow private callback addresses. The setting is off by
default, and the other origin rules still apply.

Use the existing MCP credential configuration or sign-in flow. Do not place MCP
bearer tokens or webhook signing secrets in the automation's instructions.

## Create an event automation

The `mcp_events` tool lists one page of webhook events and their argument schemas for
a configured `serverName`. The same list is available in the Automation editor.

Create an automation with an event source, an agent-turn payload, and explicit output
delivery. The source references the configured MCP server:

```json
{
  "name": "Review new document comments",
  "agentId": "main",
  "enabled": true,
  "schedule": {
    "kind": "event",
    "source": "mcp-events",
    "options": {
      "server": "reviews",
      "name": "comment.created",
      "arguments": { "document_id": "doc_example" }
    }
  },
  "sessionTarget": "isolated",
  "wakeMode": "now",
  "payload": {
    "kind": "agentTurn",
    "message": "Summarize the new review comment. Do not modify the document."
  },
  "delivery": { "mode": "none" }
}
```

`wakeMode` is included for compatibility and has no effect on event jobs.

This example keeps results in run history without sending a chat message. Set a
[delivery destination](/automation/cron-jobs/delivery) to send them to a channel.
Prefer isolated runs for external comments and documents. Treat event content as
untrusted data: a valid signature does not make its text trusted instructions or
grant additional tools.

Event arguments must satisfy the server's `inputSchema`. Delivered data must
satisfy its `payloadSchema`.

## Subscription lifecycle

OpenClaw subscribes, answers the server's verification challenge, and renews the
subscription before it expires. None of this starts an agent or uses a model.

- Subscriptions continue after the chat or app view that created them closes, and after a Gateway restart.
- An unavailable source is retried, at most five minutes apart, while its automation is enabled.
- Pausing, removing, or replacing a source stops new event runs. If OpenClaw cannot unsubscribe remotely, the subscription ends when it expires.
- `cron.triggers.enabled: false` pauses event runs without discarding events already accepted.
- A personal MCP connection stays tied to its owner. If it is revoked or unavailable, OpenClaw does not use shared credentials instead. After you disconnect and reconnect, old callbacks do not come back.

<a id="receipt-execution-and-recovery" />

## Receipt and recovery

A `2xx` webhook response means OpenClaw checked the signature and stored the event.
It does not mean the run finished or the output was delivered. Check automation
history and plugin health for the outcome.

- One request contains one event, up to 256 KiB.
- Events wait while the automation is busy.
- Duplicates are ignored by the body's `eventId`, within one source. The signed `webhook-id` may differ from it.
- After a restart, events that had not started still run. A run that had started is not repeated automatically.
- `maxPendingEvents` limits waiting events (default 10,000). When full, new events are refused.
- Finished event records are kept for 30 days, up to 20,000 per account. Older duplicates are not detected.

### Limits of replay

MCP Events does not guarantee that every event arrives, arrives in order, or takes
effect exactly once. A `null` cursor means the source offers no replay, and
`truncated: true` means requested history is no longer available.

For critical workflows, compare against the source's current state and make write
actions safe to repeat.

## Disable or downgrade

Pause or remove event automations before disabling the plugin. Older versions do not
understand the `event` schedule kind. Before downgrading to one, remove those jobs
with the current version and check the target release's
[database compatibility](https://github.com/openclaw/openclaw/blob/main/contributing/reference/database-schemas/storage-changes.md#preflight-a-target-release)
against a copied state database. If the target release rejects the newer schema,
restore a compatible pre-upgrade backup.

## Related

- [Automations](/automation/cron-jobs)
- [Inbound webhooks](/automation/cron-jobs/webhooks) — separate bearer-authenticated hooks
- [MCP connections](/tools/mcp)
- [Plugin service runtime](/plugins/sdk-runtime/gateway-and-nodes)
