---
summary: "Session conversation grammar, conversation route ownership, and account-scoped conversation binding support for channel plugins"
read_when:
  - Your platform stores extra scope inside conversation ids
  - You need to own conversation route resolution for your channel
  - You are gating current-conversation bindings per account
title: "Channel sessions and bindings"
sidebarTitle: "Sessions and bindings"
---

Map provider conversation ids onto OpenClaw sessions, and own the route and
binding rules that go with them. Part of the [Building channel
plugins](/plugins/sdk-channel-plugins) guide.

## Session conversation grammar

If your platform stores extra scope inside conversation ids, keep that parsing
in the plugin with `messaging.resolveSessionConversation(...)`. That is the
primary hook for mapping `rawId` to the base conversation id, optional
thread id, explicit `baseConversationId`, and any
`parentConversationCandidates`. When you return `parentConversationCandidates`,
order them from the narrowest parent to the broadest/base conversation.

`messaging.resolveParentConversationCandidates(...)` is a deprecated
compatibility fallback for plugins that only need parent fallbacks on top of
the generic/raw id. If both hooks exist, core uses
`resolveSessionConversation(...).parentConversationCandidates` first and only
falls back to `resolveParentConversationCandidates(...)` when the primary
hook omits them.

Bundled plugins that need the same parsing before the channel registry boots
can expose a top-level `session-key-api.ts` file with a matching
`resolveSessionConversation(...)` export (see the Feishu and Telegram
plugins). Core uses that bootstrap-safe surface only when the runtime plugin
registry is not available yet.

Use `openclaw/plugin-sdk/channel-route` when plugin code needs to normalize
route-like fields, compare a child thread with its parent route, or build a
stable dedupe key from `{ channel, to, accountId, threadId }`. The helper
normalizes numeric thread ids the same way core does, so prefer it over ad hoc
`String(threadId)` comparisons. Plugins with provider-specific target grammar
should expose `messaging.resolveOutboundSessionRoute(...)` so core gets
provider-native session and thread identity without parser shims.

Owner-derived heartbeat routes pass `deliveryPurpose: "heartbeat-owner"` to this
resolver. Plugins can use it to resolve missing operator delivery context without
relaxing destination requirements for other outbound callers.

## Private thread titles

When bot accounts share a session, pass `threadTitleFor` with `channel`, `accountId`,
`peerId` and `threadId` to `getSessionEntryAsync`. Use the native chat ID from
`route.peer.id` for `peerId`. A delivery target such as `telegram:456:topic:77`
already includes the thread. Its peer is `456` and its thread is `77`.

If the saved title belongs to a different conversation or its owner is unknown,
the result omits the topic name, its source and any matching display name.
Changing the delivery account does not transfer ownership of a saved title.
A separate local label stays available. To change only the label, pass
`patch: { label: "Planning" }` to `applySessionEntryPatch`. Saving a full copy
also writes its `delivery`. If the active account changed after the read,
replaying that delivery selects the earlier account and its saved title.

Patch `topicName` to override a topic title locally. Set it to `undefined` to
remove the override. Telegram keeps its own title, which can reappear on the
next message to the same bot. If the patch also switches `delivery`, the change
applies to the selected account even when both accounts have the same title.
Changing `sessionId` or `lifecycleRevision` keeps each account's title. If you omit
`delivery`, a partial patch uses the current account. A full replacement leaves
a new title unassigned.

A private title is explicit unless you supply a different `topicNameSource`.
This keeps a chosen name such as `New Thread` safe from automatic naming.
A source-only patch updates the selected title. If that topic has no title,
OpenClaw discards the source so the next message can still supply a name.

You can edit a copy of a returned entry. For example,
`upsertSessionEntry({ ...scope, entry: { ...entry, topicName: "Forecast" } })`
renames the topic. Use `topicName: undefined` to clear it. Saving a copy
without changing its title preserves any newer title or clear.

Leave the read metadata (`topicNameRoute` and `topicNameSnapshot`) alone.
If you read another account's title with `threadTitleFor`, select that
destination in `delivery` before editing. Use `recordSessionMetaFromInbound`
with the conversation owner for native title updates.

## Conversation route ownership

Implement `messaging.prepareConversationRouteOwnersAsync(...)` when generic route
matching cannot reproduce the channel's configured and runtime binding rules.
Preparation receives an array of current config, account, and recorded
conversation identities, including a delivery `target` when it differs from the
routing peer. Await `inspectBindings(refs)` to prepare binding facts in workers,
then return one synchronous resolver per input. Invoke the returned binding reader
inside each resolver so committed changes invalidate ownership before an effect.
Use the same precedence and provider identity grammar as inbound routing.

Resolvers are read-only. Do not refresh binding liveness, perform network
requests, or infer missing provider facts. Return:

- `{ kind: "agent", agentId }` for an agent-owned route.
- `{ kind: "plugin", pluginId, fallbackAgentId }` for a plugin-owned runtime
  binding. `fallbackAgentId` is the route used when that plugin has no active
  inbound claim handler.
- `{ kind: "unavailable" }` when authoritative owner state is temporarily
  unavailable and the caller should retry.
- `null` when the supplied identity is invalid or cannot be authorized, including
  an account that has been removed or disabled. Retained conversation history
  for that account must not make active-account listings fail.
- `undefined` to delegate to core's generic owner resolution.

Keep temporary unavailability distinct from `null`: an adapter restart is not
proof that a previously bound conversation is unowned.
Use `inspectConversationBindingAsync(...)` and its `ConversationBindingInspection`
result from `openclaw/plugin-sdk/conversation-binding-inspection-runtime` for this
available/unavailable distinction outside route preparation. This public inspection
helper is read-only and does not refresh binding liveness. The synchronous
`inspectConversationBinding` and `resolveConversationRouteOwner` APIs remain
deprecated compatibility while plugins migrate to async preparation. The
unreleased synchronous `prepareConversationRouteOwners` hook has been removed; see
[binding migration](/plugins/sdk-migration/how-to-migrate#await-plugin-state-and-conversation-bindings).

For scheduled Telegram posts, `messaging.captureBoundConversationPermissions`
records the binding owner's decisions at run admission. At send time,
`messaging.prepareOutboundConversationPermissionKeys` pins the native
destination and returns its lookup keys from most specific to least specific.
The first recorded decision applies. A missing grant leaves that destination
unavailable on the other agent’s bot.

## Account-scoped conversation binding support

Set `conversationBindings.supportsCurrentConversationBinding` when the channel
supports generic current-conversation bindings. `createChatChannelPlugin(...)`
sets this static capability to `true` by default. Channels whose monitor owns a custom binding
adapter must also set `bindingStore: "adapter"`; core then blocks binding operations while
that adapter is unavailable instead of reading or writing generic binding rows.
Older `createManager`-only plugins retain the same adapter-owned behavior.

If support differs by configured account, also implement
`conversationBindings.isCurrentConversationBindingSupported({ accountId })`.
Core evaluates this synchronous hook only after the static capability is
enabled. Returning `false` makes generic current-conversation capability,
bind, lookup, list, touch, and unbind operations unavailable for that account.
Omitting the hook applies the static capability to every account.

Resolve the answer from already-loaded account config or runtime state. This
hook gates only generic current-conversation bindings; it does not replace
configured binding rules or plugin-owned session routing. Contract tests
should cover at least one supported and one unsupported account through the
`ChannelPlugin["conversationBindings"]` contract exported by
`openclaw/plugin-sdk/channel-core`.

Binding ids are local to a channel and account. `SessionBindingService.touchAsync(bindingId, at?, scope?)`
and `unbind({ bindingId, reason, scope })` accept an optional `{ channel, accountId }`
scope to select that owner. For an individual mutation, pass the existing binding's
`conversation` as the scope. For example, to detach a resolved binding:

```ts
await getSessionBindingService().unbind({
  bindingId: binding.bindingId,
  scope: binding.conversation,
  reason: "manual",
});
```

Import `getSessionBindingService` from `openclaw/plugin-sdk/session-binding-runtime`.
For activity updates, await `service.touchAsync(binding.bindingId, at, binding.conversation)`.
Omit scope only for intentional global cleanup or an existing legacy cross-channel
operation. Scope does not change binding ids or require a new adapter method.

Refreshing the same target session and target kind preserves omitted runtime
metadata. Replacing either starts fresh target metadata, so a new session cannot
inherit the previous plugin owner, agent, or label. Keep conversation transport
details and explicit lifecycle settings separate from target metadata.

Use `resolveThreadBindingLifecycle(...)` from
`openclaw/plugin-sdk/thread-bindings-session-runtime` for standard idle and
maximum-age expiration. Plugins with a different legacy timestamp contract can
pass prepared `inactivityExpiresAt` and `maxAgeExpiresAt` values to
`resolveThreadBindingExpiry(...)` on the same subpath. It selects the earlier
deadline and its reason, preferring idle expiration on ties; omitted deadlines
are disabled. The plugin still owns timestamp validation and duration defaults.

On the same subpath, `projectThreadBindingRecord(...)` projects prepared
conversation identity and expiry, with an explicit metadata merge callback.
`createAccountScopedBindingAdapter(...)` shares list, resolve, touch, and unbind
dispatch for account-prefixed binding IDs. The plugin's manager still owns
storage, mutation admission and settlement, child creation, and shutdown.
Platforms with different identity grammars, such as Matrix parent-room keys,
can use the projection without the account-prefixed adapter.

Preserve opaque plugin ownership metadata when projecting binding records.
Plugin-owned targets do not require an OpenClaw agent id; use
`isPluginOwnedSessionBindingRecord(...)` from
`openclaw/plugin-sdk/conversation-binding-runtime` to distinguish them from
agent-owned targets before resolving an agent.

For agent-owned targets with an unscoped session key such as `global`, preserve
`metadata.agentId` so routing keeps the binding's owner. An agent-scoped target
key remains authoritative over conflicting metadata.

## Native conversation forks

Implement the optional conversationBindings.prepareFork(params) capability
when your platform can create an independently routed sibling of an existing
thread. Core owns command authorization, source-session selection, the ordinary
session copy, history cut, visible three-message recap, and literal outbound
delivery. Reuse the session fork service; do not create a second transcript-copy
engine or treat the child as an ACP session or subagent.

The plugin qualifies the native source before the copy. Use `params.channelContext`
for channel-owned facts when a reply ID alone does not establish a thread.
Return a `create(targetSessionKey)` operation. Create the sibling in the same parent
audience, bind its observed identity to that ordinary session through the
existing binding service, and return the committed binding. The optional
url is a continuation link, not an invitation; notice explains an explicit
audience restriction. formatRecap may encode provider-native literal text and
disable mentions/unfurls; it must not select different history or add media.

Carry the receiving account and endpoint through preparation. If a recap
depends on that identity, return `bindRecapDelivery(payload)` from `prepareFork`.
It runs after reply hooks, before the queue accepts the final payload. Return
the channel data to persist. Preserve presentation changes and restore the
routing fields from the original request. A cancelled reply never reaches
this step.

During recovery, `message.durableFinal.admitDeferredDelivery` can check
`threadId`, `queued.sessionKey`, and `queued.entries` before the first send.
Each accepted entry includes its `payload`, `replyHookChanged`, and
`messageHookChanged`. `queued.deliveryBindingsApplied` means the live producer
applied any delivery bindings after hooks. Verify the resulting destination
before sending. `queued.hasRequester` indicates a recorded sender or a
requester account matching the destination account. For a single plain text
reply, `queued.plainTextRetry` reports whether the producer requested retries
after an ambiguous send. It is undefined for other payloads. If recovery is
unsafe, return `permanent_rejection` and explain how to check the destination.

Retain the supplied `assertCurrent` and call it after awaited preparation and
immediately before native creation and binding publication. Respect cancellation
and provider-owned account/access checks. Core closes this command capability
when the invocation settles; do not retain it as a background service handle.
Return the prepared channel-owned assertCurrent callback as well, so recap
delivery rechecks live account and installation authority after creation.
Unsupported top-level chats, missing rights, or unqualified source identities
return { ok: false, reason } without copying a session. Never fall back from
a private source to a public destination. If native creation succeeded but
binding failed, retain and report the observed native identity; do not blindly
create a second destination or delete the copied session.
