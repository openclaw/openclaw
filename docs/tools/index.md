---
doc-schema-version: 1
summary: "OpenClaw tools, skills, and plugins overview: what agents can call and how to extend them"
read_when:
  - You want to understand what tools OpenClaw provides
  - You are deciding between built-in tools, skills, and plugins
  - You need the right docs entry point for tool policy, automation, or agent coordination
title: "Overview"
---

Use this page to choose the right Capabilities surface. **Tools** are
callable actions, **skills** teach agents how to work, and **plugins** add
runtime capabilities such as tools, providers, channels, hooks, and packaged
skills.

This is an overview and routing page. For exhaustive tool policy, defaults,
group membership, provider restrictions, and configuration fields, use
[Tools and custom providers](/gateway/config-tools).

## Start here

For most agents, start with the built-in tool categories, then adjust policy
only when the agent should see fewer tools or needs explicit host access.

| If you need to...                            | Use this first                                 | Then read                                                                                                                                                    |
| -------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Let an agent act with existing capabilities  | [Built-in tools](#built-in-tool-categories)    | [Tool categories](#built-in-tool-categories)                                                                                                                 |
| Control what an agent can call               | [Tool policy](#configure-access-and-approvals) | [Tools and custom providers](/gateway/config-tools)                                                                                                          |
| Teach an agent a workflow                    | [Skills](#choose-tools-skills-or-plugins)      | [Skills](/tools/skills), [Creating skills](/tools/skills#create-a-skill), [Skill Workshop](/tools/skill-workshop), and [Self-learning](/tools/self-learning) |
| Add a new integration or runtime surface     | [Plugins](#extend-capabilities)                | [Plugins](/tools/plugin) and [Build plugins](/plugins/building-plugins)                                                                                      |
| Run work later or in the background          | [Automation](/automation)                      | [Automation overview](/automation)                                                                                                                           |
| Coordinate multiple agents or harnesses      | [Sub-agents](/tools/subagents)                 | [ACP agents](/tools/acp-agents) and [Agent send](/tools/agent-send)                                                                                          |
| Orchestrate concurrent agents from code      | [Swarm](/tools/swarm)                          | [Code Mode](/tools/code-mode) and [Sub-agents](/tools/subagents)                                                                                             |
| Search a large OpenClaw tool catalog         | [Tool Search](/tools/tool-search)              | [Tool Search](/tools/tool-search)                                                                                                                            |
| Combine several tools in one compact program | [Code Mode](/tools/code-mode)                  | [Code Mode](/tools/code-mode)                                                                                                                                |

## Choose tools, skills, or plugins

<Steps>
  <Step title="Use a tool when the agent needs to act">
    A tool is a typed function the agent can call, such as `exec`, `browser`,
    `web_search`, `message`, or `image_generate`. Use tools when the agent
    needs to read data, change files, send messages, call a provider, or
    operate another system. Visible tools are sent to the model as structured
    function definitions.

    The model only sees tools that survive the active profile, allow/deny
    policy, provider restrictions, sandbox state, channel permissions, and
    plugin availability.

  </Step>

  <Step title="Use a skill when the agent needs instructions">
    A skill is a `SKILL.md` instruction pack loaded into the agent prompt. Use
    a skill when the agent already has the tools it needs, but needs a
    repeatable workflow, review rubric, command sequence, or operating
    constraint.

    Skills can live in a workspace, shared skill directory, managed OpenClaw
    skill root, or plugin package.

    [Skills](/tools/skills) | [Skill Workshop](/tools/skill-workshop) | [Self-learning](/tools/self-learning) | [Creating skills](/tools/skills#create-a-skill) | [Skills config](/tools/skills-config)

  </Step>

  <Step title="Use a plugin when OpenClaw needs a new capability">
    A plugin can add tools, skills, channels, model providers, speech,
    realtime voice, media generation, web search, web fetch, hooks, and other
    runtime capabilities. Use a plugin when the capability has code,
    credentials, lifecycle hooks, manifest metadata, or installable
    packaging. Existing plugins can be installed from ClawHub, npm, git,
    local directories, or archives.

    [Install and configure plugins](/tools/plugin) | [Build plugins](/plugins/building-plugins) | [Plugin SDK](/plugins/sdk-overview)

  </Step>
</Steps>

## Built-in tool categories

The table lists representative tools so you can recognize the surface. It is
not the full policy reference. For exact groups, defaults, and allow/deny
semantics, use [Tools and custom providers](/gateway/config-tools).

| Category                | Use when the agent needs to...                                                               | Representative tools                                                                                                | Read next                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Runtime                 | Run commands, manage processes, use shared operator terminals, or use provider-backed Python | `exec`, `process`, `terminal`, `code_execution`                                                                     | [Exec](/tools/exec), [Control UI terminal](/web/control-ui/panels#operator-terminal), [Code execution](/tools/code-execution) |
| Files                   | Read and change workspace files                                                              | `read`, `write`, `edit`, `apply_patch`                                                                              | [Apply patch](/tools/apply-patch)                                                                                             |
| Human input             | Pause for a structured decision owned by the user, or obtain a credential without seeing it  | `ask_user`, `secrets`                                                                                               | [Ask user](/tools/ask-user), [Secrets](/tools/secrets)                                                                        |
| Web                     | Search the web, search X posts, or fetch readable page content                               | `web_search`, `x_search`, `web_fetch`                                                                               | [Web tools](/tools/web), [Web fetch](/tools/web-fetch)                                                                        |
| Browser                 | Operate a browser session                                                                    | `browser`                                                                                                           | [Browser](/tools/browser)                                                                                                     |
| Operator UI             | Arrange Control UI panes and panels, or select and create appearance themes                  | `screen`, `theme`                                                                                                   | [Screen](/tools/screen), [Theme](/tools/theme)                                                                                |
| Session progress        | Update the parent session's durable progress card; unavailable to sub-agents                 | `progress_card`                                                                                                     | [Progress card](/tools/progress-card)                                                                                         |
| Messaging and channels  | Send replies or channel actions                                                              | `message`                                                                                                           | [Agent send](/tools/agent-send)                                                                                               |
| Sessions and agents     | Inspect sessions, delegate work, orchestrate collectors, steer another run, or report status | `sessions_*`, `agents_wait`, `subagents`, `agents_list`, `session_status`, `get_goal`, `create_goal`, `update_goal` | [Goal](/tools/goal), [Swarm](/tools/swarm), [Sub-agents](/tools/subagents), [Session tool](/concepts/session-tool)            |
| Automation              | Schedule work or respond to background events                                                | `automations` (`cron` alias)                                                                                        | [Automation](/automation)                                                                                                     |
| Gateway and nodes       | Inspect Gateway state or paired target devices                                               | `gateway`, `nodes`                                                                                                  | [Gateway configuration](/gateway/configuration), [Nodes](/nodes)                                                              |
| Plugin lifecycle        | Inspect, install, enable, disable, remove, or reload plugins                                 | `plugins`                                                                                                           | [Agent plugin management](/plugins/manage-plugins#manage-plugins-from-an-agent-conversation)                                  |
| Media                   | Analyze, generate, or speak media                                                            | `view_image`, `image_generate`, `music_generate`, `video_generate`, `tts`                                           | [Media overview](/tools/media-overview)                                                                                       |
| Large OpenClaw catalogs | Search, call, and combine many eligible tools without sending every schema to the model      | `exec`, `wait`, `tool_search`, `tool_describe`, `dispatch_action`                                                   | [Code Mode](/tools/code-mode), [Tool Search](/tools/tool-search)                                                              |

Session tools and `sessions_spawn` accept optional `user` (an admitted participant's
verified `requester_profile.id`) and act with that person's authority. Omitting it
keeps the execution's original requester, including after collaborative steering.
Selection does not establish that the person requested or approved the action. See [Session tools](/concepts/session-tool) and [Sub-agent tool reference](/tools/subagents/tool-reference).

On multi-user Gateways, `personal_instructions` reads and updates
the authenticated requester’s personal `USER.md` through the Gateway, even when
the chat uses a project worktree. It is included in the coding and messaging
profiles; it does not widen general file-tool access. See [User model](/concepts/user-model#personal-user-files-on-a-shared-gateway).

The `edit` tool supports targeted formatting changes, including removing trailing
spaces or replacing Unicode quotes, dashes, and spaces. These changes are applied
even when the old and new text would compare equal after fuzzy normalization.
Identical replacement requests and edits that produce unchanged content still
report no changes.

When a local file is missing, `read` can suggest up to three nearby filenames.
It skips suggestions when the parent directory contains more than 1,024 entries.

<Note>
Code Mode and Tool Search are experimental OpenClaw agent surfaces. Codex
harness runs use Codex-native code mode, native tool search, deferred dynamic
tools, and nested tool calls instead of `tools.codeMode` or `tools.toolSearch`.
</Note>

## Plugin-provided tools

Plugins can register additional tools. Plugin authors wire tools through
`api.registerTool(...)` and the manifest's `contracts.tools`; use
[Plugin SDK](/plugins/sdk-overview) and [Plugin manifest](/plugins/manifest)
for contract details.

Common plugin-provided tools include:

- [Diffs](/tools/diffs) for rendering file and markdown diffs
- [Show widget](/tools/show-widget) for self-contained inline SVG and HTML in supported chat clients
- [Screen](/tools/screen) for arranging a connected Control UI
- [LLM Task](/tools/llm-task) for JSON-only workflow steps
- [Lobster](/tools/lobster) for typed workflows with resumable approvals
- [Tokenjuice](/tools/tokenjuice) for compacting noisy `exec` and `bash` tool
  output
- [Tool Search](/tools/tool-search) for discovering and calling large tool
  catalogs without putting every schema in the prompt
- [Canvas](/plugins/reference/canvas) for the macOS widget-panel presenter

## Configure access and approvals

Tool policy is enforced before the model call. If policy removes a tool, the
model does not receive that tool's schema for the turn. A run can lose tools
because of global config, per-agent config, channel policy, provider
restrictions, sandbox rules, channel/runtime policy, or plugin availability.

The `message` tool also narrows its action list and parameters to the current
channel and the channels in the agent's [route bindings](/concepts/agent-bindings).
Multi-channel agents keep the union of those channels' declared actions and
capabilities. Local sessions without channel bindings and scheduled runs retain
configured-channel discovery. This reduces prompt overhead without a new setting;
bindings select what the schema advertises, while normal delivery permissions
still govern execution. Unchanged bindings and capabilities produce stable schema
bytes regardless of plugin registration order. Channel-specific parameters, such
as Discord guild and role fields, come from the owning channel plugin, so a turn
carries them only when that channel is in scope and advertises an action that
reads them.

For `message` actions `read` and `channel-list`, pass `output: "file"` to save
one complete structured JSON result instead of returning it inline. A successful
capture returns `{ path, bytes }`; open that file to inspect messages, channel
IDs and pagination, or pass it directly to an ingestion script. Follow pagination
with another call: each file contains one action result, not an entire channel.
The tool chooses a private session-owned path or stages the file in the agent's
sandbox. Captures use the existing tool-output file lifecycle, not permanent
archival storage. Treat captured channel content as untrusted source data.

File output does not change channel permissions, account selection or token
choice. Failed reads and dry runs do not return a capture, and a file-write
failure fails the call. Without `output`, results stay inline. This option is
for the agent's `message` tool; CLI `message read --json` remains unchanged.

Completion and settle turns with a source-bound `message` grant may send text,
`media`, or `attachments`, including media-only replies, the optional `caption`,
and file metadata (`filename`, `contentType`, or `mimeType`).
`MEDIA:` directives, Markdown file links on a line that holds only file links (such
as `[Download](file:///workspace/report.zip)`, or a `sandbox:/` path link), and remote
Markdown images use the normal outbound media policy. Those file links become
attachments, not browser-local download URLs. A file link inside a sentence, list
item, or heading is a citation: it stays in the text with its label and nothing is
uploaded. Local files supplied through `media`, `attachments`, `MEDIA:`, or file
links must be within the allowed `mediaAccess.localRoots`. OpenClaw derives that
list from the agent's filesystem policy at runtime. The list is not a configuration
key. Local Markdown image paths stay literal text.
The action stays `send`; channel, account, destination, and thread stay locked to
the current conversation. `replyTo` may name the current message or thread, but
cannot select another reply target. Inline reply and `audio_as_voice` directives
remain unavailable on this restricted grant.

In Control UI/WebChat, reply to the current conversation with
`message(action=send, media=<path>)`. Omit `channel` and `target` when possible.
If supplied, `channel="webchat"` and the exact current session key as `target`
still refer to this conversation; they cannot send to another WebChat session.
To publish a local HTML report this way, OpenClaw checks the
current file-read and delivery permissions, validates the HTML, and saves an
attachment snapshot. A parent agent can publish its final revision of a child
agent's report using its own read permission. Use self-contained HTML; relative
assets are not bundled. This explicit send does not grant generated-file
provenance: automatic `MEDIA:` replies retain their existing HTML restrictions,
and the preview keeps its existing sandbox and script controls.

OpenClaw exposes one semantic image inspection capability named `view_image`.
When the active harness supplies its own loader, OpenClaw suppresses its
duplicate. Otherwise, the OpenClaw-provided implementation accepts `path` for
one local image path or permitted URL, or `paths` for several; `maxImages`
limits the combined list and defaults to 20. Codex's native implementation
accepts one local filesystem `path`. Callers must follow the active tool schema.

Existing policy entries named `image` must be migrated to `view_image`; run
`openclaw doctor --fix` to update supported config policy surfaces and persisted
automation `toolsAllow` lists.

- [Tools and custom providers](/gateway/config-tools) documents tool profiles,
  allow/deny lists, provider-specific restrictions, loop detection, and
  provider-backed tool settings.
- [Exec approvals](/tools/exec-approvals) documents host command approval
  policy.
- [Elevated exec](/tools/elevated) documents controlled execution outside the
  sandbox.
- [Sandbox vs tool policy vs elevated](/gateway/sandbox-vs-tool-policy-vs-elevated)
  explains which layer controls file and process access.
- [Per-agent sandbox and tool restrictions](/tools/multi-agent-sandbox-tools)
  documents agent-specific restrictions for delegated runs.

## Large tool results

Every tool result has a size limit before the model sees it. This applies to core
tools, MCP tools, and plugin tools, and also to errors the tool never produced
(invalid arguments, a blocked call), to text that a result hook adds or
replaces (including `tool_result_persist` and `before_message_write`, which
change the saved transcript), and to the result OpenClaw records for a call
that got none. The limit depends on the model's context
window: 16,000 characters below 100,000 tokens, 32,000 from 100,000 tokens, and
64,000 from 200,000 tokens. It is never more than 30% of the window.

When a result is longer than the limit:

- The model sees the beginning and the end of the result. A notice in the middle
  gives the number of characters left out.
- The full result is saved to an owner-only file in a per-conversation folder of
  the OS temp directory, `openclaw-tool-output-<uid>/<hash>/` (in the workspace for
  sandboxed sessions). The notice names the file as `Full output: <path>`. The
  agent can read the file in parts with `read` (`offset`, `limit`, and `cursor`
  within a long line), also after a Gateway restart and with
  `tools.fs.workspaceOnly`. Only that conversation's `read` can open it.
- Deleting the conversation with its transcript removes the folder (`/reset` keeps it); the OS temp-directory cleanup
  removes any file left behind. A tool that already saved its
  own output file, such as `exec` or `web_fetch`, keeps that file in the same
  folder, and the notice names it.

If the file cannot be written, the model still sees the beginning and the end,
with the character count but no file name.

## Extend capabilities

Choose the extension path by the job you need OpenClaw to do:

- Install or manage an existing plugin with [Plugins](/tools/plugin).
- Build a new integration, provider, channel, tool, or hook with
  [Build plugins](/plugins/building-plugins).
- Add or tune reusable agent instructions with [Skills](/tools/skills) and
  [Creating skills](/tools/skills#create-a-skill).
- Use [Plugin SDK](/plugins/sdk-overview) and
  [Plugin manifest](/plugins/manifest) when you need implementation
  contracts.

## Troubleshoot missing tools

Configured `tools.exec` and `tools.fs` sections do not grant tool access. The
profile migration warning suggests `alsoAllow` entries only when other active
global, agent, and provider policies permit those tools.

If the model cannot see or call a tool, start with the effective policy for
the current turn:

1. Check the active profile, `tools.allow`, and `tools.deny` in
   [Tools and custom providers](/gateway/config-tools).
2. Check provider-specific restrictions in
   [Tools and custom providers](/gateway/config-tools) and confirm the
   selected [model provider](/concepts/model-providers) supports the tool
   shape.
3. Check channel permissions, sandbox state, and elevated access with
   [Sandbox vs tool policy vs elevated](/gateway/sandbox-vs-tool-policy-vs-elevated)
   and [Elevated exec](/tools/elevated).
4. Check whether the owning plugin is installed and enabled in
   [Plugins](/tools/plugin).
5. For delegated runs, check per-agent restrictions in
   [Per-agent sandbox and tool restrictions](/tools/multi-agent-sandbox-tools).
6. For large OpenClaw catalogs, confirm whether the run uses direct tool
   exposure, [Code Mode](/tools/code-mode), or [Tool Search](/tools/tool-search).

## Related

- [Automation](/automation) for cron, tasks, heartbeat, hooks,
  standing orders, and workflows
- [Agents](/concepts/agent) for the agent model, sessions, memory, and
  multi-agent coordination
- [Tools and custom providers](/gateway/config-tools) for the tool
  policy reference
- [Plugins](/tools/plugin) for plugin installation and management
- [Plugin SDK](/plugins/sdk-overview) for plugin author reference
- [Skills](/tools/skills) for skill load order, gating, and config
- [Skill Workshop](/tools/skill-workshop) for generated and reviewed skill
  creation
- [Tool Search](/tools/tool-search) for compact OpenClaw tool catalog
  discovery
- [Code Mode](/tools/code-mode) for compact JavaScript workflows
  over a hidden OpenClaw tool catalog
- [Swarm](/tools/swarm) for structured fan-out and collection from Code Mode
- [Tools invoke API](/gateway/tools-invoke-http-api) — call these tools over HTTP
