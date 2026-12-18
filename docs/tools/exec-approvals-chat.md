---
summary: "Forward exec and plugin approval prompts to chat channels and approve them with /approve"
read_when:
  - Forwarding approvals to Slack/Discord/Telegram or other chat channels
  - Implementing a native approval client for a channel
  - Deciding who can approve from a chat session
title: "Exec approvals: chat forwarding"
sidebarTitle: "Approvals in chat"
---

This page covers delivery of [exec approvals](/tools/exec-approvals) prompts to chat.

## Approval forwarding to chat channels

You can forward exec approval prompts to any chat channel (including plugin channels) and approve
them with `/approve`. This uses the normal outbound delivery pipeline.

For a command the user has authorized, the agent requests execution through the tool first. The
execution host decides whether an approval is needed. The agent relays an `/approve` command only
from an actual pending approval, using the exact request ID and reply instructions. A bare
`/approve` or an invented ID cannot approve a command. An `allow-once` grant covers only its
specific command; subsequent commands receive their own policy decision.

Config:

```json5
{
  approvals: {
    exec: {
      enabled: true,
      mode: "session", // "session" | "targets" | "both"
      agentFilter: ["main"],
      sessionFilter: ["discord"], // substring or regex
      targets: [
        { channel: "slack", to: "U12345678" },
        { channel: "telegram", to: "123456789" },
      ],
    },
  },
}
```

Reply in chat:

```
/approve <id> allow-once
/approve <id> allow-always
/approve <id> deny
```

The `/approve` command handles both exec approvals and plugin approvals. If the ID does not match a pending exec approval, it checks plugin approvals instead. This fallback applies only to "approval not found" failures; a real exec approval denial/error does not retry as a plugin approval.

### Plugin approval forwarding

Plugin approval forwarding uses the same delivery pipeline as exec approvals but has its own
independent config under `approvals.plugin`. Enabling or disabling one does not affect the other.
For plugin-authoring behavior, request fields, and decision semantics, see
[Plugin permission requests](/plugins/plugin-permission-requests).

```json5
{
  approvals: {
    plugin: {
      enabled: true,
      mode: "targets",
      agentFilter: ["main"],
      targets: [
        { channel: "slack", to: "U12345678" },
        { channel: "telegram", to: "123456789" },
      ],
    },
  },
}
```

The config shape is identical to `approvals.exec`: `enabled`, `mode`, `agentFilter`,
`sessionFilter`, and `targets` work the same way.

Channels that support shared interactive replies render the same approval buttons for both exec and
plugin approvals. Channels without shared interactive UI fall back to plain text with `/approve`
instructions. Plugin approval requests may restrict the available decisions: approval surfaces use
the request's declared decision set, and the Gateway rejects attempts to submit a decision that was
not offered.

### Same-chat approvals on any channel

When an exec or plugin approval request originates from a deliverable chat surface, that same chat
can approve it with `/approve` by default. This applies to Slack, Matrix, Microsoft Teams, and
similar deliverable chats, using the normal channel auth model for that conversation. The Web UI
supports both approval kinds; the terminal UI supports plugin approvals only. If the originating
chat can send commands and receive replies, approval requests do not need a separate native
delivery adapter to stay pending.

Discord, Telegram, and QQ bot also support same-chat `/approve`, but those channels still use their
resolved approver list for authorization even when native approval delivery is disabled.

### Native approval delivery

Some channels can also act as native approval clients: Discord, Slack, Telegram, Matrix, and QQ bot.
Native clients add approver DMs, origin-chat fanout, and channel-specific interactive approval UX on
top of the shared same-chat `/approve` flow. Matrix also seeds reaction shortcuts (`✅` allow once,
`♾️` allow always, `❌` deny) while leaving `/approve ...` in the message as a fallback.

When native approval cards/buttons are available, that native UI is the primary agent-facing path.
The agent should not also echo a duplicate plain chat `/approve` command unless the tool result says
chat approvals are unavailable or manual approval is the only remaining path.

If a native approval client is configured but no native runtime is active for the originating
channel, OpenClaw keeps the local `/approve` prompt visible. If the native runtime is
active and attempts delivery but no target receives the card, OpenClaw sends a same-chat fallback
notice with the exact `/approve <id> <decision>` command so the request can still be resolved.

Generic model:

- host exec policy still decides whether exec approval is required
- `approvals.exec` controls forwarding approval prompts to other chat destinations
- `channels.<channel>.execApprovals` controls whether Discord, Slack, Telegram, QQ bot, and similar
  channel-specific native clients are enabled
- Slack plugin approvals can use Slack's native approval client when the request comes from Slack
  and Slack plugin approvers resolve; `approvals.plugin` can also route plugin approvals to Slack
  sessions or targets even when Slack exec approvals are disabled
- Google Chat native approval cards handle exec and plugin approvals that originate from Google
  Chat spaces or threads when stable `users/<id>` approvers resolve from `dm.allowFrom` or
  `defaultTo`; they do not use reaction events for decisions
- WhatsApp and Signal reaction approval delivery are gated by `approvals.exec` and
  `approvals.plugin`; they do not have `channels.<channel>.execApprovals` blocks

For channels with an `execApprovals` block, enable native delivery by setting
`enabled: true` or `"auto"` and configuring resolvable approvers. Defaults vary by
channel: Discord and Slack require explicit enablement; Telegram treats unset as
`"auto"`. Approvers can come from `execApprovals.approvers` or the channel's
supported owner configuration, such as `commands.ownerAllowFrom`.

Set `enabled: false` to disable a native approval client explicitly. Public origin-chat delivery stays explicit through
`channels.<channel>.execApprovals.target`. When native `target` enables origin-chat delivery,
approval prompts include the command text.

FAQ: [Why are there two exec approval configs for chat approvals?](/help/faq-first-run)

| Channel     | Native approval config                                                                      |
| ----------- | ------------------------------------------------------------------------------------------- |
| Discord     | `channels.discord.execApprovals.*`                                                          |
| Slack       | `channels.slack.execApprovals.*`                                                            |
| Telegram    | `channels.telegram.execApprovals.*`                                                         |
| QQ bot      | `channels.qqbot.execApprovals.*`                                                            |
| Google Chat | Stable approvers from `channels.googlechat.dm.allowFrom` or `channels.googlechat.defaultTo` |
| WhatsApp    | Route prompts with `approvals.exec` and `approvals.plugin`                                  |
| Signal      | Route prompts with `approvals.exec` and `approvals.plugin`                                  |

Native-client-specific routing:

- Telegram defaults to approver DMs (`target: "dm"`). Switch to `channel` or `both` to also show
  approval prompts in the originating Telegram chat/topic. For Telegram forum topics, OpenClaw
  preserves the topic for the approval prompt and the post-approval follow-up.
- Discord and Telegram approvers can be explicit (`execApprovals.approvers`) or inferred from
  `commands.ownerAllowFrom`; only resolved approvers can approve or deny.
- Slack approvers can be explicit (`execApprovals.approvers`) or inferred from
  `commands.ownerAllowFrom`. Slack plugin approval DMs use Slack plugin approvers from `allowFrom`
  and account default routing, not Slack exec approvers. Slack native buttons preserve approval id
  kind, so `plugin:` ids resolve plugin approvals directly.
- Google Chat native cards preserve the manual `/approve` fallback in message text. Card button
  callbacks carry only opaque action tokens.
- WhatsApp emoji approvals handle both exec and plugin prompts when the matching top-level
  forwarding family routes to WhatsApp.
- Signal reaction approvals handle both exec and plugin prompts only when the matching top-level
  forwarding family is enabled and routes to Signal. Direct same-chat Signal exec approvals can
  suppress the local `/approve` fallback without explicit approvers; Signal reaction resolution
  still requires explicit Signal approvers from `channels.signal.allowFrom` or `defaultTo`.
- Matrix native DM/channel routing and reaction shortcuts handle both exec and plugin approvals;
  plugin authorization still comes from `channels.matrix.dm.allowFrom`. Matrix native prompts
  include `com.openclaw.approval` custom event content on the first prompt event so OpenClaw-aware
  Matrix clients can read structured approval state while stock clients keep the plain-text
  `/approve` fallback.
- Native Discord and Telegram approval buttons resolve only the approval kind (exec or plugin)
  they were created for. Older `/approve` controls without a kind try only the kinds the actor
  may approve, continue only after an approval-not-found result, and never infer the kind from
  the approval ID.
- The requester does not need to be an approver.
- If no operator UI or configured approval client can accept the request, the prompt falls back to
  `askFallback`.

Sensitive owner-only group commands such as `/diagnostics` and `/export-trajectory` use private
owner routing for approval prompts and final results. OpenClaw first tries a private route on the
same surface where the owner ran the command. If that surface has no private owner route, it falls
back to the first available owner route from `commands.ownerAllowFrom`, so a Discord group command
can still send the approval and result to the owner's Telegram DM when Telegram is the configured
primary private interface. The group chat only gets a short acknowledgement.

See [Discord](/channels/discord), [Telegram](/channels/telegram), and [QQ bot](/channels/qqbot).

### Official mobile operator apps

The official iOS and Android apps can also review Gateway-owned pending exec
approvals when an `operator.admin` connection is used, or when their paired
`operator.approvals` device was explicitly targeted by the request. They read
the same sanitized record used by the Control UI, submit a kind-aware decision,
and display the Gateway's stored first-answer result. The Apple Watch mirrors
these approval prompts through the paired iPhone, with allow-once and deny
actions. Direct Watch Gateway mode does not review approvals.

If the app loses the resolve acknowledgement, it disables the controls and
reads the record again. If another surface won, the app shows that recorded
decision. Pending prompts remain bound to the Gateway that issued them, so
switching the active Gateway cannot redirect an old approval ID.

## FAQ

### When would `accountId` and `threadId` be used on an approval target?

Use `accountId` when the channel has multiple configured identities and the approval prompt must
leave through one specific account. Use `threadId` when the destination supports topics or
threads and the prompt should stay inside that thread instead of the top-level chat.

A concrete Telegram case is an operations supergroup with forum topics and two Telegram bot
accounts. The `to` value names the supergroup, `accountId` selects the bot account, and `threadId`
selects the forum topic:

```json5
{
  approvals: {
    exec: {
      enabled: true,
      mode: "targets",
      targets: [
        {
          channel: "telegram",
          to: "-1001234567890",
          accountId: "ops-bot",
          threadId: "77",
        },
      ],
    },
  },
  channels: {
    telegram: {
      accounts: {
        default: {
          name: "Primary bot",
          botToken: "env:TELEGRAM_PRIMARY_BOT_TOKEN",
        },
        "ops-bot": {
          name: "Operations bot",
          botToken: "env:TELEGRAM_OPS_BOT_TOKEN",
        },
      },
    },
  },
}
```

With that setup, forwarded exec approvals are posted by the `ops-bot` Telegram account into topic
`77` of chat `-1001234567890`. A target without `accountId` uses the channel's default account, and
a target without `threadId` posts to the top-level destination.

### When approvals are sent to a session, can anyone in that session approve them?

No. Session delivery only controls where the prompt appears. It does not by itself authorize every
participant in that chat to approve.

On external channels without an approval adapter, such as LINE, command access alone is not
enough. For same-chat `/approve`, OpenClaw must recognize the sender as a command owner when
it accepts the command. The channel and account must also be eligible to receive the approval
request. If you have command access but are not an owner, ask an owner to review the pending request.

Channels with an approval adapter keep their own approver rules. Explicit approvers can use
`/approve` even without general command access in that session. Gateway clients with the required
approval scope can still decide requests directly.

Discord, Telegram, Matrix, Slack native approval DMs, and similar
native approval clients use their resolved approver lists for approval authorization. For example,
a Telegram forum-topic approval prompt can be visible to everyone in the topic, but only numeric
Telegram user IDs resolved from `channels.telegram.execApprovals.approvers` or
`commands.ownerAllowFrom` can approve or deny it.

## Related

- [Exec approvals](/tools/exec-approvals)
- [Slash commands](/tools/slash-commands)
- [Plugin permission requests](/plugins/plugin-permission-requests)
