---
summary: "Advanced setup and development workflows for OpenClaw"
read_when:
  - Setting up a new machine
  - You want "latest + greatest" without breaking your personal setup
title: "Setup"
---

<Note>
If you are setting up for the first time, start with [Getting Started](/start/getting-started).
For onboarding details, see [Onboarding](/start/onboarding#cli-onboarding).
</Note>

## TL;DR

Pick a setup workflow based on how often you want updates and whether you want to run the Gateway yourself:

- **Tailoring lives outside the repo:** keep your config and workspace in `~/.openclaw/openclaw.json` and `~/.openclaw/workspace/` so repo updates don't touch them.
- **Stable workflow (recommended for most):** install the macOS app and let it run the bundled Gateway.
- **Bleeding edge workflow (dev):** run the Gateway yourself via `pnpm gateway:watch`, then let the macOS app attach in Local mode.

## Prereqs (from source)

- Node 24.24.0+ LTS or Node 26.15.1+ (recommended)
- `pnpm`, in the version pinned in `package.json`. `npm install` does not set up a
  source checkout, because it skips the bundled plugins.
- Docker (optional; see [Docker](/install/docker))

If you run npm tools inside the repository, use npm **11.19 or newer**. The
repository delays new npm releases by seven days, and older npm versions do not
support its exceptions.

If plugin dependencies are missing after an update, run
`pnpm install --frozen-lockfile`.

## Tailoring strategy (so updates do not hurt)

If you want "100% tailored to me" _and_ easy updates, keep your customization in:

- **Config:** `~/.openclaw/openclaw.json` (JSON/JSON5-ish)
- **Workspace:** `~/.openclaw/workspace` (skills, prompts, memories; make it a private git repo)

Bootstrap the config/workspace folders once, without running the full onboarding wizard:

```bash
openclaw setup --baseline
```

No global install yet? Run it from this repo instead:

```bash
pnpm openclaw setup --baseline
```

Without `--baseline`, `openclaw setup` opens an OpenClaw chat on a configured system and guided onboarding on a fresh one. See [Setup CLI](/cli/setup).

## Run the Gateway from this repo

After `pnpm build`, you can run the packaged CLI directly:

```bash
node openclaw.mjs gateway --port 18789 --verbose
```

## Stable workflow (macOS app first)

1. Install + launch **OpenClaw.app** (menu bar).
2. Complete the onboarding/permissions checklist (TCC prompts).
3. Check that Gateway is **Local** and running (the app manages it).
4. Link surfaces (example: WhatsApp):

```bash
openclaw channels login --channel whatsapp
```

5. Sanity check:

```bash
openclaw health
```

If onboarding is not available in your build:

- Run `openclaw setup`, then `openclaw channels login --channel whatsapp` if you use WhatsApp, then start the Gateway manually (`openclaw gateway`).

## Bleeding edge workflow (Gateway in a terminal)

Goal: work on the TypeScript Gateway, get hot reload, keep the macOS app UI attached.

### 0) (Optional) Run the macOS app from source too

If you also want the macOS app on the bleeding edge:

```bash
./scripts/restart-mac.sh
```

### 1) Start the dev Gateway

```bash
pnpm install
# First run only (or after resetting local OpenClaw config/workspace)
pnpm openclaw setup
pnpm gateway:watch
```

What `gateway:watch` does:

- It starts or restarts the Gateway watch process in a named tmux session,
  `openclaw-gateway-watch-main`, and auto-attaches from interactive terminals.
- To attach later, run `tmux attach -t openclaw-gateway-watch-main`. Set
  `OPENCLAW_GATEWAY_WATCH_ATTACH=0` to start detached, or run
  `pnpm gateway:watch:raw` for foreground watch mode.
- It stops the installed Gateway service and takes over its port. The service
  stays installed. Run `pnpm openclaw gateway start` when you finish watching.
- It reloads on relevant source, config, and bundled-plugin metadata changes.
- If the watched Gateway exits during startup, `gateway:watch` runs
  `openclaw doctor --fix --non-interactive` once and retries. Set
  `OPENCLAW_GATEWAY_WATCH_AUTO_DOCTOR=0` to disable that dev-only repair pass.

`pnpm openclaw ...` rebuilds when the source has changed. A foreground Gateway running from the same checkout then exits, so restart it.

Run `pnpm ui:build` after `ui/` changes, or use `pnpm ui:dev` while developing the Control UI.

### 2) Point the macOS app at your running Gateway

In **OpenClaw.app**:

- Connection Mode: **Local**
  The app will attach to the running gateway on the configured port.

### 3) Verify

- In-app Gateway status should read **"Using existing gateway …"**
- Or via CLI:

```bash
openclaw health
```

### Common footguns

- **Wrong port:** Gateway WS defaults to `ws://127.0.0.1:18789`; keep app + CLI on the same port.
- **Wrong developer CLI:** When `PATH` includes `node_modules/.bin`, `codex` can
  resolve to the workspace-pinned CLI instead of your standalone installation.
  Use the absolute path of the one you want.
- **Where state lives:**
  - Channel/provider state: `~/.openclaw/credentials/`
  - Model auth profiles: SQLite auth stores (shared: `~/.openclaw/state/openclaw.sqlite`; agent-local: `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`)
  - Sessions and transcripts: `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`
  - Legacy/archive session artifacts: `~/.openclaw/agents/<agentId>/sessions/`
  - Logs: `logs/` under the selected state directory (see [log locations](/gateway/logging#where-logs-live))

## Credential storage map

Use this when debugging auth or deciding what to back up:

- **WhatsApp**: `~/.openclaw/credentials/whatsapp/<accountId>/creds.json`
- **Telegram bot token**: config/env or `channels.telegram.tokenFile` (regular file only; symlinks rejected)
- **Discord bot token**: config/env or SecretRef (env/file/exec/store providers)
- **Slack tokens**: config/env (`channels.slack.*`)
- **Pairing allowlists**: shared database (by default, `~/.openclaw/state/openclaw.sqlite`), scoped by channel and account; see [Pairing state](/channels/pairing#where-the-state-lives) and [PostgreSQL operator guide](/gateway/postgresql)
- **Model auth profiles**: shared and agent-local SQLite auth stores; see [Auth credential semantics](/auth-credential-semantics#agent-copy-portability) for inheritance and legacy shared-store relocation
- **File-backed secrets payload (optional)**: `~/.openclaw/secrets.json`
- **Legacy OAuth import**: `~/.openclaw/credentials/oauth.json`
  More detail: [Security](/gateway/security/secrets-and-storage#credential-storage-map).

## Updating (without wrecking your setup)

- Keep `~/.openclaw/workspace` and `~/.openclaw/` as "your stuff"; don't put personal prompts/config into the `openclaw` repo.
- Updating source: `git pull` + `pnpm install` + keep using `pnpm gateway:watch`.

## Linux (systemd user service)

Linux installs use a systemd **user** service. By default, systemd stops user
services on logout/idle, which kills the Gateway. Once the Gateway service is
chosen, onboarding attempts to enable lingering for you (may prompt for sudo). In
classic onboarding, if a service is already installed, this attempt comes before
you choose to restart, reinstall or skip it, so skipping doesn't prevent it.
Onboarding skips this step when you decline the service or it can't check for an
existing one. A Gateway you run in the foreground doesn't need lingering. If the
service is installed and lingering is still off, run:

```bash
sudo loginctl enable-linger $USER
```

For always-on or multi-user servers, consider a **system** service instead of a
user service (no lingering needed). See [Gateway runbook](/gateway) for the systemd notes.

## Related docs

- [Gateway runbook](/gateway) (flags, supervision, ports)
- [Gateway configuration](/gateway/configuration) (config schema + examples)
- [Discord](/channels/discord) and [Telegram](/channels/telegram) (reply tags + replyToMode settings)
- [OpenClaw assistant setup](/start/openclaw)
- [macOS app](/platforms/macos) (gateway lifecycle)
