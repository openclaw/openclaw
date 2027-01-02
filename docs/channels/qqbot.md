---
summary: "QQ Bot setup, config, and usage"
read_when:
  - You want to connect OpenClaw to QQ
  - You need QQ Bot credential setup
  - You want QQ Bot group or private chat support
title: QQ bot
---

The QQ Bot plugin connects OpenClaw to QQ through the official QQ Bot API.

| Chat type     | Support                           |
| ------------- | --------------------------------- |
| Private (C2C) | Text, images, voice, video, files |
| Group         | Text, images, voice, video, files |
| Guild channel | Text and remote-URL images only   |

Reactions and threads are not supported.

## Install

```bash
openclaw plugins install npm:@tencent-connect/openclaw-qqbot
```

If the bot was installed as `@openclaw/qqbot` under plugin id `qqbot`,
`openclaw plugins update qqbot` and `openclaw update` rewrite it to
`@tencent-connect/openclaw-qqbot` under plugin id `openclaw-qqbot`. Channel
config stays under `channels.qqbot`.

## Setup

1. Go to the [QQ Open Platform](https://q.qq.com/) and scan the QR code with your
   phone QQ to register / log in.
2. Click **Create Bot** to create a new QQ bot.
3. Find **AppID** and **AppSecret** on the bot's settings page and copy them.

<Note>
Save the AppSecret before leaving the QQ Open Platform page; otherwise, you will need to regenerate it.
</Note>

4. Add the channel:

```bash
openclaw channels add --channel qqbot --token "AppID:AppSecret"
```

5. Check `openclaw channels status --probe`; start the Gateway if it is offline. Config changes follow [hot reload](/gateway/configuration/hot-reload).

Interactive setup:

```bash
openclaw channels add
```

The wizard can also bind the bot by QR code instead of AppID and AppSecret. Scan
the code with the phone app tied to the QQ Bot.

<a id="inbound-durability" />

Received messages survive a Gateway restart. A crash at the wrong moment can make
the agent process a message twice.

## Configure

Minimal config:

```json5
{
  channels: {
    qqbot: {
      enabled: true,
      dmPolicy: "open",
      allowFrom: ["openclaw:approval-disabled"],
      appId: "YOUR_APP_ID",
      clientSecret: "YOUR_APP_SECRET",
    },
  },
}
```

These examples keep direct messages open with `dmPolicy: "open"` while the
`openclaw:approval-disabled` marker leaves native approval actions disabled.
To enable those actions, replace the marker with specific approver QQ OpenIDs.

For the top-level account, the AppSecret can come from the
`QQBOT_CLIENT_SECRET` environment variable. Set `appId` in the config:
with only `QQBOT_APP_ID` set, the account may not start.

Use a [SecretRef](/gateway/secrets/secretref-contract) to keep the AppSecret out
of the channel config. For an environment-backed secret:

```json5
{
  channels: {
    qqbot: {
      enabled: true,
      dmPolicy: "open",
      allowFrom: ["openclaw:approval-disabled"],
      appId: "YOUR_APP_ID",
      clientSecret: {
        source: "env",
        provider: "default",
        id: "QQBOT_CLIENT_SECRET",
      },
    },
  },
}
```

For a file-backed AppSecret, configure a `singleValue` file provider:

```json5
{
  secrets: {
    providers: {
      qqbot_secret: {
        source: "file",
        path: "/path/to/qqbot-secret.txt",
        mode: "singleValue",
      },
    },
  },
  channels: {
    qqbot: {
      enabled: true,
      dmPolicy: "open",
      allowFrom: ["openclaw:approval-disabled"],
      appId: "YOUR_APP_ID",
      clientSecret: { source: "file", provider: "qqbot_secret", id: "value" },
    },
  },
}
```

Notes:

- `openclaw channels add --channel qqbot --token-file ...` sets the AppSecret
  only; set `appId` in the config too. Run
  `openclaw doctor --fix` afterward.
- After `openclaw channels add`, check who is in `allowFrom`.
- `clientSecret` accepts plaintext or an environment-, file-, exec-, or
  store-backed SecretRef. `openclaw doctor --fix` converts an old
  `clientSecretFile` setting. Check its output for changes to `allowFrom`.
- Named accounts need their own `appId` and `clientSecret`.

### Streaming

```json5
{
  channels: {
    qqbot: {
      streaming: {
        mode: "partial", // "partial" or "off"
      },
    },
  },
}
```

- Streaming works only in DMs. Setup turns it on; without a `streaming` setting,
  it's off.
- `openclaw doctor --fix` moves older streaming settings to `streaming.mode`.
  Check its output for changes to `allowFrom`.
- `/bot-streaming on|off` toggles the same config from a DM.

### Access policy

- `allowFrom` lists the people who can message the bot directly, approve
  requests and run admin commands. `dmPolicy` (`open` | `allowlist` | `pairing`
  | `disabled`) controls who else can message it. List user IDs here, not access
  groups.
- `directSenderAllowFrom` lists people who can message the bot directly. The list
  doesn't let them approve requests or run admin commands. Access groups such as
  `accessGroup:team` work here. The list applies only with
  `dmPolicy: "pairing"`. Anyone who isn't on either list or already paired gets a
  pairing code. Each account needs its own list.
- When it moves an older config, `openclaw doctor --fix` puts people who could
  message the bot but shouldn't approve requests in `directSenderAllowFrom`, and
  sets `dmPolicy: "pairing"`. If that would let in someone who was paired
  earlier but isn't on the old list, or if there may be old pairings, Doctor
  leaves `dmPolicy` as it is. People in `directSenderAllowFrom` then can't message
  the bot until you check the old pairings and set `dmPolicy: "pairing"`.
  `openclaw doctor` lists them and shows the steps.
- To go back to an OpenClaw version before 2026.8.1, restore the full backup from
  before the update. The old config alone isn't enough, and those versions don't
  start with `dmPolicy: "pairing"`. See
  [Downgrade](/cli/update/repair-and-recovery#downgrade).
- `groupAllowFrom` lists the groups where the bot answers, by group OpenID.
  `groupPolicy` (`open` | `allowlist` | `disabled`) controls whether the list
  applies. Without `groupPolicy`, the list applies once it has an entry; without
  any entry, the bot answers in every group.
- `groupSenderAllowFrom` lists the people who can use the bot in those groups,
  including commands such as `/stop`. It doesn't let them approve requests.
  The bot ignores everyone else there, except for `/bot-help`, `/bot-ping` and
  `/bot-version`. An empty list lets no one in. While it's set, the bot
  no longer adds earlier group messages to the current one. Each account needs
  its own list.
- In older versions, `groupAllowFrom` listed people. `openclaw doctor --fix`
  moves them to `groupSenderAllowFrom`, so the same people can use the bot.
- OpenClaw versions without `groupSenderAllowFrom` ignore it. Before you go back
  to one, set `groupPolicy: "disabled"`, or everyone in a group can use the bot.
- If you restore an older config after moving to QQBot 2, Doctor may not convert
  its lists again. Run `openclaw doctor` before you start the Gateway. It warns
  if everyone in a group can use the bot. Then check each account:
  - If `groupPolicy` is `"allowlist"` or not set, and `groupAllowFrom` names
    people, move them to `groupSenderAllowFrom`. If there's no `groupAllowFrom`,
    copy the people from `allowFrom`. Skip this if the list contains `"*"`.
  - After moving or copying a list, remove `groupPolicy`.
  - Keep only people in `allowFrom` who may also approve requests.
- `contextVisibility` controls whose quoted messages the agent sees: `"all"`
  (default), `"allowlist"`, or `"allowlist_quote"`. See [Groups](/channels/groups#context-visibility-and-allowlists).
- "Auth: allowlist" slash commands require an explicit non-wildcard entry in
  `allowFrom`, also in groups, regardless of
  `dmPolicy` / `groupPolicy` — see [Slash commands](#slash-commands).

### Multi-account setup

Run multiple QQ bots under a single OpenClaw instance:

```json5
{
  channels: {
    qqbot: {
      enabled: true,
      dmPolicy: "open",
      allowFrom: ["openclaw:approval-disabled"],
      appId: "111111111",
      clientSecret: { source: "env", provider: "default", id: "QQBOT_DEFAULT_SECRET" },
      accounts: {
        bot2: {
          enabled: true,
          dmPolicy: "open",
          allowFrom: ["openclaw:approval-disabled"],
          appId: "222222222",
          clientSecret: { source: "env", provider: "default", id: "QQBOT_BOT2_SECRET" },
        },
      },
    },
  },
}
```

If one account's secret cannot be resolved at startup, only that account is
unavailable. Malformed references and unknown secret providers stop startup. See
[Secrets runtime model](/gateway/secrets/runtime-model).

`channels.qqbot.enabled: false` turns off every account. To run only named
accounts:

1. If `channels.qqbot` has a top-level `appId` or `clientSecret`, save it
   somewhere safe, then remove it.
2. If `QQBOT_APP_ID` is set for the Gateway, remove it. Otherwise the top-level
   account may start again.
3. Set `channels.qqbot.enabled` to `true` and restart the Gateway.

Add a second bot via CLI:

```bash
openclaw channels add --channel qqbot --account bot2 --token "222222222:secret-of-bot-2"
```

### Group chats

Group support uses QQ group OpenIDs, not display names. Add the bot to a
group, then mention it or configure the group to run without a mention.

```json5
{
  channels: {
    qqbot: {
      groupPolicy: "allowlist",
      groupAllowFrom: ["GROUP_OPENID"],
      groups: {
        "*": {
          requireMention: true,
          historyLimit: 50,
          toolPolicy: "none",
        },
        GROUP_OPENID: {
          name: "Release room",
          requireMention: false,
          ignoreOtherMentions: true,
          historyLimit: 20,
          prompt: "Keep replies short and operational.",
        },
      },
    },
  },
}
```

`groups["*"]` sets defaults for every group; a concrete `groups.GROUP_OPENID`
entry overrides those defaults for one group. Group settings:

| Field                 | Default          | Description                                                                                    |
| --------------------- | ---------------- | ---------------------------------------------------------------------------------------------- |
| `requireMention`      | `true`           | Require an `@`-mention before the bot replies.                                                 |
| `ignoreOtherMentions` | `false`          | Drop messages that mention someone else but not the bot.                                       |
| `historyLimit`        | `50`             | Recent non-mention messages kept as context for the next mentioned turn. `0` disables history. |
| `toolPolicy`          | `restricted`     | Tools for the whole group: `full` (all tools) or `none`. See the note on `restricted` below.   |
| `name`                | openid prefix    | Friendly label used in logs and group context.                                                 |
| `prompt`              | built-in default | Per-group behavior prompt appended to the agent context.                                       |

Older configs use `tools` and `toolsBySender` for groups. Run `openclaw doctor --fix` to migrate them to `toolPolicy`. Policies it can't map exactly become `none`, which turns off tools for messages in that group. Automations created in that group then fail, even ones that only send text. To keep them, recreate them in another chat, or allow all tools for that group only: set `toolPolicy: "full"` under its own ID, and under the lowercase ID too if it has uppercase letters. Under `"*"`, `full` would apply to every group without its own policy.

`toolPolicy: "restricted"`, also the default, doesn't block any tools with plugin versions 2.0.1 to 2.0.5. Set `none` for groups that shouldn't use tools.

Plugin versions 2.0.3 and 2.0.5 look up a group's `toolPolicy` by its lowercase ID. If the ID has uppercase letters, put the policy under the lowercase ID too, and keep the group's other settings under the original ID:

```json5
{
  channels: {
    qqbot: {
      groups: {
        "0123ABCD": { requireMention: false, toolPolicy: "none" },
        "0123abcd": { toolPolicy: "none" },
      },
    },
  },
}
```

You can also set `toolPolicy` under `"*"` for every group. When Doctor migrates an older `tools` limit to `none`, it adds the policy under the lowercase ID too. If it turns tools off under `"*"`, it does the same with `full` for groups that were allowed all tools. If that entry already has its own policy or can't be read, Doctor leaves it alone and names it.

`commandLevel` is no longer supported, and Doctor removes it. If a group used
`safety` or `strict`, the people who can use commands now get the answer in the
group instead of being sent to a private chat. Everyone in the group can read
these answers, including longer ones such as `/context`. If the list of those people
(`commands.allowFrom`, or `allowFrom` when that isn't set) is empty or contains
`"*"` or an access group, Doctor sets `groupPolicy: "disabled"` for that account.
It does the same if `commands.allowFrom` isn't set and `groupSenderAllowFrom`
lists someone who isn't in `allowFrom`.
Check your group settings before you turn groups back on.

When several people post in a group at once, the agent can receive those messages
as one turn. Slash commands run one by one.

### Voice (STT / TTS)

Plugin settings win over the shared ones:

| Setting | Plugin-specific                                          | Framework fallback                               |
| ------- | -------------------------------------------------------- | ------------------------------------------------ |
| STT     | `channels.qqbot.stt`                                     | first audio-capable `tools.media.models[]` entry |
| TTS     | `channels.qqbot.tts`, `channels.qqbot.accounts.<id>.tts` | `tts`                                            |

```json5
{
  channels: {
    qqbot: {
      stt: {
        provider: "your-provider",
        model: "your-stt-model",
      },
      tts: {
        provider: "your-provider",
        model: "your-tts-model",
        voice: "your-voice",
      },
      accounts: {
        "qq-main": {
          tts: {
            providers: {
              openai: { voice: "shimmer" },
            },
          },
        },
      },
    },
  },
}
```

Set `enabled: false` on either to disable. Account-level TTS overrides use the
same shape as `tts` and deep-merge over channel/global TTS config.

STT requests time out after 60 seconds by default. Change it with
`models.providers.<id>.timeoutSeconds`, or `timeoutSeconds` on the
`tools.media.models[]` entry.

When TTS is configured, `[[audio_as_voice]]` in a plain-text reply sends a native
QQ voice message.

Outbound audio upload/transcode behavior can also be tuned with
`channels.qqbot.audioFormatPolicy`:

- `sttDirectFormats`
- `uploadDirectFormats`
- `transcodeEnabled`

## Target formats

| Format                     | Description        |
| -------------------------- | ------------------ |
| `qqbot:c2c:OPENID`         | Private chat (C2C) |
| `qqbot:group:GROUP_OPENID` | Group chat         |
| `qqbot:channel:CHANNEL_ID` | Guild channel      |

<Note>
Each bot has its own set of user OpenIDs. An OpenID received by Bot A **cannot** be used to send messages via Bot B.
</Note>

## Slash commands

| Command              | Auth      | Scope        | Description                                                                   |
| -------------------- | --------- | ------------ | ----------------------------------------------------------------------------- |
| `/bot-ping`          | —         | any          | Latency test                                                                  |
| `/bot-help`          | —         | any          | List all commands                                                             |
| `/bot-me`            | —         | private only | Show the sender's QQ user ID (openid) for `allowFrom` setup                   |
| `/bot-version`       | —         | any          | Show the OpenClaw framework version and plugin version                        |
| `/bot-upgrade`       | —         | private only | Show the QQBot upgrade guide link                                             |
| `/bot-approve`       | allowlist | private only | Manage command-execution approval config (on / off / always / reset / status) |
| `/bot-logs`          | allowlist | private only | Export recent gateway logs as a file                                          |
| `/bot-clear-storage` | allowlist | private only | Delete cached downloads under the QQBot media directory                       |
| `/bot-streaming`     | allowlist | private only | Toggle C2C streaming replies                                                  |
| `/bot-group-allways` | allowlist | private only | Toggle the default group activation mode (mention-required vs. always-on)     |

Append `?` to any command for usage help (for example `/bot-upgrade ?`).

"Auth: allowlist" commands additionally require the sender's openid in an
explicit non-wildcard `allowFrom` list, also in groups. A wildcard
`allowFrom: ["*"]` permits chat but not these commands.

Native exec approvals are enabled by default, and approval buttons follow the same
allowlist. Everyone it names can approve and use these commands, and so can
everyone in `commands.ownerAllowFrom`.

## Media and storage

QQ Bot media is stored under `~/.openclaw/media/qqbot` (honoring `OPENCLAW_HOME`
when set). `/bot-clear-storage` deletes cached downloads.

## Troubleshooting

- **Gateway does not start / no inbound messages:** verify `appId` and
  `clientSecret` are correct and the bot is enabled on the QQ Open Platform.
  A missing credential surfaces as "QQBot not configured (missing appId or
  clientSecret)".
- **Setup with `--token-file` still shows unconfigured:** `--token-file` only
  sets the AppSecret. Set `appId` in the config too.
- **Proactive messages not arriving:** QQ may block bot-initiated messages if
  the user has not interacted recently.
- **Bot replies "gone to Mars":** correct `appId` and `clientSecret`, then
  check `openclaw channels status --probe` after
  [hot reload](/gateway/configuration/hot-reload).
- **Voice not transcribed:** configure `channels.qqbot.stt` or
  `tools.media.audio`, and check that the provider is reachable.

## Related

- [Pairing](/channels/pairing)
- [Groups](/channels/groups)
- [Channel troubleshooting](/channels/troubleshooting)
