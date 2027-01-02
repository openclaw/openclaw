---
summary: "Optional Docker-based setup and onboarding for OpenClaw"
read_when:
  - You want a containerized Gateway instead of local installs
  - You are validating the Docker flow
  - You are migrating from ClawDock shell helpers
title: "Docker"
---

Docker is **optional**. Use it for an isolated Gateway or a host without local installs. On your own machine, the [normal install](/install) is simpler.

Agent [sandboxing](/gateway/sandboxing) is separate. It is off by default and works without running the Gateway in a container.

If users do not trust each other, run a separate Gateway for each group. See [Security trust model](/gateway/security/trust-model).

## Prerequisites

- Git
- Docker Desktop (or Docker Engine) + Docker Compose v2
- At least 6 GB RAM to build from source; pre-built images do not need this
- On a VPS/public host, review [Security hardening for network exposure](/gateway/security), especially the Docker `DOCKER-USER` firewall chain

## Containerized Gateway

Get the setup files from `main`:

```bash
git clone --depth 1 --branch main https://github.com/openclaw/openclaw.git
cd openclaw
```

<Steps>
  <Step title="Build the image">
    ```bash
    ./scripts/docker/setup.sh
    ```

    This builds the Gateway image locally as `openclaw:local`. To use a pre-built image instead:

    ```bash
    export OPENCLAW_IMAGE="ghcr.io/openclaw/openclaw:latest"
    ./scripts/docker/setup.sh
    ```

    The official images are `ghcr.io/openclaw/openclaw` ([GitHub Container Registry](https://github.com/openclaw/openclaw/pkgs/container/openclaw)) and its Docker Hub mirror `openclaw/openclaw`. Avoid unofficial mirrors.

    | Tag | Follows |
    | --- | --- |
    | `latest`, `main` | Stable releases |
    | `extended-stable` | Extended-stable releases |
    | `2026.9.3`, `2026.9.1-beta.1` | One release or prerelease |
    | `slim`, `main-slim`, `extended-stable-slim` | Slim variant |
    | `latest-browser`, `main-browser`, `extended-stable-browser` | Includes Chromium for the [Gateway-controlled browser](/install/docker#using-the-control-ui-browser) |

    The default images bundle the `codex` and `diagnostics-otel` plugins.

  </Step>

  <Step title="Offline hosts only">
    Transfer and load the image first:

    ```bash
    docker load -i openclaw-image.tar
    export OPENCLAW_IMAGE="ghcr.io/openclaw/openclaw:latest"
    ./scripts/docker/setup.sh --offline
    ```

    `--offline` never pulls or builds. With `OPENCLAW_SANDBOX=1`, load your sandbox images too; setup exits if one is missing or outdated.

  </Step>

  <Step title="Complete onboarding">
    The setup script runs onboarding automatically:

    - prompts for provider API keys
    - saves the Gateway token to `.env`. It uses `OPENCLAW_GATEWAY_TOKEN`, the token in `openclaw.json`, or the last saved `.env` token, in that order. Setup selects credentials after the usual ownership repair. On a skip-onboarding upgrade with no literal token in the root config, the Gateway service checks the resolved config, including included files. It reuses its configured password, including the literal `gateway.remote.password` fallback. A valid config with unconfigured shared authentication gets a new token, including when the host could not read the file. An explicit loopback-only `none` configuration keeps its mode and ignores the generated setup token. Setup stops for `trusted-proxy`, which conflicts with a generated token, and for invalid configs, ambiguous credentials or unsupported password references. Setup preserves the saved mount overlay and `.env` on refusal, although filesystem ownership may already have changed. Fresh setup generates a token when needed.
    - starts the Gateway via Docker Compose

    Setup uses Node from the selected Docker image; no host Node or Python is required. The root-config reader uses a read-only file mount and `sha256sum` or `shasum` to verify that the Docker daemon sees the same contents. If this check fails, run setup on the Docker host or set `OPENCLAW_GATEWAY_TOKEN` explicitly. Saved tokens are read through Docker Compose and written with Compose-compatible quoting so quotes, spaces and literal dollar signs survive a restart.

    `openclaw-cli` works only after the Gateway container is running.

  </Step>

  <Step title="Open the Control UI">
    Open `http://127.0.0.1:18789/` and paste the token written to `.env` into Settings. If you switched the container to password auth, use that password instead.

    Need the URL again?

    ```bash
    docker compose run --rm openclaw-cli dashboard --no-open
    ```

    For MCP browser sign-in on Linux Docker Engine's default Compose bridge, set `OPENCLAW_GATEWAY_PORT=127.0.0.1:18789` in `.env`. Recreate the Gateway and open `http://127.0.0.1:18789` on the host. Use HTTPS through a proxy or from another computer.

    Dashboard commands print the container port. For a custom host port, replace only `18789` in the URL.

    By default, the dashboard accepts `gateway.publicOrigin` and, unless you use `trusted-proxy`, `http://localhost:<port>` and `http://127.0.0.1:<port>` on the published port. If you set `gateway.controlUi.allowedOrigins`, only that list applies. Update it when you change the port.

  </Step>

  <Step title="Configure channels (optional)">
    ```bash
    # WhatsApp (QR)
    docker compose run --rm openclaw-cli channels login --channel whatsapp

    # Telegram
    docker compose run --rm openclaw-cli channels add --channel telegram --token "<token>"

    # Discord
    docker compose run --rm openclaw-cli channels add --channel discord --token "<token>"
    ```

    Docs: [WhatsApp](/channels/whatsapp), [Telegram](/channels/telegram), [Discord](/channels/discord)

  </Step>
</Steps>

### Use a pre-built image without cloning

In a fresh PowerShell session, open an empty directory. Download the Compose
file for an official release and select the image with the same version.

```powershell
$Version = "2026.11.2"
Invoke-WebRequest -UseBasicParsing -Uri "https://raw.githubusercontent.com/openclaw/openclaw/v$Version/docker-compose.yml" -OutFile compose.yaml
"OPENCLAW_IMAGE=ghcr.io/openclaw/openclaw:$Version" | Set-Content -Encoding ascii .env
```

Save the following as `compose.override.yaml` beside `compose.yaml`. This
override requires Docker Compose v2.24.4 or newer. It removes the source build,
publishes the Gateway on host loopback, and gives both services the same state
and auth-profile key volumes.

```yaml
services:
  openclaw-gateway:
    build: !reset null
    ports: !override
      - "127.0.0.1:18789:18789"
    volumes: !override
      - openclaw-state:/home/node/.openclaw
      - openclaw-auth:/home/node/.config/openclaw
  openclaw-cli:
    volumes: !override
      - openclaw-state:/home/node/.openclaw
      - openclaw-auth:/home/node/.config/openclaw

volumes:
  openclaw-state:
  openclaw-auth:
```

In that directory, pull the image and run onboarding.

```powershell
docker compose pull
docker compose run --rm --no-deps --entrypoint node openclaw-gateway openclaw.mjs onboard --mode local --flow advanced --gateway-bind lan --gateway-auth token --skip-health --no-install-daemon
```

In onboarding, keep port `18789`, select **LAN** for the Gateway bind, and
leave Tailscale off. The LAN bind lets Docker reach the Gateway inside the
container. Docker publishes the port on the host's loopback address.

Start the Gateway, wait for it to be healthy, then copy the one-time Control UI
pairing URL to the Docker host's clipboard.

```powershell
docker compose up --wait openclaw-gateway
(docker compose exec -T openclaw-gateway node openclaw.mjs dashboard --json | ConvertFrom-Json).browserUrl | Set-Clipboard
```

Run `dashboard` inside the Gateway container so it can create the pairing link
in the Gateway's state. Paste the URL into a browser on the Docker host within
10 minutes. If the Control UI is still preparing or the link expires, rerun the
second command. The named volumes preserve the configuration, workspace, and
auth-profile keys when you replace the container.

### Using the Control UI browser

The [Browser panel](/web/control-ui/panels#browser-panel) in the Control UI shows a
browser that runs with the Gateway, not the one on your laptop. With Docker, Chromium
must be inside the Gateway container. The
[sandboxed browser](/gateway/sandboxing#sandboxed-browser) for agent sandboxes is a
separate image.

For a new installation, use an official `-browser` image:

```bash
export OPENCLAW_IMAGE="ghcr.io/openclaw/openclaw:latest-browser"
./scripts/docker/setup.sh
```

For an existing installation, change `OPENCLAW_IMAGE` in `.env`, then pull and recreate the
Gateway with the same Compose files you already use:

```bash
docker compose pull openclaw-gateway openclaw-cli
docker compose stop openclaw-gateway
docker compose up -d openclaw-gateway
```

<Warning>
Do not rerun the setup script just to change the image. It rewrites `.env` from your
current shell and the defaults.
</Warning>

To build an image with a browser, set `OPENCLAW_INSTALL_BROWSER` when you build. Setting it
on a built container does nothing.

```bash
OPENCLAW_IMAGE=openclaw:local OPENCLAW_INSTALL_BROWSER=1 ./scripts/docker/setup.sh
```

| Value            | Installs                                                                                |
| ---------------- | --------------------------------------------------------------------------------------- |
| empty or `0`     | No browser.                                                                             |
| `1`              | Full Chromium and the headless shell.                                                   |
| `chromium`       | Full Chromium only. Your own Playwright scripts must launch with `channel: "chromium"`. |
| `headless-shell` | Headless shell only. Smaller, but no visible window and no Chrome extensions.           |

OpenClaw finds full Chromium by itself, but not the headless shell. For a `headless-shell`
image, find the path inside the container:

```bash
find /home/node/.cache/ms-playwright -type f -name chrome-headless-shell
```

Create a separate headless profile with its own `cdpPort`, and set
`browser.profiles.shell.executablePath` to that path. Do not reuse a full Chromium profile,
because switching can delete its localStorage. See
[Browser configuration](/tools/browser/configuration).

To check that the browser works, connect with `operator.admin`, open **+ → Browser** in the
Chat side panel, and load a page. If it does not start, check:

- `browser.enabled` is on, and you use a local managed profile such as `openclaw`, not an extension, attach-only, or remote-CDP profile.
- `browser.executablePath` and profile paths point to a file inside the container.
- `browser.headless`, the profile, and `OPENCLAW_BROWSER_HEADLESS` do not turn headless mode off.
- No home volume or bind mount covers `/home/node/.cache/ms-playwright` and hides the image's Chromium. Install Chromium in the mounted home, or change the mount.

### Prepare the host directories

Before manual or headless onboarding, create the three directories that Compose
bind-mounts. On rootful Docker Engine, Docker creates missing directories as
`root`, but OpenClaw runs as `node` (UID 1000) and cannot write to them.

Run this on the Docker host. If you set custom paths in the Compose `.env` file
rather than exporting them in your shell, use those paths for the corresponding
assignments below. The shell does not read Compose's `.env` file.

```bash
config_dir="${OPENCLAW_CONFIG_DIR:-$HOME/.openclaw}"
workspace_dir="${OPENCLAW_WORKSPACE_DIR:-$HOME/.openclaw/workspace}"
secrets_dir="${OPENCLAW_AUTH_PROFILE_SECRET_DIR:-$HOME/.openclaw-auth-profile-secrets}"
mkdir -p -- "$config_dir" "$workspace_dir" "$secrets_dir"
```

On rootful Linux, if your host UID differs from 1000 or Docker already created
the directories as `root`, make all three writable by UID 1000. For fresh,
dedicated state directories, change only the directories themselves:

```bash
sudo chown 1000:1000 -- "$config_dir" "$workspace_dir" "$secrets_dir"
```

If you bind-mount an existing project as the workspace, grant UID 1000 write
access to the workspace directory without changing ownership of its project files.

### Headless bootstrap

For unattended setup, put the provider, Gateway, and channel credentials in the Compose `.env` file:

```bash
OPENAI_API_KEY=<provider-key>
OPENCLAW_GATEWAY_TOKEN=<gateway-token>
TELEGRAM_BOT_TOKEN=<bot-token>
```

[Prepare the host directories](/install/docker#prepare-the-host-directories),
then run onboarding, add the channel, and start the Gateway:

```bash
docker compose run -T --rm --no-deps --entrypoint node openclaw-gateway \
  dist/index.js onboard --non-interactive --accept-risk --skip-health \
  --mode local \
  --auth-choice openai-api-key \
  --secret-input-mode ref \
  --gateway-auth token \
  --gateway-token-ref-env OPENCLAW_GATEWAY_TOKEN \
  --skip-channels \
  --no-install-daemon
docker compose run -T --rm --no-deps --entrypoint node openclaw-gateway \
  dist/index.js channels add --channel telegram --use-env
docker compose up -d openclaw-gateway
```

Keep `TELEGRAM_BOT_TOKEN` in `.env` afterwards. `--use-env` does not copy the token into `openclaw.json`, so the running Gateway needs the variable.

See [`openclaw channels`](/cli/channels) for credential-flag alternatives and other channel plugins.

### Manual flow

[Prepare the host directories](/install/docker#prepare-the-host-directories),
then build the image and run onboarding:

```bash
BUILD_GIT_COMMIT="$(git rev-parse HEAD)"
BUILD_TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
docker build \
  --build-arg "GIT_COMMIT=${BUILD_GIT_COMMIT}" \
  --build-arg "OPENCLAW_BUILD_TIMESTAMP=${BUILD_TIMESTAMP}" \
  -t openclaw:local -f Dockerfile .
docker compose run --rm --no-deps --entrypoint node openclaw-gateway \
  dist/index.js onboard --mode local --no-install-daemon
docker compose run --rm --no-deps --entrypoint node openclaw-gateway \
  dist/index.js config set --batch-json '[{"path":"gateway.mode","value":"local"},{"path":"gateway.bind","value":"lan"}]'
docker compose up -d openclaw-gateway
```

The build arguments let the About screen show the commit and build time.
`scripts/docker/setup.sh` passes them for you.

<Note>
Run `docker compose` from the repo root. If you enabled `OPENCLAW_EXTRA_MOUNTS` or `OPENCLAW_HOME_VOLUME`, the setup script writes `docker-compose.extra.yml`; include it after any `docker-compose.override.yml` you maintain yourself, e.g. `-f docker-compose.yml -f docker-compose.override.yml -f docker-compose.extra.yml`.
</Note>

### Upgrading container images

<a id="windows-drive-bind-mounts" />

Pull the new image and recreate the container. `openclaw update` does not work inside the
official image.

1. [Back up](/install/backups) the state. A newer Gateway migrates state when it starts, usually without saving a copy. To go back, you need the matching backup as well as the old image.
2. Stop the old container before you start the new one. Use the same Compose files as your running deployment:

   ```bash
   docker compose pull openclaw-gateway openclaw-cli
   docker compose stop openclaw-gateway
   docker compose up -d openclaw-gateway
   ```

3. Check the result:

   ```bash
   docker compose run --rm openclaw-cli doctor --json
   ```

Run only one Gateway per state volume. In Docker Swarm, use `replicas: 1`,
`update_config.order: stop-first`, and `rollback_config.order: stop-first`. In Kubernetes,
use `replicas: 1` and the `Recreate` strategy, as the
[provided manifest](/install/kubernetes) does.

**If the Gateway keeps restarting or exits with code `78`**, check the Gateway logs.
An invalid config can cause the same exit code as a failed state migration.

With Compose, a Gateway restart can interrupt `openclaw-cli` before Doctor reports
the problem. Stop the Gateway and run Doctor in a one-off container instead.
Doctor can restore the last-known-good config. Review the result before restarting.

```bash
docker compose stop openclaw-gateway
docker compose run --rm --no-deps --entrypoint node \
  openclaw-gateway openclaw.mjs doctor --fix
```

For a syntax error, fix the file named in Doctor's error message. For example, if Doctor
reports `Failed to parse include file: ./agents.json5`, edit `agents.json5`, not
`openclaw.json`. Then validate the config:

```bash
docker compose run --rm --no-deps --entrypoint node \
  openclaw-gateway openclaw.mjs config validate
```

Once the problem is resolved, run `docker compose up -d openclaw-gateway`.

Without Compose, stop the Gateway and wait until its container or pod is gone.
Run Doctor with the same image, mounts, and environment:

```bash
docker run --rm -v <openclaw-state>:/home/node/.openclaw <image> openclaw doctor --fix
podman run --rm -v <openclaw-state>:/home/node/.openclaw <image> openclaw doctor --fix
```

If your container sets `OPENCLAW_STATE_DIR` or `OPENCLAW_CONFIG_PATH`, pass the same values with
`-e` and use the same mount paths. Otherwise Doctor can use the wrong state directory or config.

In Kubernetes, run it in a one-off Job that mounts the same PVC and sets the same environment.
When Doctor finishes, start one Gateway again.

- If the old container stopped abruptly, a new one can wait up to 90 seconds before it [takes over](/gateway/gateway-lock#container-restarts-and-replacements).
- Do not delete state, lock, or backup files to clear an error.
- Doctor saves `<database>.pre-startup-migration-<id>.bak` copies next to the databases. Keep them until you no longer need to roll back, then remove them with [`openclaw update cleanup`](/cli/update). Restore `.scoped.bak` files only with [`openclaw database restore-migration-backup`](/reference/database-schemas/versioning#declared-migration-backup-scopes).

| Problem                                               | Fix                                                                                      |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `EROFS`                                               | The mount named in the error is read-only. Make it writable.                             |
| Permission error on state                             | Give the container user (UID 1000) write access.                                         |
| `ENOENT` on a Windows drive with WSL2                 | Use a named volume or a WSL ext4 path instead of a Windows-drive bind mount.             |
| Migration fails on a FUSE share such as Unraid `shfs` | Stop the Gateway and mount the same data through its native path, such as the pool path. |
| Exclusive file creation is not supported              | Stop the Gateway, back up, and move the state to a local filesystem.                     |

### Read-only container root

A read-only container root still needs writable storage. For example, with `HOME=/state` and
`OPENCLAW_STATE_DIR=/state`:

| Path                                       | Purpose                              | Storage                    |
| ------------------------------------------ | ------------------------------------ | -------------------------- |
| `/state`                                   | Databases, credentials, and locks    | Persistent volume          |
| Each agent workspace, such as `/workspace` | Agent files                          | Persistent volume          |
| `/state/.cache`, or `XDG_CACHE_HOME`       | Temporary database snapshots         | Volume or tmpfs            |
| `/tmp`                                     | Temporary files                      | tmpfs                      |
| `/state.update-captures`                   | Copies of state from before a repair | Separate persistent volume |

- The container user must be able to create files in each location. Mount directories, not single database files.
- `/state.update-captures` is beside `/state`, not inside it, so it needs its own mount. It contains credentials. Normal backups leave it out.
- Plugins can need more writable mounts.

For a read-only config file, set these in both the Gateway and CLI containers:

```bash
OPENCLAW_CONFIG_PATH=/run/config/openclaw.json
OPENCLAW_CONFIG_READONLY=1
```

Doctor cannot fix a read-only config. Fix it where you manage it, then restart. See
[Externally managed config](/cli/config#externally-managed-config).

### Source-built images with selected plugins

<a id="build-from-an-offline-installed-runtime" />

Set `OPENCLAW_EXTENSIONS` to the plugin ids to compile into your image:

```bash
OPENCLAW_IMAGE=openclaw:local OPENCLAW_EXTENSIONS=diffs,diffs-language-pack ./scripts/docker/setup.sh
```

The build fails for an unknown id. If a plugin declares `requiresPlugins`, list those
plugins too, unless the image already bundles them.

To build and push an image for several platforms:

```bash
SOURCE_SHA="$(git rev-parse HEAD)"
BUILD_TIMESTAMP="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
IMAGE="registry.example.com/fakeco/openclaw-slack"

docker buildx build \
  --platform linux/amd64,linux/arm64 \
  --build-arg "GIT_COMMIT=${SOURCE_SHA}" \
  --build-arg "OPENCLAW_BUILD_TIMESTAMP=${BUILD_TIMESTAMP}" \
  --build-arg "OPENCLAW_EXTENSIONS=slack" \
  --provenance=mode=max \
  --sbom=true \
  --tag "${IMAGE}:${SOURCE_SHA}" \
  --push \
  .
docker buildx imagetools inspect "${IMAGE}:${SOURCE_SHA}"
```

Deploy the `sha256` digest that `inspect` prints, not the tag. For one local platform, use
`--platform linux/arm64 --load` or `--platform linux/amd64 --load`, without `--provenance`
and `--sbom`.

To test plugin source in a packaged image, mount it over the packaged source. Restart the
Gateway after you change a mount:

```bash
OPENCLAW_EXTRA_MOUNTS=/path/to/fork/extensions/synology-chat:/app/extensions/synology-chat:ro
```

### Observability

OpenTelemetry export needs no published port. Official images already bundle `diagnostics-otel`. To include it in an image you build:

```bash
export OPENCLAW_EXTENSIONS="diagnostics-otel"
export OTEL_EXPORTER_OTLP_ENDPOINT="http://otel-collector:4318"
export OTEL_SERVICE_NAME="openclaw-gateway"
./scripts/docker/setup.sh
```

To turn it on, allow and enable the `diagnostics-otel` plugin in config, then set `diagnostics.otel.enabled=true`. See [OpenTelemetry export](/gateway/opentelemetry). Collector auth headers go through `diagnostics.otel.headers`, not Docker environment variables.

Prometheus metrics reuse the already-published Gateway port. Install `@openclaw/diagnostics-prometheus`, enable the `diagnostics-prometheus` plugin, then scrape:

```text
http://<gateway-host>:18789/api/diagnostics/prometheus
```

The route needs Gateway authentication. Do not expose it without authentication through a reverse proxy. See [Prometheus metrics](/gateway/prometheus).

### Health checks

Container check endpoints (no auth required):

```bash
curl -fsS http://127.0.0.1:18789/healthz   # liveness
curl -fsS http://127.0.0.1:18789/startupz  # startup and traffic admission
curl -fsS http://127.0.0.1:18789/readyz    # deep, channel-aware readiness
```

The image's built-in `HEALTHCHECK` uses `/healthz` and also works with Gateway TLS.
Use `/startupz` for orchestrator startup and readiness checks. `/readyz` also fails when a channel account fails, so use it only for monitoring that should catch that. See [Health checks](/gateway/health#http-probes) for response details.

Authenticated deep health snapshot:

```bash
docker compose exec openclaw-gateway sh -lc 'node dist/index.js gateway health --token "$OPENCLAW_GATEWAY_TOKEN"'
```

## Detailed topics

<a id="environment-variables" />
<a id="lan-vs-loopback" />
<a id="host-local-providers" />
<a id="claude-cli-backend-in-docker" />
<a id="bonjour-%2F-mdns" />
<a id="bonjour-/-mdns" />
<a id="storage-and-persistence" />
<a id="clawdock-migration" />
<a id="enable-agent-sandbox-for-docker-gateway" />
<a id="automation-ci-non-interactive" />
<a id="shared-network-security-note" />
<a id="docker-desktop-dns-failures-in-openclaw-cli" />
<a id="permissions-and-eacces" />
<a id="faster-rebuilds" />
<a id="power-user-container-options" />
<a id="openai-codex-oauth-headless-docker" />
<a id="base-image-metadata" />
<a id="image-contents-and-security-scanning" />
<a id="weekly-image-refreshes" />
<a id="running-on-a-vps%3F" />
<a id="running-on-a-vps" />
<a id="agent-sandbox" />
<a id="quick-enable" />
<a id="troubleshooting" />
<a id="image-missing-or-sandbox-container-not-starting" />
<a id="permission-errors-in-sandbox" />
<a id="custom-tools-not-found-in-sandbox" />
<a id="oom-killed-during-image-build-exit-137" />
<a id="unauthorized-or-pairing-required-in-control-ui" />
<a id="gateway-target-shows-ws-172-x-x-x-or-pairing-errors-from-docker-cli" />

<CardGroup cols={2}>
  <Card title="Environment variables" href="/install/docker/environment-variables" icon="gear">
    The full variable table, apt/pip build extras, and build-memory tuning.
  </Card>
  <Card title="Networking and storage" href="/install/docker/networking-and-storage" icon="server">
    LAN vs loopback, host.docker.internal, Claude CLI, Bonjour, and mounted state.
  </Card>
  <Card title="Compose operations" href="/install/docker/compose-operations" icon="terminal">
    Day-to-day commands, permission and DNS fixes, and image refreshes.
  </Card>
  <Card title="Sandbox and troubleshooting" href="/install/docker/sandbox-and-troubleshooting" icon="shield">
    Turn on the agent sandbox and fix common Docker problems.
  </Card>
</CardGroup>

## Related

- [Install Overview](/install) — all installation methods
- [Podman](/install/podman) — Podman alternative to Docker
- [Kubernetes](/install/kubernetes) — a minimal Kustomize starting point for running the Gateway on a cluster
- [Ansible](/install/ansible) — automated server deployment with Tailscale VPN and firewall isolation
- [Cloudflare Containers](/install/cloudflare) — experimental Worker plus container deployment with Litestream backups to R2
- [Updating](/install/updating) — keeping OpenClaw up to date
- [Configuration](/gateway/configuration) — Gateway configuration after install
