---
summary: "Enable and test browser or macOS notifications from the Control UI"
title: "Notifications"
read_when:
  - Enabling notifications from Settings
  - Troubleshooting browser or macOS notification permission
  - Comparing Control UI notifications with mobile push
  - Enabling browser alerts when another person mentions you
---

OpenClaw can ping you when something needs your attention, including an exec or plugin approval request. The ping arrives in the browser that runs the Control UI. It can also arrive through native macOS notifications when you use the OpenClaw macOS app. Your first chat send may request permission automatically. **Settings → Notifications** remains the place to enable or repair the current device. Use the same page to check its status and send a test.

This page covers those two surfaces. It does not control channel reaction notifications, Android notification forwarding, or iOS background push. The mobile apps register for push through their own node paths. See [iOS](/platforms/ios) and [Nodes](/nodes).

## Which surface you get

What the Notifications page controls depends on where you opened it:

| Where Settings is open                            | Transport                                          | What you can do                                                                                         |
| ------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Supported web browser or installed Control UI PWA | Browser Push API via the Control UI service worker | Receive approvals and enabled attention categories, manage this browser's subscription, and send a test |
| OpenClaw macOS app                                | Native macOS notifications                         | Grant app permission, jump to System Settings when blocked, send a local test                           |
| Browser without Push API support                  | None                                               | Status only. Enable and test stay unavailable                                                           |

The macOS app deliberately uses the native permission flow instead of browser push. That is the notification system your Mac already respects.

If a notification action fails, a brief notice appears in the Control UI with a next step when the cause is known. If OpenClaw can’t confirm a change that already started, check the last confirmed settings before trying again.

## Enable browser notifications

The Control UI asks for notification permission automatically the first time you send a chat message when your current Gateway access permits browser notification setup. That includes sends from **New Session** or **Start in background**. The prompt appears once per browser and origin. **Settings → Notifications** remains the manual path for enabling or repairing notifications, including after you deny the automatic prompt.

1. Open the Control UI in a browser that supports service workers, `PushManager`, and notifications.
2. Make sure the Control UI is connected to the Gateway.
3. Open **Settings → Notifications** and select **Enable notifications**.
4. Allow notifications when the browser asks.
5. Select **Test all browsers** — this sends a test to every registered browser on the Gateway, including other people’s browsers.

Behind the scenes, enabling creates a push subscription in this browser and registers its endpoint and keys with the Gateway. The Gateway binds the subscription to the browser's paired device and, when operator roles are enabled, its authenticated user profile. The Gateway keeps browser subscriptions and its VAPID signing key in `state/openclaw.sqlite` — there is no `openclaw.json` key to edit. When the Control UI reconnects, existing subscriptions are reconciled with the Gateway automatically.

You can register a browser or change its notification settings while the Gateway prepares alerts. The Gateway checks each recipient's current access before sending, even when an alert waits for a detailed summary.

Approval notifications use generic lock-screen text. Command, working-directory, prompt, and plugin details stay out of the push payload. Selecting the notification opens the authenticated `/approve/<approvalId>` page. Before each send, the Gateway rechecks the paired device's current approval scopes, operator role, user profile, and approval visibility. A revoked or downgraded browser stops receiving approval pushes without needing to unsubscribe first.

### Choose what reaches each device

After subscribing, **Settings → Notifications** exposes two preference layers:

- **Account defaults** follow a durable authenticated user profile across devices. They control approval requests and updates, agent completion, agent questions, and human mentions. They also control scheduled-task failures, background-task failures, OpenClaw ID account security, lock-screen detail, quiet hours, timezone, and an optional agent allowlist.
- **This browser or app** can mute one browser profile or installed Home Screen app. It can also add a source label or override individual categories. The account defaults stay unchanged. Native OpenClaw app notifications are configured separately.

Use **Agents** to choose from the Gateway’s available agents by name. Search the list when needed, then save the selection. The picker closes immediately. While **Saving…** is shown, the agent names are a preview. If the save cannot be confirmed, the row returns to the last confirmed scope. Reopen the picker to review your choices and retry. **All agents** includes agents added later; choosing every currently listed agent under **Specific agents** does not. Removing the last specific agent does not save an empty selection: choose another agent or explicitly switch to **All agents**. On a device, **Use account default** follows later account changes rather than copying today’s list. Saved agents that are not in the current list remain selected until you deliberately remove them. Cancel closes the picker without changing your preferences.

Single-user Gateways use their durable owner profile for account defaults, so those preferences follow the owner across devices. Connections without a profile keep the controls but store preferences only with the current browser subscription. Preferences never grant access: every delivery still rechecks the paired device, current role and scopes, authenticated profile, and session visibility. Multi-user events without an authoritative session owner are suppressed instead of being broadcast to every operator.

Browsers managed through OpenClaw ID use their current membership role for notifications, even when their linked local profile has a different role. Removing the device or turning off OpenClaw ID stops its notifications. Signing in locally again in that same browser does not remove its ID device binding; a separate locally paired browser keeps its local role. If the Gateway cannot establish the ID binding during registration, reconnect before enabling notifications again.

By default, approval request and resolution notifications and [OpenClaw ID account security](#openclaw-id-owner-alerts) alerts are enabled, and every other attention category is opt-in. Quiet hours suppress matching sends rather than queueing stale alerts for later delivery.

Selecting an attention notification opens its question, conversation, or automation run on the Gateway that produced it. **Agent finished** waits for completion. A parent waiting for child agents does not count as finished. The device currently showing that conversation does not receive its **Agent finished** push; other subscribed devices still do. Hiding the conversation or opening another one restores normal notification delivery for that device. Automation failures use **Scheduled task failures**, without also generating a **Background task failures** alert for the same run.

**Agent finished** is sent only when an agent actually replied. A message addressed only to people doesn't start the agent, so it sends a mention but no **Agent finished**. An injected message doesn't send it either.

If a question is answered, cancelled, or expires before the Gateway hands off its notification, the Gateway skips the browser push or linked chat message. A notification that was already sent still opens the question's current state.

**Sessions** chooses which sessions' **Agent finished** and agent question notifications reach you:

- **Sessions involving me** (default): sessions you own, have prompted, or were mentioned in. This is the sidebar's [Involving me](/concepts/multi-user) filter for your signed-in profile, including **Hide from Involving me** and **Show in Involving me**.
- **All sessions**: every session you can see.

Either way, the Gateway rechecks that you can still see the session before it sends. Mentions and approvals that ask you personally always reach you, whatever **Sessions** is set to. Account security and **Scheduled task failures** aren't about one session, so **Sessions** doesn't apply to them. **Sessions** is an account default shared by browsers and chat apps; an installed app or a linked chat account can override it.

Automation runs never send **Agent finished**, in browsers or chat apps. That covers runs in an automation's own session and runs an automation starts in an existing conversation. When you send a message into that run, its reply counts as an ordinary reply and notifies normally. A failed automation still alerts through **Scheduled task failures**.

The detail levels are:

- **Private** — a generic title, such as "Agent finished" or "Approval requested", and generic text only.
- **Names only** — the title is the session's label. Without one, the title is the agent's name, "OpenClaw ID", or the automation's name. The text may include a sanitized person, device, task, or automation label.
- **Detailed** — adds a short description of what happened, drawn from the conversation:
  - **Agent finished**: one or two sentences from the [utility model](/gateway/config-agents/models) on what the agent did and whether anything is needed from you.
  - **Agent has a question**: the question itself when it is short, otherwise a one-line gist from the utility model.
  - **Someone mentions me**: a short excerpt of the mentioning message.
  - **Approval requested**: the command, or the plugin approval's title.

Detailed text is flattened to plain text, bounded, and passed through the same sanitizer as approval commands, which redacts secrets. The summary prompt tells the model never to include tool output, file contents, or secrets. Raw prompts, tool output, environment values, and errors never enter a notification at any level.

The Gateway generates at most one summary per notification, only after a recipient with **Detailed** passes the access recheck, and reuses it for every browser and chat app. It waits at most 4 seconds. On a timeout, a refusal by the session owner's model policy, a disabled utility model, or any error, the notification is sent with the **Names only** wording instead; nothing retries. Summaries use the configured utility model chain, including its fallbacks, inside that same bound.

For **Agent finished**, question, and approval alerts, **Names only** and **Detailed**
use the current explicit session label as the title when the event has exactly one
authoritative session target and the recipient can read it. Mentions use the
mentioned conversation's title. The label is sanitized and bounded by the existing
notification-label policy. Unnamed sessions, multiple targets, and unavailable
label metadata fall back to the agent's display name, then its id. Raw session keys,
generated titles, and message text are never used as label fallbacks. Browser
approval alerts are titled with the agent's name. **Private** remains generic. This
does not change native macOS or mobile notifications.

On iPhone and iPad, Web Push is available only after two steps. First, install the Control UI with **Share → Add to Home Screen**. Then open that installed app. A normal Safari tab remains usable for the Control UI. In that tab, the Notifications page reports the install requirement. It does not attempt to dereference an unavailable `PushManager`.

**Test all browsers** asks the Gateway to push a test message to every registered browser subscription. Tests intentionally check transport only. Approval requests are targeted to authorized device bindings. **Unsubscribe** removes the current browser's endpoint from the Gateway only when its paired device and user profile still own the subscription. It then unsubscribes locally. Reconnecting under another profile can transfer the browser subscription only with its existing subscription keys. Knowing an endpoint alone cannot change its owner or remove it.

Browser notifications open inside the browser that subscribed. A browser that subscribed through the OpenClaw ID loader opens the page on the claw's OpenClaw ID address without a Gateway handoff. Otherwise it would be switched to `gateway.publicOrigin`, which it may not be able to reach.

Automatic dismissal requires a browser subscription bound to your signed-in Gateway profile.
When you view a final reply in the foreground, that browser dismisses its matching completion alert.
Device-only subscriptions without a Gateway profile still require manual dismissal.
Opening a session or loading history alone does not count. Unseen replies, other profiles,
and older alerts without matching message identity remain untouched.
The Gateway preserves the alert text and eligible avatar before adding compact matching metadata.
If that metadata would exceed the push service’s payload limit, the Gateway sends
the alert without it. That alert needs manual dismissal.

When a completion alert arrives, the browser rechecks final replies still visible in the foreground.
A matching alert can disappear shortly after it appears.
If you already left the reply, view it again or dismiss the alert manually.
The browser does not retain read acknowledgments.
This does not synchronize dismissal across devices or change other notification categories.

The Gateway sends Web Push directly to the browser vendor's push service. This works with a self-hosted Gateway and does not use the OpenClaw-hosted iOS relay. Subscription endpoints must be public HTTPS hosts: the Gateway refuses loopback, private-network and link-local endpoints at registration and again at delivery, including names that resolve to them. The `198.18.0.0/15` range used by fake-IP proxies stays allowed. When the Gateway reaches the internet through an HTTP proxy (`NODE_USE_ENV_PROXY` or its managed proxy), Web Push still goes through that proxy.

### Receive human mention alerts

After subscribing in a supported browser or installed Control UI PWA, turn on **Someone mentions me** under **Settings → Notifications**. The category is **off by default** and requires a signed-in Gateway profile. Account defaults can enable it across your devices. The current browser can override or mute it. These category controls appear for subscribed web clients, not the native macOS notification settings.

Only browsers bound to the mentioned profile receive the alert. Each delivery rechecks the device, current profile and role, read scope, and session visibility. It then applies the category setting, quiet hours, and agent filter. Being online is not required. With **Private** detail, the alert says only that someone mentioned you in a conversation. **Names only** may include the sanitized sender and session labels. **Detailed** adds a short, sanitized excerpt of the message. Selecting it opens the session through the normal authenticated Control UI route.

The [Mentions tab](/concepts/multi-user#temporary-mentions-inbox) works without Web Push permission or this setting. Its entries and dismissals survive Gateway restarts within the seven-day retention window. Opening **Notifications**, reconnecting, or restarting the Gateway does not resend old entries as browser notifications. The service worker shows browser alerts. Updating the panel does not create a second OS notification. Human mention alerts are not implemented through the native macOS or iOS/Android push paths.

To check targeting, have another eligible signed-in person select you from the chat `@` picker and send a normal message. Check **Notifications → Mentions**, then check the enabled browser alert. **Test all browsers** only checks browser push transport and can reach every registered subscription. It does not prove that a human mention was selected, committed, or addressed to your profile. Delivery is best-effort, not an exactly-once guarantee.

### Use more than one Gateway on one phone

The recommended self-hosted setup is one Control UI service-worker scope per Gateway. Open or install each Gateway's PWA from its own HTTPS origin or base path. Enable notifications there. Reconnect once after upgrades. Each scope then owns an independent browser subscription, and approval links return to the Gateway that created them.

A single installed PWA can also switch among remote Gateways. Every Gateway behind that PWA must then use the same VAPID keypair. Each must also set `gateway.publicOrigin` to its browser-reachable HTTPS origin. Reconnect the PWA to each Gateway once so each one registers the shared browser subscription and current device/profile binding. Approval notification links stay inside the installed PWA's scope and carry the owning Gateway URL in their fragment. The Control UI removes the fragment before authentication and uses the normal remote-Gateway handoff.

The browser Push API permits only one application-server key per service-worker registration. If a PWA subscription belongs to a different VAPID key, OpenClaw removes the unusable row from the current Gateway. OpenClaw also shows **Unavailable** and **Not subscribed**, with an error explaining the mismatch. To switch that PWA scope to the current Gateway, select **Unsubscribe**, then **Enable notifications** and **Test all browsers**. Unsubscribing deactivates the shared browser subscription for every Gateway registered through that scope. After re-enabling, reconnect to each Gateway once.

Sharing a private VAPID key and browser endpoint makes those Gateways one push-signing trust domain. Use that layout only for Gateways you trust equally. Configure VAPID values through each Gateway process's secure environment or secret manager. Do not place private keys in URLs or command arguments.

## Receive notifications in chat apps

The same attention notifications can also arrive as direct messages in the chat apps linked to your profile, such as Slack, Telegram, Discord, Microsoft Teams, Google Chat, or Matrix. This needs a signed-in profile with at least one [linked channel account](/concepts/user-model#channel-identity-links). It does not need browser notification permission.

Open **Settings → Notifications → Chat apps**. Each linked account is listed with its own switch:

- Every account is **off** until you turn it on, including approval requests. A link establishes who you are; it is not consent to receive messages there.
- Categories use your **Account defaults** unless the account overrides them. Quiet hours and the agent filter always come from the account defaults.
- **Message detail** defaults to **Private** for chat apps, whatever the browser default is. Private messages say only what happened, such as "An agent has a question for you."
- Each message links to the conversation, question, approval, or automation in the Control UI. The link's address is chosen when the message is sent:
  - While [OpenClaw ID remote access](/concepts/experimental-features#openclaw-id-remote-access) serves the claw, the link uses the claw's OpenClaw ID address, `https://<name>-<account tag>.<loaderDomain>`. That means the claw is linked, its tunnel is running, its keys are accepted, and Discovery hasn't replaced its binding.
  - Otherwise, the link uses `gateway.publicOrigin`.
  - Without either, the message has no link.

  Both addresses keep `gateway.controlUi.basePath`, because the loader forwards paths and queries to the Gateway unchanged. A signed-out browser signs in first and then opens the linked page.

### Message layout

Chat app messages use OpenClaw's channel-neutral [message presentation](/plugins/message-presentation): a bold title that links into the Control UI, then the body. The title follows the detail level as described above. The chat bot already shows which agent is writing, so the message doesn't repeat it. The title opens the conversation, the question, or the approval. It only opens the Control UI; approving, denying, or answering never happens in the chat app. Without a link, such as when the Gateway has no public address, the title is plain bold text.

Each channel renders the presentation natively where it can. For example, an **Agent finished** message at **Detailed** arrives in Slack as these blocks:

```json
[
  {
    "type": "section",
    "text": {
      "type": "mrkdwn",
      "text": "*<https://claw.example/chat/research/login-fix|Login fix>*"
    }
  },
  {
    "type": "section",
    "text": {
      "type": "mrkdwn",
      "text": "Fixed the redirect loop and pushed the branch. Nothing is needed from you."
    }
  }
]
```

Telegram sends a bold link as the title, and Discord a bold Markdown link in message components. Session titles and summaries are escaped for each channel, so their punctuation shows as written and cannot break the link. A channel without rich message support receives the same content as plain text:

```text
Login fix
Fixed the redirect loop and pushed the branch. Nothing is needed from you.
https://claw.example/chat/research/login-fix
```

Messages go only to direct messages with you. OpenClaw never posts a notification to a group, channel, or shared thread, and never falls back to one. A channel that cannot address you directly is skipped. Some channels can only message people who already have a conversation with the bot: a Telegram user must have started the bot, a Discord user must share a server with the bot, and Matrix or Google Chat need an existing direct message. Those sends fail once per notification; OpenClaw does not retry them.

When a linked account can't be reached, its row under **Chat apps** says why, for example **Not delivered: Telegram won't let this bot message you until you open it in Telegram and press Start.** The Gateway logs the reason once, when it first appears, and clears it when a later message to that account succeeds. A reason that comes from a refused send is kept in Gateway memory, so after a restart it shows again only once the next send is refused. A link the channel can never reach, such as a Telegram username instead of the numeric user ID, shows its reason right away.

Before every message, the Gateway rechecks that the link still exists, that your profile still exists, and that your current named operator role grants the notification's scopes and your current access to the session. Chat app delivery starts from a person, not a paired device, so it uses the profile's role only. Without named operator roles (`gateway.roles`), only alerts that need no access, such as the OpenClaw ID owner alert, are sent.

Some notifications are skipped because you already see them:

- The chat account the conversation is happening in. A mention inside a Slack thread does not also arrive as a Slack DM on that workspace account.
- For **Agent finished**, the chat conversation the run's reply went to. A turn you start from a Slack DM already answers you there, so it sends no extra Slack DM; a turn you start from the Control UI in the same session still does, and so does a turn answered in a Slack channel. Browser notifications are unaffected.
- Any session you are currently viewing in the Control UI.
- Approvals that [approval forwarding](/tools/exec-approvals) already sends to that direct message, or that a channel account's native approval handler delivers.

An approval alert reaches the person who requested it, or anyone whose role includes `operator.admin`. A request restricted to specific reviewer devices reaches administrators only. An account whose native approval handler is running is skipped for every approval, even ones that handler filters out.

Approval messages announce the request only. When it is resolved or expires, OpenClaw sends nothing more; the link opens the approval page, which shows the current state.

OpenClaw ID owner alerts reach the person linked to the claw's OpenClaw ID owner account. See [OpenClaw ID owner alerts](#openclaw-id-owner-alerts).

If you are an administrator, have no linked chat accounts, and a configured channel has concrete direct-message allowlist entries, the section offers to link the first entry to you, for example **Link 123456789 on Telegram to you?** Nothing is linked until you select **Link**. **Dismiss** hides the offer for your profile.

Settings are saved to your profile in the `notifications.channels.v1` preference, one entry per linked account.

## OpenClaw ID owner alerts

When [OpenClaw ID remote access](/concepts/experimental-features#openclaw-id-remote-access) is on, owners see the following alerts in **Notifications**. Each alert is also sent once when it first appears:

| In-app alert                                                                                  | Category               | Opens                                        |
| --------------------------------------------------------------------------------------------- | ---------------------- | -------------------------------------------- |
| A member's browser asks to sign in                                                            | **Approval requested** | The browser approval dialog                  |
| A member or node asks to join                                                                 | **Approval requested** | **Access → People**                          |
| A member used a recovery kit to add a browser                                                 | **Account security**   | That member in **Access → People**           |
| Remote access is off because a key file is missing or doesn't match, or newer keys are in use | **Account security**   | **Move to new keys**, on the claw's computer |

**Account security** is on by default, like **Approval requested**, because these alerts report access changes that need the owner. Turn it off under **Account defaults**, for one browser, or for one chat app account. These alerts are about the claw, not an agent, so an agent filter does not hold them back; quiet hours still do.

They reach the claw's owners, the same people who see these alerts in **Notifications**:

- Web Push goes to browsers that are OpenClaw ID owner devices of this claw right now. Members' browsers get none, even with an administrator role. A browser paired directly with this Gateway gets none either: it sees these alerts in **Notifications** only while it is connected from the claw's own computer, which a push notification can't check, so that browser relies on the in-app panel.
- Chat apps go to the person linked to the claw's OpenClaw ID owner account (**Settings → Profile → Identity**). Without that link, no chat app alert is sent.

**Private** detail says only "OpenClaw ID needs your approval." or "OpenClaw ID needs your attention." **Names only** and **Detailed** name the requester and browser, for example "Josh (`josh@example.com`) is asking to sign in from Safari on iOS." Approving or denying still happens on an owner device in the Control UI; a notification has no approve button.

An alert already in **Notifications** when the Gateway starts is not sent again, so a restart does not repeat alerts. A request that is decided, cancelled or expired before its message goes out is not sent. Key alerts are found when remote access starts, so each Gateway start that still refuses its keys sends one again. The in-app toasts and join-request prompt in an open Control UI stay as they are; an alert is sent even while you are viewing the Control UI.

## Enable notifications in the macOS app

While permission is **Not requested**, the macOS app also asks automatically after the reply to your first chat message finishes, or right away when you start a session in the background. It never opens System Settings automatically after a denial. Use **Settings → Notifications** to manage permission manually.

1. Open **Settings → Notifications** in the OpenClaw macOS app.
2. Select **Enable notifications** while the permission shows **Not requested**.
3. Approve the macOS permission prompt.
4. Select **Send test** to post a local OpenClaw notification.

If the permission shows **Denied**, macOS will not re-prompt. Select **Open System Settings**. Allow notifications for OpenClaw there. Then switch back. The page rechecks permission when the app regains focus. This permission belongs to macOS, not to Gateway config.

### Background session completion

You can start a session in the background from **New Session**. The macOS app then posts a native notification after that run finishes. This requires notification permission to be already granted. Keep the originating dashboard loaded while it runs. You can minimize its window or work in another app. An in-app completion message also appears. Selecting the session before it finishes suppresses its completion notice.

The native notification uses generic text, without the session title, prompt, or response. Select it to open the session on its originating Gateway, including when that window has since closed. If that Gateway connection changed, open the session from the correct Gateway's session list instead. Do the same if the notification expired after an app restart.

This is the **New Session** background-start flow, not a native notification for every chat response. Browser **Agent finished** preferences remain separate. Completing a background run never opens a new permission prompt. Enable notifications in Settings first.

## Troubleshooting

### Enable is unavailable

Check **Browser support**, the Gateway connection, and **Gateway access** separately. Notification setup and preference changes require broad `operator.write` access; session-only guest scopes do not permit them. The page shows **Unavailable** and does not ask for browser permission when this access is missing.

A connection with only `operator.read` can read preferences for an existing subscription, but cannot change them or enable notifications. **Unsubscribe** still removes an existing local browser subscription when remote removal is denied. Browser permission is independent and remains unchanged.

### Browser permission is blocked

A denied browser permission cannot be reopened from the page. Allow notifications for the Control UI origin in the browser's site settings, then reload Settings.

### Permission is granted but the browser is not subscribed

Browser permission and the Gateway subscription are separate. Select **Enable notifications** to register this browser, then enable the categories you want, such as **Someone mentions me**. Reloading or sending another message does not automatically subscribe a browser whose permission is already granted. This preserves an intentional unsubscribe.

### Service worker is not ready

The Control UI waits up to 10 seconds for its service worker. If that times out right after an update, hard-refresh the page. If an old worker sticks around, clear site data for the dashboard origin and reconnect.

### Web Push asks for a Doctor migration

Run `openclaw doctor --fix` with the Gateway stopped. Web Push refuses to use the retired JSON stores until Doctor imports them into SQLite.

### An enabled notification does not arrive

Check the Gateway's `gateway/web-push` logs. Preparation failures include the
category, stage (`subscriptions`, `sender`, or `authority`), error class, cause,
and stack. Push-service failures include the subscription ID, endpoint host,
HTTP status or the refusal reason, and whether the subscription will be pruned or
retained. These diagnostics are written raw to local logs; review them before
sharing.

HTTP 404 and 410 responses remove the dead subscription unless a newer
registration has replaced it. Re-enable notifications in that browser to
subscribe again. Other failures retain the subscription. Failed events are not
automatically retried; `retry=false` records that decision. A cleanup warning
means removal failed, so the stale subscription may be attempted on the next
event. Correct the reported storage problem before testing again.

### A chat app account says Not delivered

The reason comes from the chat app. For Telegram:

- **Open it in Telegram and press Start**: you have never started this bot, so Telegram refuses to let it message you. Open the bot, press **Start**, and the next notification arrives. Linking through a DM pairing approval or a `link` code already does this, because you messaged the bot to link.
- **You blocked this Telegram bot**: unblock the bot in Telegram.
- **Use the numeric user ID**: the account was linked by username. Telegram bots can't open a DM by username; link the numeric user ID instead.

In a [multi-account Telegram setup](/channels/telegram#multi-agent-account-ownership), each bot is a separate account: starting one bot does not let another message you.

For Discord:

- **Allow direct messages from members of a server you share with the bot, or unblock it**: your Discord privacy settings or a block stop the bot. In the server you share with the bot, open **Privacy settings** and turn on **Direct Messages**, or unblock the bot.
- **You don't share a server with it**: Discord bots can only message people in a server with them. Join a server the bot is in.
- **Discord has no user with this ID** or **link the numeric Discord user ID**: the link is wrong or uses a username. Link your numeric Discord user ID instead.

[Set up Discord notifications](/channels/discord/sessions-and-events#receive-openclaw-notifications) covers linking.

### Tests arrive but approval requests do not

Reconnect or reload the Control UI once so an older subscription is bound to the current paired device. The device must still have `operator.approvals` and `operator.read`. When Gateway roles are enabled, the current user profile's role must allow those scopes too. Approval visibility and session-sharing rules can intentionally exclude a request that the same Gateway sends to another operator.

For a single PWA that switches among Gateways, also check two things. Every Gateway must use the same VAPID keypair. Every Gateway must have a browser-reachable `gateway.publicOrigin`. Separate PWA origins or base-path scopes do not need to share VAPID keys.

### A mention is missing or produces no browser alert

Check that the sender selected your profile from the picker, rather than only typing your name. Check that the original message reached the transcript. Sign in with the same profile and check that you still have access to the session. Incognito, Goal, catalog, suggestion-only, and command-send modes do not support human mentions.

If the entry is in **Notifications → Mentions**, check this browser's subscription and **Someone mentions me**. Also check quiet hours, mute overrides, and the agent filter. An in-app mention does not imply permission to show a browser notification. If the entry disappeared, it may have been dismissed from another browser using your profile. It may also have expired, been evicted, or become inaccessible after a session access change. Gateway restarts preserve retained entries and dismissals. The retained chat message is independent of the entry in **Mentions**. Entries already lost before durable storage was introduced are not recovered from old messages.

## Related

- [Control UI PWA and Web Push](/web/control-ui/connect-and-pair#pwa-install-and-web-push)
- [iOS push delivery](/platforms/ios)
- [Node notification commands](/nodes)
