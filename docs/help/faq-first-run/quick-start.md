---
summary: "FAQ: install, onboarding, first-run failures, builds, and subscription basics"
read_when:
  - New install, onboarding stuck, or first-run errors
  - Choosing between stable, beta, and dev builds
  - Install or onboarding fails on macOS, Linux, Windows, or a Pi
title: "FAQ: quick start and first-run setup"
sidebarTitle: "Quick start and setup"
---

Install, onboarding, and early-failure Q&A. For provider auth, hardware, and
where to run the Gateway see
[FAQ: providers, hardware, and hosting](/help/faq-first-run/providers-and-hosting).

## Quick start and first-run setup

<AccordionGroup>
  <Accordion title="Recommended way to install and set up OpenClaw">
    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash
    ```

    The installer starts guided onboarding. If you said no to running the Gateway in the
    background, press **Ctrl+C** to stop it, then install the background service:

    ```bash
    openclaw gateway install
    openclaw gateway start
    ```

    For the classic step-by-step wizard with a service install, run
    `openclaw onboard --install-daemon` instead.

    From source (contributors/dev):

    ```bash
    git clone https://github.com/openclaw/openclaw.git
    cd openclaw
    pnpm install
    pnpm build
    pnpm ui:build
    openclaw onboard
    ```

    No global install yet? Run `pnpm openclaw onboard` instead.

  </Accordion>

<a id="i-am-stuck" />

  <Accordion title="I am stuck, fastest way to get unstuck">
    Use a local AI agent that can **see your machine**, such as
    [Claude Code](https://www.anthropic.com/claude-code/) or
    [OpenAI Codex](https://openai.com/codex/). Most problems are local config or environment
    issues. For official OpenClaw support, visit [community.openclaw.ai](https://community.openclaw.ai/).
    Give the agent the source code, so it can check the exact version you run:

    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git
    ```

    Ask it to plan the fix first and run only the commands it needs.

    Include these outputs when you ask for support or file a bug. Remove secrets and personal information first:

    | Command | Shows |
    | --- | --- |
    | `openclaw status` | Gateway and agent health, plus basic config |
    | `openclaw status --all` | Full read-only report |
    | `openclaw models status` | Provider auth and model availability |
    | `openclaw doctor` | Finds and repairs common config and state issues |
    | `openclaw logs --follow` | Live log |
    | `openclaw gateway status --deep` | Gateway, config, and plugin health |
    | `openclaw health --verbose` | Detailed health report |

    See also [First 60 seconds if something is broken](/help/faq#first-60-seconds-if-something-is-broken).

  </Accordion>

  <Accordion title="How do I open the dashboard after onboarding?">
    Onboarding opens the dashboard in your browser and prints the link. If it did not open,
    copy the link into a browser on the same machine, or run `openclaw dashboard`.
  </Accordion>

  <Accordion title="How do I authenticate the dashboard on localhost vs remote?">
    **Localhost (same machine):**

    - Open `http://127.0.0.1:18789/`.
    - If the dashboard asks for a token, run `openclaw gateway auth-token --show` in an interactive terminal on the Gateway host and paste the output into **Gateway secret**. The token comes from `gateway.auth.token` or `OPENCLAW_GATEWAY_TOKEN`; `openclaw config get gateway.auth.token` always hides the token.
    - If the dashboard asks for a password, paste the value of `gateway.auth.password` (or `OPENCLAW_GATEWAY_PASSWORD`) into **Gateway secret**.
    - If the dashboard asks for a token and none is configured yet, run `openclaw doctor --generate-gateway-token`, restart the Gateway, then run `openclaw gateway auth-token --show`. See [Dashboard](/web/dashboard) for the full recovery steps.
    - If PowerShell says running scripts is disabled, use [npm's `openclaw.cmd`](/platforms/windows#powershell-execution-policy).

    **Not on localhost:**

    - **Tailscale Serve** (recommended): keep bind loopback, run `openclaw gateway --tailscale serve`, and open `https://<magicdns>/`. With `gateway.auth.allowTailscale: true`, Tailscale signs you in to the Control UI; use this only if you trust everything that runs on the Gateway host. HTTP APIs still need the token or password.
    - **Identity-aware reverse proxy**: set `gateway.auth.mode: "trusted-proxy"` and open the proxy URL. A proxy on the same host also needs `gateway.auth.trustedProxy.allowLoopback: true`.
    - **SSH tunnel**: `ssh -N -L 18789:127.0.0.1:18789 user@gateway-host`, then open `http://127.0.0.1:18789/`. You still need the token or password.

    See [Dashboard](/web/dashboard) and [Web surfaces](/web).

  </Accordion>
  <a id="heartbeat-keeps-skipping-what-do-the-skip-reasons-mean" />

  <Accordion title="Heartbeat checks stopped or keep skipping. What should I check?">
    Periodic checks are [automation jobs](/automation/cron-jobs). Check that the job is
    enabled and look at its recent runs:

    ```bash
    openclaw automations list --all
    openclaw automations runs <job-id> --limit 20
    ```

    If you upgraded from a version with `heartbeat` settings or `HEARTBEAT.md`, run
    `openclaw doctor --fix` to convert them. See [Heartbeat migration](/gateway/heartbeat).

  </Accordion>

  <Accordion title="Why are there two exec approval configs for chat approvals?">
    They do different things:

    - `approvals.exec` forwards approval prompts to other chats.
    - `channels.<channel>.execApprovals` lets people approve from native buttons in that channel.

    Neither decides whether a command needs approval; the host exec policy does. You rarely
    need both. If the chat supports commands, `/approve` works there without either one.

    Discord and Slack need `execApprovals` turned on. Telegram uses it automatically when
    approvers are configured. See [Exec Approvals](/tools/exec-approvals).

  </Accordion>

  <Accordion title="What runtime do I need?">
    Node **24.16.0+** on 24.x or **26.1.0+**. Node 26 is recommended, and 24.24.0+ or 26.15.1+
    for security fixes. See [Node.js](/install/node). [Bun](/install/bun) 1.4.4+ is optional.
  </Accordion>

  <Accordion title="Does it run on Raspberry Pi?">
    Yes. A Pi 5 or a Pi 4 with 2 GB or more works best.

    | Model | RAM | Fit |
    | --- | --- | --- |
    | Pi 5 | 4/8 GB | Best |
    | Pi 4 | 4 GB | Good |
    | Pi 4 | 2 GB | OK, add swap |
    | Pi 4 | 1 GB | Tight |
    | Pi 3B+ | 1 GB | Slow |
    | Pi Zero 2 W | 512 MB | Not recommended |

    You need at least 1 GB RAM, 1 core, 500 MB of free disk, and a 64-bit OS. The models run
    in the cloud, so the Pi only runs the Gateway. You can pair your laptop or phone as a
    [node](/nodes) for screen, camera, or command execution.

    See [Raspberry Pi](/install/raspberry-pi).

  </Accordion>

  <Accordion title="Any tips for Raspberry Pi installs?">
    - Use a **64-bit** OS; do not use 32-bit Raspberry Pi OS.
    - Add swap on 2 GB or smaller boards.
    - Prefer a **USB SSD** over an SD card for performance and longevity.
    - Start without channels and skills, then add them one by one.
    - "exec format error" usually means a skill's tool has no ARM64 build.

    Full guide: [Raspberry Pi](/install/raspberry-pi).

  </Accordion>

  <Accordion title="It is stuck on wake up my friend / onboarding will not hatch. What now?">
    If you skipped model setup, onboarding shows a "Model auth missing" note. Run
    `openclaw onboard` again to add a provider.

    If you see "Wake up, my friend!" with **no reply** and tokens stay at 0, the agent never ran.

    1. Restart the Gateway:

    ```bash
    openclaw gateway restart
    ```

    2. Check status + auth:

    ```bash
    openclaw status
    openclaw models status
    openclaw logs --follow
    ```

    3. Still hanging? Run:

    ```bash
    openclaw doctor
    ```

    If the Gateway is remote, check that the tunnel or Tailscale connection is up and that
    the UI points at the right Gateway. See [Remote access](/gateway/remote).

  </Accordion>

  <Accordion title="Can I migrate my setup to a new machine without redoing onboarding?">
    Yes. Copy the **state directory** and **workspace**, then run Doctor once:

    1. Install OpenClaw on the new machine.
    2. Copy `$OPENCLAW_STATE_DIR` (default: `~/.openclaw`) from the old machine.
    3. Copy your workspace (default: `~/.openclaw/workspace`).
    4. Run `openclaw doctor` and restart the Gateway service.

    This keeps your config, auth, WhatsApp login, sessions, and memory, as long as you copy
    **both** locations. In remote mode, copy them from the Gateway host.

    A workspace pushed to GitHub backs up only memory and instruction files. Sessions and
    auth live under `~/.openclaw/`.

    See [Migrating](/install/migrating).

  </Accordion>

  <Accordion title="Where do I see what is new in the latest version?">
    See the [release notes](/releases).

  </Accordion>

  <Accordion title="Cannot access docs.openclaw.ai (SSL error)">
    Some Comcast/Xfinity connections block `docs.openclaw.ai` through Xfinity Advanced
    Security. Turn it off or allow `docs.openclaw.ai`, then retry. You can report the block at
    [https://spa.xfinity.com/check_url_status](https://spa.xfinity.com/check_url_status).

    The docs are also on GitHub:
    [https://github.com/openclaw/openclaw/tree/main/docs](https://github.com/openclaw/openclaw/tree/main/docs)

  </Accordion>

  <Accordion title="Difference between stable and beta">
    They are npm dist-tags:

    - `latest` is stable.
    - `beta` is an early build for testing. If there is no newer beta, you get `latest`.

    A version often ships as beta first and becomes stable later with the same version number.
    See [Development channels](/install/development-channels).

  </Accordion>

  <Accordion title="How do I install the beta version and what is the difference between beta and dev?">
    **Beta** is the npm dist-tag `beta`. **Dev** is the latest commit on `main`, installed from git.

    macOS and Linux, beta then dev:

    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --beta
    ```

    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git
    ```

    See [Development channels](/install/development-channels) and [Installer flags](/install/installer) for Windows and other options.

  </Accordion>

  <Accordion title="How do I try the latest bits?">
    Switch an existing install to the dev channel. This installs from a git checkout of `main`:

    ```bash
    openclaw update --channel dev
    ```

    On a new machine:

    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git
    ```

  </Accordion>

  <Accordion title="How long does install and onboarding usually take?">
    - **Install:** 2-5 minutes.
    - **Quick start:** a few minutes.
    - **Custom or classic setup:** longer if you sign in to providers, pair channels, or add skills.

    You can skip optional steps and run `openclaw configure` later.

    Hanging? See [I am stuck](#i-am-stuck) above.

  </Accordion>

  <Accordion title="Installer stuck? How do I get more feedback?">
    Re-run with `--verbose`:

    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --verbose
    ```

    `install.ps1` has no verbose switch. Run `Set-PSDebug -Trace 1` before it and
    `Set-PSDebug -Trace 0` after it. See [Installer flags](/install/installer).

  </Accordion>

  <Accordion title="Windows install says git not found or openclaw not recognized">
    **git not found (`npm error spawn git`):** install **Git for Windows**, make sure `git` is
    on `PATH`, reopen PowerShell, and rerun the installer.

    **openclaw is not recognized:** run `npm config get prefix` and add that directory to your
    user `PATH` (usually `%AppData%\npm`). Then reopen PowerShell.

    For a desktop app, use **Windows Hub**. See [Windows](/platforms/windows).

  </Accordion>

  <Accordion title="Windows exec output shows garbled Chinese text - what should I do?">
    The console uses the wrong code page. In PowerShell:

    ```powershell
    chcp 65001
    [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    ```

    Then restart the Gateway and retry:

    ```powershell
    openclaw gateway restart
    ```

    If it still happens on the latest version, report it on [Issue #30640](https://github.com/openclaw/openclaw/issues/30640).

  </Accordion>

  <Accordion title="The docs did not answer my question - how do I get a better answer?">
    Install from git and ask your agent, Claude Code, or Codex **from that folder**. It can then
    read the source and docs for your version:

    ```bash
    curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git
    ```

  </Accordion>

  <Accordion title="How do I install OpenClaw on Linux?">
    See [Linux](/platforms/linux) for the install and service steps.

  </Accordion>

  <Accordion title="How do I install OpenClaw on a VPS?">
    Any Linux VPS works. Install on the server, then reach the Gateway over SSH or Tailscale.
    See [VPS hosting](/vps) and [Remote access](/gateway/remote).

  </Accordion>

  <Accordion title="Where are the cloud/VPS install guides?">
    See [VPS hosting](/vps), [Fly.io](/install/fly), [Hetzner](/install/hetzner), and
    [exe.dev](/install/exe-dev).

    Your state and workspace live on the server, so back it up. Pair your own devices as
    [nodes](/nodes) for local screen, camera, or command execution.

  </Accordion>

  <Accordion title="Can I ask OpenClaw to update itself?">
    Possible, not recommended. The update can restart the Gateway, which ends the session, and
    it can ask for confirmation. Run it from a shell instead:

    ```bash
    openclaw update
    openclaw update status
    ```

    To choose a version, use `--channel stable|extended-stable|beta|dev` or
    `--tag <dist-tag or version>`. For unattended updates:

    ```bash
    openclaw update --yes --no-restart
    openclaw gateway restart
    ```

    See [Update](/cli/update).

  </Accordion>

  <Accordion title="What does onboarding actually do?">
    On a fresh local install, `openclaw onboard` offers two paths:

    - **Quick start** finds the AI access you already have and asks which one to use. It tests
      it, sets up the workspace, offers to run the Gateway in the background, and opens the
      dashboard. The agent gets full access.
    - **Custom setup** also asks about telemetry, the agent name, access mode, and optional setup.

    `openclaw onboard --classic` runs the older step-by-step wizard. See
    [Onboarding](/start/onboarding#cli-onboarding).

  </Accordion>

  <Accordion title="Do I need a Claude or OpenAI subscription to run this?">
    No. You can use **API keys** or **local models**. A Claude or ChatGPT subscription is an
    optional way to sign in to those providers. Qwen Cloud, MiniMax, and Z.AI (GLM) also have
    coding plans that work with OpenClaw.

    For a shared or always-on Gateway, an API key is more predictable.

    See [Model providers](/concepts/model-providers) and [Local models](/gateway/local-models).

  </Accordion>
  <a id="do-you-support-claude-subscription-auth-claude-pro-or-max" />

  <Accordion title="Can I use Claude Max subscription without an API key?">
    Yes. OpenClaw can use the Claude Code login on the Gateway host. It works with Pro, Max,
    Team, and Enterprise plans, and usage counts toward your plan's limits.

    Anthropic has changed how it bills this use, so check [Anthropic](/providers/anthropic)
    first. For production or multi-user use, an Anthropic API key is the safer choice.

  </Accordion>

</AccordionGroup>
