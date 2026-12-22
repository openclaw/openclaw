---
summary: "What each sandbox backend supports for shell, files, workspace, network, browser, and plugin tools"
title: "Supported capability matrix"
read_when: "You are comparing Docker, SSH, and OpenShell before choosing a backend."
---

Compare what each sandbox backend can do.

## Supported capability matrix

| Capability                 | Docker                                                                  | SSH                                                        | OpenShell                                                         |
| -------------------------- | ----------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------- |
| Shell and child processes  | Supported inside the container                                          | Supported on the remote host                               | Supported inside the managed sandbox                              |
| File tools                 | Supported                                                               | Supported                                                  | Supported in `mirror` and `remote` mode                           |
| Workspace access           | `none`, `ro`, and `rw`                                                  | `none`, `ro`, and `rw`                                     | `none`, `ro`, and `rw`                                            |
| Network restriction        | `docker.network`; defaults to `"none"`                                  | Controlled by the remote host                              | Controlled by the selected OpenShell policy                       |
| Sandboxed browser          | Supported in a separate browser container                               | Not supported                                              | Not supported                                                     |
| Additional host folders    | `docker.binds` with explicit `:ro` or `:rw`                             | Not supported as mounts; seed or copy files instead        | Not supported as mounts; use workspace sync or remote files       |
| Packages and runtimes      | Bake a custom image, or use `setupCommand` with the required privileges | Provision them on the remote host                          | Include them in the source image or install when policy permits   |
| Private certificate roots  | Bake or mount them into the image and configure the consuming runtime   | Configure the remote host trust store                      | Include them in the source image or configure them inside sandbox |
| Plugin and MCP tool access | Runs on the Gateway; the sandbox tool policy must allow it              | Runs on the Gateway; the sandbox tool policy must allow it | Runs on the Gateway; the sandbox tool policy must allow it        |

Podman supports the same as Docker, except for the browser. For Crabbox, see
[Crabbox backend](/gateway/sandboxing/crabbox-backend).

Plugins run inside the Gateway, not in the sandbox. A sandboxed session can use plugin and MCP
tools only when both the normal tool policy and `tools.sandbox.tools` allow them. See
[MCP and plugin tools inside sandbox tool policy](/gateway/config-tools#mcp-and-plugin-tools-inside-sandbox-tool-policy)
and [Plugin execution model](/plugins/architecture#execution-model).
