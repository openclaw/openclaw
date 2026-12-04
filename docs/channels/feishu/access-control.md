---
summary: "Feishu DM policy, group policy, mention gating, and how to find chat and user IDs"
read_when:
  - Deciding who may DM the bot or use it in a group
  - Writing a group or sender allowlist
  - Looking up a Feishu `chat_id` or `open_id`
title: "Feishu access control"
sidebarTitle: "Access control"
---

Who can talk to the Feishu bot, the group configuration examples that express those rules, and how to look up the IDs they need.

## Access control

### Direct messages

`channels.feishu.dmPolicy` (default `pairing`) and `channels.feishu.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies). `allowFrom` entries are user `open_id` values (`ou_xxx`).

Approve a pairing request:

```bash
openclaw pairing list feishu
openclaw pairing approve feishu <CODE>
```

### Owner requests after a restart

A Feishu sender whose Open ID is listed in `commands.ownerAllowFrom` can resume interrupted work
after a Gateway restart without linking a personal profile. OpenClaw saves the
original sender and checks that the same account is still configured as an owner
before continuing. Missing requester information still requires a new message.
See [Restart recovery](/gateway/restart-recovery).

### Linked Gateway profiles

An administrator can link a Feishu sender to an existing Gateway profile with
`users.linkChannelIdentity`, using `channelId: "feishu"`, the configured account
ID, and the sender's `open_id` for this bot app. Feishu supplies that `open_id`
on events delivered over the authenticated WebSocket connection or the
signature-verified webhook, so OpenClaw treats it as a verified sender ID. A
`user_id`, `union_id`, display name, or `allowFrom` entry does not establish the
link, and an event without an `open_id` is not treated as a verified sender.

Messages from a linked sender carry that profile as the host-verified requester
and record it as a session participant. A linked profile whose role includes
`operator.admin` also receives channel-owner authority, as on other channels.
Unlinked senders keep their existing channel identity and access. See
[Channel identity links](/concepts/user-model#channel-identity-links).

### Group chats

`channels.feishu.groupPolicy` (default `allowlist`) follows the shared [group policy](/channels/groups#group-policy), with one difference: Feishu `groupAllowFrom` lists group chat IDs (`oc_xxx`), not senders. Under `allowlist`, a group is admitted when it is in `groupAllowFrom` or has an explicit `groups.<chat_id>` entry. Under `disabled`, explicit `groups.<chat_id>` entries do not override the block.

**Mention requirement** (`channels.feishu.requireMention`):

- Default: @mention required, except when the effective group policy is `"open"`; there it defaults to `false` so messages that cannot carry mentions (for example images) still reach the agent.
- Set `true` or `false` explicitly to override; per-group override: `channels.feishu.groups.<chat_id>.requireMention`.
- Broadcast-only `@all` and `@_all` are not treated as bot mentions. A message that mentions both `@all` and the bot directly still counts as a bot mention.

Mentions of other people stay readable in the text sent to the agent,
including when consecutive messages are combined.
The receiving bot's own mention is kept as well. Command matching ignores addressing
without removing it from the agent's context.

If a card action cannot resolve whether its chat is a DM or a group, OpenClaw sends
a refusal to the same chat. Click again later.

### Group history context

`channels.feishu.historyLimit` bounds the automatic group-history context included
with a reply. Set `channels.feishu.accounts.<accountId>.historyLimit` to override
it for one account. If neither is set, OpenClaw uses
`messages.groupChat.historyLimit`, then a default of 50 messages.

The automatic window is capped at 200 messages. Set `0` to disable this extra
context; it does not erase the session transcript.

### Mentions in bot-started threads

Set `requireMentionInBotThreads: false` to accept messages without an @mention in
threads or topics whose root message was sent by this bot. Set it to `true` to
require an @mention in those threads, even when `requireMention` is `false`.
Omitting the setting preserves the existing mention behavior.

```json5
{
  channels: {
    feishu: {
      requireMention: true,
      requireMentionInBotThreads: false,
    },
  },
}
```

Configure the setting at `channels.feishu`, under `accounts.<id>`, or under
`groups.<chat_id>`. The selected group entry takes precedence over the account
setting, which takes precedence over the top-level setting. `groups["*"]` supplies
the group entry when no exact group entry exists, matching `requireMention`.

This applies only to actual threads and topics owned by the current bot. Ordinary
quoted replies, threads started by someone else, and roots that cannot be read or
verified keep the regular mention policy. Group access, sender allowlists, and
bot-message restrictions still apply. Receiving unmentioned group messages also
requires the app's `im:message.group_msg` scope and group message event delivery;
this setting does not change which events Feishu sends.

## Group configuration examples

### Allow all groups, no @mention required

```json5
{
  channels: {
    feishu: {
      groupPolicy: "open", // requireMention defaults to false under "open"
    },
  },
}
```

### Allow all groups, still require @mention

```json5
{
  channels: {
    feishu: {
      groupPolicy: "open",
      requireMention: true,
    },
  },
}
```

### Allow specific groups only

```json5
{
  channels: {
    feishu: {
      groupPolicy: "allowlist",
      // Group IDs look like: oc_xxx
      groupAllowFrom: ["oc_xxx", "oc_yyy"],
    },
  },
}
```

In `allowlist` mode, you can also admit a group by adding an explicit `groups.<chat_id>` entry. Explicit entries do not override `groupPolicy: "disabled"`. Wildcard defaults under `groups.*` configure matching groups, but they do not admit groups by themselves.

```json5
{
  channels: {
    feishu: {
      groupPolicy: "allowlist",
      groups: {
        oc_xxx: {
          requireMention: false,
        },
      },
    },
  },
}
```

### Restrict senders within a group

```json5
{
  channels: {
    feishu: {
      groupPolicy: "allowlist",
      groupAllowFrom: ["oc_xxx"],
      groups: {
        oc_xxx: {
          // User open_ids look like: ou_xxx
          allowFrom: ["ou_user1", "ou_user2"],
        },
      },
    },
  },
}
```

`channels.feishu.groupSenderAllowFrom` sets the same sender allowlist for all groups; a per-group `allowFrom` takes precedence.

With command access groups enabled, group text commands also require authorization. A denied command receives a short explanation. Ask an admin to add your user ID to the selected Feishu account's `allowFrom` list or the group's `allowFrom` list to grant command access.

### Bot-authored messages

Feishu ignores messages authored by other bots by default. To allow bot-to-bot group conversations, grant the app the `im:message.group_at_msg.include_bot:readonly` and `im:message:readonly` scopes, then set `allowBots`:

```json5
{
  channels: {
    feishu: {
      allowBots: true,
    },
  },
}
```

Feishu only delivers bot-authored group events when another bot mentions this bot. Existing group policy, sender allowlists, and mention requirements still apply. OpenClaw drops self-authored messages, mentions the peer bot on every text or card reply, and applies the shared [`channels.defaults.botLoopProtection`](/channels/bot-loop-protection) guard.

<a id="get-groupuser-ids"></a>

## Get group/user IDs

### Group IDs (`chat_id`, format: `oc_xxx`)

Open the group in Feishu/Lark, click the menu icon in the top-right corner, and go to **Settings**. The group ID (`chat_id`) is listed on the settings page.

![Get Group ID](/images/feishu-get-group-id.png)

### User IDs (`open_id`, format: `ou_xxx`)

Start the gateway, send a DM to the bot, then check the logs:

```bash
openclaw logs --follow
```

Look for `open_id` in the log output. You can also check pending pairing requests:

```bash
openclaw pairing list feishu
```
