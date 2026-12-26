---
summary: "Which workspace bootstrap files reach a Codex turn, and how they are carried"
read_when:
  - You need to know how AGENTS.md reaches Codex
  - You are debugging persona or memory context in Codex turns
  - You are hitting prepared-context size limits
title: "Codex workspace bootstrap files"
sidebarTitle: "Workspace bootstrap files"
---

How `AGENTS.md`, persona, skills, and memory files reach a Codex turn. Part of the [Codex harness](/plugins/codex-harness) guide.

## Workspace bootstrap files

OpenClaw replaces Codex's default model prompt with its own instructions. If your Codex configuration sets `model_instructions_file` or `instructions`, that stays the base prompt, and OpenClaw's instructions are added after it. A plugin's `systemPrompt` replaces OpenClaw's part; see [Changing the system prompt](/plugins/codex-harness/hooks#changing-the-system-prompt).

| File or content                                     | How it reaches Codex                                                                                                                                 | Codex subagents see it |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| `AGENTS.md`, with local tool notes in `## Tools`    | Codex loads it. On [restricted turns](/plugins/codex-harness/restricted-turns), OpenClaw sends a copy                                                | Yes                    |
| `AGENTS.md` from `sharedAgentsDir`                  | Thread instructions, because Codex loads only its own workspace file                                                                                 | Can inherit            |
| `SOUL.md`, `IDENTITY.md`, workspace-root `USER.md`  | Thread instructions                                                                                                                                  | Can inherit            |
| Skills list and memory plugin guidance              | Thread instructions. Lightweight cron turns omit skills                                                                                              | Can inherit            |
| `users/<profile-id>/USER.md` for the current person | Added to each request on [managed connections](#managed-connections)                                                                                 | No                     |
| Cron policy, plugin context, conversation context   | Added to each request on managed connections                                                                                                         | No                     |
| `MEMORY.md`                                         | With memory tools: a pointer, and Codex uses `memory_search` or `memory_get`. Without them, or in another workspace: a size-limited copy in the turn | From history only      |
| `BOOTSTRAP.md`                                      | A size-limited copy in the turn                                                                                                                      | From history only      |

Copies in the turn are sent when a thread starts, resumes after a restart, or compacts, and when the content changes. Lightweight, message-only, and tool-disabled internal turns don't get `AGENTS.md`.

### When edits take effect

Edits apply on the next turn. OpenClaw reloads an idle thread with the new instructions and keeps its history. While a background command or subagent uses the thread, and in incognito conversations, OpenClaw adds the new text as a message instead.

- Older persona text and instructions stay in the history.
- A new subagent without inherited history can get the older text.
- Incognito conversations can't accept other policy changes. Start a new one.

### Managed connections

A managed connection is a Codex process that OpenClaw starts over stdio, including the desktop binary for Computer Use, with an OpenAI API key or ChatGPT account on the standard OpenAI endpoints. It uses the Gateway's proxy and TLS settings, and it also works with `remote-exec`.

These connections are not managed: custom commands, desktop proxy attachments, external Unix or WebSocket app-servers, non-OpenAI providers, custom endpoints, unsupported account types, locked upstream configuration, and profiles with `features.respect_system_proxy`. On them, OpenClaw leaves out the personal `users/<profile-id>/USER.md` file and logs a warning.

Added context over 256 KiB, or a request over 32 MiB, is rejected, not shortened. Reduce the bootstrap or skills budgets, or attach less.

<a id="skill-catalogs-without-a-managed-relay" />
<a id="skills-persona-and-memory-without-a-managed-relay" />

### Skills, persona, and memory on the thread

Skills, shared persona files, and memory guidance are part of the thread's instructions on every connection. They stay in the cached prompt and survive compaction. When you remove a file, OpenClaw tells Codex that it no longer applies.
