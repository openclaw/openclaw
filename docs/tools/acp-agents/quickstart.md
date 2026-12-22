---
summary: "Install the acpx ACP runtime plugin, confirm it is usable, and pick a harness target id"
title: "ACP agents quickstart"
read_when:
  - You are installing or enabling the ACP runtime plugin
  - You need the first-run gotchas and runtime prerequisites
  - You need the supported harness target ids for /acp spawn
---

## Does this work out of the box?

Yes, after installing the official ACP runtime plugin:

```bash
openclaw plugins install @openclaw/acpx
openclaw config set plugins.entries.acpx.enabled true
```

Then run `/acp doctor` in chat to check that it is ready. If a spawn reports that the
backend is unavailable, fix what `/acp doctor` shows and run it again.

Agents see ACP spawning only when ACP is enabled, the backend is healthy, and the session
is not sandboxed. Changes to `acp.*` settings apply without restarting the Gateway.

ACP session state is stored in `acpx/` inside the OpenClaw state directory. Set
`plugins.entries.acpx.config.stateDir` to change it. If acpx warns that it still uses an
old location, run `openclaw doctor --fix`, or set `stateDir` to the path in the warning.

<AccordionGroup>
  <Accordion title="First-run gotchas">
    - If `plugins.allow` is set, it **must** include `acpx`. `/acp doctor` reports a missing entry.
    - Sign in to the harness on the Gateway host first.
    - Except for Codex, adapters can be downloaded with `npx` on first use. Without npm or network access, install the adapter another way.
    - Codex ACP uses its own `CODEX_HOME`. OpenClaw copies trusted projects, `model`, `model_provider`, `model_reasoning_effort`, `model_context_window`, `sandbox_mode`, safe `model_providers.<name>` fields, and your app, plugin, and tool restrictions. It does not copy auth, notifications, hooks, server commands, or automatic approval settings.

  </Accordion>
  <Accordion title="Runtime prerequisites">
    ACP starts a real program on the Gateway host. That program uses its own sign-in, models,
    file access, and tools. If something fails, check that:

    - `/acp doctor` reports an enabled, healthy backend.
    - The target id is allowed by `acp.allowedAgents` when that allowlist is set.
    - The harness command can start on the Gateway host.
    - Provider auth is present for that harness (`claude`, `codex`, `gemini`, `opencode`, `droid`, etc.).
    - The selected model exists for that harness. Model ids differ between harnesses.
    - The requested `cwd` exists and is accessible.
    - The [permission mode](/tools/acp-agents-setup#permission-configuration) allows the work. Runs without an approval route cannot answer prompts.

  </Accordion>
</AccordionGroup>

ACP harnesses **cannot** call OpenClaw tools by default. To allow it, enable the MCP
bridges in [ACP agents setup](/tools/acp-agents-setup).

## Supported harness targets

With the `acpx` backend, use these ids as `/acp spawn <id>` or
`sessions_spawn({ runtime: "acp", agentId: "<id>" })` targets:

| Harness id    | Typical backend                                | Notes                                                                               |
| ------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------- |
| `antigravity` | Google Antigravity CLI (`agy acp`)             | Requires `agy` 1.5 or later on the host, signed in as the Gateway's OS account.     |
| `claude`      | Claude Code ACP adapter                        | Requires Claude Code auth on the host.                                              |
| `codex`       | Codex ACP adapter                              | Explicit ACP fallback only when native `/codex` is unavailable or ACP is requested. |
| `copilot`     | GitHub Copilot ACP adapter                     | Requires Copilot CLI/runtime auth.                                                  |
| `cursor`      | Cursor CLI ACP (`cursor-agent acp`)            | Override the acpx command if a local install exposes a different ACP entrypoint.    |
| `droid`       | Factory Droid CLI                              | Requires Factory/Droid auth or `FACTORY_API_KEY` in the harness environment.        |
| `fast-agent`  | fast-agent-mcp ACP adapter                     | Fetched on demand with `uvx`.                                                       |
| `gemini`      | Gemini CLI ACP adapter                         | Requires Gemini CLI auth or API key setup.                                          |
| `grok-build`  | Grok Build CLI (`grok agent stdio`)            | Requires Grok Build installed and authenticated on the host.                        |
| `iflow`       | iFlow CLI                                      | Requires the CLI on the host.                                                       |
| `kilocode`    | Kilo Code CLI                                  | Fetched on demand with `npx`.                                                       |
| `kimi`        | Kimi/Moonshot CLI                              | Requires Kimi/Moonshot auth on the host.                                            |
| `kiro`        | Kiro CLI                                       | Requires the CLI on the host.                                                       |
| `mux`         | Mux CLI ACP adapter                            | Fetched on demand with `npx`.                                                       |
| `opencode`    | OpenCode ACP adapter                           | Requires OpenCode CLI/provider auth.                                                |
| `openclaw`    | OpenClaw Gateway bridge through `openclaw acp` | Lets an ACP-aware harness talk back to an OpenClaw Gateway session.                 |
| `pool`        | Poolside Agent (`pool acp`)                    | Requires the Poolside CLI installed and authenticated on the Gateway host.          |
| `qoder`       | Qoder CLI                                      | Requires the CLI on the host.                                                       |
| `qwen`        | Qwen Code / Qwen CLI                           | Requires Qwen-compatible auth on the host.                                          |
| `trae`        | Trae CLI ACP adapter                           | Requires the CLI on the host.                                                       |

`pi` (pi-acp) also works. `grok-build` is a harness id; `xai/grok-build-0.1` is a model for
OpenClaw model fields.

`acp.allowedAgents` also applies to custom acpx aliases.

## Related

- [ACP agents](/tools/acp-agents)
- [ACP agents setup](/tools/acp-agents-setup)
- [ACP agents runbook](/tools/acp-agents/runbook)
