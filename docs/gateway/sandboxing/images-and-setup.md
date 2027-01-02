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

### Bundled JavaScript helpers in existing sandboxes

When a selected bundled skill declares a JavaScript runtime requirement, Docker and Podman
sandboxes first use their existing Node or Bun (1.3.3 or later). Bun runs helpers with
`--no-env-file --no-install` so they use the caller's environment. OpenClaw checks the login
shell and the image's PATH. If neither provides a usable runtime, it can run packaged Node
through the read-only skills mount on Linux x64 or ARM64. The same checks apply to the
default image, the common image, and custom images. The actual guest must run the verified
executable before OpenClaw selects the helper. On later turns OpenClaw reuses the file
verification while the files are unchanged and checks that Node still starts with the current
guest limits.
Use the command in the skill instructions. It runs the checked executable with `NODE_OPTIONS`
and `NODE_PATH` unset. The container's PATH and installed packages stay unchanged.

For slower hosts, use [operation timeouts](/gateway/configuration-reference#operation-timeouts).
`sandbox.skill-runtime-admission` allows 30,000 ms for qualification, including staging.
Cancellation stops queued work. An active filesystem operation finishes cleanup before
another turn can use the same directory.
`sandbox.mount-inspect` allows 5,000 ms for each mount check, and for a Gateway in Docker to
find its own mounts. An earlier caller deadline still applies. When building from source, `sandbox.skill-runtime-download` allows 120,000 ms
to fetch each required Node archive, including its body. Set it in `OPENCLAW_TIMEOUTS`
in the build environment.

A stopped sandbox keeps a previously qualified, still-authorized skill selection until its next
sandboxed turn can qualify an update. `/context` and `/export-session` use the last live
selection for that sandbox, including a pending result, without starting the guest.
When a previously verified Node executable stops working, OpenClaw checks for a compatible
Node or Bun in the guest before it reports a new helper as pending. A retained copy must
still run with the executable named in its instructions.

During an upgrade, the previous helper can stay available even if the incoming `SKILL.md`
is missing. OpenClaw checks the entire previous copy against the package manifest and tests
the interpreter in the guest. If neither version qualifies, the skill stays pending with a
recovery notice. Other ready skills remain available. Resume a sandboxed turn to try again.

If multiple sandboxes use the same skills directory, each keeps its selection until its
own replacement qualifies. A turn that excludes all runtime helpers can start the container
in the background. It leaves the other sandboxes' selections intact. Removing a skill from
the global bundled allowlist or disabling it revokes its sandbox copies.

If the guest cannot run packaged Node, preserve data you need, build the current default
image or add Node or a supported Bun to your custom image, stop the Gateway, and
[recreate the affected sandbox](/cli/sandbox#openclaw-sandbox-recreate).
Copying this metadata into user, workspace, or plugin skills does not authorize runtime delivery
or change their instructions.

The runtime occupies about 123–127 MB per physical skills directory and guest architecture.
Scopes sharing that directory share the executable. It remains available for stopped sandboxes
and retained skill selections; removing a container does not remove its skills backing directory.
Reclaim that storage only when the backing directory and its consumers are no longer needed.

An interrupted first copy with native filesystem operations disabled can leave the same
files as a damaged runtime. OpenClaw preserves both for inspection.
If a pending helper reports an incomplete or changed Node runtime, stop the Gateway and all
sandboxes sharing its skills directory. Move only the named subdirectory of `.openclaw-runtime`
outside the skills directory and keep it for inspection. Restart the Gateway and resume a
sandboxed turn. OpenClaw stages a fresh copy from the installed package and verifies it before use.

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
