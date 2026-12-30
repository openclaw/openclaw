---
summary: "How OpenClaw sandboxing works: modes, scopes, workspace access, and images"
title: "Sandboxing"
sidebarTitle: "Sandboxing"
read_when: "You want a dedicated explanation of sandboxing or need to tune agents.defaults.sandbox."
status: active
---

OpenClaw can run an agent's tools in a sandbox, so that a mistake does less damage. Sandboxing
is off by default. Turn it on for all agents with `agents.defaults.sandbox`, for one agent with
`agents.entries.*.sandbox`, or for a person's sessions with an
[operator role](/gateway/operator-scopes#named-operator-roles). The Gateway itself always runs
on the host.

<Note>
A sandbox is not a perfect security boundary, but it greatly limits which files and processes a tool can reach.
</Note>

## Minimal enable example

```json5
{
  agents: {
    defaults: {
      sandbox: {
        mode: "non-main",
        scope: "session",
        workspaceAccess: "none",
      },
    },
  },
}
```

## Sandboxing pages

| Page                                                                                 | Read it when                                                                       |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| [What gets sandboxed](/gateway/sandboxing/what-gets-sandboxed)                       | You want to know exactly which execution moves into the sandbox.                   |
| [Modes, scope, and backend](/gateway/sandboxing/modes-scope-and-backend)             | You are deciding which sessions run sandboxed and how they share environments.     |
| [Supported capability matrix](/gateway/sandboxing/supported-capability-matrix)       | You are comparing Docker, SSH, and OpenShell before choosing a backend.            |
| [Docker backend](/gateway/sandboxing/docker-backend)                                 | You are running the default local backend or enabling the sandboxed browser.       |
| [Podman backend](/gateway/sandboxing/podman-backend)                                 | You are using Podman instead of Docker for sandboxed tool execution.               |
| [SSH backend](/gateway/sandboxing/ssh-backend)                                       | You are offloading sandboxed tool execution to a remote machine over SSH.          |
| [OpenShell backend](/gateway/sandboxing/openshell-backend)                           | You are sandboxing tools in an OpenShell-managed remote environment.               |
| [Crabbox backend](/gateway/sandboxing/crabbox-backend)                               | You want tool execution on a Crabbox-leased cloud box while the agent stays local. |
| [Workspace access](/gateway/sandboxing/workspace-access)                             | You are deciding what the sandbox can see of the agent workspace.                  |
| [Multiple folders for one agent](/gateway/sandboxing/multiple-folders-for-one-agent) | One sandboxed agent needs more than its primary workspace.                         |
| [Images and setup](/gateway/sandboxing/images-and-setup)                             | You need to build or customize a sandbox image.                                    |
| [setupCommand (one-time container setup)](/gateway/sandboxing/setup-command)         | You need to run one-time setup inside a newly created sandbox container.           |

## Tool policy and escape hatches

A tool that your tool policy denies stays denied in the sandbox. `tools.elevated` lets `exec`
run outside the sandbox. To block `exec` completely, deny it in the tool policy. See
[Sandbox vs Tool Policy vs Elevated](/gateway/sandbox-vs-tool-policy-vs-elevated).

- `openclaw sandbox list` shows sandboxes with their status, age, and session or agent.
- `openclaw sandbox explain [--session <key>] [--agent <id>]` shows the settings, workspace, mounts, and tool policy in effect, and the config keys to change.
- `openclaw sandbox recreate [--all | --session <key> | --agent <id>] [--browser] [--force]` removes sandboxes, so that the next use creates them with the current config.

## Multi-agent overrides

Set `agents.entries.*.sandbox`, `agents.entries.*.tools`, and
`agents.entries.*.tools.sandbox.tools` to override the defaults for one agent. See
[Multi-Agent Sandbox & Tools](/tools/multi-agent-sandbox-tools).

### Managed GitHub identity

Managed sessions can publish their own branch from a sandbox with `github_publish`. The
credentials stay on the Gateway. See [GitHub publication](/gateway/config-tools/github-identity).

To use `git` and `gh` with the agent's GitHub credentials inside the sandbox, set
`agents.entries.<id>.tools.github.allowInSandbox: true`. This works only with Docker or Podman,
and not with `scope: "shared"`. The image needs `gh`.

<Warning>
This lets any code in the sandbox read the GitHub token. `openclaw security audit` warns about every agent that uses it. See [GitHub identity](/gateway/config-tools/github-identity#sandbox-opt-in).
</Warning>

## Inaccessible generated-skills mountpoint

`Cannot prepare sandbox skills mountpoint` means the Gateway user cannot write to the path in
the error. An older container may have left `.openclaw/sandbox-skills` owned by root. Fix the
owner or permissions of that path and its parent directories, then retry.

## Where each section moved

Links to the old single-page version lead to these pages.

- <a id="what-gets-sandboxed" />[What gets sandboxed](/gateway/sandboxing/what-gets-sandboxed#what-gets-sandboxed)
- <a id="modes%2C-scope%2C-and-backend" /><a id="modes-scope-and-backend" />[Modes, scope, and backend](/gateway/sandboxing/modes-scope-and-backend#modes-scope-and-backend)
- <a id="supported-capability-matrix" />[Supported capability matrix](/gateway/sandboxing/supported-capability-matrix#supported-capability-matrix)
- <a id="docker-backend" />[Docker backend](/gateway/sandboxing/docker-backend#docker-backend)
- <a id="sandboxed-browser" />[Sandboxed browser](/gateway/sandboxing/docker-backend#sandboxed-browser)
- <a id="podman-backend" />[Podman backend](/gateway/sandboxing/podman-backend#podman-backend)
- <a id="ssh-backend" />[SSH backend](/gateway/sandboxing/ssh-backend#ssh-backend)
- <a id="openshell-backend" />[OpenShell backend](/gateway/sandboxing/openshell-backend#openshell-backend)
- <a id="crabbox-backend" />[Crabbox backend](/gateway/sandboxing/crabbox-backend#crabbox-backend)
- <a id="workspace-access" />[Workspace access](/gateway/sandboxing/workspace-access#workspace-access)
- <a id="multiple-folders-for-one-agent" />[Multiple folders for one agent](/gateway/sandboxing/multiple-folders-for-one-agent#multiple-folders-for-one-agent)
- <a id="other-bind-behavior" />[Other bind behavior](/gateway/sandboxing/multiple-folders-for-one-agent#other-bind-behavior)
- <a id="images-and-setup" />[Images and setup](/gateway/sandboxing/images-and-setup#images-and-setup)
- <a id="build-the-default-image" />[Build the default image](/gateway/sandboxing/images-and-setup#build-the-default-image)
- <a id="optional%3A-build-the-common-image" />[Optional: build the common image](/gateway/sandboxing/images-and-setup#optional%3A-build-the-common-image)
- <a id="optional%3A-build-the-sandbox-browser-image" />[Optional: build the sandbox browser image](/gateway/sandboxing/images-and-setup#optional%3A-build-the-sandbox-browser-image)
- <a id="sandbox-browser-chromium-defaults" />[Sandbox browser Chromium defaults](/gateway/sandboxing/images-and-setup#sandbox-browser-chromium-defaults)
- <a id="network-security-defaults" />[Network security defaults](/gateway/sandboxing/images-and-setup#network-security-defaults)
- <a id="setupcommand-(one-time-container-setup)" /><a id="setupcommand-one-time-container-setup" />[setupCommand (one-time container setup)](/gateway/sandboxing/setup-command#setupcommand-one-time-container-setup)
- <a id="common-pitfalls" />[Common pitfalls](/gateway/sandboxing/setup-command#common-pitfalls)

## Related

- [Sandbox configuration](/gateway/config-agents/sandbox#agentsdefaultssandbox)
- [`openclaw sandbox`](/cli/sandbox)
- [Sandbox vs Tool Policy vs Elevated](/gateway/sandbox-vs-tool-policy-vs-elevated)
- [Multi-Agent Sandbox & Tools](/tools/multi-agent-sandbox-tools)
- [OpenShell](/gateway/openshell)
- [Cloud Workers](/gateway/cloud-workers): run sessions on temporary cloud machines. Their workspace is not an OS sandbox.
- [Security](/gateway/security)
