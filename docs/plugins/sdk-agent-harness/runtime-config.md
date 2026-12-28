---
summary: "Operator config for the native Codex harness mode and for strict provider or model runtime policy"
read_when:
  - You are enabling the bundled Codex harness for embedded turns
  - You want harness selection to fail instead of falling back
  - You need provider, model, or per-agent `agentRuntime` config examples
title: "Agent harness runtime configuration"
sidebarTitle: "Runtime configuration"
---

How to turn on native Codex mode, and how to pin a provider, model, or agent to one runtime so a missing harness fails instead of using the embedded runtime. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

## Native Codex harness mode

The bundled `codex` harness runs OpenClaw agent turns in Codex. Enable the `codex`
plugin, and add `codex` to `plugins.allow` if your config uses an allowlist. Use
`openai/gpt-*` model refs. Old `codex/*` refs still work; repair them with
`openclaw doctor --fix`.

Set provider or model `agentRuntime.id: "codex"` to require Codex. A Codex runtime
failure is not retried through another runtime. See [Codex harness](/plugins/codex-harness).

## Agents API environment

Set `plugins.entries.agentsapi.config.environment` to `openai_hosted` (the default) or
`self_hosted`. For `self_hosted` you run the executor and its webhook controller
yourself; see [Self-hosted execution](/plugins/agentsapi#self-hosted-execution).

`plugins.entries.agentsapi.config.hostExecutorSkillDirectories` lists absolute skill
directories on the executor host. OpenClaw does not copy the files or apply its per-skill
eligibility filters to them. Hosted sessions ignore this list.

Reset the OpenClaw session after changing the environment, workspace, or skill
directories.

## Agents API HTTP MCP servers

The Agents API harness uses enabled HTTP servers from `mcp.servers` and plugin MCP
bundles. Set `transport: "streamable-http"`, a `url`, and optional `headers` on each
server. Connections run from the session's execution environment, so a self-hosted
executor can reach private-network services.

- `toolFilter.include` must list exact names. Exclusions and session tool denials need an
  include list.
- Wildcards, Gateway-managed OAuth, legacy SSE, stdio, custom TLS settings, and
  requester-scoped connections are not supported. A server with only a `url` counts as
  legacy SSE.
- An unsupported server, or one whose headers cannot be resolved, is skipped with an error
  log. Other servers stay available.
- Reset the session after you change MCP configuration or credentials.

Harness authors can use two helpers from `openclaw/plugin-sdk/agent-harness-runtime`:

- `loadAgentHarnessMcpConfig` merges bundle and operator definitions with session
  overrides. It returns connection config, diagnostics, and the names of omitted servers,
  without opening connections. Read each server's `transport` field; the harness decides
  what to do when it is missing.
- `decodeHeaderEnvPlaceholder` recognizes `${NAME}` and `Bearer ${NAME}` header
  references. The harness resolves the value.

## Runtime strictness

The default runtime policy is `auto`: a registered harness can claim a compatible route,
and the embedded runtime handles the turn when none does. A model prefix alone never
selects a harness.

Set an explicit runtime such as `agentRuntime.id: "codex"` when a missing harness should
fail instead. It does not make an incompatible route compatible. To always use the
embedded runtime, set `agentRuntime.id: "openclaw"`.

To request Codex for embedded runs:

```json
{
  "models": {
    "providers": {
      "openai": {
        "agentRuntime": {
          "id": "codex"
        }
      }
    }
  },
  "agents": {
    "defaults": {
      "model": "openai/gpt-6-astra"
    }
  }
}
```

To use a CLI backend for one model, put the runtime on that model entry:

```json
{
  "agents": {
    "defaults": {
      "model": "anthropic/claude-opus-5",
      "models": {
        "anthropic/claude-opus-5": {
          "agentRuntime": {
            "id": "claude-cli"
          }
        }
      }
    }
  }
}
```

Per-agent overrides use the same model-scoped shape:

```json
{
  "agents": {
    "entries": {
      "codex-only": {
        "model": "openai/gpt-6-astra",
        "models": {
          "openai/gpt-6-astra": {
            "agentRuntime": { "id": "codex" }
          }
        }
      }
    }
  }
}
```

A runtime set for a whole agent is ignored:

```json validate=false
{
  "agents": {
    "defaults": {
      "agentRuntime": {
        "id": "codex"
      }
    }
  }
}
```

With an explicit plugin runtime, a turn fails early when the harness is not registered or
rejects the model without a declared fallback. A custom request transport can still
trigger that fallback, so check the harness named in the completed result to confirm what
ran.

This setting does not affect image, video, music, TTS, PDF, or other provider-specific
model routing.
