---
summary: "What an agent uses: workspace files, tools, skills, sessions, steering, and model refs"
read_when:
  - Changing agent runtime, workspace bootstrap, or session behavior
title: "Agent runtime"
---

OpenClaw has a built-in agent runtime. Each agent has its own workspace,
bootstrap files, and sessions. This page covers what goes into them. To run turns
through Codex, Claude CLI, or another harness, see
[Agent runtimes](/concepts/agent-runtimes).

## Workspace (required)

Each agent has one workspace directory, set by `agents.defaults.workspace` or
`agents.entries.*.workspace`. Tools start there, and its files shape the agent.

Run `openclaw setup` to create `~/.openclaw/openclaw.json` and the workspace files
if they are missing. See [Agent workspace](/concepts/agent-workspace) for the
layout, backup, and sandbox behavior.

## Bootstrap files (injected)

Inside the workspace, OpenClaw expects these user-editable files:

| File           | Purpose                                              |
| -------------- | ---------------------------------------------------- |
| `AGENTS.md`    | Operating instructions + "memory"                    |
| `SOUL.md`      | Persona, boundaries, tone                            |
| `IDENTITY.md`  | Agent name/vibe/emoji                                |
| `USER.md`      | User profile + preferred address                     |
| `BOOTSTRAP.md` | One-time first-run ritual (deleted after completion) |
| `MEMORY.md`    | Root long-term memory file, if present               |

OpenClaw adds these files to the system prompt when a session starts. Blank files
are skipped and [long files are cut](/concepts/agent-workspace#workspace-file-map).
If a required file is missing, run `openclaw setup` to create it.

`BOOTSTRAP.md` is created only for a **brand new workspace**. After you finish the
ritual and delete it, it does not come back.

If the workspace disappears or is wiped, OpenClaw does not start over with a new
`BOOTSTRAP.md`. Restore the workspace, or run a full onboard reset.

If you supply your own workspace files, turn off bootstrap file creation:

```json5
{ agents: { defaults: { skipBootstrap: true } } }
```

## Built-in tools

Core tools (read, exec, edit, write, and related tools) are available unless tool
policy blocks them. `apply_patch` is on by default for OpenAI models; configure it
with `tools.exec.applyPatch` (`enabled`, `workspaceOnly`, `allowModels`).

The `## Tools` section of `AGENTS.md` does **not** control which tools exist. It only
tells the agent how _you_ want them used.

## Skills

OpenClaw loads skills from these locations (highest precedence first):

- Workspace: `<workspace>/skills`
- Project agent skills: `<workspace>/.agents/skills`
- Personal agent skills: `~/.agents/skills`
- Managed/local: `~/.openclaw/skills`
- Bundled (shipped with the install)
- Extra skill folders: `skills.load.extraDirs`

You can group skills in subfolders, such as
`<workspace>/skills/personal/foo/SKILL.md`. The skill name still comes from its
frontmatter. See [Skills](/tools/skills).

<a id="runtime-boundaries" />

## Sessions

Sessions and their history are stored in
`~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite`. The
`~/.openclaw/agents/<agentId>/sessions/` folder holds archives, imports, exports,
and older session files.

## Steering while streaming

A message that arrives during a run changes that run by default. Tools that are
already running continue; tools that have not started may be skipped. Change this
per session:

| Command            | A message during a run            |
| ------------------ | --------------------------------- |
| `/queue steer`     | Changes the current run. Default. |
| `/queue followup`  | Waits for a later turn.           |
| `/queue collect`   | Waits for a later turn.           |
| `/queue interrupt` | Stops the current run.            |

See [Queue](/concepts/queue) and [Steering queue](/concepts/queue-steering).

Block streaming sends each finished part of a reply right away:

| Key                                      | Default      | Meaning                                                                      |
| ---------------------------------------- | ------------ | ---------------------------------------------------------------------------- |
| `agents.defaults.blockStreamingDefault`  | `"off"`      | Turns block streaming on or off                                              |
| `agents.defaults.blockStreamingBreak`    | `"text_end"` | When to send: `text_end` or `message_end`                                    |
| `agents.defaults.blockStreamingChunk`    | 800-1200     | Block size in characters; prefers paragraph, then line, then sentence breaks |
| `agents.defaults.blockStreamingCoalesce` | -            | Merges small blocks before sending                                           |

Channels other than Telegram also need `*.streaming.block.enabled: true`. QQ Bot
streams blocks unless `channels.qqbot.streaming.mode` is `"off"`. See
[Streaming and chunking](/concepts/streaming).

## Model refs

Use `provider/model`, for example in `agents.defaults.model`. OpenClaw splits at the
**first** `/`, so always include the provider when the model ID contains a slash:
`openrouter/moonshotai/kimi-k2`.

If you leave out the provider, OpenClaw tries an alias, then a configured provider
with exactly one match, then the default provider.

## Configuration (minimal)

At minimum, set:

- `agents.defaults.workspace`
- A sender allowlist for every channel you enable (strongly recommended). See
  [Access groups](/channels/access-groups).

## Related

- [Agent workspace](/concepts/agent-workspace)
- [Multi-agent routing](/concepts/multi-agent)
- [Session management](/concepts/session)
- [Group chats](/channels/group-messages)
- [System prompt](/concepts/system-prompt)
