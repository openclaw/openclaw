---
summary: "The agents.defaults.sandbox block: image, mounts, workspace mode, and network policy"
read_when:
  - Running the embedded agent inside a container
  - Choosing a sandbox workspace mode or network policy
  - Building or pinning the sandbox image
title: "Configuration — agent sandboxing"
---

`agents.defaults.sandbox` runs the embedded agent in a container or on a remote host. See [Sandboxing](/gateway/sandboxing) for the full guide.

<a id="agentsdefaultssandbox"></a>

## `agents.defaults.sandbox`

```json5
{
  agents: {
    defaults: {
      sandbox: {
        mode: "non-main", // off (default) | non-main | all
        backend: "docker", // docker (default) | openshell | podman | ssh
        dangerous_network_mode: false,
        scope: "agent", // session | agent (default) | shared
        workspaceAccess: "none", // none (default) | ro | rw
        workspaceRoot: "~/.openclaw/sandboxes",
        docker: {
          image: "openclaw-sandbox:trixie-slim",
          containerPrefix: "openclaw-sbx-",
          workdir: "/workspace",
          readOnlyRoot: true,
          tmpfs: ["/tmp", "/var/tmp", "/run"],
          network: "none",
          user: "1000:1000",
          capDrop: ["ALL"],
          env: { LANG: "C.UTF-8" },
          setupCommand: "apt-get update && apt-get install -y git curl jq",
          pidsLimit: 1024,
          memory: "1g",
          memorySwap: "2g",
          cpus: 1,
          gpus: "all",
          ulimits: {
            nofile: { soft: 1024, hard: 2048 },
            nproc: 256,
          },
          seccompProfile: "/path/to/seccomp.json",
          apparmorProfile: "openclaw-sandbox",
          dns: ["1.1.1.1", "8.8.8.8"],
          extraHosts: ["internal.service:10.0.0.5"],
          binds: ["/home/user/source:/source:rw"],
        },
        ssh: {
          target: "user@gateway-host:22",
          command: "ssh",
          workspaceRoot: "/tmp/openclaw-sandboxes",
          strictHostKeyChecking: true,
          updateHostKeys: true,
          identityFile: "~/.ssh/id_ed25519",
          certificateFile: "~/.ssh/id_ed25519-cert.pub",
          knownHostsFile: "~/.ssh/known_hosts",
          // SecretRefs / inline contents also supported:
          // identityData: { source: "env", provider: "default", id: "SSH_IDENTITY" },
          // certificateData: { source: "env", provider: "default", id: "SSH_CERTIFICATE" },
          // knownHostsData: { source: "env", provider: "default", id: "SSH_KNOWN_HOSTS" },
        },
        browser: {
          enabled: false,
          image: "openclaw-sandbox-browser:trixie-slim",
          network: "openclaw-sandbox-browser",
          cdpPort: 9222,
          cdpSourceRange: "172.21.0.1/32",
          vncPort: 5900,
          noVncPort: 6080,
          headless: false,
          noVncEnabled: true,
          allowHostControl: false,
          autoStart: true,
          autoStartTimeoutMs: 12000,
        },
        prune: {
          idleHours: 24,
          maxAgeDays: 7,
        },
      },
    },
  },
  tools: {
    sandbox: {
      tools: {
        allow: [
          "exec",
          "process",
          "read",
          "write",
          "edit",
          "apply_patch",
          "sessions_list",
          "sessions_history",
          "sessions_send",
          "sessions_spawn",
          "session_status",
        ],
        deny: ["browser", "canvas", "nodes", "cron", "discord", "gateway"],
      },
    },
  },
}
```

Values in the example are the defaults, with these exceptions:

- `mode` defaults to `off`.
- These keys are unset by default: `docker.user`, `docker.setupCommand`, `docker.memory`, `docker.memorySwap`, `docker.cpus`, `docker.gpus`, `docker.seccompProfile`, `docker.apparmorProfile`, `docker.dns`, `docker.extraHosts`, `docker.binds`, `browser.cdpSourceRange`, and the SSH target and credential files.
- `docker.ulimits` sets only `core: "0"` by default.
- The tool lists are shortened. By default, the allow list also covers other file, session, goal, and GitHub tools, and the deny list covers every channel tool.

Per-agent settings override these. With `scope: "shared"`, per-agent `docker`, `ssh`, `browser`, and `prune` settings are ignored.

Sandboxes past an idle or age limit are removed in the background, at most every five minutes. A sandbox in use is kept. With a backend that keeps the workspace on a remote machine, such as [`ssh`](/gateway/sandboxing/ssh-backend#remote-workspace), the removal also deletes that workspace. A limit of `0` is off.

If OpenClaw can't verify a running browser's writable mount, it waits until the browser is idle before trying to stop it. Set the following key in the top-level [`timeouts` map](/gateway/configuration-reference#operation-timeouts).

| Key                         | Type    | Default  | What it controls                                                                                     |
| --------------------------- | ------- | -------- | ---------------------------------------------------------------------------------------------------- |
| `sandbox.browser-idle-stop` | Integer | 30000 ms | Total time to inspect the browser, check connections, close the HTTP bridge, and stop the container. |

If the timeout expires, OpenClaw stops waiting and releases the workspace. Docker may still finish the stop. OpenClaw checks the browser again before reuse.

<a id="sandbox-details" />

### Backend

| Backend     | Runs in                                                                                  |
| ----------- | ---------------------------------------------------------------------------------------- |
| `docker`    | Local Docker                                                                             |
| `podman`    | Local Podman, using the `docker` settings                                                |
| `ssh`       | Any SSH host                                                                             |
| `openshell` | A local or remote OpenShell sandbox, configured under `plugins.entries.openshell.config` |

### Scope

| Scope     | Containers and workspaces                                      |
| --------- | -------------------------------------------------------------- |
| `session` | One per session                                                |
| `agent`   | One per agent                                                  |
| `shared`  | One for everything. Sessions are not isolated from each other. |

### Workspace access

| Value  | Mounts                                                                           |
| ------ | -------------------------------------------------------------------------------- |
| `none` | A separate sandbox workspace under `~/.openclaw/sandboxes`                       |
| `ro`   | The sandbox workspace at `/workspace`, the agent workspace read-only at `/agent` |
| `rw`   | The agent workspace read/write at `/workspace`                                   |

`docker.binds` mounts more host directories. Global and per-agent binds are merged.

Inbound attachments are copied into `media/inbound/*` in the active workspace. The limit is at least 50 MiB per file. Raise it with `agents.defaults.mediaMaxMb` or the channel or account `mediaMaxMb`.

### Setup command and network

`docker.setupCommand` runs once after the container is created, through `sh -lc`. Installing packages needs network access, a writable root filesystem, and a root user.

The default network is `none`. Set `docker.network` to `"bridge"` or a custom bridge network for outbound access. This also controls network access for Codex turns in the sandbox.

- `"host"` is blocked.
- `"container:<id>"` is blocked unless you set `docker.dangerouslyAllowContainerNamespaceJoin: true`.
- `dangerous_network_mode: true` permits new Podman sandboxes with explicit host-access options. See [Images and setup](/gateway/sandboxing/images-and-setup).

### SSH backend

| Key                                                 | Description                                                          |
| --------------------------------------------------- | -------------------------------------------------------------------- |
| `target`                                            | `user@host[:port]`                                                   |
| `command`                                           | SSH client command                                                   |
| `workspaceRoot`                                     | Absolute remote root for sandbox workspaces                          |
| `identityFile`, `certificateFile`, `knownHostsFile` | Existing local files passed to OpenSSH                               |
| `identityData`, `certificateData`, `knownHostsData` | Inline contents or SecretRefs. Each wins over the matching file key. |
| `strictHostKeyChecking`, `updateHostKeys`           | OpenSSH host-key policy                                              |

OpenClaw copies the workspace to the remote host once, when the sandbox is created or recreated. After that the remote copy is the source of truth, and remote changes are not synced back. Sandbox browser containers are not supported.

### OpenShell backend

```json5
{
  plugins: {
    entries: {
      openshell: {
        enabled: true,
        config: {
          mode: "mirror", // mirror (default) | remote
          command: "openshell",
          from: "openclaw",
          remoteWorkspaceDir: "/sandbox",
          remoteAgentWorkspaceDir: "/agent",
          gateway: "lab", // optional
          gatewayEndpoint: "https://lab.example", // optional
          workspace: "research", // optional existing OpenShell workspace
          policy: "/etc/openclaw/openshell-policy.yaml", // optional host-side YAML file
          providers: ["openai"], // optional
          gpu: false,
          autoProviders: true,
          timeoutSeconds: 120,
        },
      },
    },
  },
}
```

- `mode: "mirror"` copies the local workspace in before each exec and back afterward. The local workspace is the source of truth.
- `mode: "remote"` copies the workspace once, when the sandbox is created. Later local edits do not reach the sandbox.
- `workspace` is an existing OpenShell control-plane workspace, not the agent's file workspace.
- `policy` is a YAML file the Gateway can read, not a named policy ID.

See [OpenShell](/gateway/openshell) for setup and troubleshooting.

### Sandboxed browser

`browser.enabled` runs Chromium in a container. It requires Docker and does not need the top-level `browser.enabled`.

| Key                | Description                                                                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `allowHostControl` | Let sandboxed sessions use the host browser.                                                                           |
| `network`          | Docker network. `"none"` and `"host"` are not supported. Use `"bridge"` only when you want global bridge connectivity. |
| `cdpSourceRange`   | CIDR range allowed to reach CDP, such as `172.21.0.1/32`.                                                              |
| `binds`            | Host directories for the browser container. When set, even to `[]`, it replaces `docker.binds` there.                  |

noVNC access is password-protected and opens through a one-time authenticated URL.

If an older config has `browser.network: "none"`, `openclaw doctor --fix` disables the affected browser and restores the default network.

Chromium always runs with `--no-sandbox --disable-setuid-sandbox` in this container. These environment variables change its other launch flags:

| Variable                                  | Default | Effect                                               |
| ----------------------------------------- | ------- | ---------------------------------------------------- |
| `OPENCLAW_BROWSER_DISABLE_GRAPHICS_FLAGS` | `1`     | Set `0` to allow WebGL and 3D.                       |
| `OPENCLAW_BROWSER_DISABLE_EXTENSIONS`     | `1`     | Set `0` to allow extensions.                         |
| `OPENCLAW_BROWSER_RENDERER_PROCESS_LIMIT` | `2`     | Renderer process limit. `0` uses Chromium's default. |

### Build the images

From a source checkout:

```bash
scripts/sandbox-setup.sh           # main sandbox image
scripts/sandbox-browser-setup.sh   # optional browser image
```

For npm installs, see [Images and setup](/gateway/sandboxing/images-and-setup#images-and-setup) for inline `docker build` commands.
