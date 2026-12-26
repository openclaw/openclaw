---
summary: "Connect external agents to OpenClaw through the A2A 1.0 JSON-RPC protocol"
read_when:
  - You want an A2A-compliant agent to discover and message OpenClaw
  - You need to configure authenticated A2A peers or outbound agent messages
title: "A2A"
---

The A2A channel plugin connects OpenClaw to other agents through the Linux Foundation [Agent2Agent protocol](https://a2a-protocol.org). External agents discover the gateway through a public Agent Card and submit authenticated text tasks using the A2A 1.0 JSON-RPC binding. OpenClaw can also send messages to configured peer agents.

## Quick setup

Add the bundled plugin to your OpenClaw configuration and define a separate bearer token for each trusted peer:

```json5
{
  channels: {
    a2a: {
      enabled: true,
      advertisedUrl: "https://openclaw.example.com",
      peers: {
        hermes: {
          token: "${A2A_HERMES_TOKEN}",
        },
      },
    },
  },
}
```

Set `A2A_HERMES_TOKEN` to a strong, unique secret in the gateway environment, then restart the gateway. Use your externally reachable HTTPS origin as `advertisedUrl` when the gateway runs behind a reverse proxy. When `advertisedUrl` is omitted, the plugin uses the request origin, honoring forwarded HTTPS only from `gateway.trustedProxies` (the proxy must forward the original `Host`).

## Discover the Agent Card

Fetch the public A2A Agent Card without authentication:

```bash
curl http://127.0.0.1:18789/.well-known/agent-card.json
```

The card advertises the gateway JSON-RPC endpoint, supported text input and output, and one skill for each exposed OpenClaw agent. Set `channels.a2a.exposeAgents` to an array of agent IDs to limit which agents appear. If unset or empty, all configured agents are advertised.

`/.well-known/agent.json` returns the same card for older A2A clients.

## Send a task

Send an authenticated `SendMessage` JSON-RPC request to `/a2a/v1`:

```bash
curl http://127.0.0.1:18789/a2a/v1 \
  -H "Authorization: Bearer $A2A_HERMES_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": "request-1",
    "method": "SendMessage",
    "params": {
      "message": {
        "messageId": "message-1",
        "role": "ROLE_USER",
        "parts": [{ "text": "Summarize my latest project updates." }]
      }
    }
  }'
```

By default, the request waits for the agent response. A completed response contains a task with the reply in its artifact:

```json
{
  "jsonrpc": "2.0",
  "id": "request-1",
  "result": {
    "task": {
      "id": "<task-id>",
      "contextId": "<context-id>",
      "status": {
        "state": "TASK_STATE_COMPLETED",
        "timestamp": "2026-01-01T12:00:00.000Z"
      },
      "artifacts": [
        {
          "artifactId": "<artifact-id>",
          "parts": [{ "text": "Here are your latest project updates..." }]
        }
      ],
      "history": []
    }
  }
}
```

Include `message.contextId` on subsequent requests to continue the same conversation with a new task. Context IDs can contain letters, numbers, periods, underscores, colons, and hyphens, up to 128 characters.

Omit `message.taskId`; continuing an existing task is not supported. If supplied, unknown, expired, or other peers' task IDs return JSON-RPC error `-32001`, an owned task with a conflicting `message.contextId` returns `-32602`, and any other owned task returns `-32004`. None of these requests starts new work.

To return immediately while the agent continues working, add `"configuration": { "returnImmediately": true }` alongside `"message"` in `params`. The task reports `TASK_STATE_WORKING`. Requests that exceed `replyTimeoutMs` return the same working task and keep running.

If another turn is active in the same context, the new task waits behind it. Keep polling `GetTask` with the original task ID to get the reply. This also works while the agent waits for subagents.

Older clients can use `message/send` as an alias for `SendMessage`.

## Poll a task

Poll a task by sending its ID to `GetTask`:

```bash
curl http://127.0.0.1:18789/a2a/v1 \
  -H "Authorization: Bearer $A2A_HERMES_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "jsonrpc": "2.0",
    "id": "poll-1",
    "method": "GetTask",
    "params": { "id": "<task-id>" }
  }'
```

The task transitions from `TASK_STATE_WORKING` to `TASK_STATE_COMPLETED`, `TASK_STATE_FAILED`, or `TASK_STATE_REJECTED`. Older clients can use `tasks/get` as a compatibility alias.

`CancelTask` returns JSON-RPC error `-32004`. A running task cannot be stopped by a peer.

## Configure outbound peers

Add a peer URL when OpenClaw should send messages to another A2A agent. Set `outboundToken` when the remote agent requires its own bearer token:

```json5
{
  channels: {
    a2a: {
      enabled: true,
      peers: {
        hermes: {
          token: "${A2A_HERMES_TOKEN}",
          url: "https://hermes.example.com/a2a/v1",
          outboundToken: "${A2A_HERMES_OUTBOUND_TOKEN}",
        },
      },
    },
  },
}
```

Address outbound messages to `a2a:hermes`. OpenClaw uses the configured URL and keeps one conversation context per peer. A peer needs a `url` to receive messages.

To skip discovery and use one version exclusively, set `channels.a2a.peers.hermes.outboundProtocolVersion` to `"0.3"` or `"1.0"`. This also disables protocol retries.

By default, OpenClaw checks `/.well-known/agent-card.json` on the same origin without credentials or redirects. The card cannot change the configured destination. OpenClaw prefers 1.0 when the card advertises a matching 1.0 JSON-RPC interface at the exact configured URL. It uses 0.3 for an advertised legacy interface or when discovery is inconclusive, including HTTP 503, a timeout or an unreadable card. When discovery is inconclusive, the first send includes both `blocking: false` and `returnImmediately: true` so an existing OpenClaw peer can return its task ID without waiting for the answer. Pinned and advertised 0.3 peers receive only `blocking: false`.

If you are upgrading an existing configuration, keep your peer URL and tokens. Pin `"1.0"` before sending to a 1.0-only peer that lacks a usable card and rejects older methods without returning the request ID. Pin `"0.3"` to avoid discovery for a known legacy peer. A missing response ID never justifies repeating a send. Check the peer's task status before manually resending an unconfirmed message.

Peers receive only the agent's final replies, not status notices or error details. A failed run marks its task `TASK_STATE_FAILED` with the reason `Agent run failed`.

### Read an outbound answer with the message tool

The shared message tool supports sending a task and reading its result:

```json
{
  "action": "send",
  "channel": "a2a",
  "target": "hermes",
  "message": "Summarize this synthetic example."
}
```

When `readAvailable` is true, use the returned `taskId` as `messageId` to read
the same task. Usually the send result's `messageId` is the same remote task ID.
If the peer returns an empty or whitespace-only ID, or an ID equal to `unknown`,
`skipped`, or `suppressed` (ignoring surrounding whitespace and case),
`messageId` is the locally generated send ID instead. The exact peer value remains
in `taskId`. An empty ID cannot authorize a read. A peer context must contain
1 to 512 printable ASCII bytes. If it falls outside that range, the send
remains accepted with its task ID, the result omits `contextId`, and
`readAvailable` is false.

```json
{ "action": "read", "channel": "a2a", "target": "hermes", "messageId": "<remote-task-id>" }
```

A delegated read uses the version that accepted the task, even if the Agent Card
goes offline. An explicit pin takes precedence. In automatic mode, OpenClaw can
switch once from 1.0 (`SendMessage`, `GetTask`) to 0.3 (`message/send`,
`tasks/get`), or from 0.3 to 1.0 after inconclusive discovery, only when a JSON-RPC
2.0 error echoes the request ID and reports method not found (`-32601`) or
version not supported (`-32009`). An error without a matching ID cannot trigger
a second send. Native A2A sends reject `bestEffort: false` before contacting
the peer because direct delivery cannot guarantee durable queueing.

A read returns `taskId`, `contextId`, normalized `state`, `terminal`,
`inputRequired`, bounded artifact `text`, and optional `statusText`. It does not
send another task, poll automatically, resume a task, or cancel work. A working
task or read timeout means the caller can read the **same** task again later.
Each call has a 30-second total transport budget, including up to one second
for the Agent Card. Task reads are limited to 1 MiB of JSON. Artifact and
status text are each limited to 64 KiB. Task history, arbitrary
metadata, and nontext attachments are not returned.

A task ID is not read authority. An agent must have a receipt from a prior
message-tool send in the exact same agent, session key, and session incarnation,
to the same configured peer/account/endpoint/credential. The Gateway owns both
actions and rechecks the existing host read authority before each HTTP attempt
and before exposing the response. Model-authored identity fields cannot supply
that authority. Direct operator reads use the host's explicit operator authority.

Receipts are in memory, retained for up to 24 hours with a maximum of 500 entries,
and cleared when the channel stops. After restart, expiry, reset, eviction, or
peer credential/endpoint changes, agent reads fail closed: an operator must
reconcile the old task. A peer can also remove the task before your receipt expires.
If the peer reports `-32001`, ask an operator to check the original task with the peer.
For a temporary network failure, retry reading the same ID. Do not resend the work.

Sends without a remote task ID, correlated JSON-RPC response, or trusted source
session return `readAvailable: false`. Raw transport, forced core-queue delivery,
and one-shot CLI sends do not mint a message-tool read receipt. This is not durable
execution or an exactly-once guarantee.

## Configuration reference

| Key                                    | Type     | Default   | Description                                                                    |
| -------------------------------------- | -------- | --------- | ------------------------------------------------------------------------------ |
| `enabled`                              | boolean  | -         | Enables or disables the A2A channel.                                           |
| `advertisedUrl`                        | string   | request   | Public gateway origin used in the Agent Card.                                  |
| `replyTimeoutMs`                       | number   | `120000`  | Maximum blocking reply wait; allowed range is `5000` to `600000` milliseconds. |
| `rateLimitPerMinute`                   | number   | `30`      | Sliding-window request limit per peer; `0` disables the limit.                 |
| `exposeAgents`                         | string[] | all       | Agent IDs advertised as Agent Card skills.                                     |
| `peers`                                | object   | `{}`      | Trusted peers keyed by lowercase names up to 64 characters.                    |
| `peers.<name>.token`                   | string   | required  | Bearer token required when this peer sends requests to OpenClaw.               |
| `peers.<name>.url`                     | string   | -         | Peer JSON-RPC endpoint for outbound messages.                                  |
| `peers.<name>.outboundToken`           | string   | -         | Bearer token OpenClaw sends to the configured peer URL.                        |
| `peers.<name>.outboundProtocolVersion` | string   | automatic | Set `"0.3"` or `"1.0"` to skip discovery and use that version exclusively.     |

Peer names must begin with a lowercase letter or number and can also contain periods, underscores, and hyphens.

## Session isolation

Each peer and `contextId` pair gets its own agent session, regardless of `session.dmScope`. Remote peer content never joins your main session, and one peer cannot read another peer's conversation.

For agent bindings, use the configured peer name as the direct-peer ID, such as `hermes`. A context-specific `hermes:<contextId>` binding wins over the peer binding, which wins over broader A2A account or channel routes.

## Security

Agent Card discovery is intentionally public: anyone who can reach the gateway can read the instance description and exposed agent IDs. Use `exposeAgents` to limit disclosure, and expose the gateway through HTTPS when it is reachable over an untrusted network.

Every JSON-RPC request requires a configured peer bearer token. There is no unauthenticated mode. Use a different strong token for each peer and keep tokens out of source control. To rotate one, update the gateway environment and restart.

A2A peers send tasks, not user commands. Messages beginning with `/` are rejected with `TASK_STATE_REJECTED`. Peers cannot change session settings or resolve approvals, even with the message role `ROLE_USER`.

Tasks run with the tools and permissions of their routed agent. Work that needs approval waits, as a working task, until an operator decides through a user channel or the Control UI.

| Limit                    | Value                                                                     |
| ------------------------ | ------------------------------------------------------------------------- |
| Request or response size | 1 MiB                                                                     |
| JSON-RPC batch           | 30 entries                                                                |
| Message text             | 64 KiB; longer text is shortened with a marker                            |
| Request rate             | 30 per minute per peer (`rateLimitPerMinute`), including invalid requests |

Set `rateLimitPerMinute` to `0` only on a separately protected network. Rate-limited requests return a JSON-RPC error with HTTP status 200.

Outbound messages go only to the peer URLs you configure. Inbound callers cannot redirect them.

## A2A 1.0 limitations

The plugin supports text messages and structured JSON data parts, which are added as JSON text. File URL and raw binary parts are ignored. Streaming, push notifications, task cancellation, task listing, extended Agent Cards, and multi-tenant routing are not supported.

Push notification methods return JSON-RPC error `-32003`. Other recognized unsupported methods return `-32004`; unknown method names return `-32601`.

A repeated `messageId` from the same peer returns the existing task while it is kept. Use a new `messageId` for new work.

Finished tasks are kept for up to 24 hours, at most 500, and survive Gateway restarts. A task that is still running when the Gateway restarts is marked failed and does not resume.

## Related

- [Channels overview](/channels)
- [Channel routing](/channels/channel-routing)
- [Gateway security](/gateway/security)
- [Channel plugin SDK](/plugins/sdk-channel-plugins)
- [A2A plugin reference](/plugins/reference/a2a) — manifest, config, and tool reference for the plugin
