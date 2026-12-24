---
summary: "Run OpenClaw on PC Place, an always-on Linux VM with a desktop where you can watch its browser"
read_when:
  - You want an always-on Linux host for the Gateway
  - You want to watch OpenClaw's browser and take over for logins without keeping a computer at home
title: "PC Place"
---

[PC Place](https://pc.place) rents always-on Ubuntu VMs, each with a desktop you open in any web browser. OpenClaw's browser runs there as a normal Chrome window, so you can watch it work and take over the mouse and keyboard when a site asks for a login, a two-factor code, or a CAPTCHA.

## What you need

- A PC Place PC. 4 GB RAM runs the Gateway and Chrome; 8 GB RAM leaves room for busy pages and more tabs. PCs are billed by the minute up to a monthly cap, and a paused PC pays only for its disk. Current prices are on [pc.place](https://pc.place).
- A model provider API key (Anthropic, OpenAI, or OpenRouter), or any other provider you choose during onboarding.
- Optional: Telegram or WhatsApp, to talk to OpenClaw from your phone.

## Beginner quick path

<Steps>
  <Step title="Create a PC">
    On [pc.place](https://pc.place), pick a size and add a card. After about a minute the next page shows the PC's desktop link, SSH command, and password.
  </Step>
  <Step title="Install OpenClaw">
    On the PC's page, paste your model API key and press **Install OpenClaw**. It runs the official installer, sets the browser to open on the PC's desktop, and runs onboarding with `--install-daemon`, so the Gateway starts again after a reboot.
  </Step>
  <Step title="Connect a channel">
    Press **WhatsApp** and scan the QR code from **Linked devices** on your phone, or press **Telegram** and paste a bot token from @BotFather. Approve the pairing code OpenClaw sends on your first message.
  </Step>
  <Step title="Watch it work">
    Ask for something that needs a browser, then open the PC's desktop link to see OpenClaw's Chrome window.
  </Step>
</Steps>

## Manual installation

SSH in as the `pc` user with the command from the PC's page, then install and onboard:

```bash
curl -fsSL https://openclaw.ai/install.sh | bash
openclaw onboard --install-daemon
```

The Gateway runs as a user service with no display, so its browser is headless by default. To show the browser on the PC's desktop (display `:1`), give the service the display and turn off headless mode:

```bash
mkdir -p ~/.config/systemd/user/openclaw-gateway.service.d
printf '[Service]\nEnvironment=DISPLAY=:1\nEnvironment=XAUTHORITY=%s/.Xauthority\n' "$HOME" \
  > ~/.config/systemd/user/openclaw-gateway.service.d/desktop.conf
openclaw config set browser.headless false
openclaw config set browser.executablePath /usr/bin/google-chrome-stable
systemctl --user daemon-reload
systemctl --user restart openclaw-gateway
```

<Tip>
PC Place also publishes a script that does all of the above in one step: `curl -fsSL https://pc.place/openclaw.sh | bash`. Read it first at [pc.place/openclaw.sh](https://pc.place/openclaw.sh).
</Tip>

## Remote access

The Control UI stays on loopback. Open it from your own computer through an SSH tunnel, using the port from the PC's SSH command:

```bash
ssh -N -L 18789:127.0.0.1:18789 -p <port> pc@<your-pc>.on.pc.place
```

Then open `http://localhost:18789`. Keep the PC's password private, because it also opens the desktop.

## Pausing and updating

- Pausing a PC keeps its memory. When it resumes, the Gateway carries on where it was.
- Update OpenClaw with the **Update** button on the PC's page, or follow [Updating](/install/updating).

## Related

- [Linux server](/vps)
- [Remote gateway](/gateway/remote)
- [Install overview](/install)
