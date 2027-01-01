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
<a id="select-a-messaging-channel" />
<a id="complete-installation" />

If Hostinger manages the app for you, open it under **Managed apps** or
**AI agents** in your Hostinger dashboard instead. Existing installations may
show the dashboard under **OpenClaw Overview** in hPanel. The steps below are for a VPS.

<a id="purchase-a-vps" />

## Prerequisites

In hPanel, check **Docker Manager** for an existing OpenClaw project before you
install another copy. For a new installation, you need SSH access and Debian or
Ubuntu with Git, [Docker Engine and the Compose plugin](https://docs.docker.com/engine/install/)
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

For an existing project with a verified HTTPS proxy, hPanel's **Docker Manager →
Docker projects → Open** link opens the dashboard. Verify the URL is the
expected HTTPS hostname before entering your token; without the proxy, this link
may point to plain HTTP. See [reverse proxy security](/gateway/security/network-exposure#reverse-proxy-configuration).

## Open the dashboard privately

For SSH-only access, you need SSH access to the VPS. For an existing deployment,
keep your current dashboard connection open until these steps confirm that the
tunnel reaches the right Gateway.

1. From your computer, start an [SSH tunnel](/gateway/remote#ssh-tunnel-cli-+-tools).
   Replace both occurrences of `18789` with the port mapped on the VPS and use
   your SSH username and hostname:

   ```bash
   ssh -o ExitOnForwardFailure=yes -N -L 127.0.0.1:18789:127.0.0.1:18789 user@vps.example.test
   ```

   If the local port is in use, choose a free port and use it in both the first
   port of the tunnel and the browser URL. By default, Docker accepts loopback
   browser origins on the published port. If your tunnel uses a different port,
   or `gateway.controlUi.allowedOrigins` is set, add the exact tunnel origin
   (for example, `http://127.0.0.1:28789`) to that list in the Gateway config.
   Preserve every other origin still needed: an explicit list replaces the
   defaults. See [Docker Control UI access](/install/docker#open-the-control-ui).
   If the Gateway uses trusted-proxy authentication, use its configured HTTPS
   proxy instead of bypassing it with a tunnel.

2. Leave SSH running. Open `http://127.0.0.1:18789/`, replacing `18789` with
   your chosen local port, [sign in and pair the browser](/web/control-ui#open-it), and
   confirm you see the VPS Gateway's agents and sessions. For a Docker Catalog
   deployment, find `OPENCLAW_GATEWAY_TOKEN` under **Docker Manager → Projects → Manage → Environment**.
   Never enter it on a plain HTTP page at the server's public address.
3. For SSH-only access, keep SSH allowed and block public access to the mapped
   port in the VPS firewall, or publish it only on `127.0.0.1`. Docker can
   [bypass ordinary UFW rules](/gateway/security/network-exposure#docker-port-publishing-with-ufw).
   Before disabling a public Traefik or other reverse proxy route for the dashboard,
   check whether it also carries inbound webhooks. If it does, first retain a
   narrowly scoped HTTPS route for each webhook you still use and verify delivery;
   do not disable the shared route until its required traffic has been moved.
   Then disable public access to the dashboard route.
4. Recheck the dashboard through the tunnel. From outside the VPS, confirm that
   neither the public IP and mapped port nor the public HTTPS hostname opens it.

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
