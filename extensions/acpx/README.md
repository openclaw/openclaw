# @openclaw/acpx

Official ACP runtime backend for OpenClaw.

ACPx lets OpenClaw run external coding harnesses through the Agent Client Protocol while OpenClaw still owns sessions, channels, delivery, permissions, and Gateway state.

## Install

```bash
openclaw plugins install @openclaw/acpx
```

Restart the Gateway after installing or updating the plugin.

The generated Codex and Claude ACP wrappers prefer the installed adapter while its
entry file exists. If plugin capture cleanup removes that file, the next launch
uses the existing pinned `npm exec` / `npx` fallback. This may require registry
access when the pinned package is not cached. Restart the Gateway after updating
to regenerate wrappers written by an older plugin version.

## What it provides

- ACP-backed agent runtime sessions.
- Built-in ACPX harness targets, including `grok-build` for the Grok Build CLI.
- Plugin-owned session and transport management.
- MCP bridge helpers for OpenClaw tools and plugin tools.
- Static runtime assets used by the ACP process bridge.

ACPX reuses a one-shot session's recorded conversation when the agent supports
loading or resuming sessions, including after completion or a Gateway restart.
Completion releases the worker; reset and deletion prevent reuse.

## Native agents in the model picker

Install GitHub Copilot CLI, Google Antigravity CLI, Grok Build, Kilo Code, Mistral Vibe, OpenCode, Pi ACP, Qoder CLI, or Qwen Code and complete its login on the Gateway host,
then refresh the model catalog. Choose one of its models to use that agent in ordinary chat.
The agent owns its credentials; OpenClaw keeps the conversation transcript and asks for approval
when the agent requests permission. Pi does not request tool approval unless an extension adds it.
The same selection works in the web app and channels.

The runtime and provider IDs are `acp-antigravity`, `acp-copilot`, `acp-grok-build`, `acp-kilocode`, `acp-opencode`, `acp-pi`, `acp-qoder`, `acp-qwen`, and `acp-vibe`.
Each model keeps its native ID, including any slashes. Configured ACP agent commands take
precedence over installed defaults. Catalog refresh uses installed commands and does not install
missing agents. Explicit ACP commands and bindings keep their existing agent names.

Models settings lists detected agents on the Gateway machine. Turn each native agent on or off
there, or set `plugins.entries.acpx.config.nativeAgents.<id>` to `false` (`antigravity`, `copilot`, `grok-build`, `kilocode`,
`opencode`, `pi`, `qoder`, `qwen`, or `vibe`). Installed agents are enabled by default. Disabling an agent prevents new native turns
and catalog discovery without interrupting a running turn or deleting history. Classic ACP
commands and `acp.allowedAgents` keep their existing behavior. Detection checks installed
executables; it does not prove that an agent is logged in or can serve a model.

For GitHub Copilot CLI, run `copilot login` under the Gateway's OS account before refreshing
the catalog. Copilot owns GitHub authentication, model access, and plan usage. Its explicitly
configured BYOK providers remain CLI-owned and can incur separate API charges; OpenClaw does
not select a BYOK route for it. See the
[Copilot setup and billing notes](https://docs.openclaw.ai/tools/acp-agents-setup#github-copilot-cli-in-native-chat).

Grok Build uses the installed `grok agent stdio` command and its own login and model catalog.
See [Grok Build setup](https://docs.openclaw.ai/tools/acp-agents-setup#grok-build-in-native-chat).

Native picker runtimes run on the Gateway host and use the native app's permissions.
OpenClaw checks that execution choice before dispatching a chat turn; ACP runners do not
implement OpenClaw sandboxing or workspace-only filesystem confinement.

When optional chat restrictions cannot be enforced, an administrator can choose
**Continue for this session** to use the native app's permissions. This grants Full Access
and turns off optional sandboxing for that chat only; agent-wide and global settings
stay unchanged. After a refused message, confirmation retries that message once.
Confirming a model selection without a pending message does not send anything.

A creator-role-required sandbox cannot be removed, and remote execution placement
is not supported. Choose a compatible runtime when those boundaries must remain.
OpenClaw's Read Only, Guarded, and Workspace permission modes are not supported
by these native runtimes.

Native tool permission requests still require their one-shot approval. Once approved,
delegated filesystem writes do not encounter a second ACPX terminal approval gate.
Classic ACP sessions keep their configured `permissionMode`. The ACP client's
delegated filesystem remains rooted at its session cwd; this is not a sandbox for
the native process's own filesystem access.

Mistral Vibe uses the `vibe-acp` executable shipped with Vibe. Set up Vibe as
the Gateway user and make `vibe-acp` available on its `PATH`. The picker lists
models advertised by Vibe, not the direct Mistral API catalog. See the
[Vibe setup notes](https://docs.openclaw.ai/tools/acp-agents-setup#mistral-vibe-in-native-chat).

Qoder uses the pinned `qodercli --acp` launcher. Make `qodercli` available on `PATH`
for the Gateway's OS account. Qoder owns its login, account model catalog, custom
providers, and billing. See the
[Qoder setup notes](https://docs.openclaw.ai/tools/acp-agents-setup#qoder-cli-in-native-chat).

Antigravity runs as `agy acp` when the Antigravity CLI (1.5 or later) is on `PATH`; it uses the
CLI's own Google sign-in (`agy acp --login`) and account model catalog.
Without the CLI on `PATH`, the standalone `agy_acp_server.par` runtime from the ACP registry
(`agy_acp_server.exe` on Windows) is the fallback, with its own sign-in. A configured
`agents.antigravity` command replaces both. See the
[Antigravity setup notes](https://docs.openclaw.ai/tools/acp-agents-setup#google-antigravity-in-native-chat).

Catalog refresh closes its local connection. The native agent owns any history it creates.
Reset and deletion close the local session and prevent its reuse, including after a Gateway restart.
Native history stays with the agent; these operations do not delete it.

## Configure

Use the ACP docs for harness-specific setup, permission modes, and model/runtime selection:

- https://docs.openclaw.ai/tools/acp-agents-setup
- https://docs.openclaw.ai/tools/acp-agents

`grok-build` is an agent target (`agentId: "grok-build"`), not the xAI model id
`xai/grok-build-0.1`. The target launches the installed Grok Build CLI through
`grok agent stdio`.

### Operation timeouts

Use positive milliseconds in the top-level `timeouts` map. For example,
`{ "timeouts": { "plugin.acpx.runtime-operation": 180000 } }` allows three
minutes per native control request. If set, `plugins.entries.acpx.config.timeoutSeconds`
takes precedence over `plugin.acpx.runtime-operation`.

`/acpx threads` has a separate deadline for searching across pages. With
`timeoutSeconds: 7`, each page gets up to seven seconds, and the search still
gets 120 seconds in total. Set `plugin.acpx.native-session-command` to change
that total. Neither setting extends a turn deadline or disables cancellation.

| Key (prefix each with `plugin.acpx.`) |   Default (ms) | What it controls                                                                                                             |
| ------------------------------------- | -------------: | ---------------------------------------------------------------------------------------------------------------------------- |
| `runtime-operation`                   |         120000 | Startup health check, native control requests, catalog inspection, and each native session list or fork request              |
| `native-session-command`              |         120000 | Total search time for `/acpx threads`, or time to create the fork for `/acpx resume --fork`                                  |
| `activity-grace` / `tool-liveness`    | 60000 / 900000 | How long normal activity or an active tool counts as recent progress                                                         |
| `final-usage`                         |           1000 | Final usage lookup, also bounded by the remaining turn budget                                                                |
| `approval-transport`                  |         130000 | Wait for the approval transport; does not extend an approval's validity                                                      |
| `pi-catalog-node`                     |          20000 | Pi catalog reads on a node                                                                                                   |
| `agy-version`                         |          10000 | Antigravity CLI version probe                                                                                                |
| `process-list`                        |           2000 | Process inventory during cleanup                                                                                             |
| `terminate-grace`                     |            750 | Grace after requesting termination before force-stopping survivors                                                           |
| `native-cancel-grace`                 |          10000 | Grace for an aborted native turn to settle before force-stopping its worker                                                  |
| `adapter-orphan-grace`                |           1500 | Grace for an orphaned adapter to exit after its wrapper requests termination; applied when the Gateway generates the wrapper |

## Package

- Plugin id: `acpx`
- Package: `@openclaw/acpx`
- Minimum OpenClaw host: `2026.4.25`
