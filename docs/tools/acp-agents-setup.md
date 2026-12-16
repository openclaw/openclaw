---
summary: "Setting up ACP agents: acpx harness config, plugin setup, permissions"
read_when:
  - Installing or configuring the acpx harness for Claude Code / Codex / Gemini CLI
  - Enabling the plugin-tools or OpenClaw-tools MCP bridge
  - Configuring ACP permission modes
title: "ACP agents — setup"
---

For the overview, operator runbook, and concepts, see [ACP agents](/tools/acp-agents).

This page covers acpx harness config, plugin setup for the MCP bridges, and permission configuration.

Use this page only when you are setting up the ACP/acpx route. For native Codex
app-server runtime config, use [Codex harness](/plugins/codex-harness). For
OpenAI API keys or Codex OAuth model-provider config, use
[OpenAI](/providers/openai).

Codex has two OpenClaw routes:

| Route                      | Config/command                                         | Setup page                              |
| -------------------------- | ------------------------------------------------------ | --------------------------------------- |
| Native Codex app-server    | `/codex ...`, `openai/gpt-*` agent refs                | [Codex harness](/plugins/codex-harness) |
| Explicit Codex ACP adapter | `/acp spawn codex`, `runtime: "acp", agentId: "codex"` | This page                               |

Prefer the native route unless you explicitly need ACP/acpx behavior.

## Set up a coding app

You can use a coding app’s models in OpenClaw chat without adding a separate
provider account in OpenClaw.

1. On **the computer that runs OpenClaw**, install the command-line version of an
   app listed in **Settings → Models → Installed agents**. Use the app’s guide:
   [GitHub Copilot CLI](#github-copilot-cli-in-native-chat),
   [Google Antigravity](#google-antigravity-in-native-chat), [Grok Build](#grok-build-in-native-chat),
   [Kilo Code](https://kilo.ai/docs/code-with-ai/platforms/cli), [Mistral Vibe](#mistral-vibe-in-native-chat),
   [OpenCode](https://opencode.ai/docs/),
   [Pi](https://github.com/earendil-works/pi) with its [ACP adapter](https://github.com/svkozak/pi-acp),
   [Qoder CLI](#qoder-cli-in-native-chat), or [Qwen Code](https://github.com/QwenLM/qwen-code).
2. Open the app as the OS user that runs OpenClaw and complete its sign-in or
   model setup. Installing it on the device you use to view the dashboard does
   not help if OpenClaw runs on a different computer.
3. Return to **Installed agents** and select **Check again**. If the app is off,
   enable it and review its [permissions](#permissions-for-native-chat-runtimes).
   Once its models are available, choose one from the model picker in chat.

## acpx harness support (current)

Built-in acpx harness aliases (from the pinned `acpx` dependency):

| Alias         | Wraps                                                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `antigravity` | [Google Antigravity CLI](https://antigravity.google/docs/cli/install/) (`agy acp`), else an installed `agy_acp_server.par` |
| `claude`      | [Claude Code](https://claude.ai/code)                                                                                      |
| `codex`       | [Codex CLI](https://developers.openai.com/codex/cli)                                                                       |
| `copilot`     | [GitHub Copilot CLI](https://docs.github.com/en/copilot/concepts/agents/copilot-cli/about-copilot-cli)                     |
| `cursor`      | [Cursor CLI](https://cursor.com/docs/cli/acp) (`cursor-agent acp`)                                                         |
| `droid`       | [Factory Droid](https://www.factory.ai)                                                                                    |
| `fast-agent`  | [fast-agent](https://fast-agent.ai)                                                                                        |
| `gemini`      | [Gemini CLI](https://github.com/google-gemini/gemini-cli)                                                                  |
| `grok-build`  | [Grok Build](https://docs.x.ai/build/overview) (`grok agent stdio`)                                                        |
| `iflow`       | [iFlow CLI](https://github.com/iflow-ai/iflow-cli)                                                                         |
| `kilocode`    | [Kilocode](https://kilocode.ai)                                                                                            |
| `kimi`        | [Kimi CLI](https://github.com/MoonshotAI/kimi-cli)                                                                         |
| `kiro`        | [Kiro CLI](https://kiro.dev)                                                                                               |
| `mcode`       | MiniMax Code (`mcode acp`; install and authenticate its CLI on the Gateway host)                                           |
| `mux`         | [Mux](https://mux.coder.com)                                                                                               |
| `opencode`    | [OpenCode](https://opencode.ai)                                                                                            |
| `openclaw`    | OpenClaw ACP bridge (native `openclaw acp`)                                                                                |
| `pi`          | [Pi Coding Agent](https://github.com/earendil-works/pi)                                                                    |
| `pool`        | Pool (`pool acp`)                                                                                                          |
| `qoder`       | [Qoder CLI](https://docs.qoder.com/cli/acp)                                                                                |
| `qwen`        | [Qwen Code](https://github.com/QwenLM/qwen-code)                                                                           |
| `trae`        | [Trae CLI](https://docs.trae.cn/cli)                                                                                       |
| `zeroclaw`    | ZeroClaw (`zeroclaw acp`)                                                                                                  |

`factory-droid` and `factorydroid` also resolve to the built-in `droid` adapter.

When OpenClaw uses the acpx backend, prefer these values for `agentId` unless your acpx config defines custom agent aliases.
`grok-build` is an ACPX agent target, not the xAI model id `xai/grok-build-0.1`. Use `agentId: "grok-build"` to launch the Grok Build CLI through ACP; use `xai/grok-build-0.1` only when selecting that model on OpenClaw's xAI provider route.
If your local Cursor install still exposes ACP as `agent acp`, override the `cursor` agent command in your acpx config instead of changing the built-in default.

Direct acpx CLI usage can also target arbitrary adapters via `--agent <command>`, but that raw escape hatch is an acpx CLI feature (not the normal OpenClaw `agentId` path).

Model control is adapter-capability dependent. Codex ACP model refs are
normalized by OpenClaw before startup. Other harnesses need an advertised model
config option with `session/set_config_option`, or legacy ACP `models` with
`session/set_model`. Without supported ACP model control or an adapter-specific
startup model flag, OpenClaw/acpx cannot force a model selection.

## GitHub Copilot CLI in native chat

GitHub Copilot CLI can serve ordinary OpenClaw chat through the installed-agent
model picker, including web chat and channels. This route uses the local
`copilot --acp --stdio` process, not an OpenClaw API-provider credential.

Install an ACP-capable CLI and sign in under the same OS account that runs the
Gateway. Copilot CLI 1.0.86 supports model discovery and selection over ACP:

```bash
npm install -g @github/copilot
copilot --version
copilot login
```

Refresh the model catalog, then choose an `acp-copilot/<model-id>` entry. OpenClaw
uses only the models advertised by that CLI; it does not supply a static model
list. Installation detection alone does not prove authentication or model access.
To prevent new native Copilot turns and catalog discovery, set
`plugins.entries.acpx.config.nativeAgents.copilot` to `false`. Classic
`/acp spawn copilot` sessions and `acp.allowedAgents` are separate.

Copilot owns authentication and billing:

- Native GitHub authentication uses the CLI's OAuth login or its supported GitHub
  token routes, including an authenticated `gh` fallback. Environment tokens
  (`COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`) can override a stored login.
- Copilot model usage consumes the account's plan allowance. Do not assume a
  model is free because its catalog entry is available; check the account's
  included usage and additional-usage budget.
- Explicit CLI BYOK configuration (`COPILOT_PROVIDER_*`,
  `COPILOT_PROVIDERS_CONFIG`, or the CLI's `providers.json`) can route model
  requests to a separately billed provider even when GitHub login is available.
  Configure that route deliberately. OpenClaw does not choose it or copy an
  OpenClaw API credential into the native harness.

See GitHub's [CLI authentication guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli)
and [Copilot billing guide](https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/billing)
for account and plan requirements. Native chat permission and sandbox boundaries
below still apply.

## Grok Build in native chat

Install [Grok Build](https://docs.x.ai/build/overview) on the Gateway host and run
`grok login` under the Gateway's OS account. The native picker launches
`grok agent stdio`, the vendor's [ACP command](https://docs.x.ai/build/cli/headless-scripting#acp).
Grok owns authentication, model access, and billing; OpenClaw does not forward an
OpenClaw xAI provider credential to it.

Refresh the model catalog, then choose an `acp-grok-build/<advertised-model-id>`
entry. OpenClaw preserves the model IDs advertised by the installed CLI. The
`grok-build` agent target is not a model ID, and the native picker does not use
the OpenClaw xAI API provider's model list.

Grok's [model-switch implementation](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-shell/src/agent/handlers/model_switch.rs)
can reject a switch to an incompatible agent type after a turn has run. Start a
new chat for that selection; OpenClaw does not discard the existing conversation
to retry it. Native chat permission and sandbox boundaries below still apply.

To prevent new native Grok turns and catalog discovery, set
`plugins.entries.acpx.config.nativeAgents.grok-build` to `false`. Classic
`/acp spawn grok-build` sessions and `acp.allowedAgents` remain separate.

## Mistral Vibe in native chat

Install [Mistral Vibe](https://github.com/mistralai/mistral-vibe) on the Gateway
host and run `vibe` as the Gateway user to complete setup. Make sure the Gateway
can find `vibe-acp` on its `PATH`. Vibe is off by default: in **Settings → Models →
Installed agents**, turn on Mistral Vibe (or set
`plugins.entries.acpx.config.nativeAgents.vibe` to `true`), select **Check
again**, then choose an `acp-vibe/<model-id>` entry in chat.

For a standard `mistral/<model-id>` that Vibe also advertises, set
`agents.defaults.models["mistral/<model-id>"].agentRuntime.id` to `"acp-vibe"`
to use Vibe by default for that model. To keep the OpenClaw runtime as the
default and offer Vibe in the picker instead, add `"acp-vibe"` to the model’s
`pickerRuntimes`. Installing Vibe does not change standard Mistral routes. Vibe is offered only
for the official Mistral endpoint; a custom provider or model endpoint keeps
the OpenClaw runtime.
Use the standalone `acp-vibe/<model-id>` route for models only Vibe advertises.

Vibe manages its own credentials, tools, and model menu. Configuring the
direct Mistral provider in OpenClaw does not sign you in to Vibe. Review
Vibe's local shell, file, web, and subagent permissions before use.

Set `plugins.entries.acpx.config.nativeAgents.vibe` back to `false` to stop native
discovery and new native turns. An explicit `agents.vibe` command overrides
the default launcher.

## Qoder CLI in native chat

Install Qoder CLI and sign in under the OS account that runs the Gateway, then
refresh the model catalog and choose an `acp-qoder/<model-id>` entry. Qoder CLI
1.1.81 exposes its account model catalog and model selection over ACP. OpenClaw
uses each advertised ID unchanged, including any slashes;
it does not supply a static model list or an OpenClaw API credential.

The pinned acpx launcher is `qodercli --acp`. Make `qodercli` available on `PATH`
for the OS account that runs the Gateway. Configure custom providers and billing
choices in Qoder itself. Qoder CLI is separate from QoderWork.

Set `plugins.entries.acpx.config.nativeAgents.qoder` to `false` to disable new
native Qoder turns and catalog discovery. Classic `/acp spawn qoder` sessions
and `acp.allowedAgents` keep their existing behavior. Installation detection does
not prove sign-in, model entitlement, or successful execution.

See Qoder's [ACP guide](https://docs.qoder.com/cli/acp) and
[custom model guide](https://docs.qoder.com/cli/custom-models).
The native permission and sandbox boundaries below still apply, including
Qoder's subagents, scheduled tasks, and media tools.

## Google Antigravity in native chat

Install Google's [Antigravity CLI](https://antigravity.google/docs/cli/install/)
(`agy`, version 1.5 or later) on the Gateway host and sign in to it as the OS
account that runs the Gateway. The CLI serves ACP itself through `agy acp` and
uses the CLI's own sign-in, so there is nothing else to download or configure.
OpenClaw uses `agy acp` whenever `agy` is on that account's `PATH`. A CLI older
than 1.5 has no `acp` command: the row then asks you to run `agy update`.

If the CLI is installed but not signed in, **Models → Installed agents** shows
**Sign-in required** and a **Sign in to Google Antigravity** button. The button
opens Google's sign-in page and asks for the code or the address of the page you
land on, so the browser can be on another computer. The CLI saves the sign-in
itself, and the models load when the dialog finishes. You can also run the
command the row shows, for example `agy acp --login`, in a terminal on the
Gateway host, then choose **Check again**. Signing in needs an administrator
connection.

Choose an `acp-antigravity/<model-id>` entry. The CLI advertises the models of
the signed-in account; OpenClaw uses each advertised ID unchanged and does not
supply an OpenClaw API credential. OpenClaw stores no Antigravity credential:
the CLI keeps its own sign-in. Antigravity loads and resumes its own sessions,
so a conversation continues after a Gateway restart.

To list models and check sign-in, OpenClaw opens a short `agy acp` session in a
temporary data directory that holds only a link to the CLI's sign-in token, then
deletes it. Model list refreshes leave no empty conversations in
`~/.gemini/antigravity-cli`. This applies to Antigravity CLI 1.5.25 and later
launched as `agy acp`; a configured command or an older CLI runs the check in its
usual data directory.

Set `plugins.entries.acpx.config.nativeAgents.antigravity` to `false` to
disable new native Antigravity turns and catalog discovery. Classic
`/acp spawn antigravity` sessions and `acp.allowedAgents` keep their existing
behavior; those sessions also launch `agy acp` when `agy` is on `PATH`. Installation detection does not prove sign-in.

Antigravity asks some fixed-choice questions through ACP permission requests.
acpx cancels those questions and reports that the answer needs an interactive
Antigravity client. Ordinary tool permissions follow the chat's access: see
[Permissions for native chat runtimes](#permissions-for-native-chat-runtimes).
The native permission and sandbox boundaries below apply, including
Antigravity's browser, scheduling, subagent and image tools.

Antigravity reports Google backend failures as reply text, such as
`⚠ NOT_FOUND (code 404): Requested entity was not found.`, and then ends the
turn normally. When the agent identifies itself as Antigravity over ACP,
OpenClaw keeps these notices out of the chat. After a temporary failure (HTTP
429, a 5xx status, or a 404 partway through a turn) OpenClaw waits briefly and
sends `continue` once in the same Antigravity conversation, which still holds
the earlier tool results. If the retry also fails,
or the failure is not temporary, the turn fails with the provider error, and a
configured fallback model can answer instead. A `⚠ Verification Required`
notice fails the turn with steps to verify the Google account.

To use an installed agent for new chats, choose one of its `acp-…` models under
**Models → Defaults**. You do not need to select the runtime again in each chat.

An installed agent's models accept image attachments when the agent advertises
image prompts over ACP; otherwise OpenClaw saves the image and sends its path.
OpenClaw uses the context window the agent reports during a turn for that chat's
usage and compaction; a configured model context limit still takes precedence.

When a native agent starts fresh or missed turns that ran elsewhere, OpenClaw
sends that earlier conversation as readable text ahead of the new message. It
leaves out thinking and signatures and shortens long tool output. The history
fits in what the model's context window leaves after the instructions and the
new message. A compaction summary comes first, followed by the newest turns.
When there is room, a short note marks anything left out. Google Antigravity
also caps prompt text near 192 KB, so OpenClaw shortens history to keep
Antigravity prompt text within 160 KiB. The instructions and the new message are
always sent whole, even when they alone exceed that limit or the context window;
the history is then left out. Internal continuations, plugin refreshes and
retries of the current turn keep their existing delivery.

Installed native agents keep their own sign-in. During discovery, `/models` can
report **Checking native agent** without requiring an OpenClaw API key. If
availability is unconfirmed, check the native app on the Gateway host and run
`/models` again.

### Registry runtime fallback

Without `agy` on the Gateway account's `PATH`, OpenClaw uses Antigravity's
standalone ACP runtime from the
[ACP registry entry](https://github.com/agentclientprotocol/registry/blob/main/antigravity-acp/agent.json).
Keep `agy_acp_server.par` (`agy_acp_server.exe` on Windows) and its
`localharness_external` helper in one directory on `PATH` for the OS account
that runs the Gateway, or set `ANTIGRAVITY_HARNESS_PATH` to the helper's
absolute path. This runtime has its own Google sign-in, separate from the CLI;
after signing in through it, select that method in
`~/.gemini/antigravity-acp/settings.json` (the directory follows `GEMINI_HOME`):

```json validate=false
{ "auth": { "type": "oauth-personal" } }
```

A command configured in `plugins.entries.acpx.config.agents.antigravity`
replaces both launches.

## Agent sessions in native chat

A chat that uses an installed agent (an `acp-…` model) can continue a session
that the agent saved itself, for example one you started in the agent's own
terminal app. The commands need an owner or an `operator.admin` connection:

- `/acpx threads [filter]` lists up to 10 of the agent's sessions for the chat's
  working directory, with their titles, directories and update times. The filter
  matches titles and session IDs across pages until it finds 10 matches or reaches
  the end of the agent's list. If a later page fails, the reply keeps any matches
  already found and says the search did not finish.
- `/acpx resume <session-id>` attaches the current chat to that session right
  away and confirms it. Later messages continue it with the agent's own history.
  OpenClaw does not resend this chat's earlier messages or its startup
  instructions to the attached session, and does not import the agent's history
  into the chat transcript.
- `/acpx resume <session-id> --fork` forks the session first and attaches the
  chat to the fork. The original session stays unchanged.

The commands use the agent that the chat already runs. In a chat that has not
used an agent yet, add `--agent <id>` (for example `--agent antigravity`); the
reply lists the installed agents when it is missing. The attached session
continues while the chat uses that agent.

`/acpx resume` refuses while a turn is running in the chat; run it again when
the turn finishes. The commands use the chat's working directory: the session's
own directory, else the OpenClaw agent's configured `cwd`, else its workspace.
The configured `cwd` is read from the `agents.entries` key that matches the
OpenClaw agent id exactly; a key that differs only in letter case falls back to
`agents.defaults.cwd` or the workspace.

Listing and forking use the agent's `session/list` and `session/fork` support;
an agent that does not advertise one replies that it does not support it.
Attaching uses `session/resume` or `session/load`. `/new` and `/reset` start a
fresh agent session as usual.

When a chat's tool access is restricted, OpenClaw runs Antigravity in a private
session store separate from the CLI's own sessions. Those turns continue their
own private session rather than the attached one, and `/acpx` notes this.

<a id="tool-profiles-for-native-chat-runtimes" />

## Permissions for native chat runtimes

Enable an installed agent from **Models → Installed agents**. For a runtime that
uses its own native permissions, OpenClaw asks **Use {runtime}’s native permissions?**
before enabling it. Accepting remembers consent for the selected OpenClaw agent
in the same config update as enablement. New chats using that runtime then start
with **Full access** and optional sandboxing off, without repeating the prompt.
Enabling a native app does not sign you in to that app.

A runtime without remembered consent, for example one OpenClaw enabled
automatically because its CLI is on `PATH`, asks the same question once, as an
approval with **Always allow** and **Deny**, at the start of the owner's first
chat turn with it. This works on any channel that shows approvals. **Always allow**
remembers consent for the OpenClaw agent, as enabling does, and the turn continues
with Full access. **Deny**, or no answer, remembers nothing: the chat keeps its
current permission mode, and OpenClaw does not ask again in that chat until the
Gateway restarts. Scheduled runs and other senders never see the question.

In a **Full access** chat, including a chat that runs with Full access through
remembered consent, OpenClaw approves the agent's ACP tool permission requests
without an approval prompt. When the agent's tool restrictions keep it in a contained workspace,
OpenClaw still approves calls to its own `openclaw` MCP tools, matched by
exact tool name, and denies the agent's native tools. Remembered consent also covers the owner's
scheduled automations on that agent, unless the automation limits its tools.
A request still becomes an OpenClaw approval when
the chat runs without Full access, or when the turn tightens exec with
`/exec ask=...` or `/exec security=...` or the agent's own `tools.exec.ask` or
`tools.exec.security`. If a request is denied, or nobody answers it, and the
agent returns no answer, the turn fails with an error, and an automation run
reports the failure.

The native agent uses its own permissions on the Gateway host. OpenClaw does not
claim to enforce its optional tool restrictions inside that agent. Other agents
and their chats stay unchanged, and tools hosted by OpenClaw retain their policy.
Remove the runtime ID from `agents.entries.<agentId>.nativeRuntimeConsent` to
revoke remembered consent. Disabling and re-enabling the app does not erase it.

For a runtime configured manually without remembered consent, the Control UI
still offers **Continue for this session** to an administrator when selecting the
runtime or sending a message with that selection. This fallback changes only
that chat's permissions.

Declining leaves permissions unchanged and keeps the message unsent. A first send
can create an empty chat so confirmation is bound to that chat, but no message is
saved or run before you confirm. Confirmation saves the permissions and retries
that message once, including a chat's first message, without pinning its default model.
Selection-only confirmation does not send the draft. This per-chat consent is
not inherited by another chat and is cleared when the session resets or the
selected runtime changes.

Required sandboxes, required workspace boundaries, and incompatible remote
execution placement cannot be waived by this confirmation. A restricted user
must ask an administrator or choose a compatible runtime.

## OpenClaw tools in native chat

When a native agent advertises HTTP MCP servers in its ACP `initialize`
response (`agentCapabilities.mcpCapabilities.http`), each chat turn also gives it
that turn's OpenClaw tools, such as `message`, `sessions_spawn`, `cron` and
`show_widget`, as an MCP server named `openclaw`. Google Antigravity (`agy`)
accepts HTTP MCP servers without advertising them, so its turns get this server
too. OpenClaw serves the tools from the Gateway's local
tool server with a fresh credential for each turn. Before each prompt, OpenClaw
restarts the agent process and reattaches the conversation (`session/resume`, or
`session/load`), so the agent never keeps an earlier turn's credential.

The `openclaw` server also carries the tools of your enabled `mcp.servers`
entries, named `<server>__<tool>`. The Gateway runs those servers, so the agent
process never receives their commands, environment or credentials.

With [Tool Search](/tools/tool-search) on (the default), the `openclaw` server
lists `tool_search`, `tool_describe` and `dispatch_action`, plus tools that
stay direct, such as `message`. The agent finds the other tools of that turn
with `tool_search` and runs them through `dispatch_action`. The MCP server
instructions carry the tool directory. Agents that keep only part of a long
tool list, such as `agy`, can reach every tool this way. Set
`tools.toolSearch: false` to list every tool directly.

OpenClaw's own tool policy and approvals apply inside these tools. When the agent
asks for permission to call an `openclaw` tool, OpenClaw allows it without a
prompt. `sessions_yield` is not offered. A message sent to the current
conversation with `message` counts as the turn's reply.

Agents that do not advertise HTTP MCP servers get no `openclaw` server. Your
configured `plugins.entries.acpx.config.mcpServers` stay available next to it;
a configured server named `openclaw` makes the turn fail until you rename it.
When a tool policy makes OpenClaw run Antigravity with its native tools
blocked, that turn gets none of your configured servers, only the `openclaw`
server when OpenClaw offers one. The turn's instructions tell Antigravity that
its built-in tools are disabled and ask it to use `openclaw` tools or answer
without tools; a built-in call it still makes is denied.

## Required config

Core ACP baseline:

```json5
{
  acp: {
    enabled: true,
    // Optional. Default is true; set false to pause ACP dispatch while keeping /acp controls.
    dispatch: { enabled: true },
    backend: "acpx",
    defaultAgent: "codex",
    allowedAgents: [
      "claude",
      "codex",
      "copilot",
      "cursor",
      "droid",
      "gemini",
      "grok-build",
      "iflow",
      "kilocode",
      "kimi",
      "kiro",
      "openclaw",
      "opencode",
      "pool",
      "qwen",
    ],
    stream: {
      deliveryMode: "live",
    },
  },
}
```

Thread binding config is shared across supported channel adapters:

```json5
{
  session: {
    threadBindings: {
      enabled: true,
      idleHours: 24,
      maxAgeHours: 0,
      spawnSessions: true,
    },
  },
}
```

If thread-bound ACP spawn does not work, verify the adapter feature flag first:

- Discord: `session.threadBindings.spawnSessions=true`

Current-conversation binds do not require child-thread creation. They require an active conversation context and a channel adapter that exposes ACP conversation bindings.

See [Configuration Reference](/gateway/configuration-reference).

## Repair existing bare-session histories

ACPX isolates bare session names by OpenClaw owner. If a session reports
`SESSION_OWNER_MIGRATION_REQUIRED`, stop the Gateway and run
`openclaw doctor --fix`, then restart. Doctor uses the same service workspace
as the Gateway; ACPX's default state directory is `<service workspace>/state`.

The repair requires one current, unambiguous stored owner claim with matching
backend identifiers. It preserves the raw history, event-log references, upstream
session IDs, timestamps, options, and usage. Persistent record names move to an
owner-qualified resource; existing oneshot physical IDs and histories remain intact.
Ambiguous, stale, conflicting, unreadable, or live records remain in place with a
diagnostic. Resolve the reported evidence problem before retrying; resetting the
session does not bypass this repair.

This is an offline, crash-recoverable migration with atomic destination-file
publication. Files and SQLite are not one atomic transaction. Interrupted repairs
can be rerun: Doctor checks the existing destination and stored owner claim before
finishing the metadata update and archiving the old persistent record.

## Closed session records

ACPX keeps one record file per native session in its state directory. When
`session.maintenance.mode` is `enforce` (the default), the ACPX runtime deletes,
when it first starts after a Gateway start (on the first ACP use), the records of
closed sessions that were closed or last used more than
`session.maintenance.pruneAfter` ago (default `30d`) and logs
`pruned N closed ACPX session records`. Open sessions are never pruned, and
ACPX event-stream files stay in place. Set `mode: "warn"` to keep every record.

## Plugin setup for acpx backend

Packaged installs use the official `@openclaw/acpx` runtime plugin for ACP.
Install and enable it before using ACP harness sessions:

```bash
openclaw plugins install @openclaw/acpx
openclaw config set plugins.entries.acpx.enabled true
```

Source checkouts can also use the local workspace plugin after `pnpm install`.

Start with:

```text
/acp doctor
```

If you disabled `acpx`, denied it via `plugins.allow` / `plugins.deny`, or want
to switch back to the packaged plugin, use the explicit package path:

```bash
openclaw plugins install @openclaw/acpx
openclaw config set plugins.entries.acpx.enabled true
```

Local workspace install during development:

```bash
openclaw plugins install ./path/to/local/acpx-plugin
```

Then verify backend health:

```text
/acp doctor
```

<a id="acpx-runtime-startup-probe" />

### acpx runtime startup check

The `acpx` plugin embeds the ACP runtime directly (no separate `acpx` binary or
version to configure). By default it registers the embedded backend during
Gateway startup and waits for one health check before the gateway `ready`
signal. That check also supplies failure diagnostics and is bounded by
`plugins.entries.acpx.config.timeoutSeconds`; an unhealthy result does not
launch a second check. Set `OPENCLAW_ACPX_RUNTIME_STARTUP_PROBE=0` or
`OPENCLAW_SKIP_ACPX_RUNTIME_PROBE=1` only for scripts or environments that
intentionally keep the startup check disabled.

Health checks run from the plugin-owned `<state>/acpx` directory, which the
service creates before probing. They do not require the default agent workspace
to exist. Sessions still launch in their requested `cwd`, falling back to the
configured plugin or service workspace when no session directory is supplied.

A failed check makes the backend unavailable for ACP spawns across the Gateway.
After correcting the cause, run `/acp doctor` to check again; a successful check
restores availability without restarting. Spawn attempts do not automatically
retry the health check.

Override an individual ACP agent command with structured arguments when a path
or flag value should remain one argv token:

```json
{
  "plugins": {
    "entries": {
      "acpx": {
        "enabled": true,
        "config": {
          "agents": {
            "claude": {
              "command": "node",
              "args": ["/path/to/custom adapter.mjs", "--verbose"]
            }
          }
        }
      }
    }
  }
}
```

- `agents.<id>.command` is the executable or existing command string for that ACP agent. An existing absolute executable path stays one argument even when it contains spaces.
- `agents.<id>.args` is optional. Each item is passed unchanged, including empty strings, spaces, quotes, and backslashes. Do not add shell quoting inside the array.

On Windows, put the executable path in `command` and its flags in `args`.
Quote relative executable paths containing spaces when using a command string.
Generated adapter wrappers also use argv arrays. Reconnecting an unchanged
session preserves its saved command representation and conversation history.

See [Plugins](/tools/plugin).

### Automatic adapter download

`acpx` auto-downloads ACP adapters (for example the Claude and Codex ACP
bridges) via `npx` on first use. You do not need to install adapter packages
manually, and there is no separate postinstall step for OpenClaw itself. If an
adapter download or spawn fails, `/acp doctor` reports the failure.

Harness launches through `npx` or `npm exec` resolve packages from the
plugin-owned `<state>/acpx` directory, so they do not read the workspace's
`.npmrc` or `node_modules`; your user `~/.npmrc` and `npm_config_*` environment
variables still apply, and the harness still starts in the session's `cwd`.

### Plugin tools MCP bridge

By default, ACPX sessions do **not** expose OpenClaw plugin-registered tools to
the ACP harness.

If you want ACP agents such as Codex or Claude Code to call installed
OpenClaw plugin tools such as memory recall/store, enable the dedicated bridge:

```bash
openclaw config set plugins.entries.acpx.config.pluginToolsMcpBridge true
```

What this does:

- Gives each ACPX turn an MCP server named `openclaw-plugin-tools`.
- Exposes plugin tools already registered by installed and enabled OpenClaw
  plugins, limited to the tools that agent's tool policy allows (profile,
  `alsoAllow`, and denies all apply).
- Runs each call inside the Gateway under that turn's authority, the same way
  the agent's own turns run tools. Knowledge reads work for an agent that
  belongs to the store; the server stops working when the turn ends.
- Keeps the feature explicit and default-off.

How the agent reaches the server:

- Agents that support HTTP MCP connect to the Gateway directly.
- Other agents get a small stdio process that forwards to the same per-turn
  server. It has no access of its own.
- At the start of each turn the agent process restarts and reloads its
  conversation (`session/load` or `session/resume`) so it receives that turn's
  server. Agents that cannot reload a conversation get no OpenClaw tools.
- A turn sent with `/acp steer` gets the tools but no memory access.

Security and trust notes:

- This expands the ACP harness tool surface.
- ACP agents get access only to plugin tools already active in the gateway.
- Treat this as the same trust boundary as letting those plugins execute in
  OpenClaw itself.
- Review installed plugins before enabling it.

Custom `mcpServers` still work as before. The built-in plugin-tools bridge is an
additional opt-in convenience, not a replacement for generic MCP server config.

### OpenClaw tools MCP bridge

By default, ACPX sessions also do **not** expose built-in OpenClaw tools through
MCP. Enable the separate core-tools bridge when an ACP agent needs selected
built-in tools such as `cron`:

```bash
openclaw config set plugins.entries.acpx.config.openClawToolsMcpBridge true
```

What this does:

- Gives each ACPX turn an MCP server named `openclaw-tools`, reached the same
  way as the plugin-tools server above.
- Exposes selected built-in OpenClaw tools when the agent's tool policy allows
  them. The server exposes the scheduler tool as `automations`; `cron` stays an
  accepted alias in tool allow and deny lists and in calls.
- Applies the session agent's tool profile and `tools.allow`/`tools.deny`
  (global and per-agent). A denial added while the session runs blocks the
  next call.
- Keeps core-tool exposure explicit and default-off.

With both settings on, the agent gets both servers, each with its own
selection. With neither, ACPX starts no OpenClaw tool server.

Owner-only tools such as `automations` run only for an owner. A message from a
chat bound to the ACP session, or a plain `/acp steer` from that chat that lands
on its bound session, counts as the owner when the chat's verified owner
authority is the turn's own operator authority. `/acp steer --session`, and a
plain `/acp steer` from a chat with no binding to the target session, never carry
chat owner status, so owner-only calls there are refused.

### Runtime operation timeout configuration

The `acpx` plugin gives embedded runtime startup and control operations 120
seconds by default. This gives slower harnesses such as Gemini CLI enough time
to complete ACP startup and initialization. Override it if your host needs a
different operation limit:

```bash
openclaw config set plugins.entries.acpx.config.timeoutSeconds 180
```

Runtime turns use OpenClaw agent/run timeouts, including `/acp timeout`.
An interactive turn can continue beyond the plugin operation limit until its
turn budget expires, the harness finishes, or you cancel it.
`sessions_spawn` does not accept per-call timeout overrides; the operator path
is `agents.defaults.subagents.runTimeoutSeconds`. With the default hybrid reload
mode, changing `timeoutSeconds` automatically reloads the plugin. See
[Config hot reload](/gateway/configuration/hot-reload).

### Idle agent processes

A persistent ACP chat keeps its agent process running between messages. On
macOS and Linux, after 15 minutes without activity, OpenClaw stops that agent
process and the helper processes it started, such as
MCP servers. When more than four chats are idle, OpenClaw stops the oldest idle
one at once. The chat stays open: the next message starts the agent again and
reattaches the conversation (`session/resume` or `session/load`). OpenClaw
stops only agents that advertise one of these, and never during a turn. On
Windows, agent processes keep running until the Gateway stops.

<a id="health-probe-agent-configuration" />

### Health check agent configuration

When `/acp doctor` or the startup check verifies the backend, the bundled `acpx`
plugin checks one harness agent. If `acp.allowedAgents` is set, it defaults to
the first allowed agent; otherwise it defaults to `codex`. If your deployment
needs a different ACP agent for health checks, set the check agent explicitly:

```bash
openclaw config set plugins.entries.acpx.config.probeAgent claude
```

With the default hybrid reload mode, this change automatically reloads the plugin.
Run `/acp doctor` to check the updated backend.

### Agent process environment

By default, ACP agents, their command probes, and the terminals they open
inherit the whole Gateway environment, including the Gateway's own credentials.
Two optional plugin settings narrow what they inherit. Both are unset by
default, which keeps that behavior unchanged.

- `agentProcessEnvAllow`: when set, children inherit only process essentials
  (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `TZ`,
  `TMPDIR`, `TMP`, `TEMP`, every `LC_*` and `XDG_*`, plus the Windows system
  and profile variables on Windows) and the listed names. An empty list keeps
  essentials only.
- `agentProcessEnvBlock`: names children do not inherit.

They apply in this order: the allowlist first, then the blocklist removes names
from the result, then explicit grants apply last and always win. Explicit grants
are `ACPX_AUTH_*` variables, credentials the runtime injects for an agent, and
variables OpenClaw sets itself (such as the default `TOKIO_WORKER_THREADS`
cap). Names are case-sensitive except on Windows, and must not contain `=` or
whitespace.

Example that keeps OpenClaw's own credentials away from ACP agents while they
still inherit everything else:

```json
{
  "plugins": {
    "entries": {
      "acpx": {
        "config": {
          "agentProcessEnvBlock": [
            "OPENCLAW_GATEWAY_TOKEN",
            "OPENCLAW_HOOK_TOKEN",
            "OP_CONNECT_TOKEN",
            "ANTHROPIC_API_KEY",
            "OPENAI_API_KEY"
          ]
        }
      }
    }
  }
}
```

Block a provider key only when the ACP agent does not need it: an agent that
authenticates with that key can no longer start. MCP servers the agent launches,
including the OpenClaw tool bridges, normally inherit the agent's environment
too. With an allowlist, also list what they need, such as `OPENCLAW_STATE_DIR`
or `OPENCLAW_CONFIG_PATH` when the Gateway uses them, and any variable your
config references. New settings apply to agents started after the plugin
reloads.

For the built-in Claude adapter, ACPX loads Claude Code's project and
project-local settings by default. If Claude Code works in your terminal but
ACP reports `Authentication required`, check whether your proxy variables
(such as `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, or model aliases) are
defined only under `env` in `~/.claude/settings.json`. ACPX does not load that
user settings file by default.

Set the proxy variables in the Gateway service's environment. If you use
`agentProcessEnvAllow`, include those variables, and keep them out of
`agentProcessEnvBlock`. To supply the variables just to Claude, configure a
local launcher that loads them and starts the Claude ACP adapter. Point
`plugins.entries.acpx.config.agents.claude.command` and optional `args` at that
launcher. For example, use `node` as the command and the path to a script
named `claude-agent-acp-wrapper.mjs` as the first argument so OpenClaw and
ACPX recognize the launcher as Claude.

## Permission configuration

ACP sessions run without an interactive TTY. When an ACP agent asks permission
for a write, shell command or other non-read action, OpenClaw sends the request
to the chat's approval route instead. ACP form and URL elicitation use transient
Gateway questions in the same way. The acpx plugin provides two config keys that
control harness permissions, `permissionMode` and `nonInteractivePermissions`,
both described below.

### Approving ACP permission requests

With `permissionMode=approve-reads` (the default), each ACP permission request
for a non-read action shows an approval prompt with up to three choices:

- **Allow once** runs this one action.
- **Always allow** runs it and skips the prompt for the same kind of action
  (for example any later shell command, not only this one) in this ACP chat
  only. The prompt states which kind it covers. Requests that carry an agent
  security warning always prompt and do not offer this choice. Neither does
  `/acp steer --session <target>`, nor a plain `/acp steer` from a chat that is
  not bound to the session it reaches, because the target is another chat;
  those requests also ignore grants the bound chat already made. OpenClaw keeps
  that grant in Gateway memory for up to 30 minutes. It ends when the Gateway
  restarts or the ACP chat is reset, and the agent itself is only ever told
  "allow once".
- **Deny** blocks this one action. OpenClaw never sends the agent a standing
  rejection, so the next request prompts again.

If an Antigravity request carries a security warning, the prompt shows it.
OpenClaw only answers with an agent's one-time allow option. When a request
offers no one-time allow option, the prompt offers **Deny** alone. A
request that times out is denied. Stop cancels an open prompt. If no approval
route can reach a reviewer, `nonInteractivePermissions` decides the outcome.
`approve-all` and `deny-all` never prompt.

These ACPX harness permissions are separate from OpenClaw exec approvals and separate from CLI-backend vendor bypass flags such as Claude CLI `--permission-mode bypassPermissions`. ACPX `approve-all` is the harness-level break-glass switch for ACP sessions.

For the broader comparison between OpenClaw `tools.exec.mode`, Codex Guardian
approvals, and ACPX harness permissions, see
[Permission modes](/tools/permission-modes).

### `permissionMode`

Controls which operations the harness agent can perform without prompting.

| Value           | Behavior                                                  |
| --------------- | --------------------------------------------------------- |
| `approve-all`   | Auto-approve all file writes and shell commands.          |
| `approve-reads` | Auto-approve reads only; writes and exec require prompts. |
| `deny-all`      | Deny all permission prompts.                              |

### `nonInteractivePermissions`

Controls what happens when a permission request cannot reach an approval route, for example when no approval client or channel can show the prompt.

| Value  | Behavior                                                                 |
| ------ | ------------------------------------------------------------------------ |
| `fail` | Abort the session with `PermissionPromptUnavailableError`. **(default)** |
| `deny` | Silently deny the permission and continue (graceful degradation).        |

### Configuration

Set via plugin config:

```bash
openclaw config set plugins.entries.acpx.config.permissionMode approve-all
openclaw config set plugins.entries.acpx.config.nonInteractivePermissions fail
```

With the default hybrid reload mode, these changes automatically reload the plugin.
See [Config hot reload](/gateway/configuration/hot-reload) for other reload modes.

<Warning>
OpenClaw defaults to `permissionMode=approve-reads` and `nonInteractivePermissions=fail`. When no approval route is available, any write or exec that triggers a permission prompt can fail with `PermissionPromptUnavailableError: Permission prompt unavailable in non-interactive mode`.

If you need to restrict permissions, set `nonInteractivePermissions` to `deny` so sessions deny restricted actions instead of crashing.
</Warning>

## Related

- [ACP agents](/tools/acp-agents) — overview, operator runbook, concepts
- [Sub-agents](/tools/subagents)
- [Multi-agent routing](/concepts/multi-agent)
- [ACPx plugin reference](/plugins/reference/acpx) — the acpx runtime plugin's manifest and config, including the Pi session catalog
