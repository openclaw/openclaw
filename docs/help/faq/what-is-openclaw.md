---
summary: "What OpenClaw is, who it is for, how it is funded, and how it compares"
title: "What is OpenClaw?"
read_when:
  - You are evaluating OpenClaw or explaining it to someone
  - You want the ownership, funding, or comparison answers
---

## What is OpenClaw?

<AccordionGroup>
  <Accordion title="What is OpenClaw, in one paragraph?">
    OpenClaw is an AI assistant that you run on your own machine or server, for yourself or your team. It replies in the chat apps you already use, such as Discord, iMessage, Signal, Slack, Telegram, and WhatsApp. It can also talk, run tools, and show widgets. The **Gateway** is the program that stays on and connects everything.
  </Accordion>

  <Accordion title="Can my team share one OpenClaw?">
    Yes. The Control UI shows who is viewing and typing, and each session has an owner. [Operator roles](/gateway/operator-scopes#named-operator-roles) limit what each person can do.

    Share a Gateway only with people who trust each other. Everyone else needs a separate one. See [Multiplayer](/start/multiplayer) and [Security](/gateway/security).

  </Accordion>

  <Accordion title="Value proposition">
    - **Your devices, your data**: the Gateway, workspace, and session history stay on your hardware.
    - **Real channels**: use it from your chat apps, not only a website.
    - **Any model**: use Anthropic, MiniMax, OpenAI, OpenRouter, and others, or local models only.
    - **Several agents**: give each channel, account, or task its own workspace and settings.
    - **Open source**: inspect, extend, and self-host it.

  </Accordion>

  <Accordion title="I just set it up - what should I do first?">
    Start with something small: summarize your inbox, organize a folder, or build a simple website. Split large tasks into steps.

  </Accordion>

  <Accordion title="What are the top five everyday use cases for OpenClaw?">
    - **Personal briefings**: summaries of inbox, calendar, and news you care about.
    - **Research and drafting**: quick research, summaries, and first drafts for emails or docs.
    - **Reminders and follow-ups**: scheduled nudges and checklists.
    - **Browser automation**: filling forms, collecting data, repeating web tasks.
    - **Cross-device coordination**: send a task from your phone, let the Gateway run it on a server, get the result back in chat.

  </Accordion>

  <Accordion title="Can OpenClaw help with lead gen, outreach, ads, and blogs for a SaaS?">
    Yes, for **research and drafts**: finding prospects, summarizing them, and writing outreach or ad copy. Review everything before it is sent, avoid spam, and follow local laws and platform rules.

  </Accordion>

  <Accordion title="Is OpenClaw owned by OpenAI?">
    No. The [OpenClaw Foundation](https://openclaw.org), an independent 501(c)(3), runs the project. OpenAI is one of several donors, and OpenClaw's creator works there. Donors do not control the project, and OpenClaw does not favor any lab's model.

  </Accordion>

  <Accordion title="What does OpenClaw send to the Foundation?">
    By default, OpenClaw checks for updates daily. The request includes the OpenClaw and Node.js versions, operating system, CPU type, and whether it came from the Gateway or CLI. The Foundation records an approximate location from the request, but not the IP address. Installation counts and update results can also be sent, without an identifier.

    Prompts, messages, model names, credentials, and file paths are not sent. Anonymous feature statistics are off unless you turn them on.

    To stop this and automatic updates, set `update.checkOnStart: false` or `OPENCLAW_NO_AUTO_UPDATE=1`. ClawHub has its own setting. See [Telemetry controls](/gateway/telemetry#telemetry-controls).

    The Gateway also downloads a public list of models and prices, without sending details about your installation. To stop this, set `models.catalogRefresh.enabled: false`. See [Hosted catalog updates](/concepts/models#hosted-catalog-updates).

  </Accordion>

  <Accordion title="How is OpenClaw funded, and how does that compare?">
    Donations fund the Foundation. There is no paid tier, hosted service, token, or venture funding. Some other self-hosted agents come from venture-funded companies that sell a subscription. See the [governance comparison](/start/why-openclaw#governance).

  </Accordion>

  <Accordion title="What are the advantages vs Claude Code for web development?">
    Use Claude Code or Codex for direct coding in a repo. Use OpenClaw when you want an assistant that is always on, remembers across sessions, works from your chat apps, and can use your other devices. It is not an IDE replacement.

  </Accordion>
</AccordionGroup>
