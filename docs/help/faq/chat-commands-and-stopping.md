---
summary: "Hiding system messages, cancelling runs, cross-context messaging, and the steering queue"
title: "Chat commands, aborting tasks, and stopping a run"
read_when:
  - A task will not stop, or the bot ignores rapid messages
  - You are tuning slash commands or the queue
---

## Chat commands, aborting tasks, and "it will not stop"

<AccordionGroup>
  <Accordion title="How do I stop internal system messages from showing in chat?">
    Tool and internal messages appear when **verbose**, **trace**, or **reasoning** is on. Turn them off in that chat:

    ```text
    /verbose off
    /trace off
    /reasoning off
    ```

    If you still see them, set verbose to **inherit** in the session settings of the Control UI, and check your config for `verboseDefault: "on"`.

    Docs: [Thinking and verbose](/tools/thinking), [Security](/gateway/security/index#reasoning-and-verbose-output-in-groups).

  </Accordion>

  <Accordion title="How do I stop/cancel a running task?">
    Send `/stop` as its own message, or use the **Stop** button. Plain text such as `stop` or `abort` goes to the agent as a normal message and does not cancel the run.

    For background processes started by the exec tool, ask the agent to run:

    ```text
    process action:kill sessionId:<sessionId>
    ```

    See [Slash commands](/tools/slash-commands).

  </Accordion>

  <Accordion title='How do I send a Discord message from Telegram? ("Cross-context messaging denied")'>
    An agent can send to other channels by default, as long as the destination is configured and allowed.

    "Cross-context messaging denied" means that `tools.message.crossContext.allowAcrossProviders` is `false`, globally or for that agent. Allow it again (no restart needed):

    ```json5
    {
      tools: {
        message: {
          crossContext: {
            allowAcrossProviders: true,
            marker: { enabled: true, prefix: "[from {channel}] " },
          },
        },
      },
    }
    ```

    An agent's own value, under `agents.entries.<id>.tools.message.crossContext`, wins over the global one. If the error names `confineChatTypes`, see [Confine only some conversation types](/gateway/security/tool-permissions#confine-only-some-conversation-types) instead.

  </Accordion>

  <Accordion title='Why does it feel like the bot "ignores" rapid-fire messages?'>
    By default, a new message guides the run that is already active instead of starting its own. Use `/queue` to change that:

    - `steer` (default): guide the active run.
    - `followup`: run each message after the current run ends.
    - `collect`: combine waiting messages into one turn when possible. Discord and Telegram messages still run one at a time.
    - `interrupt`: stop the current run and start fresh.

    See [Command queue](/concepts/queue) for options such as delay and queue size.

  </Accordion>
</AccordionGroup>
