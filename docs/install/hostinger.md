---
summary: "Run OpenClaw with Docker on a self-managed Hostinger VPS"
read_when:
  - Installing OpenClaw on a Hostinger VPS
  - Managing an existing Gateway in hPanel
title: "Hostinger VPS"
---

Run OpenClaw in Docker on a Hostinger VPS you administer yourself.

<a id="option-a%3A-1-click-openclaw" />
<a id="option-a-1-click-openclaw" />
<a id="purchase-and-launch" />

If Hostinger manages the app for you, open it under **Managed apps** or
**AI agents** in your Hostinger dashboard instead. The steps below are for a VPS.

<a id="purchase-a-vps" />

## Prerequisites

You need SSH access to the VPS. In hPanel, check **Docker Manager** for an
existing OpenClaw project before you install another copy. For a new installation,
use Debian or Ubuntu with Git, [Docker Engine and the Compose plugin](https://docs.docker.com/engine/install/)
(Compose v2). Before starting the container, allow SSH in the VPS firewall and
block public access to the Gateway port.

<a id="option-b%3A-openclaw-on-vps" />
<a id="option-b-openclaw-on-vps" />
<a id="configure-openclaw" />
<a id="start-openclaw" />

## Run OpenClaw on the VPS

- **New installation:** Follow the [Docker VM guide](/install/docker-vm-runtime) to
  prepare persistent storage, run onboarding, and start the Gateway over SSH.
- **Existing hPanel deployment:** Open the project in **Docker Manager** to read
  logs, restart the container, and find the port mapped on the VPS.

## Open the dashboard privately

For SSH-only dashboard access:

1. Block public access to the mapped port in the VPS firewall or publish it only
   on `127.0.0.1`. Keep SSH allowed. Docker can [bypass ordinary UFW rules](/gateway/security/network-exposure#docker-port-publishing-with-ufw).
2. If Traefik or another reverse proxy serves the dashboard, disable its public
   route for OpenClaw. From outside the VPS, confirm that neither the public IP
   and mapped port nor the public HTTPS hostname opens the dashboard.
3. From your computer, use an [SSH tunnel](/gateway/remote#ssh-tunnel-cli-+-tools)
   to forward local port `18789` to the mapped port on the VPS.
4. Open `http://127.0.0.1:18789/` and [sign in](/web/control-ui#open-it).
   For a Docker Catalog deployment, find `OPENCLAW_GATEWAY_TOKEN` under
   **Docker Manager → Projects → Manage → Environment**. Never enter it on
   a plain HTTP page at the server's public address.

<a id="complete-installation" />
<a id="select-a-messaging-channel" />

## Verify your setup

For a new installation, run the [Docker VM checks](/install/docker-vm-runtime#verify-and-administer-the-gateway).
For an existing hPanel project, check that the container is running in **Docker Manager**.
Then [connect a channel](/channels) and send a test message. If you receive a pairing
code, [approve the request](/channels/pairing).

## Troubleshooting

- **Dashboard not loading:** Check that the container has started and the SSH tunnel forwards to the correct port.
- **Container keeps restarting:** Check the container logs for configuration errors, such as a missing Gateway token.
- **Telegram bot not responding:** If the bot sent a pairing code, run `openclaw pairing approve telegram <CODE>` in the container shell.

## Next steps

[Back up your data and Docker settings](/vps#backups-and-migration) before updating.
For a project deployed through hPanel, select **Update** in **Docker Manager**
to pull the latest image.
If you used the Docker VM guide, follow its [update steps](/install/docker-vm-runtime#update-openclaw).

## Related

- [Gateway configuration](/gateway/configuration)
- [Install overview](/install)
- [VPS hosting](/vps)
- [DigitalOcean](/install/digitalocean)
