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

| Owner  | Responsibility                                                                                                                                                                                                                                                                               |
| ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core   | Queueing, durability, the ingress monitor and drain (`createChannelIngressMonitor`, `createChannelIngressDrain`, `openChannelIngressDrain`), generic retry policy, turn adoption (`turnAdoptionLifecycle`, `bindIngressLifecycleToReplyOptions`), hooks, receipts, the shared `message` tool |
| Plugin | Native send/edit/delete calls, target normalization, threading, quotes, notification flags, account state, ingress inspection and payload encoding, lane keys, non-retryable predicates, optional supersede authorization, platform side effects                                             |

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

Optional settings: custom append delays, a `drain` block (ordering, concurrency, retry), an external `abortSignal`, a clock, pump error reporting, a stopped-error factory, and admission policy.

The monitor exposes `admit`, `admitBatch`, `ensureQueueAvailable`, `start`, `pause`, `stop`, `waitForIdle`, `isRunning`, and `isStopped`. Call `ensureQueueAvailable()` when plugin migration must run after the queue opens but before the drain starts.

### Timing and shutdown

- Startup recovery runs immediately. External writes, including `openclaw channels dead-letters resubmit`, and dead-owner claims wait for the next recovery sweep. An unrefreshed claim from a live remote process first expires its lease: up to 35 minutes after the last refresh with the default 30-minute lease and five-minute sweep, plus scheduling and execution time. A larger `pollIntervalMs` increases that bound.
- During a plugin reload, claimed work can settle, and new deliveries wait until the plugin resumes or a successor takes over.
- `stop()` settles accepted admissions, joins delivery waits, and retires the drain even when a settlement write fails; `onError` receives that failure. Aborting `abortSignal` does the same.
- Claims with an unresolved terminal write or uncertain outcome are not replayed until the Gateway exits.

### Admission

- Acknowledge webhooks only after `admit` resolves. Append retries default to `0`, `100`, and `300` ms; then `admit` rejects instead of dispatching an event that is not durable. Non-replay transports should report that failure.
- At claim time the monitor re-runs `inspect` and rejects an id or lane mismatch. A monitor can [reuse fresh admission facts](/plugins/sdk-channel-plugins/durable-ingress) when inspection neither prepares delivery data nor authorizes effects.
- `inspectAsync(raw, context)` is the optional asynchronous form. Keep `inspect` as the fallback for older hosts, and derive the same identity and lane in both. The standard raw-event convenience monitor stays synchronous.
- `onDurableAdmission(raw, context)` runs after every durable enqueue, including duplicates. `context.isNew` is `true` only when this admission inserted the row. An event whose row was pruned can report `isNew: true` again.
- `admitBatch(rawEvents)` commits a transport batch atomically and deduplicates it. Results keep input order. Custom queues can implement `enqueueBatch(events)` with the same contract.

Optional `prepareAdmission(raw, { facts, receivedAt, signal })` runs after inspection and before serialization. Return `{ raw: replacement, assertCurrent }` to replace the event, or `undefined` for ordinary admission. The monitor refuses a replacement with a different event ID or lane. Protected singletons need `queue.enqueueAuthorized`, and batches need `queue.enqueueBatchAuthorized(events, { assertCurrent })`.

To run `before_channel_ingress` policies, await `prepareChannelIngressEvent(raw, context)` from `openclaw/plugin-sdk/channel-ingress-runtime` inside that callback with `{ channelId, accountId, signal }`. No result means no registered handlers. Otherwise validate the returned `{ event, assertCurrent }` through your decoder and keep the assertion through enqueue. Never log the unsanitized value or use the original payload after a policy error.

### Delivery lifecycle

`deliver` receives `abortSignal` and these callbacks. Returning without a handoff marks a no-dispatch event adopted. `admission` is always `exclusive`.

| Callback               | Use                                                                                                                                                                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `onAdopted`            | The turn took ownership of the event.                                                                                                                                                                                                                                    |
| `onDeferred`           | The claim stays held. Shutdown or abort leaves unadopted work retryable.                                                                                                                                                                                                 |
| `onAdoptionFinalizing` | Adoption is being finalized.                                                                                                                                                                                                                                             |
| `onFailed`             | Delivery error.                                                                                                                                                                                                                                                          |
| `onCancelled`          | Explicit cancellation before adoption that must not consume a retry.                                                                                                                                                                                                     |
| `onAbandoned`          | A non-adopted turn that should consume a retry attempt.                                                                                                                                                                                                                  |
| `onDropped(reason)`    | Queue-cap policy drop: terminal, no failure notice, no replay. Forward and await it. A wrapper with cleanup in `onAbandoned` must put the same cleanup in `onDropped`, without calling `onAbandoned`. Expose it only when the underlying sources support terminal drops. |

Use optional `drain.onDeadLetter(claim, { reason, message }, signal)` for a failure reply or reaction. It runs only after the claim's failure write commits. Notices are best effort with a 15-second timeout. Check the signal and current transport access immediately before sending; a durable receipt alone does not authorize a reply.

### One turn, several durable claims

When one turn answers several inbound events, every claim must reach a terminal disposition. `fanInChannelIngressLifecycles(lifecycles)` from `openclaw/plugin-sdk/channel-ingress-runtime` returns one `ChannelIngressLifecycle` that fans each callback out, plus `settle`, `abandon`, and `cancel`.

- Pass lifecycles in claim order. `undefined` entries are skipped, and an empty input yields `lifecycle: undefined`.
- Adoption runs in order. If one claim's adoption is rejected, it and every later claim fail, and earlier claims stay adopted.
- Do not use it when the channel answers each event on its own.

### Start slots and deferral

`drain.startLimit` bounds concurrent delivery starts. With the default `deferredLaneOccupancy: "hold"`, a deferred delivery keeps its slot and its lane. With `deferredLaneOccupancy: "release"`, it gives back the lane and its slot, up to a budget equal to `startLimit`. After that, deferrals keep their slots.

`drain.prioritizePending(record)` prefers pending events and keeps snapshot order within each priority. It does not preempt active claims or bypass lanes in retry backoff.

### Deferred claim heartbeats

Forward both `onDeferredHeartbeat` and `deferredHeartbeatIntervalMs` when you wrap the ingress lifecycle or map it to `turnAdoptionLifecycle`. `bindIngressLifecycleToReplyOptions(...)` forwards both. Without the cadence, a deferred claim can reach the adoption watchdog timeout. A heartbeat does not adopt or complete a claim. Do not run your own timers that keep abandoned work alive.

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

## Progress and preview delivery ownership

Create one `createLivePreviewLifecycle<TPayload, TId>(options)` from `openclaw/plugin-sdk/channel-outbound` for each admitted reply. It owns final-delivery facts and the preview. Do not keep parallel `finalDelivered` or `previewCommitted` flags.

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

The published `defineFinalizableLivePreviewAdapter` and `deliverWithFinalizableLivePreviewAdapter` helpers keep their signatures and the legacy convention that `void` means delivered. New integrations should use the lifecycle and explicit results.

## Outbound echo suppression

When a platform can redeliver your outbound message as inbound, call `recordOutboundMessageIdentity(...)` with the channel, account, conversation, and a stable message or source identity. The inbound path drops matches for 30 seconds before session recording or dispatch. You can reserve a source identity before the send. `isRecentOutboundMessageIdentity(...)` runs the same query for diagnostics and tests. Do not keep a parallel channel-local cache.

## Plain-text sanitization

`sanitizeForPlainText(...)` converts supported HTML formatting tags to lightweight text markup. Pass `{ style: "markdown" }` only when the channel parses the result as Markdown:

```ts
import { sanitizeForPlainText } from "openclaw/plugin-sdk/channel-outbound";

const chatText = sanitizeForPlainText(text);
const markdownText = sanitizeForPlainText(text, { style: "markdown" });
```

The Markdown style uses `**bold**` and `~~strikethrough~~`. Italic and inline code use `_italic_` and backticks in both styles.

## Delivery Evidence

A `MessageReceipt` records the adapter's result. Platform message identifiers show that the platform accepted the message, not that a device displayed it. Chat, channel, room, conversation, and recipient JIDs are metadata, never `platformMessageIds`. A provider-observed thread overrides the requested one. If a batch has conflicting provider threads, each part keeps its thread and the aggregate omits `threadId`.

When an adapter intentionally omits a send before dispatch, return `outcome: "not_sent"` with an empty receipt and no message ID (an empty `messageId` for legacy adapters). Core records `adapter_returned_no_send`, and skips send-success and commit hooks. Do not use it for an acknowledged send without an ID or for an unknown result.

Throw `new PlatformMessageNotDispatchedError("...", options)` from `openclaw/plugin-sdk/error-runtime` only when you can prove that a retry cannot duplicate a visible send. Never throw it after a send call begins or returns an ambiguous result; a false claim can duplicate messages.

| Options                                         | Use                                                                                                                                                                                      |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ cause: error }`                              | Core can safely retry the queued intent.                                                                                                                                                 |
| `{ cause: error, retryable: "when_connected" }` | The required listener is unavailable before dispatch. Offline attempts do not use up retries, except for messages with permanent completion retention such as gateway lifecycle notices. |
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

Deriving an adapter does not make a channel-owned prepared dispatcher durable. Route its final sends through the durable helpers. `message.send.lifecycle.afterSendSuccess` runs after the native send succeeds; for queued sends, `afterCommit` runs after queue acknowledgment.

## Durable sends

Use `sendDurableMessageBatch` or `withDurableMessageSendContext` from `channel-outbound`.

| Option                             | Behavior                                                                                                                                                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `durability: "required"` (default) | A failed intent write stops delivery before the platform call.                                                                                                                                            |
| `durability: "best_effort"`        | A failed queue write can allow a logged live send without crash recovery.                                                                                                                                 |
| `durability: "disabled"`           | Not accepted.                                                                                                                                                                                             |
| `signal`                           | Cancels the send. The deprecated `abortSignal` still works; `signal` wins when both are set.                                                                                                              |
| `mirror`                           | Deprecated and ignored, with one warning per plugin per process. Confirmed sends record content in the [destination conversation](/plugins/sdk-migration#durable-send-destination-history) automatically. |

Queued deliveries with completion retention must record the send start before the platform call. If that write fails, delivery stays pending for recovery.

Other exports include `deliverInboundReplyWithMessageSendContext` and draft streaming helpers such as `resolveChannelDraftStreamingChunking`.

`sendDurableMessageBatch(...)` returns one explicit outcome:

| Outcome          | Meaning                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------- |
| `sent`           | at least one visible platform message was accepted by the platform send path            |
| `suppressed`     | no platform message should be treated as missing                                        |
| `partial_failed` | at least one platform message was accepted before a later payload or side effect failed |
| `failed`         | no platform receipt was produced                                                        |

Use `payloadOutcomes` when a batch mixes results. A `suppressed` result is ambiguous when its reason is `adapter_returned_no_identity`, or when any payload outcome records a send, an identityless send, or a failure with `sentBeforeError`. For a known omission, an action can return `{ status: "suppressed", reason: result.reason }` without a tool error. Keep free-form hook diagnostics private.

A failure is not permission to send the same payload through another path: the queue owns retry and reconciliation. `OUTBOUND_DELIVERY_QUEUED` means delivery is pending and must not be resent. Do not report an unconfirmed `ask_user` prompt as visible.

When a transport creates a thread during its first send, implement `adoptTargetFromDelivery(...)` and return the typed thread ID. Core uses it for later payloads, pins, and hooks in that batch, and never replaces an explicit caller thread.

### Automatic unknown-send reconciliation

Set `message.durableFinal.automaticUnknownSendReconciliation` only when the plugin can reconcile an ambiguous send from persisted state without rerunning hooks or regenerating payloads. Core uses it only for a single prepared payload.

Also advertise `capabilities.reconcileUnknownSend: true` and provide `reconcileUnknownSend(...)`. List the branches you can prove, such as `text` or `media`, in `reconcileUnknownSendKinds`; without the map, the callback claims every branch.

The callback must use provider-side duplicate prevention or authoritative readback:

| Return       | When                                            |
| ------------ | ----------------------------------------------- |
| `sent`       | Confirmed. Include the actual provider receipt. |
| `not_sent`   | A fresh send is provably safe.                  |
| `unresolved` | Neither can be proven. Recovery stops.          |

Implement `afterUnknownSendTerminal(...)` to remove provider-owned evidence after the queue row moves to failed. It is best effort and must be safe to repeat.

## Deferred delivery admission

Use `message.durableFinal.admitDeferredDelivery(...)` when a resolved account cannot safely accept core-managed outbound or deferred delivery. Core calls it synchronously before live outbound work and again before replaying a recovered intent. The context includes `cfg`, `channel`, `to`, `accountId`, and a `phase` of `live` or `recovery`.

- `{ status: "allowed" }` continues. Omitting the hook means allowed.
- `{ status: "permanent_rejection", reason }` stops the delivery before queueing, hooks, or platform work, or marks the recovered record failed without replay.

Read only already-loaded config or runtime state; do not perform I/O. Test both phases and both results through `ChannelMessageDurableFinalAdapter` from `openclaw/plugin-sdk/channel-outbound`.

## Compatibility dispatch

Assemble inbound reply dispatch through `dispatchChannelInboundReply(...)` from `channel-inbound`. Keep platform delivery in the delivery adapter.

### Migrating from channel-message

`openclaw/plugin-sdk/channel-message` has been removed. Import its outbound exports from `openclaw/plugin-sdk/channel-outbound`, and these from `openclaw/plugin-sdk/channel-inbound`:

| Removed alias                      | Replacement                         |
| ---------------------------------- | ----------------------------------- |
| `hasFinalChannelTurnDispatch`      | `hasFinalInboundReplyDispatch`      |
| `hasVisibleChannelTurnDispatch`    | `hasVisibleInboundReplyDispatch`    |
| `resolveChannelTurnDispatchCounts` | `resolveInboundReplyDispatchCounts` |

Update plugin imports before you upgrade the host. See the [removal timeline](/plugins/sdk-migration/removal-timeline).

## Related

- [Channel inbound API](/plugins/sdk-channel-inbound) — the receive side that records and dispatches before a reply is sent
- [Channel ingress API](/plugins/sdk-channel-ingress) — the resolver that produces the participant identity a send is attributed to
- [Building channel plugins](/plugins/sdk-channel-plugins) — the full channel plugin walkthrough
- [Plugin SDK subpaths](/plugins/sdk-subpaths) — which subpath exports each helper
- [Plugin SDK migration](/plugins/sdk-migration) — removal-eligibility windows for legacy outbound exports
