---
summary: "Run the OpenClaw Gateway inside a hardware-isolated Microsandbox microVM locally or on Microsandbox Cloud"
read_when:
  - You want to run OpenClaw inside a hardware-isolated microVM on macOS, Linux, or Windows
  - You want a persistent OpenClaw Gateway in a Microsandbox Cloud microVM with named volumes and host-side secret injection
title: "Microsandbox"
---

Run an OpenClaw Gateway inside a hardware-isolated Linux microVM with [Microsandbox](https://microsandbox.dev).
Each sandbox runs its own Linux kernel and filesystem, and the same CLI works locally (Apache-2.0, no daemon) or on [Microsandbox Cloud](https://microsandbox.dev/platform/cloud).

Keep the Gateway reachable only on host loopback (`127.0.0.1:18789`) or via SSH tunneling. Do not expose port `18789` on `0.0.0.0` without transport security and gateway token authentication.

## Install the Microsandbox CLI

<Tabs>
  <Tab title="macOS / Linux">
    ```bash
    curl -fsSL https://install.microsandbox.dev | sh
    ```
  </Tab>
  <Tab title="Windows (PowerShell)">
    ```powershell
    irm https://install.microsandbox.dev/windows | iex
    ```
  </Tab>
</Tabs>

Verify the installation:

```bash
msb --version
```

## Run onboarding

Run interactive onboarding inside a temporary setup microVM and store `~/.openclaw` on a persistent named volume (`openclaw-data`) so workspace files, sessions, and gateway config survive sandbox restarts:

<Tabs>
  <Tab title="macOS / Linux">
    ```bash
    msb run -t --name openclaw-setup --replace \
      --cpus 2 --memory 2G --root-disk 4G \
      --mount-named openclaw-data:/root/.openclaw \
      node:24-bookworm-slim -- sh -lc '
        apt-get update &&
        apt-get install -y --no-install-recommends ca-certificates git &&
        npm install -g openclaw &&
        exec openclaw onboard --mode local
      '
    ```
  </Tab>
  <Tab title="Windows (PowerShell)">
    ```powershell
    msb run -t --name openclaw-setup --replace `
      --cpus 2 --memory 2G --root-disk 4G `
      --mount-named openclaw-data:/root/.openclaw `
      node:24-bookworm-slim -- sh -lc '
        apt-get update &&
        apt-get install -y --no-install-recommends ca-certificates git &&
        npm install -g openclaw &&
        exec openclaw onboard --mode local
      '
    ```
  </Tab>
</Tabs>

Complete the model provider and channel prompts. Once finished, exit the setup sandbox; the `openclaw-data` volume preserves your configuration.

## Start the Gateway (local microVM)

Generate a Gateway token in your host shell:

<Tabs>
  <Tab title="macOS / Linux">
    ```bash
    export OPENCLAW_GATEWAY_TOKEN="$(openssl rand -hex 32)"
    ```
  </Tab>
  <Tab title="Windows (PowerShell)">
    ```powershell
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    $env:OPENCLAW_GATEWAY_TOKEN = -join ($bytes | ForEach-Object { $_.ToString('x2') })
    ```
  </Tab>
</Tabs>

Start a detached Gateway microVM backed by `openclaw-data`, publishing port `18789` strictly to host loopback (`127.0.0.1`):

<Tabs>
  <Tab title="macOS / Linux">
    ```bash
    msb run -d --name openclaw-gateway --replace \
      --cpus 2 --memory 2G --root-disk 4G \
      -p 127.0.0.1:18789:18789 \
      -e OPENCLAW_GATEWAY_TOKEN="$OPENCLAW_GATEWAY_TOKEN" \
      --mount-named openclaw-data:/root/.openclaw \
      node:24-bookworm-slim -- sh -lc '
        apt-get update &&
        apt-get install -y --no-install-recommends ca-certificates git &&
        npm install -g openclaw &&
        exec openclaw gateway run --bind lan --port 18789 --auth token
      '
    ```
  </Tab>
  <Tab title="Windows (PowerShell)">
    ```powershell
    msb run -d --name openclaw-gateway --replace `
      --cpus 2 --memory 2G --root-disk 4G `
      -p 127.0.0.1:18789:18789 `
      -e "OPENCLAW_GATEWAY_TOKEN=$env:OPENCLAW_GATEWAY_TOKEN" `
      --mount-named openclaw-data:/root/.openclaw `
      node:24-bookworm-slim -- sh -lc '
        apt-get update &&
        apt-get install -y --no-install-recommends ca-certificates git &&
        npm install -g openclaw &&
        exec openclaw gateway run --bind lan --port 18789 --auth token
      '
    ```
  </Tab>
</Tabs>

Follow logs and verify the Gateway started:

```bash
msb logs -f openclaw-gateway
```

Open `http://127.0.0.1:18789/` in your browser and authenticate with `OPENCLAW_GATEWAY_TOKEN`.

<Note>
  To keep LLM provider keys out of the guest environment, bind them host-side with `--secret 'ANTHROPIC_API_KEY@api.anthropic.com'` or `--secret 'OPENAI_API_KEY@api.openai.com'`. The guest only receives a placeholder and the host proxy injects the real key strictly for the allowlisted host. See the [Microsandbox secrets documentation](https://docs.microsandbox.dev/sandboxes/secrets).
</Note>

## Run on Microsandbox Cloud

To host a persistent OpenClaw Gateway on [Microsandbox Cloud](https://docs.microsandbox.dev/cloud/overview):

1. Switch the CLI to Cloud (`export MSB_API_KEY="msb_..."` and `export MSB_BACKEND=remote`).
2. Create the persistent volume first (`msb volume create openclaw-data`) and omit `--replace` and local `-p 127.0.0.1:...` port bindings.
3. Run onboarding and start the Gateway inside a persistent sandbox, then access port `18789` privately over SSH port forwarding or managed HTTPS services.

## Cleanup

Stop and remove the sandboxes:

```bash
msb rm -f openclaw-setup openclaw-gateway
```

Remove the persisted OpenClaw state volume only when you no longer need it:

```bash
msb volume rm openclaw-data
```

## Related

- [Microsandbox OpenClaw recipe](https://docs.microsandbox.dev/how-to/agents/openclaw)
- [Gateway remote access](/gateway/remote)
- [VPS hosting](/vps)
