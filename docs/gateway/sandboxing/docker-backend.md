---
summary: "Docker sandbox defaults, limits, users, environment, daemon selection, and the sandboxed browser"
title: "Docker backend"
read_when: "You are running the default local sandbox backend or enabling the sandboxed browser."
---

The default backend runs tools in Docker containers. It uses the `docker` CLI and never falls
back to Podman.

## Docker backend

Build the image first. See [Images and setup](/gateway/sandboxing/images-and-setup). This
example shows the default restrictions, with a read-only agent workspace at `/agent`:

```json5
{
  agents: {
    defaults: {
      sandbox: {
        mode: "all",
        backend: "docker",
        scope: "session",
        workspaceAccess: "ro",
        docker: {
          image: "openclaw-sandbox:trixie-slim",
          readOnlyRoot: true,
          tmpfs: ["/tmp", "/var/tmp", "/run"],
          network: "none",
          capDrop: ["ALL"],
        },
      },
    },
  },
}
```

By default, containers have no network, a read-only root, no Linux capabilities, and
`no-new-privileges`.

To use host GPUs, set `agents.defaults.sandbox.docker.gpus` to a value such as `"all"` or
`"device=GPU-uuid"`. The host needs GPU support for containers. Podman needs version 5.0 or
later.

### Temporary storage

| Path                 | Size limit, unless you set `size=` |
| -------------------- | ---------------------------------- |
| `/tmp`               | 1 GiB                              |
| `/tmp/openclaw-deps` | 4 GiB                              |
| Other `tmpfs` paths  | 256 MiB                            |

A full mount gives "no space left" errors. These files are lost when the container stops, so
keep results in the workspace. If dependency installation runs out of space, set
`sandbox.docker.env.PNPM_CONFIG_STORE_DIR` to a path inside the workspace.

File tools cannot read a `tmpfs` or an image volume, and report such paths as container-only.
Use `exec` instead.

### Apply configuration changes

After you change mounts or other Docker settings, run
[`openclaw sandbox recreate`](/cli/sandbox#openclaw-sandbox-recreate). Otherwise a recently
used container can keep its old settings or refuse to run. Workspace files stay on the host.
Everything else in the container is lost.

After an upgrade, OpenClaw can replace a container on its first use. This ends background
processes in it.

### Gateway in Docker

If the Gateway itself runs in Docker, it creates sandboxes next to it through the host's
Docker socket:

- Use the Docker daemon that runs the Gateway.
- Bind-mount the workspace and the OpenClaw state directory into the Gateway. Named volumes do not work for sandboxes.
- For the workspace in `openclaw.json`, use the path inside the Gateway, such as `/home/node/.openclaw/workspace`. OpenClaw translates it.
- For `sandbox.docker.binds` and `sandbox.browser.binds`, use host paths. OpenClaw does not translate them.
- If the Gateway mount is read-only, set `workspaceAccess: "ro"`.
- After you change the Gateway's mounts, restart it and run the `sandbox recreate` command it reports.

<Warning>
Do not mount the Docker socket into agent sandboxes. It gives them control of the host.
</Warning>

### Codex in a sandbox

In a sandboxed session, Codex native Code Mode, user MCP servers, and app-backed plugins are
normally turned off, because they would run on the host. Shell commands go through the
OpenClaw sandbox. See [Codex Harness](/plugins/codex-harness).

On Ubuntu hosts with AppArmor, Codex can fail with one of these errors:

- `bwrap: setting up uid map: Permission denied`
- `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`

Codex needs unprivileged user namespaces, and network namespaces when the sandbox has no
network. Run `openclaw doctor` to check. To fix it, use an AppArmor profile that allows these
namespaces for the OpenClaw service. Setting
`kernel.apparmor_restrict_unprivileged_userns=0` also works, but weakens the whole host. Do
not give the container more privileges for this.

### Idle containers

A container stops after 15 minutes without use, unless a turn or a background command that
OpenClaw tracks is still running. Temporary files and untracked processes are then lost. The
workspace and the container's other files stay, and the next turn starts it again without
repeating setup.

`sandbox.prune` removes old containers. Turning it off does not turn off idle stopping.

### Container user

Without `agents.defaults.sandbox.docker.user`, the container runs as the owner of the mounted
workspace. If root owns the workspace, the container can run as root. Set `docker.user` to
choose another user. `setupCommand` runs as the same user. Podman has
[different rules](/gateway/sandboxing/podman-backend).

### Shell environment

- `HOME` is the sandbox workspace, not your home directory.
- In managed task workspaces, caches for npm, pip, uv, Bun, and pnpm are under `/tmp/openclaw-deps`.
- `sandbox.docker.env` and a command's `env` override these values.
- If the image has no Git, `git` commands fail. Other tools still work.

These files stay in the sandbox and are not saved to a managed workspace on the host:

- package caches: `.npm/_cacache`, `.npm/_logs`, `.cache/pip`, `.cache/uv`, `.pnpm-store`, `.bun/install/cache`, `.cargo/registry`, `.cargo/git`, `.gradle/caches`, `.local/share/NuGet/http-cache`, `.local/share/NuGet/v3-cache`, `.nuget/packages`, and `.cache/convex/binaries`
- Android build output: `build/intermediates`, `build/outputs/apk`, and `build/outputs/bundle`
- .NET build output: `bin/Debug`, `bin/Release`, `obj/Debug`, and `obj/Release`

To move the NuGet caches out of the workspace, set `NUGET_HTTP_CACHE_PATH` and
`NUGET_PACKAGES`. See also
[What is saved back](/gateway/sandboxing/workspace-access#what-is-saved-back).

### Docker daemon

OpenClaw uses the Docker CLI's current context. Each Docker sandbox stays tied to its
original local daemon. If you switched by mistake, restore the original connection.

Before switching, run `openclaw sandbox list` and save any files you need that exist
only in the containers. While the original daemon is reachable,
[recreate each Docker sandbox](/cli/sandbox#openclaw-sandbox-recreate) on that daemon
using its full key from the list. This removes the container so OpenClaw can rebuild
it on the new daemon when you next use it.

If you run the [Gateway in Docker](#gateway-in-docker), you can
[recreate sandboxes while the Gateway runs](/cli/sandbox#recreate-while-the-gateway-runs).
Then move the Gateway to the new daemon. Mount the new daemon's Docker socket and
keep the existing bind mounts for the state directory and workspace.

If the Gateway runs directly on the host, set `DOCKER_HOST` or
`DOCKER_CONTEXT` (not both) in the [Gateway service environment](/help/environment) and
restart the Gateway. For rootless Docker, use
`DOCKER_HOST=unix:///run/user/<uid>/docker.sock`.

#### AppArmor blocks sandbox startup

If the sandbox ends during preparation or Docker reports `container ... is not running`
on the first command, test the Docker daemon the Gateway uses. After you build the
sandbox image, this command should print `hi`.

```bash
docker run --rm --init --security-opt no-new-privileges openclaw-sandbox:trixie-slim echo hi
```

If you see `exec /sbin/docker-init: operation not permitted`, run `sudo journalctl -k`
on the Docker host. Look for `apparmor="DENIED"` and `info="no new privs"` in the same
entry. With Docker installed via Snap, AppArmor can block the switch from
`snap.docker.dockerd` to `docker-default`.

If you confirm this denial, keep sandboxing enabled and
[switch to a Docker daemon](#docker-daemon) that passes the check.

### Sandboxed browser

The browser runs in its own container and starts when the browser tool needs it. These keys
are under `agents.defaults.sandbox.browser`:

| Key                  | Default                    | Meaning                                                                                                                                |
| -------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `autoStart`          | `true`                     | Start the browser when needed.                                                                                                         |
| `autoStartTimeoutMs` | 12 seconds                 | How long to wait for it.                                                                                                               |
| `network`            | `openclaw-sandbox-browser` | Docker network. `"none"` does not work; `openclaw doctor --fix` then restores the default network and turns the sandboxed browser off. |
| `cdpSourceRange`     | none                       | Addresses that may control the browser, as a range such as `172.21.0.1/32`.                                                            |
| `allowHostControl`   | `false`                    | Let sandboxed sessions use the browser on the host.                                                                                    |

To watch a running browser, open **Desktop** in its session. If [Host Desktop](/gateway/config-browser-ui-desktop)
is on, it opens first, and a **Sandbox browser** button in the controls switches between the two.
Otherwise the pane opens the sandbox browser. While a worker is attached to the session, Desktop
shows that worker instead.
The browser opens view-only. Choose **Take control** to use the keyboard and pointer. This needs
`operator.admin`, `headless: false`, and `noVncEnabled: true`.

- Opening Desktop does not start a browser. Let the agent open a page first, then open or reopen
  Desktop.
- Desktop checks the session, its settings and the browser again when a view starts. When they no
  longer allow the view, **Reconnect** names the reason.
- A tab that the agent opens comes to the front. After the agent closes its tabs, the pane shows an
  empty tab.
- Taking control does not pause the agent. Stop its run first if it is still working.
- After a change to the sandbox settings, a browser in recent use keeps running with the old ones, and
  Desktop shows the reason instead of the browser. The browser is replaced at the next agent turn that
  uses it after every agent that shares it was idle for more than five minutes. To replace all
  browsers at once, stop the Gateway and run
  [`openclaw sandbox recreate --browser --all`](/cli/sandbox#openclaw-sandbox-recreate).
- A browser that matches the settings but lacks the viewer or the mounts that Desktop expects is not
  replaced by itself. Desktop then gives the command that removes only that container, from the Docker
  daemon that the Gateway uses.
- Desktop reaches the browser only when the Gateway uses Docker through a local Unix socket. When a
  remote `DOCKER_HOST` or Docker context has a running browser, Desktop shows the reason instead of
  the browser.
- When the local Docker does not answer, Desktop shows Host Desktop, or its setup steps together with
  the reason when Host Desktop is off.
- When a remote Docker does not answer, Desktop does not offer the browser. It shows Host Desktop, or
  its setup steps when Host Desktop is off, and the reason is in the Gateway log.
- A Gateway in a bridge-networked container cannot reach the browser's viewer, so Desktop shows an
  error instead of the browser. Run the Gateway on the Docker host, or give its container host
  networking.
