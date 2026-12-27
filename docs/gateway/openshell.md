---
summary: "Use OpenShell as a managed sandbox backend for OpenClaw agents"
title: OpenShell
read_when:
  - You want OpenShell-managed local or remote sandboxes
  - You are setting up the OpenShell plugin
  - You need to choose between mirror and remote workspace modes
---

<a id="how-it-works" />

OpenShell is a managed sandbox backend. OpenClaw creates sandboxes with the `openshell` CLI and runs agent commands in them over SSH. An OpenShell gateway can run sandboxes on this machine with Docker, Podman or virtualization, or on separate infrastructure.

The OpenShell gateway is not the OpenClaw Gateway. The OpenClaw Gateway still runs the agent and plugins on your host.

To run a paired node inside OpenShell instead, see [OpenShell workers](/gateway/openshell-workers).

## Prerequisites

- `openshell` CLI on the OpenClaw Gateway process's `PATH`, or its absolute path in `plugins.entries.openshell.config.command`
- OpenShell `v0.0.88` or newer if you select an OpenShell workspace
- OpenSSH client on the Gateway host
- A reachable OpenShell gateway where you may create sandboxes. Local gateways do not need a cloud account.

Install the CLI and set up a gateway with the [NVIDIA OpenShell documentation](https://docs.nvidia.com/openshell/latest). Then check it as the operating system user that runs the OpenClaw Gateway:

```bash
openshell --version
openshell gateway list
openshell sandbox list
```

`gateway list` marks the active gateway with `*`. To change it:

| Task                        | Command                                               |
| --------------------------- | ----------------------------------------------------- |
| Select a gateway            | `openshell gateway select <gateway-name>`             |
| Register a local gateway    | `openshell gateway add http://127.0.0.1:8080 --local` |
| Sign in to a remote gateway | `openshell gateway login <gateway-name>`              |

A background Gateway service does not read your shell's `PATH` or `OPENSHELL_WORKSPACE`. Set `command`, `gateway` and `workspace` in the plugin config if the service needs them.

## Quick start

```bash
openclaw plugins install @openclaw/openshell-sandbox
```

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
          mode: "remote",
        },
      },
    },
  },
}
```

Validate the configuration and restart the OpenClaw Gateway:

```bash
openclaw config validate
openclaw gateway restart
```

On the next agent turn OpenClaw creates a sandbox and runs tools in it. Check the result:

```bash
openclaw plugins inspect openshell --runtime --json
openclaw sandbox list
openclaw sandbox explain
openshell sandbox list
```

`openclaw sandbox list` is empty until a sandboxed turn first runs a tool.

<a id="choosing-a-mode" />

## Workspace modes

`plugins.entries.openshell.config.mode` decides which copy of the workspace files is the real one.

|                          | `mirror` (default)       | `remote`                |
| ------------------------ | ------------------------ | ----------------------- |
| **Source of truth**      | Local host               | Remote sandbox          |
| **Sync**                 | Both ways, on every exec | One copy at first use   |
| **Overhead per command** | Higher                   | Lower                   |
| **Local edits visible?** | Yes, on the next exec    | No, until you recreate  |
| **Best for**             | Development              | Long-running agents, CI |

### mirror (default)

OpenClaw uploads the local workspace before each `exec` and downloads the changes afterwards. Commands that share a workspace run one at a time.

If you edit a file on the host while a command runs:

- Your host edits, additions and deletions are kept.
- If the sandbox changed the same path, the host version stays and the exec result reports a conflict. When possible it names a recovery copy of the sandbox version. Compare it with your file, then delete it.
- Changes under `.openclaw/sandbox-skills` and nested agent workspace mounts are not copied back. Download them with the OpenShell CLI before the next command.

If a download is interrupted, a `.openclaw-mirror-` directory with a six-character suffix can remain next to the file. Its `previous` file may be the only copy of your host file. With no command running, compare `previous` and `ready` or `incoming` with the destination before you delete the directory.

### remote

OpenClaw copies the local workspace into the sandbox once. After that, `exec`, `read`, `write`, `edit` and `apply_patch` work directly on the remote files. Remote changes are **not** copied back to your host.

Commands and file tools can run at the same time. To send an attachment, use a path in the remote workspace, such as `/sandbox/chart.png`.

<Warning>
The sandbox does not see host edits you make after the first copy. `openclaw sandbox recreate` copies the workspace again, but it deletes everything that exists only in the remote workspace.
</Warning>

## Configuration reference

All OpenShell config lives under `plugins.entries.openshell.config`:

| Key                       | Type                     | Default       | Description                                                                                                                                                                                       |
| ------------------------- | ------------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`                    | `"mirror"` or `"remote"` | `"mirror"`    | Workspace sync mode                                                                                                                                                                               |
| `command`                 | `string`                 | `"openshell"` | Path or name of the `openshell` CLI                                                                                                                                                               |
| `from`                    | `string`                 | `"openclaw"`  | Sandbox source, such as an image                                                                                                                                                                  |
| `gateway`                 | `string`                 | unset         | OpenShell gateway name                                                                                                                                                                            |
| `gatewayEndpoint`         | `string`                 | unset         | OpenShell gateway endpoint                                                                                                                                                                        |
| `workspace`               | `string`                 | unset         | Existing [OpenShell workspace](#openshell-workspace)                                                                                                                                              |
| `policy`                  | `string`                 | unset         | Path to a sandbox [policy file](#policy-file) on the Gateway host                                                                                                                                 |
| `providers`               | `string[]`               | `[]`          | OpenShell credential providers to attach at creation                                                                                                                                              |
| `gpu`                     | `boolean`                | `false`       | Request a GPU                                                                                                                                                                                     |
| `autoProviders`           | `boolean`                | `true`        | Let OpenShell create missing providers from credentials the Gateway process has                                                                                                                   |
| `remoteWorkspaceDir`      | `string`                 | `"/sandbox"`  | Main writable workspace in the sandbox                                                                                                                                                            |
| `remoteAgentWorkspaceDir` | `string`                 | `"/agent"`    | Agent workspace path (read-only unless workspace access is `rw`)                                                                                                                                  |
| `timeoutSeconds`          | `number`                 | `120`         | Timeout for `openshell` commands. Sandbox creation defaults to the longer of 300 seconds and the command timeout. Set `timeouts["plugin.openshell.sandbox-create"]` in milliseconds to change it. |
| `worker`                  | `object`                 | unset         | See [OpenShell workers](/gateway/openshell-workers)                                                                                                                                               |

The two remote directories must be absolute paths under `/sandbox` or `/agent` and must not overlap.

Sandbox `mode`, `scope` and `workspaceAccess` live under `agents.defaults.sandbox`, as for any backend. See [Sandboxing](/gateway/sandboxing).

### OpenShell workspace

An OpenShell workspace is a group of sandboxes, providers and policies. It is not the file workspace described above. All sandboxes of this plugin use the same one; you cannot choose one per agent or session.

- Create it first with `openshell workspace create --name <name>`. OpenClaw does not create it.
- Names have 1 to 19 lowercase letters, digits or single hyphens, with no hyphen at either end.
- When unset, OpenShell uses `OPENSHELL_WORKSPACE`, then `default`. Set `"default"` to ignore that variable.
- To change it, delete OpenClaw's sandboxes while the old workspace is still configured. Then change the setting and restart the Gateway.

### Policy file

Relative paths start from the directory of your OpenClaw config file. Keep the file outside agent workspaces. You or root must own it, other users must not be able to write to it, and it must not be hardlinked. The same rules apply to a local rootfs archive in `from`.

`policy` overrides the `OPENSHELL_SANDBOX_POLICY` environment variable. When neither is set, OpenShell uses its own default.

### Credentials and environment

Keep API keys in OpenShell providers, not in sandbox environment variables. With `autoProviders: false`, create the providers first and check them with `openshell --workspace <workspace-name> provider list`.

For non-secret values, use `agents.defaults.sandbox.docker.env`. They apply to commands, not to sandbox creation or background services.

## Examples

### Mirror mode with GPU

```json5
{
  agents: {
    defaults: {
      sandbox: {
        mode: "all",
        backend: "openshell",
        scope: "agent",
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
          mode: "mirror",
          gpu: true,
          providers: ["openai"],
          timeoutSeconds: 180,
        },
      },
    },
  },
}
```

### Per-agent OpenShell with custom gateway

```json5
{
  agents: {
    defaults: {
      sandbox: { mode: "off" },
    },
    entries: {
      researcher: {
        sandbox: {
          mode: "all",
          backend: "openshell",
          scope: "agent",
          workspaceAccess: "rw",
        },
      },
    },
  },
  plugins: {
    entries: {
      openshell: {
        enabled: true,
        config: {
          from: "openclaw",
          mode: "remote",
          gateway: "lab",
          gatewayEndpoint: "https://lab.example",
          workspace: "research",
          policy: "/etc/openclaw/openshell-policy.yaml",
        },
      },
    },
  },
}
```

## Lifecycle management

```bash
# List all sandbox runtimes (Docker + OpenShell)
openclaw sandbox list

# Inspect effective policy
openclaw sandbox explain

# Recreate (deletes remote workspace, re-seeds on next use)
openclaw sandbox recreate --all

# Recreate only one agent or the exact session scope shown by sandbox list
openclaw sandbox recreate --agent researcher
openclaw sandbox recreate --session "agent:researcher:main"
```

Recreate after you change any of these:

- `agents.defaults.sandbox.backend`
- Under `plugins.entries.openshell.config`: `from`, `mode`, `policy`, `providers`, `gpu`, `autoProviders`, `remoteWorkspaceDir` or `remoteAgentWorkspaceDir`

<Warning>
In `remote` mode, recreate deletes the remote workspace. Download any work you need first. In `mirror` mode your files stay on the host.
</Warning>

Before you change the OpenShell gateway or workspace, recreate the affected sandboxes while the old one is still selected. Otherwise cleanup looks in the wrong place.

If OpenClaw refuses to use a sandbox from an older version, or it stays in a non-Ready phase after an OpenShell upgrade, back up its remote files with the old gateway and workspace still selected. Then stop the Gateway and run the `openclaw sandbox recreate` command from the error.

## Security hardening

- File tools in `mirror` mode cannot leave the mirrored workspace through symlinks.
- `.git` is never copied in either direction, at any depth. Neither are `hooks` and `git-hooks` at the workspace root. This keeps credentials, history and hooks out of the sandbox.
- For Git work that must persist in the sandbox, use `remote` mode and clone or initialize the repository there. In `mirror` mode, a repository created in the sandbox loses its `.git` before the next command.
- In `mirror` mode, symlinks, FIFOs and sockets are not copied. Existing ones on the host stay in place.
- If the exec result reports that a sandbox file conflicts with one of these protected host entries, download that file with the OpenShell CLI before the next command discards it.

If synchronization stops with a permission or I/O error, fix that error on the host and retry.

## Custom image contract

A custom image must provide:

- `/bin/sh`
- `sleep`
- `python3`
- GNU-compatible `stat` (`-c`), `readlink` (`-f`), and `find`
- standard `mkdir`, `mv`, `rm`, and `rmdir` utilities

Include other packages and private certificate roots in the image, or install them from inside the sandbox if its policy allows it.

The sandbox user and policy need write access to both remote directories. Many unprivileged images cannot create `/agent`. Grant access to it, or use two directories under `/sandbox`:

```json5
{
  plugins: {
    entries: {
      openshell: {
        enabled: true,
        config: {
          remoteWorkspaceDir: "/sandbox/workspace",
          remoteAgentWorkspaceDir: "/sandbox/agent",
        },
      },
    },
  },
}
```

## Current limitations

- The sandbox browser is not supported.
- Sandbox creation fails when `sandbox.docker.binds` is set.
- Other `sandbox.docker.*` settings, such as `network`, `readOnlyRoot`, `user` and `setupCommand`, have no effect. Only `env` applies.
- Plugin and MCP tools run on the Gateway host. Sandboxed sessions get them only when [sandbox tool policy](/gateway/sandbox-vs-tool-policy-vs-elevated) allows them.

## Troubleshooting

Check the Gateway, the plugin and OpenShell in turn:

```bash
openclaw gateway status --deep --require-rpc
openclaw plugins inspect openshell --runtime --json
openclaw sandbox explain
openclaw sandbox list
openshell gateway list
openshell sandbox list
openclaw logs --follow
```

| Problem                                               | Fix                                                                                                                                                                           |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin missing or backend unavailable                 | Install `@openclaw/openshell-sandbox`, set `plugins.entries.openshell.enabled: true` and restart the Gateway.                                                                 |
| `openshell` not found                                 | Set `plugins.entries.openshell.config.command` to its absolute path. The Gateway service may have a different `PATH` than your shell.                                         |
| No active gateway, unauthorized, or connection failed | Run `openshell gateway list`, then `openshell gateway login <gateway-name>`. Set `gateway` in the plugin config so the service does not depend on your CLI selection.         |
| Workspace missing, or the wrong sandbox list          | Run `openshell workspace list`, then `openshell --workspace <workspace-name> sandbox list`. Set `workspace` in the plugin config.                                             |
| Policy file cannot be read                            | Use an absolute host path and check the [file rules](#policy-file).                                                                                                           |
| Outbound traffic is denied                            | Check the policy with `openshell sandbox get <sandbox-name> --policy-only`. It must permit the destination and the requesting binary.                                         |
| Provider creation fails                               | Run `openshell provider list` in the selected workspace and create the missing provider.                                                                                      |
| Remote files are missing locally                      | Expected in `remote` mode. Use `mirror` if you need the changes on your host.                                                                                                 |
| An attachment cannot be sent                          | Use a path under `remoteWorkspaceDir`, such as `/sandbox/report.png`, not `/workspace`.                                                                                       |
| A sandbox cannot be deleted                           | Restore access to its original gateway and workspace, check it with `openshell --workspace <workspace-name> sandbox get <sandbox-name>`, then run the recreate command again. |

## Related

- [Sandboxing](/gateway/sandboxing) - modes, scopes, and backend comparison
- [Sandbox vs Tool Policy vs Elevated](/gateway/sandbox-vs-tool-policy-vs-elevated) - debugging blocked tools
- [Multi-agent sandbox and tools](/tools/multi-agent-sandbox-tools) - per-agent overrides
- [Sandbox CLI](/cli/sandbox) - `openclaw sandbox` commands
