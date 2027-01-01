---
summary: "Launch self-contained OpenClaw HTML widgets inside Discord Activities"
read_when:
  - Setting up or troubleshooting Discord Activity widgets
title: "Discord Activities"
---

Discord Activities let an agent post an interactive, self-contained HTML widget to the current Discord channel. The message includes an **Open widget** button; clicking it launches the widget inside Discord.

The feature is off by default. It turns on when `channels.discord.activities` is present and a client secret is set. The agent uses the standard [`show_widget`](/tools/show-widget) tool.

## Prerequisites

- an existing [OpenClaw Discord bot](/channels/discord)
- a public HTTPS hostname that reaches the OpenClaw gateway
- permission to configure Activities and OAuth2 for the bot's Discord application

Any HTTPS reverse proxy or tunnel works. A named Cloudflare Tunnel provides a stable hostname without exposing the gateway port directly.

```yaml
# ~/.cloudflared/config.yml
tunnel: openclaw-discord
credentials-file: /home/you/.cloudflared/TUNNEL-ID.json
ingress:
  - hostname: openclaw.example.com
    service: http://127.0.0.1:18789
  - service: http_status:404
```

```bash
cloudflared tunnel login
cloudflared tunnel create openclaw-discord
cloudflared tunnel route dns openclaw-discord openclaw.example.com
cloudflared tunnel run openclaw-discord
```

Keep normal gateway authentication enabled. Only the `/discord/activity` prefix is public.

## Setup

<Steps>
  <Step title="Expose the gateway over HTTPS">
    Start your tunnel or reverse proxy and verify that `https://openclaw.example.com/discord/activity/` reaches the gateway after Activities configuration is added. Replace the example hostname with your own.
  </Step>

  <Step title="Enable Activities in Discord">
    Open the existing bot application in the [Discord Developer Portal](https://discord.com/developers/applications). Open **Activities**, enable Activities, and create a URL mapping:

    - prefix: `ROOT` (`/`)
    - target: `openclaw.example.com/discord/activity`

    The target is the public hostname plus `/discord/activity`, without a trailing slash.

  </Step>

  <Step title="Copy the OAuth2 client secret">
    Open **OAuth2** in the Developer Portal. Discord requires at least one redirect URI, so add a local placeholder such as the loopback address if the application has none yet; the Embedded App SDK handles the Activity return flow. Copy or reset the application client secret. Treat it as a credential: do not paste it into chat, logs, or a committed configuration file.
  </Step>

  <Step title="Configure OpenClaw">
    Add one block to the Discord account that should offer widgets:

    ```json5
    {
      channels: {
        discord: {
          token: "${DISCORD_BOT_TOKEN}",
          activities: {
            clientSecret: "${DISCORD_CLIENT_SECRET}",
            // Optional. Defaults to the bot application ID learned at startup.
            applicationId: "YOUR_DISCORD_APPLICATION_ID",
          },
        },
      },
    }
    ```

    You may omit `clientSecret` from the block when `DISCORD_CLIENT_SECRET` is set. The block itself must remain present to opt in.

    Normal Discord access settings remain separate. For example, `allowFrom` still controls who can DM the agent; it does not control who can open a widget already posted in a channel.

  </Step>

  <Step title="Verify and test">
    <a id="restart-and-test" />
    Config changes follow [hot reload](/gateway/configuration/hot-reload). Restart the Gateway if you changed its service environment to provide the client secret. In a Discord conversation, ask the agent to show an interactive widget, then click **Open widget** on the posted message.
  </Step>
</Steps>

Widget HTML can be up to 48 KiB. The button is always labeled **Open widget**.

When someone clicks **Open widget**, OpenClaw waits up to 250 ms to record the launch before replying. Set `timeouts["plugin.discord.activity-pending-launch-write"]` in milliseconds to adjust that wait. OpenClaw caps it at 2,000 ms to leave time for the reply within Discord’s three-second window.

## Security model

- Users sign in with Discord OAuth. Discord must confirm that the user is in the Activity, and the Activity must run in the channel where the widget was posted.
- Everyone Discord permits into that channel can open its widgets. To narrow the audience, use Discord channel permissions. OpenClaw command and DM allowlists do not apply to posted widgets.
- Sign-ins expire after 15 minutes. Widgets expire after seven days, and at most 64 are kept.
- Your agent writes the widget HTML. Do not embed secrets you would not want a buggy widget to expose.
- Widgets run in a sandboxed frame. They cannot open popups, leave the frame, or call APIs. They can load scripts, stylesheets, and fonts from the shared [widget CDN list](/tools/show-widget#libraries-and-fonts). This limits mistakes; it does not protect you from the agent that wrote the widget.

## Troubleshooting

### The Activity says “Gateway offline”

- confirm the tunnel is running and routes to the gateway's actual bind port
- confirm the Developer Portal target includes `/discord/activity`
- confirm [hot reload](/gateway/configuration/hot-reload) applied the OpenClaw configuration; restart the Gateway if you changed its service environment
- confirm the Discord bot token and Activities client secret both resolve in the running gateway; otherwise `/discord/activity` returns 404

### Discord opens a blank page or reports `blocked:csp`

- verify the URL mapping uses `ROOT` and does not add a second `/discord/activity` segment
- confirm the shell, `shell.js`, and SDK module all return through the Discord proxy
- inspect gateway logs for requests under `/discord/activity/`

Widget API connections are blocked. Embed the data and images the widget needs. If a
script, stylesheet, or font does not load, check that it is on the shared widget CDN
list.

### “Widget unavailable”

Launch the button from the channel where the agent posted it. Widgets expire after seven days; ask for a new one. If Discord loses the button's ID, OpenClaw can open the newest widget in that channel instead.

### “You cannot launch Activities in this channel”

Discord does not launch Activities from forum-style channels, so OpenClaw refuses to post a widget there. Ask for it from a regular text channel instead.
