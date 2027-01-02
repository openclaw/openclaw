---
summary: "OpenClaw ACP runtime backend with plugin-owned session and transport management."
read_when:
  - You are installing, configuring, or auditing the acpx plugin
title: "ACPx plugin reference"
---

<!-- Generated file. Do not edit by hand.
Run `pnpm plugins:inventory:gen` to rebuild it. Hand-written text survives only
between the openclaw-plugin-reference:manual-start and
openclaw-plugin-reference:manual-end comment markers. -->

OpenClaw ACP runtime backend with plugin-owned session and transport management.

## Distribution

- Package: `@openclaw/acpx`
- Install route: npm or ClawHub: `@openclaw/acpx`

## Surface

- Skills

<!-- openclaw-plugin-reference:manual-start -->

## Configuration

Plugin keys live under `plugins.entries.acpx.config` and form a strict object:
an unknown key is rejected.

| Key                                             | Values                                                                                                             | Default                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| `nativeAgents`                                  | per-agent booleans (`opencode`, `qwen`, `pi`, `kilocode`, `copilot`, `grok-build`, `qoder`, `antigravity`, `vibe`) | enabled unless set to `false`                 |
| `cwd`                                           | non-empty path                                                                                                     | agent workspace                               |
| `stateDir`                                      | non-empty path                                                                                                     | `<state>/acpx`                                |
| `probeAgent`                                    | non-empty agent id                                                                                                 | first `acp.allowedAgents` entry, else `codex` |
| `permissionMode`                                | `approve-all` / `approve-reads` / `deny-all`                                                                       | `approve-reads`                               |
| `nonInteractivePermissions`                     | `deny` / `fail`                                                                                                    | `fail`                                        |
| `pluginToolsMcpBridge`                          | boolean                                                                                                            | `false`                                       |
| `openClawToolsMcpBridge`                        | boolean                                                                                                            | `false`                                       |
| `timeoutSeconds`                                | number ≥ 0.001                                                                                                     | `120`                                         |
| `agentProcessEnvAllow` / `agentProcessEnvBlock` | environment-variable name lists                                                                                    | unset                                         |
| `piSessionCatalog.enabled`                      | boolean                                                                                                            | `true`                                        |
| `mcpServers`                                    | map of MCP server configs                                                                                          | unset                                         |
| `agents.<id>`                                   | `{ command, args?, passRefreshLaunchId? }` for a custom ACP adapter                                                | unset                                         |

`permissionMode` and `nonInteractivePermissions` control how ACP permission
requests are approved and what happens when no reviewer is available;
`timeoutSeconds` is the runtime-operation timeout. The
[acpx setup guide](/tools/acp-agents-setup#permission-configuration) explains
these behaviors and shows `openclaw config set` examples.

### Native refresh launch ID

For a trusted custom launcher, set `agents.<id>.passRefreshLaunchId` to
`true` under `plugins.entries.acpx.config`. The owner sees a generated launch
ID when reserving a [native session refresh](/tools/acp-agents-setup) or
reading its pending status. Configure the launcher for that ID before sending
the next message. OpenClaw sets `ACPX_REFRESH_LAUNCH_ID` in the candidate ACP
process environment while preparing that refresh. Command arguments and ACP
messages stay the same.

The setting defaults to off, and `agentProcessEnvBlock` takes precedence. The
launcher uses the launch ID for correlation and owns its authorization checks.

## Pi native sessions

The bundled runtime auto-detects Pi's session store on the Gateway and paired
nodes. Stored sessions appear in the **Pi** sessions-sidebar group, with
transcript browsing from Pi's documented JSONL session format. Local rows also
offer **Continue**, which creates an OpenClaw session whose first turn resumes
the native Pi session through ACP. Pi retains the full model context from its
session file, and OpenClaw imports the recent native history into the adopted
session transcript. Very long transcripts import only their most recent 200
items using a 512 KiB serialized-item budget. Paired-node rows remain view-only.
Custom session
directories outside the store scanned by `pi-acp` remain browse-only because the
adapter cannot resume those files by id.

The catalog honors project and global `settings.json` session directories plus
`PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR`. Relative paths resolve
from the directory containing their `settings.json` file.

Turn **Pi Session Catalog** off under **Config > Plugins > ACPX Runtime** to
disable discovery. It is enabled by default.

<!-- openclaw-plugin-reference:manual-end -->

## Related docs

- [acpx](/tools/acp-agents-setup)
