---
summary: "Outbound message lifecycle API for channel plugins: adapters, receipts, durable sends, live preview, and reply pipeline helpers"
title: "Channel outbound API"
doc-schema-version: 1
read_when:
  - You are building or refactoring a messaging channel plugin send path
  - You need durable final reply delivery, receipts, live preview finalization, or receive acknowledgement policy
  - You are migrating from channel-message or legacy reply dispatch helpers
---

Channel plugins expose outbound message behavior from `openclaw/plugin-sdk/channel-outbound`. Use [`openclaw/plugin-sdk/channel-inbound`](/plugins/sdk-channel-inbound) for receive, context, and dispatch.

OpenClaw handles queueing, durability, retries, hooks, receipts, and the shared `message` tool. Your plugin supplies native send/edit/delete calls, target normalization, threading, quotes, notification flags, and account state.

## Durable ingress monitors

Use `createChannelIngressMonitor(...)` when a channel must persist accepted transport events before dispatch. It combines a queue and drain with admission, recovery, pruning, delivery, and shutdown. Use the lower-level `createChannelIngressDrain(...)` only when the transport needs a different admission or pump contract.

Required options:

| Option                           | Contract                                                                                                                                                                                                                                                                                                         |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queue`                          | A `ChannelIngressQueue`, or a lazy factory that opens the account-scoped queue.                                                                                                                                                                                                                                  |
| `inspect(raw, context)`          | Returns the stable `eventId` and serialized `laneKey`, or `null` for an ignored event. Claim-time facts must match the persisted id and lane.                                                                                                                                                                    |
| `payload`                        | Supplies the payload version plus body serialization/deserialization. Use `storage: "raw-event"` for the standard `{ version, rawEvent }` string envelope, or provide custom encode/decode callbacks for an existing channel-specific shape. `createClaimError` classifies invalid versions or changed identity. |
| `deliver(raw, lifecycle, claim)` | Dispatches one decoded event and receives the complete adoption lifecycle. It may return `completed`, `deferred`, `failed-retryable`, or nothing.                                                                                                                                                                |
| `pollIntervalMs`                 | Schedules abandoned-claim and external-enqueue recovery sweeps, with a minimum interval of five minutes. Admissions and retry deadlines wake the drain directly.                                                                                                                                                 |
| `retention`                      | Supplies the prune cadence and completed/failed TTL and entry caps.                                                                                                                                                                                                                                              |

Optional settings: custom append delays, a `drain` block (ordering, concurrency, retry), an external `abortSignal`, a clock, error reporting, and admission policy.

The monitor exposes `admit`, `admitBatch`, `ensureQueueAvailable`, `start`, `pause`, `stop`, `waitForIdle`, `isRunning`, and `isStopped`. Call `ensureQueueAvailable()` when plugin migration must run after the queue opens but before the drain starts.

### Timing and shutdown

- Recovery runs at startup, then on a regular sweep. External writes, including `openclaw channels dead-letters resubmit`, wait for the next recovery sweep. With default settings, an event held by a crashed process can take up to about 35 minutes to recover. A larger `pollIntervalMs` increases that.
- During a plugin reload, work in progress can finish, and new deliveries wait for the reloaded plugin.
- `stop()` and aborting `abortSignal` finish accepted admissions and wait for deliveries. `onError` receives write failures.
- An event with an uncertain outcome is not replayed until the Gateway restarts.

### Admission

- Acknowledge webhooks only after `admit` resolves. Append retries default to `0`, `100`, and `300` ms; then `admit` rejects instead of dispatching an event that is not durable. Non-replay transports should report that failure.
- The monitor runs `inspect` again before delivery and rejects a different id or lane. It can [reuse fresh admission facts](/plugins/sdk-channel-plugins/durable-ingress) when inspection neither prepares delivery data nor authorizes effects.
- `inspectAsync(raw, context)` is the optional asynchronous form. Keep `inspect` as the fallback for older hosts, and return the same identity and lane from both.
- `onDurableAdmission(raw, context)` runs after every durable enqueue, including duplicates. `context.isNew` is `true` only when this admission inserted the row. An event whose row was pruned can report `isNew: true` again.
- `admitBatch(rawEvents)` commits a transport batch atomically and deduplicates it. Results keep input order. Custom queues can implement `enqueueBatch(events)` with the same contract.

Optional `prepareAdmission(raw, { facts, receivedAt, signal })` runs after inspection and before serialization. Return `{ raw: replacement, assertCurrent }` to replace the event, or `undefined` for ordinary admission. The monitor refuses a replacement with a different event ID or lane. Protected singletons need `queue.enqueueAuthorized`, and batches need `queue.enqueueBatchAuthorized(events, { assertCurrent })`.

To run `before_channel_ingress` policies, await `prepareChannelIngressEvent(raw, context)` from `openclaw/plugin-sdk/channel-ingress-runtime` inside that callback with `{ channelId, accountId, signal }`. No result means no registered handlers. Otherwise validate the returned `{ event, assertCurrent }` through your decoder and keep the assertion through enqueue. Never log the unsanitized value or use the original payload after a policy error.

### Delivery lifecycle

`deliver` receives `abortSignal` and these callbacks. Returning without a handoff marks a no-dispatch event adopted. `admission` is always `exclusive`.

| Callback            | Use                                                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onAdopted`         | The turn took ownership of the event.                                                                                                                                                                   |
| `onDeferred`        | The claim stays held. Shutdown or abort leaves unadopted work retryable.                                                                                                                                |
| `onFailed`          | Delivery error.                                                                                                                                                                                         |
| `onCancelled`       | Explicit cancellation before adoption that must not consume a retry.                                                                                                                                    |
| `onAbandoned`       | A non-adopted turn that should consume a retry attempt.                                                                                                                                                 |
| `onDropped(reason)` | The queue was full and the event was dropped: no failure notice, no replay. Forward and await it. If your wrapper cleans up in `onAbandoned`, do the same in `onDropped` without calling `onAbandoned`. |

Use optional `drain.onDeadLetter(claim, { reason, message }, signal)` for a failure reply or reaction. It runs only after the claim's failure write commits. Notices are best effort with a 15-second timeout. Check the signal and current transport access immediately before sending; a durable receipt alone does not authorize a reply.

### Observe committed ingress failures

Plugins can register `api.on("channel_ingress_failed", (event, context) => ...)`
to observe a delivery failure after the native ingress owner has committed its
dead-letter disposition. The event contains only `eventId`, `queueName`,
`receivedAt`, and `attempts`; context contains the recorded `channelId` and
`accountId`. Use that original tuple as the observation identity. No agent run
has necessarily been admitted, so there is no fabricated `runId`, session owner,
project, or successful-reply claim. The hook omits task text, raw errors,
payloads, metadata, and claim tokens.

Treat these identifiers as sensitive. For example, a Google Chat event ID
can include the space ID. The host does not restrict this hook to a subscriber's
accounts. By the time a handler checks the account, it has already received
the identifiers.

This is an observation, not a claim/reply/replay capability or trusted project
binding. Consumers must use their existing host admission and registered account
ownership; unknown ownership or prior effect stays unknown. The existing
`onDeadLetter` transport notice starts without waiting for observers.
Queue-policy drops do not emit this failure hook. Ordinary retries retain the
same ingress identity and do not emit a terminal failure until the owner
actually commits one.

Delivery is best effort through the existing managed hook runner. Handler
failure or closure does not retry the original event. A crash between the
dead-letter commit and observation can lose the callback; recover through the
existing account-scoped dead-letter inspection, not diagnostic trace attribution
or a guessed run ID. This hook alone does not verify agent processing or a
recipient-visible answer, provide durable subscriber recovery, or activate an
automatic incident consumer.

### One turn, several durable claims

When one turn answers several inbound events, every claim must reach a terminal disposition. `fanInChannelIngressLifecycles(lifecycles)` from `openclaw/plugin-sdk/channel-ingress-runtime` returns one `ChannelIngressLifecycle` that fans each callback out, plus `settle`, `abandon`, and `cancel`.

- Pass lifecycles in claim order. `undefined` entries are skipped, and an empty input yields `lifecycle: undefined`.
- Adoption runs in order. If one claim's adoption is rejected, it and every later claim fail, and earlier claims stay adopted.
- Do not use it when the channel answers each event on its own.

### Start slots and deferral

`drain.startLimit` bounds concurrent delivery starts. With the default `deferredLaneOccupancy: "hold"`, a deferred delivery keeps its slot and its lane. With `"release"`, up to `startLimit` deferred deliveries give both back.

`drain.prioritizePending(record)` moves pending events ahead without interrupting active ones.

### Deferred claim heartbeats

When you wrap the ingress lifecycle or map it to `turnAdoptionLifecycle`, forward both `onDeferredHeartbeat` and `deferredHeartbeatIntervalMs`, or use `bindIngressLifecycleToReplyOptions(...)`. Otherwise a deferred event can time out. Do not run your own timers that keep abandoned work alive.

## Adapter

Most plugins define one `message` adapter:

```ts
import {
  defineChannelMessageAdapter,
  createMessageReceiptFromOutboundResults,
} from "openclaw/plugin-sdk/channel-outbound";

export const demoMessageAdapter = defineChannelMessageAdapter({
  id: "demo",
  durableFinal: {
    capabilities: {
      text: true,
      replyTo: true,
      thread: true,
      messageSendingHooks: true,
    },
  },
  send: {
    text: async ({ cfg, to, text, accountId, replyToId, threadId, signal }) => {
      const sent = await sendDemoMessage({
        cfg,
        to,
        text,
        accountId: accountId ?? undefined,
        replyToId: replyToId ?? undefined,
        threadId: threadId == null ? undefined : String(threadId),
        signal,
      });

      return {
        receipt: createMessageReceiptFromOutboundResults({
          results: [{ channel: "demo", messageId: sent.id, conversationId: to }],
          kind: "text",
          threadId: threadId == null ? undefined : String(threadId),
          replyToId: replyToId ?? undefined,
        }),
      };
    },
  },
});
```

Only declare capabilities the native transport actually preserves. Cover
each declared capability with the matching contract helper exported from this
subpath:

- send: `verifyChannelMessageAdapterCapabilityProofs(...)`
- durable final delivery: `verifyDurableFinalCapabilityProofs(...)`
- live preview: `verifyChannelMessageLiveCapabilityAdapterProofs(...)` and
  `verifyChannelMessageLiveFinalizerProofs(...)`
- receive ack: `verifyChannelMessageReceiveAckPolicyAdapterProofs(...)`

## Direct-message targets

Implement `messaging.resolveDirectTarget` when the channel can message a user it knows only by id. Bundled channels use the same mapping for approver DMs.

```ts
import type { ChannelMessagingAdapter } from "openclaw/plugin-sdk/core";

function resolveDemoDirectTarget(params: {
  senderId: string;
}): ReturnType<NonNullable<ChannelMessagingAdapter["resolveDirectTarget"]>> {
  const id = params.senderId.trim();
  return /^U\d+$/.test(id) ? { kind: "direct", to: `user:${id}` } : undefined;
}

export const demoPlugin = {
  // ...
  messaging: {
    resolveDirectTarget: resolveDemoDirectTarget,
  },
};
```

The hook receives `{ cfg, accountId, senderId }`, where `senderId` has the form that inbound messages report. It runs synchronously against config; do not call the network. Return one of:

- `{ kind: "direct", to, threadId? }` with a `to` that the channel's outbound send accepts. This is not a delivery guarantee.
- `{ kind: "unreachable", reason }` when the channel knows it cannot message that user, for example a Telegram username.
- `undefined` when the id is not a user this channel can address.

When a direct send fails because the user must act first, such as starting the bot, implement `messaging.describeDirectSendFailure`. It receives `{ cfg, accountId, error }` and returns the reason to show the user, or `undefined`. The reason appears in the user's chat app settings until the next successful send.

Approval code should call the same function from `createChannelApproverDmTargetResolverAsync`'s `mapApprover`.

Bundled channels use these targets:

| Channel         | Direct target                       | Notes                                                         |
| --------------- | ----------------------------------- | ------------------------------------------------------------- |
| Discord         | `user:<id>`                         | The send opens the DM channel.                                |
| Slack           | `user:<id>` or `team:<T>:user:<id>` | Qualified with the account's workspace when known.            |
| Telegram        | `<user id>`                         | Telegram rejects the send until the user has started the bot. |
| Microsoft Teams | `user:<Entra object id or 29: id>`  | The send reuses or opens the bot's 1:1 chat.                  |
| Google Chat     | `users/<numeric id>`                | The send fails unless the app already has a DM with the user. |
| Matrix          | `user:<mxid>`                       | The send fails unless a DM room with the user already exists. |

<a id="progress-and-preview-delivery-ownership" />

## Live previews

Create one `createLivePreviewLifecycle<TPayload, TId>(options)` from `openclaw/plugin-sdk/channel-outbound` for each admitted reply. It tracks both the preview and the final delivery, so do not keep your own `finalDelivered` or `previewCommitted` flags.

The optional `draft` supplies `flush`, `id`, `discardPending`, `clear`, and, when supported, `seal`. `discardPending` must stop new updates before it awaits in-flight work. `clear` deletes the provider artifact; `false` means deletion was not confirmed. Omit `draft` for native streams without a deletable preview.

| Option               | Meaning                                                                                                                    |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `retainOnError`      | Keep the preview after an accepted error final. Defaults to `false`; use the channel's existing error presentation policy. |
| `cleanupUndelivered` | Allow cleanup of unused previews when no final was delivered and the turn did not fail. Defaults to `false`.               |
| `onFinalStarted`     | Synchronously stop progress producers when final delivery begins.                                                          |
| `onFinalDelivered`   | Synchronously observe completion of a non-error final. Partial acceptance does not trigger this notification.              |
| `onCleanupFailure`   | Report cleanup failure without replacing an accepted delivery result. The default emits a generic warning.                 |

Call `deliver({ kind, payload, isError, adapter, deliverNormally, onNormalDelivered })` at the actual delivery boundary. `deliverNormally` returns a `LivePreviewDeliveryResult`: the channel result with an explicit `visibleReplySent` boolean and the provider's receipt or message IDs. Do not report queued or buffered work as delivered.

For in-place promotion, `adapter` supplies `buildFinalEdit`, `editFinal`, and any receipt, supplemental-media, or ambiguous-edit handling. Omit the edit operations for transports that always send a fresh final. `deliver` returns the delivery kind, live state, and any accepted `deliveryResult`, including for partial errors.

When provider-owned pagination or deferred finalization cannot use `deliver`, use these operations. Begin before the first await and report the outcome at actual settlement.

| Operation                              | Use                                                                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `beginFinalDelivery()`                 | Freeze progress before provider-owned finalization. Records pending delivery, not acceptance.                                                         |
| `observeDelivery(result, { isError })` | Record provider-confirmed final delivery. Invisible results are ignored, and a progress receipt is not final evidence. `isError` defaults to `false`. |
| `observeFailure(result?)`              | Record a final failure. Pass a provider-confirmed accepted subset for partial delivery; never infer it from the error class.                          |
| `observeSuppression()`                 | Record an intentional no-send, such as cancellation by an outbound hook.                                                                              |
| `cleanup({ failed })`                  | Stop updates and remove eligible temporary previews. Failed, partial, retained, or promoted previews stay.                                            |
| `retainPreview()`                      | Keep the artifact out of automatic cleanup. This does not claim final delivery.                                                                       |
| `reset()`                              | Start the next turn, assistant answer, or block generation. Rotate the transport's message identity at the same boundary.                             |

Read-only state:

| Property           | True when                                                                                           |
| ------------------ | --------------------------------------------------------------------------------------------------- |
| `finalStarted`     | Final delivery has begun.                                                                           |
| `finalDelivered`   | Some final content was accepted, including partial or error results.                                |
| `finalSucceeded`   | A complete non-error final was accepted.                                                            |
| `finalFailed`      | Delivery failed or was partial. A delivered model-error message does not count.                     |
| `finalSuppressed`  | The final send was intentionally suppressed.                                                        |
| `previewFinalized` | The preview was promoted or retained, or an accepted replacement means it cannot be promoted again. |

The older `defineFinalizableLivePreviewAdapter` and `deliverWithFinalizableLivePreviewAdapter` helpers still work and treat `void` as delivered. Use the lifecycle in new code.

## Outbound echo suppression

When a platform can send your own message back as inbound, call `recordOutboundMessageIdentity(...)` with the channel, account, conversation, and a stable message or source identity. Matching inbound messages are dropped for 30 seconds. You can record a source identity before the send. `isRecentOutboundMessageIdentity(...)` checks for a match. Do not keep your own cache.

## Plain-text sanitization

`sanitizeForPlainText(...)` converts supported HTML formatting tags to lightweight text markup. Pass `{ style: "markdown" }` only when the channel parses the result as Markdown:

```ts
import { sanitizeForPlainText } from "openclaw/plugin-sdk/channel-outbound";

const chatText = sanitizeForPlainText(text);
const markdownText = sanitizeForPlainText(text, { style: "markdown" });
```

The Markdown style uses `**bold**` and `~~strikethrough~~`. Italic and inline code use `_italic_` and backticks in both styles.

## Delivery evidence

A `MessageReceipt` records that the platform accepted the message, not that a device displayed it. Chat, channel, room, conversation, and recipient JIDs are metadata, never `platformMessageIds`. A thread the provider reports overrides the requested one.

When an adapter intentionally skips a send, return `outcome: "not_sent"` with an empty receipt and no message ID (an empty `messageId` for legacy adapters). OpenClaw records the reason `adapter_returned_no_send`. Do not use it for an acknowledged send without an ID or for an unknown result.

<Warning>
Throw `new PlatformMessageNotDispatchedError("...", options)` from `openclaw/plugin-sdk/error-runtime` only when you can prove that a retry cannot duplicate a visible send. Never throw it after a send call begins or returns an ambiguous result.
</Warning>

| Options                                         | Use                                                                                                                                                                                      |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ cause: error }`                              | Core can safely retry the queued intent.                                                                                                                                                 |
| `{ cause: error, retryable: "when_connected" }` | The required listener is unavailable before dispatch. Offline attempts do not use up retries, except for messages with permanent completion retention such as gateway lifecycle notices. |
| `{ cause: error, retryable: "after_review" }`   | Every payload must await review. Requires a prepared message ID and excludes permanent completion retention. The 30-second wait preserves retries and lets later sends proceed.          |
| `{ cause: error, retryable: false }`            | Permanent local rejection, such as an unresolved account owner. Not retried until the configuration is corrected.                                                                        |

## Existing outbound adapters

If the channel already has a compatible `outbound` adapter, derive the message adapter:

```ts
import { createChannelMessageAdapterFromOutbound } from "openclaw/plugin-sdk/channel-outbound";

export const messageAdapter = createChannelMessageAdapterFromOutbound({
  id: "demo",
  outbound,
  durableFinal: {
    capabilities: {
      text: true,
      media: true,
    },
  },
});
```

Deriving an adapter does not make your own prepared dispatcher durable. Route its final sends through the durable helpers. `message.send.lifecycle.afterSendSuccess` runs after the native send succeeds; for queued sends, `afterCommit` runs after queue acknowledgment.

## Durable sends

Use `sendDurableMessageBatch` or `withDurableMessageSendContext` from `channel-outbound`.

| Option                             | Behavior                                                                                                                                                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `durability: "required"` (default) | A failed intent write stops delivery before the platform call.                                                                                                                                            |
| `durability: "best_effort"`        | A failed queue write can allow a logged live send without crash recovery.                                                                                                                                 |
| `durability: "disabled"`           | Not accepted.                                                                                                                                                                                             |
| `signal`                           | Cancels the send. The deprecated `abortSignal` still works; `signal` wins when both are set.                                                                                                              |
| `mirror`                           | Deprecated and ignored, with one warning per plugin per process. Confirmed sends record content in the [destination conversation](/plugins/sdk-migration#durable-send-destination-history) automatically. |

`sendDurableMessageBatch(...)` returns one outcome:

| Outcome          | Meaning                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------- |
| `sent`           | at least one visible platform message was accepted by the platform send path            |
| `suppressed`     | no platform message should be treated as missing                                        |
| `partial_failed` | at least one platform message was accepted before a later payload or side effect failed |
| `failed`         | no platform receipt was produced                                                        |

Use `payloadOutcomes` when a batch mixes results. A `suppressed` result is ambiguous when its reason is `adapter_returned_no_identity`, or when any payload outcome records a send or a failure with `sentBeforeError`. For a known omission, an action can return `{ status: "suppressed", reason: result.reason }`. Do not show free-form hook diagnostics to users.

<Warning>
Do not send a failed payload again through another path. The queue handles retries. `OUTBOUND_DELIVERY_QUEUED` means delivery is pending.
</Warning>

When a transport creates a thread during its first send, implement `adoptTargetFromDelivery(...)` and return the typed thread ID. Core uses it for later payloads, pins, and hooks in that batch, and never replaces an explicit caller thread.

### Automatic unknown-send reconciliation

Set `message.durableFinal.automaticUnknownSendReconciliation` only when the plugin can check an ambiguous send from saved state, without rerunning hooks or regenerating payloads. It applies only to a single prepared payload.

Also advertise `capabilities.reconcileUnknownSend: true` and provide `reconcileUnknownSend(...)`. List the branches you can prove, such as `text` or `media`, in `reconcileUnknownSendKinds`; without the map, the callback claims every branch.

The callback must use provider-side duplicate prevention or authoritative readback:

| Return       | When                                            |
| ------------ | ----------------------------------------------- |
| `sent`       | Confirmed. Include the actual provider receipt. |
| `not_sent`   | A fresh send is provably safe.                  |
| `unresolved` | Neither can be proven. Recovery stops.          |

Implement `afterUnknownSendTerminal(...)` to remove provider-owned evidence after the queue row moves to failed. It is best effort and must be safe to repeat.

## Deferred delivery admission

Use `message.durableFinal.admitDeferredDelivery(...)` when an account cannot safely accept proactive or deferred delivery. Core calls it before live outbound work and again before replaying a recovered message. The context includes `cfg`, `channel`, `to`, `accountId`, and a `phase` of `live` or `recovery`.

- `{ status: "allowed" }` continues. Omitting the hook means allowed.
- `{ status: "permanent_rejection", reason }` stops the delivery, or marks the recovered record failed without replay.

The hook is synchronous. Read only config or runtime state that is already loaded; do not perform I/O.

<a id="compatibility-dispatch" />

### Migrating from channel-message

`openclaw/plugin-sdk/channel-message` has been removed. Import its outbound exports from `openclaw/plugin-sdk/channel-outbound`, and these from `openclaw/plugin-sdk/channel-inbound`:

| Removed alias                      | Replacement                         |
| ---------------------------------- | ----------------------------------- |
| `hasFinalChannelTurnDispatch`      | `hasFinalInboundReplyDispatch`      |
| `hasVisibleChannelTurnDispatch`    | `hasVisibleInboundReplyDispatch`    |
| `resolveChannelTurnDispatchCounts` | `resolveInboundReplyDispatchCounts` |

Update plugin imports before you upgrade the host. See the [removal timeline](/plugins/sdk-migration/removal-timeline).

## Related

- [Channel inbound API](/plugins/sdk-channel-inbound): the receive side
- [Channel ingress API](/plugins/sdk-channel-ingress): the resolver that identifies participants
- [Building channel plugins](/plugins/sdk-channel-plugins): the full walkthrough
- [Plugin SDK subpaths](/plugins/sdk-subpaths): which subpath exports each helper
- [Plugin SDK migration](/plugins/sdk-migration): removal dates for legacy exports
