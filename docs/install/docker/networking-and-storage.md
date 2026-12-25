---
summary: "Bind modes, reaching host providers, the Claude CLI backend, Bonjour, and what persists"
read_when:
  - The container cannot reach a provider running on your host
  - You are deciding what to mount and back up
  - You want the Claude CLI backend inside the container
title: "Docker networking, providers, and storage"
sidebarTitle: "Networking and storage"
---

Part of the [Docker](/install/docker) guide.

## LAN vs loopback

`scripts/docker/setup.sh` defaults `OPENCLAW_GATEWAY_BIND=lan` so `http://127.0.0.1:18789` on the host works with Docker port publishing.

- `lan` (default): host browser and host CLI can reach the published gateway port.
- `loopback`: only processes inside the container network namespace can reach the gateway directly.

<Note>
`gateway.bind` takes `lan`, `loopback`, `custom`, `tailnet`, or `auto`, not an address such as `0.0.0.0`. In a container, keep `lan`, or use `custom` with `customBindHost: "0.0.0.0"`. With `loopback` or `tailnet`, the published port cannot reach the Gateway.
</Note>

## Host local providers

Inside the container, `127.0.0.1` is the container itself, not the host. Use `host.docker.internal` for providers running on the host:

| Provider  | Host default URL         | Docker setup URL                    |
| --------- | ------------------------ | ----------------------------------- |
| LM Studio | `http://127.0.0.1:1234`  | `http://host.docker.internal:1234`  |
| Ollama    | `http://127.0.0.1:11434` | `http://host.docker.internal:11434` |

Onboarding in Docker uses these URLs by default. The host services must listen on an address Docker can reach:

```bash
lms server start --port 1234 --bind 0.0.0.0
OLLAMA_HOST=0.0.0.0:11434 ollama serve
```

Using your own Compose file or `docker run`? Add the same mapping yourself, e.g. `--add-host=host.docker.internal:host-gateway`.

## Claude CLI backend in Docker

The official image does not include Claude Code. Install it in the container and keep `/home/node` in a volume, so upgrades do not erase it or its login.

For a new install, enable a persistent `/home/node` volume before running setup:

```bash
export OPENCLAW_IMAGE="ghcr.io/openclaw/openclaw:latest"
export OPENCLAW_HOME_VOLUME="openclaw_home"
./scripts/docker/setup.sh
```

For an existing install, stop the stack and load your `.env` values into the shell first. The setup script rewrites `.env` from the shell and the defaults:

```bash
set -a
. ./.env
set +a
export OPENCLAW_HOME_VOLUME="${OPENCLAW_HOME_VOLUME:-openclaw_home}"
./scripts/docker/setup.sh
```

If your shell cannot read a value in `.env`, export it by hand first. Then install Claude Code. Add `-f docker-compose.override.yml` before the extra file if you use one:

```bash
docker compose -f docker-compose.yml -f docker-compose.extra.yml run --rm \
  --entrypoint sh openclaw-cli -lc \
  'curl -fsSL https://claude.ai/install.sh | bash'
```

Log in and verify:

```bash
docker compose -f docker-compose.yml -f docker-compose.extra.yml run --rm \
  --entrypoint /home/node/.local/bin/claude openclaw-cli auth login
docker compose -f docker-compose.yml -f docker-compose.extra.yml run --rm \
  --entrypoint /home/node/.local/bin/claude openclaw-cli auth status --text
docker compose -f docker-compose.yml -f docker-compose.extra.yml run --rm \
  openclaw-cli models auth login \
  --provider anthropic --method cli --set-default
docker compose -f docker-compose.yml -f docker-compose.extra.yml run --rm \
  openclaw-cli models list --provider anthropic
```

`anthropic/*` models now run through the `claude-cli` backend. Test it:

```bash
docker compose -f docker-compose.yml -f docker-compose.extra.yml run --rm \
  openclaw-cli agent \
  --agent main \
  --model anthropic/claude-sonnet-4-6 \
  --message "Say hello from Docker Claude CLI"
```

If you use `OPENCLAW_EXTRA_MOUNTS` instead of a home volume, mount `/home/node/.local/bin`, `/home/node/.local/share/claude`, `/home/node/.claude`, and `/home/node/.claude.json` into both services.

<Note>
For shared production automation or predictable Anthropic billing, prefer the Anthropic API-key path. Claude CLI reuse follows Claude Code's installed version, account login, billing, and update behavior.
</Note>

## Bonjour / mDNS

Docker bridge networks usually do not forward mDNS, so LAN advertising is off by default in a container. Use the published Gateway URL, Tailscale, or wide-area DNS-SD instead.

Set `OPENCLAW_DISABLE_BONJOUR=0` to turn it on, only on a network where mDNS works, such as host networking or macvlan. `1` always turns it off. See [Bonjour discovery](/gateway/bonjour).

## Storage and persistence

These host directories survive container replacement:

| Variable                           | Mounted at                       | Contains                                                                                        |
| ---------------------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------- |
| `OPENCLAW_CONFIG_DIR`              | `/home/node/.openclaw`           | `openclaw.json`, `.env` secrets, databases, sign-ins, and installed plugins                     |
| `OPENCLAW_WORKSPACE_DIR`           | `/home/node/.openclaw/workspace` | Agent workspace                                                                                 |
| `OPENCLAW_AUTH_PROFILE_SECRET_DIR` | `/home/node/.config/openclaw`    | Recovery key for older encrypted OAuth credentials. Keep it separate from the config directory. |

<Warning>
OAuth tokens are stored as plaintext in the config directory. Treat it and its backups as
credentials.
</Warning>

Keep the state on a local disk of the Docker host, including any custom database paths.
Network mounts (NFS, SMB, or CIFS) can corrupt SQLite databases, and a named volume can
still use a network driver. [Doctor](/gateway/doctor/checks) warns about network paths. To
move, stop the Gateway, back up the state, move the whole state directory and any custom
database paths to local storage, then start again. Run only one Gateway per state volume.

For full VM persistence details, see [Docker VM Runtime - What persists where](/install/docker-vm-runtime#what-persists-where).

If the disk fills up, check `media/`, `logs/`, the SQLite databases, and installed plugins in the config directory.
