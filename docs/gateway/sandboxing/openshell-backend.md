---
summary: "The OpenShell managed sandbox, its mirror and remote workspace modes, and its lifecycle"
title: "OpenShell backend"
read_when: "You are sandboxing tools in an OpenShell-managed remote environment."
---

Run sandboxed tools in an environment that OpenShell manages.

## OpenShell backend

Enable the plugin and set `backend: "openshell"`:

```json5
{
  agents: {
    defaults: {
      sandbox: {
        mode: "all",
        backend: "openshell",
        scope: "session",
        workspaceAccess: "rw",
      },
    },
  },
  plugins: {
    entries: {
      openshell: {
        enabled: true,
        config: {
          from: "openclaw",
          mode: "remote", // mirror | remote
        },
      },
    },
  },
}
```

| `mode`               | Current copy of the workspace | Behavior                                                                                                                                          |
| -------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"mirror"` (default) | Local                         | OpenClaw copies the workspace into the sandbox before each command and back afterwards.                                                           |
| `"remote"`           | Remote                        | OpenClaw copies the workspace once. Changes are not copied back, and later local edits are not visible until you run `openclaw sandbox recreate`. |

The sandboxed browser and `sandbox.docker.binds` do not work with this backend.

For requirements, all settings, and lifecycle, see [OpenShell](/gateway/openshell).
