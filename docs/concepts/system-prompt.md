---
summary: "What OpenClaw puts in the system prompt, and which files and settings change it"
read_when:
  - You want to change what your agent is told, or how much context it uses
  - You are debugging a workspace file or skill that the agent does not see
title: "System prompt"
---

OpenClaw writes the system prompt for every agent run. You shape it with workspace files,
skills, and a few settings. To see what your agent gets, send `/context list` or
`/context detail`; see [Context](/concepts/context).

<Warning>
The prompt guides the agent. It is not a security boundary. Tool policy, exec approvals,
sandboxing, and channel allowlists decide what can actually run.
</Warning>

<a id="structure" />

## What the prompt contains

| Section                       | What it tells the agent                                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Communication and tool style  | Use language that suits the user, and say what comes next before tool calls.                                                               |
| Execution Bias                | Do what was asked, stay read-only for reviews, check the result, and never alter tests to make them pass.                                  |
| Care                          | Look before editing existing config, use shared credentials as asked without repeating them, and explain a block with its smallest fix.    |
| Tooling                       | Use cron for later work instead of waiting in a loop, and delegate only when it helps.                                                     |
| Skills                        | Which skills exist and how to load them.                                                                                                   |
| OpenClaw Control              | Make config changes through the `openclaw` tool, under your [effective permissions](/gateway/permission-modes#delegated-setup-and-repair). |
| Messaging                     | Use OpenClaw for connected channels, and when to stay silent. See [Silent replies](/concepts/messages#silent-replies).                     |
| Workspace and Project Context | The working directory and your workspace files.                                                                                            |
| Documentation                 | Where the OpenClaw docs and source are.                                                                                                    |
| Sandbox and Exec Approvals    | Sandbox paths, and when to ask for approval.                                                                                               |
| Output and UI                 | Attachments, reply tags, collapsible details, widgets, dashboards, and portals, when the channel supports them.                            |
| Runtime                       | Host, OS, node, model, repository, and session.                                                                                            |

The date, your time zone, and running background work are sent with each turn, outside the
system prompt. This keeps the prompt cached; see
[Prompt caching](/reference/prompt-caching).

A session on a node gets the same agent files, skills, and memory guidance as one on the
Gateway. The node adds only its own workspace path, host, OS, and shell.

Native Codex threads use OpenClaw's policy sections instead of Codex's model prompt. See
[Workspace bootstrap files](/plugins/codex-harness/workspace-bootstrap-files).

## Settings that change the prompt

| Key                                         | Default                                            | Effect                                                                                       |
| ------------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `agents.defaults.workspace`                 | `~/.openclaw/workspace`                            | Where your agent's files are.                                                                |
| `agents.entries.*.sharedAgentsDir`          | Off                                                | Loads a shared `AGENTS.md`, such as `~/.agents/AGENTS.md`, along with the workspace one.     |
| `agents.defaults.userTimezone`              | The Gateway host's time zone                       | Time zone for dates. See [Timezones](/concepts/timezone).                                    |
| `agents.defaults.subagents.delegationMode`  | `"prefer"` in main sessions, `"suggest"` elsewhere | `"prefer"` adds a section about when to delegate. It changes guidance only, not tool access. |
| `tools.updatePlan`                          | On                                                 | Enables the progress card and its guidance.                                                  |
| `plugins.entries.openai.config.personality` | `"friendly"`                                       | Tone for OpenAI models. `"on"` means `"friendly"`; `"off"` removes the friendly tone.        |

At the `ultra` thinking level, the prompt also encourages parallel subagents when the
agent can spawn them.

To change the voice of your agent, edit `SOUL.md`; see the
[SOUL.md personality guide](/concepts/soul).

Provider plugins can add guidance above or below the cached part of the prompt and replace
`interaction_style`, `execution_bias`, and the narration in `tool_call_style`. OpenClaw
keeps its approval instructions when a provider replaces tool narration. For a change that
applies to every model, use the `before_prompt_build` hook.

## Workspace bootstrap injection

OpenClaw adds these files from the agent's workspace:

- `AGENTS.md`
- `SOUL.md`
- `IDENTITY.md`
- `USER.md`
- `BOOTSTRAP.md` (new workspaces only)
- `MEMORY.md`, when it exists

Keep them short; they are sent with every turn. Daily notes in `memory/*.md` are not
added. The agent reads them with `memory_search` or `memory_get`. After `/new` or
`/reset`, the first turn can include recent daily notes.

When a session works in another folder, such as a project worktree, that folder adds only
its own `AGENTS.md`. The other files still come from the agent's workspace. If the folder
is a checkout of the agent workspace's own Git repository, the files come from that
checkout. Your [personal `USER.md`](/concepts/user-model#personal-user-files-on-a-shared-gateway)
always comes from the agent's workspace. Links that point outside the workspace are
treated as missing files.

Subagents get only `AGENTS.md`.

### Size limits

| Limit               | Config key                               | Default |
| ------------------- | ---------------------------------------- | ------- |
| Characters per file | `agents.defaults.bootstrapMaxChars`      | 20000   |
| Characters in total | `agents.defaults.bootstrapTotalMaxChars` | 60000   |

A file over the limit is shortened in the prompt, and the agent is told to read the file
itself. The file on disk does not change. `/context`, `/status`, and Doctor show which
files were cut. If `MEMORY.md` is cut often, move detail into `memory/*.md` or raise the
limit.

### On the Codex harness

- Codex loads `AGENTS.md` from the working folder itself.
- `SOUL.md`, `IDENTITY.md`, and the workspace `USER.md` are sent as thread instructions, so Codex subagents get them too.
- A personal `USER.md` works only with the bundled Codex app-server. External and Desktop connections leave it out and log a warning.
- `MEMORY.md` is read with the memory tools. It is added to the prompt only when those tools are not available.

### In ACP agent chats

When you pick an [ACP agent](/tools/acp-agents-setup) as a chat's model, the agent keeps its own
prompt. OpenClaw adds its standard rules, the skills list, guidance for the available tools, and the workspace files once, with the first message.
Later messages stay small, and the agent can reuse its cached prompt.

- Google Antigravity gets only the skills list and the workspace files, in its system prompt when it supports that, otherwise in the first message. Google's service refuses requests that carry OpenClaw's standard rules.
- A changed skill, rule, or workspace file reaches the chat when a new session starts.
- Sessions started with `/acp` don't get these instructions.
- A restricted Antigravity chat gets the skills list only when it can read skill files.

To replace or change these files from code, use the `agent:bootstrap` hook event.

<a id="prompt-modes" />

## Subagent prompts

Subagents get a shorter prompt without memory recall, messaging, reply formatting, model
aliases, and user identity. Tools, skills, care guidance, workspace, and sandbox sections
stay. OpenClaw picks the mode; it is not a setting.

## Time handling

The agent gets your local date and time zone with each turn, but not the exact time. When
it needs that, it calls `session_status`. Set `agents.defaults.userTimezone` to change the
time zone. See [Date & Time](/date-time).

## Skills

The prompt lists the skills your agent can use, and the agent reads a skill only when it
needs it. With `skills_search` available, the list has names only. In Code Mode with skill
search, the list is left out and the agent searches instead.

A skill is listed when its requirements are met, its plugin is enabled, and the agent's
allowlist (`agents.defaults.skills` or `agents.entries.*.skills`) includes it.

| Scope     | Skill list size                                      | Tool result and excerpt size       |
| --------- | ---------------------------------------------------- | ---------------------------------- |
| Global    | `skills.limits.maxSkillsPromptChars`                 | `agents.defaults.contextLimits.*`  |
| Per-agent | `agents.entries.*.skillsLimits.maxSkillsPromptChars` | `agents.entries.*.contextLimits.*` |

## Documentation

The prompt points the agent to the local docs, or to
[https://docs.openclaw.ai](https://docs.openclaw.ai) when there is no local copy. The agent
is told to use these docs for questions about OpenClaw, and to check
[`session_status`](/concepts/session-tool#status-and-orchestration-helpers) with
`capabilities: true` before it says that something is not possible.

A sandboxed agent sees local docs only when they are already mounted. If it has neither
local docs nor a web tool, it is told to say that it could not check.

## Related

- [Agent loop](/concepts/agent-loop)
- [Agent runtime](/concepts/agent)
- [Agent workspace](/concepts/agent-workspace)
- [Context engine](/concepts/context-engine)
