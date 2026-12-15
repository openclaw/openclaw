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
helper forwards all three automatically. Share the recorder so the runtime and
Gateway do not append the same user turn independently; mark runtime
persistence only after a successful transcript write.

The optional `ctx.turnAdoption` handle transfers custody of the input to a
runtime takeover. Await `adopt()` immediately before backend submission; the host
acknowledges adoption once and stops the ingress startup watchdog. Its
`assertCurrent()` throws after dispatch cleanup or a failed adoption. Propagate
adoption failures instead of returning a handled result so the input remains
retryable. Forward the same handle through adapters, including when rebuilding
the message context. The ACP helper does this automatically. Older callers may
omit the handle; no SDK migration is required.

The host-provided preparer records display ownership before the stored
assistant append, using original runtime text captured before transcript-only
hooks. It preserves raw content and IDs and grants no file access or write
authority. Keep it in process and bound to its owning turn; after that turn
aborts, is replaced, or completes, it returns the message unchanged.

The `options` field of the `onPreparedAgentRunStart` notification can offer
`completionSource: "reply-dispatch"` with a `getResult()` callback. Its required
`transcriptStart` field carries the prepared boundary or `null` for a run without
a transcript. The host must
return `"reply-dispatch"` synchronously to accept completion ownership; observers
and other callback results leave lifecycle completion unchanged. Wrappers must
forward the complete notification and its return value. The deprecated
`onAgentRunStart` callback retains its positional arguments for released plugins;
see [run-start migration](/plugins/sdk-migration/compatibility-policy#reply-run-start-transcript-facts).
After dispatch settles,
`getResult()` supplies the recorded `terminalOutcome` and, when an
assistant write succeeded, its `assistantTranscript` receipt (target, message
ID, idempotency key, and optional projection anchor). The host then emits one
chat completion from the delivered, post-hook payloads while retaining runtime
lifecycle events. A receipt prevents a duplicate append; it does not authorize
writes to a replaced session. Omit this declaration for runtimes whose event
stream already owns chat completion.

Use `eligibleDispatchKinds: ["acp"]` for an ACP-only dispatcher. The host
classifies the resolved target, including conversation bindings, and passes
`ctx.dispatchKind` as `acp` or `agent`. Stored ACP metadata and ACP session keys
both select `acp`; a missing ACP binding does not fall back to agent dispatch.
The host applies the same eligibility check before invocation and when deciding
whether a hook prevents durable chat admission. An ACP-only hook therefore
does not block ordinary agent sessions. Omitted, empty, malformed, or partly
unknown eligibility lists remain unrestricted. Missing or unknown dispatch
context also keeps the hook eligible.

For ACP dispatch, a thrown `reply_dispatch` error or timeout ends the turn as a
task error. The host does not try another handler or the ordinary agent runtime:
the invoked handler may already have started work. Missing handlers and explicit
declines retain their fallback behavior.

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

For audio-only TTS replies, `content` may contain the hidden spoken
transcript even when the channel payload has no visible text/caption.
Rewriting that `content` updates the hook-visible transcript only; it is not
rendered as a media caption.

`reply_payload_sending` events may include `usageState`, a best-effort live
per-turn model/usage/context snapshot. Durable delivery, recovered replay, and
replies without exact run correlation omit it.

Message hook contexts expose stable correlation fields when available:
`ctx.sessionKey`, `ctx.runId`, `ctx.messageId`, `ctx.senderId`, `ctx.trace`,
`ctx.traceId`, `ctx.spanId`, `ctx.parentSpanId`, and `ctx.callDepth`. Inbound
and `before_dispatch` contexts also expose reply metadata when the channel
has visibility-filtered quoted message data: `replyToId`, `replyToIdFull`,
`replyToBody`, `replyToSender`, and `replyToIsQuote`. Prefer these
first-class fields before reading legacy metadata.

`before_dispatch` receives the assigned inbound `messageId` in both its event
and context.

Prefer typed `threadId` and `replyToId` fields before using channel-specific
metadata.

Inbound claim and message-received events expose `media?:
PluginHookMediaFact[]` as the standard attachment API. Each fact can carry
`path`, `url`, `contentType`, `kind`, `transcribed`, `messageId`, and
`workspaceDir`; array position is attachment identity. When a remote attachment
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
  notice in live chat, reloaded history, and the session list. The run still
  fails immediately, and recovery actions such as **Try again** remain available
  when eligible. An unchanged, canceled, or empty reply keeps the original
  failure notice, as does a hook that fails or times out without a rewrite.
  If the Gateway stops before the hook settles, the original notice is still
  available after restart. Provider policy notices retain their required wording.
- `reply_payload_sending` payloads do not expose runtime trust markers such as
  `trustedLocalMedia`; plugins can edit payload shape but cannot grant local
  media trust.
- `message_sending` can return `cancelReason` and bounded `metadata` with a
  cancellation. New message lifecycle APIs expose this as a suppressed
  delivery outcome with reason `cancelled_by_message_sending_hook`; legacy
  direct delivery keeps returning an empty result array for compatibility.
- `message_sent` is observation-only. Handler failures are logged and do not
  change the delivery result.
