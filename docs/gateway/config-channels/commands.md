---
summary: "The commands.* block: native and text command surfaces, bash, config writes, and owner allowlists"
read_when:
  - Enabling or disabling a chat command surface
  - Restricting who may run commands on a channel
  - Auditing `/config`, `/mcp`, `/plugins`, or `!` bash access
title: "Configuration — chat commands"
---

`commands.*` controls which chat commands are available and who can use them. For the commands themselves, see [Slash commands](/tools/slash-commands).

## Commands (chat command handling)

```json5
{
  commands: {
    native: "auto", // register native commands when supported
    nativeSkills: "auto", // register native skill commands when supported
    text: true, // parse /commands in chat messages
    bash: false, // allow ! (alias: /bash)
    bashForegroundMs: 2000,
    config: false, // allow /config
    mcp: false, // allow /mcp
    plugins: false, // allow /plugins
    debug: false, // allow /debug
    restart: true, // allow /restart + external SIGUSR2 restart requests
    ownerAllowFrom: ["discord:123456789012345678"],
    allowFrom: {
      "*": ["user1"],
      discord: ["user:123"],
    },
  },
}
```

<a id="command-details" />

| Key              | Default  | Description                                                                                                                                 |
| ---------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `native`         | `"auto"` | Register native commands. `"auto"` turns them on for Discord and Telegram, off for Slack.                                                   |
| `nativeSkills`   | `"auto"` | Same, for skill commands.                                                                                                                   |
| `text`           | `true`   | Parse `/commands` in messages. The message must start with `/` and contain only the command.                                                |
| `bash`           | `false`  | Allow `! <cmd>` to run a host shell command. Also requires `tools.elevated.enabled` and the sender in `tools.elevated.allowFrom.<channel>`. |
| `config`         | `false`  | Allow `/config` to read and write `openclaw.json`.                                                                                          |
| `mcp`            | `false`  | Allow `/mcp` to manage `mcp.servers`.                                                                                                       |
| `plugins`        | `false`  | Allow `/plugins` to find, install, enable, and disable plugins.                                                                             |
| `debug`          | `false`  | Allow `/debug`.                                                                                                                             |
| `restart`        | `true`   | Allow `/restart` and external `SIGUSR2` restart requests.                                                                                   |
| `ownerAllowFrom` | unset    | Senders who are the Gateway owner.                                                                                                          |
| `allowFrom`      | unset    | Senders allowed to use commands, by channel.                                                                                                |

Per-channel settings:

| Key                                             | Description                                              |
| ----------------------------------------------- | -------------------------------------------------------- |
| `channels.<channel>.commands.native`            | Override `native` (`true`, `false`, or `"auto"`).        |
| `channels.<channel>.commands.nativeSkills`      | Override `nativeSkills`.                                 |
| `channels.<channel>.configWrites`               | Allow config changes from this channel. Default: `true`. |
| `channels.<channel>.accounts.<id>.configWrites` | Allow config changes that target this account.           |
| `channels.telegram.customCommands`              | Extra entries in the Telegram bot menu.                  |

Gateway clients need `operator.admin` for `/config set` and `/config unset`.
`/config show` works with write access.

### Who can run commands

When `allowFrom` is set, only those senders can use commands and directives.
Gateway clients with `operator.admin` can always use them. When it is unset, the
channel allowlists and pairing decide.

### Owners

`ownerAllowFrom` is separate from `allowFrom`. It lists who can run owner-only
commands and channel actions.

On channels that prove who sent a message, a listed sender also gets the owner's
Control UI permissions, including operator tools and pull request actions. These
are Buzz, ClickClack, Discord, Feishu, Google Chat, LINE, Matrix, Mattermost,
Microsoft Teams, Nextcloud Talk, Nostr, Signal, Slack (not relay mode), Synology
Chat, Telegram, Twitch, WhatsApp, X, Zalo, and Zalo Personal.

On other channels, such as iMessage, IRC, and SMS, a listed sender gets owner-only
commands and tools but no operator permissions.

A sender who is linked to a user profile but not listed gets that profile's
permissions.

In Control UI chat, administrators using the shared **Owner** login see messages from
`commands.ownerAllowFrom` senders on loaded channels as their own. Wildcards
and entries without a channel do not count. Personal links take precedence.
This only affects display, not permissions or saved messages. Use personal
profiles to distinguish people who share a Gateway.

- For Feishu, list the sender's Open ID (`ou_...`).
- For FaceTime, use `facetime:<handle>`, with a lowercase email address or a phone number of only `+` and digits. A caller listed only in the plugin's `allowedCallers` can call but is not the owner. See [FaceTime](/plugins/facetime).
