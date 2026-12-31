---
summary: "Run the OpenClaw Gateway inside a Microsandbox microVM locally or on Microsandbox Cloud"
read_when:
  - You want to run OpenClaw inside a hardware-isolated Linux microVM on macOS, Linux, or Windows
  - You want to run OpenClaw on Microsandbox Cloud with private SSH access
title: "Microsandbox"
---

[Microsandbox](https://microsandbox.dev) runs hardware-isolated Linux microVMs with a dedicated kernel per sandbox. The same `msb` CLI works locally on macOS, Linux, and Windows under Apache-2.0 (no Docker daemon) and on [Microsandbox Cloud](https://docs.microsandbox.dev/cloud/overview).

Follow Microsandbox's maintained [OpenClaw setup recipe](https://docs.microsandbox.dev/how-to/agents/openclaw) for full CLI installation and command flags. Keep the OpenClaw-specific requirements below in mind when configuring authentication, credentials, and cloud persistence.

## Local microVM requirements

1. **Persist OpenClaw state across runs:** Mount a named volume at `/root/.openclaw` (for example `--mount-named openclaw-data:/root/.openclaw`) so onboarding config, sessions, and workspace state survive sandbox replacement.
2. **Keep Gateway access on loopback:** Publish port `18789` strictly to host loopback (`-p 127.0.0.1:18789:18789`) when running locally. Do not bind host exposure to `0.0.0.0` without transport security and token authentication.
3. **Use the Gateway token saved during onboarding:** QuickStart writes `gateway.auth.token` into the persisted `/root/.openclaw` volume, and the Gateway prefers that saved token over a separately exported `OPENCLAW_GATEWAY_TOKEN` environment variable. Read the active token from inside the running sandbox before signing in at `http://127.0.0.1:18789/`:

```bash
msb exec <sandbox-name> -- openclaw gateway auth-token --show
```

## Credential handling

If you paste a model provider API key interactively during `openclaw onboard` inside the guest, OpenClaw stores that key in `/root/.openclaw` on the mounted volume, making it readable to the guest process.

If you want to keep raw provider keys out of guest memory and files, configure host-side secret substitution **before** running onboarding or storing keys in guest state. See the [Microsandbox secrets documentation](https://docs.microsandbox.dev/sandboxes/secrets) for exact `--secret` syntax and allowlist rules.

## Microsandbox Cloud requirements

- **Paid plan required for persistent Gateways:** Microsandbox Cloud's Free plan only runs ephemeral sandboxes (up to 1 hour max, removed on stop). Creating a named volume alone does not make a Free-plan Gateway sandbox persistent; use a paid plan for long-running Gateways. See [Microsandbox Cloud pricing](https://docs.microsandbox.dev/cloud/pricing).
- **Private access over SSH:** Local `-p 127.0.0.1:18789:18789` port flags are local-only. On Cloud, connect privately using [Microsandbox SSH](https://docs.microsandbox.dev/sandboxes/ssh) port forwarding (`ssh -L 18789:127.0.0.1:18789 ...`) rather than exposing the Gateway publicly. See [Gateway remote access](/gateway/remote).
- **Cloud secret custody:** When using Microsandbox's `--secret` binding on Managed Cloud, the CLI transmits the secret value to Microsandbox's managed control plane at sandbox creation so the host proxy can inject it into outbound TLS requests.

## Related

- [Microsandbox OpenClaw recipe](https://docs.microsandbox.dev/how-to/agents/openclaw)
- [Microsandbox Cloud overview](https://docs.microsandbox.dev/cloud/overview)
- [Gateway remote access](/gateway/remote)
- [VPS hosting](/vps)
