---
summary: "Run the OpenClaw Gateway on ChromeOS inside a Crostini Linux container"
read_when:
  - Installing OpenClaw on a Chromebook or ChromeOS device
  - Debugging missing provider keys or a Gateway that is gone after a reboot
title: "ChromeOS"
---

ChromeOS runs Linux software in **Crostini**, a Debian container that Google calls
the "Linux development environment". The Gateway runs there like any other Linux
install, so the [Linux guide](/platforms/linux) applies in full. This page covers
what is different on ChromeOS.

## Enable the Linux container

Turn on Crostini before installing anything:

1. Open ChromeOS **Settings**.
2. Go to **About ChromeOS** then **Developers**.
3. Next to **Linux development environment**, select **Set up** and follow the
   prompts. ChromeOS downloads the Debian container and opens a **Terminal**.

Run every command below inside that Terminal.

## Quick path

1. Install via the installer script (it installs a supported Node for you):

   ```bash
   curl -fsSL https://openclaw.ai/install.sh | bash
   ```

2. Onboard and install the service:

   ```bash
   openclaw onboard --install-daemon
   ```

3. Confirm the Gateway is running:

   ```bash
   openclaw gateway status
   ```

## Prefer the native install over Docker

On a personal Chromebook, install natively rather than with [Docker](/install/docker).
In Docker, a CLI login such as Claude Code is lost on rebuild unless its container
home is persisted.

Instead of the installer script, you can use npm:

```bash
npm i -g openclaw@latest --allow-scripts=openclaw
```

On npm 11.15 and earlier, omit `--allow-scripts=openclaw`.

## Node version

The installer script installs a supported Node version if yours is missing or too old.
If you use npm instead, check `node -v` first and upgrade to a
[supported version](/install/node). Node 26 is recommended.

## Provider keys and environment variables

The Gateway runs as a systemd user service, so it does not see an `export VAR=...` from
your Terminal.

Put provider keys in `~/.openclaw/.env` instead, one per line:

```bash
DEEPSEEK_API_KEY=your-key-here
```

Then restart so the service picks them up:

```bash
openclaw gateway restart
```

See [Environment variables](/help/environment) for the full precedence and
source rules.

## Crostini is not always on

After a ChromeOS reboot, open **Terminal** once to start the Linux environment. Then
check the service:

```bash
openclaw gateway status
```

## Related

- [Linux guide](/platforms/linux)
- [Install overview](/install)
- [Node install guidance](/install/node)
- [Gateway runbook](/gateway)
- [Gateway configuration](/gateway/configuration)
- [Google: Set up Linux on your Chromebook](https://support.google.com/chromebook/answer/9145439)
