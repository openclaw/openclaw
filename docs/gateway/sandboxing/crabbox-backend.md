---
summary: "Run sandboxed tools on a cloud machine leased by Crabbox while the Gateway stays local"
title: "Crabbox backend"
read_when: "You want sandboxed tool execution on a throwaway cloud machine while the Gateway and agent loop stay local."
---

Run an agent's tools on a temporary cloud machine. The Gateway, channels, and model
credentials stay on your host. Use this backend when you do not want model-generated commands
on your machine and cannot run Docker. To move whole sessions to the cloud instead, use
[cloud workers](/gateway/cloud-workers).

## Crabbox backend

You need [Crabbox](https://github.com/openclaw/crabbox) 0.85.1 or later with Daytona access.
If Crabbox is missing or too old, OpenClaw prepares its own copy when it needs it, or when you
run `openclaw doctor --fix`. Your existing Crabbox is not changed.

First sign in to Daytona with Crabbox on the Gateway host. Then check support from the agent's
workspace. The output must show `execution: true` and `currentRepoStop: true`:

```bash
crabbox exec --check --provider daytona
```

Then configure the backend:

```json5
{
  agents: {
    defaults: {
      sandbox: {
        mode: "all",
        backend: "crabbox",
        scope: "session",
        workspaceAccess: "rw",
      },
    },
  },
  plugins: {
    entries: {
      crabbox: {
        enabled: true,
        config: {
          sandbox: {
            provider: "daytona",
            class: "small",
            ttl: "2h",
            idleTimeout: "30m",
          },
        },
      },
    },
  },
}
```

The settings under `plugins.entries.crabbox.config.sandbox` are optional. Unset values come from the
Crabbox configuration on the host:

| Setting       | Meaning                                                                                                                       |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `provider`    | Cloud provider                                                                                                                |
| `class`       | Machine size                                                                                                                  |
| `ttl`         | Total lifetime from creation. Crabbox defaults to 30 minutes and allows up to 4 hours, or 24 hours with its `maxTTL` setting. |
| `idleTimeout` | How long an unused machine is kept. Crabbox defaults to 30 minutes.                                                           |
| `binary`      | The Crabbox executable to use. By default, OpenClaw looks for one, including on `PATH`.                                       |

`agents.defaults.sandbox.ssh.workspaceRoot` sets the remote directory. Other SSH settings have
no effect. Nonempty `sandbox.docker.binds` is refused, and the sandboxed browser is not supported.

### Files and lifetime

- OpenClaw copies your workspace to the machine once. After that, the remote copy is the current one.
- The machine ends at the TTL or the idle timeout, whichever comes first. Daytona cannot extend a machine later, so choose a long enough TTL.
- Run `openclaw sandbox recreate` when a machine has expired, or before you change the provider. It releases the machine and its files.
- Your provider credentials are not copied to the machine.
- Tool calls go over the network, so they are slower than with Docker.

If `openclaw sandbox list` shows an error, fix the Crabbox or provider problem and retry. If
Crabbox sets `directLeases: deny`, Daytona must be in its `directLeaseAllow` list.
