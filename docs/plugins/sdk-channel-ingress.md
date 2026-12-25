---
summary: "Experimental channel ingress API for inbound message authorization"
read_when:
  - Building or migrating a messaging channel plugin
  - Changing DM or group allowlists, route gates, command auth, event auth, or mention activation
  - Reviewing channel ingress redaction or identifier claims
title: "Channel ingress API"
sidebarTitle: "Channel Ingress"
---

Channel ingress is the experimental API that decides whether an inbound channel event may
reach the agent. Your plugin supplies platform facts and performs side effects. Core applies
the policy: DM/group allowlists, pairing, route gates, command gates, event auth, and mention
activation.

Use `runtime.channel.inbound.ingress` for receive paths. Import identity and
policy utilities from `openclaw/plugin-sdk/channel-ingress-runtime`.

## Runtime resolver

In this example, `cfg` is the root OpenClaw configuration and `config` is the
resolved channel-account configuration. Supply `runtime`, `normalizePlatformUserId`,
`route`, `agentRoute`, `readStoreAllowFrom`, and the message facts from your
plugin's receive path.

```ts
import { defineStableChannelIngressIdentity } from "openclaw/plugin-sdk/channel-ingress-runtime";

const identity = defineStableChannelIngressIdentity({
  key: "platform-user-id",
  normalize: normalizePlatformUserId,
  sensitivity: "pii",
});

const result = await runtime.channel.inbound.ingress.resolve({
  channelId: "my-channel",
  accountId,
  identity,
  subject: { stableId: platformUserId },
  conversation: { kind: isGroup ? "group" : "direct", id: conversationId },
  contextBinding: {
    agentId: agentRoute.agentId,
    sessionKey: agentRoute.sessionKey,
    messageId,
    inboundEventKind: "user_request",
  },
  event: { kind: "message", authMode: "inbound", mayPair: !isGroup },
  policy: {
    dmPolicy: config.dmPolicy,
    groupPolicy: config.groupPolicy,
    groupAllowFromFallbackToAllowFrom: true,
  },
  allowFrom: config.allowFrom,
  groupAllowFrom: config.groupAllowFrom,
  accessGroups: cfg.accessGroups,
  route,
  readStoreAllowFrom,
  command: hasControlCommand ? { allowTextCommands: true, hasControlCommand } : undefined,
});

const ctx = runtime.channel.inbound.buildContext({
  // Pass the exact host result; do not rebuild participant evidence from
  // SenderId, From, session keys, routes, rooms, or message metadata.
  channelIngress: result,
  // ...normalized channel facts
});
```

Do not precompute effective allowlists, command owners, or command groups. The resolver
derives them from the raw inputs.

The runtime exposes `createResolver`, `resolve`, and `resolveStable`. Use the resolver and
`buildContext` from the same runtime; another Gateway or plugin instance cannot use the
result.

The standalone `resolveChannelMessageIngress`, `resolveStableChannelMessageIngress`, and
`createChannelIngressResolver` helpers are still supported. Use the runtime methods in new
code. Outside a callback of an active, trusted channel plugin, the standalone helpers make
policy decisions but cannot attach a trusted identity.

If `readStoreAllowFrom` or `useDefaultPairingStore` fails, the resolver rejects when
it would otherwise request pairing. Keep the message pending through your ingress
retry flow. Do not replace the failure with an empty allowlist or send a pairing
code: a failed lookup does not establish that the sender needs approval. Configured
allowlist access and decisions that block pairing remain unchanged.

Reuse the same read promise when resolving one message again to bind its final
context. A new message or retry starts a new resolution. The legacy
`readChannelIngressStoreAllowFromForDmPolicy` helper still returns an empty list on
failure; use the runtime resolver for receive paths that need retryable failures.

When the result will enter a host context:

- Resolve after the channel has selected the final agent and session.
- Set `contextBinding` to those facts, the final message id (after any reply-ID mapping), and
  the inbound event kind.
- Set `contextBinding.nativeChannelId` to
  `reply.nativeChannelId ?? conversation.nativeChannelId`, even when it equals the
  conversation's `id`.
- When you batch several admitted messages, pass their exact results in source order. The
  context message id identifies the last one.

You may omit the binding for a decision-only check, but then do not pass the result as
`channelIngress`.

<a id="product-participant-identity" />

### Participant identity

An identity descriptor may provide `resolveParticipant(subject)`, returning
`{ domain, idKind, id }`, only when the plugin can prove those facts. `domain` belongs to the
remote service, for example a Slack workspace; it is not OpenClaw's local `accountId`. Keep
user IDs, bot IDs, and proxy identities distinct. Names are not identity evidence.
Participation does not grant access.

## Result

| Field              | Meaning                                                            |
| ------------------ | ------------------------------------------------------------------ |
| `ingress`          | ordered gate decision and admission                                |
| `senderAccess`     | sender/conversation authorization only                             |
| `routeAccess`      | route and route-sender projection                                  |
| `commandAccess`    | command authorization; `requested: false` when no command gate ran |
| `activationAccess` | mention/activation result                                          |

Event authorization is in `ingress.graph` and `ingress.reasonCode`.

If you use execution-identity audit collection, a participant is reported as follows. Neither
**unknown** nor **unsupported** means allowed:

- **supported**: the resolver ran, and its exact result reached the context.
- **unknown**: the result was missing, reused, mixed between participants, or did not match
  the context.
- **unsupported**: the receive path has no ingress support and passes
  `channelIngress: "unsupported"`. Do not use this for incomplete wiring.

`boundary-verified` means the channel plugin supplied the participant fact. It does not mean
core checked it with the remote service.

## Identifier authentication

`IdentifierAuthentication` grades how far you can trust an identifier for channel
authorization. It is not a grant. Import the type and
`meetsIdentifierAuthentication(actual, minimum)` from
`openclaw/plugin-sdk/channel-ingress-runtime`, and use that function to compare grades. From
strongest to weakest:

| Grade        | Meaning                                                                       |
| ------------ | ----------------------------------------------------------------------------- |
| `verified`   | A trusted transport or session bound this exact identifier to this sender.    |
| `asserted`   | A trusted boundary vouched for the sender, but not for this exact identifier. |
| `unverified` | The identifier is exact and stable, but ownership was not proved.             |
| `mutable`    | A changeable or shared alias, such as a display name.                         |

Declare `verified` only from transport or session metadata. Sender-controlled content, model
input, message context, and routing metadata do not establish it.

When an allowlist entry matches a sender identifier, core takes the weaker grade of the two
and compares it with `minIdentifierAuthentication`.

If you supply a per-message `authentication` map, include every field you want counted. A
missing field is treated as `unverified`. Omit the map when the grades never change.

Return `classifyEntryAuthentication: identityEntryAuthenticationClassifier(identity)` from the
security adapter's `resolveDmPolicy`, importing the helper from
`openclaw/plugin-sdk/channel-ingress-runtime`. The
[security audit](/gateway/security/audit-checks) uses it to count `allowFrom` entries that
depend only on mutable identifiers.

These fields are deprecated but still work:

| Deprecated field                                   | Exact mapping                        |
| -------------------------------------------------- | ------------------------------------ |
| `dangerous: true`                                  | `authentication: "mutable"`          |
| `dangerous: false` or omitted                      | default `authentication: "asserted"` |
| `mutableIdentifierMatching: "enabled"`             | minimum `mutable`                    |
| `mutableIdentifierMatching: "disabled"` or omitted | default minimum `asserted`           |

An explicit `authentication` or `minIdentifierAuthentication` takes precedence.

### Bundled channel declarations

| Channel         | Identifier claim                                                                        |
| --------------- | --------------------------------------------------------------------------------------- |
| Discord         | Gateway user ID: `verified`; PluralKit member ID: `asserted`; names and tags: `mutable` |
| Google Chat     | `sender.name`: `verified`; email: `mutable`                                             |
| IRC             | server connection prefix and `user@host`: `asserted`; nick-based aliases: `mutable`     |
| Mattermost      | post user ID: `verified`; username: `mutable`                                           |
| Microsoft Teams | sender and conversation IDs: `asserted`; sender name: `mutable`                         |
| Slack           | user and workspace-user IDs: `asserted`; names and slugs: `mutable`                     |

If one receive path cannot support your channel's declaration, split the declaration or supply
a weaker per-message claim.

## Access groups

Core resolves static `message.senders` groups itself. It calls `resolveAccessGroupMembership`
only for groups that need a platform lookup. Missing, unsupported, and failed groups deny
access.

## Event modes

| `authMode`       | Meaning                                          |
| ---------------- | ------------------------------------------------ |
| `inbound`        | normal inbound sender gates                      |
| `command`        | command gates for callbacks or scoped buttons    |
| `origin-subject` | actor must match the original message subject    |
| `route-only`     | route gates only for route-scoped trusted events |
| `none`           | plugin-owned internal events bypass shared auth  |

Use `mayPair: false` for reactions, buttons, callbacks, and native commands.

## Routes and activation

Use route descriptors for room, topic, guild, thread, or nested route policy:

```ts
route: {
  id: "room",
  allowed: roomAllowed,
  enabled: roomEnabled,
  senderPolicy: "replace",
  senderAllowFrom: roomAllowFrom,
  blockReason: "room_sender_not_allowlisted",
}
```

When a plugin has several optional route descriptors, use `channelIngressRoutes(...)`. It
drops disabled ones and orders the rest by `precedence`.

A message without a required mention returns `admission: "skip"`. By default, the mention check
runs after sender and command gates. A busy public chat can set
`activation.order: "before-sender"` when text-command bypass is disabled.

For implicit activation, such as replies in bot threads, call
`resolveChannelImplicitMentions(...)` and pass the result as `activation.implicitMentions`. It applies
`channels.defaults.implicitMentions` and any channel or account override.
`activationAccess.shouldBypassMention` reports when a command or implicit activation made a
mention unnecessary.

## Redaction

Raw sender values and raw allowlist entries are resolver input only. Do not log them or put
them in diagnostics or stored state. Use the opaque subject, entry, and route ids.

<a id="verification" />

## Related

- [Channel inbound API](/plugins/sdk-channel-inbound): the receive path that consumes this result as `channelIngress`
- [Channel outbound API](/plugins/sdk-channel-outbound): the send side of the same plugin
- [Building channel plugins](/plugins/sdk-channel-plugins): the full walkthrough
