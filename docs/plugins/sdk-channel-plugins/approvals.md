---
summary: "Approval capabilities for channel plugins: approval auth, payload lifecycle and setup guidance, native approval delivery, and the narrower approval runtime subpaths"
read_when:
  - Your channel exposes native exec or plugin approvals
  - You need approval auth, setup guidance, or reaction-based decisions
  - You want the narrow approval runtime subpaths instead of the barrel
title: "Channel approvals"
sidebarTitle: "Approvals"
---

How to add native approval prompts to a channel, and control who can answer them. Part of
the [Building channel plugins](/plugins/sdk-channel-plugins) guide.

## Approvals and channel capabilities

Most channel plugins need no approval code. Core provides same-chat `/approve`, shared
approval buttons, and fallback delivery.

To customize approvals, put everything on one `approvalCapability` object.
`ChannelPlugin.approvals` was removed, and `plugin.auth` covers login and logout only.

| Field                                            | Use it only when                                                                                           |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `delivery`                                       | The channel has native approval routing or must suppress the fallback.                                     |
| `render`                                         | The shared approval payloads do not work for the channel.                                                  |
| `delivery.shouldBlockForwardingFallback`         | Generic forwarding cannot enforce the selected reviewer list. Applies even with no native handler running. |
| `delivery.shouldSuppressForwardingFallbackAsync` | A running native handler already delivers the prompt.                                                      |

Both `delivery` checks receive the approval request. A final notice can arrive with
`createdAtMs` and `expiresAtMs` set to zero, so base policy checks on the nested request
payload.

### Approval auth

| Hook                                          | Purpose                                                                                                                                                                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorizeActorActionAsync`                   | Decides whether a person may answer. It receives the request and the authenticated `conversationId`, so you can treat groups and direct messages differently.                                                                                                 |
| `getActionAvailabilityState`                  | Whether same-chat `/approve` is available. Keep configured approvers available even when native delivery is off.                                                                                                                                              |
| `getExecInitiatingSurfaceStateAsync`          | Whether native exec approvals are `enabled` or `disabled` for the channel, when that differs from same-chat auth. `createApproverRestrictedNativeApprovalCapabilityAsync(...)` fills this in for the common case.                                             |
| `supportsScopedPluginApprovalApprovers: true` | Set only when cards, forwarded prompts, and final decisions all enforce the configured [reviewer list](/plugins/plugin-permission-requests#route-approval-prompts). Without it, OpenClaw refuses plugin approvals on the channel when a reviewer list exists. |
| `resolveReviewerSenderId`                     | Turns `{ cfg, accountId, senderId, spaceId }` into a space-qualified reviewer ID for plugin `/approve`. Take the space from authenticated channel data. Return `undefined` when unknown; a raw ID cannot satisfy a space-qualified list.                      |

Two helpers cover special cases:

- To limit same-chat `/approve` to owner-like DM identities from existing config, use
  `createResolvedApproverActionAuthAdapter` from `openclaw/plugin-sdk/approval-runtime`.
- If your auth intentionally allows only the same-chat fallback, return
  `markImplicitSameChatApprovalAuthorization({ authorized: true })` from
  `openclaw/plugin-sdk/approval-auth-runtime`. Otherwise core treats the person as an explicit
  approver. In a native callback, check `isImplicitSameChatApprovalAuthorization(...)` and
  apply normal authorization before you resolve.

### Payload lifecycle and setup guidance

- To hide duplicate prompts or send typing indicators, use
  `outbound.shouldSuppressLocalPayloadPrompt` or `outbound.beforeDeliverPayload`.
- `approvalCapability.describeExecApprovalSetup` returns the config keys that turn on native
  exec approvals. It receives `{ channel, channelLabel, accountId }`. For named accounts, show
  account paths such as `channels.<channel>.accounts.<id>.execApprovals.*`.
- `approvalCapability.describePluginApprovalSetup` does the same for plugin approvals that had
  no route or timed out. Pass the same helper only when both use the same setup.

### Native approval delivery

Your channel supplies target normalization, transport, and presentation. Core handles
filtering, routing, duplicates, expiry, and "answered elsewhere" notices.

| Helper                                                  | Subpath                                                |
| ------------------------------------------------------- | ------------------------------------------------------ |
| `createChannelExecApprovalProfileAsync`                 | `openclaw/plugin-sdk/approval-client-runtime`          |
| `createChannelNativeOriginTargetResolverAsync`          | `openclaw/plugin-sdk/approval-native-runtime`          |
| `createChannelApproverDmTargetResolverAsync`            | `openclaw/plugin-sdk/approval-native-runtime`          |
| `createApproverRestrictedNativeApprovalCapabilityAsync` | `openclaw/plugin-sdk/approval-delivery-runtime`        |
| `createChannelApprovalNativeRuntimeAdapterAsync`        | `openclaw/plugin-sdk/approval-handler-runtime`         |
| `createLazyChannelApprovalNativeRuntimeAdapterAsync`    | `openclaw/plugin-sdk/approval-handler-adapter-runtime` |

The capability factory returns its object synchronously; its `*Async` and `nativeAsync`
callbacks are awaited. To migrate from the synchronous form, see the
[async SDK migration guide](/plugins/sdk-migration/sqlite-async).

Map approvers to DM targets with the channel's
[`messaging.resolveDirectTarget`](/plugins/sdk-channel-outbound#direct-message-targets)
inside `mapApprover`.

A pending request keeps the configuration it started with, so a config reload does not
redirect it.

Put the channel-specific parts in `approvalCapability.nativeRuntimeAsync`:

| Part           | Provides                                                                                                                                                                                                                                            |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `availability` | Whether the account is configured and should handle a request.                                                                                                                                                                                      |
| `presentation` | Native payloads for pending, resolved, and expired approvals.                                                                                                                                                                                       |
| `transport`    | Prepares targets and sends, updates, and deletes messages. If a send may have succeeded without a receipt, call `onDeliveryUncertain?.()` before rethrowing, so the prompt is not sent twice.                                                       |
| `interactions` | Optional bind, unbind, and clear-action hooks for buttons or reactions. Add `cancelDelivered` when `deliverPending` registers state, so it can be released if delivery is canceled before `bindPending` runs or when `bindPending` returns nothing. |
| `observe`      | Optional delivery diagnostics.                                                                                                                                                                                                                      |

There are three approval kinds: `exec`, `plugin`, and `system-agent`. A `system-agent` request
asks an operator to approve a persistent Gateway change, such as a config write or restart. It
can be approved and still not be applied, so show the final result, not only the decision.

Keep the approval kind with every button and reaction, including after a restart. Pass it as
`approvalKind` to `resolveApprovalOverGateway`, and never infer it from an ID. When another surface
answered first, the call returns that recorded decision.

### Review login shell commands

For an `exec` request that requires login shell review, the Gateway leaves an ordinary
`allow-once` or `allow-always` decision pending. If your adapter forwards only the approval
kind, decision, and reviewer, update how you handle these actions.

Show the full command, destination, applicable scope, and startup warning before offering
either choice. Bind the action to the current request, account, conversation, message, and
decision. Verify the sender's authority and check that the action still applies.

Pass `reviewedOperation: "dynamic-login"` to `resolveApprovalOverGateway` only when the
matching approval action carries that value. Never copy it from an incoming callback or
infer it from the warning text. Omit it for `deny`.

If your channel truncates the review or can't verify the action, keep **Deny** available.
Direct the reviewer to the full request in OpenClaw. Use `resolveExecApprovalReviewUrl`
when a link is available.

### Other approval helpers

| Helper                                                                       | Subpath                     | Use                                                                                                                                                                                        |
| ---------------------------------------------------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `truncateExecApprovalCommand`                                                | `approval-reply-runtime`    | Shorter previews of already-sanitized command text. Keeps both ends.                                                                                                                       |
| `resolveExecApprovalReviewUrl`                                               | `approval-reply-runtime`    | A full-review link, or `undefined` when `gateway.publicOrigin` is unset or the Control UI is disabled.                                                                                     |
| `settleApprovalReaction`                                                     | `approval-reaction-runtime` | Resolves a reaction decision after checking the approver. If it throws, let your durable ingress or poller replay the event.                                                               |
| `createApprovalReactionTargetStore`                                          | `approval-reaction-runtime` | Stores which message belongs to which approval. Await `register(...)` and `delete(...)`. Validate your own route and author fields.                                                        |
| `formatChannelApprovalResolvedLabel`, `buildSystemAgentApprovalResolvedText` | `approval-runtime`          | Text for the final result.                                                                                                                                                                 |
| `formatApprovalDecisionLabel`                                                | `approval-runtime`          | Text for the decision only, without implying the change was applied.                                                                                                                       |
| `resolveApprovalRequestAccountId`, `resolveApprovalRequestChannelAccountId`  | `approval-native-runtime`   | Account lookup.                                                                                                                                                                            |
| `createNativeApprovalControlRegistry`                                        | `approval-runtime`          | Tokens for native card buttons, up to 1,024 at a time; the oldest is dropped first. Validate the event and authorize the person before you call `settle`.                                  |
| `createNativeApprovalChannelRouteGates`                                      | `approval-native-runtime`   | Decides between session-origin delivery and explicit forwarding targets. Pass your channel's documented default mode.                                                                      |
| `createNativeApprovalMessagingTargetResolvers`                               | `approval-native-runtime`   | Matches the channel and normalizes `{ to, accountId, threadId }`.                                                                                                                          |
| `createChannelNativeOriginTargetResolverAsync`                               | `approval-native-runtime`   | Pass `targetsMatch` only for provider-specific matching, such as Slack timestamp prefixes. `normalizeTargetForMatch` changes matching only; `normalizeTarget` changes the delivery target. |

`formatChannelApprovalResolvedLabel` prefers the application status, except that
a denial with `not-applied` stays "Denied". An allowed change with `not-applied`
shows "Completion unconfirmed". `buildSystemAgentApprovalResolvedText` always
prefers denial. Both prioritize cancellation.

Rules for native approvals:

- Pass both `accountId` and `approvalKind` through these helpers.
- Do not send your own "approval went to DMs" messages. Core posts that notice.
- Register runtime objects such as a client, token, or webhook receiver through
  `openclaw/plugin-sdk/channel-runtime-context`.
- Use the lower-level `createChannelApprovalHandler` or `createChannelNativeApprovalRuntime`
  only when `approvalCapability` cannot express what you need.
- `createApproverRestrictedNativeApprovalAdapter` and the `resolveMethod` input are kept for
  compatibility. Do not use them in new code.

### Narrower approval runtime subpaths

In entrypoints that load often, import these instead of the broad `approval-runtime`:

- `openclaw/plugin-sdk/approval-auth-runtime`
- `openclaw/plugin-sdk/approval-client-runtime`
- `openclaw/plugin-sdk/approval-delivery-runtime`
- `openclaw/plugin-sdk/approval-gateway-runtime`
- `openclaw/plugin-sdk/approval-reference-runtime`
- `openclaw/plugin-sdk/approval-handler-adapter-runtime`
- `openclaw/plugin-sdk/approval-handler-runtime`
- `openclaw/plugin-sdk/approval-native-runtime`
- `openclaw/plugin-sdk/approval-reply-runtime`
- `openclaw/plugin-sdk/channel-runtime-context`

For replies, use `openclaw/plugin-sdk/reply-runtime`,
`openclaw/plugin-sdk/reply-dispatch-runtime`, `openclaw/plugin-sdk/reply-reference`, and
`openclaw/plugin-sdk/reply-chunking`.
