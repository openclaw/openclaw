---
summary: "Create the Telegram bot token, configure the channel, and approve the first DM"
read_when:
  - Connecting a Telegram bot to OpenClaw for the first time
  - Adding the bot to a group and finding the group chat ID
  - Setting BotFather privacy mode and group permissions
title: "Telegram setup"
sidebarTitle: "Setup"
---

## Quick setup

<Steps>
  <Step title="Create the bot token in BotFather">
    Pick one:

    - **Chat flow**: open Telegram and chat with **@BotFather**. Confirm the handle is exactly `@BotFather`. Run `/newbot`, follow the prompts, and save the token.
    - **Web flow**: open [BotFather's web app](https://t.me/BotFather?startapp). Create the bot in the UI, then copy its token.

  </Step>

  <Step title="Configure token and DM policy">
    Run guided setup and paste the token when asked:

```bash
openclaw channels add --channel telegram
```

    Setup checks the token with Telegram, then offers to connect your own
    Telegram account. Scan the QR code or open the link, tap **Start**, return
    to setup, and confirm the account it shows. Setup then sets `dmPolicy: "allowlist"` with
    only that account, so you can skip the pairing step below. The link carries
    a one-time code.

    Confirm only your own account. An allowed account can also use the bot in
    groups, and open the Control UI with [`/controlui`](/channels/telegram/mini-app) when the Gateway has a
    public HTTPS address.

    Setup offers this only for a new account that uses pairing and has no
    approved senders, direct chat rules, or group access settings. If you skip it, DMs keep using
    pairing.

    To save a token without the guided steps:

```bash
openclaw channels add --channel telegram --token <bot-token>
```

    To edit config by hand instead, put this in `~/.openclaw/openclaw.json`:

```json5
{
  channels: {
    telegram: {
      enabled: true,
      botToken: "123:abc",
      dmPolicy: "pairing",
      groups: { "*": { requireMention: true } },
    },
  },
}
```

    Env fallback: `TELEGRAM_BOT_TOKEN` (default account only). Named accounts must use `botToken` or `tokenFile`.
    Telegram does **not** use `openclaw channels login telegram`. Set the token in config or env, then start the gateway.

  </Step>

  <Step title="Verify the channel">
    <a id="restart-the-gateway" />
    With the default [hot reload](/gateway/configuration/hot-reload), the running
    Gateway applies the new channel configuration. Check that Telegram is ready:

```bash
openclaw channels status --probe
```

    If the Gateway is offline, start it with `openclaw gateway start` for a managed
    service, or `openclaw gateway` to run it in this terminal. If you changed the
    service environment, restart the Gateway to load it.

  </Step>

  <Step title="Approve your first DM">
    Skip this step if you connected your account during setup.

    Open Telegram and send any message to your bot. That message creates the
    pairing request the next command lists:

```bash
openclaw pairing list telegram
openclaw pairing approve telegram <CODE>
```

    Pairing codes expire after 1 hour.

  </Step>

  <Step title="Add the bot to a group">
    Add the bot to your group, then get the two IDs group access needs:

    - your Telegram user ID, for `allowFrom` / `groupAllowFrom`
    - the Telegram group chat ID, as the key under `channels.telegram.groups`

    Get the group chat ID from `openclaw logs --follow`, a forwarded-ID bot, or Bot API `getUpdates`. After the group is allowed, `/whoami@<bot_username>` confirms the user and group IDs.

    Negative supergroup IDs starting with `-100` are group chat IDs. They go under `channels.telegram.groups`, not `groupAllowFrom`.

  </Step>
</Steps>

<Note>
`tokenFile` wins over `botToken`, and both win over `TELEGRAM_BOT_TOKEN`.
</Note>

## Telegram side settings

<AccordionGroup>
  <Accordion title="Privacy mode and group visibility">
    Telegram bots default to **Privacy Mode**, which limits which group messages they receive.

    To see all group messages, do one of these:

    - run `openclaw channels add`, choose Telegram, and answer **Yes** when it asks whether the bot may receive every message in all its groups,
    - disable privacy mode in BotFather via `/setprivacy`, or
    - make the bot a group admin.

    Setup asks this only when it can reach Telegram, and changes the bot after your configuration is saved. Run it again and answer **No** to turn privacy mode back on.

    You can also ask your agent, if you own the Gateway. It proposes the change, and OpenClaw asks you to approve it, naming the bot and what it will be able to read. It asks every time, even with Full access.

    By default, OpenClaw waits up to 10 seconds for the privacy change response headers, another 10 seconds for the body (at most 5 seconds between chunks), and 10 seconds to verify the change. Set `plugin.telegram.bot-settings` in [operation timeouts](/gateway/configuration-reference#operation-timeouts) to share one budget across all three steps. For example, `10000` allows 10 seconds total. If the change times out, check BotFather before retrying: Telegram may already have applied it.

    With privacy mode on, a plain `@<bot_username>` message may not reach the bot. Commands addressed to it, such as `/status@<bot_username>`, and replies to its messages do.

    You do not need to restart the Gateway after changing privacy mode. If group messages still do not arrive, remove and re-add the bot in that group.

  </Accordion>

  <Accordion title="Group permissions">
    Set admin status in the Telegram group settings. Admin bots receive all group messages.
  </Accordion>

  <Accordion title="Helpful BotFather toggles">

    - `/setjoingroups` — allow/deny group adds
    - `/setprivacy` — group visibility behavior

    The same settings are available in [BotFather's web app](https://t.me/BotFather?startapp).

  </Accordion>
</AccordionGroup>
