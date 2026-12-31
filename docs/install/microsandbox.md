---
summary: "Run the OpenClaw Gateway on Microsandbox with persistent VMs and private SSH tunnel access"
read_when:
  - Deploying OpenClaw to Microsandbox
  - You want an isolated Linux VM for OpenClaw with SSH-tunneled dashboard access
title: "Microsandbox"
---

Run the OpenClaw Gateway in a persistent [Microsandbox](https://microsandbox.dev) VM. Keep the Gateway on loopback and open the dashboard privately through an SSH tunnel. Do not expose port `18789` to the public internet.

## Prerequisites

- [Microsandbox](https://microsandbox.dev) account on a paid plan (the Free plan only supports ephemeral sandboxes with a 1-hour limit that are removed on stop; see [pricing](https://docs.microsandbox.dev/cloud/pricing))
- Microsandbox API key from the [dashboard](https://dashboard.microsandbox.dev/api-keys)
- Model provider API key (Anthropic, OpenAI, etc.)
- SSH key pair on your computer for private dashboard forwarding

## Install and authenticate the CLI

Install the `msb` CLI ([installation docs](https://docs.microsandbox.dev/cli/overview)) and point it at the hosted backend:

<Tabs>
  <Tab title="macOS / Linux">
    ```bash
    curl -fsSL https://install.microsandbox.dev | sh
    export MSB_API_KEY="msb_..."
    export MSB_BACKEND=remote
    ```

    On macOS, you can also install via Homebrew with `brew install superradcompany/tap/microsandbox`.
  </Tab>
  <Tab title="Windows (PowerShell)">
    ```powershell
    irm https://install.microsandbox.dev/windows | iex
    $env:MSB_API_KEY = "msb_..."
    $env:MSB_BACKEND = "remote"
    ```
  </Tab>
</Tabs>

To save the connection as a reusable profile instead of exporting variables in each shell, see the [Microsandbox Cloud overview](https://docs.microsandbox.dev/cloud/overview).

## Create a persistent sandbox

<Note>
  **Choose how to provide your model key before creating the sandbox.** Any key pasted during `openclaw onboard` can be saved on the OpenClaw volume and read by processes inside the VM.

  To keep raw provider keys out of guest files with [Microsandbox secrets](https://docs.microsandbox.dev/sandboxes/secrets), export your provider key on your computer (for example `ANTHROPIC_API_KEY`) and add `--secret 'ANTHROPIC_API_KEY@api.anthropic.com'` to `msb create` below. On hosted sandboxes, the CLI sends the key through Microsandbox's managed control plane at creation time; the VM receives a placeholder that the host proxy replaces on outbound TLS requests to the allowed API. During onboarding, choose your provider and accept the existing environment variable instead of pasting the real key. If you replace the sandbox later, pass `--secret` again.
</Note>

Create a named volume first so OpenClaw state survives sandbox replacement, then create the VM:

```bash
msb volume create openclaw-data
msb create node:24-bookworm --name openclaw --cpus 2 --memory 4G --root-disk 8G --mount-named openclaw-data:/root/.openclaw
```

- `node:24-bookworm` includes Node.js 24, `npm`, `git`, and `curl`.
- `--memory 4G` gives the OpenClaw Gateway and its workers comfortable memory headroom.
- `--mount-named openclaw-data:/root/.openclaw` keeps config, credentials, sessions, and workspace on a named volume.

## Connect, install, and onboard

Open an interactive shell inside the sandbox:

```bash
msb ssh openclaw
```

Install the current OpenClaw release, check the version, and run onboarding without a daemon (container-based VMs do not run systemd):

```bash
curl -fsSL https://openclaw.ai/install.sh | bash -s -- --no-onboard
openclaw --version
openclaw onboard --no-install-daemon --skip-health --skip-ui
```

Follow the prompts to finish setup. If you configured `--secret` when creating the sandbox, choose your provider's API-key auth option and accept the existing environment variable (or pass `--secret-input-mode ref`) rather than pasting the real key.

Onboarding writes a Gateway token into `/root/.openclaw`. Print it from this interactive `msb ssh openclaw` terminal before opening the dashboard:

```bash
openclaw gateway auth-token --show
```

## Start the Gateway

Keep the Gateway bound to loopback and start it in a detached session so it stays running after you disconnect from `msb ssh`:

```bash
openclaw config set gateway.bind loopback
setsid openclaw gateway run </dev/null >/tmp/gateway.log 2>&1 &
```

Wait a few seconds for startup, then verify health:

```bash
openclaw gateway health
```

Check logs anytime with `tail -20 /tmp/gateway.log`.

## Open the dashboard privately

In the Microsandbox dashboard, open your `openclaw` sandbox, add your SSH public key under its **SSH Keys** tab (admins and owners can also add org-wide keys in [SSH Keys](https://dashboard.microsandbox.dev/ssh-keys)), and copy the sandbox slug shown in its SSH command (`<sandbox-slug>@msb.run`).

From a local terminal, forward port `18789` strictly on local loopback over [Hosted SSH](https://docs.microsandbox.dev/sandboxes/ssh#hosted-ssh):

```bash
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18789:127.0.0.1:18789 <sandbox-slug>@msb.run
```

`ExitOnForwardFailure=yes` makes SSH exit instead of leaving a session open if port `18789` is already bound locally. If `18789` is in use on your computer, pick a free local port (for example `-L 127.0.0.1:18790:127.0.0.1:18789`) and open `http://127.0.0.1:18790/` instead. Pass `-i ~/.ssh/id_ed25519` if your key is not your default SSH identity.

While the tunnel stays open, open `http://127.0.0.1:18789/` (or your chosen local port) and sign in with the token from `openclaw gateway auth-token --show`. If the first browser connection queues a device pairing request, check pending requests inside `msb ssh openclaw` and approve only the browser request you recognize:

```bash
openclaw devices list
openclaw devices approve <REQUEST_ID>
```

Keep your Gateway token private. See [Gateway remote access](/gateway/remote).

## Stop, start, and clean up

Run these from your local terminal. Passing `--remote` (with `MSB_API_KEY` set) keeps each command on the hosted backend instead of targeting a same-named local sandbox or volume if you open a fresh shell; if you use a saved cloud profile instead, pass `MSB_PROFILE=<your-cloud-profile>` and confirm the active backend with `msb context` before deleting anything ([backend selection](https://docs.microsandbox.dev/cloud/overview#explicit-cli-selection)).

```bash
# Stop compute billing while keeping the disk and volume
msb stop --remote openclaw

# Start the sandbox again later
msb start --remote openclaw
```

Stopping ends running processes and stops CPU and memory billing while keeping the root disk and `openclaw-data` volume (storage billing still applies). After `msb start --remote openclaw`, reconnect with `msb ssh --remote openclaw`, start the Gateway again, and reopen your SSH tunnel:

```bash
setsid openclaw gateway run </dev/null >/tmp/gateway.log 2>&1 &
```

Before deleting anything, create a verified archive inside a directory with a trailing slash ([Backups](/install/backups)) while connected via `msb ssh --remote openclaw`:

```bash
mkdir -p /root/Backups/openclaw
openclaw backup create --output /root/Backups/openclaw/ --verify
```

Note the exact `.tar.gz` archive path printed by `openclaw backup create` (do not continue if backup creation or verification fails). That archive lives on the VM root disk and is deleted when you remove the sandbox. From your local terminal, copy that exact archive off the VM and verify the local copy before deleting either resource:

```bash
msb copy --remote openclaw:/root/Backups/openclaw/<archive-name>.tar.gz ./<archive-name>.tar.gz
tar -tzf ./<archive-name>.tar.gz
```

Only after the backup succeeds and the copied archive lists cleanly, stop the hosted sandbox and remove both hosted resources (`msb volume rm --remote openclaw-data` permanently deletes your saved OpenClaw workspace, sessions, and credentials; if you use a saved cloud profile instead of `--remote`, confirm the active backend with `msb context` first):

```bash
msb stop --remote openclaw
msb rm --remote openclaw
msb volume rm --remote openclaw-data
```

<Note>
  You can also run the same VM locally with the `msb` CLI by setting `MSB_BACKEND=local` (no cloud account required) and forwarding port `18789` over [Microsandbox SSH](https://docs.microsandbox.dev/sandboxes/ssh#external-clients) instead of Hosted SSH.
</Note>

## Related

- [Microsandbox Cloud overview](https://docs.microsandbox.dev/cloud/overview)
- [Microsandbox SSH](https://docs.microsandbox.dev/sandboxes/ssh)
- [Microsandbox secrets](https://docs.microsandbox.dev/sandboxes/secrets)
- [Gateway remote access](/gateway/remote)
- [Gateway security](/gateway/security)
- [Backups](/install/backups)
- [Linux server](/vps)
