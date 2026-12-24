---
summary: "Per-channel config keys for Google Chat, Slack, Mattermost, and Microsoft Teams"
read_when:
  - Configuring Google Chat, Slack, Mattermost, or Microsoft Teams
  - Setting Slack tokens, thread scope, streaming, or exec approvals
  - Enabling Mattermost native slash commands
title: "Configuration — workplace chat channels"
---

Settings for Google Chat, Slack, Mattermost, and Microsoft Teams under `channels.*`. For behavior every channel shares, see [Shared channel policies](/gateway/config-channels/shared-policies).

## Google Chat

```json5
{
  channels: {
    googlechat: {
      enabled: true,
      serviceAccountFile: "/path/to/service-account.json",
      audienceType: "app-url", // app-url | project-number
      audience: "https://gateway.example.com/googlechat",
      webhookPath: "/googlechat",
      botUser: "users/1234567890",
      dmPolicy: "pairing",
      allowFrom: ["users/1234567890"],
      groupPolicy: "allowlist",
      groups: {
        "spaces/AAAA": { enabled: true, requireMention: true },
      },
      typingIndicator: "message",
      mediaMaxMb: 20,
    },
  },
}
```

- Set the service account with `serviceAccountFile`, or with `serviceAccount` as inline JSON or a SecretRef. The default account can use `GOOGLE_CHAT_SERVICE_ACCOUNT` or `GOOGLE_CHAT_SERVICE_ACCOUNT_FILE`.
- Address deliveries to `spaces/<spaceId>` or `users/<userId>`.
- `dangerouslyAllowNameMatching` matches users by email address. Addresses can change, so use user IDs instead.

## Slack

```json5
{
  channels: {
    slack: {
      enabled: true,
      botToken: "xoxb-...",
      appToken: "xapp-...",
      dmPolicy: "pairing",
      allowFrom: ["U123", "U456", "*"],
      dm: { enabled: true, groupEnabled: false, groupChannels: ["G123"] },
      channels: {
        C123: { enabled: true, requireMention: true },
        C456: {
          enabled: true,
          requireMention: true,
          allowBots: false,
          users: ["U123"],
          skills: ["docs"],
          systemPrompt: "Short answers only.",
        },
      },
      historyLimit: 50,
      allowBots: true,
      reactionNotifications: "own",
      reactionAllowlist: ["U123"],
      replyToMode: "off", // off | first | all | batched
      thread: {
        historyScope: "thread", // thread | channel
        inheritParent: false,
        initialHistoryLimit: 20,
      },
      actions: {
        reactions: true,
        messages: true,
        pins: true,
        memberInfo: true,
        emojiList: true,
        channelInfo: true,
      },
      slashCommand: {
        enabled: true,
        name: "openclaw",
        sessionPrefix: "slack:slash",
        ephemeral: true,
      },
      typingReaction: "hourglass_flowing_sand",
      unfurlLinks: false,
      unfurlMedia: false,
      textChunkLimit: 4000,
      streaming: {
        mode: "partial", // off | partial | block | progress
        chunkMode: "length", // length | newline
        nativeTransport: true, // use Slack native streaming API when mode=partial
      },
      mediaMaxMb: 20,
      execApprovals: {
        enabled: "auto", // true | false | "auto"
        approvers: ["U123"],
        agentFilter: ["default"],
        sessionFilter: ["slack:"],
        target: "dm", // dm | channel | both
      },
    },
  },
}
```

| Key                                   | Default                              | Description                                                                                                                                                                                                                |
| ------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `botToken`, `appToken`                | `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | Both are required in Socket Mode. The environment variables apply to the default account only.                                                                                                                             |
| `signingSecret`                       | unset                                | Required with `botToken` in HTTP mode.                                                                                                                                                                                     |
| `postAs`, `userToken`                 | unset                                | `postAs: "user"` posts and reads as the person who authorized it. It needs `userToken` instead of `botToken`. See [User identity](/channels/slack/setup#user-identity-post-as-a-real-person).                              |
| `defaultAccount`                      | unset                                | Account to use when none is named.                                                                                                                                                                                         |
| `joinIntro`                           | `true`                               | Post one introduction when the bot joins an allowed channel. It may read up to 100 recent messages. Also per account. See [group join introductions](/channels#group-join-introductions).                                  |
| `allowBots`                           | `true`                               | Let other bots trigger turns. A channel's setting wins over the account's. See [Slack access control](/channels/slack/access-control#access-control-and-routing) and [bot loop protection](/channels/bot-loop-protection). |
| `dm.groupEnabled`, `dm.groupChannels` | see example                          | Filter group DMs the app already belongs to. See [Group DMs](/channels/slack/access-control#group-dms-mpdms-and-bots).                                                                                                     |
| `reactionNotifications`               | `own`                                | `off`, `own`, `all`, or `allowlist` (from `reactionAllowlist`).                                                                                                                                                            |
| `thread.historyScope`                 | `thread`                             | `thread` gives each thread its own history. `channel` shares it.                                                                                                                                                           |
| `thread.inheritParent`                | `false`                              | Copy the channel's transcript into new threads.                                                                                                                                                                            |
| `thread.initialHistoryLimit`          | `20`                                 | Existing messages to read when a thread session starts. `0` disables.                                                                                                                                                      |
| `streaming.mode`                      | `progress`                           | `off`, `partial`, `block`, or `progress`.                                                                                                                                                                                  |
| `streaming.nativeTransport`           | `true`                               | Use Slack's native streaming.                                                                                                                                                                                              |
| `typingReaction`                      | `hourglass_flowing_sand`             | Reaction shown while a reply runs. The default applies only to quiet top-level turns. `""` disables it.                                                                                                                    |
| `unfurlLinks`, `unfurlMedia`          | `false`, unset                       | Show link and media previews in replies. Also per account.                                                                                                                                                                 |
| `configWrites`                        | `true`                               | Allow config changes from Slack.                                                                                                                                                                                           |

- The token and secret keys accept plaintext or a SecretRef. A status of `configured_unavailable` means the secret is set but could not be read.
- Address deliveries to `user:<id>` (DM) or `channel:<id>`.
- Native streaming and the typing status need a reply thread. Without one, `progress` posts only the final answer. See [Slack message behavior](/channels/slack/messaging#text-streaming).
- Enterprise Grid org-wide installs are detected automatically. They use workspace-qualified IDs such as `team:<team-id>:channel:<channel-id>`, and some features are unavailable. See [Enterprise Grid org-wide installs](/channels/slack/enterprise-grid#enterprise-grid-org-wide-installs).
- `openclaw doctor --fix` converts the old keys `streamMode`, boolean `streaming`, `chunkMode`, `blockStreaming`, `blockStreamingCoalesce`, and `nativeStreaming`, and removes `enterpriseOrgInstall`.

**Exec approvals:** `execApprovals` has the same keys as [Discord](/gateway/config-channels/community-chat#discord), with Slack user IDs in `approvers`.

**Plugin approvals:** these use the reviewers in `approvals.plugin.slack`, not the exec approvers. When that list is unset, they use the account's `allowFrom`. A nonempty list turns on plugin approvals in Slack without other settings.

**Action groups** (`actions`):

| Action group | Default  | Notes                     |
| ------------ | -------- | ------------------------- |
| channels     | disabled | Create workspace channels |
| reactions    | enabled  | React + list reactions    |
| messages     | enabled  | Read/send/edit/delete     |
| pins         | enabled  | Pin/unpin/list            |
| memberInfo   | enabled  | Member info               |
| emojiList    | enabled  | List custom emoji         |
| channelInfo  | enabled  | List conversations        |

## Mattermost

Install the plugin first:

```bash
openclaw plugins install @openclaw/mattermost
```

```json5
{
  channels: {
    mattermost: {
      enabled: true,
      botToken: "mm-token",
      baseUrl: "https://chat.example.com",
      dmPolicy: "pairing",
      chatmode: "oncall", // oncall | onmessage | onchar
      oncharPrefixes: [">", "!"],
      groups: {
        "*": { requireMention: true },
        "team-channel-id": { requireMention: false },
      },
      commands: {
        native: true, // opt-in
        nativeSkills: true,
        callbackPath: "/api/channels/mattermost/command",
        // Optional explicit URL for reverse-proxy/public deployments
        callbackUrl: "https://gateway.example.com/api/channels/mattermost/command",
      },
      textChunkLimit: 4000,
      streaming: { chunkMode: "length" },
    },
  },
}
```

| Key                     | Default     | Description                                                                                                                             |
| ----------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `chatmode`              | `oncall`    | `oncall` answers @-mentions. `onmessage` answers every message. `onchar` answers messages that start with a prefix in `oncharPrefixes`. |
| `requireMention`        | unset       | Require a mention in channels. Override with `groups.<channelId>.requireMention`, or `"*"` for all.                                     |
| `configWrites`          | `true`      | Allow config changes from Mattermost.                                                                                                   |
| `defaultAccount`        | unset       | Account to use when none is named.                                                                                                      |
| `commands.callbackPath` | see example | Path only, not a full URL.                                                                                                              |
| `commands.callbackUrl`  | unset       | Full URL that the Mattermost server can use to reach the Gateway.                                                                       |

If the callback host is private, add its host or domain, not a URL, to Mattermost's `ServiceSettings.AllowedUntrustedInternalConnections`.

If slash commands fail with `Unauthorized: invalid command token.`, command registration failed or no command is active.

## Microsoft Teams

```json5
{
  channels: {
    msteams: {
      enabled: true,
      configWrites: true,
      // appId, appPassword, tenantId, webhook, accounts, team/channel policies:
      // see /channels/msteams
    },
  },
}
```

See [Microsoft Teams](/channels/msteams) for credentials, webhooks, policies, and multiple accounts.
