---
doc-schema-version: 1
summary: "OpenClaw tools, skills, and plugins: what agents can do and where to configure it"
read_when:
  - You want to understand what tools OpenClaw provides
  - You are deciding between built-in tools, skills, and plugins
  - You need the right docs entry point for tool policy, automation, or agent coordination
title: "Overview"
---

**Tools** are actions an agent can call, **skills** teach it how to work, and **plugins**
add new tools, providers, and channels. Use this page to find the right one.

For every tool setting, see [Tools and custom providers](/gateway/config-tools).

## Start here

| If you need to...                   | Read                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| See what an agent can do            | [Built-in tools](#built-in-tool-categories)                                                                             |
| Control what an agent can call      | [Access and approvals](#configure-access-and-approvals)                                                                 |
| Teach an agent a workflow           | [Skills](/tools/skills), [Skill Workshop](/tools/skill-workshop), [Self-learning](/tools/self-learning)                 |
| Add an integration                  | [Plugins](/tools/plugin), [Build plugins](/plugins/building-plugins)                                                    |
| Run work later or in the background | [Automation](/automation)                                                                                               |
| Coordinate several agents           | [Sub-agents](/tools/subagents), [ACP agents](/tools/acp-agents), [Agent send](/tools/agent-send), [Swarm](/tools/swarm) |
| Work with a large tool catalog      | [Tool Search](/tools/tool-search), [Code Mode](/tools/code-mode)                                                        |

## Choose tools, skills, or plugins

- **Tool:** a function the agent calls to act, such as `exec`, `browser`, `web_search`,
  `message`, or `image_generate`. The agent sees only the tools that your policy, sandbox,
  provider, and channel allow.
- **Skill:** a `SKILL.md` file with instructions. Use one when the agent has the tools it
  needs but should follow a repeatable workflow.
- **Plugin:** code that adds tools, skills, channels, model providers, speech, media
  generation, web search, or hooks. Install one from ClawHub, npm, git, or a local path.

## Built-in tool categories

This table lists common tools, not all of them.

| Category                | Use when the agent needs to...                                                               | Representative tools                                                                                                | Read next                                                                                                                     |
| ----------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Runtime                 | Run commands, manage processes, use shared operator terminals, or use provider-backed Python | `exec`, `process`, `terminal`, `code_execution`                                                                     | [Exec](/tools/exec), [Control UI terminal](/web/control-ui/panels#operator-terminal), [Code execution](/tools/code-execution) |
| Files                   | Read and change workspace files                                                              | `read`, `write`, `edit`, `apply_patch`                                                                              | [Apply patch](/tools/apply-patch)                                                                                             |
| Human input             | Pause for a structured decision owned by the user, or obtain a credential without seeing it  | `ask_user`, `secrets`                                                                                               | [Ask user](/tools/ask-user), [Secrets](/tools/secrets)                                                                        |
| Web                     | Search the web, search X posts, or fetch readable page content                               | `web_search`, `x_search`, `web_fetch`                                                                               | [Web tools](/tools/web), [Web fetch](/tools/web-fetch)                                                                        |
| Browser                 | Operate a browser session                                                                    | `browser`                                                                                                           | [Browser](/tools/browser)                                                                                                     |
| Operator UI             | Arrange Control UI panes and panels, or select and create appearance themes                  | `screen`, `theme`                                                                                                   | [Screen](/tools/screen), [Theme](/tools/theme)                                                                                |
| Session progress        | Update the session's progress card; not available to sub-agents                              | `progress_card`                                                                                                     | [Progress card](/tools/progress-card)                                                                                         |
| Messaging and channels  | Send replies or channel actions                                                              | `message`                                                                                                           | [Agent send](/tools/agent-send)                                                                                               |
| Sessions and agents     | Inspect sessions, delegate work, orchestrate collectors, steer another run, or report status | `sessions_*`, `agents_wait`, `subagents`, `agents_list`, `session_status`, `get_goal`, `create_goal`, `update_goal` | [Goal](/tools/goal), [Swarm](/tools/swarm), [Sub-agents](/tools/subagents), [Session tool](/concepts/session-tool)            |
| Automation              | Schedule work or respond to background events                                                | `automations` (`cron` alias)                                                                                        | [Automation](/automation)                                                                                                     |
| Gateway and nodes       | Inspect Gateway state or paired target devices                                               | `gateway`, `nodes`                                                                                                  | [Gateway configuration](/gateway/configuration), [Nodes](/nodes)                                                              |
| Plugin lifecycle        | Inspect, enable, disable, remove, or reload plugins                                          | `plugins`                                                                                                           | [Agent plugin management](/plugins/manage-plugins#manage-plugins-from-an-agent-conversation)                                  |
| Media                   | Analyze, generate, or speak media                                                            | `view_image`, `video_view`, `image_generate`, `music_generate`, `video_generate`, `tts`                             | [Media overview](/tools/media-overview)                                                                                       |
| Large OpenClaw catalogs | Search, call, and combine many eligible tools without sending every schema to the model      | `exec`, `wait`, `tool_search`, `tool_describe`, `dispatch_action`                                                   | [Code Mode](/tools/code-mode), [Tool Search](/tools/tool-search)                                                              |

On Gateways with several users:

- Session tools and `sessions_spawn` accept `user`, a participant's verified
  `requester_profile.id`, to act with that person's authority. If it is omitted, the original
  requester is used. See [Session tools](/concepts/session-tool) and
  [Sub-agent tool reference](/tools/subagents/tool-reference).
- `personal_instructions` reads and updates the requester's own `USER.md`. See
  [User model](/concepts/user-model#personal-user-files-on-a-shared-gateway).

<Note>
Code Mode and Tool Search are experimental. Codex sessions use Codex's own versions instead of
`tools.codeMode` and `tools.toolSearch`.
</Note>

## Plugin-provided tools

Plugins can add more tools, for example:

- [Diffs](/tools/diffs) for file and markdown diffs
- [Show widget](/tools/show-widget) for inline HTML and SVG in chat
- [LLM Task](/tools/llm-task) for JSON-only workflow steps
- [Lobster](/tools/lobster) for workflows with approvals
- [Tokenjuice](/tools/tokenjuice) for shorter `exec` and `bash` output
- [Canvas](/plugins/reference/canvas) for the macOS widget panel

To write your own, see [Plugin SDK](/plugins/sdk-overview) and
[Plugin manifest](/plugins/manifest).

## Configure access and approvals

If policy removes a tool, the agent does not see it. Global config, per-agent config, channel
policy, provider restrictions, sandbox rules, and plugin availability can all remove tools.

- [Tools and custom providers](/gateway/config-tools): tool profiles, allow and deny lists, and
  provider restrictions
- [Exec approvals](/tools/exec-approvals): approval of host commands
- [Elevated exec](/tools/elevated): controlled execution outside the sandbox
- [Sandbox vs tool policy vs elevated](/gateway/sandbox-vs-tool-policy-vs-elevated): which layer
  blocks a tool
- [Per-agent sandbox and tool restrictions](/tools/multi-agent-sandbox-tools): limits for one
  agent

If your config still names the tool `image`, run `openclaw doctor --fix` to rename it to
`view_image` in tool policies and automations.

### Send files with `message`

The agent can send files with `media`, `attachments`, a `MEDIA:` line, or a line that holds only a
file link such as `[Download](file:///workspace/report.zip)`. A file link inside a sentence stays
text and nothing is uploaded. Local files must be inside the allowed `mediaAccess.localRoots`.

In the Control UI and WebChat, `message(action=send, media=<path>)` replies in the current
conversation. It cannot send to another WebChat session. An HTML report sent this way must be
self-contained, because linked files are not included.

### Save channel messages to a file

For the `message` actions `read` and `channel-list`, `output: "file"` saves the JSON result to a
file and returns `{ path, bytes }`. Each file holds one page of results, so repeat the call for
more pages. The file is temporary. Treat channel content in it as untrusted.

### Inspect images

`view_image` accepts `path` for one local image or permitted URL, or `paths` for several.
`maxImages` limits the list (default 20). Codex sessions use Codex's own version, which accepts one
local `path`.

### Inspect attached videos

`video_view` lets the reply model read timed frames, and optionally sound, from an attached
video. One read covers at most 10 seconds. It needs:

- FFmpeg and ffprobe on the Gateway host.
- An image-capable Responses model on the OpenClaw runtime, not Codex. Responses requests
  cannot carry a video file, so the tool applies even if the model lists video input.
- An MP4, MOV, MKV, or WebM attachment of 16 MiB or less that records its duration. Some
  live recordings do not; re-export one with `ffmpeg -i input.webm -c copy output.webm`.
  Reattach a Chat upload to inspect it in a later turn.
- For sound, **Settings → Labs → Audio recordings** and a model with **Audio input**. Without
  both, a read returns pictures only and does not decode the soundtrack.

If the soundtrack cannot be decoded, a read of both still returns the frames and says that
sound is missing. An earlier attachment is offered only while the session can still read it.
Otherwise, attach it again.

**Permissions.** The `coding` and `full` profiles include `video_view`, as does an unset profile,
so existing setups get it when they upgrade. It is in `group:media` and `group:openclaw`.
`minimal` and `messaging` do not include it. Sandboxed sessions also need it in
`tools.sandbox.tools.alsoAllow`. To turn it off, add it to `tools.deny`. It reads only the
attachments that OpenClaw offers, not paths or URLs. It runs FFmpeg on the Gateway host, so
denying `exec` does not disable it.

**What the provider receives.** A read sends video details, PNG frames, and, when sound is
available, the soundtrack of that range to the selected model's provider. Video sound shares
the recording limit of `read`. Frames stay in the
session history like other image tool results, so later requests can send them again, also to
another provider if you switch models. The soundtrack is not saved in the history.

### Listen to a local recording

Turn on **Settings → Labs → Audio recordings** and choose a model with **Audio input**.
Ask the agent to read a local WAV or MP3 by path. The existing `read` tool uses the same
file permissions as a text read. It sends the sound to the selected model, not a transcript.

Keep recordings under 16 MiB in total per turn. Providers can have lower limits. OpenClaw
saves a notice instead of the sound. Ask the agent to read the file again in a later turn.
Codex can retain the recording in its own thread.

## Large tool results

Every tool result has a size limit before the model sees it. The limit depends on the model's
context window, and is never more than 30% of it:

| Context window       | Limit             |
| -------------------- | ----------------- |
| Below 100,000 tokens | 16,000 characters |
| From 100,000 tokens  | 32,000 characters |
| From 200,000 tokens  | 64,000 characters |

For a longer result, the model sees the beginning and the end, plus a notice with the number of
characters left out. OpenClaw saves the full result to a file that the notice names as
`Full output: <path>`, and the agent can `read` it in parts. The file is in
`openclaw-tool-output-<uid>/` in the OS temp directory, or in the workspace for sandboxed sessions.
Only that conversation can read it. Deleting the conversation with its transcript removes it, but
`/reset` does not. Outside sandboxes, OpenClaw also removes a conversation's files after 30 days
without activity there, except those of running commands. If the agent then opens one, it is told
that the saved output expired. Loose `openclaw-exec-*.log` files in the temp directory expire 30 days
after their last write.

<a id="extend-capabilities" />

## Troubleshoot missing tools

Settings under `tools.exec` and `tools.fs` do not give an agent those tools. If the agent cannot see
or call a tool, check these in order:

1. The tool profile, `tools.allow`, `tools.deny`, and provider restrictions in
   [Tools and custom providers](/gateway/config-tools).
2. Whether the [model provider](/concepts/model-providers) supports the tool.
3. Channel permissions, sandbox state, and elevated access. See
   [Sandbox vs tool policy vs elevated](/gateway/sandbox-vs-tool-policy-vs-elevated).
4. Whether the tool's [plugin](/tools/plugin) is installed and enabled.
5. [Per-agent restrictions](/tools/multi-agent-sandbox-tools).
6. Whether [Code Mode](/tools/code-mode) or [Tool Search](/tools/tool-search) hides the tool from
   the direct list.

## Related

- [Automation](/automation)
- [Agents](/concepts/agent)
- [Tools and custom providers](/gateway/config-tools)
- [Plugins](/tools/plugin)
- [Skills](/tools/skills)
- [Tools invoke API](/gateway/tools-invoke-http-api) — call these tools over HTTP
