---
summary: "Install OpenClaw - desktop app downloads, installer script, npm/pnpm/bun, from source, Docker, and more"
read_when:
  - You need an install method other than the Getting Started quickstart
  - You want to download the Windows Hub or macOS desktop app instead of the CLI
  - You want to deploy to a cloud platform
  - You need to update, migrate, or uninstall
title: "Install"
---

## System requirements

- **Node 24.16.0+ on 24.x, or 26.1.0+** (24.24.0+/26.15.1+ strongly recommended for security) - Node 26 is recommended; the installer provisions Node 26 on macOS and Node 24 LTS on Linux when Node is missing (see [Node.js compatibility](/install/node-compatibility)).
- **macOS, Linux, or Windows** - Windows users can start with the native Windows Hub app, the PowerShell CLI installer, or a WSL2 Gateway. See [Windows](/platforms/windows).
- `pnpm` is only needed if you build from source.

<Note>
Git installs (`--install-method git`) build from source and need more than 4 GB of memory.
On a smaller machine or container, use the default npm install below, which needs no build.
</Note>

<Warning>
**Home Assistant OS:** the Terminal & SSH app runs in a container without systemd, so
installing the CLI there does not create a persistent Gateway service, and files outside
the app's persistent mounts, including `~/.openclaw`, can be lost when the container is
recreated. Run the Gateway on a separate Linux host or VM with the
[Docker VM runtime](/install/docker-vm-runtime), then connect with [Remote access](/gateway/remote).
</Warning>

## Download the desktop app

- **Windows (recommended)**: the native [Windows Hub](/platforms/windows#recommended-windows-hub) app, with setup, tray status, chat, and node mode:
  - [OpenClawCompanion-Setup-x64.exe](https://github.com/openclaw/openclaw-windows-node/releases/latest/download/OpenClawCompanion-Setup-x64.exe)
  - [OpenClawCompanion-Setup-arm64.exe](https://github.com/openclaw/openclaw-windows-node/releases/latest/download/OpenClawCompanion-Setup-arm64.exe)
  - All Hub releases: [Windows Hub releases page](https://github.com/openclaw/openclaw-windows-node/releases/latest)
- **macOS**: the [macOS menu bar app](/platforms/macos) — download the `OpenClaw-<version>.dmg` (preferred) or `.zip` asset from [OpenClaw GitHub releases](https://github.com/openclaw/openclaw/releases), then install and launch **OpenClaw.app**. See the [macOS app page](/platforms/macos) for details, including what to do when the newest release ships no macOS asset.

Both apps can set up a local Gateway or connect to a remote one. Windows downloads of the
[Tauri desktop app](/platforms/windows#backup-tauri-desktop-app) are **paused**.

## Recommended: installer script

The fastest way to install. It detects your OS, installs Node if needed, installs OpenClaw, and launches onboarding.

<Tabs>
  <Tab title="macOS / Linux / WSL2">
    ```bash
    curl -fsSL https://openclaw.ai/install.sh | bash
    ```
  </Tab>
  <Tab title="Windows (PowerShell)">
    ```powershell
    iwr -useb https://openclaw.ai/install.ps1 | iex
    ```
  </Tab>
</Tabs>

To install without running onboarding:

<Tabs>
  <Tab title="macOS / Linux / WSL2">
    ```bash
    curl -fsSL https://openclaw.ai/install.sh | bash -s -- --no-onboard
    ```
  </Tab>
  <Tab title="Windows (PowerShell)">
    ```powershell
    & ([scriptblock]::Create((iwr -useb https://openclaw.ai/install.ps1))) -NoOnboard
    ```
  </Tab>
</Tabs>

For all flags and automation options, see [Installer scripts](/install/installer).

## Alternative install methods

### Local prefix installer (`install-cli.sh`)

Use this when you want OpenClaw and Node kept under a local prefix such as
`~/.openclaw`, without depending on a system-wide Node install:

```bash
curl -fsSL https://openclaw.ai/install-cli.sh | bash
```

See [install-cli.sh](/install/installer#install-clish).

Already installed? Switch between package and git installs with
`openclaw update --channel dev` and `openclaw update --channel stable`. See
[Updating](/install/updating#switch-between-npm-and-git-installs).

### npm, pnpm, or bun

If you already manage Node yourself:

<Tabs>
  <Tab title="npm">
    On npm 12 or npm 11.16+:

    ```bash
    npm install -g openclaw@latest --allow-scripts=openclaw
    openclaw onboard --install-daemon
    ```

    On npm 11.15 and earlier, use the same command without
    `--allow-scripts=openclaw`.

    <Note>
    If npm says the scripts are `blocked because they are not covered by
    allowScripts`, add the option. `npm approve-scripts openclaw` does not work
    for a global install. A `min-release-age` setting in your npm config can hold
    back the newest version.
    </Note>

  </Tab>
  <Tab title="pnpm">
    ```bash
    pnpm add -g --allow-build=openclaw openclaw@latest
    openclaw onboard --install-daemon
    ```

    `--allow-build=openclaw` is required; `approve-builds -g` does not work for global installs.

    If pnpm reports that its global bin directory is not on `PATH`, run
    `pnpm setup`, open a new terminal, and retry.

    For about a day after a release, pnpm's default
    [`minimumReleaseAge`](https://pnpm.io/settings/dependency-resolution#minimumreleaseage)
    can make `openclaw@latest` install the previous release. Wait, or replace
    `latest` with the version you want. If you set `minimumReleaseAge` yourself,
    pnpm is strict by default and rejects an explicit version that is too new.

  </Tab>
  <Tab title="bun">
    ```bash
    bun add -g --trust openclaw@latest
    bun run --bun openclaw onboard --install-daemon --daemon-runtime bun
    ```

    Needs Bun 1.4.4 or newer. Plain `openclaw` still runs on Node; `bun run --bun`
    runs it on Bun, and `--daemon-runtime bun` runs the Gateway on Bun. See
    [Bun](/install/bun).

  </Tab>
</Tabs>

### From source

For contributors or anyone who wants to run from a local checkout:

```bash
git clone --single-branch --filter=blob:none https://github.com/openclaw/openclaw.git
cd openclaw
corepack enable
pnpm install && pnpm build && pnpm ui:build
pnpm add --global "openclaw@link:$PWD"
openclaw onboard --install-daemon
```

The `link:` install makes `openclaw` run from this checkout. If pnpm reports that its global bin directory is not on `PATH`, run `pnpm setup`, reopen your shell, and retry.

On a server that only runs OpenClaw, use the faster `pnpm build:runtime` instead of
`pnpm build`.

If you do not have Corepack, install the pnpm version from `package.json`:

```bash
pnpm_spec=$(node -p "require('./package.json').packageManager.split('+')[0]")
npm install -g "$pnpm_spec" --allow-scripts="$pnpm_spec"
```

Or skip the global install and use `pnpm openclaw ...` from inside the repo. See [Setup](/start/setup) for full development workflows.

### Standalone builds

To run OpenClaw without a separate Node or Bun, build an executable from source. See
[Standalone builds](/install/standalone).

### Install from the GitHub main checkout

```bash
curl -fsSL --proto '=https' --tlsv1.2 https://openclaw.ai/install.sh | bash -s -- --install-method git --version main
```

### Containers and package managers

<CardGroup cols={2}>
  <Card title="Ansible" href="/install/ansible" icon="server">
    Automated fleet provisioning.
  </Card>
  <Card title="Bun" href="/install/bun" icon="zap">
    Optional dependency installer and package-script runner.
  </Card>
  <Card title="Docker" href="/install/docker" icon="container">
    Containerized or headless deployments.
  </Card>
  <Card title="Nix" href="/install/nix" icon="snowflake">
    Declarative install via Nix flake.
  </Card>
  <Card title="Podman" href="/install/podman" icon="container">
    Rootless container alternative to Docker.
  </Card>
</CardGroup>

## Verify the install

```bash
openclaw --version
```

If you skipped onboarding, run `openclaw onboard` first. Once the Gateway is
running, check your setup. Doctor may offer to repair your configuration.

```bash
openclaw doctor         # check for config issues
openclaw gateway status # verify the Gateway is running
```

To start the Gateway automatically, run `openclaw onboard --install-daemon` or
`openclaw gateway install`. This creates a LaunchAgent on macOS, a systemd user service on
Linux and WSL2, or a Scheduled Task on Windows. If Windows denies the task, OpenClaw uses a
login item in the Startup folder.

## Next: run onboarding and connect a channel

<CardGroup cols={2}>
  <Card title="Getting started" href="/start/getting-started" icon="rocket">
    Run onboarding, install the Gateway service, and open the dashboard.
  </Card>
  <Card title="Connect a channel" href="/channels" icon="message-square">
    Message your agent from Telegram, Discord, Slack, WhatsApp, and more.
  </Card>
</CardGroup>

## Hosting and deployment

Deploy OpenClaw on a cloud server or VPS. See [Linux server](/vps) for the full
list of providers, deploy declaratively on
[Render](/install/render), or try the experimental [Cloudflare Containers](/install/cloudflare)
template.

<CardGroup cols={3}>
  <Card title="Cloudflare" href="/install/cloudflare">
    Experimental Worker + Container deployment.
  </Card>
  <Card title="Docker VM" href="/install/docker-vm-runtime">
    Shared Docker steps.
  </Card>
  <Card title="Kubernetes" href="/install/kubernetes">
    K8s deployment.
  </Card>
  <Card title="macOS VM" href="/install/macos-vm">
    Isolated local or hosted macOS deployment.
  </Card>
  <Card title="Upstash Box" href="/install/upstash">
    Managed Linux host with SSH-tunneled access.
  </Card>
  <Card title="VPS" href="/vps">
    Pick a provider.
  </Card>
</CardGroup>

## Back up, update, migrate, or uninstall

<CardGroup cols={3}>
  <Card title="Backups" href="/install/backups" icon="archive">
    Create, verify, and restore state archives.
  </Card>
  <Card title="Updating" href="/install/updating" icon="refresh-cw">
    Keep OpenClaw up to date.
  </Card>
  <Card title="Migrating" href="/install/migrating" icon="arrow-right">
    Move to a new machine.
  </Card>
  <Card title="Uninstall" href="/install/uninstall" icon="trash-2">
    Remove OpenClaw completely.
  </Card>
</CardGroup>

## Troubleshooting: `openclaw` not found

npm's global bin directory is probably not on your shell's `PATH`. See [Node.js troubleshooting](/install/node#troubleshooting) for the fix.

```bash
node -v           # Node installed?
npm prefix -g     # Where are global packages?
echo "$PATH"      # Is the global bin dir in PATH?
```
