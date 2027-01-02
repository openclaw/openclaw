---
summary: "Run the OpenClaw Gateway on EasyRunner with Podman and Caddy"
read_when:
  - Deploying OpenClaw on EasyRunner
  - Running the Gateway behind EasyRunner's Caddy proxy
  - Choosing persistent volumes and auth for a hosted Gateway
title: "EasyRunner"
---

EasyRunner runs the OpenClaw Gateway as a container behind its Caddy proxy. You need an
EasyRunner host that runs Compose apps with Podman and terminates HTTPS with Caddy.

## Before you begin

- An EasyRunner server with a domain routed to it.
- The official OpenClaw image (`ghcr.io/openclaw/openclaw`) or your own build.
- A persistent config volume for `/home/node/.openclaw`.
- A persistent workspace volume for `/home/node/.openclaw/workspace`.
- A strong Gateway token or password.

Keep device auth enabled. If your proxy does not pass device identity correctly, fix
[trusted-proxy settings](/gateway/trusted-proxy-auth) first.

## Compose app

Create an EasyRunner app with this Compose file:

```yaml
services:
  openclaw:
    image: ghcr.io/openclaw/openclaw:latest
    restart: unless-stopped
    environment:
      OPENCLAW_GATEWAY_TOKEN: ${OPENCLAW_GATEWAY_TOKEN}
      OPENCLAW_HOME: /home/node
      OPENCLAW_STATE_DIR: /home/node/.openclaw
      OPENCLAW_CONFIG_PATH: /home/node/.openclaw/openclaw.json
      OPENCLAW_WORKSPACE_DIR: /home/node/.openclaw/workspace
    volumes:
      - openclaw-config:/home/node/.openclaw
      - openclaw-workspace:/home/node/.openclaw/workspace
    labels:
      caddy: openclaw.example.com
      caddy.reverse_proxy: "{{upstreams 1455}}"
    command:
      ["node", "openclaw.mjs", "gateway", "--allow-unconfigured", "--bind", "lan", "--port", "1455"]

volumes:
  openclaw-config:
  openclaw-workspace:
```

Replace `openclaw.example.com` with your hostname. Store `OPENCLAW_GATEWAY_TOKEN` in
EasyRunner's secret manager, not in the app definition.

`--allow-unconfigured` lets the first deploy start before a config file exists. It does
not turn off Gateway auth. Once the config below is saved, remove the flag to restore
the startup check.

## Configure OpenClaw

Inside the persistent config volume, declare the external proxy origin and
require auth:

```json5
{
  gateway: {
    mode: "local",
    bind: "lan",
    port: 1455,
    publicOrigin: "https://openclaw.example.com",
    auth: {
      token: "${OPENCLAW_GATEWAY_TOKEN}",
    },
  },
}
```

Use the same hostname in `publicOrigin` and the Caddy label. If Caddy terminates TLS,
configure [trusted-proxy auth](/gateway/trusted-proxy-auth) for that proxy instead of
disabling auth checks.

## Verify

From your workstation:

```bash
openclaw gateway probe --url wss://openclaw.example.com --token <token>
openclaw gateway status --url wss://openclaw.example.com --token <token>
```

In the `gateway probe` output, look under `URL (explicit)`. `Connect: ok` means
your server was reached. `gateway token mismatch` means your token didn't match
the server's. For other failures, follow the reason shown on that target’s
`Connect` or `Read check` line.

From the EasyRunner host, `GET /healthz` (liveness) and `GET /readyz`
(readiness) need no auth and back the image's built-in container health
check. Also check the app logs for a listening Gateway and no startup
SecretRef, plugin, or channel auth failures.

## Updates and backups

- Pull or build the new OpenClaw image, then redeploy the EasyRunner app.
- Back up the `openclaw-config` volume before updates. It holds
  `openclaw.json`, shared auth in `state/openclaw.sqlite`, agent-local profiles
  in `agents/<agentId>/agent/openclaw-agent.sqlite`, and installed plugin package state.
- Back up `openclaw-workspace` if agents write durable project data there.
- Run `openclaw doctor` after major updates to catch config migrations and
  service warnings.

## Troubleshooting

- `gateway probe` cannot connect: confirm the Caddy hostname points at the app
  and that the container listens on `0.0.0.0:1455`.
- `gateway token mismatch`: use the same token in EasyRunner secrets and the
  local client command.
- `too many failed authentication attempts`: wait and retry.
- Files are root-owned after restore: the image runs as `node` (uid 1000);
  repair the mounted volumes so that user can write
  `/home/node/.openclaw` and `/home/node/.openclaw/workspace`.
- Browser or channel plugins fail: check whether the required external
  binaries, network egress, and mounted credentials are available inside the
  container.

## Related

- [Platforms](/platforms) — the VPS and hosting index this page sits under
- [Docker](/install/docker) — the container image and environment variables this Compose file uses
- [Trusted proxy auth](/gateway/trusted-proxy-auth) — the auth mode used behind Caddy
- [Gateway runbook](/gateway) — operating the Gateway once it is up
