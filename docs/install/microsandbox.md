---
summary: "Host OpenClaw on Microsandbox with persistent microVMs and SSH tunnel access"
read_when:
  - Deploying OpenClaw to Microsandbox
  - You want a hardware-isolated Linux microVM for OpenClaw with SSH-tunneled dashboard access
title: "Microsandbox"
---

Run a persistent OpenClaw Gateway on [Microsandbox](https://microsandbox.dev), a hardware-isolated Linux microVM platform with a dedicated kernel per sandbox.

Keep the Gateway bound to loopback and access the dashboard privately over SSH port forwarding. Do not expose port `18789` directly to the public internet.

## Prerequisites

- [Microsandbox](https://microsandbox.dev) account on a paid plan (the Free plan only supports ephemeral sandboxes with a 1-hour limit that are removed on stop; see [pricing](https://docs.microsandbox.dev/cloud/pricing))
- Microsandbox API key and the `msb` CLI ([Cloud overview](https://docs.microsandbox.dev/cloud/overview))
- SSH client on your local machine

## Setup and Gateway access

Microsandbox maintains its full CLI install and OpenClaw walkthrough in the [Microsandbox OpenClaw guide](https://docs.microsandbox.dev/how-to/agents/openclaw). Keep these OpenClaw-specific details in mind when setting up a hosted sandbox:

1. **Persist state on a volume:** Create a named volume (for example `openclaw-data`) and mount it at `/root/.openclaw` so onboarding config, credentials, sessions, and workspace survive sandbox restarts.
2. **Connect privately over SSH:** Forward port `18789` to your machine using [Microsandbox SSH](https://docs.microsandbox.dev/sandboxes/ssh) (`ssh -L 18789:127.0.0.1:18789 ...`), then open `http://127.0.0.1:18789/`. See [Gateway remote access](/gateway/remote).
3. **Use the onboarding Gateway token:** QuickStart writes `gateway.auth.token` into `/root/.openclaw`, which the Gateway prefers over a separate `OPENCLAW_GATEWAY_TOKEN` env var. Read the active token inside the sandbox before signing in:

```bash
openclaw gateway auth-token --show
```

## Credentials

Model provider keys entered interactively during `openclaw onboard` are stored inside `/root/.openclaw` on the sandbox volume. If you want to keep raw provider keys out of guest memory and files, configure Microsandbox's host-side `--secret` substitution **before** running onboarding (on hosted sandboxes, the CLI transmits `--secret` values to Microsandbox's control plane at creation so the host proxy can inject them on outbound TLS requests). See [Microsandbox secrets](https://docs.microsandbox.dev/sandboxes/secrets).

<Note>
  You can also run the same microVM locally with the `msb` CLI before deploying.
</Note>

## Related

- [Microsandbox OpenClaw guide](https://docs.microsandbox.dev/how-to/agents/openclaw)
- [Microsandbox SSH](https://docs.microsandbox.dev/sandboxes/ssh)
- [Gateway remote access](/gateway/remote)
- [VPS hosting](/vps)
