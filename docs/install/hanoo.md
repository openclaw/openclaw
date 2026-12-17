---
summary: "Host OpenClaw on your own Ubuntu server with Hanoo"
read_when:
  - Setting up OpenClaw on your own VPS with a control panel
  - You want HTTPS without owning a domain
  - Using the Hanoo application catalogue
title: "Hanoo"
---

Run a persistent OpenClaw Gateway on an Ubuntu server you own, at any provider, with [Hanoo](https://hanoo.io). Hanoo is a server control panel: it installs OpenClaw from its application catalogue as a rootless Podman container, generates the gateway token, puts Caddy with HTTPS in front, and gives the Gateway a free `*.apps.hanoocloud.com` address.

## Prerequisites

- A clean **Ubuntu 24.04 or 26.04** server (amd64 or arm64) with a public IPv4 address, at any provider. Ubuntu 22.04 isn't supported for container apps.
- **2 GB of memory** minimum (the container is limited to 1.75 GB), 4 GB if other apps share the server, and about 5 GB of free disk.
- A Hanoo account ([signup](https://hanoo.io)). The Free plan covers one server.
- A model provider account or API key.
- About 10 minutes.

## Install

<Steps>
  <Step title="Connect the server">
    In Hanoo, open **Servers → Connect server**, copy the one-time install command and run it as root on the server. A small agent connects outward to Hanoo over mutual TLS; no inbound management port is opened. Review the reported server and choose **Approve and install**.
  </Step>

  <Step title="Create the OpenClaw application">
    Open **Applications → Add application**, choose the **Container image** stack, keep **Application catalogue** selected and pick **OpenClaw**. Choose the server, give the application a name (the free address is based on it) and press **Create application**.

    Hanoo then:

    - runs a reviewed OpenClaw image pinned by digest;
    - generates a random gateway token, delivered only to your server;
    - sets the Gateway's public origin to the application's HTTPS address and trusts only the local reverse proxy;
    - publishes port `18789` on the server's loopback address only, with Caddy serving it over HTTPS;
    - waits for `/readyz` before reporting the install done.

  </Step>

  <Step title="Open the Control UI">
    Open the address shown on the application page, for example `https://assistant.apps.hanoocloud.com`. You can add your own domain later from the application's **Domains** tab.
  </Step>

  <Step title="Pair your browser">
    In the Control UI, choose **Pair with a code instead**. In Hanoo, open the application's **Software** section, choose **Pair a browser** and enter the code. Hanoo approves it inside the container, so you don't need a shell.

    <Note>
    A paired browser gets administrator access to the Gateway. Pair only a browser that's in front of you.
    </Note>

  </Step>

  <Step title="Connect a model">
    Add your provider in OpenClaw. For **Sign in with ChatGPT**, the OAuth callback lands on a `localhost` page that won't load from a remote server: copy the whole address from the browser's address bar and paste it into **Finish a sign-in** in the application's **Software** section within a few minutes.
  </Step>

</Steps>

## Verify your setup

Open the Control UI from the paired browser and send a message. The application page in Hanoo shows the container's status and logs.

## Updates and backups

- **Updates** are offered in the application's **Software** section when a newer reviewed version reaches the catalogue. Hanoo copies the data volume first, starts the new version and checks that it answers; if it doesn't, it restores the previous version together with the copied data.
- **Backups** on paid Hanoo plans copy the whole data volume (state, workspace and configuration) to your own S3-compatible bucket, encrypted. On the Free plan, back up the volume yourself; see [Backups](/install/backups).

## Troubleshooting

**Pairing waits or fails right after install** -- OpenClaw can take a few minutes to accept pairing on a small server. Wait for the application to report ready, then try again.

**Install refused** -- The server runs Ubuntu 22.04 or has too little memory or disk. Use Ubuntu 24.04 or 26.04 with at least 2 GB of memory.

**Telegram bot not responding** -- With DM pairing required, an unknown sender gets a short pairing code, not a reply. Approve it from the Control UI chat. See [Pairing](/channels/pairing).

## Next steps

- [Channels](/channels) -- connect Telegram, WhatsApp, Discord, and more
- [Gateway configuration](/gateway/configuration) -- all config options
- [Security](/gateway/security) -- the Gateway's security model

## Related

- [Install overview](/install)
- [VPS hosting](/vps)
- [Podman](/install/podman)
