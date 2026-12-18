---
doc-schema-version: 1
summary: "First-run setup flow for OpenClaw (macOS app)"
read_when:
  - Setting up the macOS app for the first time
  - Choosing between a local and a remote Gateway during macOS setup
  - Connecting an AI provider from the macOS app
title: "Onboarding (macOS app)"
sidebarTitle: "Onboarding: macOS App"
---

Open OpenClaw.app to set up a Gateway on this Mac and connect an AI model.
The app includes its own runtime; you do not need to install Node or a package
manager. If you already use OpenClaw, setup keeps your existing connection.

<Tip>
[Download OpenClaw for macOS](/platforms/macos#download) first.
For terminal-based setup, see [Onboarding overview](/start/onboarding-overview).
</Tip>

## First run

<a id="automatic-first-run" />

Open the app. The welcome screen introduces OpenClaw and asks where it runs.
The guide beside the mascot explains what is happening and what to do next,
even before AI is connected. VoiceOver announces new guidance without moving
focus.

1. Leave **On this Mac** selected and choose **Next**. The app prepares its
   runtime and starts a local Gateway, showing each step as it runs.
2. Connect your AI. OpenClaw checks the connection with a live AI test.
3. When a new primary model passes the test, your first conversation opens.

If you already have a model configured, OpenClaw keeps it. To connect to a
Gateway on another computer, select **On another computer** before continuing.

Existing configurations and saved connections keep their settings; setup does
not automatically switch to a discovered Gateway. Nix mode and
background-only launches do not run first-run setup.
If you close setup early, reopen it from the app menu.

## macOS prompts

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
macOS may ask whether **OpenClaw** or **bun** may find devices on your local
network. Connecting to a Gateway on this Mac does not require Local Network
access. The prompt may appear when you choose **Nearby** or connect directly to
a Gateway on your local network. It may also appear when this Mac's Gateway lets
other devices find it, either because the Gateway listens on your local network
or because **Remote Login** is on. macOS may also ask separately for **bun**,
the runtime included with OpenClaw.app's bundled Gateway. Choose **Allow** if
you want to find or connect to a Gateway on your local network, or let other
devices find this Mac.

A separate firewall prompt may ask whether **bun** can accept incoming network
connections. **Allow** permits incoming connections subject to your Gateway's
bind and authentication settings; **Don't Allow** can block other devices from
reaching this Mac's Gateway. These prompts do not change Gateway authentication
or enable a LAN listener. You can revisit local-network and firewall permissions
in macOS System Settings.

<Frame>
<img src="/assets/macos-onboarding/02-local-networks.jpeg" alt="macOS dialog that asks whether OpenClaw may find devices on the local network" />
</Frame>
</Step>
</Steps>

## Setup steps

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

Local setup defaults to `tools.profile: "full"` only if no profile is set.
Existing profiles and tool policies stay unchanged. Setup ends with a
`Tool profile:` line that names the profile, where it is set, what it allows,
any other tool settings that change it, and how to add a tool. A full tool profile does not grant execution
permissions. See [Tool profiles](/gateway/config-tools/tool-policy#tool-profiles).

The welcome screen shows this notice with the choice of where OpenClaw runs:

- **On this Mac** (selected by default): choose **Next** to set up
  authentication, save credentials on this Mac, and start preparing the runtime.
- **On another computer:** connect to a Gateway that already has credentials
  on its host. The app does not configure local authentication. Its remote token
  field saves the connection token and preserves an existing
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
can choose **Try again**. This step appears only when local runtime setup is
needed. Connecting to an independently managed Gateway skips installation
without taking over its CLI or service. See
[Gateway on macOS](/platforms/mac/bundled-gateway#automatic-setup) for runtime details.

macOS may offer to install Command Line Tools when OpenClaw initializes Git in
a new workspace. Git is optional; setup continues without it. Install the tools
if you want to use Git.
</Step>
<Step title="Connect your AI">
Pick one entry from the list: **ChatGPT**, **Claude**, **Gemini**, **API key**,
or **Run a local model on your own computer**. The local option says
**Using Llama, LM Studio and Ollama**. Logins OpenClaw finds on the Gateway
host are tagged **On this Mac**, or **On your Gateway**
when the Gateway runs elsewhere. Nothing is tested,
installed, or saved until you pick an entry. Picking an entry, or a sign-in
under **More providers**, replaces the list with that provider's card: its
sign-in steps, key form, and live AI test. On the local model card, **Setup**
connects to an app or server. **Download apps** opens provider websites for
apps the Gateway hasn't detected. After installing an app and loading a model,
choose **Refresh apps**. **Choose another AI** returns to the list. **More
providers** lists the other supported sign-in options. OpenClaw runs a live AI
test and finishes setup automatically once the connection is verified.

For ChatGPT, finish sign-in and approve the connection in your browser. The Mac
app picks up the result without another click. If the browser cannot return to
OpenClaw automatically, paste the final browser address into the ChatGPT card
for that same sign-in attempt. If the attempt has expired, start a new one.

See [AI connection options](/start/onboarding#ai-connection-options) below for login reuse,
local models, and custom endpoints.
</Step>
<Step title="Start chatting">
On a fresh setup, verifying a primary model opens **🦞 Welcome to OpenClaw**, a saved
conversation with Molty, your default agent. OpenClaw gives the agent that name
and the lobster avatar unless you named it during setup. The conversation opens
empty, then your configured model introduces itself. You don’t need to type first.
When the Mac app connects to a local Gateway, the welcome can show up to three
optional plugin cards for apps on the Gateway’s Mac. The app does not need to
start the Gateway itself. OpenClaw compares app names with OpenClaw-published
document, productivity, inbox and scheduling plugins in the public ClawHub
catalog, and shows the most downloaded matches. The comparison runs locally. It does not send your app list to
ClawHub or the model, install a plugin, or sign in to an app without your choice. If there are
no matches, the welcome gives general examples instead. You can type immediately
or return to the conversation from the sidebar. A utility-only model cannot run
the agent, so **Ask OpenClaw** opens
to help you add one. If you already had a model configured,
the normal dashboard opens instead. If the chat window cannot open, your setup
is still saved; click the OpenClaw menu bar icon to continue without
reconnecting your AI.

You can set up optional features later:

- **Connect channels:** open **Settings → Channels**.
- **Import memory (optional):** setup never asks. When you want it, open
  **Settings → Memory → Import memory**. Local Gateways can import Claude Code, Codex,
  and Hermes memories into `memory/imports/`; previously imported files are skipped.
- **Grant macOS access as needed:** open **Settings → This Mac → Permissions** for features
  such as screen recording, microphone access, and automation. See
  [macOS permissions](/platforms/mac/permissions) for the full list and recovery steps.

See [Bootstrapping](/start/bootstrapping) for the agent's first turn.
You can return to **Settings → OpenClaw** later.
</Step>
</Steps>

## AI connection options

The dashboard shows the selected connection and alternatives. Change models
in its provider and model settings, or choose **Connection… → Gateways** to
switch Gateways. AI setup always runs on the Gateway host, even when your Mac
connects to a Linux Gateway.

### Automatic selection

If no model is configured, automatic setup checks these sources in order:

1. Saved OpenClaw auth profiles.
2. Codex credentials in `CODEX_HOME` or `~/.codex` on the Gateway host.
3. A Claude CLI login.
4. `OPENAI_API_KEY`, then `ANTHROPIC_API_KEY`.
5. Eligible local models in Llama, Ollama, LM Studio, or llama.cpp.

It tries at most four detected connections and saves the first model that
passes a live completion test. Apple Foundation Models is a utility option,
not a primary model.

If none works, setup installs or enables the official Codex plugin, then reuses
a Codex login or offers ChatGPT sign-in. This is the only plugin capability
approval automatic setup grants. If it fails, the dashboard shows the reason
and lets you choose another connection.

### Codex login and isolation

Choose whether to share your existing Codex state:

| Mode         | What it uses                                                               |
| ------------ | -------------------------------------------------------------------------- |
| **Reuse**    | Your existing Codex login, threads, and `config.toml` on the Gateway host. |
| **Separate** | An OpenClaw-owned login and agent home.                                    |

When automatic setup selects an existing Codex ChatGPT or API-key login, it
uses **Reuse**. Without an existing login,
the offered ChatGPT sign-in uses a separate home. To switch, choose **Sign in separately** on the setup card, or sign in with ChatGPT or an OpenAI API key
in **Models**. Completing that sign-in selects the isolated home.

Connecting AI never asks about native Claude Code or Codex conversations and
does not show them in the sidebar. To browse them in place, turn them on in
**Settings → Appearance → Session sources**; an existing choice there is kept.
For shared-home settings and authentication details, see
[Native Codex state](/plugins/codex-harness/native-features#share-threads-with-codex-desktop-and-cli).

### Claude Code login

If Claude Code is installed but not signed in, or its sign-in expired or was
revoked, OpenClaw tells you which when you test it. For a local Gateway,
choose **Open Terminal** to run `claude auth login`. For a remote Gateway,
run `claude auth login` on the Gateway host. After signing in, choose
**Try again** to test Claude Code.

### Other connections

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
from the picker. See [Model providers](/providers) for provider-specific setup.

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
fails, retry the saved sign-in in **Models**; your credential and any
plugins installed for that attempt are kept.

A replacement sign-in becomes active only after verification and your acceptance
of **Activate this saved sign-in?** Declining keeps your current connection and
the saved replacement. If connection settings changed during verification,
review them and retry instead of overwriting the newer settings.
</Accordion>
</AccordionGroup>

## If AI setup stalls

- **An earlier attempt may still be running:** choose **Check again** to check
  its status without starting another activation. Wait for it to finish before
  replacing the connection.
- **The wait ends without a confirmed result:** setup returns to connection
  choices with the error visible. Retry that connection or choose another;
  it does not automatically retry detected credentials.
- **You want to cancel:** choose **Cancel** and wait for confirmation. If the
  sheet says setup may still be running, retry **Cancel**.

## Related

- [Onboarding overview](/start/onboarding-overview)
- [Getting started](/start/getting-started)
