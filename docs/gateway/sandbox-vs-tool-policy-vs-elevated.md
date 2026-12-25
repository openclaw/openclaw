---
summary: "Why a tool is blocked: sandbox runtime, tool allow/deny policy, and elevated exec gates"
title: Sandbox vs tool policy vs elevated
read_when: "You hit 'sandbox jail' or see a tool/elevated refusal and want the exact config key to change."
status: active
---

Three settings decide what a tool may do. The keys also exist per agent, under
`agents.entries.*`:

| Control         | Decides                                      | Keys                                                       |
| --------------- | -------------------------------------------- | ---------------------------------------------------------- |
| **Sandbox**     | Where tools run: in a sandbox or on the host | `agents.defaults.sandbox.*`, or the session creator's role |
| **Tool policy** | Which tools are available                    | `tools.*`, `tools.sandbox.tools.*`                         |
| **Elevated**    | Whether `exec` may leave the sandbox         | `tools.elevated.*`                                         |

## Quick debug

See which rules apply, and which config keys to change:

```bash
openclaw sandbox explain
openclaw sandbox explain --session agent:main:main
openclaw sandbox explain --agent work
openclaw sandbox explain --json
```

## Sandbox: where tools run

`agents.defaults.sandbox.mode` decides which sessions are sandboxed:

| Mode         | Sandboxed sessions                                                            |
| ------------ | ----------------------------------------------------------------------------- |
| `"off"`      | None, unless the creator's role requires a sandbox                            |
| `"non-main"` | Everything except the agent's main session. Groups and channels are included. |
| `"all"`      | The tool sandbox applies to every session by default.                         |

When you use [Claude Code locally](/gateway/cli-backends), it runs on the host.
The sandbox limits OpenClaw's file and command tools.

`agents.defaults.sandbox.workspaceAccess` (`"none"`, `"ro"`, or `"rw"`) decides how much of
the agent workspace the sandbox can use.

An operator role with `sandbox: "required"` overrides the mode. Elevated mode cannot leave
that sandbox, and commands fail if it cannot start. See
[Named operator roles](/gateway/operator-scopes#named-operator-roles) and
[Sandboxing](/gateway/sandboxing).

### Bind mounts (security quick check)

- `docker.binds` makes host folders visible inside the sandbox. The default is read-write, so add `:ro` for source code and secrets.
- `workspaceAccess` does not change binds.
- `scope: "shared"` ignores per-agent binds.
- Do not bind `/var/run/docker.sock`. It gives the sandbox control of the host.

For examples and blocked paths, see
[Multiple folders for one agent](/gateway/sandboxing/multiple-folders-for-one-agent).

## Tool policy: which tools exist/are callable

A tool must pass every layer that applies. Each key also exists under `agents.entries.*`:

| Layer            | Keys                                                                       |
| ---------------- | -------------------------------------------------------------------------- |
| Profile          | `tools.profile`                                                            |
| Provider profile | `tools.byProvider[provider].profile`                                       |
| Policy           | `tools.allow`, `tools.deny`                                                |
| Provider policy  | `tools.byProvider[provider].allow`, `tools.byProvider[provider].deny`      |
| Sandbox policy   | `tools.sandbox.tools.allow`, `tools.sandbox.tools.deny`, only in a sandbox |

- `deny` always wins. If `allow` is not empty, everything else is blocked.
- `/exec` changes session defaults for authorized senders. It cannot turn on a denied `exec` tool.
- Policies match tool names. If `exec` is allowed, denying `write` or `edit` does not make shell commands read-only.
- Provider keys can be a provider (`anthropic`) or a model (`openai/gpt-5.4`).
- To see which rule removed or blocked a tool, look for `agents/tool-policy` in `openclaw logs`.

### Tool groups (shorthands)

Use `group:*` entries to allow or deny several tools at once:

```json5
{
  tools: {
    sandbox: {
      tools: {
        allow: ["group:runtime", "group:fs", "group:sessions", "group:memory"],
      },
    },
  },
}
```

See the [tool groups table](/gateway/config-tools/tool-policy#tool-groups). `group:openclaw`
covers most built-in tools. `group:plugins` covers all plugin tools, including configured MCP
servers. For a read-only agent, deny `group:runtime` as well as the tools that change files.

### MCP tools missing in a sandbox

The sandbox policy must allow MCP tools too. Add `bundle-mcp`, `group:plugins`, or a name such
as `outlook__send_mail` or `outlook__*` to `tools.sandbox.tools.alsoAllow`, then reload the
Gateway.

In these names, characters other than letters, digits, `_`, and `-` become `-`, and a server
name that does not start with a letter gets the prefix `mcp-`. Long or duplicate server names
can be shortened or numbered.

`openclaw doctor` checks this only for servers in `mcp.servers`, not for servers from plugins
or a `.mcp.json` file.

## Elevated: exec-only "run on host"

Elevated affects only `exec`. It does not add tools or override a tool policy.

- In a sandboxed session, `/elevated on` (or `exec` with `elevated: true`) runs commands outside the sandbox. Approvals can still apply. A sandbox required by a role refuses it.
- `/elevated full` also skips exec approvals for the session.
- Commands run on the Gateway host, or on a node if the session's exec target is already a node.
- If the session is not sandboxed, commands already run on the host.

Elevated is on unless `tools.elevated.enabled` is set to `false`. The sender list in
`tools.elevated.allowFrom.<provider>` decides who may use it. Both also exist per agent under
`agents.entries.*.tools.elevated`. See [Elevated Mode](/tools/elevated).

## Common "sandbox jail" fixes

### "Tool X blocked by sandbox tool policy"

Do one of these:

- Allow the tool in the sandbox: remove it from `tools.sandbox.tools.deny`, or add it to `tools.sandbox.tools.allow`. For one agent, use `agents.entries.*.tools.sandbox.tools`.
- Turn sandboxing off: set `agents.defaults.sandbox.mode` or `agents.entries.*.sandbox.mode` to `off`. This does not override a role that requires a sandbox.

### "I thought this was main, why is it sandboxed?"

In `"non-main"` mode, group and channel sessions are not main. Use the main session shown by
`openclaw sandbox explain`, or set the mode to `"off"`.

## Related

- [Session permission modes](/gateway/permission-modes)
- [Sandboxing](/gateway/sandboxing)
- [Multi-Agent Sandbox & Tools](/tools/multi-agent-sandbox-tools): per-agent overrides and precedence
- [Elevated Mode](/tools/elevated)
- [OpenShell](/gateway/openshell)
