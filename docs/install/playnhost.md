---
summary: "Host OpenClaw on PlayNHost"
read_when:
  - Setting up OpenClaw on PlayNHost
  - Looking for managed OpenClaw hosting you reach from Telegram or Discord
title: "PlayNHost"
---

Run a persistent OpenClaw Gateway on [PlayNHost](https://playnhost.com/openclaw-hosting/). OpenClaw runs in a managed container; you configure it in the PlayNHost panel and talk to your agent from **Telegram** or **Discord**.

The Control UI is not offered on PlayNHost; see [Limits](#limits).

## Prerequisites

- A PlayNHost account
- An API key from Anthropic, Google Gemini, OpenAI, OpenRouter or xAI
- A Telegram bot token from [BotFather](https://t.me/BotFather), a Discord bot token with **Message Content Intent** turned on, or both

## Setup

<Steps>
  <Step title="Create the server">
    1. On the [PlayNHost OpenClaw page](https://playnhost.com/openclaw-hosting/), pick a plan (2 GB, 4 GB or 8 GB of memory) and a region. See [Memory](#memory) for the size.
    2. Press **Create Server** and complete checkout.
    3. The server appears in the [PlayNHost panel](https://panel.playnhost.com). When the install finishes, the console shows:

    ```text
    [PlayNHost] OpenClaw is ready to start. Add an AI provider key and a Telegram or Discord bot token on the Agent page, then press Start.
    ```

  </Step>

  <Step title="Add your key, token and user ID">
    Open the server's **Agent** page. It has three cards:

    - **AI provider**: one key is enough.
    - **Chat apps**: a Telegram bot token, a Discord bot token, or both.
    - **Who can message it**: your Telegram user ID, your Discord user ID, or several separated by spaces or commas.

    Keys and tokens are stored encrypted, are not shown again, and reach OpenClaw as environment variables.

    <Note>
    Until a user ID is set, nobody can message the agent. See [Find your user ID](#find-your-user-id).
    </Note>

  </Step>

  <Step title="Start OpenClaw">
    Press **Start**. The first start installs OpenClaw, which takes about a minute. The console then prints `[PlayNHost] Your agent is running`.
  </Step>

</Steps>

## Find your user ID

- **Telegram**: start the agent without an ID and send your bot any message. It answers with your Telegram user ID. Ignore the pairing code in that reply: on PlayNHost, who can message the agent is set by the IDs on the Agent page. Put the ID there, then restart.
- **Discord**: in Discord, turn on Developer Mode, right-click your name and choose **Copy User ID**. Put it on the Agent page, then restart.

Changes on the Agent page apply the next time the agent starts.

## Verify your setup

Send your bot a message from the account you allowed. OpenClaw answers in the same chat.

## What PlayNHost manages

- **Updates**: with the OpenClaw version set to `latest` (the default), each start checks npm and installs a newer release. Enter an exact release, such as `2026.11.1`, to stay on it. Your agent's memory and settings are kept.
- **Restarts**: if the Gateway stops by itself, it is started again. If it stops again within 60 seconds, it stays stopped until you press **Start**.
- **No open port**: the Gateway listens on loopback inside the container, with a gateway token the panel generates. The agent connects out to Telegram and Discord.
- **Managed settings**: at every start PlayNHost sets loopback and token auth for the Gateway, the chat apps from your tokens, and the allowed users from the Agent page. If the agent's settings are changed while it runs to break one of these rules (for example by turning on WhatsApp or another channel, or letting in someone who is not on the Agent page), the agent is stopped and the change is undone at its next start.
- **Files and backups**: state and workspace live in `.openclaw`. You can see them in the panel's file manager or over SFTP, and they are included in the server's backups.

Settings on the Agent page, under Code, Settings:

| Setting          | Variable           | Default  | Description                                                                                                                      |
| ---------------- | ------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| OpenClaw version | `OPENCLAW_VERSION` | `latest` | `latest` (updated on every start) or an exact release.                                                                           |
| AI model         | `AI_MODEL`         | empty    | `provider/model`. Empty: the model set in OpenClaw itself, otherwise a default for the provider whose key is set (OpenAI first). |

## Limits

- **No Control UI.** Use OpenClaw from Telegram or Discord.
- **Telegram and Discord only.** WhatsApp is not allowed: if it is turned on, it is switched off, its plugin is removed and that start stops.
- **No browser automation.** The server has no Chrome.
- **API keys only.** Each provider is set with an API key on the Agent page.

## Memory

The smallest plan has 2 GB. In PlayNHost's tests with OpenClaw 2026.11.1, with no model or chat app connected yet:

| Memory limit | Result                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------- |
| 1 GB         | The Gateway took 74 seconds to come up, OpenClaw warned about memory, and two of its processes were killed |
| 2 GB         | Ready in 19 seconds, about 1.1 to 1.5 GB in use at rest                                                    |

At 2 GB one start reached 2,033 of 2,048 MiB, so PlayNHost recommends the 4 GB plan for headroom. Busy agents were not measured.

## Troubleshooting

**"Your agent is not set up yet"**: the agent needs an API key from one AI provider and a Telegram or Discord bot token. Add them on the Agent page, then press **Start**.

**Bot does not answer**: check that your user ID is on the Agent page under **Who can message it**, restart, then read the console.

**Not running after 10 minutes**: the console says so. The usual causes are a wrong AI provider key or bot token, or too little memory.

## Next steps

- [Telegram](/channels/telegram): bot setup
- [Discord](/channels/discord): bot setup and permissions
- [Gateway configuration](/gateway/configuration): all config options

## Related

- [Install overview](/install)
- [VPS hosting](/vps)
- [Hostinger](/install/hostinger)
