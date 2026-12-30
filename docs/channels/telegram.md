---
summary: "Telegram overview: where to find setup, access control, and message behavior"
read_when:
  - Working on Telegram features or webhooks
title: "Telegram"
---

OpenClaw connects to Telegram DMs and groups through a bot. Long polling is the default transport; webhook mode is optional.

<CardGroup cols={3}>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Default DM policy for Telegram is pairing.
  </Card>
  <Card title="Channel troubleshooting" icon="wrench" href="/channels/troubleshooting">
    Cross-channel diagnostics and repair playbooks.
  </Card>
  <Card title="Gateway configuration" icon="settings" href="/gateway/configuration">
    Full channel config patterns and examples.
  </Card>
</CardGroup>

## What each page covers

- [Telegram setup](/channels/telegram/setup) — install the bot, set the token, approve the first DM, and add the bot to a group.
- [Telegram access control](/channels/telegram/access-control) — DM policy, group allowlists, mention gating, and per-chat tool policy.
- [Telegram message behavior](/channels/telegram/messaging) — stream previews, commands, reply tags, send limits, forum topics and per-topic agents, reactions, config writes, error replies, and OpenClaw notifications.
- [Telegram rich messages and media](/channels/telegram/rich-messages-and-media) — rich messages, inline buttons, message actions, polls, exec approvals, widgets, media, and stickers.
- [Telegram transports](/channels/telegram/transports) — long polling and webhook mode compared.
- [Telegram Control UI Mini App](/channels/telegram/mini-app) — open the Control UI inside Telegram with `/controlui`.
- [Telegram troubleshooting](/channels/troubleshooting-teams-slack-telegram#telegram) — silent groups, missing commands, rejected tokens, and unstable polling.

## Where each section moved

- <a id="quick-setup" />[Quick setup](/channels/telegram/setup#quick-setup)
- <a id="telegram-side-settings" />[Telegram side settings](/channels/telegram/setup#telegram-side-settings)
- <a id="dashboard-mini-app" />[Control UI Mini App](/channels/telegram/mini-app#dashboard-mini-app)
- <a id="access-control-and-activation" />[Access control and activation](/channels/telegram/access-control#access-control-and-activation)
- <a id="group-bot-identity" />[Group bot identity](/channels/telegram/access-control#group-bot-identity)
- <a id="finding-your-telegram-user-id" />[Finding your Telegram user ID](/channels/telegram/access-control#finding-your-telegram-user-id)
- <a id="runtime-behavior" />[Runtime behavior](/channels/telegram/messaging#runtime-behavior)
- <a id="feature-reference" />[Feature reference](/channels/telegram#what-each-page-covers)
- <a id="device-pairing-commands-(device-pair-plugin)" /><a id="device-pairing-commands-device-pair-plugin" />[Device pairing commands (`device-pair` plugin)](/channels/telegram/messaging#device-pairing-commands-device-pair-plugin)
- <a id="photo-albums" />[Photo albums](/channels/telegram/rich-messages-and-media#photo-albums)
- <a id="audio-messages" />[Audio messages](/channels/telegram/rich-messages-and-media#audio-messages)
- <a id="video-messages" />[Video messages](/channels/telegram/rich-messages-and-media#video-messages)
- <a id="locations-and-venues" />[Locations and venues](/channels/telegram/rich-messages-and-media#locations-and-venues)
- <a id="stickers" />[Stickers](/channels/telegram/rich-messages-and-media#stickers)
- <a id="error-reply-controls" />[Error reply controls](/channels/telegram/messaging#error-reply-controls)
- <a id="troubleshooting" />[Troubleshooting](/channels/troubleshooting-teams-slack-telegram#telegram)
- <a id="create-the-bot-token-in-botfather" />[Create the bot token in BotFather](/channels/telegram/setup#create-the-bot-token-in-botfather)
- <a id="configure-token-and-dm-policy" />[Configure token and DM policy](/channels/telegram/setup#configure-token-and-dm-policy)
- <a id="restart-the-gateway" />[Verify the channel](/channels/telegram/setup#restart-the-gateway)
- <a id="approve-your-first-dm" />[Approve your first DM](/channels/telegram/setup#approve-your-first-dm)
- <a id="add-the-bot-to-a-group" />[Add the bot to a group](/channels/telegram/setup#add-the-bot-to-a-group)
- <a id="privacy-mode-and-group-visibility" />[Privacy mode and group visibility](/channels/telegram/setup#privacy-mode-and-group-visibility)
- <a id="group-permissions" />[Group permissions](/channels/telegram/setup#group-permissions)
- <a id="helpful-botfather-toggles" />[Helpful BotFather toggles](/channels/telegram/setup#helpful-botfather-toggles)
- <a id="dm-policy" />[DM policy](/channels/telegram/access-control#dm-policy)
- <a id="group-policy-and-allowlists" />[Group policy and allowlists](/channels/telegram/access-control#group-policy-and-allowlists)
- <a id="mention-behavior" />[Mention behavior](/channels/telegram/access-control#mention-behavior)
- <a id="live-stream-preview-message-edits" />[Live stream preview (message edits)](/channels/telegram/messaging#live-stream-preview-message-edits)
- <a id="rich-message-formatting" />[Rich message formatting](/channels/telegram/rich-messages-and-media#rich-message-formatting)
- <a id="native-commands-and-custom-commands" />[Native commands and custom commands](/channels/telegram/messaging#native-commands-and-custom-commands)
- <a id="inline-buttons" />[Inline buttons](/channels/telegram/rich-messages-and-media#inline-buttons)
- <a id="telegram-message-actions-for-agents-and-automation" />[Telegram message actions for agents and automation](/channels/telegram/rich-messages-and-media#telegram-message-actions-for-agents-and-automation)
- <a id="reply-threading-tags" />[Reply threading tags](/channels/telegram/messaging#reply-threading-tags)
- <a id="forum-topics-and-thread-behavior" />[Forum topics and thread behavior](/channels/telegram/messaging#forum-topics-and-thread-behavior)
- <a id="photo-albums-audio-video-and-stickers" />[Photo albums, audio, video, and stickers](/channels/telegram/rich-messages-and-media#photo-albums-audio-video-and-stickers)
- <a id="reaction-notifications" />[Reaction notifications](/channels/telegram/messaging#reaction-notifications)
- <a id="ack-reactions" />[Ack reactions](/channels/telegram/messaging#ack-reactions)
- <a id="config-writes-from-telegram-events-and-commands" />[Config writes from Telegram events and commands](/channels/telegram/messaging#config-writes-from-telegram-events-and-commands)
- <a id="long-polling-vs-webhook" />[Long polling vs webhook](/channels/telegram/transports#long-polling-vs-webhook)
- <a id="limits-and-cli-targets" />[Limits and CLI targets](/channels/telegram/messaging#limits-and-cli-targets)
- <a id="exec-approvals-in-telegram" />[Exec approvals in Telegram](/channels/telegram/rich-messages-and-media#exec-approvals-in-telegram)
- <a id="bot-does-not-respond-to-non-mention-group-messages" />[Bot does not respond to non mention group messages](/channels/troubleshooting-teams-slack-telegram#bot-does-not-respond-to-non-mention-group-messages)
- <a id="bot-not-seeing-group-messages-at-all" />[Bot not seeing group messages at all](/channels/troubleshooting-teams-slack-telegram#bot-not-seeing-group-messages-at-all)
- <a id="commands-work-partially-or-not-at-all" />[Commands work partially or not at all](/channels/troubleshooting-teams-slack-telegram#commands-work-partially-or-not-at-all)
- <a id="startup-reports-unauthorized-token" />[Startup reports unauthorized token](/channels/troubleshooting-teams-slack-telegram#startup-reports-unauthorized-token)
- <a id="polling-or-network-instability" />[Polling or network instability](/channels/troubleshooting-teams-slack-telegram#polling-or-network-instability)

## Configuration reference

Primary reference: [Configuration reference - Telegram](/gateway/config-channels#telegram).

`openclaw doctor --fix` removes retired tuning settings (`timeoutSeconds`, `mediaGroupFlushMs`, `pollingStallThresholdMs`, `retry`, and `errorCooldownMs`).

<Accordion title="High-signal Telegram fields">

- startup/auth: `enabled`, `botToken`, `tokenFile` (must be a regular file; symlinks are rejected), `accounts.*`
- access control: `dmPolicy`, `allowFrom`, `direct.*.tools`, `direct.*.toolsBySender`, `groupPolicy`, `groupAllowFrom`, `groups`, `groups.*.topics.*`, top-level `bindings[]` (`type: "acp"`)
- group introductions: `joinIntro`, `accounts.*.joinIntro` (default: `true`)
- topic defaults: `groups.<chatId>.topics."*"` applies to unmatched forum topics; exact topic IDs override it
- exec approvals: `execApprovals`, `accounts.*.execApprovals`
- command/menu: `commands.native`, `commands.nativeSkills`, `customCommands`
- threading/replies: `replyToMode`, `threadBindings`
- streaming: `streaming` (modes `off | partial | block | progress`), `streaming.preview.toolProgress`
- formatting/delivery: `textChunkLimit`, `streaming.chunkMode`, `richMessages`, `widgets` (opt-in message widgets), `markdown.tables` (`off | bullets | code | block`), `linkPreview`, `responsePrefix`
- media/network: `mediaMaxMb`, `network.autoSelectFamily`, `network.dangerouslyAllowPrivateNetwork`, `proxy`
- custom API root: `apiRoot` (Bot API root only; do not include `/bot<TOKEN>`), `trustedLocalFileRoots` (self-hosted Bot API absolute `file_path` roots)
- webhook: `webhookUrl`, `webhookSecret`, `webhookPath`, `webhookCertPath`, `legacyWebhook` (extra listening port; omitted or `false` uses only the Gateway port)
- actions/capabilities: `capabilities.inlineButtons`, `actions.sendMessage|editMessage|deleteMessage|reactions|sticker|createForumTopic|editForumTopic`
- reactions: `reactionNotifications`, `reactionLevel`
- errors: `errorPolicy`, `silentErrorReplies`
- ingress policy: `beforeChannelIngress` (default: `false`). Set
  `channels.telegram.beforeChannelIngress: true` for an implicit default bot. Explicit accounts
  (including `accounts.default`) need `channels.telegram.accounts.<id>.beforeChannelIngress: true`, even if they use
  the root credentials. A [plugin with conversation access](/plugins/hooks#before-durable-channel-ingress)
  can then see raw updates before Telegram sender checks, including messages from
  senders outside the allowlist. Normal delivery still requires authorization.
- writes/history: `configWrites`, `historyLimit`, `dmHistoryLimit`, `dms.*.historyLimit`

</Accordion>

`mediaMaxMb` sets the media limit; see [limits](/channels/telegram/messaging#limits-and-cli-targets).

<Note>
`channels.telegram.defaultAccount` and account inheritance follow the [shared account schema](/gateway/config-channels/shared-policies#multi-account-all-channels). Omitted account `allowFrom` and `groupAllowFrom` also inherit the channel root, not `accounts.default.*`.
</Note>

## Multi-agent account ownership

Each Telegram account needs an agent that owns it. To bind the default account
to `main`, add this entry to the top-level `bindings` array:

```json5 validate=false
{ agentId: "main", match: { channel: "telegram", accountId: "default" } }
```

Without an owner, that account stays blocked and channel status shows the exact
binding to add; other accounts keep running. Add the binding and restart the
Gateway. When you upgrade an old `agents.list` config, Doctor adds the binding
or reports which one to add. See
[migration repairs](/gateway/doctor/config-migrations#channel-ownership-during-an-update).

## Related

<CardGroup cols={2}>
  <Card title="Pairing" icon="link" href="/channels/pairing">
    Pair a Telegram user to the gateway.
  </Card>
  <Card title="Reactions" icon="thumbs-up" href="/tools/reactions">
    Emoji reaction semantics for the `message` tool.
  </Card>
  <Card title="Groups" icon="users" href="/channels/groups">
    Group and topic allowlist behavior.
  </Card>
  <Card title="Channel routing" icon="route" href="/channels/channel-routing">
    Route inbound messages to agents.
  </Card>
  <Card title="Security" icon="shield" href="/gateway/security">
    Threat model and hardening.
  </Card>
  <Card title="Multi-agent routing" icon="sitemap" href="/concepts/multi-agent">
    Map groups and topics to agents.
  </Card>
  <Card title="Troubleshooting" icon="wrench" href="/channels/troubleshooting">
    Cross-channel diagnostics.
  </Card>
</CardGroup>
