---
summary: "Which typed-public SDK subpath replaces each legacy import, including the removed channel facades"
read_when:
  - You are replacing a broad SDK barrel import with a focused subpath
  - You need the removed channel facade to channel-outbound mappings
title: "Import path reference"
sidebarTitle: "Import paths"
---

Use the narrowest public subpath for each import. Part of the [Plugin SDK migration](/plugins/sdk-migration) guide.

## Import path reference

Pick a typed-public subpath from the [SDK overview](/plugins/sdk-overview). These have both `types` and `default` export targets in `package.json`. JavaScript-only private exports and source files are not third-party SDK contracts.

Check both the subpath and its named exports before you replace an import. This page lists only migration mappings. If you cannot find an export, ask maintainers which contract should own it.

### Removed command and channel facades

The `command-auth`, `discord`, and `telegram-account` subpaths were removed on October 2, 2026:

| Removed surface                                                                         | Replacement                                                                                                                                             |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command-auth` sender authorization helpers and runtime parameter types                 | `resolveChannelMessageIngress` from `channel-ingress-runtime`; adapt the caller to the ingress contract rather than recreating legacy allowlist policy. |
| `command-auth` native command parsing, specs, authorization, and session-target helpers | The matching named exports from `command-auth-native`.                                                                                                  |
| `command-auth` help builders                                                            | `buildCommandsMessage`, `buildCommandsMessagePaginated`, and `buildHelpMessage` from `command-status`.                                                  |
| `command-auth` model-provider data helpers                                              | The matching named exports from `models-provider-runtime`.                                                                                              |
| `command-auth` access-group helpers                                                     | Delegate sender authorization to `channel-ingress-runtime`; `access-groups` is private-local and is not a third-party replacement.                      |
| `command-auth` direct-DM access helpers                                                 | The matching named exports from `channel-inbound`.                                                                                                      |
| `discord` generic channel types and helpers                                             | The matching named exports from `channel-contract`, `channel-core`, `channel-plugin-common`, `channel-status`, or `config-contracts`.                   |
| `discord` channel-owned helpers and types                                               | Repository consumers use the Discord plugin's `api.ts` / `runtime-api.ts`; external plugins use generic channel contracts and the injected runtime.     |
| `telegram-account` account resolution and types                                         | Repository consumers use the Telegram plugin's `api.ts`; external plugins use generic channel contracts and injected runtime helpers.                   |

Some exports have no typed-public replacement and need caller changes. Do not substitute private host exports or another plugin's `src/*` files. Upgrade published packages that import these facades before you upgrade the host.

<a id="retained-channel-facade-mappings" />

### Removed channel facade mappings

The removed channel facades are not interchangeable with `channel-outbound`.
Migrate each function and type separately.

For `openclaw/plugin-sdk/channel-reply-pipeline`, use these exports from
`openclaw/plugin-sdk/channel-outbound`:

| Legacy export                                                                   | Modern export                                  |
| ------------------------------------------------------------------------------- | ---------------------------------------------- |
| `createChannelReplyPipeline`                                                    | `createChannelMessageReplyPipeline`            |
| `resolveChannelSourceReplyDeliveryMode`                                         | `resolveChannelMessageSourceReplyDeliveryMode` |
| `createReplyPrefixContext`, `createReplyPrefixOptions`, `createTypingCallbacks` | Same names                                     |

Named types also move unchanged to `channel-outbound`:
`ChannelReplyPipeline`, `CreateTypingCallbacksParams`, `ReplyPrefixContext`,
`ReplyPrefixContextBundle`, `ReplyPrefixOptions`, `SourceReplyDeliveryMode`,
and `TypingCallbacks`.

From `openclaw/plugin-sdk/channel-lifecycle`, these functions move unchanged to
`channel-outbound`: `createAccountStatusSink`, `createChannelRunQueue`,
`keepHttpServerTaskAlive`, `runPassiveAccountLifecycle`, `waitUntilAbort`,
`createDraftStreamLoop`, `createFinalizableDraftLifecycle`,
`createFinalizableDraftStreamControls`,
`createFinalizableDraftStreamControlsForState`, `clearFinalizableDraftMessage`,
`takeMessageIdAfterStop`, `createRunStateMachine`, and `createArmableStallWatchdog`.

The named types `ChannelRunQueue`, `ChannelRunQueueParams`,
`ChannelRunQueueTaskContext`, `DraftStreamLoop`, `FinalizableDraftStreamState`,
`ArmableStallWatchdog`, and `StallWatchdogTimeoutMeta` also move unchanged to
`channel-outbound`.

Replace `deliverFinalizableDraftPreview` with `defineFinalizableLivePreviewAdapter` and `deliverWithFinalizableLivePreviewAdapter`. Move preview callbacks into `adapter` and handle an object result with `kind` and optional `liveState` instead of a string. The adapter can return `preview-retained` (the removed wrapper mapped it to `normal-skipped`). `DraftPreviewFinalizerDraft` and `DraftPreviewFinalizerResult` are removed; use the live-preview contract types.

For `openclaw/plugin-sdk/channel-message`, move outbound exports unchanged to
`channel-outbound`, but migrate its three dispatch aliases to
`openclaw/plugin-sdk/channel-inbound`:

| Legacy export                      | Modern inbound export               |
| ---------------------------------- | ----------------------------------- |
| `hasFinalChannelTurnDispatch`      | `hasFinalInboundReplyDispatch`      |
| `hasVisibleChannelTurnDispatch`    | `hasVisibleInboundReplyDispatch`    |
| `resolveChannelTurnDispatchCounts` | `resolveInboundReplyDispatchCounts` |

Signatures are unchanged. See
[Channel outbound API](/plugins/sdk-channel-outbound) for the outbound contract.
