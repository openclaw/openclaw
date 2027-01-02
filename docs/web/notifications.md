---
summary: "Get OpenClaw notifications in your browser, the macOS app, and chat apps"
title: "Notifications"
read_when:
  - Enabling notifications from Settings
  - Troubleshooting browser or macOS notification permission
  - Comparing Control UI notifications with mobile push
  - Enabling browser alerts when another person mentions you
---

OpenClaw can notify you when something needs your attention, such as an approval request or a finished reply. Set this up in **Settings → Notifications**.

| Where                                            | What you get                                              |
| ------------------------------------------------ | --------------------------------------------------------- |
| Supported browser or installed Control UI        | Browser push for approvals and the categories you turn on |
| OpenClaw macOS app                               | Native macOS notifications                                |
| [Chat apps](#receive-notifications-in-chat-apps) | Direct messages in the chat apps linked to your profile   |
| Browser without push support                     | Status only                                               |

The iOS and Android apps have their own push. See [iOS](/platforms/ios) and [Nodes](/nodes).

In the Control UI, the **Notifications** badge counts requests that arrived since you last opened **Notifications** on any device signed in to your profile. New requests are marked with a dot in the list. Several messages waiting for review from the same person, or several unsent messages in the same chat, share one row and count once, as new when any of them is new. A grey dot on the badge means older requests are still waiting. Update notices and recurring system alerts, such as Gateway overload, always count until they clear. Requests from Incognito sessions are marked as seen only in the browser tab where you opened **Notifications**.

## Enable browser notifications

The Control UI asks for permission the first time you send a chat message. To enable or repair notifications yourself:

1. Open the Control UI and check that it is connected to the Gateway.
2. Open **Settings → Notifications** and select **Enable notifications**.
3. Allow notifications when the browser asks.
4. Select **Test all browsers**. The test goes to every registered browser that has access, including other people's browsers.

You need `operator.write` access. **Unsubscribe** stops notifications in this browser.

**iPhone and iPad.** Install the Control UI with **Share → Add to Home Screen**, then open the installed app. A normal Safari tab cannot receive push.

**Network.** The Gateway sends push directly to your browser vendor's push service, through its HTTP proxy if one is configured (`NODE_USE_ENV_PROXY` or the managed proxy). It refuses push endpoints on loopback, private, and link-local addresses, but allows the `198.18.0.0/15` range that fake-IP proxies use.

**Access.** The Gateway checks your current access before each notification. If your access is revoked, notifications stop. A browser that connects through OpenClaw ID stops when its device or access is removed, or when OpenClaw ID is turned off.

### Choose what reaches each device

- **Account defaults** apply to all your devices.
- **This browser or app** can mute this device, add a source label, or override single categories.

| Setting          | Notes                                                                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Approvals        | On by default.                                                                                                                                                                                    |
| Account security | On by default. See [OpenClaw ID owner alerts](#openclaw-id-owner-alerts).                                                                                                                         |
| Other categories | Off by default: **Agent finished**, agent questions, **Someone mentions me**, **Scheduled task finished**, and **Scheduled task failed**.                                                         |
| Quiet hours      | Notifications in this period are dropped, not sent later.                                                                                                                                         |
| **Agents**       | **All agents** includes agents you add later. **Specific agents** does not. **Use account default** on a device follows later account changes.                                                    |
| **Sessions**     | **Sessions involving me** (default) covers sessions you own, prompted, or were mentioned in. **All sessions** covers every session you can see. Applies to **Agent finished** and questions only. |
| Message detail   | **Private** by default. See [message detail](#message-detail).                                                                                                                                    |

Without a signed-in profile, these settings apply only to this browser.

**Agent finished** is sent when an agent replies and its child agents are done. The device that shows the conversation does not get it. Automations do not send **Agent finished**; turn on **Scheduled task finished** for completed agent and session automations that settle a reply (silent runs, `HEARTBEAT_OK`, and host command or script jobs do not notify), or **Scheduled task failed** for errors.

Selecting a notification opens its approval, question, conversation, or automation run. You always approve or answer in the Control UI.

### Message detail

| Level          | What a notification shows                                                                                                                                                                                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Private**    | Generic text only, such as "Agent finished".                                                                                                                                                                                                                                                       |
| **Names only** | The session's label, or the agent's name. May also name the person, device, task, or automation.                                                                                                                                                                                                   |
| **Detailed**   | Adds a short description: a one- or two-sentence summary of the reply, the question, an excerpt of the message that mentions you, or the approval command. **Scheduled task finished** and **Scheduled task failed** stay at **Names only** and never send background output to the utility model. |

OpenClaw redacts secrets from detailed text. Summaries come from your [utility model](/gateway/config-agents/models). If it does not answer within 4 seconds, you get the **Names only** text. At **Detailed**, approval commands can appear on your lock screen.

### Receive human mention alerts

Turn on **Someone mentions me** in **Settings → Notifications**. It is **off by default** and needs a signed-in Gateway profile. It works in browsers and chat apps, not in the native macOS, iOS, or Android notifications.

You get an alert when someone picks you from the `@` list in a chat you can access. You do not need to be online. Delivery is best-effort.

The [Mentions tab](/concepts/multi-user#temporary-mentions-inbox) works without this setting.

To test it, ask another signed-in person to pick you from the `@` list and send a message. **Test all browsers** does not test mentions.

### Use more than one Gateway on one phone

We recommend one installed app per Gateway. Open each Gateway at its own HTTPS address or base path, install it, and enable notifications there.

One installed app can also switch between Gateways. Then:

- Every Gateway must use the same VAPID key pair. Do this only for Gateways that you trust equally. Set the keys through each Gateway's secure environment or secret manager, never in URLs or command arguments.
- Each Gateway must set `gateway.publicOrigin` to its browser-reachable HTTPS address.
- Connect the app to each Gateway once.

If the page shows **Unavailable** and **Not subscribed** with a key mismatch, select **Unsubscribe**, then **Enable notifications** and **Test all browsers**. Unsubscribing stops notifications from every Gateway in that app. Afterwards, reconnect to each Gateway once.

## Receive notifications in chat apps

You can get the same notifications as direct messages in Slack, Telegram, Discord, Microsoft Teams, Google Chat, or Matrix. You need a signed-in profile with a [linked channel account](/concepts/user-model#channel-identity-links). You do not need browser permission.

Open **Settings → Notifications → Chat apps** and turn on an account. If you are an administrator without linked accounts, OpenClaw may offer to link one. Nothing is linked until you select **Link**.

- Every account is **off** until you turn it on.
- Categories use your **Account defaults** unless you override them for the account. Quiet hours and the agent filter always use the account defaults.
- **Message detail** starts at **Private**, whatever your browser setting is.
- Messages go only to your direct messages, never to groups, channels, or shared threads.
- Some apps need a conversation first. In Telegram, start the bot. In Discord, share a server with the bot. Matrix and Google Chat need an existing direct message.
- OpenClaw does not retry a message that fails.

Without named operator roles (`gateway.roles`), chat apps get only alerts that need no access, such as OpenClaw ID owner alerts.

**When you get no message.** OpenClaw skips a notification when you already see it:

- The conversation is in that same chat account.
- You are viewing the session in the Control UI.
- [Approval forwarding](/tools/exec-approvals) or the channel's own approval messages cover that account.

Approval alerts go to the person who asked and to administrators. OpenClaw does not send another message when an approval is resolved.

### Message layout

A message has a bold title that links to the Control UI, then the text. The link uses your OpenClaw ID address while [remote access](/concepts/experimental-features#openclaw-id-remote-access) is running, or else `gateway.publicOrigin`. Without either, there is no link.

```text
Login fix
Fixed the redirect loop and pushed the branch. Nothing is needed from you.
https://claw.example/chat/research/login-fix
```

## OpenClaw ID owner alerts

When [OpenClaw ID remote access](/concepts/experimental-features#openclaw-id-remote-access) is on, owners get these alerts:

| Alert                                                                                         | Category               | Opens                                        |
| --------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------- |
| A member's browser asks to sign in                                                            | **Approval requested** | The browser approval dialog                  |
| A member or node asks to join                                                                 | **Approval requested** | **Access → People**                          |
| A member used a recovery kit to set up a browser                                              | **Account security**   | That member in **Access → People**           |
| v2: anyone's recovery kit was used to add a device or replace its keys                        | **Account security**   | **Access**                                   |
| Remote access is off because a key file is missing or doesn't match, or newer keys are in use | **Account security**   | **Move to new keys**, on the claw's computer |

- Browser alerts go only to browsers that are OpenClaw ID owner devices. A browser paired directly with the Gateway shows these alerts only in the **Notifications** panel.
- On v2, a member's kit use sends both recovery-kit alerts.
- On v2, when the owner's own kit is used, the alert goes only to browsers and chat apps, not the **Notifications** panel. The Gateway keeps it until a browser or chat app accepts it. If you use neither, you get no alert, so check **Access → Your devices** for devices you don't recognize.
- Chat apps need your profile linked to the OpenClaw ID owner account (**Settings → Profile → Identity**).
- The agent filter does not apply to these alerts. Quiet hours do.
- Approve or deny on an owner device in the Control UI.

## Enable notifications in the macOS app

1. Open **Settings → Notifications** in the OpenClaw macOS app.
2. Select **Enable notifications** while the permission shows **Not requested**.
3. Approve the macOS permission prompt.
4. Select **Send test**.

The app also asks after your first chat reply. If the permission shows **Denied**, select **Open System Settings** and allow notifications for OpenClaw there.

### Background session completion

When you start a session in the background from **New Session**, the macOS app notifies you when it finishes. Keep the dashboard open; you can minimize its window. Select the notification to open the session. Other chat replies do not send native notifications.

## Troubleshooting

### Enable is unavailable

Check **Browser support**, the Gateway connection, and **Gateway access**. You need `operator.write`; session-only guest access is not enough. With only `operator.read`, you can see settings but not change them.

### Browser permission is blocked

The page cannot ask again. Allow notifications for the Control UI in the browser's site settings, then reload Settings.

### Permission is granted but the browser is not subscribed

Select **Enable notifications**, then turn on the categories you want.

### Service worker is not ready

Hard-refresh the page. If that does not help, clear site data for the dashboard address and reconnect. Clearing site data also deletes unsent drafts.

### Web Push asks for a Doctor migration

Stop the Gateway, then run `openclaw doctor --fix`.

### An enabled notification does not arrive

Check quiet hours, mute settings, and the agent filter first. Then check the Gateway's `gateway/web-push` logs. They show the endpoint host and the HTTP status or refusal reason. Review these logs before you share them.

HTTP 404 and 410 mean the browser's subscription is dead, and OpenClaw removes it. Enable notifications again in that browser. OpenClaw does not retry a failed notification. To avoid reusing a stale connection, the Gateway closes idle pooled connections to the push service after 15 seconds and opens a fresh connection for the next send.

### A chat app account says Not delivered

For Telegram:

- **Open it in Telegram and press Start**: open the bot and press **Start**. With [several bots](/channels/telegram#multi-agent-account-ownership), do this for each one.
- **You blocked this Telegram bot**: unblock the bot in Telegram.
- **Use the numeric user ID**: the account was linked by username. Link the numeric user ID instead.

For Discord:

- **Allow direct messages from members of a server you share with the bot, or unblock it**: in the server you share with the bot, open **Privacy settings** and turn on **Direct Messages**, or unblock the bot.
- **You don't share a server with it**: join a server the bot is in.
- **Discord has no user with this ID** or **link the numeric Discord user ID**: link your numeric Discord user ID.

See [Set up Discord notifications](/channels/discord/sessions-and-events#receive-openclaw-notifications).

### Tests arrive but approval requests do not

Reload the Control UI once. Your device and your role need `operator.approvals` and `operator.read`, and you must be allowed to see that request.

If one app switches between Gateways, check the [shared key and public address](#use-more-than-one-gateway-on-one-phone).

### A mention is missing or produces no browser alert

- The sender must pick you from the `@` list. Typing your name is not enough.
- Sign in with the profile that was mentioned, and check that you can still open the session.
- Incognito and Goal messages do not support mentions.
- If the mention is in **Notifications → Mentions**, check this browser's subscription, **Someone mentions me**, quiet hours, mute settings, and the agent filter.
- A mention disappears from the list when you dismiss it on another device, when it expires, or when you lose access to the session.

## Related

- [Control UI PWA and Web Push](/web/control-ui/connect-and-pair#pwa-install-and-web-push)
- [iOS push delivery](/platforms/ios)
- [Node notification commands](/nodes)
