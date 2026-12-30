---
summary: "What each Slack OAuth scope is for, and optional manifest settings"
read_when:
  - Deciding which OAuth scopes a Slack app needs
  - Registering native slash commands in the Slack app
  - Enabling App Home or Agent View on an existing app
title: "Slack manifest and scopes"
sidebarTitle: "Manifest and scopes"
---

## Manifest and scope checklist

Copy a complete manifest from [Slack setup](/channels/slack/setup#quick-setup). For
HTTP Request URLs, the manifest also needs `url` on every slash command,
`event_subscriptions.request_url`, and the `interactivity` URLs, all pointing at
your public `/slack/events` address.

| Bot scope                                                          | Needed for                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------ |
| `app_mentions:read`                                                | Mentions of the bot                                    |
| `assistant:write`                                                  | Agent View and session status                          |
| `channels:history`, `groups:history`, `im:history`, `mpim:history` | Messages in channels, private channels, DMs, group DMs |
| `channels:read`, `groups:read`, `im:read`, `mpim:read`             | Conversation lookup and `channel-list`                 |
| `chat:write`                                                       | Replies, charts, and tables                            |
| `commands`                                                         | Slash commands                                         |
| `emoji:read`                                                       | `emoji-list`                                           |
| `files:read`, `files:write`                                        | Receiving attachments and voice clips; sending files   |
| `im:write`, `mpim:write`                                           | Opening DMs and group DMs                              |
| `pins:read`, `pins:write`                                          | Pin actions and events                                 |
| `reactions:read`, `reactions:write`                                | Reactions, including acknowledgements                  |
| `usergroups:read`                                                  | Mentions of a user group the bot belongs to            |
| `users:read`                                                       | Names, sender profiles, and presence events            |

Channel events need `message.channels` (public) and `message.groups` (private).
Reinstall or reauthorize the app after changing scopes.

### Additional manifest settings

**App Home.** The default manifest enables the **Home** and **Messages** tabs. The
Home tab shows no conversation or private configuration.

**Agent View.** New apps use `features.agent_view`, `assistant:write`, and
`app_context_changed`. See [Agent View DMs](/channels/slack/messaging#agent-view-dms).

**Stop button and titles.** Slack's **Stop** button needs the
`agent_session_stopped` event subscription and works like `/stop`. With
`agent_session_title_changed`, renaming a session in Slack also renames it in
OpenClaw.

**Existing Assistant View apps.** Apps that use `features.assistant_view` can keep
it. Add the two session events above for Stop and titles. Slack's migration from
Assistant View to Agent View is irreversible and users must hard refresh
afterward, so replace `assistant_view` only when you mean to migrate the whole
workspace.

<AccordionGroup>
  <Accordion title="Optional native slash commands">

    Multiple [native slash commands](/channels/slack/messaging#commands-and-slash-behavior) can be used instead of a single configured command, with these differences:

    - Use `/agentstatus` instead of `/status` because the `/status` command is reserved.
    - No more than 25 slash commands can be registered on a Slack app at once (Slack platform limit).

    OpenClaw does not update the Slack manifest; add each command yourself. The example below leaves out the `/side` alias to stay within 25. `/login` issues pairing codes only in private chats or the Web UI.

    Replace your existing `features.slash_commands` section with a subset of [available commands](/tools/slash-commands#command-list):

    <Tabs>
      <Tab title="Socket Mode (default)">

```json
{
  "slash_commands": [
    {
      "command": "/new",
      "description": "Start a new session",
      "usage_hint": "[model]"
    },
    {
      "command": "/reset",
      "description": "Reset the current session"
    },
    {
      "command": "/compact",
      "description": "Compact the session context",
      "usage_hint": "[instructions]"
    },
    {
      "command": "/stop",
      "description": "Stop the current run"
    },
    {
      "command": "/session",
      "description": "Manage thread-binding expiry",
      "usage_hint": "idle <duration|off> or max-age <duration|off>"
    },
    {
      "command": "/think",
      "description": "Set the thinking level",
      "usage_hint": "<level>"
    },
    {
      "command": "/verbose",
      "description": "Toggle verbose output",
      "usage_hint": "on|off|full"
    },
    {
      "command": "/fast",
      "description": "Show or set fast mode",
      "usage_hint": "[status|on|off]"
    },
    {
      "command": "/reasoning",
      "description": "Toggle reasoning visibility",
      "usage_hint": "[on|off|stream]"
    },
    {
      "command": "/elevated",
      "description": "Toggle elevated mode",
      "usage_hint": "[on|off|ask|full]"
    },
    {
      "command": "/exec",
      "description": "Show or set exec defaults",
      "usage_hint": "host=<auto|sandbox|gateway|node> security=<deny|allowlist|full> ask=<off|on-miss|always> node=<id>"
    },
    {
      "command": "/approve",
      "description": "Approve or deny pending approval requests",
      "usage_hint": "<id> <decision>"
    },
    {
      "command": "/model",
      "description": "Show or set the model",
      "usage_hint": "[name|#|status]"
    },
    {
      "command": "/models",
      "description": "List providers/models",
      "usage_hint": "[provider] [page] [limit=<n>|size=<n>|all]"
    },
    {
      "command": "/help",
      "description": "Show the short help summary"
    },
    {
      "command": "/commands",
      "description": "Show the generated command catalog"
    },
    {
      "command": "/tools",
      "description": "Show what the current agent can use right now",
      "usage_hint": "[compact|verbose]"
    },
    {
      "command": "/agentstatus",
      "description": "Show runtime status, including provider usage/quota when available"
    },
    {
      "command": "/context",
      "description": "Explain how context is assembled",
      "usage_hint": "[list|detail|json]"
    },
    {
      "command": "/whoami",
      "description": "Show your sender identity"
    },
    {
      "command": "/skill",
      "description": "Run a skill by name",
      "usage_hint": "<name> [input]"
    },
    {
      "command": "/btw",
      "description": "Ask a side question without changing session context",
      "usage_hint": "<question>"
    },
    {
      "command": "/login",
      "description": "Pair Codex login",
      "usage_hint": "[codex|openai]"
    },
    {
      "command": "/usage",
      "description": "Control the usage footer or show cost summary",
      "usage_hint": "off|tokens|full|cost"
    }
  ]
}
```

      </Tab>
      <Tab title="HTTP Request URLs">
        Use the same `slash_commands` list as Socket Mode above, and add `"url": "https://gateway-host.example.com/slack/events"` to every entry. Example:

```json
{
  "slash_commands": [
    {
      "command": "/new",
      "description": "Start a new session",
      "usage_hint": "[model]",
      "url": "https://gateway-host.example.com/slack/events"
    },
    {
      "command": "/help",
      "description": "Show the short help summary",
      "url": "https://gateway-host.example.com/slack/events"
    }
  ]
}
```

      </Tab>
    </Tabs>

  </Accordion>
  <Accordion title="Optional authorship scopes (write operations)">
    Add the `chat:write.customize` bot scope if you want outgoing messages to use the active agent identity (custom username and icon) instead of the default Slack app identity.

    If you use an emoji icon, Slack expects `:emoji_name:` syntax.

  </Accordion>
  <Accordion title="Optional user-token scopes (read operations)">
    If you configure `channels.slack.userToken`, typical read scopes are:

    - `channels:history`, `groups:history`, `im:history`, `mpim:history`
    - `channels:read`, `groups:read`, `im:read`, `mpim:read`
    - `users:read`
    - `reactions:read`
    - `pins:read`
    - `emoji:read`
    - `search:read` (if you depend on Slack search reads)

  </Accordion>
</AccordionGroup>
