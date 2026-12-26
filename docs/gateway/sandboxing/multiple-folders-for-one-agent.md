---
summary: "Docker bind mounts for extra host folders, their access modes, and the bind security rules"
title: "Multiple folders for one agent"
read_when: "One sandboxed agent needs more than its primary workspace."
---

Give a sandboxed agent access to more host folders than its workspace. This works with the
Docker and Podman backends.

## Multiple folders for one agent

Add each folder to `docker.binds` as `host-directory:container-directory:mode`. Use `ro` for
read-only or `rw` to let the sandbox change the folder. The agent uses the container path.

This `research` agent has a writable workspace, read-only reference files, and a writable
output folder:

```json5
{
  agents: {
    defaults: {
      sandbox: {
        mode: "all",
        scope: "agent",
      },
    },
    entries: {
      research: {
        workspace: "/srv/openclaw/research-workspace",
        sandbox: {
          workspaceAccess: "rw",
          docker: {
            binds: ["/srv/shared/reference:/reference:ro", "/srv/shared/drafts:/drafts:rw"],
            // Required because these sources are outside the agent workspace.
            dangerouslyAllowExternalBindSources: true,
          },
        },
      },
    },
  },
}
```

Apply the change:

```bash
openclaw sandbox recreate --agent research
```

- [`workspaceAccess`](/gateway/sandboxing/workspace-access) controls only the agent workspace. It does not change these folders.
- Global binds (`agents.defaults.sandbox.docker.binds`) and per-agent binds are combined. If two use the same container path, the per-agent one wins.
- `scope: "shared"` ignores per-agent binds.

### Other bind behavior

`agents.defaults.sandbox.browser.binds` adds folders to the
[sandboxed browser](/gateway/sandboxing/docker-backend#sandboxed-browser). When it is set, even
to `[]`, it replaces `docker.binds` for the browser. When it is not set, the browser uses
`docker.binds`.

<Warning>
**Bind security**

A bind gives the sandbox direct access to a host folder. Share the smallest folder you can, and use `:ro` unless the agent must write, especially for secrets.

OpenClaw always blocks these sources, also when a symlink leads to them:

- System paths: `/etc`, `/proc`, `/sys`, `/dev`, `/root`, `/boot`
- Docker socket paths: `/run`, `/var/run`, and `docker.sock` in them
- Credentials in your home directory: `~/.aws`, `~/.cargo`, `~/.config`, `~/.docker`, `~/.gnupg`, `~/.netrc`, `~/.npm`, `~/.ssh`

</Warning>

Two more checks are on by default. These settings, under `agents.defaults.sandbox.docker`,
turn them off:

| Setting                                          | Allows                                                                       |
| ------------------------------------------------ | ---------------------------------------------------------------------------- |
| `dangerouslyAllowExternalBindSources: true`      | Folders outside the agent's workspace. The blocked paths above stay blocked. |
| `dangerouslyAllowReservedContainerTargets: true` | Container paths that hide `/workspace` or `/agent`.                          |
