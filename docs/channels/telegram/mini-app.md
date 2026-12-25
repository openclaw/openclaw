---
summary: "Open the OpenClaw Control UI as a Telegram WebApp with /controlui"
read_when:
  - Opening the OpenClaw Control UI from inside Telegram
  - Publishing the gateway over Tailscale serve or funnel
title: "Telegram Control UI Mini App"
sidebarTitle: "Control UI Mini App"
---

<a id="dashboard-mini-app" />

## Control UI Mini App

The Control UI Mini App opens the full [OpenClaw Control UI](/web/control-ui) as a Telegram WebApp. Run `/controlui` in a DM with the bot, then tap **Open Control UI**. You do not need to turn it on in config.

To view one running [Portal](/gateway/portals) without loading the Control UI, send `/controlui portal <id>` in the same DM. Use the ID returned when the Portal opened, such as `p3000`, not a URL. The button works once for five minutes and only for the Telegram owner who requested it.

The Portal needs a separate HTTPS origin reachable from your device. If the view stays blank or shows a browser error, tap the help bar above it, then **Open Portal**, to open it without embedding.

If the link expires or the Portal restarts, check that it is running and send `/controlui portal <id>` again for a fresh button.

Requirements:

- An HTTPS `gateway.publicOrigin`, or `gateway.tailscale.mode: "serve"` or `"funnel"`, for the published Mini App URL.
- Your numeric Telegram user ID must be in the selected account's effective `allowFrom` or in `commands.ownerAllowFrom`. Wildcards and usernames do not grant Mini App owner access.
- Use a DM. In groups, `/controlui` replies with `open this in a DM with the bot` and sends no button.
- Docker installs: Serve/Funnel modes require the gateway to bind loopback next to `tailscaled`, which bridge networking cannot do. Run the gateway container with `network_mode: host` and mount the host `tailscaled` socket (`/var/run/tailscale`) plus the `tailscale` CLI into the container.

If `/controlui` replies with `Restricted to the bot owner`, ask your OpenClaw administrator to add the numeric Telegram user ID shown in the reply to the selected bot account's `allowFrom` (for example, `channels.telegram.accounts.ops.allowFrom`) or to `commands.ownerAllowFrom` using a `telegram:<userId>` entry. Then retry `/controlui`.

<a id="upgrading-from-dashboard" />

## Upgrading from `/dashboard`

OpenClaw 2026.9.1 and earlier opened the Mini App with `/dashboard`. That command now
creates or updates a session dashboard. Use `/controlui` instead, and update saved
shortcuts and bot-menu descriptions.

An access group that contains only a wildcard no longer grants Mini App access. Add
your numeric Telegram user ID to restore it.

## Publish the Mini App

For an existing HTTPS reverse proxy or tunnel, set `gateway.publicOrigin` to its bare origin (for example, `https://gateway.example.com`). If `gateway.controlUi.allowedOrigins` is set, it must include this origin or `"*"`; otherwise the Mini App uses Tailscale Serve/Funnel.

Alternatively, configure Tailscale publishing:

```json5
{
  gateway: {
    tailscale: {
      mode: "serve", // or "funnel"
    },
  },
}
```

Each launch is checked against Telegram's signature and the owner list.

If `/controlui` cannot resolve a published HTTPS URL, it replies with:

```text
Mini App needs an HTTPS gateway URL. Configure an allowed HTTPS `gateway.publicOrigin` or Tailscale Serve/Funnel, then retry /controlui.
```

The Mini App does not work in Telegram Web.
