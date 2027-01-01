---
summary: "Per-agent sandbox + tool restrictions, precedence, and examples"
title: "Multi-agent sandbox and tools"
sidebarTitle: "Multi-agent sandbox and tools"
read_when: "You want per-agent sandboxing or per-agent tool allow/deny policies in a multi-agent gateway."
status: active
---

Each agent can override the global sandbox and tool policy. This page shows how to set per-agent limits and which setting wins.

<CardGroup cols={3}>
  <Card title="Sandboxing" href="/gateway/sandboxing">
    Backends and modes — full sandbox reference.
  </Card>
  <Card title="Sandbox vs tool policy vs elevated" href="/gateway/sandbox-vs-tool-policy-vs-elevated">
    Debug "why is this blocked?"
  </Card>
  <Card title="Elevated mode" href="/tools/elevated">
    Elevated exec for trusted senders.
  </Card>
</CardGroup>

<Warning>
Each agent has its own auth store, by default `~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`. Never reuse `agentDir` across agents. An agent without a local auth profile can use the main agent's profiles. If you copy credentials by hand, copy only static `api_key` or `token` profiles, not OAuth refresh tokens.
</Warning>

---

## Configuration examples

<AccordionGroup>
  <Accordion title="Example 1: Personal + restricted family agent">
    ```json
    {
      "agents": {
        "ownership": "explicit",
        "defaults": {
          "systemAgent": { "agentId": "main" }
        },
        "entries": {
          "main": {
            "name": "Personal Assistant",
            "workspace": "~/.openclaw/workspace",
            "sandbox": { "mode": "off" }
          },
          "family": {
            "name": "Family Bot",
            "workspace": "~/.openclaw/workspace-family",
            "sandbox": {
              "mode": "all",
              "scope": "agent"
            },
            "tools": {
              "allow": ["read", "message"],
              "deny": ["exec", "write", "edit", "apply_patch", "process", "browser"],
              "message": {
                "crossContext": {
                  "allowWithinProvider": false,
                  "allowAcrossProviders": false
                }
              }
            }
          }
        }
      },
      "bindings": [
        {
          "agentId": "family",
          "match": {
            "channel": "whatsapp",
            "accountId": "*",
            "peer": {
              "kind": "group",
              "id": "120363424282127706@g.us"
            }
          }
        },
        {
          "agentId": "main",
          "match": { "channel": "whatsapp", "accountId": "*" }
        }
      ],
      "talk": { "agentId": "main" }
    }
    ```

    **Result:**

    - `main` agent: runs on host, full tool access.
    - `family` agent: runs in the configured container sandbox backend (one container per agent), only `read` and current-conversation message sends.

  </Accordion>
  <Accordion title="Example 2: Work agent with shared sandbox">
    ```json
    {
      "agents": {
        "ownership": "explicit",
        "defaults": {
          "systemAgent": { "agentId": "personal" },
          "authInheritance": { "agentId": "personal" }
        },
        "entries": {
          "personal": {
            "workspace": "~/.openclaw/workspace-personal",
            "sandbox": { "mode": "off" }
          },
          "work": {
            "workspace": "~/.openclaw/workspace-work",
            "sandbox": {
              "mode": "all",
              "scope": "shared",
              "workspaceRoot": "/tmp/work-sandboxes"
            },
            "tools": {
              "allow": ["read", "write", "apply_patch", "exec"],
              "deny": ["browser", "gateway", "discord"]
            }
          }
        }
      },
      "talk": { "agentId": "personal" }
    }
    ```
  </Accordion>
  <Accordion title="Example 2b: Global coding profile + messaging-only agent">
    ```json
    {
      "tools": { "profile": "coding" },
      "agents": {
        "ownership": "explicit",
        "defaults": {
          "systemAgent": { "agentId": "main" }
        },
        "entries": {
          "main": {
            "workspace": "~/.openclaw/workspace"
          },
          "support": {
            "tools": { "profile": "messaging", "allow": ["slack"] }
          }
        }
      },
      "talk": { "agentId": "main" }
    }
    ```

    **Result:**

    - `main` inherits the global coding tool profile.
    - `support` agent is messaging-only (+ Slack tool).

  </Accordion>
  <Accordion title="Example 3: Different sandbox modes per agent">
    ```json
    {
      "agents": {
        "ownership": "explicit",
        "defaults": {
          "systemAgent": { "agentId": "main" },
          "sandbox": {
            "mode": "non-main",
            "scope": "session"
          }
        },
        "entries": {
          "main": {
            "workspace": "~/.openclaw/workspace",
            "sandbox": {
              "mode": "off"
            }
          },
          "public": {
            "workspace": "~/.openclaw/workspace-public",
            "sandbox": {
              "mode": "all",
              "scope": "agent"
            },
            "tools": {
              "allow": ["read"],
              "deny": ["exec", "write", "edit", "apply_patch"]
            }
          }
        }
      },
      "talk": { "agentId": "main" }
    }
    ```
  </Accordion>
</AccordionGroup>

---

## Configuration precedence

### Sandbox config

Agent settings override the global defaults:

```text
agents.entries.*.sandbox.mode > agents.defaults.sandbox.mode
agents.entries.*.sandbox.scope > agents.defaults.sandbox.scope
agents.entries.*.sandbox.workspaceRoot > agents.defaults.sandbox.workspaceRoot
agents.entries.*.sandbox.workspaceAccess > agents.defaults.sandbox.workspaceAccess
agents.entries.*.sandbox.docker.* > agents.defaults.sandbox.docker.*
agents.entries.*.sandbox.browser.* > agents.defaults.sandbox.browser.*
agents.entries.*.sandbox.prune.* > agents.defaults.sandbox.prune.*
```

<Note>
The `docker`, `browser`, and `prune` overrides are ignored when the sandbox scope is `"shared"`. The `docker` block configures both built-in container backends.
</Note>

### Tool restrictions

OpenClaw applies tool policies in this order. Each level can restrict tools further, but it cannot grant back a tool that an earlier level denied.

| Order | Level                 | Keys                                                                                          |
| ----- | --------------------- | --------------------------------------------------------------------------------------------- |
| 1     | Tool profile          | `agents.entries.*.tools.profile`, else `tools.profile`                                        |
| 2     | Provider tool profile | `tools.byProvider[provider].profile` or `agents.entries.*.tools.byProvider[provider].profile` |
| 3     | Global policy         | `tools.allow` / `tools.deny`                                                                  |
| 4     | Provider policy       | `tools.byProvider[provider].allow/deny`                                                       |
| 5     | Agent policy          | `agents.entries.*.tools.allow/deny`                                                           |
| 6     | Agent provider policy | `agents.entries.*.tools.byProvider[provider].allow/deny`                                      |
| 7     | Sandbox policy        | `agents.entries.*.tools.sandbox.tools`, else `tools.sandbox.tools`                            |
| 8     | Subagent policy       | `tools.subagents.tools`, if applicable                                                        |

Provider keys accept a `provider` (such as `anthropic`) or a `provider/model` (such as `openai/gpt-5.4`).

If an allowlist leaves the agent with no tools, the run stops before it reaches the model. For example, `allow: ["query_db"]` fails until you enable the plugin that registers `query_db`.

The requesting person's permissions determine which registered projects they can access, not the agent's sandbox or `tools.fs.workspaceOnly`. See [Project grants](/gateway/operator-scopes#project-grants). A visible `sessions_spawn` needs a [managed worktree](/concepts/managed-worktrees) if the project's host checkout is outside the sandboxed target agent's configured workspace. [Moving a sandboxed conversation](/tools/session-project#what-a-move-does) with `session_project` requires Docker or Podman. To disable these project paths for an agent, add `session_project`, `sessions_create`, and `sessions_spawn` to `agents.entries.<agentId>.tools.deny`.

Policies accept `group:*` names that cover several tools. See [Tool groups](/gateway/sandbox-vs-tool-policy-vs-elevated#tool-groups-shorthands).

MCP tools use the same policies. Their names are `<server>__<tool>`, and globs can match a whole server:

```json5
{
  agents: {
    entries: {
      research: {
        tools: {
          allow: ["docs__read_docs"],
          deny: ["docs__delete_*"],
        },
      },
    },
  },
}
```

A server with no allowed tools is not connected for that agent.

To restrict elevated exec for an agent, set `agents.entries.*.tools.elevated`. See [Elevated mode](/tools/elevated).

---

## Migration from single agent

<Tabs>
  <Tab title="Before (single agent)">
    ```json
    {
      "agents": {
        "defaults": {
          "workspace": "~/.openclaw/workspace",
          "sandbox": {
            "mode": "non-main"
          }
        }
      },
      "tools": {
        "sandbox": {
          "tools": {
            "allow": ["read", "write", "apply_patch", "exec"],
            "deny": []
          }
        }
      }
    }
    ```
  </Tab>
  <Tab title="After (explicit agent)">
    ```json
    {
      "agents": {
        "entries": {
          "main": {
            "workspace": "~/.openclaw/workspace",
            "sandbox": { "mode": "off" }
          }
        }
      }
    }
    ```
  </Tab>
</Tabs>

<Note>
If your config still uses `agents.list` or `default` markers, run `openclaw doctor --fix` before starting the Gateway. For configs with older keys such as `sandbox.perSession`, `embeddedPi`, or `embeddedHarness`, [upgrade through `2026.9.5`](/install/updating#upgrading-very-old-versions) before installing the latest version.
</Note>

---

## Tool restriction examples

<Tabs>
  <Tab title="Read-only agent">
    ```json
    {
      "tools": {
        "allow": ["read"],
        "deny": ["exec", "write", "edit", "apply_patch", "process"]
      }
    }
    ```
  </Tab>
  <Tab title="Shell execution with filesystem tools disabled">
    ```json
    {
      "tools": {
        "allow": ["read", "exec", "process"],
        "deny": ["write", "edit", "apply_patch", "browser", "gateway"]
      }
    }
    ```

    <Warning>
    `exec` is a shell, so this agent can still write files wherever the host or sandbox allows. For a read-only agent, also deny `exec` and `process`, or set `agents.defaults.sandbox.workspaceAccess` to `"ro"` or `"none"`.
    </Warning>

  </Tab>
  <Tab title="Communication-only">
    This configuration limits the `communication` agent to session tools:

    ```json
    {
      "tools": {
        "sessions": { "visibility": "tree" }
      },
      "agents": {
        "entries": {
          "communication": {
            "tools": {
              "allow": ["sessions_list", "sessions_send", "sessions_history", "session_status"],
              "deny": ["exec", "write", "edit", "apply_patch", "read", "browser"]
            }
          }
        }
      }
    }
    ```

    `tools.sessions.visibility` applies to the whole Gateway, not one agent. With `tree`, an agent can access its current session and the sessions it spawns. The main session can still access every session of its agent. The default is `all`. See [`tools.sessions`](/gateway/config-tools#tools-sessions) and [`tools.agentToAgent`](/gateway/config-tools#tools-agenttoagent).

  </Tab>
</Tabs>

---

## Common pitfall: "non-main"

<Warning>
`agents.defaults.sandbox.mode: "non-main"` refers to the main session, not to an agent named `main`. External DMs, groups, and channels are still sandboxed, even when a DM shares the main conversation. To never sandbox an agent, set `agents.entries.*.sandbox.mode: "off"`.
</Warning>

---

## Testing

After configuring multi-agent sandbox and tools:

<Steps>
  <Step title="Check agent resolution">
    ```bash
    openclaw agents list --bindings
    ```
  </Step>
  <Step title="Verify sandbox containers">
    ```bash
    docker ps --filter "name=openclaw-sbx-"
    ```
  </Step>
  <Step title="Test tool restrictions">
    - Send a message requiring restricted tools.
    - Verify the agent cannot use denied tools.

  </Step>
  <Step title="Monitor logs">
    ```bash
    openclaw logs --follow | grep -E "routing|sandbox|tools"
    ```
  </Step>
</Steps>

---

## Troubleshooting

<AccordionGroup>
  <Accordion title="Agent not sandboxed despite `mode: 'all'`">
    Check that `agents.entries.*.sandbox.mode` does not set a different mode for that agent. It overrides `agents.defaults.sandbox.mode`.

  </Accordion>
  <Accordion title="Tools still available despite deny list">
    - A later level cannot grant a tool back, so check that the deny entry is at the right level. See the [filtering order](#tool-restrictions).
    - For MCP tools, use the name OpenClaw shows, such as `docs__read_docs` or `docs__*`.
    - For step-by-step debugging, see [Sandbox vs tool policy vs elevated](/gateway/sandbox-vs-tool-policy-vs-elevated).

  </Accordion>
  <Accordion title="Container not isolated per agent">
    - Default `scope` is `"agent"` (one container per agent id).
    - Set `scope: "session"` for one container per session, or `scope: "shared"` to reuse one container across agents.

  </Accordion>
</AccordionGroup>

---

## Related

- [Elevated mode](/tools/elevated)
- [Multi-agent routing](/concepts/multi-agent)
- [Sandbox configuration](/gateway/config-agents/sandbox#agentsdefaultssandbox)
- [Sandbox vs tool policy vs elevated](/gateway/sandbox-vs-tool-policy-vs-elevated) — debugging "why is this blocked?"
- [Sandboxing](/gateway/sandboxing) — full sandbox reference (modes, scopes, backends, images)
- [Session management](/concepts/session)
- [OpenShell](/gateway/openshell) — a managed sandbox backend a per-agent sandbox can delegate to
- [ACP agents](/tools/acp-agents) — a separate boundary: OpenClaw sandbox policy does not wrap ACP harness execution
- [Sub-agents](/tools/subagents) — the spawned sessions these limits clamp
