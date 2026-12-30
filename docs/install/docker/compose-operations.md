---
summary: "Day-to-day Compose commands, common fixes, and how published images are refreshed"
read_when:
  - You removed ClawDock and need the plain Compose commands
  - You hit EACCES, DNS, or rebuild problems
  - You want to know how the published images are refreshed
title: "Docker Compose operations and image maintenance"
sidebarTitle: "Compose operations"
---

Run a Docker deployment day to day. Part of the [Docker](/install/docker) guide.

## Compose commands

Run commands from the directory with your `docker-compose.yml`. **Use the same Compose
files in the same order every time**, or you lose mounts and settings. Compose loads
`docker-compose.override.yml` by itself only when you do not pass `-f`. If your deployment
uses all four files:

```bash
docker compose -f docker-compose.yml -f docker-compose.override.yml \
  -f docker-compose.extra.yml -f docker-compose.sandbox.yml ps
```

Leave out files you do not use, and add your `-f` options to the commands below. See
[Manual flow](/install/docker#manual-flow) for extra mounts.

| Task             | Command                                                            |
| ---------------- | ------------------------------------------------------------------ |
| Start            | `docker compose up -d openclaw-gateway`                            |
| Stop the stack   | `docker compose down`                                              |
| Restart          | `docker compose restart openclaw-gateway`                          |
| Container status | `docker compose ps`                                                |
| Follow logs      | `docker compose logs -f openclaw-gateway`                          |
| Gateway shell    | `docker compose exec openclaw-gateway bash`                        |
| CLI              | `docker compose run --rm openclaw-cli <command>`                   |
| Dashboard URL    | `docker compose run --rm openclaw-cli dashboard --no-open`         |
| List devices     | `docker compose run --rm openclaw-cli devices list`                |
| Approve a device | `docker compose run --rm openclaw-cli devices approve <requestId>` |
| Inspect config   | `docker compose run --rm openclaw-cli config get <path>`           |

Start the gateway before using the shell or CLI commands. For a custom host port,
adjust the printed dashboard URL as described in [Containerized Gateway](/install/docker#containerized-gateway).
Use [Health checks](/install/docker#health-checks) to verify the gateway and
[Update OpenClaw](/install/docker-vm-runtime#update-openclaw) for image updates.

`openclaw-cli` shares the Gateway container's network and process namespace. If you define
your own CLI service, keep both `network_mode: "service:openclaw-gateway"` and
`pid: "service:openclaw-gateway"`. Stopping the Gateway container also stops any running CLI
container. To use the TUI, run `docker compose exec openclaw-gateway openclaw tui`.

After a crash, a new Gateway container can wait up to 90 seconds before it takes over. See
[Container restarts and replacements](/gateway/gateway-lock#container-restarts-and-replacements).

To find the Control UI token, read `OPENCLAW_GATEWAY_TOKEN` in `.env`. `config get` hides
secrets.

### ClawDock migration

ClawDock has been removed. Delete the line that sources `clawdock-helpers.sh` from
`~/.zshrc` or `~/.bashrc`, then start a new shell. Keep your state, `.env`, and volumes.

## Common tasks and fixes

<AccordionGroup>
  <Accordion title="Enable agent sandbox for Docker gateway">
    ```bash
    export OPENCLAW_SANDBOX=1
    ./scripts/docker/setup.sh
    ```

    Custom socket path (e.g. rootless Docker):

    ```bash
    export OPENCLAW_SANDBOX=1
    export OPENCLAW_DOCKER_SOCKET=/run/user/1000/docker.sock
    ./scripts/docker/setup.sh
    ```

    If sandbox setup can't complete, the script sets `agents.defaults.sandbox.mode` to `off`. Never mount the host Docker socket into agent sandbox containers. See [Docker backend](/gateway/sandboxing#docker-backend).

  </Accordion>

  <Accordion title="Automation / CI (non-interactive)">
    Disable Compose pseudo-TTY allocation with `-T`:

    ```bash
    docker compose run -T --rm openclaw-cli gateway probe
    docker compose run -T --rm openclaw-cli devices list --json
    ```

  </Accordion>

  <Accordion title="Shared-network security note">
    The CLI container can reach the Gateway over `127.0.0.1` and can see and signal its processes. Trust it as much as the Gateway. The Compose file drops `NET_RAW`/`NET_ADMIN` and enables `no-new-privileges` on both `openclaw-gateway` and `openclaw-cli`.
  </Accordion>

  <Accordion title="Docker Desktop DNS failures in openclaw-cli">
    On some Docker Desktop setups, commands such as `openclaw plugins install` fail with `EAI_AGAIN`. The override below gives the `openclaw-cli` container its default capabilities back. Use it only for the command that needs it:

    ```bash
    printf '%s\n' \
      'services:' \
      '  openclaw-cli:' \
      '    cap_drop: !reset []' \
      > docker-compose.cli-no-dropped-caps.local.yml

    docker compose -f docker-compose.yml -f docker-compose.cli-no-dropped-caps.local.yml run --rm openclaw-cli plugins install <package>
    ```

  </Accordion>

  <Accordion title="Permissions and EACCES">
    The image runs as `node` (UID 1000). For a first-run permission error, [prepare the host directories](/install/docker#prepare-the-host-directories), including the auth-profile secrets directory. If an existing installation still fails, check the owner and permissions of the specific OpenClaw file or directory named in the error. Do not recursively change ownership of a mounted project.

    `blocked plugin candidate: suspicious ownership (... uid=1000, expected uid=0 or root)` followed by `plugin present but blocked` means the process user does not own the mounted plugin directory. Run as the default uid 1000 and fix the ownership of the bind mount. Only chown `/path/to/openclaw-config/npm` to `root:root` if you intentionally run OpenClaw as root long term.

  </Accordion>

  <Accordion title="Faster rebuilds">
    Extend the repo-root `Dockerfile` instead of writing a shorter one. Its dependency layers stay cached between builds. Keep the pinned base images, the uid 1000 user, `tini`, the health check, and the `/usr/local/bin/openclaw` link.
  </Accordion>

  <Accordion title="Power-user container options">
    The default image runs as non-root `node`. To add more:

    1. **Persist `/home/node`**: `export OPENCLAW_HOME_VOLUME="openclaw_home"`
    2. **Bake system deps**: `export OPENCLAW_IMAGE_APT_PACKAGES="git curl jq"`
    3. **Bake Python deps**: `export OPENCLAW_IMAGE_PIP_PACKAGES="requests==2.32.5 humanize==4.14.0"`
    4. **Bake Playwright Chromium**: `export OPENCLAW_INSTALL_BROWSER=1`, or use the official `-browser` image tag
    5. **Persist browser downloads and caches**: use `OPENCLAW_HOME_VOLUME` or `OPENCLAW_EXTRA_MOUNTS`. OpenClaw auto-detects the image's Playwright-managed Chromium on Linux.

  </Accordion>

  <Accordion title="OpenAI Codex OAuth (headless Docker)">
    If you pick OpenAI Codex OAuth in the wizard, it opens a browser URL. In Docker or headless setups, copy the full redirect URL you land on and paste it back into the wizard to finish auth.
  </Accordion>

  <Accordion title="Base image metadata">
    The runtime image uses `node:24.24.0-trixie-slim` (Debian 13), with `tini` as PID 1. It publishes [OCI annotations](https://github.com/opencontainers/image-spec/blob/main/annotations.md) including `org.opencontainers.image.base.name` and `org.opencontainers.image.source`.
  </Accordion>
</AccordionGroup>

## CLI invocations against the Gateway

CLI commands use the same CPU, memory, and state as the Gateway. For routine health checks,
use the [HTTP probes](/install/docker#health-checks) instead of polling the CLI.

## Stop grace period

The Gateway can need up to 325 seconds to save its state and stop. It does not wait for
active replies to finish. If Docker stops it sooner, cleanup can be cut short. Add this to
your Compose configuration:

```yaml
services:
  openclaw-gateway:
    stop_grace_period: 340s
```

## Image contents and security scanning

Images contain production Node.js dependencies and current Debian security updates. The `-browser` variant adds the Chromium version from its Playwright release.

Scanner totals can include Debian findings that the distribution marks `wont-fix`. To rebuild locally against current base and package metadata, run `docker build --pull -t openclaw:local .`.

## Weekly image refreshes

The `latest*`, `main*`, and `extended-stable*` moving tags are rebuilt weekly from the same release source, with current OS security updates. Beta images are not.

Each refresh also publishes a dated tag such as `2026.8.1-r20260820` (plus `-slim` and `-browser` variants). Version tags and dated `-rYYYYMMDD` tags never change. Pin one when you do not want to follow a moving tag.

## Running on a VPS?

See [Hetzner (Docker VPS)](/install/hetzner) and [Docker VM Runtime](/install/docker-vm-runtime) for VM deployment steps.
