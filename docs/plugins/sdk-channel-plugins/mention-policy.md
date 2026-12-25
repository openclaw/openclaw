---
summary: "Split inbound mention handling into plugin-owned evidence gathering and shared policy evaluation"
read_when:
  - Your channel decides when a group message should wake the agent
  - You need reply-to-bot or quoted-bot implicit mention handling
title: "Channel mention policy"
sidebarTitle: "Mention policy"
---

Decide when a group message counts as a mention. Part of the
[Building channel plugins](/plugins/sdk-channel-plugins) guide.

## Inbound mention policy

Your plugin gathers the evidence: replies to the bot, quotes of the bot, thread participation,
bot-owned threads, and service messages to ignore. The shared helper makes the decision from
`requireMention`, explicit and implicit mentions, and command bypass.

1. Collect local mention facts.
2. Pass them to `resolveInboundMentionDecision({ facts, policy })`.
3. Use `decision.effectiveWasMentioned`, `decision.shouldBypassMention`, and
   `decision.shouldSkip` in your inbound gate.

```typescript
import {
  implicitMentionKindWhen,
  matchesMentionWithExplicit,
  resolveInboundMentionDecision,
} from "openclaw/plugin-sdk/channel-inbound";
import { resolveChannelImplicitMentions } from "openclaw/plugin-sdk/channel-ingress-runtime";

const wasMentioned = matchesMentionWithExplicit({
  text,
  mentionRegexes,
  explicit: {
    hasAnyMention,
    isExplicitlyMentioned,
    canResolveExplicit,
  },
});

const facts = {
  canDetectMention: true,
  wasMentioned,
  hasAnyMention,
  implicitMentionKinds: [
    ...implicitMentionKindWhen("reply_to_bot", isReplyToBot),
    ...implicitMentionKindWhen("quoted_bot", isQuoteOfBot),
  ],
};

const implicitMentions = resolveChannelImplicitMentions({
  cfg,
  channel: channelId,
  accountId,
});

const decision = resolveInboundMentionDecision({
  facts,
  policy: {
    isGroup,
    requireMention,
    implicitMentions,
    allowTextCommands,
    hasControlCommand,
    commandAuthorized,
  },
});

if (decision.shouldSkip) return;
```

Set `hasAnyMention`, `isExplicitlyMentioned`, and `canResolveExplicit` from the platform's own
mention metadata. Use `false` or `undefined` when the platform cannot detect them.

If you only need `implicitMentionKindWhen` and `resolveInboundMentionDecision`, import them from
`openclaw/plugin-sdk/channel-mention-gating`, which loads less code.

## Agent group threads

For groups where several agents take part, call
`resolveGroupThreadMentionFacts({ cfg, channel, peerId, text, sessionKey, acpBinding })` from
`openclaw/plugin-sdk/channel-inbound`. It returns the group and `mentionedAgentIds`, or
`undefined` when no group entry applies or a configured ACP binding owns the route.

- Combine a participant match with the routed agent's own mention facts before the gate, so a
  mention of another participant is not dropped. Pass the same facts to dispatch.
- A participant needs an `@`-style match; a bare name or emoji does not count.
- If routing changes afterwards, call `isGroupThreadRouteExclusive({ sessionKey, acpBinding })`.
  When it is true, drop the participant facts and decide again.
- To label replies, set `replyOptions.groupThreadReplyFormatter(text, participant)`. The
  participant has `agentId` and `name`.
- For sends your plugin makes itself, call `getGroupThreadDeliverySession()`. When it returns a
  value, use its `agentId` and `sessionKey` for media, hooks, and transcripts.

## Bot-owned threads

Channels with native threads can offer a `requireMentionInBotThreads` setting:

| Value   | In threads the bot started                                                                                          |
| ------- | ------------------------------------------------------------------------------------------------------------------- |
| Omitted | The channel's ordinary mention rules apply.                                                                         |
| `false` | No mention is needed.                                                                                               |
| `true`  | An explicit mention is needed, even when `requireMention` is `false`. Replying to or quoting the bot is not enough. |

Authorized commands still work without a mention.

Pass `isBotOwnedThread: true` only when you can prove that the bot started the thread. Taking
part in it is not proof. Call `resolveBotThreadMentionPolicy` from
`openclaw/plugin-sdk/channel-mention-gating` after you gather the evidence:

```typescript
const threadPolicy = resolveBotThreadMentionPolicy({
  isBotOwnedThread,
  requireMentionInBotThreads,
  requireMention,
  implicitMentionKinds: facts.implicitMentionKinds,
});

const decision = resolveInboundMentionDecision({
  facts: { ...facts, implicitMentionKinds: threadPolicy.implicitMentionKinds },
  policy: { ...policy, requireMention: threadPolicy.requireMention },
});
```

This changes only the mention rule. Sender allowlists, channel access, and command authorization
still apply. Check them again just before dispatch. After that, do not use mention or sender
rules to cancel the turn's replies.
