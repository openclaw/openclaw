---
summary: "Where OpenClaw's Gateway authority ends and configured sandbox, node, and cloud-worker execution begins"
title: "The trust boundary"
read_when:
  - You need the source-level detail behind OpenClaw's trusted-gateway / untrusted-execution split
  - You are deciding between Docker, Podman, SSH, OpenShell, nodes, and cloud workers
  - You need to know what sandboxing being off by default actually means
---

The Gateway owns channel connections, config, credentials, and the [control-plane API](/gateway/protocol). It binds to loopback by default and refuses non-loopback binds without a working auth path ([architecture](/concepts/architecture), [network model](/network)).

```mermaid actions={true} placement="top-right"
flowchart LR
  subgraph GW["Gateway (trusted control plane)"]
    direction TB
    CH["Channel connections"]
    POL["Policy: modes, scopes, exec approvals"]
    SEC["Credentials: SecretRefs, supported sentinel paths"]
    ST["Versioned state; memory artifacts and index"]
  end
  subgraph EX["Configured isolated execution (sandboxing off by default)"]
    direction TB
    SB["Sandbox: Docker, Podman, SSH, OpenShell"]
    ND["Hosted node sessions: sealed, hash-verified worker"]
    CW["Cloud workers: scoped RPC authority, proxied inference"]
  end
  OP["Operators, channels, peer agents"] -->|"configured admission and authorization"| GW
  GW -->|"tool requests or worker turns"| EX
  EX -->|"results and scoped worker RPCs"| GW
```

[`tools.exec.host`](/tools/exec) resolves to the gateway host, a [sandbox](/gateway/sandboxing), or a paired [node](/nodes). While a sandbox runtime is active, per-call escapes to the host are rejected. An explicit `host=sandbox` with no runtime configured fails instead of silently running on the host. The backends are Docker and Podman, SSH, and [OpenShell](/gateway/openshell). The default Docker and Podman profile has no network, a read-only root, all capabilities dropped, and a non-root user. OpenShell installs as a plugin; if you already run it, OpenClaw uses its sandboxes.

Sandbox bind mounts cannot expose the deny-listed credential and system paths, including through symlinks. `dangerouslyAllowExternalBindSources` relaxes only the allowed-roots check.

This separation also applies across machines. A paired [node](/nodes) that hosts sessions runs a hash-verified worker, installs no packages, and runs no lifecycle scripts. Node-local config can put each hosted session in its own container.

With [Cloud workers](/gateway/cloud-workers), a session's coding work runs on a throwaway cloud machine. That machine connects back to the Gateway with short-lived credentials and a fixed list of allowed methods. It holds no standing model, GitHub, or cloud credential. The Gateway makes the model calls and keeps the only [transcript](/concepts/session).

Hermes can also move terminal, file, and Python work to a remote backend ([execution source](https://github.com/NousResearch/hermes-agent/blob/6defe7eb6c462bb784d1f27f5afe7ca4b627fc70/tools/code_execution_tool.py#L1078)). In either design, reachable credentials and services depend on the enabled tools, mounts, network policy, and backend configuration.

**Sandboxing is off by default.** Out of the box, OpenClaw is a personal assistant for one trusted operator, and exec runs on the gateway host without prompts. The enterprise posture requires explicit configuration, verifiable with two commands: [`openclaw sandbox explain`](/gateway/sandbox-vs-tool-policy-vs-elevated) prints the effective execution posture, and [`openclaw security audit`](/gateway/security/audit-checks) flags drift with stable check IDs you can alarm on.
