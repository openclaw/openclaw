---
summary: "Building the default, common, and browser sandbox images, and the network and certificate defaults"
title: "Images and setup"
read_when: "You need to build or customize a sandbox image."
---

Build the image that your sandboxes run in, add tools to it, and set its network.

## Images and setup

The default image is `openclaw-sandbox:trixie-slim`, based on Debian 13. You must build it.
Until then, commands and file tools fail with build instructions. A reply that needs no tool can
still arrive, so test a new setup with a command. OpenClaw does not use another image instead.

If you upgrade from the older Bookworm images, build the trixie images before you start new
sandboxes. Custom image settings do not change. To switch a custom image, update the setting
and [recreate the sandboxes](/cli/sandbox#openclaw-sandbox-recreate).

For custom Docker and Podman images, include `tr` and `grep` on the sandbox user's `PATH`.
Container cleanup uses both to identify children of a command. Without them,
exec can warn that child tracking is unavailable. SDK callers using
`prepareSandboxProcessCleanup` should treat a rejected `interrupt` or `terminate`
as unconfirmed cleanup, not proof that the command has stopped. Backends without a cleanup
hook retain best-effort shell cleanup and do not provide container child tracking.

If the scan reports missing tools, inspect the running sandbox and stop any
remaining workers manually. Save needed files before rebuilding the image with
both tools and [recreating the sandbox](/cli/sandbox#openclaw-sandbox-recreate).

<Steps>
  <Step title="Build the default image">
    From an npm install, set `agents.defaults.sandbox.mode` to `non-main` or `all`, then run:

    ```bash
    openclaw doctor --fix
    ```

    To rebuild an existing image after upgrading OpenClaw, run the packaged builder directly.
    You can also run it before enabling sandboxing. For a global npm install:

    ```bash
    bash "$(npm root -g)/openclaw/scripts/sandbox-image-build.sh"
    ```

    For a local npm install, use `node_modules/openclaw/scripts/sandbox-image-build.sh`.

    From a source checkout:

    ```bash
    scripts/sandbox-setup.sh
    ```

    The default image includes Node 24 for standalone skill scripts. Rebuild the image and
    [recreate existing sandboxes](/cli/sandbox#openclaw-sandbox-recreate) to pick it up.
    Use the common image if a skill also needs npm or pnpm.

  </Step>
  <Step title="Optional: build the common image">
    The common image installs npm, pnpm, build tools, and the system libraries that Chromium
    needs. Its default Node major is 24. Set `NODE_MAJOR` when building to select another
    major. Set `INSTALL_NODE=0 INSTALL_PNPM=0` to build the common image from the standard
    base without Node, pnpm, or Chromium's system libraries. With those switches, a custom
    base keeps its own Node installation. Projects install their own browser.

    From a source checkout:

    ```bash
    scripts/sandbox-common-setup.sh
    ```

    From an npm install, build the default image first. Download [`scripts/docker/sandbox/Dockerfile.common`](https://github.com/openclaw/openclaw/blob/main/scripts/docker/sandbox/Dockerfile.common) and [`package.json`](https://github.com/openclaw/openclaw/blob/main/package.json) from the same OpenClaw version into an empty directory. Then run there:

    ```bash
    docker build -t openclaw-sandbox-common:trixie-slim -f Dockerfile.common .
    ```

    Set `agents.defaults.sandbox.docker.image` to `openclaw-sandbox-common:trixie-slim`.

  </Step>
  <Step title="Optional: build the sandbox browser image">
    This needs a [source checkout](https://github.com/openclaw/openclaw):

    ```bash
    scripts/sandbox-browser-setup.sh
    ```

  </Step>
</Steps>

### Packages, network, and certificates

Sandboxes have **no network** by default. Change this with
`agents.defaults.sandbox.docker.network`.

Agents cannot install system packages during a turn, because the sandbox has no network, a
read-only root, and a non-root user. Put system packages and private CA certificates in a
custom image. For Node, also set `NODE_EXTRA_CA_CERTS` in the image or in
`sandbox.docker.env`. Agents can install project dependencies in a writable workspace when the
network is on.

The [secret egress proxy](/gateway/secrets#secret-egress-proxy) does not work inside
sandboxes.

<AccordionGroup>
  <Accordion title="Sandbox browser Chromium defaults">
    Environment variables change the browser's startup options:

    | Variable                                      | Default | Effect                                                          |
    | --------------------------------------------- | ------- | --------------------------------------------------------------- |
    | `OPENCLAW_BROWSER_DISABLE_GRAPHICS_FLAGS`     | on      | Set `0` to allow WebGL and other 3D features.                   |
    | `OPENCLAW_BROWSER_DISABLE_EXTENSIONS`         | on      | Set `0` to allow extensions.                                    |
    | `OPENCLAW_BROWSER_RENDERER_PROCESS_LIMIT`     | `2`     | Number of renderer processes. `0` uses Chromium's own default.  |

    `browser.headless` starts Chromium without a window. Inside the container, Chromium always
    runs with `--no-sandbox`.

    For other options, build your own browser image with its own entrypoint. For a browser
    outside a container, use `browser.extraArgs`.

  </Accordion>
  <Accordion title="Network security defaults">
    | `docker.network`                           | Allowed                                                                                          |
    | ------------------------------------------ | ------------------------------------------------------------------------------------------------ |
    | `none`, `bridge`, or a custom network      | Yes                                                                                              |
    | `host`                                     | No                                                                                               |
    | `container:<id>`                           | Only with `agents.defaults.sandbox.docker.dangerouslyAllowContainerNamespaceJoin: true`           |
    | Podman options that reach the host         | Only with `agents.defaults.sandbox.dangerous_network_mode: true`                                 |

    The Podman options are `slirp4netns:allow_host_loopback=true`, and for pasta `--map-gw`,
    `--map-host-loopback`, `-T`, and `--tcp-ns`. Plain `slirp4netns` and `pasta` are allowed.

    Sandboxes that already use these Podman options keep working until you recreate them or
    they are pruned. After that, creation is blocked, and commands never run on the host
    instead. To remove host access now, set `sandbox.docker.network` to `"none"` or
    `"bridge"`, save any data you need from the container, stop the Gateway, and run
    [`openclaw sandbox recreate`](/cli/sandbox#openclaw-sandbox-recreate).

    This check does not cover everything. It misses `ns:<path>`, pasta UDP forwarding, and
    options from Podman's own configuration.

  </Accordion>
</AccordionGroup>

To run the Gateway itself in Docker, see [Docker](/install/docker). Its
`scripts/docker/setup.sh` sets up sandboxing when `OPENCLAW_SANDBOX=1` is set, and uses the
socket in `OPENCLAW_DOCKER_SOCKET`. See [Agent sandbox](/install/docker#agent-sandbox).
