---
summary: "Exposure, prompt injection, third-party skills, pairing, and how much autonomy to grant"
title: "Security and access control"
read_when:
  - You are exposing OpenClaw to inbound messages
  - You are judging plugin, skill, or autonomy risk
---

## Security and access control

<AccordionGroup>
  <Accordion title="Is it safe to expose OpenClaw to inbound DMs?">
    On most channels, yes. The default is **pairing**: a stranger gets a pairing code, and the message is not processed until you approve it:

    ```bash
    openclaw pairing list --channel <channel>
    openclaw pairing approve --channel <channel> <code>
    ```

    Add `--account <id>` if the channel has several accounts. Each channel holds at most **3** pending requests. Anyone can message the bot only if you set `dmPolicy: "open"` with `"*"` in the allowlist. Some workspace channels, such as ClickClack, allow members by default, so check your channel's page.

  </Accordion>

  <Accordion title="Is prompt injection only a concern for public bots?">
    No. It comes from **untrusted content**, not only from strangers. Web pages, emails, documents, and pasted logs can all contain instructions that try to take over the agent, even if you are the only user.

    To limit the damage:

    - Use a separate agent without tools to read and summarize untrusted content.
    - Turn off `web_search`, `web_fetch`, and `browser` for agents that have other tools.
    - Use a sandbox and strict tool allowlists.

    See [Security](/gateway/security).

  </Accordion>

  <Accordion title="Is OpenClaw less safe because it uses TypeScript/Node instead of Rust/WASM?">
    The language is not the main risk. What matters is who can reach the Gateway and the bot, which tools it has, and which plugins you trust. Rust or WASM would not stop prompt injection or fix an open allowlist.

    Keep the Gateway private, use pairing and allowlists, sandbox risky tools, and run `openclaw security audit --deep` after config changes. See [Security](/gateway/security).

  </Accordion>

  <Accordion title="I saw reports about exposed OpenClaw instances. What should I check?">
    ```bash
    openclaw security audit --deep
    openclaw gateway status
    ```

    Fix these first:

    - A Gateway that is reachable from the network without authentication.
    - Open DMs or groups for an agent that has tools.
    - Browser control that others can reach.

    Keep the Gateway on `loopback` or behind authenticated private access. See [Security audit](/gateway/security/running-the-audit#openclaw-security-audit).

  </Accordion>

  <Accordion title="Are ClawHub skills and third-party plugins safe to install?">
    Treat them as code that you choose to run. ClawHub shows scan results, but a scan does not prove that something is safe. OpenClaw does not scan for dangerous code at install time.

    Read the code first, prefer authors you trust, and pin versions. Use `security.installPolicy` to allow or block installs. See [Plugins](/tools/plugin).

  </Accordion>

  <Accordion title="Should my bot have its own email, GitHub account, or phone number?">
    Yes, usually. Separate accounts limit the damage if something goes wrong, and are easy to revoke. Give the bot only the access it needs.

  </Accordion>

  <Accordion title="Can I give it autonomy over my text messages and is that safe?">
    We do **not** recommend full autonomy. Keep DMs in **pairing mode** or on a tight allowlist, use a **separate number or account**, and **approve drafts before they are sent**.

  </Accordion>

  <Accordion title="Can I use cheaper models for personal assistant tasks?">
    Yes, **if** the agent only chats and you trust its input. Small models are easier to trick, so avoid them for agents that have tools or read untrusted content.
  </Accordion>

  <Accordion title="I ran /start in Telegram but did not get a pairing code">
    A code is sent only to unknown senders, and only when `dmPolicy` is `"pairing"`. Check for pending requests:

    ```bash
    openclaw pairing list telegram
    ```

    To skip pairing, add your sender id to the allowlist.

  </Accordion>

  <Accordion title="WhatsApp: will it message my contacts? How does pairing work?">
    No. OpenClaw replies only to chats it receives, or sends what you ask it to. An unknown sender gets a pairing code, and the message is **not processed**.

    ```bash
    openclaw pairing approve whatsapp <code>
    openclaw pairing list whatsapp
    ```

    Setup asks for your phone number so that your own DMs are allowed. If the bot uses your personal number, turn on `channels.whatsapp.selfChatMode`.

  </Accordion>
</AccordionGroup>
