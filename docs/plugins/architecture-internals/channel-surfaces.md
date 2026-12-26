---
summary: "Conversation binding callbacks, message tool schemas, target resolution, config-backed directories, and read-only inspection"
read_when:
  - Implementing channel lifecycle surfaces
  - You are resolving channel targets or building config-backed directories
  - You are adding read-only channel inspection for status and doctor paths
title: "Channel surfaces"
sidebarTitle: "Channel surfaces"
---

Part of the [Plugin architecture internals](/plugins/architecture-internals) guide.

## Conversation binding callbacks

Use `api.onConversationBindingResolved(...)` to receive a callback after a bind
request is approved or denied:

```ts
export default {
  id: "my-plugin",
  register(api) {
    api.onConversationBindingResolved(async (event) => {
      if (event.status === "approved") {
        // A binding now exists for this plugin + conversation.
        console.log(event.binding?.conversationId);
        return;
      }

      // The request was denied; clear any local pending state.
      console.log(event.request.conversation.conversationId);
    });
  },
};
```

Callback payload fields:

- `status`: `"approved"` or `"denied"`
- `decision`: `"allow-once"`, `"allow-always"`, or `"deny"`
- `binding`: the resolved binding for approved requests
- `request`: the original request summary, detach hint, sender id, and
  conversation metadata

This callback is notification-only. It runs after core handles the approval and
does not change who may bind a conversation.

## Message tool schemas

Plugins should own channel-specific `describeMessageTool(...)` schema
contributions for non-message primitives such as reactions, reads, and polls.
Shared send presentation should use the generic `MessagePresentation` contract
instead of provider-native button, component, block, or card fields.
See [Message Presentation](/plugins/message-presentation) for the contract,
fallback rules, provider mapping, and plugin author checklist.

Core's shared message-tool fields stay channel-neutral. A parameter only one
channel reads, such as a Discord guild id or a Feishu open id, belongs in that
channel's fragment with the `actions` that read it. Core omits a fragment when
none of its declared actions is advertised for the turn, and
`visibility: "all-configured"` keeps it for that channel's actions advertised in
bound-channel, WebChat, or scheduled turns.

Provider-native schema extensions require explicit maintainer approval,
channel-owned parsing, documented cross-channel behavior, and capabilities that
`MessagePresentation` cannot express. Discord `components` is the approved
built-in exception for its advanced Components V2 layouts.

Send-capable plugins declare what they can render through message capabilities:

- `presentation` for semantic presentation blocks (`text`, `context`,
  `divider`, `chart`, `table`, `buttons`, `select`)
- `delivery-pin` for pinned-delivery requests

Core decides whether to render the presentation natively or degrade it to text.
Do not use the deprecated SDK helpers for legacy native schemas in new plugins.

## Channel target resolution

Channel plugins should own channel-specific target semantics. Keep the shared
outbound host generic and use the messaging adapter surface for provider rules:

- `messaging.inferTargetChatType({ to })` decides whether a normalized target
  should be treated as `direct`, `group`, or `channel` before directory lookup.
  Implicit owner heartbeat delivery requires this direct classification; without
  it, Gateway status reports `waiting for route`.
- `messaging.targetResolver.looksLikeId(raw, normalized)` tells core whether an
  input should skip straight to id-like resolution instead of directory search.
- `messaging.targetResolver.reservedLiterals` lists bare words that are
  channel/session references for that provider. Configured directory entries still
  match first; an unmatched reserved literal is rejected.
- `messaging.targetResolver.resolveTarget(...)` is the plugin fallback when
  core needs a final provider-owned resolution after normalization or after a
  directory miss.
- `messaging.resolveOutboundSessionRoute(...)` builds the provider-specific session
  route once a target is resolved. Core passes `requireExactSession: true` for
  checked sends such as `message.send` with `run=true`, so an adapter can verify
  the route before marking it exact. Core refuses a checked send when the
  destination session is unresolved or inexact.

Keep provider-native ids like chat ids, thread ids, JIDs, handles, and room ids
inside `target` values or provider-specific params, not in generic SDK fields.

## Config-backed directories

Plugins that derive directory entries from config should keep that logic in the
plugin and reuse the shared helpers from
`openclaw/plugin-sdk/directory-runtime`.

The helpers cover query filtering, limits, deduping and normalization, and building
`ChannelDirectoryEntry[]`. Use them for allowlist-driven DM peers, configured
channel/group maps, and account-scoped static fallbacks. Keep account inspection and
id normalization in the plugin.

## Read-only channel inspection

If your plugin registers a channel, prefer implementing
`plugin.config.inspectAccount(cfg, accountId)` alongside `resolveAccount(...)`.

`resolveAccount(...)` is the runtime path and can fail fast when required secrets
are missing. Read-only paths such as `openclaw status`, `openclaw channels status`,
`openclaw channels resolve`, and doctor should describe configuration without
needing credentials.

Recommended `inspectAccount(...)` behavior:

- Return descriptive account state only.
- Preserve `enabled` and `configured`.
- Include credential source/status fields when relevant, such as:
  - `tokenSource`, `tokenStatus`
  - `botTokenSource`, `botTokenStatus`
  - `appTokenSource`, `appTokenStatus`
  - `signingSecretSource`, `signingSecretStatus`
- Report availability with `tokenStatus: "available"` and the matching source
  field. Do not return raw token values.
- Use `configured_unavailable` when a credential is configured via SecretRef but
  unavailable in the current command path. Commands then report that instead of
  "not configured".
