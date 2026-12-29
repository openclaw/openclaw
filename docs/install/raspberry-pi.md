---
summary: "Host OpenClaw on a Raspberry Pi for always-on self-hosting"
read_when:
  - Setting up OpenClaw on a Raspberry Pi
  - Running OpenClaw on ARM devices
  - Building a cheap always-on personal AI
title: "Raspberry Pi"
---

Run an always-on OpenClaw Gateway on a Raspberry Pi. Models run in the cloud, so even a modest Pi works. Hardware typically costs **$35-80 one-time**.

## Hardware compatibility

| Pi model    | RAM    | Works? | Notes                               |
| ----------- | ------ | ------ | ----------------------------------- |
| Pi 5        | 4/8 GB | Best   | Fastest, recommended.               |
| Pi 4        | 4 GB   | Good   | Sweet spot for most users.          |
| Pi 4        | 2 GB   | OK     | Add swap.                           |
| Pi 4        | 1 GB   | Tight  | Possible with swap, minimal config. |
| Pi 3B+      | 1 GB   | Slow   | Works but sluggish.                 |
| Pi Zero 2 W | 512 MB | No     | Not recommended.                    |

**Minimum:** 1 GB RAM, 1 core, 500 MB free disk, 64-bit OS.
**Recommended:** 2 GB+ RAM, 16 GB+ SD card (or USB SSD), Ethernet.

## Prerequisites

- Raspberry Pi and storage from the list above
- Official Pi power supply
- Network connection (Ethernet or WiFi)
- About 30 minutes

## Setup

<Steps>
  <Step title="Flash the OS">
    Use **Raspberry Pi OS Lite (64-bit)** -- no desktop needed for a headless server.

    1. Download [Raspberry Pi Imager](https://www.raspberrypi.com/software/).
    2. Choose OS: **Raspberry Pi OS Lite (64-bit)**.
    3. In the settings dialog, pre-configure:
       - Hostname: `gateway-host`
       - Enable SSH
       - Set username and password
       - Configure WiFi (if not using Ethernet)
    4. Flash to your SD card or USB drive, insert it, and boot the Pi.

  </Step>

  <Step title="Connect via SSH">
    ```bash
    ssh user@gateway-host
    ```
  </Step>

  <Step title="Update the system">
    ```bash
    sudo apt update && sudo apt upgrade -y
    sudo apt install -y git curl build-essential

    # Set your timezone (important for cron and reminders).
    # Replace America/Chicago with your own IANA zone (`timedatectl list-timezones`).
    sudo timedatectl set-timezone America/Chicago
    ```

  </Step>

  <Step title="Install Node.js 24 LTS">
    ```bash
    curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
    sudo apt install -y nodejs
    node --version
    ```
  </Step>

  <Step title="Add swap (important for 2 GB or less)">
    ```bash
    sudo fallocate -l 2G /swapfile
    sudo chmod 600 /swapfile
    sudo mkswap /swapfile
    sudo swapon /swapfile
    echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab

    # Reduce swappiness for low-RAM devices
    echo 'vm.swappiness=10' | sudo tee -a /etc/sysctl.conf
    sudo sysctl -p
    ```

  </Step>

  <Step title="Install OpenClaw">
    ```bash
    curl -fsSL https://openclaw.ai/install.sh | bash -s -- --no-onboard
    ```

    If the next command fails with `openclaw: command not found`, run the `export PATH` line the installer printed or reconnect over SSH, then try again. If the error persists, see [Node.js troubleshooting](/install/node#troubleshooting).

  </Step>

  <Step title="Run onboarding">
    ```bash
    openclaw onboard --install-daemon
    ```

    Follow the wizard. API keys are recommended over OAuth for headless devices. Telegram is the easiest channel to start with.

  </Step>

  <Step title="Verify">
    ```bash
    openclaw status
    systemctl --user status openclaw-gateway.service
    journalctl --user -u openclaw-gateway.service -f
    ```
  </Step>

  <Step title="Access the Control UI">
    Keep the Gateway bound to loopback. On your computer, start an [SSH tunnel](/gateway/remote)
    and leave it running:

    ```bash
    ssh -N -L 127.0.0.1:18789:127.0.0.1:18789 user@gateway-host
    ```

    In a second terminal on your computer, get a one-time pairing link from the Pi:

    ```bash
    ssh user@gateway-host 'openclaw dashboard --json --browser-only'
    ```

    Open the full `browserUrl` from the JSON output in your local browser within ten minutes.
    The tunnel provides network access, but the plain dashboard URL does not pair a new browser.
    Treat the pairing link and JSON output as credentials: do not share them in logs or support requests.

    See [Dashboard](/web/dashboard) for pairing details and [Tailscale integration](/gateway/tailscale)
    for always-on remote access.

  </Step>
</Steps>

## Performance tips

**Use a USB SSD** -- SD cards are slow and wear out. Use a USB SSD for `OPENCLAW_STATE_DIR` if you keep the OS on SD. See the [Pi USB boot guide](https://www.raspberrypi.com/documentation/computers/raspberry-pi.html#usb-mass-storage-boot).

**Speed up CLI commands** -- Set a compile cache for the command, not for the Gateway service:

```bash
mkdir -p /var/tmp/openclaw-compile-cache
NODE_COMPILE_CACHE=/var/tmp/openclaw-compile-cache openclaw status
```

Use `/var/tmp`, because some distros clear `/tmp` on boot.

**Reduce memory usage** -- For headless setups, free GPU memory and disable unused services:

```bash
echo 'gpu_mem=16' | sudo tee -a /boot/config.txt
sudo systemctl disable bluetooth
```

**Allow a slower start** -- If the Gateway times out while starting, raise the limit in a systemd drop-in:

```bash
systemctl --user edit openclaw-gateway.service
```

```ini
[Service]
TimeoutStartSec=90
```

Then `systemctl --user daemon-reload && systemctl --user restart openclaw-gateway.service`. On a headless Pi, enable lingering once so the service survives logout: `sudo loginctl enable-linger "$(whoami)"`.

Keep `OPENCLAW_NO_RESPAWN` and `NODE_COMPILE_CACHE` out of the Gateway service
environment and shell startup files. They can make updates fail; see
[the recovery steps](/install/updating#startup-tuning-blocks-updates).

## Recommended model setup

Use cloud-hosted models. Even small local models are too slow on a Pi:

```json
{
  "agents": {
    "defaults": {
      "model": {
        "primary": "anthropic/claude-sonnet-4-6",
        "fallbacks": ["openai/gpt-5.4-mini"]
      }
    }
  }
}
```

## ARM binary notes

Most OpenClaw features work on ARM64. Optional CLI tools shipped by skills sometimes lack ARM builds. Check the architecture with `uname -m` (should show `aarch64`), then look for a `linux-arm64` / `aarch64` release before building from source.

## Persistence and backups

OpenClaw state lives under:

- `~/.openclaw/` -- `openclaw.json`, shared and per-agent SQLite auth stores, channel/provider state, sessions.
- `~/.openclaw/workspace/` -- agent workspace (SOUL.md, memory, artifacts).

These survive reboots. Create a backup archive with:

```bash
openclaw backup create
openclaw backup restore <archive.tar.gz> --target <fresh-directory>
```

Restore extracts into a fresh staging directory and does not activate it. Follow
[Restore a full archive](/install/backups#restore-a-full-archive) for the remaining
steps, rollback warnings, and symbolic-link checks.

## Troubleshooting

**Out of memory** -- Verify swap is active with `free -h`. Disable unused services (`sudo systemctl disable cups bluetooth avahi-daemon`). Use API-based models only.

**Slow performance** -- Use a USB SSD instead of an SD card. Check for CPU throttling with `vcgencmd get_throttled` (should return `0x0`).

**Service will not start** -- Check logs with `journalctl --user -u openclaw-gateway.service --no-pager -n 100` and run `openclaw doctor --non-interactive`. If this is a headless Pi, also verify lingering is enabled: `sudo loginctl enable-linger "$(whoami)"`.

**ARM binary issues** -- If a skill fails with "exec format error", check whether the binary has an ARM64 build.

**WiFi drops** -- Disable WiFi power management: `sudo iwconfig wlan0 power off`.

## Next steps

- [Channels](/channels) -- connect Telegram, WhatsApp, Discord, and more
- [Gateway configuration](/gateway/configuration) -- all config options
- [Updating](/install/updating) -- keep OpenClaw up to date

## Related

- [Install overview](/install)
- [Linux server](/vps)
- [Platforms](/platforms)
