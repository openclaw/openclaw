---
summary: "Gateway WS transport: packages, frame shapes, limits, errors, and WebRTC Talk control"
read_when:
  - Choosing the gateway protocol or client package to install
  - Sizing frames, payload limits, or compression behavior
  - Implementing Gateway-controlled WebRTC Talk
title: "Gateway protocol transport"
sidebarTitle: "Transport and framing"
doc-schema-version: 1
---

The packages, frames, limits, errors, and connection rules that apply to every method.

## npm packages

- [`@openclaw/gateway-protocol`](https://www.npmjs.com/package/@openclaw/gateway-protocol) has the schemas, validators, TypeScript types, and version constants. The package includes the generated [`protocol.schema.json`](https://unpkg.com/@openclaw/gateway-protocol@2026.8.1/protocol.schema.json) as a file to download; you cannot import it.
- [`@openclaw/gateway-client`](https://www.npmjs.com/package/@openclaw/gateway-client) is the reference Node client. Browsers use `@openclaw/gateway-client/browser`.

Package versions are separate from the protocol version and the CLI version. To choose a
version, see [Install the packages](/gateway/clients#install-the-packages). To run the
Gateway as a child process of your app, see [Embedding OpenClaw](/gateway/embedding).

## Transport and framing

The Gateway uses WebSocket text frames with JSON payloads. The first frame must be a
`connect` request.

| Frame    | Shape                                                                      |
| -------- | -------------------------------------------------------------------------- |
| Request  | `{type:"req", id, method, params, traceparent?, expectedProfileId?}`       |
| Response | `{type:"res", id, ok, payload\|error}`                                     |
| Event    | `{type:"event", event, payload, seq?, stateVersion?, recipientProfileId?}` |

Responses can arrive in a different order from the requests.

Browser Control UI clients can offer `session-reply-parts-v1` in `connect.params.caps`.
Only after confirmation in `hello-ok.features.capabilities`, a successful
`sessions.messages.subscribe` reply over 8 KiB and up to 256 KiB can arrive as
consecutive compact JSON messages: `["session-reply-parts-v1",id,offset,total,text]`.
Start with `["session-reply-parts-v1",` exactly. Count UTF-8 bytes from offset zero.
Fill each nonfinal part to the largest complete UTF-8 boundary within 8 KiB
(8,189–8,192 bytes). Discard incomplete replies on cancellation, local timeout,
disconnect or socket replacement.

After cancellation or timeout, a late part counts as activity only if it advances
a tracked reply on the same socket. Repeated or skipped offsets, changed totals,
and unknown request IDs do not reset the silence check. A late part does not
settle the call or extend another request's first-reply deadline. A matching
ordinary response still clears that deadline.
Clients that don't opt in receive ordinary responses.

| Limit                                     | Value                                                                                                                                        |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Frame size before connect                 | 64 KiB                                                                                                                                       |
| Frame size and send buffer after connect  | `hello-ok.policy.maxPayload` and `hello-ok.policy.maxBufferedBytes`                                                                          |
| Unauthenticated connections per client IP | 128 by default. See [pre-auth connection limits](/gateway/security/rate-limiting#unauthenticated-websocket-connections) for shared networks. |
| Wait before a request starts              | 30 seconds, then a retryable `UNAVAILABLE` with `details.reason: "request-start-timeout"`                                                    |

<a id="compression-threshold" />

The Gateway offers `permessage-deflate` compression to remote clients and compresses frames
of 1 KiB and larger. Local connections are not compressed. Size limits apply to the
uncompressed data.

### Errors

Errors have the shape `{ code, message, details?, retryable?, retryAfterMs? }`. Branch on
`code` and `details.code`, because `message` can change.

- A retryable `UNAVAILABLE` before a method starts means the Gateway is busy or starting. Retry after `retryAfterMs`.
- While the Gateway is suspended, `details.reason` is `"gateway-suspending"`. Wait for the `gateway.suspension` event with phase `accepting`, or retry after `retryAfterMs`.
- A missing scope returns `code: "FORBIDDEN"` with `details: { code: "MISSING_SCOPE", missingScope, requiredScopes }`. Over HTTP, the status is `403` and the same object is under `error.details`. Read it with `readMissingScopeError` or `readMissingScopeErrorDetails` from `@openclaw/gateway-protocol/gateway-error-details` or `@openclaw/gateway-client/browser`.
- The schemas are `GatewayErrorDetailsSchema` and `MissingScopeErrorDetailsSchema` in `@openclaw/gateway-protocol/schema`.

| Close code | Reason                                      |
| ---------- | ------------------------------------------- |
| `1007`     | `invalid JSON`                              |
| `1011`     | `gateway hello delivery failed`. Reconnect. |

A failed method leaves the connection open. If `connect` fails, you must complete a new
handshake before you use the connection.

### Retries

Methods with side effects require an idempotency key. If the connection drops, the request
may have run. Retry with the original key. For `chat.send`, see
[Retry a send](/gateway/protocol/rpc-session-control#retry-a-send).

### Live text and reconnects

- The first text frame you receive for a run contains a complete snapshot. Later frames append, or replace the text when `replace: true`.
- `seq` counts events on your connection. If it skips a number, reconnect. If the frame that shows the gap is a `chat` final, aborted, or error event, process it first.
- Sequence numbers inside a run's payload can skip. That is normal.
- After a reconnect, subscribe to your sessions again. The next text frame is a snapshot.
- `chat.history.inFlightRun.text` holds only the unsaved end of the current reply. `textThroughEventSeq` is the last event it covers: replace your text up to that event and keep later frames.
- `message.openclawDisplayContent` is the text to display in a final message; `message.content` is the complete result.
- An `agent` event with `stream: "item"` and `data.kind: "preamble"` can carry `preamble.retainedText`: the part of the live preview that still belongs to the answer.
- If several views share one connection, share the assembled text between them. The snapshot is sent once per connection.

### Tracing

Add a W3C `traceparent` (at most 128 characters) to a request to continue your trace. Send
one per request; the value on `connect` does not carry over. An invalid value is ignored,
but one that is too long makes the frame invalid.

Add `chat-send-timing` to `connect.params.caps` to receive diagnostic `chat.send_timing`
events.

### Long-operation receipts

Offer `long-operation-receipts-v1` to get an early `{status: "accepted"}` when one of these
operations starts. Check that `hello-ok.features.capabilities` repeats it. The receipt does
not mean the operation finished or was approved; wait for the final response.

- `agents.avatar.generate`, `ollama.pull.start`, `worktrees.restore`, and `projects.add` with `gitUrl`
- `/download` or `POST /dashboard` on `browser.request` or `browser.dashboard.request`
- `openclaw.chat`, `sessions.companion.ask`, `sessions.dispatch`, `sessions.move`, `sessions.reclaim`, and `sessions.compact` without `maxLines`
- `plugins.install`, `skills.install`, and `talk.session.close` without `discard` or `disposition`
- `wizard.next`, `web.login.wait`, `openclaw.setup.activate`, `openclaw.setup.auto`, `openclaw.setup.verify`, `openclaw.setup.welcome.start`, and `update.report` with `action: "submit"`
- `terminal.upload`, `device.scopes.waitUpgrade`, `exec.approval.waitDecision`, and `plugin.approval.waitDecision`
- `agent.wait` and `question.waitAnswer` when they wait at least 60 seconds

`tts.speak` receipts need a separate opt-in on top of `long-operation-receipts-v1`.
Offer both capabilities to get the early `{status: "accepted"}` for speech synthesis.
A client that offers only `long-operation-receipts-v1` settles `tts.speak` on its first
successful response and would drop the later audio if it received a receipt, so the
Gateway sends it only the final audio response.

### Profile binding

Profile binding makes sure an action runs as the person you expect. Use it only when
`hello-ok.features.capabilities` includes `profile-binding-v1`. If you need it and it is
missing, report that; do not send the action without it.

Send `expectedProfileId` (1 to 128 characters) on a request, using the ID from
`users.self`. On a mismatch, the error has
`details.reason: "EXPECTED_PROFILE_MISMATCH"` and `details.execution`:

| `details.execution` | Meaning                                                                            |
| ------------------- | ---------------------------------------------------------------------------------- |
| `not_started`       | This attempt did nothing.                                                          |
| `may_have_executed` | The method may have run. Check the outcome before you retry with the original key. |

Events can carry `recipientProfileId`, the profile the event was sent to. If it is missing
or different from the profile your view shows, do not apply the event. It does not say who
caused the event. Events before authentication, node events, and push notifications do not
have it.

## Connection keepalives

The Gateway sends WebSocket pings. Answer with a normal pong within 25 seconds; Control UI
browsers get 90 seconds. Sending other messages does not count as a pong. A proxy can answer
with an empty pong.

[Agent heartbeats](/gateway/heartbeat) are a different feature. Turning them off does not
turn off keepalives.

## Gateway-controlled WebRTC Talk

Send the `gateway-control-v1` capability with `talk.client.create`. Audio then flows directly
between your client and the provider, while the Gateway controls tools, transcripts,
steering, and closing. The result contains:

- `clientControl: { owner: "gateway" }`
- `clientSecret`, a single-use token that is valid for 60 seconds
- `offerUrl: "/plugins/openai/realtime/calls"`

Post your `application/sdp` offer to `offerUrl` with that token. Do not create a provider
control data channel. If the Gateway cannot control the call, the request fails with
`UNAVAILABLE`.

The Gateway tries OAuth first and then a Platform API key. Direct backend sockets and
unlisted or private realtime routes need a Platform API key.

Close your media connection when the Gateway connection is lost, or when a `talk.event` for
your `voiceSessionId` has `talkEvent.type: "session.closed"`. A `session.error` alone does
not end the call.
