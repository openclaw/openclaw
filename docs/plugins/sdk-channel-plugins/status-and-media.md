---
summary: "Channel runtime status signals plus media and payload shaping: lifecycle status, typing indicators, media source params, and native payload shaping"
read_when:
  - You publish channel account lifecycle status or typing indicators
  - You need account media limits, hosted media stores, or inbound media facts
  - You are shaping native cards, blocks, or grouped media payloads
title: "Channel status and media"
sidebarTitle: "Status and media"
---

Publish channel runtime status, resolve media limits, and shape native
payloads. Part of the [Building channel
plugins](/plugins/sdk-channel-plugins) guide.

## Runtime lifecycle status

For channel-authored runtime state, `ChannelAccountSnapshot.lifecycle` is the
successor to `healthState`. Existing plugins may keep publishing `healthState`
during adoption, and core-derived policy writes remain supported. There is no
removal date; removal waits for external channel-plugin adoption.

For a transport reconnect after a successful connection, publish
`connected: false`, `lifecycle: "recovering"`, and `lastDisconnect: { at }`.
Record `at` at the first disconnect of that outage, retain it across failed
retries, and clear `lastDisconnect` when READY/resume succeeds. Do not manufacture
a disconnect timestamp for an account that has never connected. Publish
`lastConnectedAt` on successful connection and preserve terminal/blocked failures.
The shared health policy allows two minutes of reconnect grace and projects
`healthState: "reconnect-grace"` into status; detailed Gateway readiness reports
the affected channel in `degraded` while keeping `ready: true` if its other checks
pass. Active work does not extend an explicitly recovering transport's window.
Log transport failures and recovery so a ready response cannot hide an outage.
Transport reconnects belong to the transport owner; a lifecycle failure settles
that run so the Gateway can apply its existing restart policy. Reserve
`terminalDisconnect` and `lifecycle: "blocked"` for failures requiring operator
repair, such as invalid credentials or disallowed intents, not restartable
protocol errors or exhaustion of one transport's reconnect attempts.

## Typing indicators

If your channel supports typing indicators outside inbound replies, expose
`heartbeat.sendTyping(...)` on the channel plugin. Core calls it with the
resolved heartbeat delivery target before the heartbeat model run starts and
uses the shared typing keepalive/cleanup lifecycle. Add
`heartbeat.clearTyping(...)` when the platform needs an explicit stop signal.

## Media source params

Declare the channel's default transfer caps as data on the plugin:
`capabilities.mediaMaxMb: { inbound, outbound }` (MB per download and per
upload). Use a documented platform limit for that direction where one exists;
otherwise keep a safety default and say so. When the cap depends on the account, for example a self-hosted
server, also declare `capabilities.resolveMediaMaxMb({ cfg, accountId })`,
which replaces the static value for that account.
Resolve the cap at each download or send with
`resolveChannelMediaLimit({ cfg, channel, accountId, direction })` from
`openclaw/plugin-sdk/media-store`. It reads the current runtime config, so a
changed `mediaMaxMb` applies to the next transfer without a channel restart.
Order: account `mediaMaxMb`, channel `mediaMaxMb`, `agents.defaults.mediaMaxMb`,
the channel's default cap, then the core default. Use
`formatChannelMediaLimitExceeded(limit)` for the over-limit reason. Add
`...channelMediaLimitReloadPrefixes(channelId)` from
`openclaw/plugin-sdk/account-helpers` to `reload.noopPrefixes`, so those
`mediaMaxMb` keys do not restart the channel.

`resolveChannelMediaMaxBytes(...)` (`account-helpers`, `media-runtime`) and
`createScopedChannelMediaMaxBytesResolver(...)` remain for existing external
plugins and are deprecated.

If your channel adds message-tool params that carry media sources, expose
those param names through `plugin.actions.describeMessageTool(...).mediaSourceParams`.
Core uses that explicit list for sandbox path normalization and outbound
media-access policy, so plugins do not need shared-core special cases for
provider-specific avatar, attachment, or cover-image params.

Prefer an action-keyed map such as `{ "set-profile": ["avatarUrl", "avatarPath"] }`
so unrelated actions do not inherit another action's media args. A flat array
still works for params intentionally shared across every exposed action.
Use dotted paths for nested sources, such as `channelData.example.previewUrl`.
Nested sources are auxiliary media: they do not replace the primary attachment
or inline buffer, and caller-owned files are staged before Gateway dispatch.

Channels that must expose a temporary public URL for a platform-side media
fetch can use `createHostedOutboundMediaStore(...)` from
`openclaw/plugin-sdk/outbound-media` with plugin state stores. Keep platform
route binding and token authentication in the channel plugin. For namespaced
capability query parameters, `resolveHostedOutboundMediaRequest(req, res, prefix)`
returns `false` for unrelated requests, `true` after rejecting ambiguous tokens
or unsupported methods, or `{ url, id, token, method }` for the plugin to authenticate.
It accepts only `GET` and `HEAD` with one `<prefix>_<24-character lowercase hex ID>`
parameter. `resolveOutboundMediaAccess(params)` combines current `mediaAccess`
with legacy local-root and reader parameters before loading.

Host `mediaAccess` also carries the operator's
`tools.web.fetch.ssrfPolicy.blockedHostnames` as `blockedHostnames`, and the
shared outbound loaders deny those hosts on remote downloads. Forward the host
`mediaAccess` unchanged. On plugin-owned send paths that hold config but no
host `mediaAccess`, such as inbound reply delivery, pass
`resolveOutboundMediaAccessForConfig(cfg)` from `openclaw/plugin-sdk/outbound-media`.

`prepareUrl({ mediaAccess })` forwards host-authorized local media access to
the shared outbound loader. Hosted media capacity defaults to
`overflowPolicy: "evict-oldest"` for compatibility. Use `"reject-new"` when
issued URLs must remain valid until expiry, and configure both backing keyed
stores with `"reject-new"` so independent writers cannot evict live rows.
Use `validateBeforePersist` to inspect the guarded loader's exact bytes and
metadata when a transport must reject a payload class. Treat its buffer as
read-only and throw to reject before capability creation or any store write.
Authenticate bearer requests with `readMetadata(...)` before calling `read(...)`
so invalid tokens and `HEAD` requests do not hydrate stored media chunks.

Inbound attachments use ordered facts, not parallel `Media*` fields. Normalize
channel records with `toInboundMediaFacts(...)` from
`openclaw/plugin-sdk/channel-inbound` and pass them as `media` when building the
inbound context. When a plugin must authorize local media reads, import
`getAgentScopedMediaLocalRoots(...)` or
`getAgentScopedMediaLocalRootsForSources(...)` from the focused
`openclaw/plugin-sdk/media-local-roots` subpath. Agent-scoped roots do not grant
the shared sandbox parent. To send a file generated in the active sandbox, pass
its authoritative session workspace as the third argument to
`getAgentScopedMediaLocalRoots(...)` or as `sessionWorkspaceDir` to the sources
helper. Obtain that value from trusted host session context; never derive it
from the requested media path. Without that context, workspace-only policy
intentionally rejects sandbox paths. The old
`agent-media-payload` builder/root facade is deprecated compatibility.

## Native payload shaping

Set `outbound.sendPayloadGroupsMedia: true` only when the payload sender owns
multi-attachment grouping. Core then preserves a multi-media list for that
sender when its durable payload and reconciliation capabilities permit it.
Without this explicit opt-in, ordinary attachments keep per-item delivery.

Grouped senders must check the outbound context's `signal` before each physical
send and after awaited preparation, and retain the platform-dispatch and
current-owner callbacks at each send boundary. Declaring general payload
support alone does not opt a plugin into this responsibility.

If your channel needs provider-specific shaping for `message(action="send")`,
prefer `actions.prepareSendPayload(...)`. Put native cards, blocks, embeds, or
other durable data under `payload.channelData.<channel>` and let core send
through the outbound/message adapter. Use `actions.handleAction(...)` for send
only as a compatibility fallback for payloads that cannot be serialized and
retried.

For send actions, preserve the trusted context's `onPlatformSendDispatch`,
`assertDirectAdapterHandoff`, and `skipQueue` when calling
`sendDurableMessageBatch(...)`. These fields come from the host, not action
arguments. Await the dispatch callback before each physical send, then call
the synchronous assertion after preparation or throttling waits and immediately
before platform I/O. A closed owner must stop every remaining send.

`skipQueue: true` keeps sends tied to a live run out of replayable recovery.
The separate `deliveryRetryOwner` field controls who handles failed delivery;
it does not extend the run's authority. Operator sends retain normal durable
queueing. Do not serialize either authority callback or expose these fields in
the model-facing action schema.

## Progress card handoff

A waiting reply can carry the optional host-owned
`info.adoptProgressDraft(draft)` capability in its reply-dispatch context. An
editable-progress adapter uses it to keep an already visible card live while the
children or detached media generation runs the turn waits on run, not to send a
replacement card or credit final-answer delivery.

Drain and flush the existing draft, recheck `assertPlatformSendAuthorized`, and
confirm the platform accepted the card. Staged content or an ambiguous send does
not count. Then pass a draft with two synchronous methods: `push(item)` renders a
prepared progress item on the same card, and `retire()` deletes it. Only a `true`
result transfers custody: detach the old stream without deleting its message. If
the capability is absent or declines, keep ordinary reply delivery, including any
media or controls alongside the waiting text.

The adapter keeps rendering, throttling, and deletion. `retire()` revokes the card
at once: reject any edit still waiting for platform admission before network I/O.
Never serialize the capability, expose it in action arguments, or reuse the old
turn's callbacks.

A queued follow-up's final is routed without the reply dispatcher, so it never
reaches `info.adoptProgressDraft`. To keep the card for a yielding request that
ran as a queued follow-up, pass the optional reply option
`adoptQueuedFollowupProgressDraft(payload, adopt)`. Core calls it before routing a
queued final that carries a progress continuation, once the route is the origin
and no source policy suppresses the reply. Apply the same checks as for
`info.adoptProgressDraft` and pass `adopt` your draft. Return `true` only when
`adopt` accepted it; core then does not send the waiting reply. Return `false` to
keep ordinary delivery.

The receipt-based `info.adoptProgressContinuation(receipt)` from 2026.9.8 stays
source-compatible but deprecated. The host no longer offers it, so adapters that
check for it keep ordinary waiting-reply delivery.

## Post-delivery pins

`outbound.pinDeliveredMessage` receives the same optional
`assertDirectAdapterHandoff` callback as the message send. The field carries the
existing delivery owner's authority into the follow-up pin operation; accepting
the message does not authorize later pin requests after that owner closes.
Preserve the callback through asynchronous preparation and check it immediately
before each provider request, including retries. Telegram forwards it to the
existing `assertPlatformSendAuthorized` transport option, which checks after
the account throttle releases each request.

Use the synchronous assertion for this check. `onPlatformSendDispatch` also
records dispatch timing and is not a substitute for an authority assertion.
Once a pin request has been submitted, preserve its accepted result instead of
checking authority again after the response. Optional pin failure keeps the
delivery successful; required pin failure retains the sent message and receipt
in a `partial_failed` result from `sendDurableMessageBatch`.

The new pin-context field is optional so existing callers and plugin signatures
remain source-compatible. Callers without it retain their existing behavior;
do not expose it in configuration, action schemas, or stored payloads. See
[message presentation and delivery](/plugins/message-presentation) for pin options.
