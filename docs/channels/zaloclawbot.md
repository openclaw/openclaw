---
summary: "Zalo ClawBot channel setup through the external openclaw-zaloclawbot plugin"
read_when:
  - You want a personal Zalo assistant bot with QR-code login
  - You are installing or troubleshooting the openclaw-zaloclawbot channel plugin
title: "Zalo ClawBot"
---

Zalo ClawBot is a personal Zalo assistant bot that only talks to you. OpenClaw connects to it through the external `@zalo-platforms/openclaw-zaloclawbot` plugin. You log in by scanning a QR code. The plugin id in config is `openclaw-zaloclawbot`.

<Note>
  The plugin's maintainers publish and support this plugin. Apart from install and config, the behavior on this page is as they describe it.
</Note>

## Compatibility

Use plugin version `0.2.0` with OpenClaw `2026.4.10` or later.
Version `0.1.4` cannot load on OpenClaw `2026.10.1` or later because it imports a removed SDK module.

## Prerequisites

- A [supported Node.js version](/install/node)
- [OpenClaw](/install) installed (`openclaw` CLI available)
- A Zalo account on a mobile device to scan the login QR code

## Install with onboard (recommended)

```bash
openclaw onboard
```

Pick **Zalo ClawBot** from the channel menu. The wizard installs the plugin and shows the login QR code in the terminal. Scan it with the Zalo app to finish.

## Manual installation

If you already have an npm installation of the plugin, [update it in place](#update-the-plugin).

### 1. Install the plugin

```bash
openclaw plugins install openclaw-zaloclawbot
```

If your catalog still lists `0.1.4`, use this npm command **instead** of installing by ID.

```bash
openclaw plugins install "npm:@zalo-platforms/openclaw-zaloclawbot@0.2.0"
```

Check the installed version with `openclaw plugins inspect openclaw-zaloclawbot`.

<a id="2-enable-the-plugin-in-config" />

### 2. Enable the plugin

```bash
openclaw plugins enable openclaw-zaloclawbot
```

Check the [result](/plugins/manage-plugins#apply-changes-and-inspect) before logging in.

### 3. Generate a QR code and log in

```bash
openclaw channels login --channel openclaw-zaloclawbot
```

Scan the QR code with the Zalo mobile app, accept the Terms of Use, and authorize the session.

<a id="4-restart-the-gateway" />

### 4. Verify the channel

```bash
openclaw channels status --probe
```

Start the Gateway if it is offline. Config changes follow
[hot reload](/gateway/configuration/hot-reload).
If the running channel has not picked up the saved login, run
`openclaw plugins reload openclaw-zaloclawbot`, then check its status again.

## How it works

Unlike the [Zalo channel](/channels/zalo), you do not need your own bot or developer credentials:

- The QR code opens a Zalo Mini App that creates a private bot for your Zalo user ID.
- The bot only talks to you. Zalo drops messages from other users.
- The plugin uses the official Zalo Bot Platform APIs with long-polling, so no public URL is needed.
- You can send the bot text, photos, voice messages, files, links and stickers. The agent can reply with text, photos, files and voice messages.

<a id="under-the-hood" />

Bot credentials are stored under the OpenClaw state directory. Protect and back up that directory accordingly.

## Update the plugin

For an npm install, [update the plugin](/cli/plugins/uninstall-and-update) in place to keep your channel settings.
Stop the Gateway before updating.

```bash
openclaw gateway stop
openclaw plugins update "@zalo-platforms/openclaw-zaloclawbot@0.2.0"
```

Start the Gateway again even if the update failed, then check the channel.

```bash
openclaw gateway start
openclaw channels status --probe
```

## Troubleshooting

- **QR login timeout:** the QR code expires after 5 minutes. Rerun the login command to get a new one.
- If the Gateway cannot load `openclaw/plugin-sdk/infra-runtime`, [update the plugin](#update-the-plugin).
- **Spoken replies arrive as audio files instead of voice messages:** install `ffmpeg` with your system package manager and restart the Gateway. The plugin uses it to convert replies to the format Zalo voice messages need.

## Related

- [Channels Overview](/channels) - all supported channels
- [Zalo](/channels/zalo) - the bundled Zalo Bot Creator / Marketplace channel
- [Pairing](/channels/pairing) - DM authentication and pairing flow
- [Plugins](/tools/plugin) - installing and managing plugins
