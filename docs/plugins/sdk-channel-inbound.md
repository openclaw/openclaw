---
summary: "Inbound event helpers for channel plugins: context building, shared runner orchestration, session record, and prepared reply dispatch"
title: "Channel inbound API"
doc-schema-version: 1
read_when:
  - You are building or refactoring a messaging channel plugin receive path
  - You need shared inbound context construction, session recording, or prepared reply dispatch
  - You are migrating old channel turn helpers to inbound/message APIs
---

Channel receive paths follow one flow:

```text
platform event -> inbound facts/context -> agent reply -> message delivery
```

Use `openclaw/plugin-sdk/channel-inbound` to receive events and dispatch replies. Use
`openclaw/plugin-sdk/channel-outbound` to send messages, track receipts, and show live
previews.

## Core helpers

Use `runtime.channel.inbound.buildContext` from the host that registered the
channel. After selecting the final agent and session, call the
[channel ingress resolver](/plugins/sdk-channel-ingress#runtime-resolver)
with the matching `contextBinding`. For an admitted event, pass its exact result
alongside your normalized facts.

```ts
const ctx = await runtime.channel.inbound.buildContext({
  ...facts,
  channelIngress: result,
});
```

Each result can be used for one build attempt, even if the build fails. Only channels bundled
with OpenClaw or installed as trusted official plugins get a trusted participant identity from
it; other plugins can use the resolver for policy decisions. Never reconstruct that identity
from context fields. Use `channelIngress: "unsupported"` only on a receive path known to lack
ingress support.

Pass sender and chat metadata through `facts.channelContext`. Plugin hooks receive it as
`ctx.channelContext`. For channel-specific fields, augment `PluginHookChannelSenderContext` or
`PluginHookChannelChatContext` from `openclaw/plugin-sdk/channel-inbound`. The standalone
`buildChannelInboundEventContext` is deprecated and cannot establish participant identity.

```ts
import {
  runChannelInboundEvent,
  dispatchChannelInboundReply,
} from "openclaw/plugin-sdk/channel-inbound";
```

- `runChannelInboundEvent(...)`: runs ingest, classify, preflight, resolve,
  record, dispatch, and finalize for one inbound platform event.
- `dispatchChannelInboundReply(...)`: records and dispatches an already
  assembled inbound reply with a delivery adapter.

### Replies and quotes

Pass the platform's reply reference as `reply.replyToId`, even when you cannot fetch the parent
message. Pass available parent text and sender facts as `supplemental.quote`. Core applies the
configured context visibility and shows the relationship to the model. Quoted bot text does not
by itself admit a bot-authored turn.

Quotes of the bot's own messages keep their text and skip their media. To change that, set
`suppressSelfQuoteBody: true` or `suppressSelfQuoteMedia: false`.

To display the quoted message ID in the Control UI, set the optional
`MsgContext.ExternalReply` to `{ channelLabel, messageId }` only after your adapter's
quote visibility policy permits showing the immediate parent's ID. Omit the field
if the parent is hidden or its ID is unknown. Both strings must be nonempty after
trimming. The limits are 80 UTF-16 code units for the channel label and 256 for
the message ID. OpenClaw saves this attribution in the transcript for display only.

The shared reply delivery pipeline binds delivery, dispatcher, and reply-option
callbacks to the managed channel instance that admits the turn. Provider or
harness execution can invoke them without changing which channel runtime they
use. Callback arguments and results keep their original identities, and plugin
retirement still stops new callback calls.

Results from `resolveCommandAuthorization(...)` and the preferred
`await resolveCommandAuthorizationAsync(...)` also expose
`assertAuthorizedCurrent?: () => void`. This rechecks the original command
admission against current command policy; `isAuthorizedSender` remains an
admission snapshot. Retain this callback across awaited preparation and recheck
it before a command effect, including for non-owner senders. It does not grant
ownership or replace channel, pairing, or `assertOwnerCurrent` checks.

### Command authorization

Call `await resolveCommandAuthorizationAsync(...)` from
`openclaw/plugin-sdk/command-auth-native` before you prepare a configured binding.
`isAuthorizedSender` is a snapshot, so keep these callbacks and call them again after any
`await` and before a command takes effect:

| Callback                  | Checks                                                            |
| ------------------------- | ----------------------------------------------------------------- |
| `assertAuthorizedCurrent` | The sender is still allowed to run the command.                   |
| `assertOwnerCurrent`      | The sender is still an owner. Absent when no owner check applies. |

For `ensureConfiguredBindingRouteReady`, combine `assertOwnerCurrent` with your own channel and
command-policy checks and pass the result as `assertActive`.

### Log skipped messages

`logInboundDrop({ log, channel, reason, target?, onceKey?, hint? })` logs an intentional skip.
Use a default-level logger and an actionable `hint` for mention-gated groups. Set `onceKey` to
an account and conversation, such as `JSON.stringify([accountId, conversationId])`, to log each
reason once instead of per message. Keep message bodies and sender details out of these logs.

For a hint that names a group setting, get the config path from
`resolveChannelGroupsConfigPath({ cfg, channel, accountId, groups })` in
`openclaw/plugin-sdk/channel-policy`. Pass the original groups map, not a copy: the result of
`resolveChannelGroups(cfg, channel, accountId)`, or your account's own map if your plugin has
its own inheritance rules.

### Media

For a media-only event, keep the message body and command text empty and pass one
`ChannelInboundMediaInput` per attachment, including attachments you did not download. When a
text-only history line must describe attachments, use `formatMediaPlaceholderText(media)`. Do
not use it to create the main message body.

Normalize plugin-owned attachment records with `toInboundMediaFacts(...)`, then
pass the resulting ordered array through the context's `media` field:

```ts
// saved, nativeUrl, messageId, and caption are plugin-supplied values from the
// platform event you just normalized.
const media = toInboundMediaFacts([
  { path: saved.path, url: nativeUrl, contentType: saved.contentType, messageId },
]);

const ctx = runtime.channel.reply.finalizeInboundContext({ Body: caption, media });
```

Call `finalizeInboundContext` through the injected runtime, as shown; this subpath does not
export it. Keep the array order: position identifies the attachment.

Each fact can carry `transcribed`, `messageId`, and `workspaceDir`. These older fields and
`buildChannelInboundMediaPayload(...)` were deprecated on 2026-07-24 with a `removeAfter` date
of 2026-10-01 (see the [removal timeline](/plugins/sdk-migration/removal-timeline)). Do not
use them in new plugins: `MediaPath`, `MediaPaths`, `MediaUrl`, `MediaUrls`, `MediaType`,
`MediaTypes`, `MediaTranscribedIndexes`, `MediaWorkspaceDir`, and `MediaStaged`.

### Call the helpers through the runtime

Channels that receive the injected plugin runtime can call the same helpers under
`runtime.channel.inbound.*`:

```ts
await runtime.channel.inbound.run({
  channel: "demo",
  accountId,
  raw: platformEvent,
  adapter: {
    ingest: normalizePlatformEvent,
    resolveTurn: resolveInboundReply,
  },
});
```

Use `dispatchChannelInboundReply(...)` when platform delivery stays in the delivery adapter.
New send paths should use message adapters and the durable helpers from `channel-outbound`.

## Debouncing

`createInboundDebouncer` from `openclaw/plugin-sdk/channel-inbound-debounce` batches messages
per key. In `onFlush`, use the supplied `createFlush` helper, or return the `admission` and
`completion` promises yourself. The next batch for that key starts when `admission` settles;
`drain()` waits for `completion`. Returning a single promise, as plugins for `v2026.7.x` do,
still works.

When an authorized Stop makes your channel drop the sender's pending batched
messages (for example with `cancelKey`), set `MsgContext.CommandCancelledQueuedCount`
on the Stop's context to the number of messages dropped (`onCancel` receives them).
The Stop reply then reports them as cancelled queued messages. Leave it unset otherwise.
To keep messages that arrived after the Stop, use `cancelKeyWhere(key, shouldCancel)`. Messages
for which `shouldCancel` returns `false` stay queued with their original timer.

## Platform-selected history windows

When the platform supplies recent history, pass the entries as `message.inboundHistory` and set
`sessionTranscript: { historyLimit, historyKind: "recent" }`. OpenClaw then uses exactly that
window. Without `"recent"`, it adds stored transcript rows and caps the prompt at 20 entries.

Your channel fetches the history, checks current permissions, applies reset boundaries, and
leaves out the current message. If the fetch fails, do not fall back to stale cached content.

For plaintext context, `buildHistoryContext(...)` and `buildHistoryContextFromEntries(...)` from
`openclaw/plugin-sdk/reply-history` also accept `historyKind: "recent"`. The default is
`"pending"`.

### Clear only the history you used

For pending channel history, call `createChannelHistoryWindow(...).capture(...)` when you
assemble context, before any asynchronous work. It returns handles, each with its row as
`entry`. Filter them, then pass them as `history.capturedEntries` to the turn finalizer, or as
`capturedEntries` to the window's `clear(...)`.

Only captured messages are removed, so later ones stay available for the next turn. An empty
capture removes nothing. If you omit the field, the whole window is cleared. Do not rebuild
handles from copied `InboundHistory`, and use the recording helpers rather than editing the
history array.

## Agent group dispatch

OpenClaw runs `broadcast` groups for you: it picks participants, routes their sessions, and
enforces `maxTurns`. Pass the real channel, account, conversation, thread, and root message
identity in the inbound context, and put prepared participant mentions in
`MsgContext.GroupThread`. Do not write your own participant loop.

A turn is one participant's run, which can produce several messages, so do not count deliveries
to enforce `maxTurns`. The count does not survive a Gateway restart.

See [Broadcast groups](/channels/broadcast-groups) for the operator config and
[Inbound mention policy](/plugins/sdk-channel-plugins#inbound-mention-policy)
for participant-aware admission.

## Track the session selected for a reply

Set `ChannelInboundTurnPlan.replyOptions.onSessionPrepared` to observe the session
selected during reply preparation. The callback receives `sessionId` and optional
`sessionKey`, `lifecycleRevision`, and `storePath`. It can run more than once for
one turn. Keep the latest binding for the session key you are handling. For example,
the first task after an idle timeout can start a new session after `afterRecord`.

Some dispatch paths never report a binding. Do not wait for the callback. For delayed
work, use an occurrence captured in `afterRecord` as a fallback or skip the write
if you have no binding. A read after delivery alone can select a replacement session.

Before applying a delayed title, check both `sessionId` and `lifecycleRevision`:
a reset can keep the same ID. Pass them as `expectedOccurrence` to `getSessionEntryAsync`
with `readConsistency: "latest"` and to `recordSessionMetaFromInbound` from
`openclaw/plugin-sdk/session-store-runtime`. Skip the edit if the read returns no entry.
The metadata writer checks again at commit. This is a freshness check, not permission
to write.

## Internal turn sources

`MsgContext.InternalTurnSource` marks an internal wake: `"heartbeat"`, `"cron"`, or `"exec"`.
Leave it unset for ordinary channel messages. It stops the turn from resetting the session or
replacing the conversation binding. It grants no authority.

Keep `Provider` and `Surface` for transport identity, and the reply route in
`OriginatingChannel` and `OriginatingTo`. Do not put a wake label in those fields. The older
`Provider` values `"heartbeat"`, `"cron-event"`, and `"exec-event"` are still translated.

## Receive acknowledgment policy

`createMessageReceiveContext(...)`, exported from
`openclaw/plugin-sdk/channel-outbound`, tracks acknowledgment state for one
inbound event. Its `ackPolicy` selects the stage accepted by `shouldAckAfter(...)`:

| Policy                 | Acknowledgment boundary                                                   |
| ---------------------- | ------------------------------------------------------------------------- |
| `after_receive_record` | After durable inbound metadata is recorded for deduplication and routing. |
| `after_agent_dispatch` | After the agent run is dispatched.                                        |
| `after_durable_send`   | After durable outbound delivery commits.                                  |
| `manual`               | No stage qualifies automatically; the caller decides when to acknowledge. |

The default is `after_receive_record`. The policy does not persist, dispatch, or send anything;
you still do the work and call `ack()` or `nack(error)`.

## Delivery settlement contract

`ChannelInboundTurnPlan.delivery` sends each reply payload. OpenClaw runs
`reply_payload_sending`, calls `preparePayload`, and then runs `message_sending` once:

| Delivery option                     | Use                                                                                                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `durable`                           | OpenClaw sends through shared durable delivery and runs the hook there.                                                                                                        |
| `deliver`                           | OpenClaw runs the hook, then calls your adapter. Do not run `message_sending` again in the callback.                                                                           |
| `deliverWithProviderMessageSending` | Only when your code must choose between the other two after it starts. It cannot be combined with them. Type the plan as `ChannelInboundTurnPlan<"provider_message_sending">`. |

`preparePayload` may return `null` to suppress a payload. Hooks and native delivery then do not
run for it.

Low-level `createReplyDispatcher(...)` callbacks from `openclaw/plugin-sdk/reply-runtime` may
return `ambiguous: true` when a send may have completed but you cannot confirm it. OpenClaw then
does not send a duplicate fallback.

When a final answer fails after sending started, OpenClaw sends the person one notice that part of
the reply may be missing. Set `handlesFinalDeliveryFailure: true` in the dispatcher options only
when your channel tells the person itself. OpenClaw then sends no notice for that failure.

Your delivery result can contain:

| Field                    | Contract                                                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `content`                | The visible text the provider accepted, after native formatting. Omit it to report the prepared payload text. Media-only sends can omit it.    |
| `messageIds` / `receipt` | Provider identities for the visible send. Prefer a `MessageReceipt`.                                                                           |
| `visibleReplySent`       | Set to `false` only when nothing visible was sent, including a preview.                                                                        |
| `suppression`            | Why a send was intentionally skipped. Hook cancellation can also include `cancelReason` and metadata.                                          |
| `finalization`           | A promise for a delayed final step of the same payload, such as closing or editing a streaming card. Its fields override the immediate result. |

Set the adapter's `observeMessageSent` option to `true` when OpenClaw should emit `message_sent`
events for its non-durable sends, and do not emit them yourself. Durable sends always emit them.

Return one result per payload. `finalization` is not a second send and must not rerun
`reply_payload_sending` or `message_sending`. `onDelivered` receives the settled result,
including suppressed results with `visibleReplySent: false`.

Set `record.sessionKey` only when a native command runs in one session but should update
another. The default is `ctxPayload.SessionKey ?? route.sessionKey`. It affects inbound metadata
and transcript context, not dispatch routing, and must be non-empty without surrounding
whitespace.

`recordInboundSession` rejects before dispatch while the agent database is still starting, so
your transport can retry the message. Other metadata write failures reach `onRecordError`
without failing the turn.

### Report failed sends

Reject `deliver` or `finalization` when native delivery fails. If you never attempted a send,
throw `PlatformMessageNotDispatchedError` from `openclaw/plugin-sdk/error-runtime`. If something
became visible before the failure, report it:

```ts
import { createChannelPartialDeliveryError } from "openclaw/plugin-sdk/channel-inbound";

throw createChannelPartialDeliveryError(cause, {
  visibleReplySent: true,
  content: finalizedVisibleText,
  receipt,
});
```

Do not report `visibleReplySent: false` after any preview, draft, attachment, or final message
became visible. The original failure is in `error.cause`, which has type `unknown` and may be
missing.

### Previews and sending hooks

The `reply_payload_sending` and `message_sending` hooks can rewrite or cancel a reply. When
either is registered, do not show a native preview until the payload reaches `deliver`;
otherwise users can see text the hook would have changed. For new preview paths, use the
live-preview helpers in [Channel outbound API](/plugins/sdk-channel-outbound).

## Migration

`runtime.channel.turn` is a deprecated alias of `runtime.channel.inbound`. Use:

- `runtime.channel.inbound.run(...)` for raw inbound events.
- `runtime.channel.inbound.dispatchReply(...)` for assembled reply contexts.
- `runtime.channel.inbound.buildContext(...)` for inbound context payloads.

`runtime.channel.inbound.runPreparedReply(...)` is also deprecated. Use it only when your
channel already assembles its own dispatch closure. Neither has a scheduled removal; their
earliest removal review date is 2026-10-01 (compatibility record
`plugin-runtime-api-compat-aliases`).

## Related

- [Channel ingress API](/plugins/sdk-channel-ingress): the resolver whose result this page consumes as `channelIngress`
- [Channel outbound API](/plugins/sdk-channel-outbound): the send side of the same plugin
- [Building channel plugins](/plugins/sdk-channel-plugins): the full walkthrough
