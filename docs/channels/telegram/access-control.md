---
summary: "DM policy, group allowlists, mention gating, and per-chat tool policy"
read_when:
  - Deciding who may DM the Telegram bot
  - Allowing a group or forum topic and its senders
  - Turning mention gating on or off for a group
title: "Telegram access control"
sidebarTitle: "Access control"
---

Changes to `dmPolicy`, `allowFrom`, `groupAllowFrom`, and `groupPolicy` apply to
new messages without reconnecting Telegram.

## Access control and activation

### Group bot identity

In groups and forum topics, mention the bot's Telegram handle, such as `@my_bot`, to address the agent. This works even when the agent has a different name.

<Tabs>
  <Tab title="DM policy">
    `channels.telegram.dmPolicy` (default `pairing`) and `channels.telegram.allowFrom` follow the shared [DM policies](/channels/pairing#dm-policies). Telegram specifics:

    - `allowFrom` accepts numeric Telegram user IDs. `telegram:` / `tg:` prefixes are accepted and normalized. Setup asks for numeric IDs only; `openclaw doctor --fix` resolves older `@username` entries to numeric IDs (best-effort, requires a bot token).
    - `dmPolicy: "allowlist"` with empty `allowFrom` passes config validation with a warning, and all DMs are dropped. `openclaw doctor --fix` can recover pairing-store entries into `allowFrom` for allowlist flows. The people it adds can also use native commands in groups, unless `commands.allowFrom` restricts them. If no group list is set, Doctor writes `groupAllowFrom: []`, so `allowFrom` no longer decides who can write in groups. Accounts with their own `allowFrom` get that list as `groupAllowFrom`, so their group access stays the same. To remove someone later, delete them from both lists and have the owner send `/allowlist remove dm <ID> --store --channel telegram --account <account>` (needs `commands.config: true` and `configWrites` not turned off), or Doctor can add them again. With an empty group list, everyone in a group listed by ID can write to the bot, unless the group policy or that group's own settings limit it. To prevent that, keep at least one ID in the list.
    - `dmPolicy: "open"` lets any Telegram account that finds or guesses the bot username command the bot. Use it only for intentionally public bots with tightly restricted tools.
    - In multi-account configs, a restrictive top-level `channels.telegram.allowFrom` still applies: an account-level `allowFrom: ["*"]` alone does not make that account public.
    - To be authorized for both DMs and group commands with one identity, put your numeric user ID in `channels.telegram.allowFrom`. For owner-only commands, `commands.ownerAllowFrom` must contain `telegram:<your user id>`; see [Pairing](/channels/pairing#approve-from-the-cli) for `--owner`.

    Use `channels.telegram.direct.<chatId>.tools` to set the built-in tool policy for one DM. `toolsBySender` selects a sender-specific policy by typed sender key such as `channel:telegram:<userId>` or `id:<userId>`:

```json5
{
  channels: {
    telegram: {
      direct: {
        "*": { tools: { deny: ["write", "edit"] } },
        "603767951": { tools: {} },
      },
    },
  },
}
```

    A matching `toolsBySender` entry replaces `tools` for that DM. An exact chat entry replaces the whole `"*"` entry; it does not inherit wildcard fields. An account-level `direct` map replaces the root one. Global, per-agent, and per-sender tool policies also apply, and a deny in any of them blocks the tool. ACP sessions refuse to run when their runtime cannot enforce the restriction.

    ### Finding your Telegram user ID

    Safer (no third-party bot): with DM policy `pairing`, DM your bot and read `Your Telegram user id` in its pairing reply. You can also run `openclaw logs --follow` and read `senderUserId` in the `telegram pairing request` entry.

    Use your numeric user ID for `allowFrom`, not a phone number, username, chat/group ID, or the bot's ID. Do not open up access just to find it.

    Official Bot API method:

```bash
curl "https://api.telegram.org/bot<bot_token>/getUpdates"
```

    Third-party (less private): `@userinfobot` or `@getidsbot`.

  </Tab>

  <Tab title="Group policy and allowlists">
    Telegram follows the shared [group policy](/channels/groups#group-policy): `channels.telegram.groupPolicy` (`open` / `allowlist` (default) / `disabled`), the `channels.telegram.groups` allowlist (explicit IDs or `"*"`), and `groupAllowFrom` for senders. With no `groups` config, `groupPolicy: "allowlist"` blocks all groups and `groupPolicy: "open"` lets any group pass group-ID checks.

    If `groupAllowFrom` is unset, Telegram falls back to `allowFrom`, not the pairing store.
    `groupAllowFrom` entries should be numeric Telegram user IDs, and `telegram:` / `tg:` prefixes are normalized. Non-numeric entries are ignored. Do not put group or supergroup chat IDs here — negative chat IDs belong under `channels.telegram.groups`.
    In multi-account configs, root `channels.telegram.groups` is the shared default for accounts that omit `groups`. An account-level `groups` map replaces the root map for that account. An explicit empty account map (`groups: {}`) keeps that account isolated from the shared groups.
    Practical pattern for one-owner bots: set your user ID in `channels.telegram.allowFrom`, leave `groupAllowFrom` unset, and allow the target groups under `channels.telegram.groups`.

    Owner-only group setup:

```json5
{
  channels: {
    telegram: {
      enabled: true,
      dmPolicy: "pairing",
      allowFrom: ["<YOUR_TELEGRAM_USER_ID>"],
      groupPolicy: "allowlist",
      groups: {
        "<GROUP_CHAT_ID>": {
          requireMention: true,
        },
      },
    },
  },
}
```

    Test from the group with `/status@<bot_username>`, then `@<bot_username> ping`. If only the command gets a reply, check [privacy mode](/channels/telegram/setup#privacy-mode-and-group-visibility). Plain group messages do not trigger the bot while `requireMention: true`.

    Allow any member in one specific group:

```json5
{
  channels: {
    telegram: {
      groups: {
        "-1001234567890": {
          groupPolicy: "open",
          requireMention: false,
        },
      },
    },
  },
}
```

    Allow only specific users inside one specific group:

```json5
{
  channels: {
    telegram: {
      groups: {
        "-1001234567890": {
          requireMention: true,
          allowFrom: ["8734062810", "745123456"],
        },
      },
    },
  },
}
```

    <Warning>
      Common mistake: `groupAllowFrom` is not a group allowlist.

      - Negative Telegram group/supergroup chat IDs (`-1001234567890`) go under `channels.telegram.groups`.
      - Telegram user IDs (`8734062810`) go under `groupAllowFrom` to limit which people inside an allowed group can trigger the bot.
      - Use `groupAllowFrom: ["*"]` only to let any member of an allowed group talk to the bot.

    </Warning>

  </Tab>

  <Tab title="Mention behavior">
    Group replies require a native `@botusername` mention or a configured mention pattern by default; see [Mention gating](/channels/groups#mention-gating-default). `/activation always` and `/activation mention` change session state only. Use config for persistence:

```json5
{
  channels: {
    telegram: {
      groups: {
        "*": { requireMention: false },
      },
    },
  },
}
```

    To keep mentions required in the group but allow ordinary messages in forum topics created by this bot, set `requireMentionInBotThreads: false`:

```json5
{
  channels: {
    telegram: {
      groups: {
        "-1001234567890": {
          requireMention: true,
          requireMentionInBotThreads: false,
        },
      },
    },
  },
}
```

    Set it to `true` to require a mention in those topics, even when `requireMention` is `false` or the message replies to the bot. A topic's value overrides the group's.

    Telegram must deliver ordinary group messages for `false` to work: disable privacy mode or make the bot a group admin. See [Privacy mode and group visibility](/channels/telegram/setup#privacy-mode-and-group-visibility). See [Bot-created forum topics](/channels/telegram/messaging#bot-created-forum-topics) for which topics count.

    A group message that does not mention the bot is kept in the group's history but starts no agent turn. Set `ingest: true` on a group or topic to also send those messages to the `message:received` hook:

```json5
{
  channels: {
    telegram: {
      groups: {
        "-1001234567890": {
          requireMention: true,
          ingest: true,
        },
      },
    },
  },
}
```

    When `requireMention` is on and a group message contains audio but no text, OpenClaw transcribes it to check for a mention. Set `disableAudioPreflight: true` to skip this:

```json5
{
  channels: {
    telegram: {
      groups: {
        "-1001234567890": {
          requireMention: true,
          disableAudioPreflight: true,
        },
      },
    },
  },
}
```

    A topic that leaves `ingest` or `disableAudioPreflight` unset uses the group's value.

    `historyLimit` (default 50) sets how much group history the agent sees; see [Retained group history](/channels/telegram/messaging#retained-group-history).

    Getting the group chat ID: forward a group message to `@userinfobot` / `@getidsbot`, read `chat.id` from `openclaw logs --follow`, inspect Bot API `getUpdates`, or (once the group is allowed) run `/whoami@<bot_username>`.

  </Tab>
</Tabs>
