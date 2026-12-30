---
summary: "Automated, hardened OpenClaw host installation with Ansible, firewall isolation, and optional Tailscale VPN"
read_when:
  - You want automated server deployment with security hardening
  - You need firewall-isolated setup with VPN access
  - You're deploying to remote Debian/Ubuntu servers
title: "Ansible"
---

Deploy OpenClaw to Debian or Ubuntu servers with **[openclaw-ansible](https://github.com/openclaw/openclaw-ansible)**. That repo is the source of truth; this page is an overview.

## Prerequisites

| Requirement | Details                                                   |
| ----------- | --------------------------------------------------------- |
| OS          | Debian 11+ or Ubuntu 20.04+                               |
| Access      | Root or sudo privileges                                   |
| Network     | Internet connection for package installation              |
| Ansible     | 2.14+ (installed automatically by the quick-start script) |

## Quick start

```bash
curl -fsSL https://raw.githubusercontent.com/openclaw/openclaw-ansible/main/install.sh | bash
```

## What gets installed

<a id="what-you-get" />

1. Tailscale (mesh VPN), only when `tailscale_enabled=true`
2. UFW firewall (SSH only, plus Tailscale when enabled), fail2ban for SSH, and unattended security upgrades
3. Docker CE + Compose V2 (default agent sandbox backend)
4. Node.js from NodeSource (major version set by `nodejs_version`) and pnpm. OpenClaw accepts Node 24.16.0+ on 24.x or 26.1.0+; 24.24.0+/26.15.1+ is strongly recommended for security. Check `node --version` after the install.
5. OpenClaw, installed host-based with pnpm as the `openclaw` user, not containerized

The playbook does not create `openclaw.json` or a Gateway service. Onboarding does both. The Gateway runs on the host as the `openclaw` user's systemd **user** service, `openclaw-gateway.service`.

<Note>
Docker is only for agent sandboxes, which are optional. The `openclaw` user is not in
the `docker` group, because that group is equivalent to root. Giving the Gateway Docker
access is your decision. See [Sandboxing](/gateway/sandboxing) for other backends.
</Note>

## Post-install setup

<Steps>
  <Step title="Switch to the openclaw user">
    ```bash
    sudo -i -u openclaw
    ```
  </Step>
  <Step title="Run onboarding and install the Gateway service">
    ```bash
    openclaw onboard --install-daemon
    ```
  </Step>
  <Step title="Connect messaging channels">
    Use your channel's guide to prepare before the command below and to finish setup after it: [Discord](/channels/discord/setup), [Signal](/channels/signal), [Telegram](/channels/telegram/setup), or [WhatsApp](/channels/whatsapp). If the guide tells you to run `openclaw gateway`, skip that command: onboarding already installed the Gateway as a service.

    For Discord, Signal, or Telegram, run guided setup with the lowercase channel name:
    ```bash
    openclaw channels add --channel <name>
    ```

    For WhatsApp, log in with a QR code:
    ```bash
    openclaw channels login --channel whatsapp
    ```

  </Step>
  <Step title="Verify the installation">
    ```bash
    openclaw gateway status
    openclaw security audit
    ```
  </Step>
  <Step title="Connect to Tailscale (optional)">
    If you installed with `tailscale_enabled=true`, join your VPN mesh for secure remote access.
  </Step>
</Steps>

### Quick commands

Run these as the `openclaw` user (`sudo -i -u openclaw`):

```bash
# Check service status
openclaw gateway status
systemctl --user status openclaw-gateway.service

# View live logs
openclaw logs --follow

# Restart gateway
openclaw gateway restart

# Set up a channel, such as Discord, Signal, or Telegram
openclaw channels add --channel <name>

# Log in to a channel that supports it, such as WhatsApp
openclaw channels login --channel <name>
```

If `openclaw gateway restart` prints a `sudo systemctl restart <unit>` command, run that command.

## Security architecture

The setup has four layers:

1. Firewall (UFW): only SSH (22) exposed publicly, plus Tailscale (41641/udp) when enabled
2. Loopback Gateway: the installer does not change OpenClaw's default loopback bind; reach it through an SSH tunnel or [Tailscale Serve](/gateway/tailscale)
3. Docker isolation: `DOCKER-USER` iptables chain prevents external port exposure
4. Unprivileged user: the Gateway runs as `openclaw` with scoped sudo and without membership in the root-equivalent `docker` group

The installer does not harden the Gateway's systemd unit. Inspect it as the `openclaw` user with `systemctl --user show openclaw-gateway.service -p NoNewPrivileges -p PrivateTmp -p ProtectSystem`.

Check which ports are publicly reachable:

```bash
nmap -p- YOUR_SERVER_IP
```

Only port 22 (SSH) should be open.

## Manual installation

<Steps>
  <Step title="Install prerequisites">
    ```bash
    sudo apt update && sudo apt install -y ansible git
    ```
  </Step>
  <Step title="Clone the repository">
    ```bash
    git clone https://github.com/openclaw/openclaw-ansible.git
    cd openclaw-ansible
    ```
  </Step>
  <Step title="Install Ansible collections">
    ```bash
    ansible-galaxy collection install -r requirements.yml
    ```
  </Step>
  <Step title="Run the playbook">
    ```bash
    ./run-playbook.sh
    ```

    Or run the playbook directly, then continue with [Post-install setup](#post-install-setup):
    ```bash
    ansible-playbook playbook.yml --ask-become-pass
    ```

  </Step>
</Steps>

## Updating

The Ansible installer sets up OpenClaw for manual updates; see [Updating](/install/updating) for the standard flow.

To re-run the playbook (for example, after configuration changes):

```bash
cd openclaw-ansible
./run-playbook.sh
```

You can run this multiple times without duplicating its effects.

## Troubleshooting

<AccordionGroup>
  <Accordion title="Firewall blocks my connection">
    - SSH (port 22) is always allowed. The Gateway listens on loopback; use an SSH tunnel or [Tailscale Serve](/gateway/tailscale).

  </Accordion>
  <Accordion title="Service will not start">
    Run these as the `openclaw` user (`sudo -i -u openclaw`):
    ```bash
    # Check service state and logs
    openclaw gateway status
    systemctl --user status openclaw-gateway.service
    openclaw logs

    # Verify permissions
    ls -la ~/.openclaw ~/.config/systemd/user

    # Test manual start
    openclaw gateway run
    ```

  </Accordion>
  <Accordion title="Docker sandbox issues">
    Run these from your administrator account, not as `openclaw`: the
    `openclaw` user has neither Docker access nor general sudo rights.
    ```bash
    # Verify Docker is running
    sudo systemctl status docker

    # Check sandbox image
    sudo docker images | grep openclaw-sandbox
    ```

    If the image is missing, build it from a source checkout that your administrator account owns, not from a checkout the `openclaw` user can write to. See [Images and setup](/gateway/sandboxing/images-and-setup).

  </Accordion>
  <Accordion title="Channel login fails">
    Make sure you are running as the `openclaw` user:
    ```bash
    sudo -i -u openclaw
    openclaw channels login --channel <name>
    ```

    If the error says the channel `does not support login`, as with Discord, Signal, and Telegram, run `openclaw channels add --channel <name>` instead.

  </Accordion>
</AccordionGroup>

## Advanced configuration

For detailed security architecture and troubleshooting, see the openclaw-ansible repo:

- [Security Architecture](https://github.com/openclaw/openclaw-ansible/blob/main/docs/security.md)
- [Technical Details](https://github.com/openclaw/openclaw-ansible/blob/main/docs/architecture.md)
- [Troubleshooting Guide](https://github.com/openclaw/openclaw-ansible/blob/main/docs/troubleshooting.md)

## Related

- [openclaw-ansible](https://github.com/openclaw/openclaw-ansible): full deployment guide
- [Docker](/install/docker): containerized gateway setup
- [Sandboxing](/gateway/sandboxing): agent sandbox configuration
- [Multi-agent sandbox and tools](/tools/multi-agent-sandbox-tools): per-agent isolation
