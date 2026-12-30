---
summary: "Selecting the native Podman CLI, rootless user mapping, and Podman-outside-of-Podman constraints"
title: "Podman backend"
read_when: "You are using Podman instead of Docker for sandboxed tool execution."
---

Run sandboxes with Podman instead of Docker. To run the Gateway itself in Podman, see
[Podman](/install/podman).

## Podman backend

1. On the machine that runs the containers, install Podman and `catatonit`:

   ```bash
   sudo apt-get install podman catatonit
   ```

2. Build the image. From a source checkout:

   ```bash
   podman build -t openclaw-sandbox:trixie-slim -f scripts/docker/sandbox/Dockerfile .
   ```

3. Set `backend: "podman"`:

   ```json5
   {
     agents: {
       defaults: {
         sandbox: {
           mode: "all",
           backend: "podman",
           scope: "session",
           workspaceAccess: "rw",
           docker: {
             image: "openclaw-sandbox:trixie-slim",
             network: "none",
             readOnlyRoot: true,
             capDrop: ["ALL"],
           },
         },
       },
     },
   }
   ```

Podman uses the same `sandbox.docker.*` settings as the
[Docker backend](/gateway/sandboxing/docker-backend) and never uses Docker itself.

Limits:

- The sandboxed browser needs Docker. Keep `sandbox.browser.enabled` off.
- Local Podman and Podman Machine work. Other remote Podman connections are rejected; use the [SSH backend](/gateway/sandboxing/ssh-backend).
- With Podman Machine, bound folders must be in your home directory.
- Do not mount anything over `/run/podman-init`.

### Rootless Podman

- Set `sandbox.docker.user` to a numeric user such as `1000` or `1000:1000` to choose the container user. User or group `0` is rejected. Put setup that needs root in the image, or use rootful Podman.
- A running sandbox can block other containers that use `--userns=auto`. Remove it before you start them.
- On Linux, when the Gateway runs as a systemd service, keep `Delegate=yes` and `DelegateSubgroup=gateway` in its unit. The user's systemd session must be running.

## Changing connections and upgrading existing sandboxes

Restart the Gateway after you change the Podman connection, mode, or executable. Finish active
runs first.

Set only one of `CONTAINER_CONNECTION` and `CONTAINER_HOST`. If both are set, Podman 4.8 and
later use `CONTAINER_CONNECTION`, and 4.7 uses `CONTAINER_HOST`.

Existing sandboxes stay tied to their old connection. After a change, or after an upgrade from
an older OpenClaw version, they can report "The active Podman connection changed." Remove them
through the old connection before you switch:

1. Pause runs that use the sandbox. Run the next commands as the Gateway's user, with the same profile and state directory.
2. Restore the old `CONTAINER_HOST`, and `CONTAINER_SSHKEY` for Podman Machine. Unset `CONTAINER_CONNECTION`. A Podman Machine must be running.
3. Run `openclaw sandbox list --json` and note the `sessionKey`. The old connection is in `backendTarget.globalArgs`.
4. Copy any data you need from inside the container. Then run `openclaw sandbox recreate --session "<sessionKey>"` and check the preview before you confirm. Workspace files stay.
5. Set the new `CONTAINER_CONNECTION`, unset the old variables, and restart the Gateway. The image must exist on the new engine.

If you cannot restore the old connection, repair it first. Do not edit or delete the
sandbox's saved entry. `--force` only skips the confirmation.

## Host init prerequisite

`lookup init binary` or `container-init binary not found on the host` means `catatonit` is
missing on the machine that runs the containers. For Podman Machine, that is inside the
machine. Install it there, or correct `init_path` or `helper_binaries_dir` in
`containers.conf`. Installing it in the sandbox image does not help, and `podman info` does not
detect the problem.

## Key quota errors

`create keyring: Disk quota exceeded` means the host has too many running rootless containers
for its kernel key limit, not that the disk is full. Raise the limit, and save both values in a
file under `/etc/sysctl.d/`:

```bash
sudo sysctl -w kernel.keys.maxkeys=2000 kernel.keys.maxbytes=200000
```

## Gateway in Podman

If the Gateway itself runs in Podman, it creates sandboxes next to it:

- Mount the state directory and the workspace into the Gateway at the same absolute paths as on the host, and set `workspace` to that path.
- For Podman Machine, these paths must be in your home directory. Set `HOME` to the host path, and `OPENCLAW_HOME`, `OPENCLAW_STATE_DIR`, and `OPENCLAW_CONFIG_DIR` to the mounted state directory. The image needs a Podman client, its connection and SSH key, and a writable SSH directory.

<Warning>
Never mount the Podman socket, connection files, or SSH key into agent sandboxes.
</Warning>
