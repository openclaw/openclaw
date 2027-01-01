---
summary: "Channel-specific runtime helper groups for chunking, routing, pairing, media, and mentions"
read_when:
  - You are building or maintaining a channel plugin
  - You need channel media download, mention policy, or inbound kernel helpers
title: "Plugin runtime channel helpers"
sidebarTitle: "Channel helpers"
---

Channel-specific runtime helpers, available when a channel plugin is loaded. Part of the [Plugin runtime helpers](/plugins/sdk-runtime) reference; [Channel plugins](/plugins/sdk-channel-plugins) is the step-by-step guide.

## Queued source replies

A channel whose source task needs an explicit completion can pass
`replyOptions.onQueuedFollowupReplyBatch` to inbound dispatch. The callback also
receives replies for input that queued behind an active turn. Batches mark
progress or completed, failed, and aborted execution. Settle the source task only
on a terminal batch, including a successful one with no payloads, and make
settlement idempotent.

Set the callback's `ownsCompletion(channel)` predicate so matching replies go to
this callback instead of a new outbound message. Leave it unset for ordinary
channel replies.

When inbound dispatch returns `dispatchResult.sourceReplyCompletionOwned` as
`true`, the running event owns the callback's terminal result. Do not also settle
that source through an ingress-run tracker or the initial dispatch result. Let
the callback publish its terminal result.

The callback can receive an optional second argument, `reportDelivery`. After
settlement, call `reportDelivery?.({ visibleReplySent: true })` for an accepted
visible reply. A running session event uses this receipt to confirm a joined
reply. Report `false` when storage declines the result or no visible reply is
accepted. The callback still returns nothing; existing one-argument callbacks
remain supported.

## Channel namespaces

<AccordionGroup>
  <Accordion title="api.runtime.channel">
    Channel-specific runtime helpers (available when a channel plugin is loaded). Grouped by concern:

    | Group | Purpose |
    | --- | --- |
    | `text` | Chunking (`chunkText`, `chunkMarkdownText`, `resolveChunkMode`), control-command detection, Markdown table conversion. |
    | `reply` | Buffered-block reply dispatch, envelope formatting, effective messages/human-delay config resolution. |
    | `routing` | `buildAgentSessionKey`, `resolveAgentRoute`. |
    | `pairing` | `buildPairingReply`, allowlist reads/removals, pairing-request upserts, and request-derived approval entries. |
    | `media` | Remote media download/save (see below). |
    | `activity` | Record/read last channel activity. |
    | `session` | Session metadata from inbound events, last-route updates. |
    | `mentions` | Mention-policy helpers (see below). |
    | `reactions` | Ack-reaction handles for in-flight processing indicators. |
    | `groups` | Group policy and require-mention resolution. |
    | `debounce` | Inbound message debouncing. |
    | `commands` | Command recognition, authorization and text-command gating. |
    | `outbound` | Load a channel's outbound adapter. |
    | `inbound` | Resolve ingress with the host-bound `ingress` helpers, build inbound event context, and run the shared inbound-event/reply kernel. |
    | `threadBindings` | Adjust idle-timeout/max-age for bound session threads. |
    | `runtimeContexts` | Register, read, and watch process-local per-channel/account/capability context. |

    Optional async `api.runtime.channel.commands.hasExecutableCommand(text, cfg, options)` tells you whether text looks like a command or directive for the routed agent. Pass the routed agent, session key/store, group mention context, and the inspected binding route in `skillContext.route` when present. It does not authorize or run the command. Older runtimes omit it. `shouldComputeCommandAuthorized` remains a broader hint.

    `api.runtime.channel.media` is the preferred surface for channel media downloads and storage:

    ```typescript
    const saved = await api.runtime.channel.media.saveRemoteMedia({
      url,
      subdir: "inbound",
      maxBytes,
      filePathHint: fileName,
    });
    ```

    Use `saveRemoteMedia(...)` when a remote URL should become OpenClaw media. Use `saveResponseMedia(...)` when the plugin already fetched a `Response` with plugin-owned auth, redirect, or allowlist handling. Use `readRemoteMediaBuffer(...)` only when the plugin needs raw bytes for inspection, transforms, decryption, or reupload. `fetchRemoteMedia(...)` is a deprecated alias for `readRemoteMediaBuffer(...)`, tracked as `plugin-runtime-api-compat-aliases` in the [compatibility registry](/plugins/compatibility#current-compatibility-areas) with a `removeAfter` date of 2026-10-01.

    Failed HTTP responses report the status and a short body excerpt when available. A successful response with no body is rejected as empty media.

    Remote media options and `fetchWithSsrFGuard(...)` from `openclaw/plugin-sdk/ssrf-runtime` accept a synchronous `beforeRequest` callback that runs immediately before every request, including each redirect hop and retry. If it throws, the request is not sent and the error propagates. Promise or thenable results are rejected.

    For `saveRemoteMedia(...)`, pass a synchronous `assertCurrent` callback when a read can lose permission while its body downloads. It is rechecked through requests, streaming, and saving the file. Also forward cancellation with `requestInit.signal`.

    Guarded fetch also accepts a synchronous `resolveDispatcherPolicy(url)` override, evaluated for each redirect. An undefined result uses `dispatcherPolicy`, or direct routing when none is set. To keep operator-configured proxy routing, use `resolveEnvHttpProxyAgentOptions` and `matchesNoProxy` from `openclaw/plugin-sdk/fetch-runtime` for each hop. The `trusted_explicit_proxy` mode allows HTTP, HTTPS, `socks:`, and `socks5:` proxy URLs and lets the trusted proxy resolve target DNS; proxy-host and target-host policy still apply. Strict mode rejects SOCKS proxies, and the trusted-env-proxy mode is HTTP(S)-only.

    When returning a guarded response for streaming, wrap it with `responseWithRelease(response, release)` from `openclaw/plugin-sdk/fetch-runtime`. Always consume or cancel the body.

    Guarded fetch accepts `streamTimeoutMs` for header and body inactivity, separate from the whole-request `timeoutMs`; when both are supplied, `timeoutMs` takes precedence. `createPinnedDispatcher` accepts `streamTimeoutMs` as its fifth argument.

    `api.runtime.channel.mentions` is the shared inbound mention-policy surface for bundled channel plugins that use runtime injection:

    ```typescript
    const mentionMatch = api.runtime.channel.mentions.matchesMentionWithExplicit(text, {
      mentionRegexes,
      mentionPatterns,
    });

    const decision = api.runtime.channel.mentions.resolveInboundMentionDecision({
      facts: {
        canDetectMention: true,
        wasMentioned: mentionMatch.matched,
        implicitMentionKinds: api.runtime.channel.mentions.implicitMentionKindWhen(
          "reply_to_bot",
          isReplyToBot,
        ),
      },
      policy: {
        isGroup,
        requireMention,
        allowTextCommands,
        hasControlCommand,
        commandAuthorized,
      },
    });
    ```

    Available mention helpers:

    - `buildMentionRegexes`
    - `matchesMentionPatterns`
    - `matchesMentionWithExplicit`
    - `implicitMentionKindWhen`
    - `resolveInboundMentionDecision`

    Use the normalized `{ facts, policy }` path for mention decisions.

    Several fields under `reply`, `session`, and `inbound` carry per-field `@deprecated` notes pointing at the current channel-turn kernel or channel-outbound adapters; check the inline JSDoc on the specific helper before building new code on it. They share the same `plugin-runtime-api-compat-aliases` registry record and `removeAfter` date of 2026-10-01.

  </Accordion>
</AccordionGroup>

Reply options accept `onVisibleWorkSessions(sessions)` to receive visible work sessions. For a new child created through the local Gateway, the host awaits this callback before the child's first turn, so you can store session context first. Each descriptor carries `sessionKey`, the session `url`, and an optional `label`. Sessions are reported again before the final reply, even when the run failed, so deduplicate by session key.

## Awaited conversation binding mutations

Import routing and service helpers from
`openclaw/plugin-sdk/conversation-binding-runtime`.

Await `service.bind(input)` and `service.unbind(input)` before publishing a binding
change. A failed or uncertain write must not be replayed.

For directory ownership checks, implement
`messaging.prepareConversationRouteOwnersAsync(inputs, inspectBindings)`. Await
the supplied `inspectBindings(refs)` once for the batch; it returns a
synchronous reader. Return one synchronous resolver per input, in the same
order, and call the reader inside each resolver. Do not keep the reader for later
operations. The synchronous `resolveConversationRouteOwner` hook is deprecated,
and `prepareConversationRouteOwners` is not available. See
[binding migration](/plugins/sdk-migration/how-to-migrate#await-plugin-state-and-conversation-bindings).

Await `getSessionBindingService().touchAsync(bindingId, at, scope)` when recording
binding activity. Adapters implement `touchAsync` to return a Promise that
settles when the write is accepted; failures propagate.

Use `resolveRuntimeConversationBindingRouteAsync` for routing that records
activity. For read-only ownership checks, await
`service.inspectByConversationAsync(conversation)` and pass the result to
`inspectRuntimeConversationBindingRoute({ route, inspection })`. Inspection
distinguishes a missing binding from an unavailable adapter.

`inspectRuntimeConversationBindingRoute` and the synchronous
`resolveRuntimeConversationBindingRoute` accept either a completed `route` or a
deferred `resolveRoute` callback, but not both. The callback receives
`{ inspection, bindingOwnerAvailable, bindingRecord, boundAgentId }` after the
binding is classified and before ordinary agent selection:

```ts
const result = inspectRuntimeConversationBindingRoute({
  inspection,
  resolveRoute: ({ bindingOwnerAvailable, boundAgentId }) => {
    if (!bindingOwnerAvailable) {
      throw new Error("Conversation binding owner is unavailable; retry the message.");
    }
    return resolveAgentRoute({
      channel: "acme-chat",
      accountId,
      peer,
      cfg: boundAgentId ? { session: cfg.session } : cfg,
      defaultAgentId: boundAgentId,
    });
  },
});
```

Import `resolveAgentRoute` from `openclaw/plugin-sdk/routing`. Agent-scoped
session keys take precedence; unscoped targets can use `metadata.agentId`.
Missing, ignored cron-run, and plugin-owned bindings, and unscoped targets
without a metadata agent ID, leave `boundAgentId` undefined. Plugin bindings keep
`bindingRecord` so a channel can tell a plugin fallback from an unbound parent.
If the binding selects a different agent, core rebuilds `mainSessionKey` and
`lastRoutePolicy` for it. Keep these facts through context construction so
OpenClaw can reject a revoked, reassigned, or unavailable owner.

Adapters provide `inspectByConversationAsync` for read-only inspection and
`resolveByConversationAsync` for ordinary lookup; the host service exposes both.

Lifecycle setters have Promise-returning counterparts:
`channel.threadBindings.setIdleTimeoutBySessionKeyAsync` and
`setMaxAgeBySessionKeyAsync`. Channel adapters expose the same methods. Await
them before reporting the affected bindings.

The synchronous lookup, touch, route resolver, and lifecycle setter contracts are
deprecated, with removal pending. See the [binding migration mapping](/plugins/sdk-migration/sqlite-async#conversation-and-native-session-bindings).
Synchronous entry points call only synchronous implementations. When an adapter
lacks an async method, async dispatch calls its synchronous method, which still
blocks.
