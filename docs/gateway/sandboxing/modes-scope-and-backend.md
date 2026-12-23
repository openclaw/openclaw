---
summary: "The three settings that control when sandboxing applies and how many environments are created"
title: "Modes, scope, and backend"
read_when: "You are deciding which sessions run sandboxed and how they share environments."
---

Choose which sessions are sandboxed, which sessions share a sandbox, and where the sandbox runs.

## Modes, scope, and backend

| Setting | Key                               | Values                                            | Default  |
| ------- | --------------------------------- | ------------------------------------------------- | -------- |
| Mode    | `agents.defaults.sandbox.mode`    | `off`, `non-main`, `all`                          | `off`    |
| Scope   | `agents.defaults.sandbox.scope`   | `agent`, `session`, `shared`                      | `agent`  |
| Backend | `agents.defaults.sandbox.backend` | `docker`, `podman`, `ssh`, `openshell`, `crabbox` | `docker` |

### Mode

| Mode       | Sandboxed sessions                                                                                                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `off`      | None, unless the creator's role requires it.                                                                                                                                             |
| `non-main` | Every session except the agent's main session, `agent:<agentId>:main` (or `global` when `session.scope` is `"global"`). Groups, channels, and direct messages from others are sandboxed. |
| `all`      | All.                                                                                                                                                                                     |

To always sandbox some people's sessions, set `sandbox: "required"` on their operator role.
This applies to sessions they create from then on and overrides the mode. Nobody can turn it
off for a session, and commands fail if the sandbox cannot start. See
[Named operator roles](/gateway/operator-scopes#named-operator-roles).

### Per-chat sandbox opt-out

An administrator (`operator.admin`) can turn off the sandbox for one chat. Stop any active run
first, then call `sessions.patch` with `sandboxMode: "off"`. Send `sandboxMode: null` to go
back to the configured setting. This does not work when a role requires the sandbox.

- The choice stays through restarts and resets. A fork does not inherit it.
- To avoid overwriting someone else's change, also send `expectedSessionId`, `expectedLifecycleRevision`, and `expectedSandboxMode` (`null` for no override). `sessions.patchMany` accepts them for each session.

When you use a native agent in a chat, OpenClaw can offer **Continue for this session**. If an
administrator accepts, that agent uses its own permissions in this chat, with Full access and
without the optional sandbox. A reset or a runtime change ends this. See
[native runtime permissions](/tools/acp-agents-setup#permissions-for-native-chat-runtimes).

### Scope and backend

| Scope     | Sandboxes                                                                            |
| --------- | ------------------------------------------------------------------------------------ |
| `agent`   | One for each agent                                                                   |
| `session` | One for each session                                                                 |
| `shared`  | One for all sessions. Per-agent `docker`, `ssh`, and `browser` settings are ignored. |

`/new` and `/reset` do not replace a session's container. To replace it, get the key from
`openclaw sandbox list` and run `openclaw sandbox recreate --session "<scope key>"`. Workspace
files stay. Managed project sessions do get a new sandbox on reset. See
[Workspace access](/gateway/sandboxing/workspace-access#managed-project-workspaces).

**Sandboxes required by a role** ignore the scope. Each person gets one private environment
and workspace per agent, shared by that person's sessions. Sessions without a known person,
such as channel sessions, each get their own.

**When you revoke a guest's access,** OpenClaw cancels their background commands and stops
their private Docker or Podman container. Files stay.

<Warning>
Revoking access does not stop shared containers, containers that also served someone else or that existed before the Gateway started, sandbox browsers, or other backends. Processes that were detached inside them can keep running.
</Warning>

**After an upgrade** from an older release, sandboxes that are not shared can start empty.
Old containers and workspaces are not deleted or reused. Copy the files you need before you
run `openclaw sandbox recreate` or let them be pruned. See
[creator namespace migration](/reference/database-schemas#creator-namespace-migration).

### Compare backends

| Backend          | Where tools run           | Settings                                                                                      |
| ---------------- | ------------------------- | --------------------------------------------------------------------------------------------- |
| Docker or Podman | Local container           | `agents.defaults.sandbox.docker`                                                              |
| SSH              | Any host you reach by SSH | `agents.defaults.sandbox.ssh`                                                                 |
| OpenShell        | OpenShell sandbox         | `plugins.entries.openshell.config`                                                            |
| Crabbox          | Temporary cloud machine   | `plugins.entries.crabbox.config.sandbox`. See [Crabbox](/gateway/sandboxing/crabbox-backend). |

See the [capability matrix](/gateway/sandboxing/supported-capability-matrix) for what each
one supports.
