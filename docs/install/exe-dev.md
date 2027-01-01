---
summary: "Reconnect to and maintain an existing exe.dev Gateway"
title: "Maintain an existing exe.dev deployment"
hidden: true
---

<a id="what-you-need" /><a id="beginner-quick-path" />
<a id="automated-install-with-shelley" /><a id="manual-installation" />
<a id="create-the-vm" /><a id="install-prerequisites-on-the-vm" /><a id="install-openclaw" />

This page is for an existing OpenClaw deployment on exe.dev. For a new
self-managed installation, see [Linux server](/vps).

<a id="access-openclaw-and-approve-devices" />

## Remote access

Connect to the existing VM with `ssh <vm-name>.exe.xyz`. The original guide
used `https://<vm-name>.exe.xyz/` for the dashboard; sign in with your Gateway
credential and [approve the browser device](/web/control-ui#open-it) if needed.
The host's HTTPS proxy can also ask visitors to sign in. Keep the credential
private.

<a id="configure-nginx-to-proxy-to-port-8000" />
<a id="trust-nginx-and-allow-the-public-browser-origin" />

If you maintain the original proxy setup, exe.dev forwarded port `8000` to
HTTPS and nginx forwarded to the loopback Gateway. Check the existing nginx
configuration before changing it. Use the exact public browser origin and
[trust only proxies you control](/gateway/security/network-exposure#reverse-proxy-configuration).

## Remote channel setup

[Configure channels](/channels) from the dashboard or use [config patch](/cli/config#config-patch)
over SSH. Keep credentials on the VM; see [secrets management](/gateway/secrets).

## Updating

[Back up OpenClaw](/install/backups#full-archives) before updating or replacing
the VM. Follow the [update instructions](/install/updating) for your install.

## Related

- [Remote access](/gateway/remote)
- [Move OpenClaw to another host](/install/migrating#move-openclaw-to-a-new-machine)
