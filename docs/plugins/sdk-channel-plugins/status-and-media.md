---
summary: "Channel runtime status signals plus media and payload shaping: lifecycle status, typing indicators, media source params, and native payload shaping"
read_when:
  - You publish channel account lifecycle status or typing indicators
  - You need account media limits, hosted media stores, or inbound media facts
  - You are shaping native cards, blocks, or grouped media payloads
title: "Channel status and media"
sidebarTitle: "Status and media"
---

Report channel status, apply media limits, and send native payloads. Part of the
[Building channel plugins](/plugins/sdk-channel-plugins) guide.

## Runtime lifecycle status

Report account state in `ChannelAccountSnapshot.lifecycle`. The older `healthState` still works and has
no removal date.

| When                                                                               | Publish                                                                                                                                          |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Connected                                                                          | `lastConnectedAt`, and clear `lastDisconnect`                                                                                                    |
| Reconnecting after a successful connection                                         | `connected: false`, `lifecycle: "recovering"`, and `lastDisconnect: { at }`. Keep the time of the first disconnect until the connection is back. |
| The operator must fix something, such as invalid credentials or disallowed intents | `lifecycle: "blocked"` or `terminalDisconnect`                                                                                                   |

A reconnecting channel has two minutes before it counts as unhealthy. During that time, readiness lists it
in `degraded` and `ready` stays `true` if other checks pass. Log failures and recovery. Do not use
`blocked` for errors that a restart can fix, and do not invent a disconnect time for an account that never
connected.

## Typing indicators

To show typing before a heartbeat, implement `heartbeat.sendTyping(...)`. OpenClaw calls it with the
delivery target before the model run starts and keeps it alive. Add `heartbeat.clearTyping(...)` when the
platform needs a stop signal.

<a id="media-source-params"></a>

## Media

### Limits

Get the account's limit with `resolveChannelMediaMaxBytes(...)` from `openclaw/plugin-sdk/account-helpers`.
Pass the merged account's `mediaMaxMb` through `resolveChannelLimitMb`; the agent default applies when it is
not set. Pass the result to your media loader, capped by the platform's own limit.

### Media parameters in the message tool

If you add message-tool parameters that carry media sources, list them in
`plugin.actions.describeMessageTool(...).mediaSourceParams`. OpenClaw uses the list for sandbox paths and
media access rules. Prefer a map per action, such as `{ "set-profile": ["avatarUrl", "avatarPath"] }`. Use
dotted paths for nested values, such as `channelData.example.previewUrl`.

### Outbound media access

Forward the host's `mediaAccess` unchanged. It includes the hosts blocked by
`tools.web.fetch.ssrfPolicy.blockedHostnames`. When you have config but no `mediaAccess`, such as in inbound
reply delivery, use `resolveOutboundMediaAccessForConfig(cfg)` from `openclaw/plugin-sdk/outbound-media`.
`resolveOutboundMediaAccess(params)` combines `mediaAccess` with older local-root and reader parameters.

### Temporary public URLs

If the platform must fetch media from a public URL, use `createHostedOutboundMediaStore(...)` from
`openclaw/plugin-sdk/outbound-media`. Your plugin handles the route and token authentication.

- `prepareUrl({ mediaAccess })` creates the URL.
- `resolveHostedOutboundMediaRequest(req, res, prefix)` returns `false` for unrelated requests, `true` when
  it rejected the request, or `{ url, id, token, method }` for you to authenticate. It accepts only `GET`
  and `HEAD`, with one `<prefix>_<24-character lowercase hex ID>` query parameter that holds the token.
- Check the token with `readMetadata(...)` before you call `read(...)`.
- When the store is full, `overflowPolicy: "evict-oldest"` (the default) removes the oldest item. Use
  `"reject-new"`, on both backing stores too, when a URL must stay valid until it expires.
- Use `validateBeforePersist` to inspect the bytes and throw to reject them. Treat the buffer as read-only.

### Inbound attachments and local files

Pass inbound attachments as [ordered media facts](/plugins/sdk-channel-inbound#media).

To authorize local media reads, use `getAgentScopedMediaLocalRoots(...)` or
`getAgentScopedMediaLocalRootsForSources(...)` from `openclaw/plugin-sdk/media-local-roots`. To send a file
generated in the active sandbox, pass its session workspace as the third argument, or as
`sessionWorkspaceDir`. Take that value from trusted host session context, never from the requested path.
`agent-media-payload` is deprecated.

## Native payload shaping

For native cards, blocks, or embeds in `message(action="send")`, implement `actions.prepareSendPayload(...)`
and put them under `payload.channelData.<channel>`. Use `actions.handleAction(...)` for sends only when a
payload cannot be serialized and retried.

Set `outbound.sendPayloadGroupsMedia: true` only when your sender groups several attachments itself.
Otherwise each attachment is sent separately. A grouped sender must check `signal` before each send.

Chat history reads the send receipt to tell which attachments arrived. By default, each part whose `kind` is
`media` or `voice` counts as one accepted file. If one message carries more than one file or you send text in
place of a file, list the files in `media` on that message's part. `index` is the file's 0-based position in
`payload.mediaUrls` (always `0` in `sendMedia`):

```ts
receipt.parts[0].media = [
  { index: 0, outcome: "sent" },
  { index: 2, outcome: "not_sent", code: "file-too-large" },
];
```

For `not_sent`, the optional `code` tells history which reason to show: `file-too-large`,
`unsupported-format`, or `delivery-failed` (the default). Leave out files whose result you don't know. If you
return only a message ID, OpenClaw doesn't assume that the files arrived.

If your plugin handles the message tool's `send` action itself, return the same receipt as `receipt` in the
tool result's `details`.

When you call `sendDurableMessageBatch(...)`, pass on `onPlatformSendDispatch`,
`assertDirectAdapterHandoff`, and `skipQueue` from the host's context:

1. Await `onPlatformSendDispatch` before each send.
2. Call `assertDirectAdapterHandoff` immediately before the platform request. If it throws, stop every
   remaining send.

`skipQueue: true` means the send is not retried after a restart. Do not expose these fields in the action
schema or serialize the callbacks.

<a id="progress-card-handoff"></a>

## Keep a progress card open

When a turn waits for subagents, background commands or media generation, the reply context can include
`info.adoptProgressDraft(draft)`. Use it to keep the visible progress card instead of sending a new message:

1. Flush the current draft, recheck `assertPlatformSendAuthorized`, and confirm the platform accepted the
   card.
2. Pass a draft with two synchronous methods: `push(item)` updates the card, and `retire()` deletes it.
   Add an optional `fail(text?)` for waits that end without a confirmed reply: stop updating the card and
   leave it visible. If `text` is given, replace the card's text with it. If not, keep the card's rows and
   make sure it no longer reads as active. Without `fail`, the card stays visible with a last failed row
   sent through `push`.
3. If the result is `true`, detach your stream without deleting the message. Otherwise deliver the reply
   normally.

After `retire()`, reject any edit that has not been sent yet.

Queued follow-ups do not receive `info.adoptProgressDraft`. For those, pass the reply option
`adoptQueuedFollowupProgressDraft(payload, adopt)`, make the same checks, and pass your draft to `adopt`.
Return `true` only when `adopt` accepted it; the waiting reply is then not sent.

`info.adoptProgressContinuation(receipt)` from 2026.9.8 is deprecated and OpenClaw never supplies it.

## Post-delivery pins

`outbound.pinDeliveredMessage` receives an optional `assertDirectAdapterHandoff`. See
[Delivery pin](/plugins/message-presentation#delivery-pin) for how to use it and for the pin options.
