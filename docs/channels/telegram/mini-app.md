---
summary: "Open the OpenClaw Control UI as a Telegram WebApp with /controlui"
read_when:
  - Opening the OpenClaw Control UI from inside Telegram
  - Publishing the gateway over Tailscale serve or funnel
title: "Telegram Control UI Mini App"
sidebarTitle: "Control UI Mini App"
---

Run the Control UI inside Telegram as a Mini App.

<a id="dashboard-mini-app" />

## Control UI Mini App

The Control UI Mini App opens the full [OpenClaw Control UI](/web/control-ui) as a Telegram WebApp. Run `/controlui` in a DM with the bot, then tap **Open Control UI**. The command is registered automatically when the Telegram plugin is active; there is no separate Mini App flag.

`/dashboard` creates or updates a session dashboard on Telegram, as it does on other channels. Use `/controlui` to open OpenClaw’s Control UI.

To view one running [Portal](/gateway/portals) without loading the Control UI, send `/controlui portal <id>` in the same DM. For example, send `/controlui portal p3000` and tap **Open Portal** to view `p3000`. Use the ID returned when the Portal opened, not a URL. The button works once for five minutes and only for the Telegram owner who requested it.

The Portal needs a separate HTTPS origin reachable from your device. If the view stays blank or shows a browser error, tap the help bar above it, then **Open Portal**. This opens the same Portal directly in the current window, so apps that block embedding can still work. The app may start a separate session.

If the link expires or the Portal restarts, check that it is running and send `/controlui portal <id>` again for a fresh button. The Mini App never opens the dashboard as a fallback.

Requirements:

- An HTTPS `gateway.publicOrigin`, or `gateway.tailscale.mode: "serve"` or `"funnel"`, for the published Mini App URL.
- Your numeric Telegram user ID must be in the selected account's effective `allowFrom` or in `commands.ownerAllowFrom`. Wildcards and usernames do not grant Mini App owner access.
- Use a DM. In groups, `/controlui` replies with `open this in a DM with the bot` and sends no button.
- Docker installs: Serve/Funnel modes require the gateway to bind loopback next to `tailscaled`, which bridge networking with published ports cannot satisfy. Run the gateway container with `network_mode: host` and mount the host `tailscaled` socket (`/var/run/tailscale`) plus the `tailscale` CLI into the container.

If `/controlui` replies with `Restricted to the bot owner`, ask your OpenClaw administrator to add the numeric Telegram user ID shown in the reply to the selected bot account's `allowFrom` (for example, `channels.telegram.accounts.ops.allowFrom`) or to `commands.ownerAllowFrom` using a `telegram:<userId>` entry. Keep existing allowlist entries and retry `/controlui` after the configuration change takes effect. The administrator can also add the numeric ID to the Telegram members of an access group already referenced by that owner list.

## Open a 3D preview

In an owner DM, tap **Open 3D** on a [3D preview](/channels/telegram/media#3d-previews) to open only that [Portal](/gateway/portals), without loading the Control UI. The same owner and HTTPS requirements apply as for `/controlui portal <id>`. The button works once for five minutes. If your viewer cannot open inside Telegram, choose **Sign in to Control UI** instead. The sign-in link selects the same Portal without a launch ticket. If it expires, request a fresh preview or send `/controlui portal <id>` for the running viewer.

Other DMs and DMs with inline buttons disabled can receive a regular HTTPS Control UI link instead. It requires the usual Control UI access and contains no launch ticket or Portal credentials. Groups receive neither link. Your device still needs network access to the Portal.

<a id="upgrading-from-dashboard" />

## Upgrading from `/dashboard`

Earlier releases, including OpenClaw 2026.8.x and 2026.9.1, used `/dashboard` to open the Telegram Mini App. Use `/controlui` after upgrading, and update saved instructions, shortcuts, and custom bot-menu descriptions that referred to the Mini App. `/dashboard` now creates or updates a session dashboard; it does not redirect to `/controlui`.

The Gateway registers the new command in the bot menu when the Telegram account starts. The Mini App URL and Tailscale configuration stay the same. Request a fresh `/controlui` button; previous launch links are short-lived.

After an upgrade, wildcard-only access groups no longer grant Control UI launch or Mini App authentication. Add an explicit numeric owner ID to restore access; usernames and wildcards remain insufficient.

## Publish the Mini App

For an existing HTTPS reverse proxy or tunnel, set `gateway.publicOrigin` to its bare origin (for example, `https://gateway.example.com`). The Mini App prefers this origin when `gateway.controlUi.allowedOrigins` is unset or includes the origin (or `"*"`). An explicit list, including `[]`, overrides that default. If the public origin is excluded or is not HTTPS, the Mini App falls back to Tailscale Serve/Funnel.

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

OpenClaw automatically honors `gateway.controlUi.basePath` when building the Control UI and WebSocket URLs.

When the Mini App opens, Telegram provides signed WebApp `initData`. OpenClaw verifies its signature with the selected bot account's token, rejects missing, invalid, expired, or replayed data, extracts the numeric Telegram user ID, and checks owner access again before handing off to the Control UI.

If `/controlui` cannot resolve a published HTTPS URL, it replies with:

```text
Mini App needs an HTTPS gateway URL. Configure an allowed HTTPS `gateway.publicOrigin` or Tailscale Serve/Funnel, then retry /controlui.
```

Check the public origin and Control UI origin allowlist, or make sure Tailscale is running in one of the modes shown above, then retry the command.

The Mini App does not support Telegram Web iframe.
