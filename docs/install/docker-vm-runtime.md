---
summary: "Shared Docker VM runtime steps for long-lived OpenClaw Gateway hosts"
doc-schema-version: 1
read_when:
  - You are deploying OpenClaw on a cloud VM with Docker
  - You need the shared setup, binary bake, persistence, and update flow
title: "Docker VM runtime"
---

Set up OpenClaw with Docker on a cloud VM. First follow a provider guide, such as
[GCP](/install/gcp) or [Hetzner](/install/hetzner), to create the VM, firewall, and SSH
access.

## Before you begin

You need:

- A Debian or Ubuntu VM with Docker Engine and Docker Compose v2
- At least 6 GB RAM for a source image build; smaller hosts should use the
  official pre-built image below
- Provider and model credentials for onboarding
- An SSH-only or otherwise restricted provider firewall; do not expose the
  Gateway port directly to the public Internet

From the VM:

```bash
git clone --single-branch --filter=blob:none --config maintenance.auto=false https://github.com/openclaw/openclaw.git
cd openclaw
docker --version
docker compose version
```

## Prepare persistent host state

By default, state is stored in the VM user's home:

```bash
export OPENCLAW_CONFIG_DIR="$HOME/.openclaw"
export OPENCLAW_WORKSPACE_DIR="$HOME/.openclaw/workspace"
export OPENCLAW_AUTH_PROFILE_SECRET_DIR="$HOME/.openclaw-auth-profile-secrets"
```

To use a data disk, change these paths before setup. Back up all three directories.

<Warning>
OAuth tokens are stored as plaintext in `OPENCLAW_CONFIG_DIR`. Protect the directory and its
backups like credentials.
</Warning>

Use a local disk, not an NFS, SMB, or CIFS mount. See
[storage and persistence](/install/docker/networking-and-storage#storage-and-persistence).

<a id="build-and-launch" />

## Run the maintained Docker setup

```bash
./scripts/docker/setup.sh
```

The script builds `openclaw:local`, runs onboarding, generates a Gateway token in `.env`, and
starts the Gateway.

To use an official prebuilt image instead of building from source:

```bash
export OPENCLAW_IMAGE="ghcr.io/openclaw/openclaw:latest"
./scripts/docker/setup.sh
```

For unattended setup, extra mounts, and sandboxes, see the [Docker guide](/install/docker).

<Warning>
Containers need `OPENCLAW_GATEWAY_BIND=lan`, so keep the published port private with the
cloud firewall. Reach it through the SSH tunnel from the provider guide.
</Warning>

## Bake required binaries into the image

Anything you install in a running container is lost when the container is recreated. Add
every binary a skill needs to the image.

For Debian packages, set:

```bash
export OPENCLAW_IMAGE_APT_PACKAGES="socat"
```

For downloaded binaries such as `gog` (Gmail), `goplaces` (Google Places), or `wacli`
(WhatsApp), add the install commands to the last stage of the repo-root `Dockerfile`, just
before `USER node`. Leave the rest of the file as it is. Use versioned download URLs, check
their checksums, and pick `arm64` files on ARM VMs.

Rebuild the customized image without repeating onboarding:

```bash
OPENCLAW_SKIP_ONBOARDING=1 ./scripts/docker/setup.sh
```

If the build fails with `Killed` or exit code 137 during dependency installation
or bundling, the VM is out of memory. Resize it before retrying.

Verify baked binaries:

```bash
docker compose exec openclaw-gateway which gog
```

## Verify and administer the Gateway

```bash
docker compose ps
docker compose logs --tail=100 openclaw-gateway
curl -fsS http://127.0.0.1:18789/healthz
docker compose run --rm openclaw-cli dashboard --no-open
```

A 200 response from `/healthz` means the Gateway is listening. If the Control UI asks for
device approval:

```bash
docker compose run --rm openclaw-cli devices list
docker compose run --rm openclaw-cli devices approve <requestId>
```

## What persists where

| Component            | Container location                  | Persistence mechanism       | Notes                                                                                      |
| -------------------- | ----------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------ |
| Gateway state/config | `/home/node/.openclaw/`             | `OPENCLAW_CONFIG_DIR` mount | Includes `openclaw.json`, shared state, and installed plugin package roots                 |
| Agent workspace      | `/home/node/.openclaw/workspace/`   | Workspace mount             | Code and agent artifacts                                                                   |
| Channel credentials  | `/home/node/.openclaw/credentials/` | Config mount                | Channel credential material                                                                |
| Model auth profiles  | `/home/node/.openclaw/`             | Config mount                | Shared `state/openclaw.sqlite`; agent-local `agents/<agentId>/agent/openclaw-agent.sqlite` |
| Auth-profile key     | `/home/node/.config/openclaw/`      | Secret-directory mount      | Recovery key for older encrypted credentials                                               |
| Skill state          | `/home/node/.openclaw/skills/`      | Config mount                | Skill-level state                                                                          |
| External binaries    | `/usr/local/bin/`                   | Docker image                | Must be baked at build time                                                                |
| Node and OS packages | Container filesystem                | Docker image                | Rebuilt with the image; do not install at runtime                                          |
| Docker container     | Ephemeral                           | Restartable                 | Safe to replace after mounted state is verified                                            |

## Common pitfall: never file-bind `openclaw.json`

Mount the state **as a directory**, never as a single file. The repo's
`docker-compose.yml` already does this:

```yaml
# Supported: whole state directory.
- "${OPENCLAW_CONFIG_DIR:-${HOME:-/tmp}/.openclaw}:/home/node/.openclaw"
```

```yaml
# Unsupported: single-file bind. Do not use this.
# - "./openclaw.json:/home/node/.openclaw/openclaw.json"
```

With a single-file mount, the container can keep reading the old config after you save a
new one on the host.

<a id="updates" />

## Update OpenClaw

For a source-built image:

```bash
git pull --ff-only
docker compose stop openclaw-gateway
OPENCLAW_SKIP_ONBOARDING=1 ./scripts/docker/setup.sh
docker compose run --rm openclaw-cli doctor --json
```

Back up before you update, and always stop the old container before the new one starts. The
setup script rewrites `.env` from your shell, so first export the same `OPENCLAW_*` values you
used for the original setup.

For a prebuilt image, set `OPENCLAW_IMAGE` to the new tag or digest first. If the Gateway
does not start, see [Upgrading container images](/install/docker#upgrading-container-images).

If you turned on the Docker sandbox with `setup.sh`, keep `.env` and
`docker-compose.sandbox.yml`, and leave `OPENCLAW_SANDBOX` unset. `OPENCLAW_SANDBOX=0` turns
sandboxing off.

## Related

- [Docker](/install/docker)
- [Podman](/install/podman)
