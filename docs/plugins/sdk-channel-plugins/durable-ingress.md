---
summary: "Durable inbound ingress for channel plugins: the ingress resolver, replay dedupe, transport retention classes, at-least-once side effects, and the reload and restart contract"
read_when:
  - You are moving a channel onto the durable ingress queue
  - You need transport retention, replay dedupe, or at-least-once rules
  - You are opting a multi-account channel into account-scoped restarts
title: "Durable channel ingress"
sidebarTitle: "Durable ingress"
---

Make inbound delivery durable, and keep replay, retention, and restart
behavior provable. Part of the [Building channel
plugins](/plugins/sdk-channel-plugins) guide.

## Inbound ingress (experimental)

Channels migrating inbound authorization can use the experimental
`openclaw/plugin-sdk/channel-ingress-runtime` subpath from runtime receive
paths. It accepts platform facts, raw allowlists, route descriptors, command
facts, and access group config, then returns sender/route/command/activation
projections plus the ordered ingress graph, while platform lookup and side
effects stay in the plugin. Keep plugin identity normalization in the
descriptor you pass to the resolver; do not serialize raw match values from
the resolved state or decision. See
[Channel ingress API](/plugins/sdk-channel-ingress) for the API design,
ownership boundary, and test expectations.

Pass the exact resolver result to the host-injected registered context builder
as `channelIngress`. Results used for execution must include the final
agent/session/message/event `contextBinding`; decision-only resolver calls may
omit it. This preserves the native plugin's record-, epoch-, and scope-bound participant evidence through one-shot queued run admission without
exposing it in message context fields. The standalone public builder is not an
authoritative substitute. Never reconstruct evidence from sender, route, room,
account, thread, message, transport, or session values. Legacy adapters can explicitly pass
`channelIngress: "unsupported"` only when the path is source-proven to lack an
authoritative ingress-resolver integration. Supported paths must pass the exact
result;
omission is invalid production wiring. Missing, fake, stale, reused, or mixed
supported evidence projects as unknown, never as an allow signal.

## Durable ingress and replay dedupe

Channels adopting durable ingress should use `createChannelIngressMonitor`
from `openclaw/plugin-sdk/channel-outbound` unless they need a materially
different admission or pump contract. Enqueue the raw transport envelope at a
single receive chokepoint (no normalization at receive time), gate the
transport ack on the durable append for webhook transports, derive one
serialized lane per conversation, and mark the event complete at dispatch
adoption. The queue's primary key is `(queue_name, event_id)` and completion
tombstones the row instead of deleting it, so a late platform redelivery of
the same `event_id` is rejected durably for the tombstone retention window.
See [Channel outbound API](/plugins/sdk-channel-outbound#durable-ingress-monitors)
for the monitor API and shutdown contract.

For an idle monitor, a fresh singleton can be appended and claimed in the same
worker transaction when the queue has no pending or claimed rows. The drain owns
and refreshes that claim while the transport acknowledgement runs; dispatch still
waits for the acknowledgement callback to settle. A failed acknowledgement stays
caller-visible and does not discard the durable event. Pending retries and peer
claims keep their existing order, and uncertain worker outcomes use normal claim
recovery. Plugin-supplied queues may omit `enqueueAndClaim`. Monitors with custom
`runPumpTask` wrappers or `waitForDeliveryIdleBeforeRepump` keep their existing
pump contract. Monitors using `reconcileStoredLaneKey` keep separate append and
claim operations unless they opt into `reuseAdmissionFactsForFreshClaims`.

`reuseAdmissionFactsForFreshClaims` keeps the fresh event's admitted identity and
lane through dispatch instead of inspecting it again. Payload deserialization
still runs. Use it only when claim inspection neither prepares delivery data nor
authorizes effects; delivery must retain its own authorization. Telegram opts in:
a forum hint learned during append does not reclassify that already-admitted
singleton. Previously stored events, duplicates, retries, and recovered claims
still use claim inspection and persist any reconciled lane before delivery.

Agent database preparation does not delay durable intake into shared state.
The monitor bounds active starts to `drain.startLimit` (32 by default),
leaving additional messages in the durable queue while an agent is preparing.
Drains that release lanes on deferral may lend up to that many additional slots
while the deferred callbacks settle.
Preparation waits report `agent-database-preparation-pending` at the record stage
and log the affected agent and channel. Dispatch still waits for that agent's
integrity and preparation checks. This bounds active in-memory work; disk backlog
retention remains owned by the transport's existing retention policy, and pending
messages are not discarded to enforce the active limit.

If the transport provides a sequence number, the drain can use
`receiveOrder(payload)` to break ties between pending events received in
the same millisecond. The drain applies this ordering before checking retry delays.
It does not change the stored receipt time or the queue’s default ordering.
Teams and Mattermost assign this sequence within each running monitor.
Rows without a sequence use zero.

The dispatch lifecycle optionally exposes
`readLaneBacklog(options?: { includeRetryBackoff?: boolean }): Promise<readonly ChannelIngressQueueRecord<unknown, unknown>[]>`.
It reads same-lane durable rows that have not yet been handed off, excluding the
current event, retry-delayed pending rows, and locally released or ended claims.
Pass `{ includeRetryBackoff: true }` when checking saved-batch membership rather
than dispatch eligibility. This includes pending retries without changing their
retry delay or admitting them early.
Channel buffers can match their own payloads to wait for already-admitted input;
the core drain remains the owner of lane state. The SDK inbound debouncer's
optional `shouldHoldFlush(items)` hook can defer a quiet-timer flush until its
existing deadline. Appends during a check join the same batch; a check may
flush it without waiting for another quiet window. Explicit flushes bypass
the check.

### Edits during collection and queued replies

Teams and Mattermost keep references to editable messages alongside their
existing history windows. They match the sender, conversation, and original
message IDs before applying a native correction. The reply queue retains a
reader until submission or cancellation. An edit alone does not start a turn
or change command authorization.

A channel holding a deferred lane can register a synchronous predicate with
`setBatchIntake?.(canJoinBatch)` before calling `onDeferred()`.
Accept only corrections to messages already
in the batch or its editable history. Ordinary messages wait for their own
admission, even from the same sender. The drain retains claim ownership and
retry ordering. After asynchronous preparation, return `{ kind: "pending" }` if
`isBatchOpen()` is false. The default `onDeferred()` behavior stays unchanged.

A channel can use `drain.dependentLaneKey` to hold replies behind an earlier
event in another lane. Teams uses this when a bare channel post or its edit
is still pending and a reply identifies the thread in its conversation ID.
An edit from that thread can join the open batch only when it matches the
buffered root. Other threads keep moving. Stored lane keys stay unchanged.

### Replay guards

The completion tombstone is the layering rule for replay guards
(`openclaw/plugin-sdk/persistent-dedupe`): a drained channel keeps a separate
replay guard only when the guard's identity or retention exceeds the queue's
— a logical message key that differs from the transport delivery id (Telegram
dedupes `chat_id:message_id` because debounce merges can re-surface a message
under a fresh `update_id`), or a longer window than the channel's tombstone
retention. If your guard key would equal the drain `event_id`, delete the
guard when adopting the drain and size `completedTtlMs`/`completedMaxEntries`
to cover the old guard window instead. Non-dedupe protections such as age
fences are unrelated to this rule. Stable outbound message IDs use the shared
outbound-echo registry from `openclaw/plugin-sdk/channel-outbound` instead of a
channel-local TTL cache.

Persistent replay guards await SQLite reads, comparisons, writes, and legacy-file
migration in the shared state worker. Competing records are compared again in the
write transaction. Forgetting a key clears its memory entry in the same queue as
its durable deletion. Memory-only clears are best effort: an in-flight read may
refill the cache afterward. Await commits and deletions before acknowledging
adoption or finishing cleanup. Error hooks retain their existing policy: a throwing
hook rejects the operation, while a nonthrowing hook permits the guard's memory
fallback. Worker failures never switch persistence to synchronous SQLite. Multi-key commits and
deletions settle every accepted write before returning an error, so rollback and
shutdown cannot race a still-running sibling mutation.

### Transport classes and retention

Classify a transport by the recovery guarantee at its receive boundary:

- **Ack-gated webhook or event delivery:** acknowledge or return success only
  after the durable append. An append failure must leave the delivery eligible
  for retry or fail the receive boundary. This class includes Slack, SMS, Zalo,
  Microsoft Teams, Google Chat, LINE, and Synology Chat.
- **Awaited polling or stream delivery:** advance the remote cursor or send the
  transport ack only after the append. When no explicit cursor exists, keep the
  receive callback serialized and awaited so an append failure cannot let the
  receive loop run ahead. Telegram polling, Signal, and Tlon use this class;
  Telegram webhook delivery follows the ack-gated rule above.
- **Non-replay sockets:** IRC, Mattermost, Twitch, and Zalo Personal cannot ask
  the platform to redeliver an accepted event. Their durable queue protects the
  process crash window and supports local restart recovery; completion
  tombstones are near-inert against platform replay.

If the same receiver also handles direct interactions such as Slack buttons or
shortcuts, call `monitor.dispatchDirect(() => dispatch(event))` before the
listener acknowledges the delivery. Each call owns independent Gateway work
until dispatch finishes, detached from the transport request that carried it:
an HTTP webhook connection closing after the acknowledgement does not abort
the dispatch. New calls are rejected during Gateway drain, after
the plugin owner quiesces, or after account stop; stop waits for accepted listeners.
Direct interactions are never
written to the ingress queue, so they cannot be replayed after process loss.

Use 30 days as the fleet tombstone-TTL convention, not as an SDK default. A
high-volume redelivery window normally uses a 20,000-entry completed cap;
lower-volume awaited and non-replay transports normally use 1,000-2,000.
Current exceptions include LINE's 4,096-entry caps, SMS's 24-hour completed
TTL, and Tlon's cap-only completed retention. Failed-row caps may also be lower
than completed caps. TTL and cap both prune rows, so effective retention ends
when the first bound is reached. Deviate only for a documented platform retry
horizon, preserved shipped replay-guard window, expected volume or disk budget,
or non-replay transport, and cover the retention contract with tests.

Queue-cap policy drops are intentional non-outcomes. The shared drain records
their reason for replay protection without calling a channel's dead-letter
notification hook or asking the sender to retry. Health and Doctor dead-letter
counts exclude these rows. `listFailed()` still includes them for inspection.
The failed-row cap applies separately to policy drops and actual failures, with
the same failed-row TTL for both. Telegram therefore retains at most 1,000 of
each, so a flood of policy drops cannot evict its actual dead letters.

### At-least-once side effects

Drain dispatch runs command side effects before the ingress row reaches its
completion tombstone. A process crash between those steps replays the row and
can execute the side effect again. This at-least-once crash window is the
default contract. For work that is not safe to repeat such as config writes, storage
clears, or visible acknowledgements outside the reply lane, use
`createIngressEffectOnce(...)` from
`openclaw/plugin-sdk/ingress-effect-once`. Give each call the stable ingress
`eventId` plus an effect name. Create one helper per ingress queue/account and
use a stable, unique `namespacePrefix` for that scope because transport event
IDs may be queue-local. The helper commits its durable claim only after the
effect succeeds; a thrown effect releases the claim so a drain retry can
execute it again, while concurrent callers wait for the active claim. Durable
state errors call `onDiskError` when provided and reject instead of falling
back to process memory.

Set the helper's `ttlMs` to at least the channel's ingress tombstone retention
plus the maximum delay between effect commit and row completion, including
bounded downtime and drain retries. The effect record's TTL starts at commit,
while tombstone retention starts later at completion; if pending-row lifetime
is unbounded, no finite TTL covers arbitrary downtime. After the tombstone can
no longer replay the row, older effect records are dead weight. Size
`stateMaxEntries` for every distinct event/effect key that can exist in that
retention window, accounting for the queue's completed-entry bound and the
maximum effects per event. A lower cap evicts the oldest record before its TTL
and allows that effect to execute again. Residual at-least-once windows remain
if the process dies or persistence fails after the effect succeeds but before
the claim commits, or if the record expires while its ingress row is still
pending.

### Dynamic policy publication

Gateway reply dispatch selects the current committed model-runtime config and
catalog for each new turn, including low-level `channel.reply.dispatchReplyFromConfig`
calls from a monitor that retained its startup config. Dispatch waits for an
in-progress model-runtime publication before admission. Channel transport and
access-policy freshness still belong to the account monitor; reply dispatch does
not replace durable ingress or its append-before-ack contract.
The legacy `usePublishedModelRuntime` argument remains accepted for SDK
compatibility but no longer controls Gateway model admission.

Use `reload.noopPrefixes` only for fields whose consumers read the committed
runtime config without replacing a channel resource. These writes still publish
the validated runtime snapshot; “noop” means no component restart. A `*` path
segment matches one nonempty config key, for example
`channels.example.accounts.*.allowFrom`. Deeper boundaries take precedence;
at the same depth, an exact path takes precedence over a wildcard.

Bind `createRuntimeConfigReader` when the account starts, and derive a coherent
policy snapshot at each new admission. Keep resolved-name caches with that
account owner and recheck the current revision after asynchronous resolution.
Do not retain startup-only allowlists in another message or interaction path.
For asynchronous `shouldSupersedePending` authorization, return a synchronous
guard that verifies the prepared policy is still current. The drain invokes this
guard immediately before cancelling pre-adoption work; boolean decisions remain
supported for predicates without asynchronous authority resolution.

Keep credentials, transport settings, and account lifecycle changes on the
restart path. Do not declare an entire `accounts` subtree dynamic merely to cover
its policy fields. Writes containing both dynamic policy and restart-required
settings retain the existing atomic reload and drain behavior.

### Account-scoped restart contract

Channel config changes restart the whole channel by default. A multi-account
channel may set `reload.accountScopedRestart: true` only when configuration
resolution reads channel-wide shared fields plus the selected account, never a
sibling account, and the Gateway can stop and start one `(channel, accountId)`
runtime without replacing sibling runtimes.

The scoped path applies only to changes under
`channels.<channel>.accounts.<non-default-id>.*`. Changes to shared channel
fields, `accounts.default`, removed or unresolvable accounts, and mixed changes
that can affect inheritance are promoted to a whole-channel restart. Plugins
that do not opt in always use the whole-channel path.

The Gateway retains the admitted account's `cfg`, resolved `account`, and owning
`stopAccount` hook through teardown, including failed-stop retries. Cleanup must
use that context even when the published config removes the account or a new
plugin registration replaces it.

Finish status updates inside `stopAccount` before its promise settles. The Gateway ignores
writes through a retained stop callback after that attempt finishes or times out.
Terminal startup status retires previous webhook handoffs even when the account
promise stays pending until abort; it does not revoke the current task's ability
to register ingress and explicitly report ready after recovery.

Account-count-dependent policy needs whole-channel reloads. For example, Telegram
changes how an empty account `groups` map inherits defaults between single- and
multi-account configurations. Synology Chat also validates inherited and duplicate
webhook paths across accounts. These plugins do not opt into account-only reloads.

For channels using the durable ingress drain, the account monitor's stop path
must first settle all accepted transport admissions, then dispose and await its
drain. Starting the account opens the same account-keyed queue, whose initial
drain recovers undispatched durable rows. Do not add a second reload-specific
replay pass; queue recovery is the standard restart path.

When replacing a known transport identity whose event IDs can overlap the previous
identity, await the core-provided queue's `purge()` before resetting its transport
cursor. The operation deletes all pending, claimed, completed, and failed rows
for that queue's channel and account in one transaction and returns the deleted
row count. Stop the account's producers and drain before calling it. Keep the
previous identity marker until the purge commits so an interrupted reset is
detected again on startup. Same-identity restarts and token rotations retain the
queue, as do legacy offsets without a known previous identity. `purge` is optional
on the structural queue type for compatibility with plugin-supplied queues; a
caller requiring an identity reset must fail rather than skip an unavailable purge.
Runtime-provided purge handles recheck plugin lifecycle authority at worker
admission and before commit, and reject after their plugin runtime is retired.
Account monitors pass their signal to `purge({ signal })` so cancellation before
the commit is authorized preserves the rows. An authorized commit still settles.
They must also check cancellation before resetting the cursor, retaining the old
identity if cancellation interrupts the reset.

Treat this flag as a capability claim, not a performance preference. Contract
tests should prove that adding and editing one named account leaves a sibling's
resolved config unchanged, stopping one account settles only that account's
monitor and drain, and a fresh monitor recovers that account's rows exactly
once. If any guarantee cannot be proved, omit the flag.
