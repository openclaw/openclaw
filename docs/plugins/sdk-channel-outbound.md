---
summary: "Outbound message lifecycle API for channel plugins: adapters, receipts, durable sends, live preview, and reply pipeline helpers"
title: "Channel outbound API"
doc-schema-version: 1
read_when:
  - You are building or refactoring a messaging channel plugin send path
  - You need durable final reply delivery, receipts, live preview finalization, or receive acknowledgement policy
  - You are migrating from channel-message or legacy reply dispatch helpers
---

Channel plugins expose outbound message behavior from
`openclaw/plugin-sdk/channel-outbound`. Use
`openclaw/plugin-sdk/channel-inbound` for receive/context/dispatch
orchestration.

Core owns queueing, durability, the durable **ingress monitor and drain**
(`createChannelIngressMonitor`, `createChannelIngressDrain`, and
`openChannelIngressDrain`), generic retry policy, turn-adoption lifecycle
(`turnAdoptionLifecycle` / `bindIngressLifecycleToReplyOptions`), hooks,
receipts, and the shared `message` tool. The plugin owns native
send/edit/delete calls, target normalization, platform threading, selected
quotes, notification flags, account state, ingress inspection and payload
encoding, lane keys, non-retryable predicates, optional supersede
authorization, and platform-specific side effects.

## Durable ingress monitors

Use `createChannelIngressMonitor(...)` when a channel must persist accepted
transport events before dispatch. It composes a channel ingress queue and drain
with the shared admission, recovery, pruning, delivery, and shutdown lifecycle.
Use the lower-level `createChannelIngressDrain(...)` only when the transport
owns a materially different admission or pump contract.

The required options are:

| Option                           | Contract                                                                                                                                                                                                                                                                                                         |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queue`                          | A `ChannelIngressQueue`, or a lazy factory that opens the account-scoped queue.                                                                                                                                                                                                                                  |
| `inspect(raw, context)`          | Returns the stable `eventId` and serialized `laneKey`, or `null` for an ignored event. Claim-time facts must match the persisted id and lane.                                                                                                                                                                    |
| `payload`                        | Supplies the payload version plus body serialization/deserialization. Use `storage: "raw-event"` for the standard `{ version, rawEvent }` string envelope, or provide custom encode/decode callbacks for an existing channel-specific shape. `createClaimError` classifies invalid versions or changed identity. |
| `deliver(raw, lifecycle, claim)` | Dispatches one decoded event and receives the complete adoption lifecycle. It may return `completed`, `deferred`, `failed-retryable`, or nothing.                                                                                                                                                                |
| `pollIntervalMs`                 | Schedules abandoned-claim and external-enqueue recovery sweeps, with a minimum interval of five minutes. Admissions and retry deadlines wake the drain directly.                                                                                                                                                 |
| `retention`                      | Supplies the prune cadence and completed/failed TTL and entry caps.                                                                                                                                                                                                                                              |

Startup recovery runs immediately. External queue writes, including
`openclaw channels dead-letters resubmit`, do not signal the running monitor.
External enqueues and dead-owner claims can wait up to the recovery interval plus
scheduling and execution time. An unrefreshed claim from a still-live remote process
first expires its lease: with the default 30-minute lease and minimum five-minute
sweep, that bound is 35 minutes from the last refresh, plus scheduling and execution time. A larger
`pollIntervalMs` increases the bound. Active local claims keep their existing
protection, including claims held after a settlement write fails.

During a plugin reload, the monitor retains its queue custody while the plugin
instance is quiesced. Already claimed work can settle, but new delivery callbacks
wait until the instance resumes or a successor takes over. A failed reload wakes
the existing monitor automatically. A retained caller may request `start()` while
quiesced; delivery waits for resume. If that caller lacks live authority, startup
throws so the caller can retry.

`stop()` joins accepted writes and retires the drain even when a settlement write
fails; configured `onError` observers receive that failure. Never-adopted claims
can then be recovered by a successor immediately. Claims with unresolved terminal
writes or uncertain write outcomes remain protected against same-process replay
until the Gateway exits. Restart recovery, stored rows, retention, and schemas are
unchanged. Permitted callbacks after stop, including `durable-after-stop`
admissions, use the late caller's own active authority.

The monitor serializes admissions so append backoff cannot invert a lane. The
default bounded append delays are `0`, `100`, and `300` ms; exhaustion rejects
the transport callback instead of dispatching an event that was not made
durable. At claim time it decodes the versioned payload and normally re-runs
`inspect`, rejecting an id or lane mismatch before delivery. Monitors may
[reuse fresh admission facts](/plugins/sdk-channel-plugins/durable-ingress)
when claim inspection neither prepares delivery data nor authorizes effects.
Set optional `inspectAsync(raw, context)` when inspection needs asynchronous
preparation. Supporting hosts prefer it over `inspect` in both admission and
claim validation. Keep `inspect` as a synchronous fallback for older hosts, which
ignore the companion. Both callbacks must derive the same identity and lane.
The standard raw-event convenience monitor retains its synchronous inspection contract.

Optional `prepareAdmission(raw, { facts, receivedAt, signal })` runs inside the
same admission order, after inspection and before payload serialization. Return
`{ raw: replacement, assertCurrent }` to bind a prepared replacement to its live
policy authority, or `undefined` for ordinary admission. The monitor reinspects
the replacement and refuses changed event IDs or lanes. Policy-protected
singletons use `queue.enqueueAuthorized`; batches require
`queue.enqueueBatchAuthorized(events, { assertCurrent })`. The native queue
checks this assertion at transaction and commit. Protected intake never falls
back to an unguarded or fused append-and-claim method on an older external queue;
unprotected queues retain their existing compatibility path.

Channel plugins can await `prepareChannelIngressEvent(raw, context)` from
`openclaw/plugin-sdk/channel-ingress-runtime` inside this callback to run
`before_channel_ingress` policies, then validate its unknown replacement through
their provider decoder. Pass `{ channelId, accountId, signal }`; an absent result
means no registered handlers. A present result contains `{ event, assertCurrent }`.
Preserve the host assertion through enqueue, and never log the unsanitized value
or substitute the original payload after a policy error.

Asynchronous inspection stays inside the existing admission order. Shutdown and `waitForIdle()` join
accepted inspections and their durable appends, including pending claim inspection
when the channel owns its separate delivery grace. Claim inspection rechecks shutdown
and claim cancellation before delivery. Pending claim inspections consume the
existing start slots and keep `onActivityChange` busy until they finish or transfer
to delivery.

`onDurableAdmission(raw, context)` runs after every durable enqueue, including
duplicates. `context.isNew` is `true` if and only if this admission inserted the
`(queue_name, event_id)` row. It does not indicate claim ownership or eventual
delivery. If retention previously pruned the row, a later admission may insert
it again and report `isNew: true`.

Pass an existing transport batch to `admitBatch(rawEvents)`. The core queue commits
all inspected events in one worker request, with set-based inserts and durable
deduplication; results preserve input order and the first payload for each event
ID. Acknowledgments run after that commit, before the drain can dispatch the batch.
If an acknowledgment fails, the committed rows remain recoverable and transport
replays deduplicate normally. This does not add a buffering or coalescing window.
Plugin-supplied queues can implement optional `enqueueBatch(events)` with the same
atomic contract; queues exposing only `enqueue` retain individual admission.

`deliver` receives `onAdopted`, `onDeferred`, `onAdoptionFinalizing`, `onFailed`,
`onCancelled`, `onAbandoned`, `onDropped`, and `abortSignal`. Use `onFailed` for delivery
errors, `onCancelled` for explicit pre-adoption cancellation that must preserve
retry accounting, and `onAbandoned` when a non-adopted turn should consume a
retry attempt. Returning without an explicit handoff marks a terminal
no-dispatch event adopted. `admission` is always `exclusive`. A deferred handoff
keeps the claim held, while shutdown or abort leaves unadopted work retryable.
The monitor tracks delivery independently from claim settlement because
adoption can tombstone a row before the channel's delivery promise returns.

Forward and await `onDropped(reason)` for queue-cap policy drops. They are recorded
terminal non-outcomes, without a failure notice or replay. A wrapper that spreads
the lifecycle and overrides `onAbandoned` for cleanup must also wrap `onDropped`
with that cleanup; invoking `onAbandoned` from `onDropped` would request a retry.
Wrappers that omit `onDropped` retain the legacy abandonment/replay fallback.
Only expose a wrapped `onDropped` when the underlying sources support terminal
drop custody; its presence also suppresses ordinary queue-full notices.

Use optional `drain.onDeadLetter(claim, { reason, message }, signal)` for a transport-owned
failure reply or reaction. It runs only after this claim's failure write commits;
ordinary retries and rejected claim writes do not invoke it. Notices are best
effort: a rejection or a 15-second notice timeout is logged without replaying the
failed event. The signal aborts on timeout; check it and current transport access
authority immediately before sending, including queued dispatch and transport
retries. An already dispatched request may still settle after abort. Durable
receipt alone does not authorize a reply. A crash between commit and notification
can lose the notice.

### Observe committed ingress failures

Plugins can register `api.on("channel_ingress_failed", (event, context) => ...)`
to observe a delivery failure after the native ingress owner has committed its
dead-letter disposition. The event contains only `eventId`, `queueName`,
`receivedAt`, and `attempts`; context contains the recorded `channelId` and
`accountId`. Use that original tuple as the observation identity. No agent run
has necessarily been admitted, so there is no fabricated `runId`, session owner,
project, or successful-reply claim. Task text, raw errors, payloads, metadata,
claim tokens, and transport destinations are not projected.

This is an observation, not a claim/reply/replay capability or trusted project
binding. Consumers must use their existing host admission and registered account
ownership; unknown ownership or prior effect stays unknown. The existing
`onDeadLetter` transport notice remains separate. Queue-policy drops do not emit
this failure hook. Ordinary retries retain the same ingress identity and do not
emit a terminal failure until the owner actually commits one.

Delivery is best effort through the existing managed hook runner. Handler
failure or closure does not retry the original event. A crash between the
dead-letter commit and observation can lose the callback; recover through the
existing account-scoped dead-letter inspection, not diagnostic trace attribution
or a guessed run ID. This hook alone does not verify agent processing or a
recipient-visible answer, provide durable subscriber recovery, or activate an
automatic incident consumer.

### One turn, several durable claims

A channel that answers several inbound events as one turn holds one durable
claim per event, and every one of them has to reach a terminal disposition.
`fanInChannelIngressLifecycles(lifecycles)`, from
`openclaw/plugin-sdk/channel-ingress-runtime`, returns a single
`ChannelIngressLifecycle` that fans each callback out across all of them, plus
`settle`, `abandon`, and `cancel` for the paths that finish outside a callback.
Pass the events' lifecycles in the order they were claimed; `undefined` entries
are skipped, and an empty input yields `lifecycle: undefined` so a caller can
fall back to the single-claim path without branching. Adopting the combined
lifecycle adopts every claim, and abandoning it returns every claim to its retry
budget — no claim is left half-settled. Adoption runs in the order the claims
were passed, and a claim whose adoption is rejected — the drain raises that when
another owner has taken it — fails itself and every claim behind it while the
claims already adopted stay adopted, so a rejection reaches the caller with
nothing left held.

Use it only when one agent turn genuinely consumes several claims. A channel
that answers each event on its own keeps passing that event's lifecycle
directly.

### Start slots and deferral

`drain.startLimit` bounds how many deliveries the drain starts at once. A
delivery that defers normally keeps its slot, because a deferred delivery on the
default `deferredLaneOccupancy: "hold"` still serializes its lane. A drain that
declares `deferredLaneOccupancy: "release"` gives the lane up on deferral, so
its deferred deliveries also give their start slot back, bounded by a budget
equal to `startLimit`: open delivery callbacks stay within `startLimit` plus that
budget, and past it a deferral keeps its slot. Without the release, a handful of
deferred deliveries would hold every slot and stall the other lanes. How much
handed-off deferred work may be pending at once stays the drain owner's
semantics, unchanged by this budget.

Optional settings include custom append delays, a `drain` option block for
advanced drain ordering/concurrency/retry policy, an external `abortSignal`, a
clock, pump error reporting, a stopped-error factory, and admission policy.
`drain.prioritizePending(record)` can prefer pending events while preserving
snapshot order within each priority. It does not preempt active claims or bypass
lanes blocked by retry backoff. Priority is scheduling only; normal claim and
delivery validation still apply.
The returned monitor exposes `admit`, `ensureQueueAvailable`, `start`, `pause`,
`stop`, `waitForIdle`, `isRunning`, and `isStopped`. Use the
`ensureQueueAvailable()` check (safe to repeat) when plugin-owned migration or preparation must
run after the queue opens but before the drain starts. `stop` first settles
accepted admissions, then aborts, joins the pump and configured delivery waits,
disposes the drain, and releases its custody. Aborting the supplied `abortSignal`
starts the same teardown; plugins do not need a separate `stop()` call to release
an aborted monitor.

Keep transport-specific redaction, raw-envelope validation, non-retryable
classification, and persisted payload shape in the plugin. Webhook transports
should acknowledge only after `admit` resolves; non-replay transports should
surface durable append exhaustion rather than silently dispatching.

### Deferred claim heartbeats

Forward both `onDeferredHeartbeat` and `deferredHeartbeatIntervalMs` when a
plugin wraps the ingress lifecycle or maps it to `turnAdoptionLifecycle`.
`bindIngressLifecycleToReplyOptions(...)` forwards both. The drain derives the
optional cadence from its adoption-stall timeout; fan-in uses the shortest
positive, finite source cadence. The queue renews only while it owns the
lifecycle, stopping after adoption, completion, ownership loss, or callback
failure. A heartbeat does not adopt or complete a claim.

Wrappers that omit the cadence remain valid but do not enable periodic renewal;
their deferred claims can still reach the adoption watchdog timeout. Plugins
must not run independent timers that keep abandoned work alive.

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

Implement `messaging.resolveDirectTarget` when the channel can send a direct
message to a user it knows only by id. Bundled channels use the same mapping
for approver DMs. Core cannot build these targets itself because every channel
spells them differently.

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

The hook receives `{ cfg, accountId, senderId }`, where `senderId` uses the
same form inbound messages report for the sender. It runs synchronously
against config, so do not call the network here:

- Return `{ kind: "direct", to, threadId? }` with a `to` that this channel's
  outbound send accepts. A target is not a delivery guarantee: some channels
  only deliver to a DM that already exists (see the table below).
- Return `{ kind: "unreachable", reason }` when the id names a user the channel
  knows it cannot message directly, for example a Telegram username.
- Return `undefined` when the id is not a user this channel can address.

When a send to a direct target fails because the user must act first, such as
starting the bot, implement `messaging.describeDirectSendFailure`. It receives
`{ cfg, accountId, error }` and returns the reason to show that user, or
`undefined` for any other failure. Notification delivery shows the reason in
the user's chat app settings and clears it after the next successful send.

Approval code that maps configured approvers to DMs should call the same
function from `createChannelApproverDmTargetResolverAsync`'s `mapApprover`
rather than building a second mapping.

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

Create one `createLivePreviewLifecycle<TPayload, TId>(options)` from
`openclaw/plugin-sdk/channel-outbound` for each admitted reply lifecycle.
It owns final-delivery facts and preview custody. Keep provider operations,
threading, authorization, and native acceptance checks in the channel adapter;
do not keep parallel `finalDelivered` or `previewCommitted` flags.

The optional `draft` supplies `flush`, `id`,
`discardPending`, `clear`, and, when supported, `seal`. `discardPending` must
stop new updates before awaiting in-flight work. `clear` deletes the captured
provider artifact; returning `false` means deletion was not confirmed.
Native streams without a deletable preview omit `draft` rather than supplying
no-op operations.

| Option               | Meaning                                                                                                                    |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `retainOnError`      | Keep the preview after an accepted error final. Defaults to `false`; use the channel's existing error presentation policy. |
| `cleanupUndelivered` | Allow cleanup of unused previews when no final was delivered and the turn did not fail. Defaults to `false`.               |
| `onFinalStarted`     | Synchronously stop progress producers when final delivery begins.                                                          |
| `onFinalDelivered`   | Synchronously observe completion of a non-error final. Partial acceptance does not trigger this notification.              |
| `onCleanupFailure`   | Report cleanup failure without replacing an accepted delivery result. The default emits a generic warning.                 |

Call `deliver({ kind, payload, isError, adapter, deliverNormally, onNormalDelivered })`
at the actual delivery boundary. `deliverNormally` returns a
`LivePreviewDeliveryResult`: the existing channel delivery result with an explicit
`visibleReplySent` boolean and the provider's receipt or message IDs when available.
Do not report queued or locally buffered work as accepted delivery.

For in-place promotion, `adapter` supplies `buildFinalEdit`, `editFinal`, and any
provider-specific receipt, supplemental-media, or ambiguous-edit handling.
Fresh-final transports omit the edit operations. The owner records promotion
before observers and supplemental delivery, so a later warning cannot edit or
delete the promoted answer.

`deliver` returns the delivery kind, live-state snapshot, and any accepted
`deliveryResult`. Accepted-partial errors preserve their accepted receipts.
An error from progress flushing is not final-send evidence. Failed or suppressed
final sends do not trigger successful-final cleanup. An explicit supplemental
suppression is not retried; the legacy boolean `false` supplemental result remains
eligible for normal fallback.

| Operation                              | Use                                                                                                                                                                                                                                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `beginFinalDelivery()`                 | Freeze progress before awaiting provider-owned finalization. This records pending delivery, not acceptance, and does not stop the native transport.                                                                                                                                                   |
| `observeDelivery(result, { isError })` | Record provider-confirmed final delivery through a native or source/message-tool path and retire eligible temporary progress. An invisible result is ignored; a progress receipt is not final evidence. `isError` distinguishes an accepted error response from task success and defaults to `false`. |
| `observeFailure(result?)`              | Record a final dispatcher failure. Pass a provider-confirmed accepted subset for partial delivery; never infer acceptance from the error's class. A previously completed final is not revoked.                                                                                                        |
| `observeSuppression()`                 | Record an intentional final no-send decision, such as cancellation by an outbound modifier hook. It cannot hide an existing delivery failure or revoke accepted content.                                                                                                                              |
| `cleanup({ failed })`                  | Quiesce updates and clean eligible temporary previews. Failed/partial finals and retained or promoted previews stay protected. Cleanup failure cannot authorize resending accepted content.                                                                                                           |
| `retainPreview()`                      | Transfer the artifact out of automatic cleanup, for example after an accepted continuation handoff. This does not claim final delivery.                                                                                                                                                               |
| `reset()`                              | Start the next admitted turn, assistant answer, or block generation. The owner fences stale awaited completions from the new generation. The transport still owns its corresponding message-identity rotation; advance both at the assistant boundary.                                                |

The read-only `finalStarted`, `finalDelivered`, `finalSucceeded`, `finalFailed`,
`finalSuppressed`, and `previewFinalized` properties are projections of that owner.
`finalDelivered` means some final content was accepted, including partial/error
results; it does not imply completion. `finalSucceeded` requires a complete
non-error final. `finalFailed` identifies failed or partial delivery, not a model
error whose error-message delivery succeeded. Preserve the returned receipt.
`previewFinalized` also covers retained artifacts and accepted replacements
that cannot be promoted again.

Use the observation operations when provider-owned pagination or deferred
finalization cannot use the generic `deliver` algorithm. Begin before the first
await, then report acceptance, failure, or intentional suppression at actual
settlement. Buffered content and uncertain sends are not visible-final evidence.

The published `defineFinalizableLivePreviewAdapter` and
`deliverWithFinalizableLivePreviewAdapter` helpers retain their existing
signatures and legacy `void`-means-delivered convention. They call the same
delivery implementation, not a second state machine. New integrations should
use the stateful owner and explicit results. This changes no channel configuration
or streaming default.

## Outbound echo suppression

When a platform may redeliver the plugin's own outbound message as inbound, call `recordOutboundMessageIdentity(...)` with the channel, account, conversation, and a stable platform message or source identity. The shared inbound turn path drops matching identities for a bounded 30-second window before session recording or agent dispatch; a source identity may be reserved before send or refreshed when a channel route is removed to close delivery races. `isRecentOutboundMessageIdentity(...)` exposes the same query for channel diagnostics and tests. Do not maintain a parallel channel-local TTL cache for the same stable identity.

## Plain-text sanitization

Use `sanitizeForPlainText(...)` when an outbound adapter needs to convert the
supported HTML formatting tags into lightweight text markup. The default keeps
the existing chat-style bold and strikethrough markers. Pass
`{ style: "markdown" }` only when the channel reparses the result as Markdown:

```ts
import { sanitizeForPlainText } from "openclaw/plugin-sdk/channel-outbound";

const chatText = sanitizeForPlainText(text);
const markdownText = sanitizeForPlainText(text, { style: "markdown" });
```

The Markdown style uses `**bold**` and `~~strikethrough~~`; italic and inline
code keep `_italic_` and backtick markers in both styles. Select the style at
the channel boundary instead of rewriting marker text after sanitization.

Comparison prose such as `🙂<limit and wait>5s` remains literal text, including
when the left operand is a Unicode symbol or letter.

## Delivery Evidence

A `MessageReceipt` records the result returned by a channel adapter. Concrete
platform message identifiers show that the platform send path accepted the
message; they do not prove that a recipient's device displayed or read it.
Destination and routing identifiers such as chat, channel, room, conversation,
or recipient JID are metadata, never `platformMessageIds`. Receipts without
platform message identifiers are local receipt metadata only. A
provider-observed receipt thread overrides the requested route thread. If a
batch contains conflicting provider threads, each part retains its thread and
the aggregate receipt omits `threadId`. Channels with read receipts or
device-delivery state should track those facts through a separate
channel-specific path.

When an adapter intentionally omits a send before dispatch, return
`outcome: "not_sent"` with an empty receipt and no message ID (legacy outbound
adapters use an empty `messageId`). Core records `adapter_returned_no_send` as
an intentional suppression, counts no physical send, and skips send-success
and commit hooks. Do not use this outcome for an acknowledged send without a
platform ID or for an unknown result after dispatch. An empty receipt alone
does not distinguish those states; existing acknowledgement behavior is
unchanged when `outcome` is omitted.

If a channel adapter can prove that retrying a failure cannot duplicate a
recipient-visible send and no finalization-capable call began, throw
`new PlatformMessageNotDispatchedError("...", { cause: error })` from
`openclaw/plugin-sdk/error-runtime`. Core can then clear stale send-attempt
evidence and safely retry the queued intent. Only the adapter that owns the
final dispatch boundary may make this assertion. Never use the marker after a
finalization/send call begins or returns an ambiguous result; false marking can
duplicate messages.

For a channel that needs a connected listener, pass
`{ cause: error, retryable: "when_connected" }` when the listener is unavailable
before dispatch. Recovery restores the reserved attempt when all failures
in the batch report this condition and there is no send evidence. Messages with
permanent completion retention, such as gateway lifecycle notices, still count
offline attempts toward their retry limit. Ordinary network failures still use
retries.

For a permanent local preflight rejection, such as an unresolved account owner,
pass `{ cause: error, retryable: false }`. The delivery failed without dispatch;
it is not an ambiguous send and should not be retried until the configuration
is corrected.

## Existing outbound adapters

If the channel already has a compatible `outbound` adapter, derive the
message adapter instead of duplicating send code:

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

Deriving an adapter does not make a channel-owned prepared dispatcher durable.
Route its final sends through the durable helpers while preserving
channel-specific post-send effects and callback-only transport targets.
`message.send.lifecycle.afterSendSuccess` runs after the native send succeeds;
for queued sends, `afterCommit` runs after queue acknowledgment. Keep effects
at the boundary they require rather than leaving them only in a legacy dispatcher.

## Durable sends

Use `sendDurableMessageBatch` or `withDurableMessageSendContext` from
`channel-outbound`. Omit `mirror`. Both helpers ignore it and share one
warning per plugin per process. Confirmed sends automatically record
delivered content in the [destination conversation](/plugins/sdk-migration#durable-send-destination-history).

Other exports include `deliverInboundReplyWithMessageSendContext` and draft
streaming helpers like `resolveChannelDraftStreamingChunking`.

Both durable helpers default to `durability: "required"`. A failed intent
write stops delivery before the platform call. With
`durability: "best_effort"`, a failed queue write can allow a logged live
send without crash recovery. Queued deliveries with completion retention
must record the send start before calling the platform. If that write fails,
delivery stays pending for recovery.
These durable helpers do not accept `durability: "disabled"`.

Pass `signal` to cancel a durable send. Both helpers still accept the deprecated
`abortSignal` option. If you pass both, only `signal` controls cancellation.

`sendDurableMessageBatch(...)` returns one explicit outcome:

| Outcome          | Meaning                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------- |
| `sent`           | at least one visible platform message was accepted by the platform send path            |
| `suppressed`     | no platform message should be treated as missing                                        |
| `partial_failed` | at least one platform message was accepted before a later payload or side effect failed |
| `failed`         | no platform receipt was produced                                                        |

Use `payloadOutcomes` when a batch mixes sent, suppressed, and failed
payloads. Do not infer hook cancellation from an empty legacy
direct-delivery result.

A `suppressed` result is ambiguous when its reason is
`adapter_returned_no_identity`, or any payload outcome records a send, an
identityless send, or a failure with `sentBeforeError`. Check the whole batch
before treating suppression as intentional non-delivery. For a known omission,
an action can return `{ status: "suppressed", reason: result.reason }` without
a tool error or a fabricated receipt. Keep free-form hook diagnostics private.
Suppression does not recover an earlier failed send.

Failure is not permission to send the same payload through another path.
Once admitted, the queue owns retry or reconciliation until its exact owner
acknowledges or terminally retires the intent. Pending custody is not a
delivery receipt: preserve partial receipts, and do not report an unconfirmed
`ask_user` prompt as visible. Gateway `OUTBOUND_DELIVERY_QUEUED` responses mean
delivery is pending and must not be resent; an ambiguous send may need
reconciliation rather than an automatic retry.

When a transport creates a thread during its first successful send, the
outbound adapter may implement `adoptTargetFromDelivery(...)`. Return the
typed thread ID from the platform receipt and core carries it into later
payloads, pins, and post-delivery hooks in that durable batch. Core never
replaces an explicit caller thread, and it does not infer adoption from
`receipt.threadId` without the adapter opt-in.

### Automatic unknown-send reconciliation

Set `message.durableFinal.automaticUnknownSendReconciliation` only when the
plugin can reconcile an ambiguous provider send from persisted, post-policy
state without rerunning modifying hooks or regenerating provider payloads.
Core considers this opt-in after hooks and cancellation, and only for exactly
one accepted prepared payload. Multi-payload batches do not opt in
automatically.

The adapter must also advertise `capabilities.reconcileUnknownSend: true` and
provide `reconcileUnknownSend(...)`. Use `reconcileUnknownSendKinds` to name
the concrete transport branches the plugin can prove, such as `text` or
`media`. If the kind map is present, the selected branch must be `true`.
Omitting the map means the callback claims every selected branch, so prefer an
explicit map for new plugins.

The callback must use provider-side duplicate prevention or authoritative readback to
return `sent` with the actual provider receipt, `not_sent` only when a fresh
send is provably safe, or `unresolved` when neither outcome can be proven.
When reconciliation is explicitly required, unsupported prepared shapes fail
before provider I/O. During recovery, missing, incomplete, or mismatched
provider proof must stop recovery rather than replaying content that could
already be visible.

If reconciliation needs provider-owned persisted evidence, implement
`afterUnknownSendTerminal(...)`. Core calls it after the ambiguous queue row
has authoritatively moved to failed, including retry-budget exhaustion. Use it
to remove provider-owned plans or payloads that are no longer needed. Cleanup
is best effort and must be safe to repeat; a failure is logged without making the
terminal queue row replayable again.

## Deferred delivery admission

Use `message.durableFinal.admitDeferredDelivery(...)` when a resolved account
cannot safely accept core-managed outbound or deferred delivery. Core calls
this hook synchronously before live outbound work, including paths that skip
queue persistence, and again before replaying a recovered intent. The context
includes `cfg`, `channel`, `to`, `accountId`, and a `phase` of `live` or
`recovery`.

Return `{ status: "allowed" }` to continue. Return
`{ status: "permanent_rejection", reason }` when the delivery must not be
persisted, sent directly, or replayed. A live rejection fails before queue
creation, message hooks, or platform work. A recovery rejection marks the
queued record failed and skips reconciliation and replay. Omitting the hook
means allowed.

The hook is a synchronous admission decision, not a send path. Read only
already-loaded config or runtime state; do not perform network, filesystem, or
other asynchronous I/O. Contract tests should exercise both phases and both
result variants through `ChannelMessageDurableFinalAdapter` from
`openclaw/plugin-sdk/channel-outbound`.

## Compatibility dispatch

Assemble inbound reply dispatch through `dispatchChannelInboundReply(...)`
from `channel-inbound`. Keep platform delivery in the delivery adapter; use
`channel-outbound` for message adapters, durable sends, receipts, live
preview, and reply pipeline options.

### Migrating from channel-message

`openclaw/plugin-sdk/channel-message` has been removed. Import its former
outbound exports from `openclaw/plugin-sdk/channel-outbound`.
Migrate those aliases to `openclaw/plugin-sdk/channel-inbound`:

| Removed alias                      | Replacement                         |
| ---------------------------------- | ----------------------------------- |
| `hasFinalChannelTurnDispatch`      | `hasFinalInboundReplyDispatch`      |
| `hasVisibleChannelTurnDispatch`    | `hasVisibleInboundReplyDispatch`    |
| `resolveChannelTurnDispatchCounts` | `resolveInboundReplyDispatchCounts` |

The SDK owner approved early retirement on September 30, 2026. See the
[removal timeline](/plugins/sdk-migration/removal-timeline) and update plugin
imports before upgrading to a host containing this removal.

## Related

- [Channel inbound API](/plugins/sdk-channel-inbound) — the receive side that records and dispatches before a reply is sent
- [Channel ingress API](/plugins/sdk-channel-ingress) — the resolver that produces the participant identity a send is attributed to
- [Building channel plugins](/plugins/sdk-channel-plugins) — the full channel plugin walkthrough
- [Plugin SDK subpaths](/plugins/sdk-subpaths) — which subpath exports each helper
- [Plugin SDK migration](/plugins/sdk-migration) — removal-eligibility windows for legacy outbound exports
