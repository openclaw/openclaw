---
summary: "Get OpenClaw installed and run your first chat in minutes."
read_when:
  - First-time setup from zero
  - You want the fastest path to a working chat
title: "Getting started"
---

Install OpenClaw, run onboarding, and chat with your AI assistant in about 5
minutes. By the end you will have a running Gateway and a working chat session.

## What you need

- **Node.js 24.16.0+ on 24.x, or 26.1.0+** (Node 26 is recommended; use 24.24.0+/26.15.1+ for the security fixes)
- **A chat model.** Sign in with a supported provider during onboarding, enter
  an API key, or reuse a Claude Code or Codex CLI login. No account? Use a
  [local model](/gateway/local-models) with Llama, llama.cpp, LM Studio, or
  Ollama. On a Mac, Apple Foundation Models can help with setup but cannot run
  agent chat.

<Tip>
Check your Node version with `node --version`.
**Windows users:** the native Windows Hub app is the easiest desktop path. The
PowerShell installer and WSL2 Gateway paths are also supported. See [Windows](/platforms/windows).
Need to install Node? See [Node setup](/install/node).
</Tip>

## Try it in one command

```bash
npx openclaw@latest
```

On a fresh install, review the [security guide](/gateway/security) and choose
**Quick start**. Pick one agent or a team, then select a detected connection
or another provider. OpenClaw checks your choice with a real reply.

If asked **Keep OpenClaw running in the background?**, choose **Yes** to install
the same version under `~/.openclaw` and run the Gateway as a service that
survives clearing the npx cache. **No** keeps it in this terminal until you
press **Ctrl+C**. Your settings stay saved either way.

You can skip [memory embeddings](/start/onboarding#memory-embeddings).
Choose **Custom setup** instead of Quick start for all guided options.

To keep the Gateway running in the background later, install the CLI below and
run `openclaw gateway install`, then `openclaw gateway start` to wait until it
is ready. Run `openclaw` for the TUI or
`openclaw dashboard` to reopen the web UI.

## Quick setup

<Steps>
  <Step title="Install OpenClaw">
    <Tabs>
      <Tab title="macOS / Linux">
        ```bash
        curl -fsSL https://openclaw.ai/install.sh | bash
        ```
        <img
  src="/assets/install-script.svg"
  alt="Install Script Process"
  className="rounded-lg"
/>
      </Tab>
      <Tab title="Windows (PowerShell)">
        ```powershell
        iwr -useb https://openclaw.ai/install.ps1 | iex
        ```
      </Tab>
    </Tabs>

    <Note>
    Other install methods (Docker, Nix, npm): [Install](/install).
    </Note>

  </Step>
  <Step title="Complete onboarding">
    The installer starts the guided onboarding wizard automatically. Choose
    **Quick start** to reuse detected AI access and open the dashboard, or
    **Custom setup** for the full guided flow. Use `openclaw configure` later for
    more settings. To check or change your model, run `openclaw onboard` again.

    See [Onboarding](/start/onboarding#cli-onboarding) for the full reference.

  </Step>
  <Step title="Install the Gateway service">
    Quick start and Custom setup ask **Keep OpenClaw running in the background?**
    and install the service when you accept, so skip this step in that case. Otherwise, press
    **Ctrl+C** to stop the foreground Gateway, then install the service and wait
    for it to be ready:

    ```bash
    openclaw gateway install
    openclaw gateway start
    ```

    This installs a LaunchAgent on macOS, a systemd user unit on Linux and
    WSL2, or a Scheduled Task on native Windows (with a per-user
    Startup-folder login item as the fallback if task creation is denied).

    `gateway start` waits until the Gateway is ready. It does not restart a
    Gateway that is already running.

  </Step>
  <Step title="Verify the Gateway is running">
    ```bash
    openclaw gateway status
    ```

    You should see the Gateway listening on port 18789.

  </Step>
  <Step title="Open the dashboard">
    ```bash
    openclaw dashboard
    ```

    This opens the Control UI in your browser. A loaded dashboard confirms the UI is reachable.

  </Step>
  <Step title="Send your first message">
    Send a short message in the Control UI chat. A reply from your agent confirms that chat is working.

    Want to chat from your phone instead? The fastest channel to set up is
    [Telegram](/channels/telegram) (just a bot token). See [Channels](/channels)
    for all options.

  </Step>
</Steps>

### Resume interrupted setup

| Where you stopped                                     | What to do next                                                                                                                         |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| You skipped model setup                               | Run `openclaw onboard` and choose a connection.                                                                                         |
| Your sign-in was saved, but model verification failed | Fix the reported error, then retry verification with the saved connection.                                                              |
| The Gateway service is installed but still starting   | Run `openclaw gateway status --deep` to check readiness before opening the dashboard.                                                   |
| The dashboard opened, but your message timed out      | Check the chat history before sending it again. If there’s no reply, run `openclaw models status` and check the provider error in chat. |

<Accordion title="Advanced: mount a custom Control UI build">
  If you maintain a localized or customized dashboard build, point
  `gateway.controlUi.root` to a directory that contains your built static
  assets and `index.html`.

```bash
mkdir -p "$HOME/.openclaw/control-ui-custom"
# Copy your built static files into that directory.
```

Then set:

```json
{
  "gateway": {
    "controlUi": {
      "enabled": true,
      "root": "${HOME}/.openclaw/control-ui-custom"
    }
  }
}
```

Restart the gateway and reopen the dashboard:

```bash
openclaw gateway restart
openclaw dashboard
```

</Accordion>

## Pair your iPhone or iPad

If you opened this guide from the iOS app, complete [Quick setup](#quick-setup)
on your computer first. Then:

1. [Set up secure access for your phone](/platforms/ios#quick-start-pair-+-connect).
   A default Gateway listens only on its own computer, so it cannot create a
   mobile setup code until your phone has a route to it.
2. Once the Gateway is running and the Dashboard is connected, open
   **Settings → Devices**, choose **Connect a device**, then **Create setup code**.
3. Return to the OpenClaw app on your iPhone or iPad and tap **Scan QR**.

## If setup does not work

If `npx` reports a missing macOS helper after you upgrade Node, run the
`npm cache npx rm` command shown in the error with npm 11.2 or newer.
It removes only that cached copy of OpenClaw. Rerun your original `npx`
command with optional packages enabled.

Run:

```bash
openclaw triage --non-interactive
```

It saves a sanitized summary of read-only checks and shows the next step without starting an agent. It omits secrets, tokens, raw chats, and raw logs.

In an interactive terminal, [`openclaw triage`](/cli/triage) can start a coding agent without asking. The agent uses your account to attempt repairs.

To read the findings yourself instead, run [`openclaw doctor`](/cli/doctor). For symptom-first routes, see [Troubleshooting](/help/troubleshooting).

## What to do next

<Columns>
  <Card title="Connect a channel" href="/channels" icon="message-square">
    Discord, Feishu, iMessage, Matrix, Microsoft Teams, Signal, Slack, Telegram, WhatsApp, Zalo, and more.
  </Card>
  <Card title="Pairing and safety" href="/channels/pairing" icon="shield">
    Control who can message your agent.
  </Card>
  <Card title="Configure the Gateway" href="/gateway/configuration" icon="settings">
    Models, tools, sandbox, and advanced settings.
  </Card>
  <Card title="Browse tools" href="/tools" icon="wrench">
    Browser, exec, web search, skills, and plugins.
  </Card>
</Columns>

<Accordion title="Advanced: environment variables">
  If you run OpenClaw as a service account or want custom paths:

- `OPENCLAW_HOME` — home directory for internal path resolution
- `OPENCLAW_STATE_DIR` — override the state directory
- `OPENCLAW_CONFIG_PATH` — override the config file path

Full reference: [Environment variables](/help/environment).
</Accordion>

## Related

- [Install overview](/install)
- [Channels overview](/channels)
- [Setup](/start/setup)
- [Personal assistant setup](/start/openclaw) - end-to-end guide to a dedicated number that behaves like an always-on assistant
- [Agents and Templates](/concepts/agents-and-templates) - when to give a job its own agent and how to share that agent as a Template
- [Triage](/cli/triage)
- [Troubleshooting](/help/troubleshooting)
- [Get support](/help/support) - official OpenClaw support and reporting routes
