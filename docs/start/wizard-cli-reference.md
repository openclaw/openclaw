---
summary: "What each openclaw onboard step does, the auth options, and the config it writes"
doc-schema-version: 1
read_when:
  - You need detailed behavior for a specific openclaw onboard step
  - You are debugging onboarding results or integrating onboarding clients
title: "CLI setup reference"
sidebarTitle: "CLI reference"
---

This page covers what each onboarding step does and what it writes.
For a walkthrough, see [Onboarding](/start/onboarding#cli-onboarding). For the full CLI flag
reference (every `--flag`, non-interactive examples, provider-specific
commands), see [`openclaw onboard`](/cli/onboard).

## What the wizard does

`openclaw onboard` on a fresh system offers **Quick start** or **Custom setup**. See
[Guided default](/start/onboarding#guided-default) for both.

The classic wizard (`openclaw onboard --classic`) in local mode walks you through:

- Workspace location and bootstrap files
- Model and auth setup (Anthropic, OpenAI Code subscription OAuth, xAI, OpenCode, custom endpoints, and more provider-owned auth flows)
- Gateway settings (port, bind, auth, Tailscale)
- Channels and providers (Discord, Feishu, Google Chat, iMessage, Mattermost, Microsoft Teams, QQ Bot, Signal, Slack, Telegram, WhatsApp, and other bundled or plugin channels)
- Web search provider (optional)
- Skills setup
- Daemon install (LaunchAgent, systemd user unit, or native Windows Scheduled Task with Startup-folder fallback)
- Health check

Remote mode configures this machine to connect to a Gateway elsewhere. It does
not install or modify anything on the remote host.

## Local flow details

These steps describe the classic wizard. The guided Quick start lane is
described [above](/start/wizard-cli-reference#what-the-wizard-does).

<Steps>
  <Step title="Setup mode">
    - With no configured default model, the menu contains **QuickStart
      (recommended)** (default) followed by **Manual setup**.
    - With a configured default model, **Keep existing model config** appears
      first and becomes the default, followed by **QuickStart (recommended)**
      and **Manual setup**.
      `--auth-choice` or a provider key flag adds that provider and normally
      keeps your default model. With several provider flags, also pass
      `--auth-choice`.
    - When a migration provider is available, **Import from another agent**
      lists sources such as Claude, Codex, and Hermes. Import flags skip this
      menu.
    - Re-running the wizard does not wipe anything unless you pass `--reset`.
    - `--reset-scope` accepts `config` (config only),
      `config+creds+sessions` (default), or `full` (also removes the workspace).
      Reset moves state to Trash before the risk prompt appears. Declining that
      prompt does not undo it.
    - Migration import options (`--flow import`, `--import-from`,
      `--import-source`, and `--import-secrets`) cannot be combined with
      `--reset`; run the import without `--reset`.
    - Without `--reset`, invalid config or legacy keys stop the wizard and ask
      you to run `openclaw doctor` before continuing.

  </Step>
  <Step title="Risk acknowledgment">
    - The first run asks you to acknowledge that agents are powerful and full
      system access is risky. The wizard stores the acknowledgment in
      `wizard.securityAcknowledgedAt`, so reruns do not ask again.
    - Interactive runs show a confirmation prompt; declining cancels setup.
    - `--non-interactive` requires `--accept-risk` and exits with an error when
      the flag is missing.

  </Step>
  <Step title="Workspace">
    - Default `~/.openclaw/workspace` (configurable).
    - The path must be a directory, a link to one, or a path that does not exist
      yet. Files and broken links are rejected.
    - Seeds workspace files needed for first-run bootstrap.
    - On rerun with existing agents, the workspace moves only if you confirm it.
      Non-interactive reruns keep the current value and warn.
    - Workspace layout: [Agent workspace](/concepts/agent-workspace).

  </Step>
  <Step title="Model and auth">
    - Full option matrix is in [Auth and model options](#auth-and-model-options).

  </Step>
  <Step title="Gateway">
    - Prompts for port, bind, secret storage, and Tailscale exposure.
    - Generates a token by default. Existing password setups are kept. Use
      `--gateway-auth password` or `--gateway-password <value>` to choose a
      password. Tailscale Funnel requires password mode.
    - For the generated secret, interactive setup offers:
      - **Generate/store plaintext secret** (default)
      - **Use SecretRef** (opt-in)
    - Classic QuickStart reuses an existing `gateway.auth.token` SecretRef. If it
      cannot be resolved, onboarding stops and explains the fix.
    - Non-interactive token SecretRef path: `--gateway-token-ref-env <ENV_VAR>`.
      - Requires a non-empty env var in the onboarding process environment.
      - Cannot be combined with `--gateway-token`.
    - Disable auth only if you fully trust every local process.
    - Non-loopback binds still require auth.

  </Step>
  <Step title="Channels">
    - [WhatsApp](/channels/whatsapp): optional QR login
    - [Telegram](/channels/telegram): bot token
    - [Discord](/channels/discord): bot token
    - [Google Chat](/channels/googlechat): service account JSON + webhook audience
    - [Mattermost](/channels/mattermost): bot token + base URL
    - [Signal](/channels/signal): optional `signal-cli` install + account config
    - [iMessage](/channels/imessage): `imsg` CLI path + Messages DB access; use an SSH wrapper when the Gateway runs off-Mac
    - Other bundled or separately installed channel plugins can add their own
      onboarding steps. See the complete [channel catalog](/channels).
    - Channel credentials you enter are saved in the
      [shared secret store](/gateway/secrets/secret-store-and-egress) when the
      channel supports it, and `openclaw.json` keeps a reference.
    - DM security: default is pairing. First DM sends a code; approve via
      `openclaw pairing approve <channel> <code>` or use allowlists.
  </Step>
  <Step title="Web search">
    - Pick a provider (Brave, Codex Hosted Search, DuckDuckGo, Exa, Firecrawl,
      Gemini, Grok, Kimi, MiniMax Search, Ollama Web Search, Parallel,
      Perplexity, SearXNG, or Tavily) or skip.
    - Skip this step with `--skip-search`; reconfigure later with `openclaw configure --section web`.

  </Step>
  <Step title="Skills">
    - Reads available skills and checks requirements.
    - Lets you choose node manager: npm, pnpm, or bun.
    - Installs optional dependencies for bundled skills. If Homebrew, uv, or Go is
      missing, it lists the affected skills. Install the missing tool, then run
      `openclaw doctor`.

  </Step>
  <Step title="Daemon install">
    - macOS: LaunchAgent
      - Requires logged-in user session; for headless, use a custom LaunchDaemon (not shipped).
    - Linux and Windows via WSL2: systemd user unit
      - Once the service is chosen (QuickStart chooses it by default), the wizard runs `loginctl enable-linger <user>` so the Gateway stays up after logout. It may ask for sudo. If a service is already installed, classic onboarding attempts this before the Restart, Reinstall or Skip choice, so choosing Skip doesn't prevent the attempt. Declining the service, or a failed check for an existing service, skips this step.
    - Native Windows: Scheduled Task first
      - If task creation is denied, OpenClaw uses a per-user Startup-folder login item.
    - Runtime: Node is the default and recommended. You can choose [Bun](/install/bun) 1.4.4+ instead.
    - Installation stops if a SecretRef for `gateway.auth.token` cannot be
      resolved, or if both `gateway.auth.token` and `gateway.auth.password` exist
      without `gateway.auth.mode`.

  </Step>
  <Step title="Health check">
    - Starts gateway (if needed) and runs `openclaw health`.
    - `openclaw status --deep` adds the live gateway health check to status output, including channel checks when supported.

  </Step>
  <Step title="Finish">
    - Summary and next steps, including iOS, Android, and macOS app options.

  </Step>
</Steps>

<Note>
If no GUI is detected, the wizard prints SSH port-forward instructions for the Control UI instead of opening a browser.
If Control UI assets are missing in a source checkout, run `pnpm ui:build`.
</Note>

## Remote mode details

Remote mode configures this machine to connect to a Gateway elsewhere. It does
not install or modify anything on the remote host.

What you set:

- Remote gateway URL (`ws://...` or `wss://...`)
- One Gateway secret (token or password), or explicit confirmation to connect
  without a shared secret

<Steps>
  <Step title="Discovery (optional)">
    If `dns-sd` (macOS) or `avahi-browse` (Linux) is available, onboarding
    offers to search for Bonjour/mDNS gateway beacons before falling back to
    manual URL entry. Wide-area DNS-SD discovery is also attempted when
    configured. Docs: [Gateway discovery](/gateway/discovery), [Bonjour](/gateway/bonjour).
  </Step>
  <Step title="Connection method">
    When a beacon is selected, choose direct WebSocket or an SSH tunnel:
    - **Direct**: connects over `wss://` and prompts to trust the discovered
      TLS fingerprint (trust-on-first-use pinning; only pinned if you accept).
    - **SSH tunnel**: prints an `ssh -N -L 18789:127.0.0.1:<gateway-port> <user>@<host>`
      command using the resolved Gateway service port, with `-p <ssh-port>` when
      advertised. Run it first, then connect to the local tunnel endpoint at
      `ws://127.0.0.1:18789`.
  </Step>
  <Step title="Auth">
    Enter the token or password in **Gateway secret**. Setup stores either one as
    `gateway.remote.token`, in plaintext or as a SecretRef. To connect without a
    shared secret, leave it blank and confirm **Continue without a Gateway secret?**.
  </Step>
</Steps>

<Note>
If the gateway is loopback-only and not discoverable, use SSH tunneling or a tailnet manually.
Plaintext `ws://` is accepted for loopback, private IP literals, `.local`, and Tailnet `*.ts.net` URLs; other private-DNS names need `OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1`.
</Note>

## Auth and model options

If a provider step fails, the wizard shows the error and returns to the provider picker.
Runs with `--auth-choice` exit instead. Model defaults can change between releases; see
[Models](/concepts/models).

<AccordionGroup>
  <Accordion title="Anthropic API key">
    Uses `ANTHROPIC_API_KEY` if present or prompts for a key, then saves it for daemon use.
  </Accordion>
  <Accordion title="Anthropic Claude CLI">
    Preferred local path in interactive onboarding/configure; reuses an existing Claude CLI sign-in when available.
  </Accordion>
  <Accordion title="Anthropic setup token">
    Supports the long-lived token created by `claude setup-token`. Choose
    **Anthropic setup-token** during onboarding, or manage it later with
    [`openclaw models auth`](/cli/models#auth-profiles).
  </Accordion>
  <Accordion title="OpenAI Codex login">
    Shows a short-lived device code to enter in any browser. If OpenAI has
    device-code login turned off, falls back to the browser flow; paste
    `code#state` when prompted.

    On a fresh setup with no primary model, sets `agents.defaults.model` to
    `openai/gpt-6-astra` through the Codex runtime.

  </Accordion>
  <Accordion title="OpenAI API key">
    Uses `OPENAI_API_KEY` if present or prompts for a key, then stores the credential in auth profiles.

    On a fresh setup with no primary model, sets `agents.defaults.model` to
    `openai/gpt-6-astra`. An existing primary model is kept. If your account does
    not have the default model, select another one yourself.

  </Accordion>
  <Accordion title="xAI (Grok) OAuth">
    Recommended for eligible SuperGrok or X Premium accounts. Enter a short code
    in any browser, so it also works from SSH, Docker, or VPS hosts. It covers
    Grok models, Grok `web_search`, `x_search`, and `code_execution`.
  </Accordion>
  <Accordion title="xAI (Grok) API key">
    Prompts for `XAI_API_KEY` and configures xAI as a model provider. Use this
    when you want an xAI Console API key instead of subscription OAuth.
  </Accordion>
  <Accordion title="OpenCode">
    Prompts for `OPENCODE_API_KEY` (or `OPENCODE_ZEN_API_KEY`) and lets you choose the Zen or Go catalog (one API key covers both).
    Setup URL: [opencode.ai/auth](https://opencode.ai/auth).
  </Accordion>
  <Accordion title="API key (generic)">
    Stores the key for you.
  </Accordion>
  <Accordion title="Vercel AI Gateway">
    Prompts for `AI_GATEWAY_API_KEY`.
    More detail: [Vercel AI Gateway](/providers/vercel-ai-gateway).
  </Accordion>
  <Accordion title="Cloudflare AI Gateway">
    Prompts for account ID, gateway ID, and `CLOUDFLARE_AI_GATEWAY_API_KEY`.
    More detail: [Cloudflare AI Gateway](/providers/cloudflare-ai-gateway).
  </Accordion>
  <Accordion title="MiniMax">
    Config is auto-written. Hosted default is `MiniMax-M3`; API-key setup uses
    `minimax/...`, and OAuth setup uses `minimax-portal/...`.
    More detail: [MiniMax](/providers/minimax).
  </Accordion>
  <Accordion title="StepFun">
    Config is auto-written for StepFun standard or Step Plan on China or global endpoints.
    Standard currently includes `step-3.5-flash`, and Step Plan also includes `step-3.5-flash-2603`.
    More detail: [StepFun](/providers/stepfun).
  </Accordion>
  <Accordion title="Synthetic (Anthropic-compatible)">
    Prompts for `SYNTHETIC_API_KEY`.
    More detail: [Synthetic](/providers/synthetic).
  </Accordion>
  <Accordion title="Ollama (Cloud and local open models)">
    Prompts for `Cloud + Local` or `Local only` first.
    For hosted models without a local Ollama host, choose `Ollama Cloud` (`--auth-choice ollama-cloud`) instead.
    The host-backed modes prompt for base URL (default `http://127.0.0.1:11434`), discover available models, and suggest defaults.
    `Cloud + Local` also checks whether that Ollama host is signed in for cloud access.
    More detail: [Ollama](/providers/ollama).
  </Accordion>
  <Accordion title="Moonshot and Kimi Coding">
    Moonshot (Kimi K2) and Kimi Coding configs are auto-written.
    More detail: [Moonshot AI (Kimi + Kimi Coding)](/providers/moonshot).
  </Accordion>
  <Accordion title="Custom provider">
    Works with OpenAI-compatible, OpenAI Responses-compatible, and Anthropic-compatible endpoints.
    The API base URL must use `http://` or `https://`; other URL schemes are rejected before verification.

    For OpenAI-compatible and OpenAI Responses-compatible endpoints, setup lists models from the endpoint's `/models` path. Pick one or enter a model ID. Onboarding recognizes common vision models and asks about image support only when the model name is unknown.

    Non-interactive flags:
    - `--auth-choice custom-api-key`
    - `--custom-base-url`
    - `--custom-model-id` (optional for `openai` / `openai-responses`; required for `anthropic`)
    - `--custom-api-key` (optional; falls back to `CUSTOM_API_KEY`)
    - `--custom-provider-id` (optional)
    - `--custom-compatibility <openai|openai-responses|anthropic>` (optional; default `openai`)
    - `--custom-image-input` / `--custom-text-input` (optional; override inferred model input capability)

    Without `--custom-model-id`, non-interactive OpenAI-compatible setup saves the discovered models and uses the first as the default. If discovery fails, rerun with an explicit ID. With `--reset`, also pass `--custom-api-key` or set `CUSTOM_API_KEY`, because the saved key is removed.

  </Accordion>
  <Accordion title="Skip">
    Leaves auth unconfigured.
  </Accordion>
</AccordionGroup>

Model behavior:

- Pick default model from detected options, or enter provider and model manually.
- After you choose a provider's sign-in, the model picker shows that provider first.
- Wizard runs a model check and warns if the configured model is unknown or missing auth.

When you replace a sign-in, setup verifies the new one before asking you to activate it.

Credential and profile paths:

- Agent-local auth profiles (API keys, tokens, and OAuth): `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite` (`auth_profile_store`).
- Shared auth profiles: `~/.openclaw/state/openclaw.sqlite`. Agent-local profiles override them.
- Older installs: run `openclaw doctor --fix` to import `auth-profiles.json`, per-agent `auth.json`, and `~/.openclaw/credentials/oauth.json`, and to move a shared store out of the main agent's database.

Paths respect `$OPENCLAW_STATE_DIR`. See [Auth credential semantics](/auth-credential-semantics#agent-copy-portability) for shared-store and agent-local behavior.

Credential storage mode:

- Default onboarding behavior persists API keys as plaintext values in auth profiles.
- `--secret-input-mode ref` enables reference mode instead of plaintext key storage.
  In interactive setup, you can choose either:
  - environment variable ref (for example `keyRef: { source: "env", provider: "default", id: "OPENAI_API_KEY" }`)
  - configured provider ref (`file` or `exec`) with provider alias + id
- Interactive reference mode checks that the reference resolves before saving.
- In non-interactive mode, `--secret-input-mode ref` creates only env-backed references.
  - Set the provider env var first. Inline key flags such as `--openai-api-key` also need it; otherwise onboarding fails.
  - Custom providers store `models.providers.<id>.apiKey` as `{ source: "env", provider: "default", id: "CUSTOM_API_KEY" }`, so set `CUSTOM_API_KEY`.
  - Existing references are reused. Existing plaintext is not migrated: run `openclaw secrets configure --apply`, then `openclaw secrets audit --check`. See [Secrets management](/gateway/secrets).
- For a Gateway token reference in scripts, use `--gateway-token-ref-env <ENV_VAR>`. See the [Gateway step](#local-flow-details).

## Headless and server setup

Run auth setup **on the Gateway host**, using the same OS user and state directory
as the Gateway. Over SSH, use an interactive terminal:

```bash
openclaw configure --section model
```

Choose your provider's supported auth method. For a browser OAuth flow, open the
displayed URL in your local browser and paste the redirect URL or code back into
the terminal when prompted. For device-code login, enter the displayed code in
your local browser.

For a specific agent, run `openclaw models auth login --provider <id> --agent <agentId>`
on the Gateway host. See [Models CLI](/cli/models#auth-profiles) and
[OAuth](/concepts/oauth).

For unattended setup, use a provider API key with
[non-interactive onboarding](/cli/onboard#non-interactive-setup). If you use
`--secret-input-mode ref`, make the referenced environment variable available to
the Gateway service as well as the onboarding process. See
[Authentication](/gateway/authentication).

Verify the result on the Gateway host with `openclaw models status` (add
`--agent <agentId>` for a specific agent). Onboarding a remote client does not set up
provider credentials on the server. Do not copy `auth-profiles.json` or replace a SQLite database to transfer a login.

## Outputs and internals

Typical fields in `~/.openclaw/openclaw.json`:

- `agents.defaults.workspace`
- `agents.defaults.skipBootstrap` when `--skip-bootstrap` is passed
- `agents.defaults.model` and provider config when the selected provider needs it
- `tools.profile` (set to `"full"` when unset; an existing profile is kept). This does not grant execution permissions. See [Tool profiles](/gateway/config-tools/tool-policy#tool-profiles).
- `gateway.*` (mode, bind, auth, tailscale)
- `session.dmScope` is left unset, so all direct messages share the agent's main session. If several people message the agent, set `per-channel-peer`.
- `channels.telegram.botToken`, `channels.discord.token`, `channels.matrix.*`, `channels.signal.*`, `channels.imessage.*`
- Channel allowlists when you opt in during prompts. Discord, Matrix,
  Microsoft Teams, and Slack resolve names to IDs when possible; other channels
  accept their native IDs directly.
- `skills.install.nodeManager`
  - The `--node-manager` flag accepts `npm`, `pnpm`, or `bun`. You can set `"yarn"` in config.
- `wizard.lastRunAt`, `wizard.lastRunVersion`, `wizard.lastRunCommit`, `wizard.lastRunCommand`, `wizard.lastRunMode`, `wizard.securityAcknowledgedAt`

`openclaw agents add` writes `agents.entries.*` and optional `bindings`.

WhatsApp credentials go under `~/.openclaw/credentials/whatsapp/<accountId>/`.
Sessions and transcripts are stored in
`~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`.

<Note>
Some channels are delivered as plugins. When selected during setup, the wizard
prompts to install the plugin (npm or local path) before channel configuration.
</Note>

### Installed app recommendations

On macOS, interactive onboarding can suggest plugins and skills that match your installed apps. It searches ClawHub by app name and sends app names and bundle IDs to your configured model. Only recommended official plugins are selected by default; you choose any others.

Set `wizard.appRecommendations` to `false` to turn this off. That also blocks Gateway access to app lists on nodes. Quick start, classic QuickStart, and other platforms do not use the scan.

## Non-interactive setup

`--non-interactive` requires `--accept-risk` (acknowledges that agents are
powerful and full system access is risky):

```bash
openclaw onboard --non-interactive --accept-risk --skip-health \
  --auth-choice apiKey \
  --anthropic-api-key "$ANTHROPIC_API_KEY"
```

`--mode` defaults to `local`. `--json` changes output format but does not imply
non-interactive mode. For complete flag semantics and Gateway SecretRef
examples, see [`openclaw onboard`](/cli/onboard). Provider-specific scripts live
in [CLI automation](/start/wizard-cli-automation).

## Gateway wizard RPC

Clients such as the macOS app and Control UI use these methods to show the wizard steps:

- `wizard.start`
- `wizard.next`
- `wizard.cancel`
- `wizard.status`

`wizard.start` accepts `flow: "setup"` for full onboarding and `flow: "channels"` for channel setup.

- A `setup` wizard survives a client disconnect. Reconnect with its session ID.
- A `channels` wizard ends when the client that started it disconnects. Completed changes are kept. Start channel setup again to continue.
- `UNAVAILABLE` with `details.code: "SETUP_ADMISSION_BUSY"` means another setup is running and yours did not start. Retry after it finishes.
- A wizard `error` ends the operation. Earlier writes are not rolled back.
- After a timeout, a disconnect, or a missing wizard, setup may or may not have run. Read the current model and provider state before you retry.

## Signal setup behavior

- Linux x86-64: downloads the official `signal-cli` release to `~/.openclaw/tools/signal-cli/<version>/`
- macOS and other Linux: installs `signal-cli` with Homebrew
- Native Windows: not supported; run onboarding inside WSL2
- Writes `channels.signal.transport.cliPath` with `kind: "managed-native"` in config

## Related docs

- Onboarding hub: [Onboarding](/start/onboarding#cli-onboarding)
- Automation and scripts: [CLI Automation](/start/wizard-cli-automation)
- Command reference: [`openclaw onboard`](/cli/onboard)
