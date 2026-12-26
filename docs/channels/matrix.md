---
summary: "Matrix support status, setup, and configuration examples"
read_when:
  - Setting up Matrix in OpenClaw
  - Configuring Matrix E2EE and verification
title: "Matrix"
---

Matrix is a downloadable channel plugin (`@openclaw/matrix`) built on the official `matrix-js-sdk`. It supports DMs, rooms, threads, media, reactions, polls, location, and E2EE.

- E2EE needs the Matrix SDK's native crypto bindings for your platform.
- Most `openclaw matrix` commands need the local Gateway stopped. See [Encryption and verification](/channels/matrix/encryption#encryption-and-verification).
- If Matrix refuses to start after a crash, see [Recover a blocked account](/channels/matrix/encryption#recover-a-blocked-account).
- With PostgreSQL state storage, move existing Matrix data with [database port](/gateway/postgresql#migrate-an-existing-installation). Changing the config alone does not move it. Keep the Matrix plugin installed, even for disabled accounts, so backups and updates include this data.

<CardGroup cols={3}>
  <Card title="Setup" icon="download" href="/channels/matrix/setup">
    Install the plugin and connect a homeserver account.
  </Card>
  <Card title="Encryption" icon="lock" href="/channels/matrix/encryption">
    Enable E2EE and verify the gateway device.
  </Card>
  <Card title="Matrix migration" icon="arrows-rotate" href="/channels/matrix-migration">
    Encrypted-state recovery limits and the upgrade flow.
  </Card>
</CardGroup>

## What each page covers

- <a id="install" /><a id="setup" /><a id="interactive-setup" /><a id="minimal-config" /><a id="auto-join" /><a id="group-join-introductions" /><a id="allowlist-target-formats" /><a id="account-id-normalization" /><a id="cached-credentials" /><a id="environment-variables" /><a id="configuration-example" />[Matrix setup](/channels/matrix/setup) — install the plugin, point it at a homeserver, choose auth, and control invites and allowlists.
- <a id="bot-to-bot-rooms" /><a id="context-visibility" /><a id="dm-and-room-policy" /><a id="slash-commands" />[Matrix access control](/channels/matrix/access-control) — DM and room policy, allowlists, bot-to-bot traffic, context visibility, and command authorization.
- <a id="streaming-previews" /><a id="voice-messages" /><a id="reactions" />[Matrix message behavior](/channels/matrix/messaging) — streaming previews, inbound voice-note transcription, and reactions.
- <a id="reply-controls-and-presentations" /><a id="approval-metadata" /><a id="self-hosted-push-rules-for-quiet-finalized-previews" /><a id="exec-approvals" />[Matrix rich messages and approvals](/channels/matrix/rich-messages) — structured reply controls, approval event metadata, and exec approval prompts.
- <a id="encryption-and-verification" /><a id="enable-encryption" /><a id="status-and-trust-signals" /><a id="verify-this-device-with-a-recovery-key" /><a id="bootstrap-or-repair-cross-signing" /><a id="room-key-backup" /><a id="listing%2C-requesting%2C-and-responding-to-verifications" /><a id="multi-account-notes" /><a id="listing-requesting-and-responding-to-verifications" /><a id="startup-behavior" /><a id="verification-notices" /><a id="deleted-or-invalid-matrix-device" /><a id="device-hygiene" /><a id="crypto-store" />[Matrix encryption and verification](/channels/matrix/encryption) — E2EE setup, device verification, cross-signing repair, room-key backup, and crypto-store layout.
- <a id="threads" /><a id="session-routing-(sessionscope)" /><a id="reply-threading-(threadreplies)" /><a id="thread-inheritance-and-slash-commands" /><a id="acp-conversation-bindings" /><a id="thread-binding-config" /><a id="history-context" /><a id="session-routing-sessionscope" /><a id="reply-threading-threadreplies" />[Matrix threads and sessions](/channels/matrix/threads-and-sessions) — session routing, reply threading, ACP conversation bindings, and room history context.
- <a id="profile-management" /><a id="direct-room-repair" /><a id="multi-account" /><a id="private%2Flan-homeservers" /><a id="proxying-matrix-traffic" /><a id="target-resolution" /><a id="private/lan-homeservers" />[Matrix accounts and homeservers](/channels/matrix/accounts-and-homeservers) — multi-account layout, private/LAN homeservers, proxies, profiles, direct-room repair, and target resolution.

## Configuration reference

Use full Matrix user IDs in `groupAllowFrom`, `dm.allowFrom`, and `groups.<room>.users`, and room IDs or aliases as `groups` keys. Names are ignored unless you set `dangerouslyAllowNameMatching: true`. See [Allowlist target formats](/channels/matrix/setup#allowlist-target-formats).

### Account and connection

| Key                                      | Default | Description                                                                        |
| ---------------------------------------- | ------- | ---------------------------------------------------------------------------------- |
| `enabled`                                | -       | Turn the channel on or off.                                                        |
| `name`                                   | -       | Display label for the account.                                                     |
| `defaultAccount`                         | -       | Preferred account ID when several are configured.                                  |
| `accounts`                               | -       | Per-account overrides. Accounts inherit top-level `channels.matrix` values.        |
| `homeserver`                             | -       | Homeserver URL, for example `https://matrix.example.org`.                          |
| `network.dangerouslyAllowPrivateNetwork` | `false` | Allow `localhost`, LAN or Tailscale IPs, and internal hostnames.                   |
| `proxy`                                  | -       | HTTP(S) proxy URL for Matrix traffic. Can be set per account.                      |
| `userId`                                 | -       | Full Matrix user ID (`@bot:example.org`).                                          |
| `accessToken`                            | -       | Access token. Plaintext or [SecretRef](/gateway/secrets) (env, file, exec, store). |
| `password`                               | -       | Login password. Plaintext or SecretRef.                                            |
| `deviceId`                               | -       | Explicit Matrix device ID.                                                         |
| `deviceName`                             | -       | Device name used at password login.                                                |
| `avatarUrl`                              | -       | Bot avatar URL.                                                                    |
| `initialSyncLimit`                       | -       | Maximum number of events fetched during startup sync.                              |

### Encryption

| Key                                | Default                           | Description                                                                            |
| ---------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------- |
| `encryption`                       | `false`                           | Turn on E2EE.                                                                          |
| `startupVerification`              | `"if-unverified"` when E2EE is on | Request self-verification at startup when this device is unverified. `"off"` stops it. |
| `startupVerificationCooldownHours` | `24`                              | Hours before the next automatic request.                                               |

### Access and policy

`openclaw config validate` warns when `dm.allowFrom` is missing entries that `dm.policy` needs. For `"open"`, add `"*"` to let everyone DM, or use `"allowlist"` to admit only the listed users. For `"allowlist"`, add Matrix user IDs.

| Key                            | Default       | Description                                                                                                                                                                                                             |
| ------------------------------ | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `groupPolicy`                  | `"allowlist"` | `"open"`, `"allowlist"`, or `"disabled"`.                                                                                                                                                                               |
| `groupAllowFrom`               | -             | User IDs allowed in rooms.                                                                                                                                                                                              |
| `mentionPatterns`              | -             | Limits where [configured mention patterns](/channels/groups#scope-configured-mention-patterns) apply: `{ mode: "allow"\|"deny", allowIn: [roomId], denyIn: [roomId] }`. `matrix.to` mentions must visibly name the bot. |
| `dm.enabled`                   | `true`        | `false` ignores all DMs.                                                                                                                                                                                                |
| `dm.policy`                    | `"pairing"`   | `"pairing"`, `"allowlist"`, `"open"`, or `"disabled"`. Does not affect invites; see `autoJoin`.                                                                                                                         |
| `dm.allowFrom`                 | -             | User IDs allowed in DMs.                                                                                                                                                                                                |
| `dm.sessionScope`              | `"per-user"`  | `"per-user"` or `"per-room"`.                                                                                                                                                                                           |
| `dm.threadReplies`             | -             | DM-only override for `threadReplies`.                                                                                                                                                                                   |
| `allowBots`                    | -             | Accept messages from other configured Matrix bot accounts: `true` or `"mentions"`.                                                                                                                                      |
| `allowlistOnly`                | -             | `true` turns every DM policy except `"disabled"`, and `"open"` group policies, into `"allowlist"`.                                                                                                                      |
| `dangerouslyAllowNameMatching` | -             | `true` also matches display names and joined-room names in allowlists.                                                                                                                                                  |
| `autoJoin`                     | `"off"`       | `"always"`, `"allowlist"`, or `"off"`. Applies to every invite, including DMs.                                                                                                                                          |
| `autoJoinAllowlist`            | -             | Room IDs, aliases, or `*` accepted when `autoJoin` is `"allowlist"`. Other entries are ignored with a warning.                                                                                                          |
| `contextVisibility`            | `"all"`       | Supplemental context: `"all"`, `"allowlist"`, or `"allowlist_quote"`.                                                                                                                                                   |

### Reply behavior

| Key                       | Default     | Description                                                                                                                                                                |
| ------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `joinIntro`               | `true`      | Introduce the bot when it joins an allowed room.                                                                                                                           |
| `replyToMode`             | `"off"`     | `"off"`, `"first"`, `"all"`, or `"batched"`.                                                                                                                               |
| `threadReplies`           | `"inbound"` | `"off"`, `"inbound"`, or `"always"`.                                                                                                                                       |
| `threadBindings`          | -           | Overrides for [thread-bound sessions](/channels/matrix/threads-and-sessions#thread-binding-config).                                                                        |
| `streaming.mode`          | `"off"`     | `"off"`, `"partial"`, `"quiet"`, or `"progress"`. See [Streaming previews](/channels/matrix/messaging#streaming-previews) for `preview`, `progress`, and `block.coalesce`. |
| `streaming.block.enabled` | `false`     | Keep completed assistant blocks as separate messages.                                                                                                                      |
| `streaming.chunkMode`     | `"length"`  | `"length"` splits by character count, `"newline"` at line boundaries.                                                                                                      |
| `textChunkLimit`          | `4000`      | Maximum characters per outbound message.                                                                                                                                   |
| `markdown`                | -           | Markdown rendering config for outbound text.                                                                                                                               |
| `responsePrefix`          | -           | Text added before outbound replies.                                                                                                                                        |
| `historyLimit`            | `0`         | Recent room messages included when the agent is triggered. Falls back to `messages.groupChat.historyLimit`.                                                                |
| `mediaMaxMb`              | `20`        | Media size limit in MB, inbound and outbound.                                                                                                                              |

### Missing attachments

When a non-queued reply includes text and an attachment download returns 404, OpenClaw sends the text with a `[File not found. Send a working link or attach the file directly.]` notice and reports the delivery as partial instead of losing the text. Later working attachments in the same reply still send, in order. If there is no text and no attachment can be delivered, no notice is sent, so a reply with no visible content does not appear in the room. Queued deliveries keep their existing behavior: the raw download error surfaces and the queue can retry the whole delivery. A non-queued delivery interrupted partway (for example by a restart) cannot replay the remaining attachments, because no durable plan is stored for it; resend the reply if the rest is still needed.

### Reaction settings

| Key                     | Default            | Description                                                                   |
| ----------------------- | ------------------ | ----------------------------------------------------------------------------- |
| `ackReaction`           | -                  | Acknowledgement reaction for this channel or account.                         |
| `ackReactionScope`      | `"group-mentions"` | `"group-mentions"`, `"group-all"`, `"direct"`, `"all"`, `"none"`, or `"off"`. |
| `reactionNotifications` | `"own"`            | Tell the agent about reactions to its messages (`"own"`), or not (`"off"`).   |

### Tooling and per-room overrides

`actions` turns tool groups on or off: `messages`, `reactions`, `pins`, `profile`, `memberInfo`, `channelInfo`, `verification`.

`groups` holds per-room settings (`rooms` is a legacy alias):

| Key                               | Description                                                                |
| --------------------------------- | -------------------------------------------------------------------------- |
| `groups.<room>.account`           | Use this inherited entry only for one account.                             |
| `groups.<room>.enabled`           | `false` blocks the room, even with `groupPolicy: "open"`.                  |
| `groups.<room>.requireMention`    | Require a mention in this room.                                            |
| `groups.<room>.allowBots`         | `true` or `"mentions"`.                                                    |
| `groups.<room>.botLoopProtection` | [Bot loop protection](/channels/bot-loop-protection) budget.               |
| `groups.<room>.users`             | Senders allowed in this room.                                              |
| `groups.<room>.tools`             | Tool allow and deny lists.                                                 |
| `groups.<room>.autoReply`         | `true` turns mention requirements off for the room; `false` turns them on. |
| `groups.<room>.skills`            | Skill filter.                                                              |
| `groups.<room>.systemPrompt`      | Extra system prompt text.                                                  |

### Exec approval settings

See [Exec approvals](/channels/matrix/rich-messages#exec-approvals) for `execApprovals.enabled`, `approvers`, `target`, `agentFilter`, and `sessionFilter`.

## Related

- [Channels Overview](/channels) - all supported channels
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Groups](/channels/groups) - group chat behavior and mention gating
- [Channel routing](/channels/channel-routing) - session routing for messages
- [Security](/gateway/security) - access model and hardening
