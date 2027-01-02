---
summary: "Claim inbound messages and rewrite or cancel outbound deliveries"
read_when:
  - You are claiming an inbound message before the normal model dispatch
  - You are taking over reply generation with reply_dispatch
  - You need to rewrite or cancel an outbound message or reply payload
title: "Message and delivery hooks"
sidebarTitle: "Messages"
---

Inbound interception, reply takeover, and outbound delivery policy. Part of the [Plugin hooks](/plugins/hooks) guide.

## Message hooks

For inbound interception, `before_dispatch` receives the incoming message
before ordinary model dispatch. Return `{ handled: true, text: "..." }` to
send a final reply, or `{ handled: true }` to handle it without text. This is a
claim, not an API for rewriting outbound or inbound content.

Channel implementations can obtain the existing host-owned hook runner from
`openclaw/plugin-sdk/plugin-hook-runtime`. This focused subpath avoids the deprecated
`plugin-runtime` barrel and does not create or expose another registry.

`before_channel_attachment_load` prepares an admitted durable transport update before
native attachment downloads or transcription. Telegram currently supplies it
for ordinary singleton `message` and `edited_message` updates after the native
spool commits and claims the update and the native sender/group/topic gate accepts
it, on both polling and webhook paths. Fresh messages also pass native dispatch
deduplication before preparation; edits retain their silent native authorization
and cache-only handling. Original control commands recognized by the native
command detector, native-command config grants, and all album members bypass
preparation. Their original payloads remain with their native command or collective
album owners, whether the command is authorized or denied. Other update kinds
retain native handling. Return `{ text, suppressAttachments: true }` to use prepared
text without loading the original attachments; fresh messages continue to native
dispatch and edits update the native reply cache. Return nothing to leave the
update unchanged. The first preparer returning a result wins in priority order.

The event's `providerUpdate` is an event-owned DTO containing channel-specific
primitive identity, text/caption and attachment facts. It never aliases the native
transport update. Telegram includes sender/chat IDs, bot flag, message/update IDs,
thread/reply IDs and media IDs/size; it excludes channel credentials. Treat its
sender, chat, message, and update identifiers as **untrusted transport facts**,
not authenticated requester authority. Telegram has applied its ordinary sender/group/topic allowlist checks, but final
route-bound ingress evidence is still owned by the later native context builder.
Plugins must verify their own consent and target binding before processing content.
A preparer awaiting work must recheck its own consent before private I/O and before
returning prepared content; if that consent is revoked, reject the preparation.
The generic hook host has no consent store or automatic revocation detector.
A rejection leaves the original update with the native retry owner; it does not
authorize a later retry to bypass the preparer's consent check.
Never mutate this event. Registration honors
the existing `allowConversationAccess` policy. No bot token or
other channel credential is provided. The result can change only body and
attachment fields; native transport identity, routing, and reply metadata remain
channel-owned. This hook grants no requester-bound subagent or delivery authority.

Long preparation must honor `ctx.abortSignal` and report actual liveness through
`ctx.heartbeat()` at `ctx.heartbeatIntervalMs` while its operation is active.
The heartbeat capability expires when that handler returns, fails, times out, or
is cancelled. It never adopts the update or clears the native pre-adoption
watchdog. Errors fail closed back to the existing native retry owner; retries
receive the original spooled payload. Reuse durable terminal preparation receipts
rather than repeating accepted or uncertain operations. Scope closure fences
late results; it does not cancel previously accepted external work.

For private Telegram preparation clients, the activated Telegram `runtime-api.js`
public surface exports `asTelegramClientFetch`, `createTelegramClientFetch`, and
`getOrCreateAccountThrottler`. Compose `createTelegramClientFetch` with the native
transport and the service shutdown signal. Use the existing `asTelegramClientFetch`
type adapter both for the transport fetch passed into the wrapper and for its
result passed to grammY: grammY's Node types include the `node-fetch` namespace,
while the native transport and wrapper provide callable fetch implementations.
Install the throttler's `.transformer` on the grammY API client. This preserves
native request/body deadlines, cancellation, and token-scoped flood waits.
The service owns and closes its transport on shutdown and startup failure.

`reply_dispatch` is the advanced takeover hook: it receives the finalized
message context and a host dispatcher, and a handled result reports
`queuedFinal` and delivery `counts`. Use `before_agent_reply` for a simple
synthetic reply, and the sending hooks below to transform outgoing payloads.

Runtime takeovers should forward `ctx.onPreparedAgentRunStart`,
`ctx.userTurnTranscriptRecorder`, and optional
`ctx.prepareAssistantTranscriptMessage` to their runtime helper. The ACP dispatch
helper forwards all three automatically. If you do not share the recorder, the runtime
and the Gateway can both save the same user turn. Mark the turn as saved only after the
transcript write succeeds.

If `ctx.turnAdoption` is present, await its `adopt()` immediately before you submit the
input to your backend. If `adopt()` fails, throw instead of returning a handled result, so
the message can be retried. Its `assertCurrent()` throws after the dispatch has ended.
The ACP helper does this automatically.

The `options` field of `onPreparedAgentRunStart` controls who reports chat completion:

- To let the host report it, offer `completionSource: "reply-dispatch"` with a
  `getResult()` callback and `transcriptStart` (the prepared boundary, or `null` for a run
  without a transcript). The host accepts by returning `"reply-dispatch"` synchronously.
- `getResult()` returns `terminalOutcome` and, when the assistant message was saved, an
  `assistantTranscript` receipt (target, message ID, idempotency key, and optional
  projection anchor). The receipt prevents a duplicate append.
- Omit this when your runtime's own events already report chat completion.
- Wrappers must forward the whole notification and its return value.

`onAgentRunStart` is deprecated; see
[run-start migration](/plugins/sdk-migration/compatibility-policy#reply-run-start-transcript-facts).

Use `eligibleDispatchKinds: ["acp"]` for an ACP-only dispatcher, so that it does not
block ordinary agent sessions. `ctx.dispatchKind` is `acp` or `agent`. An omitted, empty,
or invalid list matches every kind.

For ACP dispatch, an error or timeout in `reply_dispatch` ends the turn as a task error.
OpenClaw does not try another handler, because yours may already have started work.

Use message hooks for channel-level routing and delivery policy:

- `message_received`: observe inbound content, sender, `threadId`,
  `messageId`, `senderId`, optional run/session correlation, ordered `media`,
  normalized `location`, stable `providerUpdate` identity when supplied by the
  channel, and metadata.
- `message_sending`: rewrite `content` or return `{ cancel: true }`.
- `reply_payload_sending`: rewrite normalized `ReplyPayload` objects
  (including `presentation`, `delivery`, media refs, and text) or return
  `{ cancel: true }`.
- `message_sent`: observe final success or failure.

For audio-only TTS replies, `content` may contain the spoken transcript. Rewriting it does
not change the audio or add a caption.

`reply_payload_sending` events may include `usageState`, a best-effort snapshot of the
turn's model, usage, and context.

Message hook contexts expose stable correlation fields when available:
`ctx.sessionKey`, `ctx.runId`, `ctx.messageId`, `ctx.senderId`, `ctx.trace`,
`ctx.traceId`, `ctx.spanId`, `ctx.parentSpanId`, and `ctx.callDepth`. Inbound
and `before_dispatch` contexts also expose reply metadata when the channel
has visibility-filtered quoted message data: `replyToId`, `replyToIdFull`,
`replyToBody`, `replyToSender`, and `replyToIsQuote`. Prefer these fields and
`threadId` over channel-specific metadata.

Inbound claim and message-received events expose `media?:
PluginHookMediaFact[]` as the standard attachment API. Each fact can carry
`path`, `url`, `contentType`, `kind`, `transcribed`, `messageId`, `source`, and
`workspaceDir`; array position is attachment identity. Attachments from a
quoted or replied-to message carry `source: "quote"`; attachments sent with
the current message omit `source`. When a remote attachment
has not been staged locally yet, `media` is omitted,
`mediaStagingPending: true`, and `originalMedia` contains the provider-side
facts. Do not treat `originalMedia.path` as locally readable until a later
staged event supplies `media`.

The singular/plural `mediaPath`, `mediaUrl`, `mediaType`, `mediaPaths`,
`mediaUrls`, `mediaTypes`, and matching `originalMedia*` metadata properties are
deprecated compatibility aliases. New hooks should use the typed top-level
arrays.

Decision rules:

- `message_sending` with `cancel: true` is terminal.
- `message_sending` with `cancel: false` is treated as no decision.
- Each `message_sending` handler receives the original event content. The last
  returned `content` wins; a later handler can still cancel delivery.
- `reply_payload_sending` runs after payload normalization and before channel
  delivery, including replies routed back to the originating channel.
  Handlers run sequentially and each handler sees the latest payload produced
  by higher-priority handlers.
- In native webchat, changing the text of the final failure reply changes the
  notice in live chat, reloaded history, and the session list. A canceled or empty
  reply keeps the original notice. Provider policy notices keep their required wording.
- `reply_payload_sending` payloads do not expose runtime trust markers such as
  `trustedLocalMedia`; plugins can edit payload shape but cannot grant local
  media trust.
- `message_sending` can return `cancelReason` and `metadata` with a cancellation.
  Message lifecycle APIs report it as suppressed delivery with reason
  `cancelled_by_message_sending_hook`. Older direct delivery returns an empty array.
- `message_sent` is observation-only. Handler failures are logged and do not
  change the delivery result.
