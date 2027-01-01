---
summary: "FAQ: provider auth and limits, model choice, hardware, and where to run the Gateway"
read_when:
  - Choosing auth and provider subscriptions
  - Hitting provider rate limits or OAuth questions
  - Deciding on hardware, a VM, or a VPS for the Gateway
title: "FAQ: providers, hardware, and hosting"
sidebarTitle: "Providers and hosting"
---

Provider auth, model, hardware, and hosting Q&A. For install, onboarding, and
first-run failures see
[FAQ: quick start and first-run setup](/help/faq-first-run/quick-start).

<a id="why-am-i-seeing-http-429-ratelimiterror-from-anthropic"></a>

<AccordionGroup>
  <Accordion title="Why am I seeing HTTP 429 rate_limit_error from Anthropic?">
    You used up your **Anthropic quota or rate limit** for the current window. With **Claude
    CLI**, wait for the window to reset or upgrade your plan. With an **Anthropic API key**,
    check usage and billing in the Anthropic Console.

    If the message says `Extra usage is required for long context requests`, see
    [Anthropic 429 extra usage required for long context](/gateway/troubleshooting#anthropic-429-extra-usage-required-for-long-context).

    Set a **fallback model** so OpenClaw keeps replying while a provider is rate-limited.
    See [Models](/cli/models).

  </Accordion>

  <Accordion title="Is AWS Bedrock supported?">
    Yes, with the **Amazon Bedrock (Converse)** provider.
    [Install its plugin](/providers/bedrock#install-plugin) first.
    Model discovery then turns on by itself when `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`,
    `AWS_PROFILE`, or `AWS_BEARER_TOKEN_BEDROCK` is set. Otherwise set
    `plugins.entries.amazon-bedrock.config.discovery.enabled: true` or add a provider entry.
    See [Amazon Bedrock](/providers/bedrock).
  </Accordion>

  <Accordion title="How does Codex auth work?">
    Sign in with ChatGPT (OAuth) to use your subscription, or use an OpenAI API key. Both use
    the `openai` provider. A fresh setup selects `openai/gpt-6-astra`. If your account cannot
    use that model, choose another one, such as `openai/gpt-5.5`; OpenClaw does not
    downgrade for you. Signing in again keeps the model you chose.

    See [Model providers](/concepts/model-providers) and
    [Onboarding](/start/onboarding#cli-onboarding).

  </Accordion>

  <Accordion title="Why does OpenClaw still mention legacy OpenAI Codex prefix?">
    OpenAI Codex is now part of the `openai` provider. Older config can still contain
    `openai-codex/*` model refs and `openai-codex` auth profiles. Run
    `openclaw doctor --fix` to convert them. It does not change a model you chose yourself.

    - For ChatGPT/Codex subscription access, run `openclaw models auth login --provider openai`.
    - For pay-as-you-go API billing, set `OPENAI_API_KEY`.

  </Accordion>

  <Accordion title="Why can Codex OAuth limits differ from ChatGPT web?">
    OpenAI sets separate quotas for Codex OAuth and the ChatGPT website, even on the same
    account. `openclaw models status` shows the current usage and limits. To use API billing
    and limits instead, use an OpenAI API key.

  </Accordion>

  <Accordion title="Do you support OpenAI subscription auth (Codex OAuth)?">
    Yes. OpenAI allows subscription OAuth in external tools like OpenClaw. Onboarding can
    run the sign-in for you. See [OAuth](/concepts/oauth).

  </Accordion>

  <Accordion title="Can I use Gemini CLI or Antigravity OAuth?">
    Not for new setups. Connect Google with a Gemini API key or Vertex AI instead.

    An existing Gemini CLI OAuth profile keeps working while it is valid, but OpenClaw
    cannot create or repair one. See [Google](/providers/google).

  </Accordion>

  <Accordion title="Is a local model OK for casual chats?">
    Usually no. OpenClaw needs a large context window, and small or heavily quantized models
    are easier to trick with prompt injection. If you want a local model, run the **largest**
    one you can. See [Local models](/gateway/local-models) and [Security](/gateway/security).
  </Accordion>

  <Accordion title="How do I keep hosted model traffic in a specific region?">
    Pick region-pinned endpoints. For example, OpenRouter has US-hosted options for MiniMax,
    Kimi, and GLM. Fallback models can use other providers and regions, so check those too.
  </Accordion>

  <Accordion title="Do I have to buy a Mac Mini to install this?">
    No. OpenClaw runs on macOS, Linux, and Windows. A small VPS, home server, or Raspberry
    Pi works too. You only need a Mac **for macOS-only tools** and iMessage. The Gateway can
    run elsewhere and use a paired [macOS node](/nodes).

  </Accordion>

  <Accordion title="Do I need a Mac mini for iMessage support?">
    You need **some Mac** signed into Messages. The Gateway can run on that Mac, or
    elsewhere with `channels.imessage.cliPath` set to an SSH wrapper that runs `imsg` on
    the Mac. See [iMessage](/channels/imessage).

  </Accordion>

  <Accordion title="If I buy a Mac mini to run OpenClaw, can I connect it to my MacBook Pro?">
    Yes. Run the Gateway on the Mac mini and pair the MacBook Pro as a **node**. The node
    adds screen, camera, and command execution on that laptop. Check it with
    `openclaw nodes status`. See [Nodes](/nodes).

  </Accordion>

  <Accordion title="Can I use Bun?">
    Yes, but Node is the default and recommended runtime. Bun 1.4.4 or later can run the CLI,
    Gateway, and node host if you opt in. Use `pnpm install` for dependencies. See
    [Bun](/install/bun).
  </Accordion>

  <Accordion title="Telegram: what goes in allowFrom?">
    The sender's numeric Telegram **user ID**, not the bot username. `openclaw doctor --fix`
    can try to convert old `@username` entries. To find your ID:

    - DM your bot, run `openclaw logs --follow`, and read `from.id`.
    - DM your bot, call `https://api.telegram.org/bot<bot_token>/getUpdates`, and read `message.from.id`.
    - DM `@userinfobot` or `@getidsbot`. These are third-party bots, so this is less private.

    See [Telegram access control](/channels/telegram#access-control-and-activation).

  </Accordion>

  <Accordion title="Can multiple people use one WhatsApp number with different OpenClaw instances?">
    Yes, with **multi-agent routing**. Bind each sender's DM (`peer: { kind: "direct", id: "+15551234567" }`) to a different `agentId`. Each person gets their own workspace and sessions. Replies still come from the **same WhatsApp account**, and its DM access settings apply to everyone. See [Multi-Agent Routing](/concepts/multi-agent).
  </Accordion>

  <Accordion title='Can I run a "fast chat" agent and an "Opus for coding" agent?'>
    Yes. Give each agent its own default model, then route an account or contact to each
    agent. See [Multi-Agent Routing](/concepts/multi-agent).
  </Accordion>

  <Accordion title="Does Homebrew work on Linux?">
    Yes, via Linuxbrew:

    ```bash
    /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
    echo 'eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv)"' >> ~/.profile
    eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv)"
    brew install <formula>
    ```

    If you run OpenClaw through systemd, make sure the service `PATH` includes
    `/home/linuxbrew/.linuxbrew/bin` so it can find the tools.

  </Accordion>

  <Accordion title="Difference between the hackable git install and npm install">
    - **Git install:** a full source checkout that you build and can edit. Best for contributors.
    - **npm install:** the packaged CLI, with no source. Best for everyone else.

    Docs: [Getting started](/start/getting-started), [Updating](/install/updating).

  </Accordion>

  <Accordion title="Can I switch between npm and git installs later?">
    Yes. Only the OpenClaw code changes. State (`~/.openclaw`) and your workspace stay as
    they are.

    npm to git:

    ```bash
    openclaw update --channel dev
    ```

    git to npm:

    ```bash
    openclaw update --channel stable
    ```

    Add `--dry-run` to preview the switch. The update restarts the Gateway unless you pass
    `--no-restart`.

    The installer can force either mode too:

    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method npm
    ```

    Backup tips: [Where things live on disk](/help/faq#where-things-live-on-disk).

  </Accordion>

  <Accordion title="Should I run the Gateway on my laptop or a VPS?">
    Use a **VPS** if you want it always on. Run it on your laptop if you want the simplest
    setup, local files, or a visible browser window. A laptop Gateway stops when the machine
    sleeps, reboots, or loses its network.

    Chat channels work the same in both places. On a VPS, the browser usually runs headless.
    You can also pair your laptop with a VPS Gateway as a [node](/nodes).

  </Accordion>

  <Accordion title="How important is it to run OpenClaw on a dedicated machine?">
    Not required, but recommended. A dedicated machine stays on, and keeps the agent away from
    your personal files and accounts. You can pair your laptop as a **node** for local
    screen, camera, and exec tools. See [Nodes](/nodes) and [Security](/gateway/security).

  </Accordion>

  <Accordion title="What are the minimum VPS requirements and recommended OS?">
    - **Absolute minimum:** 1 vCPU, 1 GB RAM, ~500 MB disk.
    - **Recommended:** 1-2 vCPU, 2 GB or more RAM. Browser automation, media tools, and several channels need more.

    - **OS:** Ubuntu LTS or another modern Debian/Ubuntu.

    Docs: [Linux](/platforms/linux), [VPS hosting](/vps).

  </Accordion>

  <Accordion title="Can I run OpenClaw in a VM and what are the requirements?">
    Yes. The [VPS requirements](/vps) apply: at least 1 vCPU and 1 GB RAM, with 2 GB or more
    recommended. The VM must stay on and be reachable.

    On Windows, use **Windows Hub** for desktop setup, or WSL2 for a Linux-style Gateway. See
    [Windows](/platforms/windows). To run macOS in a VM, see [macOS VM](/install/macos-vm).

  </Accordion>
</AccordionGroup>
