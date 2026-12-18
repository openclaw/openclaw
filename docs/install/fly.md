---
summary: "Step-by-step Fly.io deployment for OpenClaw with persistent storage and HTTPS"
title: Fly.io
read_when:
  - Deploying OpenClaw on Fly.io
  - Setting up Fly volumes, secrets, and first-run config
---

Run the OpenClaw Gateway on a [Fly.io](https://fly.io) machine with persistent storage and automatic HTTPS.

## What you need

- [flyctl CLI](https://fly.io/docs/hands-on/install-flyctl/) installed
- Fly.io account
- Model auth: API key for your chosen model provider
- Channel credentials: Discord bot token, Telegram token, etc.

## Set up

<a id="beginner-quick-path" />

<Steps>
  <Step title="Create the Fly app">
    ```bash
    git clone --single-branch --filter=blob:none --config maintenance.auto=false https://github.com/openclaw/openclaw.git
    cd openclaw

    # pick your own name
    fly apps create my-openclaw

    # 1GB is usually enough
    fly volumes create openclaw_data --size 1 --region iad
    ```

    Choose a region close to you. Common options: `lhr` (London), `iad` (Virginia), `sjc` (San Jose).

  </Step>

  <Step title="Configure fly.toml">
    Edit `fly.toml` in the repo. For a Gateway without a public IP, use `deploy/fly.private.toml` instead; see [Private deployment](#private-deployment-hardened).

    ```toml
    app = "my-openclaw"  # your app name
    primary_region = "iad"

    [build]
      dockerfile = "Dockerfile"

    [env]
      NODE_ENV = "production"
      OPENCLAW_PREFER_PNPM = "1"
      OPENCLAW_STATE_DIR = "/data"
      NODE_OPTIONS = "--max-old-space-size=1536"

    [processes]
      app = "node dist/index.js gateway --allow-unconfigured --port 3000 --bind lan"

    [http_service]
      internal_port = 3000
      force_https = true
      auto_stop_machines = false
      auto_start_machines = true
      min_machines_running = 1
      processes = ["app"]

    [[http_service.checks]]
      grace_period = "2m"
      interval = "15s"
      method = "GET"
      timeout = "5s"
      path = "/startupz"

    [[vm]]
      size = "shared-cpu-2x"
      memory = "2048mb"

    [mounts]
      source = "openclaw_data"
      destination = "/data"
    ```

    **Key settings:**

    | Setting                        | Why                                                                         |
    | ------------------------------ | --------------------------------------------------------------------------- |
    | `--bind lan`                   | Binds to `0.0.0.0` so Fly's proxy can reach the gateway                     |
    | `--allow-unconfigured`         | Starts without a config file (you create one after)                        |
    | `internal_port = 3000`         | Must match `--port 3000` (or `OPENCLAW_GATEWAY_PORT`) for Fly health checks |
    | `path = "/startupz"`          | Sends traffic once startup finishes, even if a channel is failing |
    | `memory = "2048mb"`            | 512MB is too small; 2GB recommended                                         |
    | `OPENCLAW_STATE_DIR = "/data"` | Persists state on the volume                                                |

  </Step>

  <Step title="Set secrets">
    ```bash
    # required: gateway auth token for non-loopback binding
    fly secrets set OPENCLAW_GATEWAY_TOKEN=$(openssl rand -hex 32)

    # model provider API keys
    fly secrets set ANTHROPIC_API_KEY=example-anthropic-key-not-real

    # optional: other providers
    fly secrets set OPENAI_API_KEY=example-openai-key-not-real
    fly secrets set GOOGLE_API_KEY=...

    # channel tokens
    fly secrets set DISCORD_BOT_TOKEN=example-discord-bot-token
    ```

    `--bind lan` needs Gateway authentication. This example uses a token; you can also use `gateway.auth.password` or a trusted proxy. Keep API keys and tokens in `fly secrets`, not in `openclaw.json`. See [Secrets management](/gateway/secrets).

  </Step>

  <Step title="Deploy">
    ```bash
    fly deploy
    ```

    The first deploy builds the image. Then check it:

    ```bash
    fly status
    fly logs
    ```

    The log shows `gateway ready` when the Gateway is up.

  </Step>

  <Step title="Create config file">
    SSH into the machine and create the config:

    ```bash
    fly ssh console
    ```

    ```bash
    mkdir -p /data
    cat > /data/openclaw.json << 'EOF'
    {
      "agents": {
        "defaults": {
          "model": {
            "primary": "anthropic/claude-opus-4-6",
            "fallbacks": ["anthropic/claude-sonnet-4-6", "openai/gpt-5.4"]
          },
          "maxConcurrent": 4
        },
        "entries": {
          "main": {
            "default": true
          }
        }
      },
      "auth": {
        "profiles": {
          "anthropic:default": { "mode": "token", "provider": "anthropic" },
          "openai:default": { "mode": "token", "provider": "openai" }
        }
      },
      "bindings": [
        {
          "agentId": "main",
          "match": { "channel": "discord" }
        }
      ],
      "channels": {
        "discord": {
          "enabled": true,
          "groupPolicy": "allowlist",
          "guilds": {
            "YOUR_GUILD_ID": {
              "channels": { "general": { "enabled": true } },
              "requireMention": false
            }
          }
        }
      },
      "gateway": {
        "mode": "local",
        "bind": "auto",
        "controlUi": {
          "allowedOrigins": [
            "https://my-openclaw.fly.dev",
            "http://localhost:3000",
            "http://127.0.0.1:3000"
          ]
        }
      },
      "meta": {}
    }
    EOF
    ```

    Replace `https://my-openclaw.fly.dev` with your app's address, or the browser cannot connect. Discord reads its token from the `DISCORD_BOT_TOKEN` secret.

    Restart to apply:

    ```bash
    exit
    fly machine restart <machine-id>
    ```

  </Step>

  <Step title="Access the Gateway">
    ### Control UI

    ```bash
    fly open
    ```

    Or visit `https://my-openclaw.fly.dev/`.

    Sign in with the `OPENCLAW_GATEWAY_TOKEN` value.

    ### Logs

    ```bash
    fly logs              # live logs
    fly logs --no-tail    # recent logs
    ```

    ### SSH console

    ```bash
    fly ssh console
    ```

  </Step>
</Steps>

## Troubleshooting

### "App is not listening on expected address"

The gateway is binding to `127.0.0.1` instead of `0.0.0.0`.

**Fix:** add `--bind lan` to your process command in `fly.toml`.

### Health checks failing / connection refused

Fly cannot reach the gateway on the configured port, or `/startupz` is still reporting startup work.

**Fix:** check that `internal_port` matches the gateway port (`--port 3000` or `OPENCLAW_GATEWAY_PORT=3000`), then inspect `fly logs` for the pending startup step.

### OOM / memory issues

Container keeps restarting or getting killed. Signs: `SIGABRT`, `v8::internal::Runtime_AllocateInYoungGeneration`, or silent restarts.

**Fix:** increase memory in `fly.toml`:

```toml
[[vm]]
memory = "2048mb"
```

Or update an existing machine:

```bash
fly machine update <machine-id> --vm-memory 2048 -y
```

512MB is too small. 1GB may work but can OOM under load or with verbose logging. 2GB is recommended.

### Gateway lock issues

Gateway refuses to start with "already running" errors after a container restart.

OpenClaw normally clears an old lock by itself. If the error continues, use `fly status` and
`fly logs` to check that no other machine uses the volume. Do not delete the lock files. See
[Gateway lock](/gateway/gateway-lock).

### Config not being read

`--allow-unconfigured` does not create a config. Check that the file exists and includes `"gateway": { "mode": "local" }`:

```bash
fly ssh console --command "cat /data/openclaw.json"
```

### Writing config via SSH

`fly ssh console -C` does not support shell redirection. To write a config file:

```bash
# echo + tee (pipe from local to remote)
echo '{"your":"config"}' | fly ssh console -C "tee /data/openclaw.json"

# or sftp
fly sftp shell
> put /local/path/config.json /data/openclaw.json
```

`fly sftp` may fail if the file already exists; delete first:

```bash
fly ssh console --command "rm /data/openclaw.json"
```

### State not persisting

You lose sign-ins, channels, or sessions after a restart because the state is not on the volume.

**Fix:** set `OPENCLAW_STATE_DIR=/data` in `fly.toml` and redeploy.

## Updating

```bash
git pull
fly deploy
fly status
fly logs
```

[Back up](/install/backups) first. Do not use `openclaw update` inside the container; it does not update the image.

### Updating the machine command

To change the startup command without a full redeploy:

```bash
fly machines list
fly machine update <machine-id> --command "node dist/index.js gateway --port 3000 --bind lan" -y

# or with a memory increase
fly machine update <machine-id> --vm-memory 2048 --command "node dist/index.js gateway --port 3000 --bind lan" -y
```

The next `fly deploy` resets the command to the one in `fly.toml`.

## Private deployment (hardened)

By default, anyone on the internet can reach your Gateway's sign-in page at `https://your-app.fly.dev`. `deploy/fly.private.toml` deploys it with **no public IP**. You then connect through a proxy, VPN, or SSH, and webhooks need a tunnel.

<a id="when-to-use-private-deployment" />
<a id="security-tradeoffs" />

### Setup

```bash
fly deploy -c deploy/fly.private.toml
```

Or convert an existing deployment:

```bash
# list current IPs
fly ips list -a my-openclaw

# release public IPs
fly ips release <public-ipv4> -a my-openclaw
fly ips release <public-ipv6> -a my-openclaw

# switch to the private config so future deploys do not re-allocate public IPs
fly deploy -c deploy/fly.private.toml

# allocate private-only IPv6
fly ips allocate-v6 --private -a my-openclaw
```

After this, `fly ips list` should show only a `private` type IP:

```text
VERSION  IP                   TYPE             REGION
v6       fdaa:x:x:x:x::x      private          global
```

### Accessing a private deployment

**Option 1: local proxy (simplest)**

```bash
fly proxy 3000:3000 -a my-openclaw
# open http://localhost:3000 in a browser
```

**Option 2: WireGuard VPN**

```bash
fly wireguard create
# import to a WireGuard client, then access via internal IPv6
# example: http://[fdaa:x:x:x:x::x]:3000
```

**Option 3: SSH only**

```bash
fly ssh console -a my-openclaw
```

### Webhooks with private deployment

For webhook callbacks (Twilio, Telnyx, etc.) without public exposure:

1. **ngrok tunnel**: run ngrok inside the container, or as a sidecar
2. **Tailscale Funnel**: expose specific paths via Tailscale
3. **Outbound-only**: some providers (Twilio) work for outbound calls without webhooks

Example voice-call config with ngrok, under `plugins.entries.voice-call.config`:

```json5
{
  plugins: {
    entries: {
      "voice-call": {
        enabled: true,
        config: {
          provider: "twilio",
          tunnel: { provider: "ngrok" },
          webhookSecurity: {
            allowedHosts: ["example.ngrok.app"],
          },
        },
      },
    },
  },
}
```

Set `webhookSecurity.allowedHosts` to the tunnel hostname.

## Notes

- For WhatsApp/Telegram onboarding, use `fly ssh console`.
- Signal requires signal-cli (a Java-based CLI) on the image; use a custom image and keep memory at 2GB+.

## Cost

With the recommended config (`shared-cpu-2x`, 2GB RAM), expect roughly $10-15/month. See [Fly.io pricing](https://fly.io/docs/about/pricing/).

## Next steps

- Set up messaging channels: [Channels](/channels)
- Configure the Gateway: [Gateway configuration](/gateway/configuration)
- Keep OpenClaw up to date: [Updating](/install/updating)

## Related

- [Install overview](/install)
- [Hetzner](/install/hetzner)
- [Docker](/install/docker)
- [VPS hosting](/vps)
