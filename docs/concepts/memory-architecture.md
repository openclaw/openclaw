---
summary: "How OpenClaw memory works end to end: what is stored where, when it is recalled, and what is trusted"
title: "Memory architecture"
sidebarTitle: "Memory architecture"
read_when:
  - You want the complete picture of how OpenClaw memory works end to end
  - You want to understand why memory behaves differently for trusted and untrusted content
  - You are deciding which memory surface a new feature or plugin should write to
---

This page describes Memory Core, the default memory plugin. It keeps memory in plain
files in the agent workspace and indexes them for search. Other memory plugins can work
differently.

For tasks, start with [Memory overview](/concepts/memory),
[Active memory](/concepts/active-memory), [User model](/concepts/user-model), or
[Standing intents](/concepts/standing-intents).

<a id="design-principles" />

- You can read and edit memory files with any text editor.
- If memory is slow or fails, the agent still replies, but may recall less.

## The tier model

| Tier         | Where                                                                                 | Written by                                             | When the agent sees it                                |
| ------------ | ------------------------------------------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------- |
| Instructions | `AGENTS.md` and other instruction files                                               | You                                                    | At session start                                      |
| Curated core | `MEMORY.md`, `USER.md`                                                                | Anyone who can edit the workspace, including the agent | At the start of eligible sessions, within size limits |
| Episodic     | `memory/YYYY-MM-DD.md` daily notes, session transcripts                               | The agent while it works                               | When it searches                                      |
| Prospective  | [Standing intents](/concepts/standing-intents) and [cron jobs](/automation/cron-jobs) | The `intent` tool, scheduled tasks                     | When a trigger or schedule fires                      |

Keep `MEMORY.md` and `USER.md` small, because they use space in every eligible session.
Put details in daily notes. Search never copies results into the curated files.

An agent can also recall its other private conversations. See
[Remember across conversations](/concepts/active-memory/enabling#remember-across-conversations).

<a id="the-write-path" />

The agent writes daily notes and `MEMORY.md` during work, or in the
[automatic memory flush](/concepts/memory#automatic-memory-flush) before compaction.

## Provenance: every memory knows where it came from

OpenClaw records where each indexed memory came from:

| Origin      | Meaning                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------- |
| `owner`     | You typed it in a trusted channel                                                              |
| `agent`     | The agent derived it from your content                                                         |
| `untrusted` | It came from web pages, tool output, or other people in a group chat, or its source is unknown |
| `system`    | Runtime instructions such as heartbeat and cron prompts                                        |

Text in a memory cannot change its origin. A note that claims to be from you does not
become `owner` content.

To remove memories that came from certain sessions, use `openclaw memory forget`. See
[Memory provenance and deletion](/concepts/memory-provenance).

## Trust boundaries and limits

<a id="the-security-model" />

<Warning>
Anyone who can edit the workspace can change what the agent remembers, and `MEMORY.md` and
`USER.md` are not checked for planted instructions. Limit who can write there. If you
upgraded from a version with memory quarantine, see
[Upgrading from memory quarantine](/concepts/memory-provenance#upgrading-from-memory-quarantine).
</Warning>

When a tool returns content from the network, everything the agent writes in the rest of
that turn counts as `untrusted`, even if you started the turn. Reading a local file does
not cause this. Your next message starts fresh, but a message that steers a running turn
does not.

## Recall: two lanes

### Lane 1: always on, zero model calls

These add no model calls:

- **Session start.** Eligible sessions load `MEMORY.md` and `USER.md`.
- **Search.** `memory_search` ranks results by relevance, age (a memory loses half its
  weight in 30 days), and importance.
- **Triggers.** A memory can list phrases that bring it up. When your message matches
  strongly, the memory is added as hidden context, at most three per turn.

Only `MEMORY.md` and `USER.md` entries can be added by triggers. Daily notes and
transcripts never are, so unchecked content does not enter ordinary turns.

Set triggers and importance in comments at the end of an entry:

```markdown
- Keep the gateway on loopback. <!-- trigger: gateway setup, network safety --> <!-- importance: 9 -->
```

- Separate trigger phrases with commas or semicolons.
- Trigger words match whole words. Chinese, Japanese, and Korean words match anywhere.
  One-character words are ignored.
- Importance is a whole number from 1 to 10. Entries without it rank as neutral. Entries
  without a trigger are found only by search.

### Lane 2: escalation

[Active memory](/concepts/active-memory) runs a deeper search before the reply. By default
it runs only when your message asks about the past and lane 1 found no strong match. Set
`mode: "always"` to run it on every eligible turn, or `mode: "off"` to turn it off.

## Project-scoped memory

When the agent works in a Git repository, the memories it writes are tagged with that
project:

```markdown
- Use the release helper for package validation. <!-- project: github.com/openclaw/openclaw -->
```

The tag comes from the `origin` remote, so clones and worktrees of one repository share it.
Forks have their own tag. A repository without an `origin` uses its folder path.

- Search ranks memories from the current project higher and from other projects lower.
  Untagged memories are neutral.
- Triggers add a tagged memory only while you work in its project.
- A session remembers up to four recent projects. A new session starts with none, and
  sub-agents have their own.
- `USER.md` and standing intents apply to every project.

## The user model

`USER.md` holds stable preferences and facts about you. Write each entry as an instruction
that starts with "Always", "Never", or "Prefer". When a preference changes, replace the old
entry; two conflicting entries can make the agent follow the old one. See
[User model](/concepts/user-model).

## Standing intents: prospective memory

- "Remind me Friday" becomes a [cron job](/automation/cron-jobs).
- "When the release comes up, mention the changelog" becomes a standing intent. It is added
  as hidden context when a message matches.

By default, an intent fires at most 3 times, at least 24 hours apart, and expires after 90
days. At most 3 are added per turn. See [Standing intents](/concepts/standing-intents).

## Configuration map

| To change                      | Set                                                             | Reference                                                     |
| ------------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------- |
| Which sessions are left out    | `plugins.entries.memory-core.config.memoryPolicy`               | [Provenance and deletion](/concepts/memory-provenance)        |
| Search providers and ranking   | `memory.search`                                                 | [Memory config](/reference/memory-config)                     |
| When active memory runs        | `plugins.entries.active-memory`                                 | [Active memory](/concepts/active-memory)                      |
| Recall across conversations    | `agents.entries.<id>.memory.search.rememberAcrossConversations` | [Active memory](/concepts/active-memory/enabling)             |
| Memory flush before compaction | `agents.defaults.compaction.memoryFlush`                        | [Compaction](/concepts/compaction#memory-flush)               |
| The memory plugin              | `plugins.slots.memory`                                          | [Builtin](/concepts/memory-builtin), [Plugins](/tools/plugin) |

## Related

- [Memory overview](/concepts/memory)
- [Memory provenance and deletion](/concepts/memory-provenance)
- [Active memory](/concepts/active-memory)
- [User model](/concepts/user-model)
- [Standing intents](/concepts/standing-intents)
- [Memory search](/concepts/memory-search)
- [Memory configuration reference](/reference/memory-config)
