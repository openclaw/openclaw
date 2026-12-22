---
summary: "Feishu bot overview, features, and configuration"
read_when:
  - You want to connect a Feishu/Lark bot
  - You are configuring the Feishu channel
title: Feishu
---

OpenClaw connects to Feishu/Lark (the all-in-one collaboration platform) through the official `@openclaw/feishu` plugin: bot DMs, group chats, streaming card replies, and Feishu doc/wiki/drive/Bitable tools.

**Status:** production-ready for bot DMs + group chats. WebSocket is the default event transport (no public URL needed); webhook mode is optional.

Webhook mode uses the Gateway HTTP port (normally `18789`) at `/feishu/events`. Older installations may use a separate port. See [Gateway webhook route](/channels/feishu/configuration-reference#gateway-webhook-route) before moving an existing callback.

## What each page covers

- <a id="quick-start" /><a id="inbound-durability" /><a id="run-the-channel-setup-wizard" /><a id="after-setup-completes%2C-restart-the-gateway-to-apply-the-changes" />[Feishu setup](/channels/feishu/setup) — run the setup wizard and choose an event transport.
- <a id="access-control" /><a id="direct-messages" /><a id="group-chats" /><a id="group-configuration-examples" /><a id="allow-all-groups%2C-no-%40mention-required" /><a id="allow-all-groups%2C-still-require-%40mention" /><a id="allow-specific-groups-only" /><a id="restrict-senders-within-a-group" /><a id="bot-authored-messages" /><a id="get-groupuser-ids" /><a id="get-group%2Fuser-ids" /><a id="group-ids-(chat_id%2C-format%3A-oc_xxx)" /><a id="user-ids-(open_id%2C-format%3A-ou_xxx)" /><a id="allow-all-groups-no-@mention-required" /><a id="allow-all-groups-still-require-@mention" /><a id="get-group/user-ids" /><a id="group-ids-chat_id-format-oc_xxx" /><a id="user-ids-open_id-format-ou_xxx" />[Feishu access control](/channels/feishu/access-control) — DM policy, group policy, mention gating, and chat/user ID lookup.
- <a id="troubleshooting" /><a id="bot-does-not-respond-in-group-chats" /><a id="bot-does-not-receive-messages" /><a id="qr-setup-does-not-react-in-the-feishu-mobile-app" /><a id="app-secret-leaked" />[Feishu troubleshooting](/channels/troubleshooting#feishu) — silent bots, missing events, QR setup, and leaked App Secrets.
- <a id="advanced-configuration" /><a id="multiple-accounts" /><a id="message-limits" /><a id="streaming" /><a id="quota-optimization" /><a id="group-session-scope-and-topic-threads" /><a id="feishu-workspace-tools" /><a id="acp-sessions" /><a id="persistent-acp-binding" /><a id="spawn-acp-from-chat" /><a id="multi-agent-routing" />[Feishu advanced configuration](/channels/feishu/advanced-configuration) — multiple accounts, limits, streaming, workspace tools, ACP sessions, and multi-agent routing.
- <a id="per-user-agent-isolation-(dynamic-agent-creation)" /><a id="quick-setup" /><a id="how-it-works" /><a id="configuration-options" /><a id="session-scope" /><a id="typical-multi-user-deployment" /><a id="verification" /><a id="notes" /><a id="per-user-agent-isolation-dynamic-agent-creation" />[Feishu dynamic agents](/channels/feishu/dynamic-agents) — per-user agent isolation with its own workspace per DM sender.
- <a id="configuration-reference" />[Feishu configuration reference](/channels/feishu/configuration-reference) — every `channels.feishu` key with its default.
- <a id="supported-message-types" /><a id="receive" /><a id="send" /><a id="sticker-replies" /><a id="sticker-keyword-search" /><a id="threads-and-replies" />[Feishu message types](/channels/feishu/messaging) — received and sent message types, stickers, and thread replies.

## Common commands

| Command               | Description                               |
| --------------------- | ----------------------------------------- |
| `/status`             | Show bot status                           |
| `/reset`              | Reset the current session                 |
| `/model`              | Show or switch the AI model               |
| `/followup <message>` | Request a separate turn after active work |

<Note>
Feishu/Lark does not support native slash-command menus, so send these as plain text messages.
</Note>

Control commands skip the chat queue, so you can check status or interrupt a running reply. Ordinary messages are handled in order. `/followup` confirms at once that the message is queued.

## Related

- [Channels Overview](/channels) - all supported channels
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) - session routing for messages
- [Reactions](/tools/reactions) - emoji reaction semantics for the `message` tool
- [Security](/gateway/security) - access model and hardening
