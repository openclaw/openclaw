---
summary: "Org-wide Slack installs across every workspace in a Grid organization"
read_when:
  - Installing OpenClaw at the Enterprise Grid organization level
  - Writing workspace-qualified channel and user policy keys
  - Checking which features an enterprise account supports
title: "Slack Enterprise Grid"
sidebarTitle: "Enterprise Grid"
---

## Enterprise Grid org-wide installs

One Slack account can serve every workspace covered by an Enterprise Grid
org-wide installation. Use Socket Mode or HTTP Request URLs; relay mode is not
supported. OpenClaw detects an org installation from the token, so there is no
setting for it.

### Socket Mode

```json
{
  "display_information": {
    "name": "OpenClaw",
    "description": "Slack app for OpenClaw"
  },
  "features": {
    "bot_user": { "display_name": "OpenClaw", "always_online": true },
    "slash_commands": [
      {
        "command": "/openclaw",
        "description": "Send a message to OpenClaw",
        "should_escape": false
      }
    ]
  },
  "oauth_config": {
    "scopes": {
      "bot": [
        "app_mentions:read",
        "channels:history",
        "channels:read",
        "chat:write",
        "commands",
        "files:read",
        "files:write",
        "groups:history",
        "groups:read",
        "im:history",
        "im:read",
        "mpim:history",
        "mpim:read",
        "pins:read",
        "reactions:read",
        "reactions:write",
        "users:read"
      ]
    }
  },
  "settings": {
    "org_deploy_enabled": true,
    "socket_mode_enabled": true,
    "interactivity": { "is_enabled": true },
    "event_subscriptions": {
      "bot_events": [
        "app_mention",
        "channel_created",
        "channel_rename",
        "message.channels",
        "message.groups",
        "message.im",
        "message.mpim",
        "member_joined_channel",
        "member_left_channel",
        "pin_added",
        "pin_removed",
        "reaction_added",
        "reaction_removed"
      ]
    }
  }
}
```

Have an Enterprise Grid Org Admin or Org Owner approve the app, install it at
the organization level, and choose the workspaces the installation covers.
Generate an app-level token with `connections:write` for Socket Mode,
then copy the bot token from the org installation:

```json5
{
  channels: {
    slack: {
      enabled: true,
      mode: "socket",
      appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
      botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
      slashCommand: { enabled: true, name: "openclaw" },
      dmPolicy: "open",
      allowFrom: ["*"],
      groupPolicy: "allowlist",
      channels: {
        "team:T0123456789:channel:C0123456789": { requireMention: true },
      },
    },
  },
}
```

### HTTP Request URLs

HTTP mode needs a public HTTPS endpoint. Replace the example URL with the
Gateway's public `webhookPath` URL (default `/slack/events`):

```json
{
  "display_information": {
    "name": "OpenClaw",
    "description": "Slack app for OpenClaw"
  },
  "features": {
    "bot_user": { "display_name": "OpenClaw", "always_online": true },
    "slash_commands": [
      {
        "command": "/openclaw",
        "description": "Send a message to OpenClaw",
        "should_escape": false,
        "url": "https://gateway-host.example.com/slack/events"
      }
    ]
  },
  "oauth_config": {
    "scopes": {
      "bot": [
        "app_mentions:read",
        "channels:history",
        "channels:read",
        "chat:write",
        "commands",
        "files:read",
        "files:write",
        "groups:history",
        "groups:read",
        "im:history",
        "im:read",
        "mpim:history",
        "mpim:read",
        "pins:read",
        "reactions:read",
        "reactions:write",
        "users:read"
      ]
    }
  },
  "settings": {
    "org_deploy_enabled": true,
    "interactivity": {
      "is_enabled": true,
      "request_url": "https://gateway-host.example.com/slack/events"
    },
    "event_subscriptions": {
      "request_url": "https://gateway-host.example.com/slack/events",
      "bot_events": [
        "app_mention",
        "channel_created",
        "channel_rename",
        "message.channels",
        "message.groups",
        "message.im",
        "message.mpim",
        "member_joined_channel",
        "member_left_channel",
        "pin_added",
        "pin_removed",
        "reaction_added",
        "reaction_removed"
      ]
    }
  }
}
```

Have an Enterprise Grid Org Admin or Org Owner approve the app, install it at
the organization level, and choose the workspaces the installation covers.
After Slack verifies the Request URL, copy the org installation's bot token and
the app's **Basic Information -> App Credentials -> Signing Secret**. Configure
the enterprise account with the same Request URL path:

```json5
{
  channels: {
    slack: {
      enabled: true,
      mode: "http",
      botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
      signingSecret: {
        source: "env",
        provider: "default",
        id: "SLACK_SIGNING_SECRET",
      },
      slashCommand: { enabled: true, name: "openclaw" },
      webhookPath: "/slack/events",
      dmPolicy: "open",
      allowFrom: ["*"],
      groupPolicy: "allowlist",
      channels: {
        "team:T0123456789:channel:C0123456789": { requireMention: true },
      },
    },
  },
}
```

### Workspace-qualified IDs

Slack IDs can repeat across workspaces, so org installs name both. Copy the `T...`
workspace ID from `https://app.slack.com/client/T.../...` in Slack's web app.

| Setting                                               | Accepted forms                                                                                                          |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `channels` keys                                       | `team:<team-id>:channel:<channel-id>` or `"*"`                                                                          |
| `dm.groupChannels`                                    | `team:<team-id>:channel:<channel-id>` only                                                                              |
| `mentionPatterns.allowIn`, `mentionPatterns.denyIn`   | `team:<team-id>:channel:<channel-id>` only                                                                              |
| `allowFrom`, `reactionAllowlist`, per-channel `users` | `<user-id>`, `slack:<user-id>`, `user:<user-id>`, `team:<team-id>:user:<user-id>`, or `"*"`                             |
| `toolsBySender`                                       | `id:<sender-id>`, `channel:slack:<sender-id>`, or `"*"`; bot IDs such as `id:B0123456789` work                          |
| Route bindings                                        | `match.teamId` without a peer, or a peer ID of `team:<team-id>:channel:<channel-id>` or `team:<team-id>:user:<user-id>` |
| Send targets                                          | `team:<team-id>:channel:<channel-id>` or `team:<team-id>:user:<user-id>`                                                |

- An unqualified user ID matches that user in every workspace.
- Names, slugs, emails, and lowercase or shortened IDs fail startup. So do bare
  channel IDs, the prefixes `slack:`, `group:`, and `mpim:` on channel keys, and
  `dangerouslyAllowNameMatching`.
- Run `openclaw doctor --fix` to migrate unprefixed `toolsBySender` IDs.
- Tool actions inside a Slack conversation use that workspace. Scheduled or
  proactive sends need a qualified target; bare IDs are rejected. Heartbeats to an
  owner can resolve a bare user ID.
- `member-info` and `emoji-list` work only from a Slack conversation.

DM policies work as in a workspace install. A pairing approval applies only to
the workspace it came from.

### Supported features

Messages, mentions, slash commands, shortcuts, buttons, modals, reactions, pins,
[action tools](/channels/slack/access-control#actions-and-gates), and presence
polling work. Native approvals work for requests that start in Slack. Add shortcuts to `features.shortcuts` in the manifest.
For more than the single `/openclaw` command, see
[Optional native slash commands](/channels/slack/manifest-and-scopes#optional-native-slash-commands).
Bot messages follow the same [rules](/channels/slack/access-control#bot-messages)
as in a workspace install.

Not available on an enterprise account:

- relay mode
- App Home, Agent View, and Assistant View
- ACP bindings and bindings to the current conversation
- automatic updates when a channel ID changes
