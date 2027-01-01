---
summary: "Agent workspace paths, bootstrap injection, context budgets, image handling, and timezone"
read_when:
  - Choosing where an agent reads and writes files
  - Tuning bootstrap injection or a context budget
  - Adjusting inbound image scaling or the agent timezone
title: "Configuration — agent workspace and bootstrap"
---

Where an agent reads and writes files, what goes into its prompt at startup, how images are scaled, and which timezone it uses. Most keys live under `agents.defaults` and have a per-agent override under `agents.entries.<agentId>`.

## `agents.defaults.workspace`

Default: `OPENCLAW_WORKSPACE_DIR` when set, otherwise `<state-dir>/workspace`. That is `~/.openclaw/workspace` for a default install and `~/.openclaw-<profile>/workspace` for a named profile.

```json5
{
  agents: { defaults: { workspace: "~/.openclaw/workspace" } },
}
```

This key wins over `OPENCLAW_WORKSPACE_DIR`. A single agent uses the path directly. With several agents, each one without its own `workspace` uses a subdirectory named after its agent id.

## `agents.defaults.workspaceFileMode`

Optional octal string: `"0600"`, `"0620"`, `"0640"`, or `"0660"`. Per-agent override:
`agents.entries.<agentId>.workspaceFileMode`.

Plugins can read this setting. Bundled memory ignores it, and files under
`memory/session-backfill/` are always `0600`. Stable releases through
that still include Dreaming use it for Dreaming output. See
[Existing Dreaming data](/concepts/memory#existing-dreaming-data).

## `agents.defaults.cwd`

Optional working directory for agent runs. Use it to work in an existing
repository while `AGENTS.md`, `SOUL.md`, and memory stay in the agent workspace.

```json5
{
  agents: {
    defaults: { workspace: "~/.openclaw/workspace" },
    entries: { coder: { cwd: "~/path/to/app", sandbox: { mode: "off" } } },
  },
}
```

The first match wins: the session's own working directory,
`agents.entries.*.cwd`, then `agents.defaults.cwd`. Otherwise tools use the agent
workspace. Paths accept `~`. Relative paths resolve against the Gateway's working directory.
Sandboxed runs reject a `cwd` that differs from the workspace.

## `agents.defaults.repoRoot`

Optional repository root shown in the system prompt. If unset, OpenClaw searches upward from the workspace.

```json5
{
  agents: { defaults: { repoRoot: "~/path/to/openclaw" } },
}
```

## `agents.defaults.skills`

Optional skill allowlist for agents that do not set `agents.entries.*.skills`.

```json5
{
  agents: {
    ownership: "explicit",
    defaults: { skills: ["github", "weather"] },
    entries: {
      writer: {}, // inherits github, weather
      docs: { skills: ["docs-search"] }, // replaces defaults
      "locked-down": { skills: [] }, // no skills
    },
  },
}
```

- Omit `agents.defaults.skills` to allow all skills by default.
- An agent's own `skills` list replaces the defaults. It does not merge with them.
- `agents.entries.*.skills: []` allows no skills.

## `agents.defaults.skipBootstrap`

Stops OpenClaw from creating `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, `USER.md`, and `BOOTSTRAP.md`. Existing files are still added to the prompt. To stop that too, set `contextInjection: "never"`.

`openclaw agent --local` and `openclaw agent exec` never create these files in the agent workspace. The first Gateway or chat run does. A sandbox with `workspaceAccess: "none"` gets its own copy unless `skipBootstrap` is set.

```json5
{
  agents: { defaults: { skipBootstrap: true } },
}
```

## `agents.defaults.skipOptionalBootstrapFiles`

Skips selected optional files: `SOUL.md`, `USER.md`, and `IDENTITY.md`. `AGENTS.md` and `BOOTSTRAP.md` are still created. `HEARTBEAT.md` is accepted but has no effect.

```json5
{
  agents: {
    defaults: {
      skipOptionalBootstrapFiles: ["SOUL.md", "USER.md"],
    },
  },
}
```

## `agents.defaults.contextInjection`

Controls when bootstrap files go into the embedded runtime's prompt. It does not affect CLI backends or stop an agent from reading the files with tools.

| Value                 | Behavior                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `"always"` (default)  | Adds bootstrap files on every normal turn.                                                                               |
| `"continuation-skip"` | Skips repeat checks once a turn has delivered the files. An edited, added, or deleted file still takes effect next turn. |
| `"never"`             | Never adds bootstrap or context files.                                                                                   |

```json5
{
  agents: { defaults: { contextInjection: "continuation-skip" } },
}
```

Per-agent override: `agents.entries.*.contextInjection`.

## `agents.defaults.bootstrapMaxChars`

Maximum characters per bootstrap file. Default: `20000`. `USER.md` is always
capped at 4,000 characters. This setting can only lower that cap. See
[User model](/concepts/user-model).

```json5
{
  agents: { defaults: { bootstrapMaxChars: 20000 } },
}
```

Per-agent override: `agents.entries.*.bootstrapMaxChars`.

## `agents.defaults.bootstrapTotalMaxChars`

Maximum total characters across all bootstrap files. Default: `60000`.

```json5
{
  agents: { defaults: { bootstrapTotalMaxChars: 60000 } },
}
```

Per-agent override: `agents.entries.*.bootstrapTotalMaxChars`.

## `agents.entries.*.sharedAgentsDir`

Directory with an `AGENTS.md` to load along with the agent's workspace `AGENTS.md`. Use
it to share one set of instructions between agents, or with coding tools that read
`~/.agents/AGENTS.md`. Off by default.

```json5
{
  agents: {
    entries: {
      main: { sharedAgentsDir: "~/.agents" },
    },
  },
}
```

- It reaches the same sessions as the workspace `AGENTS.md`, including group chats and
  subagents. Leave it off for agents that must not see personal instructions.
- Light context for automations leaves it out. So does `contextInjection: "never"`, but only
  on the built-in runtime. To stop sharing on every runtime, remove `sharedAgentsDir`.
- Where the two files conflict, the agent is told to follow the workspace one.
- `AGENTS.md` can be a symlink to another file named `AGENTS.md`.
- It counts toward `agents.defaults.bootstrapTotalMaxChars` and gets the space the workspace
  files leave, so a long shared file is shortened first.
- If the file is missing, the agent runs without it and logs a warning.
- On the built-in, Codex and Copilot runtimes, edits apply on the next turn. After you
  remove the file or the setting, an open Codex chat still has the old rules in its history
  and can follow them. Start a new chat to drop them.
- Runtimes that send instructions only when a session starts, such as Agents API, Muse and
  ACP agents, keep the shared rules an open session started with. Edits and removal apply to
  new sessions.

## `agents.entries.*.sharedUserDir`

Directory with a `USER.md` that several agents share. The agent loads that file
instead of its workspace `USER.md`. Workspace file tools cannot reach the
directory. See
[One USER.md for several agents](/concepts/user-model#one-user-md-for-several-agents).

```json5
{
  agents: {
    ownership: "explicit",
    entries: {
      work: { sharedUserDir: "~/openclaw-user" },
      home: { sharedUserDir: "~/openclaw-user" },
    },
  },
}
```

## Per-agent bootstrap profile overrides

Set these fields on one agent to change them for that agent only. Omitted fields
inherit from `agents.defaults`.

```json5
{
  agents: {
    defaults: {
      contextInjection: "continuation-skip",
      bootstrapMaxChars: 20000,
      bootstrapTotalMaxChars: 60000,
    },
    entries: {
      "strict-worker": {
        contextInjection: "always",
        bootstrapMaxChars: 50000,
        bootstrapTotalMaxChars: 300000,
      },
    },
  },
}
```

## Bootstrap truncation notice

When files are truncated, the system prompt tells the agent to read them
directly. You cannot turn this off. File names and character counts appear in
context reports and logs.

<a id="context-budget-ownership-map" />

## Context budgets

Each kind of injected context has its own limit:

| Keys                                                           | Limits                                                                       |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `agents.defaults.bootstrapMaxChars` / `bootstrapTotalMaxChars` | Workspace bootstrap files                                                    |
| `agents.defaults.startupContext.*`                             | Context for the first model run after a reset, including recent daily memory |
| `skills.limits.*`                                              | The skills list in the system prompt                                         |
| `agents.defaults.contextLimits.*`                              | Memory excerpts and other runtime context                                    |

Per-agent overrides:

- `agents.entries.*.skillsLimits.maxSkillsPromptChars`
- `agents.entries.*.contextInjection`
- `agents.entries.*.bootstrapMaxChars`
- `agents.entries.*.bootstrapTotalMaxChars`
- `agents.entries.*.contextLimits.*`

### `agents.defaults.startupContext`

Context added to the first model run after a reset, including recent daily
`memory/*.md` files. `/new` and `/reset` on their own do not call the model, so
they do not load it.

```json5
{
  agents: {
    defaults: {
      startupContext: {
        enabled: true,
        applyOn: ["new", "reset"],
        dailyMemoryDays: 2,
        maxFileBytes: 16384,
        maxFileChars: 1200,
        maxTotalChars: 2800,
      },
    },
  },
}
```

### `agents.defaults.contextLimits`

```json5
{
  agents: {
    defaults: {
      contextLimits: {
        memoryGetMaxChars: 12000,
      },
    },
  },
}
```

- `memoryGetMaxChars`: maximum characters in a `memory_get` excerpt. When a call
  omits `lines`, it reads up to 120 lines first.
- Tool results have an automatic cap: 16,000 characters below 100K tokens of
  model context, 32,000 from 100K, and 64,000 from 200K.

### `agents.entries.*.contextLimits`

Per-agent override. Omitted fields inherit from `agents.defaults.contextLimits`.

```json5
{
  agents: {
    defaults: {
      contextLimits: { memoryGetMaxChars: 12000 },
    },
    entries: {
      "tiny-local": {
        contextLimits: {
          memoryGetMaxChars: 6000,
        },
      },
    },
  },
}
```

### `skills.limits.maxSkillsPromptChars`

Maximum characters in the skills list in the system prompt. It does not limit
reading `SKILL.md` files.

```json5
{
  skills: { limits: { maxSkillsPromptChars: 18000 } },
}
```

### `agents.entries.*.skillsLimits.maxSkillsPromptChars`

Per-agent override for the skills list limit.

```json5
{
  agents: {
    entries: {
      "tiny-local": { skillsLimits: { maxSkillsPromptChars: 6000 } },
    },
  },
}
```

## `agents.defaults.imageMaxDimensionPx`

Maximum length in pixels of an image's longest side. Default: `1200`. Lower
values use fewer tokens. Higher values keep more detail.

```json5
{
  agents: { defaults: { imageMaxDimensionPx: 1200 } },
}
```

## `agents.defaults.imageQuality`

Detail level for images the image tool loads from paths, URLs, and media references.

| Value            | Behavior                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------ |
| `auto` (default) | Adapts to the model's limits and the number of images. Several images are compressed more. |
| `efficient`      | Smaller images, fewer tokens.                                                              |
| `balanced`       | A middle ground.                                                                           |
| `high`           | Keeps more detail for screenshots, diagrams, and documents.                                |

```json5
{
  agents: { defaults: { imageQuality: "auto" } },
}
```

## `agents.defaults.userTimezone`

Timezone for message timestamps, system events, and the date in the system
prompt. Defaults to the host timezone.

```json5
{
  agents: { defaults: { userTimezone: "America/Chicago" } },
}
```
