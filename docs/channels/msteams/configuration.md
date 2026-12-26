---
summary: "Microsoft Teams configuration keys, environment variables, and history limits"
read_when:
  - Looking up a `channels.msteams` configuration key
  - Setting Teams credentials from environment variables
  - Tuning how much history reaches the prompt
title: "Microsoft Teams configuration"
sidebarTitle: "Configuration"
---

## Multiple bot accounts

Use `channels.msteams.accounts.<id>` for each Teams bot registration, then route
that account with `bindings[].match.accountId`. Root settings are shared
defaults; account settings override them.

```json5
{
  bindings: [
    { agentId: "main", match: { channel: "msteams", accountId: "default" } },
    { agentId: "support", match: { channel: "msteams", accountId: "support" } },
  ],
  channels: {
    msteams: {
      enabled: true,
      tenantId: "<TENANT_ID>",
      webhook: { path: "/api/messages" },
      dmPolicy: "allowlist",
      allowFrom: ["00000000-0000-0000-0000-000000000000"],
      defaultAccount: "default",
      accounts: {
        default: {
          appId: "<PRIMARY_CLIENT_ID>",
          appPassword: "<PRIMARY_CLIENT_SECRET>",
        },
        support: {
          appId: "<SUPPORT_CLIENT_ID>",
          appPassword: "<SUPPORT_CLIENT_SECRET>",
          webhook: { path: "/api/messages/support" },
          allowFrom: ["11111111-1111-1111-1111-111111111111"],
        },
      },
    },
  },
}
```

- Each account needs its own `appId` and webhook path. All bots use `gateway.port`.
- Without an explicit path, the account named `support` uses `/api/messages/support`.
  Set each Azure Bot messaging endpoint to its own path, for example
  `https://gateway.example.com/api/messages/support`.
- `appId`, `appPassword`, and `legacyWebhook` are not inherited from the root. Other
  settings are. If several accounts use `legacyWebhook`, give each its own port.
- Root-level `appId` and `appPassword` count as the default account. Set either those
  or `accounts.default`, not both.

## Environment variables

These work for the default account only:

| Env var                              | Config key                | Notes                               |
| ------------------------------------ | ------------------------- | ----------------------------------- |
| `MSTEAMS_APP_ID`                     | `appId`                   |                                     |
| `MSTEAMS_APP_PASSWORD`               | `appPassword`             |                                     |
| `MSTEAMS_TENANT_ID`                  | `tenantId`                |                                     |
| `MSTEAMS_AUTH_TYPE`                  | `authType`                | `"secret"` or `"federated"`         |
| `MSTEAMS_CERTIFICATE_PATH`           | `certificatePath`         | federated + certificate             |
| `MSTEAMS_CERTIFICATE_THUMBPRINT`     | `certificateThumbprint`   | accepted, not required for auth     |
| `MSTEAMS_USE_MANAGED_IDENTITY`       | `useManagedIdentity`      | federated + managed identity        |
| `MSTEAMS_MANAGED_IDENTITY_CLIENT_ID` | `managedIdentityClientId` | user-assigned managed identity only |

## History context

- `channels.msteams.historyLimit` caps local channel or group history. Default: `messages.groupChat.historyLimit`, then 50. `0` disables it.
- With Graph access, channel threads include the first post and up to the newest 50 replies. Replies require all pages and, above 50, valid timestamps.
- `channels.msteams.contextVisibility` filters thread and quoted messages by sender. See [Context visibility](/channels/groups#context-visibility-and-allowlists).
- `channels.msteams.dmHistoryLimit` limits DM history in user turns. Override it for one user with `channels.msteams.dms["<user_id>"].historyLimit`.

## Configuration

Keys are under `channels.msteams`. Most can also be set under `accounts.<id>`.

**Bot and connection**

| Key                                | Default         | Description                                                                                                          |
| ---------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------- |
| `enabled`                          | -               | Turn the channel on or off.                                                                                          |
| `defaultAccount`                   | -               | Account used when `accountId` is omitted.                                                                            |
| `accounts.<id>.enabled`            | -               | Turn one bot account on or off.                                                                                      |
| `appId`, `appPassword`, `tenantId` | -               | Bot credentials.                                                                                                     |
| `authType`                         | `"secret"`      | `"secret"` or `"federated"`. See [Authentication](/channels/msteams/authentication).                                 |
| `certificatePath`                  | -               | PEM certificate file for federated auth.                                                                             |
| `certificateThumbprint`            | -               | Accepted but not used.                                                                                               |
| `useManagedIdentity`               | -               | Use Azure managed identity (federated auth).                                                                         |
| `managedIdentityClientId`          | -               | Client ID of a user-assigned managed identity.                                                                       |
| `cloud`                            | `Public`        | `Public`, `USGov`, `USGovDoD`, or `China`. See [Teams clouds](#teams-clouds).                                        |
| `serviceUrl`                       | -               | Bot Connector URL for GCC, GCC High, and DoD. See [Teams clouds](#teams-clouds).                                     |
| `webhook.path`                     | `/api/messages` | Callback path on `gateway.port` (default `18789`).                                                                   |
| `legacyWebhook`                    | -               | Separate callback port, `{ port, host? }`. Without `host` it listens on all interfaces. `false` or unset opens none. |
| `sso`, `delegatedAuth`             | -               | Bot Framework OAuth connection and delegated Graph scopes. `sso.enabled: true` requires `sso.connectionName`.        |

**Access**

| Key                             | Default     | Description                                                                                                                                         |
| ------------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dmPolicy`                      | `pairing`   | `pairing`, `allowlist`, `open`, or `disabled`.                                                                                                      |
| `allowFrom`                     | -           | Senders allowed in DMs. AAD object IDs here can also approve requests.                                                                              |
| `groupPolicy`, `groupAllowFrom` | `allowlist` | Group access. See [Access control](/channels/msteams/access-control#access-control-dms-+-groups).                                                   |
| `defaultTo`                     | -           | Default outbound target. An AAD object ID here can also approve requests.                                                                           |
| `dangerouslyAllowNameMatching`  | -           | Match UPNs, display names, and team or channel names, which can change.                                                                             |
| `requireMention`                | `true`      | Require an @mention in channels and groups.                                                                                                         |
| `requireMentionInBotThreads`    | -           | Mention rule for threads this bot started. See [Mentions in bot-created threads](/channels/msteams/access-control#mentions-in-bot-created-threads). |

**Messages and media**

| Key                               | Default                         | Description                                                                                                                                                                                                   |
| --------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `replyStyle`                      | from `requireMention`           | `thread` or `top-level`. See [Reply style](/channels/msteams/messaging#reply-style-threads-vs-posts).                                                                                                         |
| `textChunkLimit`                  | `4000`                          | Characters per outbound message. Values above `4000` have no effect.                                                                                                                                          |
| `streaming.chunkMode`             | `length`                        | `length`, or `newline` to split at blank lines first.                                                                                                                                                         |
| `responsePrefix`                  | -                               | Text added before outbound replies.                                                                                                                                                                           |
| `typingIndicator`                 | `true`                          | Set `false` to skip the "typing" indicator and keepalive before a reply. Accepts the same value on an account entry under `channels.msteams.accounts.<id>`.                                                   |
| `mediaMaxMb`                      | `agents.defaults.mediaMaxMb`    | Media size limit in MB.                                                                                                                                                                                       |
| `mediaAllowHosts`                 | Microsoft/Teams domains         | Hosts that inbound attachments can be downloaded from.                                                                                                                                                        |
| `mediaAuthAllowHosts`             | depends on `cloud`              | Hosts that receive an Authorization header. See [Media hosts](#media-hosts).                                                                                                                                  |
| `graphMediaFallback`              | `false`                         | Look up missing files through Graph. See [Channel/group file recovery](/channels/msteams/manifest-and-permissions#channel%2Fgroup-file-recovery-graphmediafallback).                                          |
| `sharePointSiteId`                | team site for standard channels | SharePoint site for file uploads. Required for group chats and private or shared channels. See [Sending files](/channels/msteams/messaging#sending-files-in-group-chats).                                     |
| `sharePointFolder`                | `OpenClawShared`                | Upload folder. File card readers need access through it or another SharePoint grant. Rejects names SharePoint does not allow. See [Files stored location](/channels/msteams/messaging#files-stored-location). |
| `welcomeCard`, `groupWelcomeCard` | -                               | Welcome card on first DM or group contact.                                                                                                                                                                    |
| `promptStarters`                  | -                               | Suggested prompt buttons on the welcome card.                                                                                                                                                                 |
| `feedbackEnabled`                 | `true`                          | Thumbs-up and thumbs-down buttons on replies.                                                                                                                                                                 |
| `feedbackReflection`              | `true`                          | Follow-up after negative feedback.                                                                                                                                                                            |
| `feedbackReflectionCooldownMs`    | -                               | Minimum time between those follow-ups.                                                                                                                                                                        |

With `streaming.chunkMode` set to `newline`, adjacent paragraphs share a message when they fit within `textChunkLimit`, including the blank line between them. For example, with a 14-character limit, `Alpha`, `Beta`, and `Gamma` separated by blank lines produce two messages: `Alpha` and `Beta` together, then `Gamma`.

**Team and channel overrides**

Set these under `teams.<teamId>` or `teams.<teamId>.channels.<conversationId>`. The channel value wins.

| Key                          | Description                                                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `replyStyle`                 | Reply style.                                                                                                                       |
| `requireMention`             | Mention requirement.                                                                                                               |
| `requireMentionInBotThreads` | Mention rule for threads this bot started.                                                                                         |
| `tools`                      | Tool policy: `allow`, `deny`, `alsoAllow`.                                                                                         |
| `toolsBySender`              | Tool policy per sender. See [tool restrictions](/channels/groups#group%2Fchannel-tool-restrictions-optional) for the key prefixes. |

### Media hosts

`mediaAuthAllowHosts` defaults to the public Bot Framework and Graph hosts for `Public`, the Azure China hosts for `China`, and only the Graph host for `USGov` and `USGovDoD`. Graph and SharePoint hosts get the Graph token; other hosts get the Bot Framework token.

Setting either media list replaces its defaults, so list every host you still need. For example, to also download from the GCC High Bot Connector:

- `mediaAllowHosts`: `["graph.microsoft.us", "sharepoint.us", "smba.infra.gov.teams.microsoft.us"]`
- `mediaAuthAllowHosts`: `["graph.microsoft.us", "smba.infra.gov.teams.microsoft.us"]`

## Teams clouds

Bots in the public cloud need neither `cloud` nor `serviceUrl`. For other clouds, set the values below:

| Teams environment | OpenClaw config                                             | Proactive `serviceUrl`                             |
| ----------------- | ----------------------------------------------------------- | -------------------------------------------------- |
| Public            | no cloud/serviceUrl config needed                           | `https://smba.trafficmanager.net/teams`            |
| GCC               | set `serviceUrl`; no separate Teams SDK cloud preset exists | `https://smba.infra.gcc.teams.microsoft.com/teams` |
| GCC High          | `cloud: "USGov"` + `serviceUrl`                             | `https://smba.infra.gov.teams.microsoft.us/teams`  |
| DoD               | `cloud: "USGovDoD"` + `serviceUrl`                          | `https://smba.infra.dod.teams.microsoft.us/teams`  |
| China/21Vianet    | `cloud: "China"`                                            | use the incoming activity's `serviceUrl`           |

`serviceUrl` accepts only supported Bot Connector hosts. Microsoft lists the endpoints in [Create the conversation](https://learn.microsoft.com/en-us/microsoftteams/platform/bots/how-to/conversations/send-proactive-messages?tabs=dotnet#create-the-conversation).

```json
{
  "channels": {
    "msteams": {
      "cloud": "USGov",
      "serviceUrl": "https://smba.infra.gov.teams.microsoft.us/teams"
    }
  }
}
```

With `cloud: "China"`, features that use Microsoft Graph are disabled. The bot can send first only after it has received a message there, or when `serviceUrl` is set to a `*.botframework.azure.cn` host.

After you change `cloud` or `serviceUrl`, send the bot a new message in each conversation.

## Migrating an existing webhook endpoint

Teams callbacks arrive on the Gateway port. Older installations used a separate port,
`3978` by default. For those, `openclaw doctor --fix` sets
`legacyWebhook: { port: 3978 }`, or moves your old `webhook.port` value there, so the
old port keeps working. New installations open no separate port.

To move to the Gateway port:

1. Point your reverse proxy at Gateway port `18789` (or your `gateway.port`) and keep the
   path. If you expose a port directly, update the messaging endpoint in Azure Bot. No
   Gateway token is needed; Azure JWT signatures are still verified.
2. If your path cannot be used on the Gateway port, set `webhook.path` to
   `/api/messages` and update Azure Bot or the proxy. This applies to:
   - `/health`, `/healthz`, `/ready`, `/readyz`, `/startup`, and `/startupz`
   - anything under `/api/channels`
   - paths with Express parameters, wildcards, or braces
3. Send the bot a message and confirm that it arrives.
4. Remove `channels.msteams.legacyWebhook` and any old firewall or Compose port mapping.
   Keep `meta.migrations.webhookListeners` so Doctor does not add it again.

See [webhook migrations](/gateway/doctor/config-migrations#channel-webhook-listeners)
for included and read-only config sources.

If you set Teams credentials only through environment variables, set
`channels.msteams.enabled: true`, or start with `gateway run --ambient-channels`.

The deprecated TypeScript `webhook.port` input stays source-compatible until the next
Plugin SDK major.
