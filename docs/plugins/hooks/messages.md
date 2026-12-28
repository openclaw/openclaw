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
- `message_sent`: observe terminal delivery, including `runId` on the event
  and context when a producing run is known. `messageId` retains its existing
  channel-specific meaning. Optional `receipt.platformMessageIds` and
  `receipt.parts` (`index`, `kind`, `platformMessageId`) describe accepted
  platform messages, not attachments merely prepared by the assistant. A part's
  kind is `unknown` when the channel does not report it. Receipts exclude raw
  provider objects, targets, media URLs, local paths, and edit/delete tokens.

The optional `outcome` is `sent`, `suppressed`, `unconfirmed`, `partial_failed`, or `failed`.
`unconfirmed` means the channel returned no message identity and did not confirm
that it skipped the send. Unlike deliberate suppression, delivery may have occurred.
A failure may also carry `failureStage` (`queue`, `platform_send`, or `unknown`).
A receipt lists accepted parts only; it does not claim every intended attachment
was sent. Check the outcome as well as the receipt. Legacy `success` remains
unchanged. For example, Telegram can deliver fallback text for a missing file
with `success: true` and `outcome: "partial_failed"`. Slack can report a partial
failure without a receipt when the response URL returns no message IDs.

Queue-owned terminal events additionally carry the logical `deliveryId` and
one-based `attemptNumber`. Recovery preserves the delivery ID and uses the
recorded attempt for reconciliation or the newly reserved attempt for a replay.
A multipart payload's IDs are grouped in its receipt; a batch can emit several
payload events with the same delivery/attempt pair. `receipt.scope` is `payload`
when the IDs belong to that payload. If recovery has only an aggregate receipt,
each event repeats it with scope `batch`. Count it once per delivery and attempt;
do not assign its parts to individual payloads, even when the counts match.
Direct sends do not mint a durable identity, and sends without a producing run
omit `runId`. Hooks remain
best-effort observations, not durable notifications or an exactly-once guarantee.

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
