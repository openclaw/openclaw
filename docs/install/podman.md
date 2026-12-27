---
summary: "Run OpenClaw in a rootless Podman container"
read_when:
  - You want a containerized gateway with Podman instead of Docker
title: "Podman"
---

Run the OpenClaw Gateway in a rootless Podman container, managed by your current non-root user.

Your host `openclaw` CLI controls the container with `openclaw --container <name> ...`. State stays on the host under `~/.openclaw` by default.

## Prerequisites

- **Podman** in rootless mode, plus its init helper `catatonit`. On minimal Debian/Ubuntu hosts: `sudo apt-get install podman catatonit`. With Podman Machine, the helper must be inside the machine.
- **OpenClaw CLI** installed on the host
- **Optional:** `systemd --user` if you want Quadlet-managed auto-start
- **Optional:** `sudo`, to start the service at boot on a headless host

## Quick start

<Steps>
  <Step title="One-time setup">
    From the repo root, run `./scripts/podman/setup.sh`.

    This builds `openclaw:local` in your rootless Podman store (or pulls `OPENCLAW_IMAGE` / `OPENCLAW_PODMAN_IMAGE` if set), creates `~/.openclaw/openclaw.json` with `gateway.mode: "local"` if missing, and creates `~/.openclaw/.env` with a generated `OPENCLAW_GATEWAY_TOKEN` if missing.

    Optional build-time env vars:

    | Var | Effect |
    | --- | --- |
    | `OPENCLAW_IMAGE` / `OPENCLAW_PODMAN_IMAGE` | Use an existing/pulled image instead of building `openclaw:local` |
    | `OPENCLAW_IMAGE_APT_PACKAGES` | Install extra apt packages during image build (also accepts legacy `OPENCLAW_DOCKER_APT_PACKAGES`) |
    | `OPENCLAW_IMAGE_PIP_PACKAGES` | Install extra Python packages during image build; pin versions and use only package indexes you trust |
    | `OPENCLAW_EXTENSIONS` | Compile/package supported selected plugins and install their runtime dependencies |
    | `OPENCLAW_INSTALL_BROWSER` | Pre-install Chromium and Xvfb for browser automation (set to `1`) |

    For Quadlet-managed setup instead (Linux + systemd user services only):

    ```bash
    ./scripts/podman/setup.sh --quadlet
    ```

    Or set `OPENCLAW_PODMAN_QUADLET=1`.

  </Step>

  <Step title="Start the Gateway container">
    ```bash
    ./scripts/run-openclaw-podman.sh launch
    ```

    Starts the container as your current uid/gid with `--userns=keep-id` and bind-mounts your OpenClaw state into the container.

  </Step>

  <Step title="Run onboarding inside the container">
    ```bash
    ./scripts/run-openclaw-podman.sh launch setup
    ```

    Then open `http://127.0.0.1:18789/` and use the token from `~/.openclaw/.env`.

    Set up model auth during onboarding with an Anthropic API key or OpenAI Codex login. The container cannot use host CLI logins in `~/.claude` or `~/.codex`.

  </Step>

  <Step title="Manage the running container from the host CLI">
    ```bash
    export OPENCLAW_CONTAINER=openclaw
    ```

    Then normal `openclaw` commands run inside that container automatically:

    ```bash
    openclaw dashboard --no-open
    openclaw gateway status --deep   # includes extra service scan
    openclaw doctor
    openclaw channels login --channel whatsapp   # link WhatsApp
    ```

    On macOS, Podman machine may make the browser appear non-local to the gateway. If the Control UI reports device-auth errors after launch, use the Tailscale guidance in [Podman and Tailscale](#podman-and-tailscale).

  </Step>
</Steps>

The manual launcher passes only selected keys from `~/.openclaw/.env` to the container, not the whole file.

## Agent sandbox backend

This page runs the Gateway itself in Podman. To run agent sandboxes in Podman, set `agents.defaults.sandbox.backend: "podman"`. It uses the same `agents.defaults.sandbox.docker.*` container settings as Docker. Browser sandboxes need Docker.

See [Sandboxing](/gateway/sandboxing#podman-backend) for the config example and image-build command.

## Podman and Tailscale

- Keep the Podman publish host at `127.0.0.1`.
- Prefer host-managed `tailscale serve` over `openclaw gateway --tailscale serve`.
- On macOS, if local browser device-auth context is unreliable, use Tailscale access instead of ad hoc local tunnel workarounds.

See [Tailscale](/gateway/tailscale) for HTTPS and remote browser access.

## Reaching model servers on the host

Inside the container, `127.0.0.1` is the container itself. To use a model server running on the host (llama.cpp, LM Studio, Ollama, vLLM, or any OpenAI-compatible endpoint), map the host-gateway alias:

```bash
--add-host=host.docker.internal:host-gateway   # manual podman run
AddHost=host.docker.internal:host-gateway      # Quadlet
```

Recent Podman versions also provide `host.containers.internal` automatically. Reference the host server as `http://host.docker.internal:<port>/v1` (or `http://host.containers.internal:<port>/v1`) in the provider `baseUrl`.

<Note>
With rootless Podman's default networking, the alias usually resolves to the link-local address `169.254.1.2`, and model requests fail with `Blocked: resolves to private/internal/special-use IP address`. Two fixes:

- Prefer the host's LAN or tailnet IP as the provider `baseUrl` (for example `http://192.168.1.10:8080/v1`). A tailnet `100.x` address also needs a credential; a placeholder such as `apiKey: "local"` works.
- Or keep the alias and opt in per provider with `models.providers.<id>.request.allowPrivateNetwork: true`.
</Note>

See [Local models](/gateway/local-models) for provider configuration and [Docker networking, providers, and storage](/install/docker/networking-and-storage) for the Docker equivalent.

## Systemd (Quadlet, optional)

If you ran `./scripts/podman/setup.sh --quadlet`, setup installs a Quadlet file at `~/.config/containers/systemd/openclaw.container`.

| Action | Command                                    |
| ------ | ------------------------------------------ |
| Start  | `systemctl --user start openclaw.service`  |
| Stop   | `systemctl --user stop openclaw.service`   |
| Status | `systemctl --user status openclaw.service` |
| Logs   | `journalctl --user -u openclaw.service -f` |

After editing the Quadlet file:

```bash
systemctl --user daemon-reload
systemctl --user restart openclaw.service
```

For boot persistence on SSH/headless hosts, enable lingering for your current user:

```bash
sudo loginctl enable-linger "$(whoami)"
```

The Quadlet publishes `127.0.0.1` ports `18789` (gateway) and `18790` (bridge), and restarts on failure. It reads `~/.openclaw/.env`, but ignores the manual launcher's Podman variables below. For other ports, a different publish host, or extra container flags, use the manual launcher or edit the Quadlet file, then reload and restart.

Update the Quadlet by replacing the image. Do not copy its `OPENCLAW_NO_RESPAWN` setting into a host service.

<Note>
Keep the generated `--bind lan`. With `loopback` or `tailnet`, the Gateway listens only inside the container and published ports cannot reach it, even though startup logs report ready. Limit exposure with the published ports instead. If you need a raw address, use `gateway.bind: "custom"` with `gateway.customBindHost: "0.0.0.0"`.
</Note>

## Config, env, and storage

- **Config dir:** `~/.openclaw`
- **Workspace dir:** `~/.openclaw/workspace`
- **Token file:** `~/.openclaw/.env`
- **Launch helper:** `./scripts/run-openclaw-podman.sh`

The container mounts `OPENCLAW_CONFIG_DIR` at `/home/node/.openclaw` and `OPENCLAW_WORKSPACE_DIR` at `/home/node/.openclaw/workspace`, so config, auth, sessions, and workspace survive container replacement.

Setup adds `127.0.0.1` and `localhost` on the published port to `gateway.controlUi.allowedOrigins`. If you set `gateway.publicOrigin` and leave `allowedOrigins` unset, setup does not write the list; the launcher still allows the local addresses if the port is published on localhost (the default) and the auth mode is not `trusted-proxy`.

Environment variables for the manual launcher (keep them in `~/.openclaw/.env`):

| Var                                        | Default          | Effect                                 |
| ------------------------------------------ | ---------------- | -------------------------------------- |
| `OPENCLAW_PODMAN_CONTAINER`                | `openclaw`       | Container name                         |
| `OPENCLAW_PODMAN_IMAGE` / `OPENCLAW_IMAGE` | `openclaw:local` | Image to run                           |
| `OPENCLAW_PODMAN_GATEWAY_HOST_PORT`        | `18789`          | Host port mapped to container `18789`  |
| `OPENCLAW_PODMAN_BRIDGE_HOST_PORT`         | `18790`          | Host port mapped to container `18790`  |
| `OPENCLAW_PODMAN_PUBLISH_HOST`             | `127.0.0.1`      | Host interface for published ports     |
| `OPENCLAW_GATEWAY_BIND`                    | `lan`            | Gateway bind mode inside the container |
| `OPENCLAW_PODMAN_USERNS`                   | `keep-id`        | `keep-id`, `auto`, or `host`           |

If you use a non-default `OPENCLAW_CONFIG_DIR` or `OPENCLAW_WORKSPACE_DIR`, set the same variables for both `./scripts/podman/setup.sh` and later `./scripts/run-openclaw-podman.sh launch` commands. The launcher does not save them.

## Upgrading images

After you rebuild or pull a new image, restart the container or Quadlet service.
The first startup on a new version repairs state and plugins before reporting ready.

If the gateway exits instead, run `openclaw doctor --fix` once with the same image
and state, then restart the gateway:

```bash
OPENCLAW_CONFIG_DIR="${OPENCLAW_CONFIG_DIR:-$HOME/.openclaw}"
OPENCLAW_WORKSPACE_DIR="${OPENCLAW_WORKSPACE_DIR:-$OPENCLAW_CONFIG_DIR/workspace}"
OPENCLAW_PODMAN_IMAGE="${OPENCLAW_PODMAN_IMAGE:-${OPENCLAW_IMAGE:-openclaw:local}}"

podman run --rm -it \
  --userns=keep-id \
  --user "$(id -u):$(id -g)" \
  -e HOME=/home/node \
  -e NPM_CONFIG_CACHE=/home/node/.openclaw/.npm \
  -v "$OPENCLAW_CONFIG_DIR:/home/node/.openclaw:rw" \
  -v "$OPENCLAW_WORKSPACE_DIR:/home/node/.openclaw/workspace:rw" \
  "$OPENCLAW_PODMAN_IMAGE" \
  openclaw doctor --fix
```

On SELinux hosts, add `,Z` to both bind mounts if Podman blocks access to the
mounted state.

After restarting on the new image, run a read-only check from the host:

```bash
export OPENCLAW_CONTAINER=openclaw
openclaw doctor --json
```

## Useful commands

- **Container logs:** `podman logs -f openclaw`
- **Stop container:** `podman stop openclaw`
- **Remove container:** `podman rm -f openclaw`
- **Open dashboard URL from host CLI:** `openclaw dashboard --no-open`
- **Health/status via host CLI:** `openclaw gateway status --deep` (RPC check + extra service scan)

## Troubleshooting

- **Token generation fails:** Setup needs a working `openssl`, Python, or `od`. Repair the command named in the error and retry.
- **Init executable missing (`lookup init binary` / `container-init binary not found on the host`):** Install `catatonit` on the Podman host, or fix `init_path`/`helper_binaries_dir` in `containers.conf`. Installing it inside the image does not help. See [Host init prerequisite](/gateway/sandboxing/podman-backend#host-init-prerequisite).
- **Permission denied (EACCES) on config or workspace:** Your current user must own the host paths. One-off `podman run` commands on the same state need `--userns=keep-id` and `--user "$(id -u):$(id -g)"`.
- **Gateway start blocked (missing `gateway.mode=local`):** Set `gateway.mode="local"` in `~/.openclaw/openclaw.json`. `scripts/podman/setup.sh` creates this if missing.
- **Published port unreachable but startup logs report `ready`:** The gateway bound to loopback only. Use `--bind lan`; see [Systemd (Quadlet)](#systemd-quadlet-optional).
- **Config changes rejected with `cannot verify Gateway ownership from this process`:** Change config from inside the running container: `openclaw --container openclaw config ...` or `podman exec openclaw ...`. A separate one-off container is rejected. Stop the old container before starting a replacement; after an abrupt stop, the new one can [wait for a short timeout](/gateway/gateway-lock#container-restarts-and-replacements).
- **SELinux blocks bind mounts:** The launcher adds `:Z` for you on Linux when SELinux is active.
- **SELinux relabel fails on a bind mount (`failed to change selinux label: insufficient permissions`):** Rootless Podman cannot relabel root-owned host directories such as `/var/log/journal`. Mount them with plain `ro` and no `:Z`. If reading still fails, give the container an SELinux policy that allows it, or remove the mount.
- **Container keeps restarting after an image update:** Run the one-off `openclaw doctor --fix` command in [Upgrading images](#upgrading-images), then start the gateway again.
- **Container CLI commands hit the wrong target:** Use `openclaw --container <name> ...` or export `OPENCLAW_CONTAINER=<name>`.
- **`openclaw update` fails with `--container`:** Expected. Rebuild or pull the image, then restart the container or the Quadlet service.
- **Quadlet service does not start:** Run `systemctl --user daemon-reload`, then `systemctl --user start openclaw.service`. On headless systems, also enable lingering as shown above.
- **`Agent exec isolation unavailable` warning at startup:** Expected in rootless Podman and Quadlet containers, even with `Delegate=yes` and `DelegateSubgroup=gateway` on the host unit. Inside the container's private, read-only cgroup namespace (`0::/`), the host service's `.service/gateway` delegation is not exposed, so the Gateway continues with shared sampled memory protection. See [Agent exec resource isolation](/platforms/linux#agent-exec-resource-isolation).

## Related

- [Docker](/install/docker)
- [Sandboxing](/gateway/sandboxing#podman-backend)
- [Gateway background process](/gateway/background-process)
- [Gateway troubleshooting](/gateway/troubleshooting)
