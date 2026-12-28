---
summary: "Fresh sessions, context truncation, full resets, groups, and multi-agent setups"
title: "Sessions and multiple chats"
read_when:
  - You are managing sessions, resets, or context limits
  - You run multiple chats, groups, or bots
---

## Sessions and multiple chats

<AccordionGroup>
  <Accordion title="How do I start a fresh conversation?">
    Send `/new` or `/reset` as its own message. See [Session management](/concepts/session).
  </Accordion>

  <Accordion title="Do sessions reset automatically if I never send /new?">
    No. Long conversations are compacted instead. You can turn on automatic resets, daily at a set hour or after an idle time:

    ```json5
    {
      session: {
        reset: { mode: "daily", atHour: 4 },
        resetByType: {
          group: { mode: "idle", idleMinutes: 120 },
          thread: { mode: "daily", atHour: 6 },
        },
        resetByChannel: {
          discord: { mode: "idle", idleMinutes: 10080 },
        },
      },
    }
    ```

    `atHour` is 0-23 on the Gateway host and defaults to `4`. Automated runs do not count as activity. See [Session management](/concepts/session).

  </Accordion>

  <Accordion title="Is there a way to make a team of OpenClaw instances (one CEO and many agents)?">
    Yes. One agent can coordinate several workers with [multi-agent routing](/concepts/multi-agent) and [sub-agents](/tools/subagents). It uses many tokens, though. One bot that starts sub-agents when needed usually works better.

  </Accordion>

  <Accordion title="Why did context get truncated mid-task? How do I prevent it?">
    The conversation outgrew the model's context window. To avoid it:

    - Use `/compact` before a long task, and `/new` when you change topics.
    - Ask the bot to write important context to a file.
    - Use sub-agents for long or parallel work.
    - Pick a model with a larger context window.

  </Accordion>

  <Accordion title="How do I completely reset OpenClaw but keep it installed?">
    <Warning>
    The `full` scope deletes the whole state directory and all workspaces, including memory. Back up first with `openclaw backup create`. See [Reset](/cli/reset) for smaller scopes.
    </Warning>

    To choose the scope from a menu:

    ```bash
    openclaw reset
    ```

    To delete everything without prompts:

    ```bash
    openclaw reset --scope full --yes --non-interactive
    ```

    Then set up again:

    ```bash
    openclaw onboard --install-daemon
    ```

    With `--profile`, reset each profile separately.

  </Accordion>

  <Accordion title='I am getting "context too large" errors - how do I reset or compact?'>
    - `/compact` summarizes older messages and keeps the conversation.
    - `/new` or `/reset` starts over.

    If it keeps happening, use [session pruning](/concepts/session-pruning) to trim old tool output, or a model with a larger context window.

  </Accordion>

  <Accordion title='Why am I seeing "LLM request rejected: messages.content.tool_use.input field required"?'>
    The saved conversation is damaged, often after a long thread or a tool change. Start a new one with `/new`.

  </Accordion>

  <Accordion title="Why am I getting heartbeat messages every 30 minutes?">
    They come from an **automation job**. Change or turn it off under **Automations**, or in the CLI:

    ```bash
    openclaw cron list --all
    openclaw cron edit <job-id> --every 2h
    openclaw cron disable <job-id>
    ```

    If your config still has a `heartbeat` block, run `openclaw doctor --fix` to convert it to a job. See [Heartbeat migration](/gateway/heartbeat).

  </Accordion>

  <Accordion title='Do I need to add a "bot account" to a WhatsApp group?'>
    No. OpenClaw uses **your own account**, so it sees the groups you are in. It does not reply in groups until you allow senders:

    ```json5
    {
      channels: {
        whatsapp: {
          groupPolicy: "allowlist",
          groupAllowFrom: ["+15551234567"],
        },
      },
    }
    ```

  </Accordion>

  <Accordion title="How do I get the JID of a WhatsApp group?">
    Send a message in the group and watch the logs:

    ```bash
    openclaw logs --follow --json
    ```

    Look for `chatId` (or `from`) ending in `@g.us`, like `1234567890-1234567890@g.us`.

    For groups already in your config:

    ```bash
    openclaw directory groups list --channel whatsapp
    ```

  </Accordion>

  <Accordion title="Why does OpenClaw not reply in a group?">
    Usually because you must @mention the bot, or match one of your `mentionPatterns`. On WhatsApp, the group may also be missing from `channels.whatsapp.groups`. See [Groups](/channels/groups).

  </Accordion>

  <Accordion title="Do groups/threads share context with DMs?">
    No. DMs share the main session, while each group, channel, Telegram topic, and Discord thread has its own. To merge a room into the main session, set `session.groupScope: "main"` on its route. See [Groups](/channels/groups).
  </Accordion>

  <Accordion title="How many workspaces and agents can I create?">
    There is no fixed limit. More agents use more disk space and tokens, and each needs its own workspace, sign-in, and routing.

    Use `openclaw sessions cleanup` to remove old sessions. Do not edit the SQLite files by hand.

  </Accordion>

  <Accordion title="Can I run multiple bots or chats at the same time (Slack), and how should I set that up?">
    Yes. Create one agent per role and route each Slack channel, account, or person to an agent. See [Multi-Agent Routing](/concepts/multi-agent) and [Slack](/channels/slack).

  </Accordion>
</AccordionGroup>
