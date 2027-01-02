---
summary: "Install the Gateway on a Linux server or cloud VPS, connect privately, and keep your data across restarts"
read_when:
  - You want to run the Gateway on a Linux server or cloud VPS
  - You need a quick map of hosting guides
  - You want generic Linux server tuning for OpenClaw
title: "Linux server"
sidebarTitle: "Linux Server"
---

<a id="install-openclaw" />

Run the Gateway on a Linux server that stays online when your laptop sleeps.
If you already have a server, [secure admin access](#harden-admin-access-first),
then choose how to install OpenClaw:

- **Linux with systemd:** Follow the [CLI and SSH setup](/platforms/linux#cli-and-ssh-alternative) to install the Gateway as a service and open the dashboard through an SSH tunnel.
- **Docker:** Follow the [Docker VM guide](/install/docker-vm-runtime) to put state and the workspace on persistent storage before you start the container.
- **Host without a service manager:** Run the [installer](/install#recommended-installer-script) with `--no-onboard`, then run `openclaw onboard --skip-daemon`. Set the host's startup command to `openclaw gateway run`. Check whether the host stops when idle and what survives a restart or redeploy.

<a id="start-the-gateway" />

After a restart, run `openclaw gateway health` for a CLI install or follow the
[Docker health checks](/install/docker-vm-runtime#verify-and-administer-the-gateway).
For a read-only report, run [`openclaw doctor --json`](/cli/doctor/running#postures)
where OpenClaw is installed. Check `ok` and `findings`, not just the exit code.

<a id="existing-server-links" />

## Existing deployments

If you followed an older hosting guide, use your host's instructions to manage the
server or template. Maintenance handoffs are available for existing
[Daytona](/install/daytona), [exe.dev](/install/exe-dev),
[Northflank](/install/northflank), [Railway](/install/railway), and
[Upstash Box](/install/upstash) deployments.

For OpenClaw tasks, start here:

- [Install OpenClaw](#install-openclaw) or [set up persistent Docker storage](/install/docker-vm-runtime#prepare-persistent-host-state).
- [Check the Gateway](#start-the-gateway) and [connect over SSH](/gateway/remote#ssh-tunnel-cli-+-tools).
- [Sign in and pair a browser](/web/control-ui#open-it) or [configure a reverse proxy](#enable-public-networking).
- [Back up or restore your data](#backups-and-migration), [update OpenClaw](#updating), or [move to a new host](/install/migrating#move-openclaw-to-a-new-machine).
- [Connect a channel](/channels) or [apply configuration changes over SSH](/cli/config#config-patch).

## Pick a provider

<CardGroup cols={2}>
  <Card title="Azure" href="/install/azure">Linux VM</Card>
  <Card title="Boat" href="/install/boat">Ubuntu sandbox with private SSH forwarding</Card>
  <Card title="DigitalOcean" href="/install/digitalocean">Simple paid VPS</Card>
  <Card title="Fly.io" href="/install/fly">Fly Machines</Card>
  <Card title="GCP" href="/install/gcp">Compute Engine</Card>
  <Card title="Hanoo" href="/install/hanoo">Control panel for your own Ubuntu server</Card>
  <Card title="Hetzner" href="/install/hetzner">Docker on Hetzner VPS</Card>
  <Card title="Hostinger" href="/install/hostinger">Self-managed VPS with Docker</Card>
  <Card title="Oracle Cloud" href="/install/oracle">Always Free ARM tier</Card>
  <Card title="Raspberry Pi" href="/install/raspberry-pi">ARM self-hosted</Card>
  <Card title="Render" href="/install/render">Managed web service</Card>
</CardGroup>

**AWS (EC2 / Lightsail / free tier)** also works well; see this
[community video walkthrough](https://x.com/techfrenAJ/status/2014934471095812547).

## How cloud setups work

- The **Gateway runs on the VPS** and owns state + workspace.
- You connect from your laptop or phone via the **Control UI** or **Tailscale/SSH**.
- Keep state and the workspace on persistent storage so they survive a redeploy.
- Secure default: keep the Gateway on loopback and access it via SSH tunnel or Tailscale Serve.
  If you bind to `lan` or `tailnet`, the Gateway requires a shared secret
  (`gateway.auth.token` or `gateway.auth.password`) unless auth is delegated to a
  trusted proxy.

<a id="enable-public-networking" />

If you use an HTTPS proxy, [configure trusted proxies](/gateway/security/network-exposure#reverse-proxy-configuration)
and allow the exact [browser origin](/gateway/security/network-exposure#hsts-and-origin-notes).
If a preview URL changes, update the allowed origin before reconnecting.

<a id="backups-and-migration" />

Schedule regular [off-host backups](/install/backups) of your state and workspace,
and verify that you can restore them. Persistent storage alone does not protect
against loss of the host or its disk. For PostgreSQL archives, follow the
[isolated restore drill](/gateway/postgresql#run-an-isolated-restore-drill).
Select a staging database before running the restore. A fresh directory isolates
files, not database writes. Inspect the restored configuration without starting
the Gateway: it can still point to production.

Before replacing a server or container, [back up OpenClaw](/install/backups#full-archives).
For Docker, also save your Compose files, the project's `.env`, and the
[separately mounted recovery key](/install/docker-vm-runtime#what-persists-where).
Encrypt the backups and keep a copy off the host. Follow the [restore steps](/install/backups#restore-a-full-archive)
before switching to the new server.

<a id="updating" />

For updates, follow the instructions for [CLI installs](/install/updating) or
[Docker deployments](/install/docker-vm-runtime#update-openclaw).

<a id="remote-access" />

[Connect privately](/gateway/remote), then [sign in and pair your browser](/web/control-ui#open-it).

## Harden admin access first

Before you install OpenClaw on a public VPS, decide how you want to administer
the box itself.

- For Tailnet-only admin access: install Tailscale first, join the VPS to your
  tailnet, verify a second SSH session over the Tailscale IP or MagicDNS name,
  then restrict public SSH.
- Without Tailscale: apply the equivalent hardening for your SSH path before
  exposing more services.
- This is separate from Gateway access. You can still keep OpenClaw bound to
  loopback and use an SSH tunnel or Tailscale Serve for the dashboard.

Tailscale-specific Gateway options live in [Tailscale](/gateway/tailscale).

## Shared company agent on a VPS

Running a single agent for a team is a valid setup when every user is in the
same trust boundary and the agent is business-only.

- Keep it on a dedicated runtime (VPS/VM/container + dedicated OS user/accounts).
- Do not sign that runtime into personal Apple/Google accounts or personal browser/password-manager profiles.
- If users are adversarial to each other, split by gateway/host/OS user.

Security model details: [Security](/gateway/security).

## Using nodes with a VPS

You can keep the Gateway in the cloud and pair **nodes** on your local devices
(Mac/iOS/Android/headless). Nodes provide local screen/camera and `system.run`
capabilities while the Gateway stays in the cloud. A paired Mac can also present
hosted widgets in its native panel.

Docs: [Nodes](/nodes), [Nodes CLI](/cli/nodes).

## Startup tuning for small VMs and ARM hosts

If packaged CLI commands feel slow on low-power VMs (or ARM hosts), use Node's
module compile cache for individual commands, not the Gateway service:

```bash
mkdir -p /var/tmp/openclaw-compile-cache
NODE_COMPILE_CACHE=/var/tmp/openclaw-compile-cache openclaw status
```

- The first run fills the cache; later runs start faster.
- Do not set `OPENCLAW_NO_RESPAWN` or `NODE_COMPILE_CACHE` for the Gateway service, because they can block updates. If you did, follow the [update recovery steps](/install/updating#startup-tuning-blocks-updates). See also the [Gateway cache policy](/gateway#module-compile-cache).
- For Raspberry Pi specifics, see [Raspberry Pi](/install/raspberry-pi).

### systemd tuning checklist (optional)

Use SSD-backed disks for the state directory. On a slow host, give the service
more time to start:

```bash
systemctl --user edit openclaw-gateway.service
```

```ini
[Service]
TimeoutStartSec=90
```

If you installed a system unit instead, use
`sudo systemctl edit openclaw-gateway.service`. The managed unit already restarts
the Gateway after a failure; see the [Gateway runbook](/gateway).

For Linux OOM behavior, child process victim selection, and `exit 137`
diagnostics, see [Linux memory pressure and OOM kills](/platforms/linux#memory-pressure-and-oom-kills).

## Related

- [Install overview](/install)
- [DigitalOcean](/install/digitalocean)
- [Fly.io](/install/fly)
- [Hetzner](/install/hetzner)
- [Ansible](/install/ansible) — automated deployment to remote Debian/Ubuntu servers with Tailscale VPN and firewall isolation
- [Kubernetes](/install/kubernetes) — a minimal Kustomize starting point when you run the Gateway on a cluster instead of a single VPS
- [macOS VMs](/install/macos-vm) — a sandboxed macOS VM when you need macOS itself (iMessage) rather than a Linux host
