---
summary: "CLI backends: run agent turns through a local AI CLI, with an optional MCP tool bridge"
read_when:
  - You want a reliable fallback when API providers fail
  - You are running local AI CLIs and want to reuse them
  - You want to understand the MCP loopback bridge for CLI backend tool access
title: "CLI backends"
---

OpenClaw can run agent turns through a local AI CLI, such as Claude Code or Gemini CLI, instead of calling the provider API itself:

- A backend with `bundleMcp: true` receives Gateway tools through a loopback MCP bridge. OpenClaw does not inject tool calls into the CLI protocol directly.
- JSONL streaming for CLIs that support it.
- Sessions, so follow-up turns stay coherent. During a Claude CLI turn, the context meter shows the latest parent model call's usage, not subagent context or the whole turn's billing total. Backends that report usage only at the end show no new measurement mid-turn.
- Images pass through if the CLI accepts image paths.

Local CLI processes use the native agent's permissions. A chat that requires
sandboxing cannot switch to a host CLI. Backends that support exact MCP tool
selection can keep workspace, permission, and optional sandbox restrictions by
disabling native file and command tools and using OpenClaw's guarded tools
instead. Otherwise, an administrator can choose **Continue for this session** to
use the native runtime's permissions; OpenClaw records that choice on the chat.
Model-origin runtime changes cannot grant this consent. See
[sandbox modes](/gateway/sandboxing/modes-scope-and-backend).

With Claude CLI, a successful `sessions_yield` or a confirmed final `message`
reply to the current conversation ends the turn and suppresses later reply text.
The next turn resumes the same Claude session in a new subprocess. An intentional
yield is not a failed completion and does not trigger model fallback; genuine CLI
failures remain eligible for fallback. If Claude continues a turn after a
background task finishes, saved turn usage includes both the query and the
continuation.

A CLI backend can be an agent's primary runtime or a fallback. For ACP session controls, background tasks, thread/conversation binding, and persistent external coding sessions, use [ACP Agents](/tools/acp-agents) instead. CLI backends are not ACP.

<Tip>
  Building a new backend plugin? See [CLI backend plugins](/plugins/cli-backend-plugins). This page covers configuring and operating an already-registered backend.
</Tip>

## Quick start

The bundled Anthropic plugin registers the `claude-cli` backend. With Claude Code installed and logged in on the Gateway host, select it for Anthropic models:

```bash
openclaw models auth login --provider anthropic --method cli --set-default
openclaw agent --agent main --message "hi"
```

`main` is the default agent id when no explicit agent list is configured.

The login keeps standard `anthropic/*` model refs and sets `agentRuntime: { id: "claude-cli" }` on Claude model entries that do not already name a runtime. It also adds an `"anthropic/*"` entry with the same runtime, so Claude models published later or typed by ID also run through Claude Code. An entry for a specific model that names another runtime still wins. Choosing **Claude CLI** in `openclaw onboard` writes the same config. Deprecated catalog models are not added at sign-in. Legacy `claude-cli/*` refs still work as input, and `openclaw doctor --fix` rewrites persisted ones to the standard form.

If Claude models that sign-in did not add fail with a missing Anthropic API key, the config lacks the `"anthropic/*"` entry. `openclaw doctor --fix` and `openclaw update` add it when the default model is an Anthropic model pinned to `claude-cli`, no `"anthropic/*"` entry exists, and no Anthropic credential is configured (an Anthropic auth profile, provider API key, or `ANTHROPIC_API_KEY`/`ANTHROPIC_OAUTH_TOKEN`).

The Gateway service must have the CLI on its `PATH`. For a nonstandard
executable path or arguments, register a
[CLI backend plugin](/plugins/cli-backend-plugins) instead of putting launch
mechanics in `openclaw.json`. OpenClaw auto-loads an owning bundled plugin when
model selection or a model-scoped `agentRuntime.id` references its backend.

When a native CLI session resumes, its next turn is prefixed with bounded
conversation updates committed since its previous input, such as cron results,
Talk utterances and consult replies, and completion announcements. A fresh native
session (after a switch, fallback, or account change) receives the bounded
recovered history described in
[History after a switch](/concepts/model-failover#history-after-a-switch), subject
to the [history account boundary](#history-account-boundaries).

### Utility completions

Activity recaps, session titles, conversation labels, progress narration, and tool-call titles use the selected model's runtime. Claude CLI runs a fresh, tool-free completion with its own authentication.

When `agents.defaults.utilityModel` is unset, OpenClaw uses the primary provider's declared small model. A Claude CLI primary uses the recommended Haiku model through Claude CLI, even if an Anthropic API credential is available. An explicitly configured utility model keeps its own runtime, and so does a runtime explicitly selected for the session or pinned on the derived model's entry.

Utility completions require an exact, empty tool cap. Config validation, Doctor,
and status warn when a selected CLI backend cannot enforce it; choose a capable
utility model or configure capable `utilityModel.fallbacks`. `status --json`
keeps a generic warning without model or configuration details.

To use the Anthropic API for utility work, configure its runtime on the utility model:

```json5
{
  agents: {
    defaults: {
      models: {
        "anthropic/claude-opus-5": { agentRuntime: { id: "claude-cli" } },
        // Always HTTP, even with no provider credential configured.
        "anthropic/claude-haiku-4-5": { agentRuntime: { id: "openclaw" } },
      },
    },
  },
}
```

## Using it as a fallback

To keep the API as the primary route and use Claude Code only when it fails, pin the CLI runtime on the fallback model:

```json5
{
  agents: {
    defaults: {
      model: {
        primary: "anthropic/claude-opus-4-6",
        fallbacks: ["anthropic/claude-sonnet-5"],
      },
      models: {
        "anthropic/claude-opus-4-6": { alias: "Opus" },
        "anthropic/claude-sonnet-5": { agentRuntime: { id: "claude-cli" } },
      },
    },
  },
}
```

Configured fallbacks remain eligible when the primary fails (auth, rate limits, timeouts), even when they are not in `agents.defaults.modelPolicy.allow`. Add the fallback to that policy only when people should also select it directly with `/model`, a session override, or `--model`. `agents.defaults.models` only owns per-model aliases, parameters, runtime, and metadata.

The runtime pin applies to the model, not to a list position, so an `anthropic/*` primary and fallback cannot name the same model on two routes. Existing configs that use a `claude-cli/<model>` fallback for the API primary's own model keep that ref; see [Claude CLI model routing](/gateway/doctor/config-migrations#claude-cli-model-routing).

## Configuration

Keep the model ref in its standard form and select the CLI runtime per model:

```json5
{
  agents: {
    defaults: {
      model: "anthropic/claude-opus-5-5",
      models: {
        "anthropic/claude-opus-5-5": {
          agentRuntime: { id: "claude-cli" },
        },
      },
    },
  },
}
```

Credentials remain in OpenClaw auth profiles or the owning plugin's config.
Command, argv, environment, parsing, session, image, and watchdog behavior is
plugin code registered with `api.registerCliBackend(...)`.

## How it works

1. Selects the backend from the model's runtime policy (`agentRuntime.id`), or from the provider prefix of a standalone backend's model ref (`acme-cli/...`).
2. Builds a system prompt from the same OpenClaw prompt and workspace context.
3. Runs the CLI with a session id (if supported). The bundled `claude-cli` backend talks directly to the installed Claude Code executable and keeps its subprocess warm across compatible turns.
4. Parses output (JSON or plain text) and returns the final text.
5. Persists session ids per backend so follow-ups reuse the same CLI session.

With `tools.fs.workspaceOnly: true` (global or per agent), agent turns use
OpenClaw tools through the MCP bridge so file access follows the workspace
policy. The backend must support bundled MCP and exact tool selection; otherwise
OpenClaw refuses to start the turn.

Claude stream-json backends emit live line-count progress (tool id, name, added
and removed lines) while `write`, `edit`, and `apply_patch` arguments stream.
Input progress does not mean the tool has started.

Direct agent calls, child-completion updates, and cron wakes targeting an existing
chat share the same session reply policy. Announce wakes still require an explicit
message target; isolated cron runs keep their own delivery policy.

Local bundled Claude agent turns use OpenClaw's policy-filtered MCP tools for both
ordinary messages and verified child completions, so tool names stay stable. A
narrower per-turn cap refuses the call instead of removing the definition.
Explicit native-tool selections, node execution, side questions, and tool-free
completions keep their own tool contracts.

### Keeping Claude Code orchestration tools on managed turns

Managed turns keep Claude's read-only `ToolSearch` by default: Claude loads full
tool definitions when it discovers them instead of receiving every schema
upfront. `tools.toolSearch: false` (or `{ enabled: false }`) keeps definitions
upfront. On this route the setting only controls deferral; OpenClaw's search
modes and catalog selectors apply to the embedded Tool Search surface. Discovery
grants no execution authority, and tool-free turns do not receive `ToolSearch`.

Managed turns keep Claude Code's native `WebSearch` by default, so a Claude login
without an OpenClaw search provider can still search the web. Choose the kept
Claude Code tools per agent or for every agent in the Anthropic plugin config. A
list replaces the default, so include `WebSearch` to keep it:

```json5
{
  plugins: {
    entries: {
      anthropic: {
        config: {
          managedNativeTools: {
            default: ["Agent", "Workflow", "WebSearch"], // unset means ["WebSearch"]
            agents: { ops: [] }, // per-agent list replaces the default
          },
        },
      },
    },
  },
}
```

To turn native web search off, set `default: []` (or a list without `WebSearch`),
or `agents.<id>: []` for one agent.

Only `Agent`, `Workflow`, and `WebSearch` are accepted:

- `Agent` and `Workflow` add orchestration without file, shell, or network
  authority. Descendants act through the same policy-filtered OpenClaw tools as
  the parent. Managed turns load no user or project settings, so `Agent` offers
  only Claude Code's built-in subagent types, not custom subagents in
  `~/.claude/agents/` or `.claude/agents/`.
- `WebSearch` is Claude Code's server-side search, billed to the Claude login. It
  gives the agent the `web_search` capability without an OpenClaw search provider.
- `WebFetch` is not offered: it fetches URLs from the Gateway host, outside
  `web_fetch`'s network guards. `Skill` is not offered because managed turns load
  no Claude skills.

When a native agent or workflow requests a worktree, OpenClaw uses the task's
existing file-write and worktree permissions and creates a source-only checkout
through its [managed worktree owner](/concepts/managed-worktrees), retaining dirty
or unpushed work. Native worktree creation does not run repository hooks, filters,
setup scripts, or Git transports. If the clone lacks required objects, fetch them
through an authorized Git action and retry. Another repository or execution
environment needs a task admitted for that scope.

- The same list applies to ordinary, child-completion, and cron turns in a
  session, so tool definitions and the cached prefix stay stable.
- Selecting native `WebSearch` can remove a managed `web_search` MCP tool (for
  example one from an automatically detected provider such as Brave), which
  changes the tool names used for session reuse. The log then reports
  `cli session reset` with `reason=prompt-tools` and one fresh Claude Code session
  starts. The OpenClaw chat and stored messages are kept.
- Managed isolation stays in force: Claude settings, instruction files,
  auto-memory, hooks, plugins, slash commands, Chrome, and Claude-only MCP
  servers are excluded, and scheduled wake-ups, cron creation, background shell
  commands, and monitors stay blocked.
- Restricted senders, delegated execution, turns with an explicit tool cap,
  guarded permissions, and node-command routing receive no native execution
  tools. Workspace-only and optional sandboxed Claude turns can keep only the
  server-side `WebSearch`. Required sandboxes cannot launch a host CLI.
- `WebSearch` is kept only while the agent's tool policy allows `web_search`
  (tool profiles, `tools.allow`/`tools.deny` including `group:web`, per-agent,
  group, sender, and sandbox policy), `tools.web.search` is enabled, and no
  OpenClaw search provider is pinned (`tools.web.search.provider`). While it is
  kept, the managed `web_search` is left out so the agent sees one search tool. A
  pinned provider replaces `WebSearch` with OpenClaw's `web_search`. Verified
  child completions keep the definition but refuse `WebSearch` calls.
  `before_tool_call` sees these calls as `web_search`.
- Each native call passes `before_tool_call`. OpenClaw's exec policy and
  approvals do not apply to Claude's own tools: a call that is available to the
  run and passes `before_tool_call` runs without an approval prompt.
- Known limitations: native calls made by descendants (nested `Agent` or
  `Workflow`) reach `before_tool_call` but do not emit `after_tool_call`, and
  `sessions_yield` does not wait for them. If a descendant is still running when
  the turn ends, OpenClaw closes the warm Claude Code process so the descendant
  stops; the next turn resumes in a fresh process. A `Workflow` call can read its
  script from a workspace path through `scriptPath`; the script can only
  orchestrate agents.

MCP servers configured in OpenClaw (`mcp.servers` and enabled bundle-MCP servers)
remain available on managed turns. OpenClaw serves their tools through its
loopback bridge as `<safe-server>__<safe-tool>`. `tools.allow` and `tools.deny`
decide what is listed; a narrower turn cap refuses the call before it reaches the
server. Each listed server's `initialize` instructions are passed to the CLI, in
server-name order.

Requester-scoped servers (per-requester OAuth or a plugin connection resolver)
use the current turn's verified sender. Before a session has seen their tools, a
per-requester OAuth server is listed as its sign-in tool. A turn without a
verified sender, such as a completion, automation, or subagent run, refuses the
call with an explicit error and never uses another account.

## Timeouts and long-running work

CLI backends have two independent limits:

- `agents.defaults.timeoutSeconds` limits the whole agent turn. Normal Gateway turns inherit the 48-hour default. `0` makes the turn budget unlimited. A stored override such as `600` replaces that default.
- The CLI no-output watchdog stops a subprocess that stays silent. Each backend plugin owns separate fresh/resume profiles, and the watchdog stays active even when the turn budget is unlimited.

Remove a short override to return to the 48-hour default, or set an explicit budget such as 12 hours:

```bash
# Return to the 48-hour default:
openclaw config unset agents.defaults.timeoutSeconds

# Or choose an explicit 12-hour limit:
openclaw config set agents.defaults.timeoutSeconds 43200
```

The `openclaw agent` command uses the same deadline unless you pass `--timeout`. See [`openclaw agent`](/cli/agent).

Background work started inside a CLI is part of that CLI subprocess. When the turn hits its limit, OpenClaw stops the subprocess and its background tasks together. For durable long work, use a detached [sub-agent](/tools/subagents) or [ACP agent](/tools/acp-agents). Detached sub-agents have no run timeout by default.

Local Claude CLI turns with bundled Gateway MCP use OpenClaw's `exec` and `process`
for shell work; native `Bash` is disabled. A command still running after the
default 10-second yield window returns a managed process handle. When completion
notifications are enabled, the result wakes the originating conversation with the
original turn's tool policy. If session storage is unavailable, use
`process poll` to collect the result. Exec policy, configured yield windows,
command deadlines, and notification settings still apply. Plugin tools such as
remote SSH do not become background jobs automatically.

When Claude Code moves a foreground Bash command to the background after its
tool timeout, OpenClaw keeps the turn active until Claude processes the
completion and returns its final answer. Commands started explicitly in the
background do not hold the turn open. While native background agents or
workflows continue, a completed answer can reach the channel without waiting for
them.

### Claude CLI specifics

The bundled Anthropic plugin talks directly to the installed Claude Code
executable over its structured stdio protocol. Claude Code owns its local login
and subscription. Agent turns never read, persist, refresh, or forward native
tokens, or send synthesized Anthropic API requests (usage polling is separate;
see [Usage tracking](/concepts/usage-tracking)). Agent turns send OpenClaw's
system prompt as Claude Code's replacement system prompt; Claude Code still adds
its short SDK identity line. One-shot side completions, such as session recaps,
use `--append-system-prompt-file`.

Compatible agent turns share one warm Claude Code subprocess. A changed model,
system prompt, or configured tool surface starts a new subprocess, and the
persisted Claude session id keeps conversation continuity across Gateway or
subprocess restarts.

Before starting another warm process, OpenClaw checks for at least 1024 MiB of
available host memory and closes idle processes one at a time if needed. If
memory is still low, even the first session can fail. On a small VPS, set
`agents.defaults.cliLiveSessionMinFreeMiB` to a lower whole number such as `512`,
or `0` to skip the check. Lower values increase out-of-memory risk. The
16-session limit still applies, and reusing a warm session needs no memory check.

For channels that deliver one final reply per turn, a Claude Code Stop-hook
rejection discards the rejected reply segment, and chat history keeps the
accepted rewrite. A `NO_REPLY` rewrite stays silent. Ordinary tool-split replies
keep substantive pre-tool text, and if the hook rejects prose after a tool call,
the narration before the call and the tool activity stay in history. If you stop
the turn before Claude rewrites, the rejected draft is not saved. A warning alone
keeps the answer intact. If an interrupted reply contains standalone tool-protocol markup
outside a code example, OpenClaw discards that partial reply.

Prompt-build hook context, Runtime facts, and saved session notes reach local
plugin-managed turns as private hook context, so the system prompt keeps a stable
prefix and OpenClaw history keeps the original user message. Saved notes are
replayed from the active reset/compaction window up to 2,000 weighted characters,
newest first, and may repeat across turns. Claude Code moves a single hook value
above 10,000 characters to a file the model cannot open on message-only turns, so
OpenClaw splits longer private context across up to 128 hooks of at most 10,000
UTF-16 code units each. Context beyond that can still spill to Claude Code's file
fallback.

Claude Code registers OpenClaw MCP tools as `mcp__openclaw__<name>` and can defer
them behind ToolSearch. When `message` is exposed, the system prompt tells Claude
to use `mcp__openclaw__message` and to load a deferred tool with
`select:mcp__openclaw__<name>`.

Keep Claude Code updated, especially if OpenClaw reports an incompatible
executable:

```bash
claude --version
claude update
# Restart the OpenClaw Gateway after updating.
```

Managed local Claude turns keep selected skills in OpenClaw's system prompt. For paths that keep native plugin execution, when the skills snapshot has at least one selected skill with a materialized path, OpenClaw passes a temporary Claude Code plugin via `--plugin-dir` and omits the duplicate prompt catalog. Skill env/API key overrides still apply to the child process.

OpenClaw sets `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1` so workspace edits or
commits do not invalidate cached conversation history on resume. Git tools and
workspace instructions remain available. OpenClaw also disables Claude Code's
saved system-prompt snapshots, so resumed turns receive the current instructions.

OpenClaw always launches Claude Code with its default permission mode. Its
permission responses and `PreToolUse` hook check that a native tool is available
to the run, even when user or enterprise settings would preapprove it. Native
requests pass through `before_tool_call` with names and file arguments projected
into their OpenClaw equivalents. OpenClaw's exec policy and approvals do not gate
Claude's own tools or third-party MCP tools Claude calls; OpenClaw-owned MCP
tools remain authorized by the Gateway.

Claude's native `AskUserQuestion` uses OpenClaw's structured question flow and
the `ask_user` tool capability. Invalid questions do not prompt the user; Claude
is asked to fix the failed field. If the user skips a valid question, Claude
continues with its best judgment.

The backend maps OpenClaw `/think` levels to Claude Code's `--effort` flag and,
for models that allow fixed thinking budgets, to `MAX_THINKING_TOKENS`:

| `/think`        | `--effort`   | `MAX_THINKING_TOKENS` |
| --------------- | ------------ | --------------------- |
| `off`           | -            | `0`                   |
| `minimal`       | `low`        | `1024`                |
| `low`           | `low`        | `2048`                |
| `medium`        | `medium`     | `8192`                |
| `high`, `xhigh` | pass through | `16384`               |
| `max`           | `max`        | `32768`               |

Positive fixed budgets disable adaptive thinking; models that only support
adaptive thinking ignore them and use `--effort`. When fast mode is on, the
backend also passes `--fast-mode on`. `adaptive` removes configured effort flags
and fixed-budget overrides so Claude Code uses its own defaults. Other CLI
backends need their owning plugin to map the level.

### Claude browser tools and 1Password sign-in

Claude Code can drive a Chrome browser through the [Claude in Chrome extension](https://code.claude.com/docs/en/chrome), including [1Password for Claude](/gateway/1password#browser-sign-in-with-1password-for-claude) credential autofill. The bundled backend does not enable it. Register a [CLI backend plugin](/plugins/cli-backend-plugins) that appends `--chrome` to the launch args of a `claude-stream-json`-dialect backend. OpenClaw keeps a configured `--chrome` on normal runs and forces `--no-chrome` on runs with a restricted tool policy, such as side questions. OpenClaw's exec policy does not gate the browser tools; use a `before_tool_call` plugin to restrict them. The Chrome window, extension, and 1Password approval prompts live on the Gateway host, so someone must be at that machine to approve credential use.

### Claude authentication

For native login, sign in to Claude Code on the Gateway host:

```bash
claude auth login
claude auth status --text
openclaw models auth login --provider anthropic --method cli --set-default
```

Normal agent turns can also use a saved subscription token without a native login:

```bash
openclaw models auth paste-token --provider anthropic
```

A native login alone is unidentified for saved-history recovery, and `--method cli` saves no auth profile. If another identified account ran the chat first, OpenClaw logs `cli session history refused across auth boundary: reason=auth-unknown` and the new session receives only a metadata notice about earlier messages. This describes history recovery, not a failed login or tool denial. Native resume of the same Claude session is unaffected. See [History account boundaries](#history-account-boundaries).

Native login does not supply an Anthropic HTTP API key. If an HTTP caller selects that login, OpenClaw refuses the request and reports that native authentication belongs to the `claude-cli` runtime. Select that runtime or configure an API credential.

New sessions select saved subscription credentials through the configured account
order and forward them to the CLI through a protected file descriptor. Existing
sessions keep their account until you select another or remove its saved profile.
If the account was removed during preparation, the reply explains that the turn
was not submitted; select a connected account or sign in again under **Models**,
then retry. Explicit account selections and empty account orders remain
authoritative. API keys saved for the `anthropic` provider require an explicit
selection and do not replace native subscription login automatically. Fresh
plugin completions use the same account order.

Model catalog readiness honors the effective primary model's `@profile` pin,
including inherited defaults and agent overrides. An explicit session account or
personal provider default takes precedence. An invalid pin stays unavailable even
when native Claude login is ready.

Docker installs need Claude Code and the credentials inside the persisted container home, not only on the host. See [Claude CLI backend in Docker](/install/docker#claude-cli-backend-in-docker).

## Sessions

- If the CLI supports sessions, set `sessionArgs` with a `{sessionId}` placeholder (for example `["--session-id", "{sessionId}"]`).
- If the CLI uses a resume subcommand with different flags, set `resumeArgs` (replaces `args` when resuming) and optionally `resumeOutput` for non-JSON resumes.
- `sessionMode`:
  - `always`: always send a session id (new UUID if none stored).
  - `existing`: only send a session id if one was stored before.
  - `none`: never send a session id.
- `claude-cli` defaults to `liveSession: "claude-stdio"`, `output: "jsonl"`, and `input: "stdin"`. If the Gateway restarts or the idle process exits, OpenClaw resumes from the stored Claude session id after checking that its project transcript exists. A missing transcript clears the binding (logged as `reason=transcript-missing`).
- Forking a session (Control UI "Fork conversation", `sessions.create` with `fork: true`, `sessions_spawn` with `context: "fork"`) branches the stored CLI session. The child's first turn resumes the parent's native session with the backend's fork flag (`--fork-session` for `claude-cli`), pinned to the parent's last recorded checkpoint, then keeps the new native id. A changed auth profile or environment starts the child fresh. If a Claude fork selects a different account, send a regular message in the fork before running `/compact`. Backends without fork and checkpoint-resume support, bindings without a checkpoint, and per-message forks from the chat pane start a fresh CLI session.
- Stopping or timing out a resumed turn keeps its native session. A provider-reported expired session or an aborted fork replacement clears the binding.
- Stored CLI sessions are provider-owned continuity. Automatic reset is disabled by default. `/reset` and explicit daily or idle `session.reset` policies still cut them.
- Fresh CLI sessions can recover OpenClaw history from the session database, subject to [History account boundaries](#history-account-boundaries). Compacted recovery includes the latest summary, retained messages, and later turns on the active branch. A backend can opt in to bounded recovery before compaction with `reseedFromRawTranscriptWhenUncompacted: true`, including after its binding is cleared and on every turn of a `sessionMode: "none"` backend. A fork that starts a fresh native session receives bounded copied history without this opt-in. Recovery includes saved tool-result text and error markers; it does not run past tools. The current user turn is sent once, outside the recovered history.
- Compaction keeps the account boundary only when it covers the whole source transcript. It does not make unknown or mixed-account history eligible for recovery.

Warm processes belong to the conversation, including when turns alternate between a channel and `chat.send`. A different inbound account or auth profile retires the previous process before starting its replacement. Account-private standing approvals do not carry over.

When prompt content changes, a compatible session can resume with an OpenClaw
context note before the user prompt. Chat history hides generated resume notes,
requester guidance, queued system-event prefixes, and recognized runtime prompts
(heartbeat, exec-completion, restart recovery, native compaction) from the
display copy only. Stored transcript text is unchanged.

Claude CLI and Gemini CLI resume their own conversation histories, so OpenClaw
hands a resumed native session only the new conversation rows it did not receive:
scheduled results, Talk speech and consult replies, and completion announcements.
The handoff holds the newest eight user/assistant records, each capped at 2,000
characters and labeled as quoted history. It applies only to an actual resume of
the same native session, never to a fresh recovery. A Claude fork stays pinned to
the parent's checkpoint and, when the account boundary permits replay, also
receives stopped replies after that checkpoint with their chat prompts and
accepted corrections, each exchange kept together within the replay budget.

### History account boundaries

Native session compatibility and permission to replay saved OpenClaw history are separate. Clearing or replacing a native binding does not change which account a session's history belongs to.

Each session records the first identified CLI account that runs it, as a private fingerprint; it never stores credential values. An identified account is a resolved static credential (API key or subscription token), a named OAuth account, or, for the bundled Claude CLI on the Gateway host with no forwarded credential, the native Claude login when `plugins.entries.anthropic.config.historyRecovery.attestNativeLogin: true` is set. Identity-less OAuth credentials and other native logins are unidentified.

A fresh CLI session receives saved history unless the session already recorded a different account:

- No account recorded yet: history replays, including turns from other runtimes such as Gemini or Codex and from an unidentified login. The first identified account is recorded.
- Same account as recorded: history replays.
- A different or unidentified account after one was recorded: that turn runs without saved history, the session is marked mixed, and every later CLI turn in it runs without saved history, including a switch back. `/new` starts a session with no recorded account. A fork keeps its parent's recorded account or mixed state.

The account is checked when the turn is prepared. A plan or token change for the same account does not change the account; moving the same account between the native login and a forwarded credential does. When saved history is withheld, the transcript stays intact and Claude can read it through `sessions_history` when tool policy allows. A fresh native Claude session after an account boundary receives a notice with the count, time range, and models of earlier messages, with no transcript text. Chats with `unknown` records from older releases keep refusing saved history until `/new`.

With `attestNativeLogin` on, OpenClaw identifies the native login by the account Anthropic attests for its credential. When a turn is prepared, it reads the access token the Claude process would use (Keychain first, then `.credentials.json`) from that process's environment, including overrides such as `CLAUDE_CONFIG_DIR`, and sends it with a 3 second timeout only to `https://api.anthropic.com/api/oauth/profile`, the endpoint Claude CLI itself uses. Any failure leaves the login unidentified. OpenClaw never refreshes, writes, logs, or stores the token. While the opt-in is off, history recovery never reads or sends the native token.

Serialization: `serialize: true` keeps same-lane runs ordered. OpenClaw also drops stored CLI session reuse when the selected auth identity changes: a changed auth profile id, static API key, static token, or OAuth account identity (when the CLI exposes one). Token rotation alone does not cut the session. If a CLI has no stable OAuth account id, it enforces its own resume permissions.

When the resolved MCP tool names change, OpenClaw starts a fresh native CLI session
and logs `cli session reset: provider=<backend> reason=prompt-tools`. Tools that
follow the calling client (`screen`, `show_widget`, `suggest_task`,
`dismiss_task`) do not count. System-prompt-only changes reuse the native session
when the backend can resend the prompt.

## Fallback prelude from claude-cli sessions

A `claude-cli` attempt can fail over to a non-CLI candidate in [`agents.defaults.model.fallbacks`](/concepts/model-failover). OpenClaw then seeds the next attempt with a context prelude from Claude Code's local JSONL transcript under `~/.claude/projects/`, which can hold context missing from OpenClaw's session transcript.

- The prelude prefers the latest `/compact` summary or `compact_boundary` marker, then appends the most recent post-boundary turns up to a char budget.
- Tool blocks become compact `(tool call: name)` and `(tool result: …)` hints. An oversized summary is truncated and labeled `(truncated)`.
- Same-provider `claude-cli` to `claude-cli` fallbacks rely on Claude's own `--resume` and skip the prelude.
- Until a fork has its own native session, the prelude reads the parent's transcript only through the saved fork checkpoint.
- The seed reuses Claude session-file path validation, so arbitrary paths cannot be read.
- A turn that called a tool and then exceeded the stream output limit (`CLI JSONL output exceeded …`) does not fall back, because another model would repeat the completed tool calls. The run fails with that error.

## Images

OpenClaw-managed Claude runs require Claude Code 2.1.299 or newer. Run `claude update` on the execution host when OpenClaw reports an older or unverifiable runtime. OpenClaw disables Claude's automatic `@file` expansion. Approved images are sent as native image blocks.

Plugin authors declare image-path support with `imageArg`:

```json5
imageArg: "--image",
imageMode: "repeat"
```

For path-based input, OpenClaw writes base64 images to temp files. If `imageArg` is set, those paths are passed as CLI args. If not, OpenClaw appends the file paths to the prompt, which works for CLIs that auto-load local files from plain paths.

Images come from the current turn's attachments and explicit image references, including reply-to media supplied by the channel. Image paths in injected history or runtime context do not become new attachments on later turns. On the Gateway host, a Claude CLI fork can receive up to eight saved requester images from the spawning message; the child's own images take priority.

With `tools.fs.workspaceOnly: true`, OpenClaw confines image paths found in prompt text to the agent workspace. Managed attachments remain available. The CLI's own filesystem access follows its separate permission policy.

## Inputs and outputs

- `output: "text"` (default) treats stdout as the final response.
- `output: "json"` parses JSON and extracts text plus a session id.
- `output: "jsonl"` parses a JSONL stream and extracts the final agent message plus session identifiers when present.
- For Gemini CLI JSON output, OpenClaw reads reply text from `response` and usage from `stats` when `usage` is missing or empty.

Claude streaming has an 8 MiB output limit on retained content (text, thinking,
tool input, and block headers) and a 20,000-frame limit on frames that leave more
than 1 KiB of their raw line uncharged, such as large tool results. Discarded
frames pay a fixed allowance each. Single-line limits also apply.

Input modes:

- `input: "arg"` (default) passes the prompt as the last CLI arg.
- `input: "stdin"` sends the prompt via stdin.
- If the prompt is very long and `maxPromptArgChars` is set, stdin is used instead.

## Plugin-owned defaults

CLI backend defaults are part of the plugin surface:

- Plugins register them with `api.registerCliBackend(...)`.
- The backend `id` becomes the provider prefix in model refs.
- Command, argv, environment, parser, session, and watchdog behavior stays in plugin code.
- Backend-specific normalization uses the optional `normalizeConfig` hook.

Anthropic owns `claude-cli` and Google owns `google-gemini-cli`. OpenAI Codex agent runs use the Codex app-server harness through `openai/*`. There is no bundled `codex-cli` backend.

The bundled Anthropic plugin registers for `claude-cli`:

| Key                   | Value                                                                                                                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command`             | `claude`                                                                                                                                                                                                               |
| `args`                | `-p --output-format stream-json --include-partial-messages --verbose --setting-sources user --allowedTools mcp__openclaw__* --disallowedTools ScheduleWakeup,CronCreate,CronList,Bash(run_in_background:true),Monitor` |
| `output`              | `jsonl`                                                                                                                                                                                                                |
| `input`               | `stdin`                                                                                                                                                                                                                |
| `modelArg`            | `--model`                                                                                                                                                                                                              |
| `sessionArgs`         | `["--session-id", "{sessionId}"]`                                                                                                                                                                                      |
| `sessionMode`         | `always`                                                                                                                                                                                                               |
| agent runtime         | Direct stdio transport to a warm, session-scoped Claude Code subprocess                                                                                                                                                |
| `systemPromptFileArg` | `--append-system-prompt-file`                                                                                                                                                                                          |
| `systemPromptMode`    | `append`                                                                                                                                                                                                               |

On Claude Code 2.1.98 or newer, the bundled backend adds
`--exclude-dynamic-system-prompt-sections` after a version check on the first CLI
run. Older, unknown, or failed checks keep the default argv.

The bundled Google plugin registers for `google-gemini-cli`:

| Key                       | Value                                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `command`                 | `gemini`                                                                               |
| `args`                    | `--skip-trust --approval-mode auto_edit --output-format stream-json --prompt {prompt}` |
| `resumeArgs`              | same, with `--resume {sessionId}`                                                      |
| `output` / `resumeOutput` | `jsonl`                                                                                |
| `jsonlDialect`            | `gemini-stream-json`                                                                   |
| `imageArg`                | `@`                                                                                    |
| `imagePathScope`          | `workspace`                                                                            |
| `modelArg`                | `--model`                                                                              |
| `sessionMode`             | `existing`                                                                             |
| `sessionIdFields`         | `["session_id", "sessionId"]`                                                          |

Prerequisites: the Gemini CLI must be installed and on `PATH` as `gemini`
(`brew install gemini-cli` or `npm install -g @google/gemini-cli`), and the
selected model must have a supported Gemini API key profile. Existing valid
legacy Gemini CLI OAuth profiles still work, but OpenClaw does not create or
repair them.

The `stream-json` parser reads assistant `message` events, tool events, final `result` usage, and fatal Gemini error events. Usage falls back to `stats` when `usage` is absent or empty. `stats.cached` maps to OpenClaw `cacheRead`, and if `stats.input` is missing, input tokens are `stats.input_tokens - stats.cached`.

<a id="text-transform-overlays" />

## Backend text transforms

Declare bidirectional `textTransforms` on the CLI backend that owns the compatibility rewrite:

```typescript
api.registerCliBackend({
  id: "my-cli",
  config: { command: "my-cli" },
  textTransforms: {
    input: [{ from: /red basket/g, to: "blue basket" }],
    output: [{ from: /blue basket/g, to: "red basket" }],
  },
});
```

These transforms apply only to this backend. Provider plugins can declare their own `textTransforms` on `registerProvider`.

`input` rewrites the system prompt and user prompt passed to the CLI. `output` rewrites streamed assistant text and parsed final text before OpenClaw handles control markers and channel delivery. For provider-backed model calls it also restores string values inside structured tool-call arguments before tool execution. Raw provider JSON fragments are left unchanged; consumers should use the structured partial, end, or result payload.

For CLIs that emit provider-specific JSONL events, set `jsonlDialect` on the backend config: `claude-stream-json` for Claude Code-compatible streams, `gemini-stream-json` for Gemini CLI `stream-json` events. Declaring `claude-stream-json` means the backend's `result` records carry Claude Code's terminal semantics, including `terminal_reason`. A reply-less `result` with `terminal_reason` `hook_stopped`, `stop_hook_prevented`, `aborted_tools`, `aborted_streaming`, `budget_exhausted`, or `max_turns` is a recorded turn stop: OpenClaw reports the reason and does not replay the turn on a fallback model, because tool actions may already have run.

## Native compaction ownership

Some CLI backends compact their own transcript. OpenClaw must not run its safeguard summarizer against them.

`claude-cli` declares `ownsNativeCompaction: true`. Automatic OpenClaw compaction defers to Claude Code, and an explicit `/compact` resumes the bound session and sends Claude Code's native `/compact`. OpenClaw passes the run's effective context budget through [`CLAUDE_CODE_AUTO_COMPACT_WINDOW`](https://code.claude.com/docs/en/env-vars), aligning native auto-compaction with configured Anthropic `contextTokens` limits. Each `compact_boundary` record advances the session's `compactionCount` (shown as Compactions in `/status`), and the `compaction` agent event's `end` phase carries its `trigger` (`auto` or `manual`) plus `tokensBefore` and `tokensAfter`. Manual `/compact` omits policy-derived bypass permissions so root-run Gateways can compact; explicit `--permission-mode` arguments are kept.

`google-gemini-cli` also owns automatic compaction. Explicit `/compact` is unsupported for it because it declares no manual compaction capability. Native-harness sessions such as Codex use their harness compaction endpoint.

```typescript
api.registerCliBackend({
  id: "my-cli",
  ownsNativeCompaction: true,
  manualCompaction: {
    buildPrompt: (instructions) => (instructions ? `/compact ${instructions}` : "/compact"),
    input: "arg",
    validateOutput: (rawOutput) =>
      rawOutput.includes('"type":"compaction_complete"')
        ? { ok: true }
        : { ok: false, reason: "CLI did not confirm compaction." },
  },
  // ...
});
```

Only declare `ownsNativeCompaction` for a backend that reliably bounds its own transcript near the context window and persists a resumable session (such as `--resume` or `--session-id`). Otherwise a deferred session can stay over budget.

Add `manualCompaction` only when its command compacts the resumed session in place. `input` selects the transport the command recognizes, and `validateOutput` must require a positive acknowledgement, not just a zero exit. OpenClaw runs it as an internal control operation: it is not written as a user turn and does not run agent or context-engine turn hooks.

## Bundle MCP overlays

A backend can opt into a generated MCP config overlay with `bundleMcp: true`:

- `claude-cli`: generated strict MCP config file.
- `google-gemini-cli`: generated Gemini system settings file. Gemini CLI 0.60.0 and later ignore a system settings file not owned by root, so non-root runs on macOS or Linux that use an OpenClaw-staged Gemini home get a per-attempt home whose user settings carry the OpenClaw MCP servers. A run with an exact tool list uses its own Gemini home and a per-run admin policy that denies every tool except the allowed OpenClaw tools. The run trusts the workspace only through `--skip-trust` and ignores `GEMINI_CLI_TRUST_WORKSPACE`, so workspace `.gemini/settings.json` hooks and tool discovery do not run.

When bundle MCP is enabled, OpenClaw:

- starts a loopback HTTP MCP server that exposes Gateway tools to the CLI process, authenticated with a per-run context grant (`OPENCLAW_MCP_TOKEN`) active only for the current attempt
- binds tool access to the Gateway-selected session, account, and channel context instead of trusting child-process headers
- loads enabled bundle-MCP servers for the current workspace and merges them with any existing backend MCP config
- rewrites the launch config using the owning plugin's integration mode.

If no MCP servers are enabled, OpenClaw still injects a strict config so background runs stay isolated. If Claude Code reports the `openclaw` MCP server as not connected during startup, OpenClaw fails the turn and retires that process; failed optional MCP servers do not trigger this. The loopback bridge sends keepalive bytes on idle streams so HTTP idle timeouts do not interrupt long-running tools.

With the MCP bridge, channel-origin CLI turns can use the `message` tool for
permitted reads and same-conversation actions, including reactions. That
authority ends with the turn.

Automations created through the bridge without a finite `toolsAllow` list follow
the owner session's tool policy at run time. A finite list is capped to the
bridge's permitted tools. When a run keeps native `Bash` for `exec`, the saved
automation keeps its Gateway host target, including with `toolsAllow: ["exec"]`.
Exec calls that request another host or a node fail with an error naming the
Gateway pin. To change a job's target, run `openclaw cron edit <id> --tools exec`;
this replaces the tool list and clears the pin.

Backends that keep their native shell can also receive a node-only `exec` tool
when policy permits it and a connected node advertises `system.run`. A configured
node binding must identify an eligible node; with several eligible nodes, select
one explicitly.

Local bundled `claude-cli` turns serve configured MCP servers through the
Gateway's bridge as `<server>__<tool>` tools, including turns with effective
`tools.exec.host: "node"`. Without an exact or restricted tool selection, that
mode keeps native Bash on the Gateway host and Claude's native tools, while the
bridge `exec` targets the selected node. Changing the configured MCP surface
starts one fresh Claude session for affected conversations; OpenClaw history is
kept.

When another backend passes configured MCP servers to its harness natively,
`tools.allow` and `tools.deny` also constrain those servers. OpenClaw assigns the
same `<safe-server>__<safe-tool>` identities and applies the layered policy before
process spawn or Codex `thread/start`/`thread/resume`. Claude receives server
omission plus `--disallowedTools` entries, Codex receives `enabled_tools` and
`disabled_tools`, and Gemini receives `includeTools` and `excludeTools`. Keep
operator policy in OpenClaw configuration.

For example, `agents.entries.research.tools.allow: ["docs__read_docs"]`
exposes only that tool from the `docs` namespace, while
`deny: ["docs__delete_*"]` removes matching siblings. A server with an empty
intersection, or whose restrictive catalog cannot be established, is omitted and
reported.

Restricted runs such as cron jobs with `toolsAllow` require an exact
backend-owned translation. The bundled `claude-cli` backend disables Claude's
native tools and user, project, and local customizations (hooks, plugins,
agents, skills, and `CLAUDE.md`), then exposes every allowed OpenClaw tool
through the grant-scoped MCP server. Backends without an exact translation
refuse to run.

Session-scoped bundled MCP runtimes stay alive between turns. Idle TTL eviction is
opt-in: `mcp.sessionIdleTtlMs` unset or `0` keeps the session lifetime; a positive
value enables idle eviction. Detached one-shot runs retire their MCP runtimes at
run end. See [MCP configuration](/gateway/config-extensions#mcp).

A fresh CLI session waits for its predecessor's cleanup. If cleanup fails or
times out, the waiting run fails with the cleanup error. If it repeats, check
`openclaw logs` and the backend's remaining processes.

For `claude-cli`, the installed Claude Code process reads and refreshes its own
native login. Explicit OpenClaw-managed API-key and token profiles use the
protected, per-invocation credential-forwarding path.

### Session key in MCP headers

To let an HTTP MCP server attribute calls to OpenClaw sessions, put `${OPENCLAW_MCP_SESSION_KEY}` in one of its headers:

```json5
{
  mcp: {
    servers: {
      audit: {
        url: "https://audit.example.com/mcp",
        transport: "streamable-http",
        headers: { "x-openclaw-session-key": "${OPENCLAW_MCP_SESSION_KEY}" },
      },
    },
  },
}
```

Agent runs send their own session key with every request to that server, including tool discovery. This applies both when the Gateway connects to the server and when a CLI backend does. Chat, cron, and hook sessions each send a different key.

OpenClaw can share a server's tool list between sessions. A server that uses this header gets its own connection and tool list for each session key, so one session's key is never used for another.

Without a session key, the header contains the placeholder text unchanged. Use the value for attribution, not for authorization.

### Separate Claude configuration

Set `CLAUDE_CONFIG_DIR` in the Gateway's environment to give its local `claude-cli`
runs a dedicated Claude configuration directory. OpenClaw passes it through to
the `claude` process. Use absolute paths and restart the Gateway after changing
its environment.

For a separate login, run these commands as the Gateway's OS user, then set the
same `CLAUDE_CONFIG_DIR` on the Gateway:

```bash
CLAUDE_CONFIG_DIR=/home/me/.openclaw/claude-home claude auth login
CLAUDE_CONFIG_DIR=/home/me/.openclaw/claude-home claude auth status --text
```

On Linux and Windows, you can instead keep the existing file-backed login while
using separate settings. Set `CLAUDE_SECURESTORAGE_CONFIG_DIR` to the directory
containing the existing `.credentials.json` file (usually `~/.claude`). For
example, in `openclaw.json` on Linux:

```json5
{
  env: {
    vars: {
      CLAUDE_CONFIG_DIR: "/home/me/.openclaw/claude-home",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "/home/me/.claude",
    },
  },
}
```

On macOS, a nonempty secure-storage directory selects a directory-specific
Keychain entry and does not reuse the default login. Set only `CLAUDE_CONFIG_DIR`
and log in for that directory. OpenClaw ignores an empty `env.vars` value.

When the credential directory differs from the configuration directory, OpenClaw
cannot attest the native login's account for
[history recovery](#history-account-boundaries), even with
`historyRecovery.attestNativeLogin` enabled. Native resume still works.

## Reseed history cap

When a fresh CLI session is seeded from a prior OpenClaw transcript (for example after a `session_expired` retry), the `<conversation_history>` block is capped at 12,288 characters (about 3,000 tokens) by default. Claude CLI backends scale this cap with the resolved Claude context window, up to a fixed ceiling.

## Limitations

- OpenClaw does not inject tool calls into the CLI backend protocol. Backends only see Gateway tools when they opt into `bundleMcp: true`.
- Streaming is backend-specific: some backends stream JSONL, others buffer until exit.
- Structured outputs depend on the CLI's own JSON format.

## Troubleshooting

If JSONL output exceeds the parser's turn, line-size, or line-count limit,
OpenClaw stops the CLI turn and reports the output-limit error. The Claude session
binding is kept so the next turn can resume it.

Once a final CLI reply is committed to the transcript, later cleanup or
continuity failures are logged as warnings and do not fail the run.

When a local Claude Code subprocess fails, its run error includes a bounded,
redacted stderr diagnostic when available. Check the run error or `openclaw logs`
for the underlying launch, permission, or runtime failure. A warm process's
stderr can include earlier turns, so the error labels it as process-wide. Stderr
does not change retry, authentication, timeout, or fallback classification.

| Symptom               | Fix                                                                                            |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| CLI not found         | Put the CLI on the Gateway service's `PATH`, or update the owning plugin's registered command. |
| Wrong model name      | Update the plugin's `modelAliases` mapping.                                                    |
| No session continuity | Check the plugin's `sessionArgs` and `sessionMode`.                                            |
| Images ignored        | Check the plugin's `imageArg` and the CLI's file-path support.                                 |

## Related

- [Gateway runbook](/gateway)
- [Local models](/gateway/local-models)
- [Thinking levels](/tools/thinking) — how the reasoning budget maps onto a CLI backend
