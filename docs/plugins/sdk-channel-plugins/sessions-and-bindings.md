---
summary: "Map conversation ids to sessions, resolve route owners, and support conversation bindings and forks in channel plugins"
read_when:
  - Your platform stores extra scope inside conversation ids
  - You need to own conversation route resolution for your channel
  - You are gating current-conversation bindings per account
title: "Channel sessions and bindings"
sidebarTitle: "Sessions and bindings"
---

Map your platform's conversation ids to OpenClaw sessions, and handle routes and bindings. Part
of the [Building channel plugins](/plugins/sdk-channel-plugins) guide.

Several imports on this page are **Private-local**: only bundled and official plugins can use them. Check
[Plugin SDK subpaths](/plugins/sdk-subpaths) before you import one.

## Session conversation grammar

If your conversation ids carry extra scope, parse them in
`messaging.resolveSessionConversation(...)`. It maps `rawId` to the base conversation id, an
optional thread id, `baseConversationId`, and `parentConversationCandidates`, ordered from the
narrowest parent to the broadest. `messaging.resolveParentConversationCandidates(...)` is
deprecated and used only when the first hook returns no candidates.

Use `openclaw/plugin-sdk/channel-route` to normalize routes, compare a thread with its parent, or
build a stable key from `{ channel, to, accountId, threadId }`. It handles numeric thread ids, so
do not compare `String(threadId)` yourself.

If your platform has its own target format, implement `messaging.resolveOutboundSessionRoute(...)`.
Heartbeats to the owner pass `deliveryPurpose: "heartbeat-owner"`, so you can fill in a missing
delivery context for them only.

<a id="conversation-route-ownership"></a>

## Resolve who owns a conversation

Implement `messaging.prepareConversationRouteOwnersAsync(...)` when OpenClaw's generic route
matching cannot reproduce your binding rules. It receives an array of config, account, and
conversation identities. Await `inspectBindings(refs)`, then return one synchronous resolver per
input that calls the returned reader. Use the same order of rules as inbound routing. Do not make
network requests or guess missing facts in a resolver.

| Return                                          | Meaning                                                                                             |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `{ kind: "agent", agentId }`                    | An agent owns the route.                                                                            |
| `{ kind: "plugin", pluginId, fallbackAgentId }` | A plugin owns it. `fallbackAgentId` is used when that plugin has no active inbound claim handler.   |
| `{ kind: "unavailable" }`                       | You cannot tell right now, for example during an adapter restart. The caller should retry.          |
| `null`                                          | The identity is invalid or not authorized, for example because the account was removed or disabled. |
| `undefined`                                     | Use OpenClaw's generic resolution.                                                                  |

Outside route preparation, use `inspectConversationBindingAsync(...)` from
`openclaw/plugin-sdk/conversation-binding-inspection-runtime`. The synchronous
`inspectConversationBinding` and `resolveConversationRouteOwner` are deprecated; see
[binding migration](/plugins/sdk-migration/how-to-migrate#await-plugin-state-and-conversation-bindings).

## Account-scoped conversation binding support

Set `conversationBindings.supportsCurrentConversationBinding` when a user can bind the current
conversation. `createChatChannelPlugin(...)` sets it to `true` by default. If your channel has its
own binding adapter, also set `bindingStore: "adapter"`; binding commands are then unavailable
while the adapter is.

If only some accounts support it, implement
`conversationBindings.isCurrentConversationBindingSupported({ accountId })`. It is synchronous, so
use config or state that is already loaded. It does not affect configured binding rules or
plugin-owned routing.

Binding ids are local to a channel and account. Pass the binding's `conversation` as the scope when
you change one:

```ts
await getSessionBindingService().unbind({
  bindingId: binding.bindingId,
  scope: binding.conversation,
  reason: "manual",
});
```

Import `getSessionBindingService` from `openclaw/plugin-sdk/session-binding-runtime`. To record
activity, await `service.touchAsync(binding.bindingId, at, binding.conversation)`. Omit the scope
only for intentional global cleanup.

Helpers from `openclaw/plugin-sdk/thread-bindings-session-runtime`:

| Helper                                   | Use                                                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `resolveThreadBindingLifecycle(...)`     | Standard idle and maximum-age expiry.                                                                                    |
| `resolveThreadBindingExpiry(...)`        | Your own `inactivityExpiresAt` and `maxAgeExpiresAt`. The earlier one wins; an omitted one is disabled.                  |
| `projectThreadBindingRecord(...)`        | Builds a binding record from a prepared conversation and expiry.                                                         |
| `createAccountScopedBindingAdapter(...)` | List, resolve, touch, and unbind for binding IDs with an account prefix. Your plugin still handles storage and shutdown. |

When you build a binding record:

- Keep the plugin's own metadata. A plugin-owned target has no agent id; detect it with
  `isPluginOwnedSessionBindingRecord(...)` from `openclaw/plugin-sdk/conversation-binding-runtime`.
- Apply `lifetime.idleTimeoutMs` and `lifetime.maxAgeMs` in `bind`; `0` turns that limit off. Report
  the current values in `metadata`. The built-in store only supports `0`; it expires by `ttlMs`.
- Declare `capabilities.durable` only when bindings survive a Gateway restart and never expire with
  both limits at `0`. `/private` relies on it.
- In `bind` and `unbind`, call `input.assertCurrent` right before saving. If it throws, save nothing.
- When `requireDurable` is true, try to save even after an earlier failure, and reject a `bind` or
  `unbind` you can't save. Don't keep it in memory. Without `capabilities.durable`, OpenClaw rejects
  the call before it reaches your adapter.
- Keep `metadata.agentId` for agent-owned targets with an unscoped session key such as `global`.

## Native conversation forks

Implement the optional `conversationBindings.prepareFork(params)` when your platform can create a
separate conversation next to an existing thread. Core authorizes the command, copies the session,
and sends a short recap. Do not copy the transcript yourself.

1. Check the source conversation before the copy. For an unsupported chat, missing rights, or an
   unknown source, return `{ ok: false, reason }`.
2. Otherwise return a `create(targetSessionKey)` operation. It creates the new conversation for the
   same audience, binds it to that session, and returns `{ binding, url?, notice? }`.
3. Call the supplied `assertCurrent` immediately before you create the conversation and before you
   publish the binding. Honor cancellation.
4. Next to `create`, you can return `formatRecap` and your own `assertCurrent`, so the recap can check
   access again.

| Optional field | Meaning                                                                                               |
| -------------- | ----------------------------------------------------------------------------------------------------- |
| `url`          | A link to continue the conversation. It is not an invitation.                                         |
| `notice`       | Explains an audience restriction.                                                                     |
| `formatRecap`  | Encodes the recap as literal text, without mentions or link previews. It must not change the content. |

<Warning>
Never fall back from a private source to a public destination. If the conversation was created but
binding failed, report the one you created. Do not create a second one or delete the copied session.
</Warning>
