---
doc-schema-version: 1
summary: "First-run setup for OpenClaw: CLI onboarding, the macOS app, and the Linux app"
read_when:
  - Choosing an onboarding path
  - Running or configuring CLI onboarding
  - Setting up the macOS app for the first time
  - Choosing between a local and a remote Gateway during setup
  - Connecting an AI provider during setup
title: "Onboarding"
sidebarTitle: "Onboarding"
---

Onboarding connects an AI model first, verifies it with a real completion, and
then configures the workspace, Gateway, Gateway service, channels, agents, and
plugins. An existing configured model is kept.

## Which path should I use?

|                | CLI onboarding                         | macOS app onboarding                                | Linux app onboarding                      |
| -------------- | -------------------------------------- | --------------------------------------------------- | ----------------------------------------- |
| **Platforms**  | macOS, Linux, Windows (native or WSL2) | macOS                                               | Linux                                     |
| **Interface**  | Terminal or guided setup               | Automatic first run with guided fallback            | Native desktop setup                      |
| **Gateway**    | Local or remote                        | Local, direct remote, or SSH                        | Local, direct remote, or SSH              |
| **Best for**   | Servers, headless, full control        | Desktop Mac, visual setup                           | Linux desktop, visual setup               |
| **Automation** | `--non-interactive` for scripts        | Automatic for fresh local installs                  | Manual only                               |
| **Start**      | `openclaw onboard`                     | [Download the macOS app](/platforms/macos#download) | [Install the Linux app](/platforms/linux) |

Most users should start with CLI onboarding. It works everywhere and gives the
most control. Windows desktop users can also start from
[Windows Hub](/platforms/windows).

## CLI onboarding

```bash
openclaw onboard
```

On a fresh install, **Quick start** detects available AI access, waits for you
to choose a connection, verifies it with a real completion, asks whether to keep
OpenClaw running in the background, and opens the web dashboard. **Custom
setup** keeps the full guided flow. `openclaw setup` runs the same flow
([Setup](/cli/setup) covers the `--baseline` config-only variant).

<Info>
On a fresh install, run `npx openclaw@latest` and choose **Quick start** for the
browser dashboard. Reopen it later with `openclaw dashboard`.
Docs: [Dashboard](/web/dashboard).
</Info>

<Tip>
Using a saved password-manager API key or an existing Ollama server? See
[Small-host setup](/start/small-host-setup) for credential entry, verification,
and the next action after an interrupted step.
</Tip>

Detected connections and supported providers share one picker. Failure or
cancellation never selects another provider automatically. In local onboarding,
**Skip for now** prepares the agent's workspace and local Gateway configuration,
then exits without starting either. Interrupted baseline setup resumes on the
next run. The **Local setup** summary confirms workspace and Gateway
configuration, not a working AI connection; **Inference ready** appears only
after the selected connection passes verification.

Run the classic wizard with `openclaw onboard --classic` for detailed
model/auth, remote Gateway, channel pairing, daemon, skill, or import setup.
`--install-daemon` also selects the classic flow and installs the background
service in one step. The guided picker does not open the classic wizard.
`openclaw onboard --modern` is a compatibility alias for
[OpenClaw](/cli/openclaw) with the same inference gate as `openclaw setup`:
verified inference starts the assistant, and an interactive failure returns to
guided inference setup.

After inference passes, configure the rest in the OpenClaw chat:

| Say                                 | What it does                                                                                                   |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `open channel wizard for <channel>` | Hands channel setup that needs secrets to a masked terminal wizard.                                            |
| `configure skills`                  | Sets up workspace skills in the chat.                                                                          |
| `configure web search`              | Sets up a web search provider in the chat.                                                                     |
| `open search wizard`                | Hands search credential entry to the masked terminal wizard.                                                   |
| `configure gateway`                 | Local Gateway only: guides port, bind, auth, and Tailscale settings. Saves config without restarting.          |
| `restart gateway`                   | Restarts the Gateway after `configure gateway`.                                                                |
| `open gateway wizard`               | Masked terminal credential entry for the Gateway; run `openclaw gateway restart` afterward.                    |
| `import memory`                     | Copies detected local memory into the default agent workspace. Does not change config, credentials, or skills. |

Remote Gateway mode is an onboarding or `openclaw configure` choice, not a chat
wizard. To change the model provider or its authentication, exit OpenClaw and
run `openclaw onboard`. For other settings later:

```bash
openclaw configure
openclaw channels add
openclaw agents add <name>
```

<Note>
`--json` does not imply non-interactive mode. For scripts, use `--non-interactive` (see [CLI automation](/start/wizard-cli-automation)).
</Note>

### Guided default

Fresh local interactive onboarding offers **Quick start** and **Custom setup**
after a one-line pointer to the [security guide](/gateway/security). Quick start
records the security acknowledgment; Custom setup shows the full security note
and asks for confirmation. Quick start uses full access, leaves telemetry
consent unset, and skips memory import and app recommendations. Custom setup
keeps the telemetry choice, access mode, and optional setup prompts. Both lanes
require an explicit provider choice before a live completion or any provider
installation, model selection, or credential write.

Quick start follows this path:

1. Choose **Quick start** after the one-line security pointer.
2. OpenClaw detects configured models, API-key environment variables, supported
   local AI CLIs, and tool-capable models already loaded in reachable Ollama or
   LM Studio servers on the Gateway host. Detection never downloads a model. Pi
   and OpenCode installs may be listed for context when they cannot serve as
   the inference route. Gemini CLI and Antigravity are not offered as detected
   routes.
3. Choose a detected connection or a supported provider. Only that connection is
   tested with a real completion. If it fails, retry, select another provider,
   or skip. You can retry a saved sign-in without signing in again, and keep the
   suggested model ID or enter another ID from the same provider. The default
   model changes only after a reply passes verification.
4. Choose **More…** to search every provider group, including installable
   official plugins. Each provider's regions, plans, and browser, device,
   API-key, or token methods appear in a second menu. Plugin installation
   requires its capability review first. For an unlisted endpoint, choose
   **Custom Provider** (see [Custom or unlisted providers](#custom-or-unlisted-providers)).
   **Skip for now** prepares the local baseline and exits without starting the
   Gateway or AI chat.
5. Answer **Keep OpenClaw running in the background?** (default yes). Yes
   installs the background service so the Gateway keeps running after the
   terminal closes. No starts the Gateway in the foreground: **Ctrl+C** stops
   it, config persists, and `openclaw gateway install` enables background
   operation later. Hosts where OpenClaw can't manage the service skip the
   question. From `npx`, `pnpm dlx`, or another temporary copy, Yes first
   installs the same OpenClaw version into the state directory; this needs npm
   and network access. If the service fails to start, setup reports why and
   continues in setup chat.
6. OpenClaw saves the verified route, prepares the agent workspace, and saves
   Gateway settings.
7. Chat in the browser dashboard. With one new agent, **🦞 Welcome to OpenClaw**
   opens with a greeting from Molty and the lobster avatar. Pass
   `--agent-name <name>` to use your own name. Use `openclaw` for the TUI or
   `openclaw dashboard` to reopen the web UI.

Quick start is not offered for configured installs, remote Gateway chat setup,
non-interactive runs, or runs with `--skip-ui` or `--tui`.

On a configured installation, onboarding offers the current default model
first. Select it for a verification and repair pass. A failed check never
replaces the configured model; onboarding waits for your next choice.

### Choose one agent or a team

When guided onboarding creates the first agent, choose **One agent** (the
default) or **A small team: a chief of staff plus specialists**. The team uses
the same preset as `openclaw agents team create`: a chief of staff
(`coordinator`), researcher, writer, and reviewer with separate workspaces,
identities, and role contracts. The chief of staff delegates suitable tasks and
verifies specialist results before reporting to you.

The team is created after the selected provider passes its check. A failed
check returns to provider selection without creating members. **Skip** creates
the workspaces and reports that AI access still needs configuration.

For a team, `--workspace` is the parent directory; every member uses
`<workspace>/<agent-id>`. If setup is interrupted after all members exist,
retry `openclaw onboard --workspace <workspace>` without `--team` to finish. If
member creation fails, existing members are kept and not recreated; inspect
`openclaw agents list` and repair the roster before retrying.

```bash
openclaw onboard --team
openclaw onboard --non-interactive --team --accept-risk
```

The usual non-interactive provider and Gateway options still apply. Onboarding
sets `agents.defaults.systemAgent.agentId` to the coordinator only when no
owner is configured; an existing owner is kept and reported. A team does not
add a default agent or change global delegation or tool policy. Address it with
an explicit target:

```bash
openclaw agent --agent coordinator --message "Research a topic and prepare a draft."
```

`--team` is for local first-agent setup. It cannot be combined with remote,
classic, or import onboarding. If agents already exist, use
`openclaw agents team create`. See [Team preset](/concepts/multi-agent#team-preset)
and [`agents team create`](/cli/agents#agents-team-create).

### Memory embeddings

After a local AI connection is verified, guided onboarding and the classic
wizard offer a skippable memory embedding step. Choose a cloud provider or a
local Ollama/LM Studio server; OpenClaw verifies a synthetic embedding before
saving and sends no memory files. Existing OAuth access is tested, not assumed.
Skipping does not disable memory or change an existing selection. Return later
with `openclaw configure --section memory`. See
[Memory configuration](/reference/memory-config).

### Locale

Fixed onboarding copy uses the first nonblank value of `OPENCLAW_LOCALE`,
`LC_ALL`, `LC_MESSAGES`, and `LANG`, in that order, then falls back to English.
Supported locales: `en`, `zh-CN`, `zh-TW`.

```bash
OPENCLAW_LOCALE=zh-CN openclaw onboard
OPENCLAW_LOCALE=en openclaw onboard # Explicit English override
```

Product names, commands, config keys, URLs, provider IDs, model IDs, and
plugin/channel labels stay in English.

### Classic wizard setup modes

`openclaw onboard --classic` opens the full wizard. Its **Setup mode** menu
depends on the installation:

- With no configured default model, **QuickStart (recommended)** is selected by
  default, followed by **Manual setup**.
- With a configured default model, **Keep existing model config** appears first
  and is selected by default, followed by **QuickStart (recommended)** and
  **Manual setup**.
- When a migration provider is available, **Import from another agent** opens
  entries such as **Import from Claude**, **Import from Codex**, and **Import
  from Hermes**. Detected sources show their paths; other providers ask for a
  source path. Use Back to return to **Setup mode** before an import begins.

`--flow quickstart` or `--flow manual` (alias `advanced`) skips the prompt.
`--flow import` runs a detected migration (for example Hermes) instead of fresh
setup; see [Migrate](/cli/migrate) and [Migrating from Hermes](/install/migrating-hermes).
Import flags select the import flow directly.

<Tabs>
  <Tab title="QuickStart (defaults)">
    - Local gateway, loopback bind
    - Workspace default (or existing workspace)
    - Gateway port **18789**
    - Gateway auth **Token** (auto-generated, even on loopback)
    - Tool policy: `tools.profile: "full"` when no profile is configured; explicit profiles and other policies are preserved. Execution permissions remain separate. See [Tool profiles](/gateway/config-tools/tool-policy#tool-profiles).
    - DM sessions: an explicit `session.dmScope` is kept; otherwise it stays unset, so the `"main"` default keeps all direct messages in the agent's main session. For shared or multi-user inboxes, use `"per-channel-peer"`; `openclaw security audit` recommends isolation when it detects multi-user DM traffic. Details: [CLI setup reference](/start/wizard-cli-reference#outputs-and-internals)
    - Tailscale exposure **Off**
    - Telegram and WhatsApp DMs default to **allowlist**: Telegram asks for a numeric Telegram user ID, WhatsApp asks for a phone number

  </Tab>
  <Tab title="Manual setup (full control)">
    - Exposes every step: mode, workspace, gateway, channels, daemon, skills

  </Tab>
</Tabs>

Remote mode (`--mode remote`) always uses the manual flow. It only configures
this machine to connect to a Gateway elsewhere and never changes the remote
host.

### What classic onboarding configures

Local mode (default) walks through these steps:

1. **Workspace** - directory for agent files (default `~/.openclaw/workspace`).
   Seeds bootstrap files.
2. **Model/Auth** - pick a provider auth flow (API key, OAuth, or
   provider-specific manual auth), including Custom Provider
   (OpenAI-compatible, OpenAI Responses-compatible, Anthropic-compatible, or
   Unknown auto-detect), and a default model.
   - The current default model's provider is marked **currently configured**
     and its menu starts with **Keep current config**. If its sign-in has
     expired or cannot renew (as `openclaw models status` reports), it is
     marked **sign-in expired** and its sign-in methods come first.
   - Fresh OpenAI API-key and ChatGPT/Codex setup default to
     `openai/gpt-6-astra`. The bare direct-API `openai/gpt-5.6` alias resolves
     to Sol. Re-running setup keeps an existing explicit model, including
     `openai/gpt-5.5`. Select `openai/gpt-5.5` explicitly if the account does
     not expose GPT-5.6.
   - If this agent will run tools or process webhook/hook content, prefer the
     strongest latest-generation model and keep tool policy strict; weaker or
     older tiers are easier to prompt-inject.
   - For non-interactive runs, `--secret-input-mode ref` stores new credentials
     as env-backed refs; set the provider env var when adding a credential.
     Existing resolvable named profiles and their `env`, `file`, `exec`, or
     `store` refs are reused without a new credential write. Plaintext is not
     migrated; see [Secrets management](/gateway/secrets). Interactive secret
     reference mode can point at an environment variable or a configured
     provider ref (`file` or `exec`), with a preflight check before saving.
   - An optional live completion test follows. A failure can return to
     model/auth setup once or be ignored. Ignoring it does not unlock
     OpenClaw; conversational setup still requires a passing inference check.
3. **Gateway** - port, bind address, secret storage, and Tailscale exposure.
   Token mode with a generated Gateway secret is the default. Existing
   password-mode configs are kept; `--gateway-auth password` or
   `--gateway-password <value>` selects password mode. Tailscale Funnel
   requires password mode. Secret storage is plaintext by default or a
   SecretRef. Non-interactive token SecretRef: `--gateway-token-ref-env <ENV_VAR>`.
4. **Channels** - built-in and official plugin chat channels, including
   Discord, Feishu, Google Chat, iMessage, Mattermost, Microsoft Teams,
   QQ Bot, Signal, Slack, Telegram, WhatsApp, and more. When no command owner
   exists, channel setup offers an operator-account step for `/update` and other
   administration: enter and confirm your own user ID, or skip. This works in
   servers and groups without DM pairing and does not change chat allowlists.
   See [command owner setup](/channels/pairing#set-up-an-owner-without-dm-pairing).
5. **Web search** - an optional provider: Brave, DuckDuckGo, Exa, Firecrawl,
   Gemini, Grok, Kimi, MiniMax Search, Ollama Web Search, Perplexity, SearXNG,
   or Tavily. Some need an API key. Configure later with
   `openclaw configure --section web` or `configure web search` in the chat.
   See [Web tools](/tools/web).
6. **Skills** - installs recommended skills and their optional dependencies.
7. **Daemon** - installs a LaunchAgent (macOS), a systemd user unit
   (Linux/WSL2), or a native Windows Scheduled Task with a per-user
   Startup-folder fallback. If token auth is required and `gateway.auth.token`
   is SecretRef-managed, install validates it but does not write the resolved
   token into service environment metadata; an unresolved SecretRef blocks
   install with guidance. If both `gateway.auth.token` and
   `gateway.auth.password` are set while `gateway.auth.mode` is unset, install
   is blocked until you set the mode.
8. **Health check** - waits for the Gateway that onboarding started and checks
   that it is reachable. If onboarding did not start one, it checks current
   reachability and explains how to start a Gateway.

<Note>
Re-running onboarding does **not** wipe anything unless you pass `--reset`.
Reset is a command flag, not a **Setup mode** choice. It defaults to config,
credentials, and sessions; `--reset-scope full` also removes the workspace.
The command validates TTY availability and CLI options before moving state to
Trash; non-interactive setup also requires `--accept-risk`. Interactive classic
setup resets before its risk acknowledgement, and declining that prompt does
not undo the reset. `--flow import`, `--import-from`, `--import-source`, and
`--import-secrets` cannot be combined with `--reset`.
Without `--reset`, an invalid config or legacy keys make onboarding ask you to
run `openclaw doctor` first.
</Note>

### Add another agent

`openclaw agents add <name>` creates a separate agent with its own workspace,
sessions, and auth profiles. Without `--workspace` it runs an interactive flow
for name, workspace, auth, channels, and bindings, not the full onboarding
wizard.

It sets `agents.entries.*.name`, `agents.entries.*.workspace`, and
`agents.entries.*.agentDir`. The default workspace is
`~/.openclaw/workspace-<agentId>` (or under `agents.defaults.workspace` if that
is set).

Add `bindings` to route inbound messages to this agent (onboarding can do this
for you). Non-interactive flags: `--role`, `--model`, `--agent-dir`, `--bind`,
`--non-interactive`. With `--role`, `--workspace` can be omitted. See
[Role templates](/cli/agents#role-templates).

## macOS app onboarding

Open OpenClaw.app to set up a Gateway on this Mac and connect an AI model.
The app includes its own runtime; you do not need Node or a package manager.
[Download OpenClaw for macOS](/platforms/macos#download) first.

### First run

<a id="automatic-first-run" />

The welcome screen introduces OpenClaw and asks where it runs:

1. Leave **On this Mac** selected and choose **Next**. The app prepares its
   runtime and starts a local Gateway, showing each step as it runs.
2. Connect your AI. OpenClaw checks the connection with a live AI test.
3. When a new primary model passes the test, your first conversation opens.

If you already have a model configured, OpenClaw keeps it. To connect to a
Gateway on another computer, select **On another computer** before continuing.
Existing configurations and saved connections keep their settings; setup does
not switch to a discovered Gateway automatically. Nix mode and background-only
launches skip first-run setup. If you close setup early, reopen it from the app
menu. If runtime preparation, Gateway startup, authentication, or dashboard
loading fails, setup opens at that step with the error visible.

### macOS prompts

These operating-system prompts can appear during setup; their timing can vary.

<Steps>
<Step title="Approve macOS warning">
The first time you open OpenClaw.app, macOS asks you to approve a downloaded
app. Click **Open** to continue.

<Frame>
<img src="/assets/macos-onboarding/01-macos-warning.jpeg" alt="macOS dialog that asks whether to open the downloaded OpenClaw app" />
</Frame>
</Step>
<Step title="Approve find local networks">
macOS may ask whether **OpenClaw** or **bun** (the runtime in OpenClaw.app's
bundled Gateway) may find devices on your local network. A Gateway on this Mac
does not need Local Network access. The prompt can appear when you choose
**Nearby**, connect directly to a Gateway on your network, or when this Mac's
Gateway listens on your network or **Remote Login** is on. Choose **Allow** to
find or connect to Gateways on your network, or let other devices find this Mac.

A separate firewall prompt may ask whether **bun** can accept incoming
connections. **Allow** permits them subject to your Gateway's bind and
authentication settings; **Don't Allow** can block other devices from reaching
this Mac's Gateway. These prompts do not change Gateway authentication or enable
a LAN listener. Revisit both in macOS System Settings.

<Frame>
<img src="/assets/macos-onboarding/02-local-networks.jpeg" alt="macOS dialog that asks whether OpenClaw may find devices on the local network" />
</Frame>
</Step>
</Steps>

### Setup steps

<a id="manual-setup" />

The screenshots show an earlier flow; your build may use different labels or
layouts.

<Steps>
<Step title="Choose where OpenClaw runs">
<a id="welcome-and-security-notice" />
<a id="local-vs-remote" />
OpenClaw is a personal agent designed for one trusted operator. For shared use,
separate trust boundaries and limit tool access; see [Security](/gateway/security).
Use a strong modern model and strict tool policy or sandboxing when enabling
hooks, webhooks, or other untrusted content feeds.

Local setup sets `tools.profile: "full"` only if no profile is set. Existing
profiles and tool policies stay unchanged. Setup ends with a `Tool profile:`
line that names the profile, where it is set, what it allows, other tool
settings that change it, and how to add a tool. A full tool profile does not
grant execution permissions. See [Tool profiles](/gateway/config-tools/tool-policy#tool-profiles).
These rules apply to automatic setup too.

- **On this Mac** (default): choose **Next** to set up authentication, save
  credentials on this Mac, and prepare the runtime.
- **On another computer:** connect to a Gateway that already has credentials
  on its host. The app does not configure local authentication. Its remote token
  field saves the connection token and keeps an existing
  `gateway.remote.token` SecretRef until you replace it.
- **Set up later:** leave the app unconfigured.

<Frame>
<img src="/assets/macos-onboarding/03-security-notice.png" alt="OpenClaw welcome screen with the security notice" />
</Frame>

<Frame>
<img src="/assets/macos-onboarding/04-choose-gateway.png" alt="Manual setup choices for a local or remote Gateway" />
</Frame>

<Tip>
Gateway authentication defaults to `token`, even for local WebSocket clients.
Use a token for access from other machines. `gateway.auth.mode: "none"` lets
any local process connect; use it only on a fully trusted machine.
</Tip>
</Step>
<Step title="Prepare the local runtime">
<a id="cli" />
**Getting things ready** shows each step while the app prepares its runtime
and starts the Gateway. If a step fails, the error stays on this page and you
can choose **Try again**. Connecting to an independently managed Gateway skips
installation without taking over its CLI or service. See
[Gateway on macOS](/platforms/mac/bundled-gateway#automatic-setup).

macOS may offer to install Command Line Tools when OpenClaw initializes Git in
a new workspace. Git is optional; setup continues without it.
</Step>
<Step title="Connect your AI">
Pick one entry: **ChatGPT**, **Claude**, **Gemini**, **API key**, or **Run a
local model on your own computer** (**Using Llama, LM Studio and Ollama**).
Logins found on the Gateway host are tagged **On this Mac**, or **On your
Gateway** when the Gateway runs elsewhere. Nothing is tested, installed, or
saved until you pick an entry. Picking an entry, or a sign-in under **More
providers**, shows that provider's card: sign-in steps, key form, and live AI
test. On the local model card, **Setup** connects to an app or server and
**Download apps** opens websites for apps the Gateway hasn't detected; after you
install an app and load a model, choose **Refresh apps**. **Choose another AI**
returns to the list. Setup finishes automatically once the connection is
verified.

For ChatGPT, finish sign-in and approve the connection in your browser. If the
browser cannot return to OpenClaw automatically, paste the final browser
address into the ChatGPT card for that same sign-in attempt. If the attempt has
expired, start a new one.
</Step>
<Step title="Start chatting">
On a fresh setup, verifying a primary model opens **🦞 Welcome to OpenClaw**, a
saved conversation with Molty, your default agent, with the lobster avatar
unless you named it during setup. Your configured model introduces itself; you
don't need to type first. With a local Gateway, the welcome can show up to three
optional plugin cards: OpenClaw compares the names of apps on the Gateway's Mac
with OpenClaw-published document, productivity, inbox, and scheduling plugins in
the public ClawHub catalog and shows the most downloaded matches. The comparison
runs locally; it does not send your app list to ClawHub or the model, install a
plugin, or sign in to an app. With no matches, the welcome shows general
examples. A utility-only model cannot run the agent, so **Ask OpenClaw** opens
to help you add one. If you already had a model configured, the normal
dashboard opens instead. If the chat window cannot open, your setup is still
saved; click the OpenClaw menu bar icon to continue.

Optional features later:

- **Connect channels:** **Settings → Channels**.
- **Import memory:** **Settings → Memory → Import memory**. Local Gateways can
  import Claude Code, Codex, and Hermes memories into `memory/imports/`;
  previously imported files are skipped.
- **Grant macOS access as needed:** **Settings → This Mac → Permissions** for
  screen recording, microphone, automation, and more. See
  [macOS permissions](/platforms/mac/permissions).

See [Bootstrapping](/start/bootstrapping) for the agent's first turn.
</Step>
</Steps>

### AI connection options

The dashboard shows the selected connection and alternatives. Change models in
its provider and model settings, or choose **Connection… → Gateways** to switch
Gateways. AI setup always runs on the Gateway host, even when your Mac connects
to a Linux Gateway.

#### Automatic selection

If no model is configured, automatic setup checks these sources in order:

1. Saved OpenClaw auth profiles.
2. Codex credentials in `CODEX_HOME` or `~/.codex` on the Gateway host.
3. A Claude CLI login.
4. `OPENAI_API_KEY`, then `ANTHROPIC_API_KEY`.
5. Eligible local models in Llama, Ollama, LM Studio, or llama.cpp.

It tries at most four detected connections and saves the first model that
passes a live completion test. Apple Foundation Models is a utility option,
never the primary model. If Codex detection or runtime inspection fails, setup
shows the error and stops instead of selecting a local model; a missing Codex
executable or login lets the remaining sources be tried.

If none works, setup installs or enables the official Codex plugin, then reuses
a Codex login or offers ChatGPT sign-in. This is the only plugin capability
approval automatic setup grants. If a connection failed for a reason other than
credentials, setup shows **Couldn’t connect your AI** with the failed attempts
instead of a sign-in prompt.

Gemini CLI and Antigravity are not detected setup routes. Use a Gemini API key
or Vertex AI. The optional Gemini CLI runtime requires a Gemini API key profile.

#### Codex login and isolation

| Mode         | What it uses                                                               |
| ------------ | -------------------------------------------------------------------------- |
| **Reuse**    | Your existing Codex login, threads, and `config.toml` on the Gateway host. |
| **Separate** | An OpenClaw-owned login and agent home.                                    |

When automatic setup selects an existing Codex ChatGPT or API-key login, it
uses **Reuse**; Codex keeps handling authentication and token refresh. Without
an existing login, the offered ChatGPT sign-in uses a separate home. To switch,
choose **Sign in separately** on the setup card, or sign in with ChatGPT or an
OpenAI API key in **Models**.

Connecting AI does not show native Claude Code or Codex conversations in the
sidebar. To browse them, turn them on in **Settings → Appearance → Session
sources**. See
[Native Codex state](/plugins/codex-harness/native-features#share-threads-with-codex-desktop-and-cli).

#### Claude Code login

If Claude Code is installed but not signed in, or its sign-in expired or was
revoked, the test says which. For a local Gateway, choose **Open Terminal** to
run `claude auth login`. For a remote Gateway, run `claude auth login` on the
Gateway host. Then choose **Try again**.

#### Other connections

<AccordionGroup>
<Accordion title="Local models">
Discovery never downloads a model. For the [Llama app](/providers/llama),
download a chat model in Llama and keep the app open. A model reference looks
like `llama-app/ggml-org/gemma-4-E4B-it-GGUF:Q8_0`. For an eligible Ollama
model installed on disk but not loaded, use **Choose connection → Local only**.
See [Ollama](/providers/ollama).
</Accordion>
<Accordion title="Provider sign-in, API keys, and tokens">
Choose a provider in the picker and follow its sign-in or key/token prompts.
Available providers depend on your Gateway's plugins; some can be installed
from the picker. See [Model providers](/providers).

To use a Claude subscription without a Claude CLI login on the Gateway host,
run `claude setup-token` on a machine with Claude Code. Paste the result as
**Anthropic setup-token** under **Connect with an API key or token**.
</Accordion>
<Accordion title="Custom endpoints">
For a local Gateway, choose **Custom OpenAI/Anthropic-compatible endpoint**
and follow the wizard. For a remote Gateway, run this on the Gateway host:

```bash
openclaw onboard --auth-choice custom-api-key
```

Then refresh detection in the app. The Mac does not collect the remote host's secret.
</Accordion>
<Accordion title="Plugin approval and replacing a sign-in">
When a connection needs a runtime plugin, review its source, capabilities, and
integrity (when available), then confirm installation or activation. This also
applies to verified first-party packages in manual setup.

Declining stops the attempt without choosing another route. If confirmation
fails, retry the saved sign-in in **Models**; your credential and any plugins
installed for that attempt are kept.

A replacement sign-in becomes active only after verification and your acceptance
of **Activate this saved sign-in?** Declining keeps your current connection and
the saved replacement. If connection settings changed during verification,
review them and retry.
</Accordion>
</AccordionGroup>

#### If AI setup stalls

- **An earlier attempt may still be running:** choose **Check again** to check
  its status without starting another activation. Wait for it to finish before
  replacing the connection.
- **The wait ends without a confirmed result:** setup returns to connection
  choices with the error visible. Retry that connection or choose another;
  it does not retry detected credentials automatically.
- **You want to cancel:** choose **Cancel** and wait for confirmation. If the
  sheet says setup may still be running, retry **Cancel**.

## Linux app onboarding

[Install the Linux desktop companion](/platforms/linux), then open it. Choose a
Gateway on **this computer** or **another computer**. Local setup installs any
missing CLI and Node in a private managed runtime, then starts the systemd user
service. Remote setup connects to a discovered Gateway, a Gateway URL, or a
Gateway reached through an SSH tunnel, with token or password authentication.

Models checks existing provider access and offers sign-in or API-key entry.
The selected Gateway verifies a real model response before guided onboarding
begins; an already configured Gateway opens the normal agent UI instead. After
a restart, a known model is verified without repeating activation; an unknown
result needs **Verify & use selected model**. See
[First-run setup](/platforms/linux#first-run-setup) and
[Remote access](/gateway/remote).

## Custom or unlisted providers

If your provider is not listed, run `openclaw onboard` in a terminal on the
Gateway host, choose **Custom Provider** (under **More…** when shown), and enter:

- Endpoint compatibility: OpenAI-compatible (`/chat/completions`), OpenAI Responses-compatible (`/responses`), Anthropic-compatible (`/messages`), or unknown (checks all three and auto-detects)
- Base URL and API key (API key is optional if the endpoint does not require one)
- Model ID and optional model alias

Each custom endpoint gets its own endpoint ID. Setup verifies a real model reply
before saving the provider and activating its model; a failed or cancelled
check keeps the previous configuration. The classic wizard has the same
custom-provider setup.

A refused connection, unknown hostname, server error, rate limit, or overload
response is reported after the first attempt. Fix the server, URL, or network
settings on the Gateway host, or wait for the provider to recover, then retry.
The dialog shows how long the check has been waiting, and you can cancel at any
time without changing your configuration. Remote APIs fail the check after 30
seconds; local model servers, CLI runtimes, and native harnesses get up to 90
seconds to start or load a model.

## Related

- [`openclaw onboard`](/cli/onboard) - full flag reference
- [CLI setup reference](/start/wizard-cli-reference) - step-by-step behavior and config outputs
- [CLI automation](/start/wizard-cli-automation) - non-interactive examples
- [Getting started](/start/getting-started)
- [Agent Bootstrapping](/start/bootstrapping) - the agent's first-run ritual
