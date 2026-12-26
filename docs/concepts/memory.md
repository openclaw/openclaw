---
summary: "How OpenClaw remembers things across sessions"
title: "Memory overview"
read_when:
  - You want to understand how memory works
  - You want to know what memory files to write
---

OpenClaw remembers things by writing plain Markdown files in your agent's workspace (default `~/.openclaw/workspace`). The model remembers only what is saved to disk.

## How it works

| File                                                    | Holds                                                                     | When it loads                                                                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `USER.md` (optional)                                    | Your preferences, communication style, relationships, and active projects | Start of a session, with its own small budget                                                               |
| `MEMORY.md`                                             | Long-term facts and decisions                                             | Start of a session                                                                                          |
| `memory/YYYY-MM-DD.md` or `memory/YYYY-MM-DD-<slug>.md` | Daily notes, observations, and session summaries                          | Today's and yesterday's notes load on a bare `/new` or `/reset`. All notes are searchable with memory tools |

<Tip>
Ask your agent to remember a fact or correct one it already saved. It should
confirm only after writing the note.
</Tip>

## What goes where

- **`USER.md`**: write stable preferences as current instructions, without dates. When a preference changes, replace the old one. See [User model](/concepts/user-model).
- **`MEMORY.md`**: keep it short. Store lasting facts, standing decisions, and short summaries, not transcripts or daily logs.
- **`memory/YYYY-MM-DD.md`**: put details and raw context here. Ask the agent to move anything lasting into `MEMORY.md`. The default heartbeat does not do this for you.

If `MEMORY.md` is larger than the bootstrap file budget, the file stays complete on disk but the agent sees a shortened copy. Move details into `memory/*.md`, or raise the bootstrap limits. `/context list`, `/context detail`, and `openclaw doctor` show the full and loaded sizes.

Daily notes must be valid UTF-8. If OpenClaw cannot decode a file, it stops before changing it. Keep the original and convert a copy to UTF-8.

## Import from coding assistants

The Control UI can import local memory from Codex, Claude Code, and Hermes. Open **Settings** → **Import Memory**, choose the agent, review the files, and confirm. After onboarding, you can also open **Settings → Ask OpenClaw** and say `import memory`. This copies only new memory into the default agent.

Only Markdown memory is copied, not settings, credentials, or transcripts. The source files do not change.

| Source      | What is imported                                                                            | Destination in the workspace  |
| ----------- | ------------------------------------------------------------------------------------------- | ----------------------------- |
| Codex       | `MEMORY.md` and `memory_summary.md` from `~/.codex/memories` or `CODEX_HOME/memories`       | `memory/imports/codex/`       |
| Claude Code | Markdown files from `~/.claude/projects/*/memory`, plus your `autoMemoryDirectory` when set | `memory/imports/claude-code/` |
| Hermes      | `MEMORY.md` and `USER.md` from the Hermes home                                              | `memory/imports/hermes/`      |

The agent can search and read imported files, but they are not added to its `MEMORY.md`.

The preview marks conflicts. **Replace existing imports** overwrites those files after OpenClaw makes a verified backup.

## Action-sensitive memories

Some notes affect what the agent should do later. For those, save when it is safe to act on the note, not only the fact. This matters for approvals, temporary limits, handoffs, expiry dates, and instructions to avoid an action.

A useful note says what the agent should do or avoid, when that applies, what ends it, and who decided it. For example:

```md
The API migration is being designed in another session. Future turns should
not edit the API implementation from this thread; use findings here only as
design input until the migration plan lands.
```

Memory does not enforce policy. Use approval settings and sandboxing for hard limits, and [scheduled tasks](/automation/cron-jobs) for reminders, timed checks, and recurring work.

## PostgreSQL memory search

The built-in memory plugin can also index and search a PostgreSQL agent database on [supported versions](/gateway/postgresql#support-matrix). SQLite is the default. Scores and ordering can differ between the two.

Install these PostgreSQL extensions:

| Extension  | Needed for            |
| ---------- | --------------------- |
| `unaccent` | Full-text search      |
| `pg_trgm`  | The trigram tokenizer |
| `vector`   | Semantic search       |

To search by keyword only, without `vector`, set `memory.search.provider: "none"`. Semantic search without `vector` fails with `DATABASE_SEARCH_CAPABILITY_UNAVAILABLE`.

`openclaw memory reset` clears the index and keeps your memory files and sessions. Run `openclaw memory index` to rebuild it. For setup, permissions, and storage checks, see [Search on PostgreSQL](/gateway/postgresql#search-on-postgresql).

### Rebuild older session indexes before porting

Session-derived search text replaces NUL characters with spaces before computing
chunk hashes and embeddings. Canonical session transcripts are not changed.
Older SQLite indexes can still contain NUL-bearing chunks that PostgreSQL cannot
represent. With the updated version, rebuild each affected agent's index while
its database is still SQLite, then retry the database port:

```sh
openclaw memory index --force --agent main
```

Use the affected agent ID instead of `main`, and keep session indexing enabled
with the original sessions available. Wait for indexing to succeed before
retrying the port. Rebuilding uses the configured embedding provider and may
incur its normal costs. This is an explicit rebuild of derived session memory,
not automatic migration or repair of arbitrary database text; port validation
continues to reject unrepresentable values rather than silently changing them.

## Memory tools

| Tool            | What it does                                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory_search` | Finds relevant notes, even when the wording differs.                                                                                          |
| `memory_get`    | Reads a memory file, or a range of its lines, by relative `path`.                                                                             |
| `intent`        | Creates, lists, or cancels [standing intents](/concepts/standing-intents), which wait for an event. Time-based reminders use scheduled tasks. |

`memory_search` and `memory_get` are available only when `memory-core` is the selected memory plugin (`plugins.slots.memory`). Other memory plugins have their own tools. A healthy Gateway `memory.status` does not mean the agent has these two tools. See [Compatibility and host integration](/plugins/sdk-overview/memory-and-context#compatibility-and-host-integration).

- **Storage scope closed:** if `memory_search` reports this, run `openclaw plugins reload memory-core` or restart the Gateway, then try again.
- **Session results:** paths such as `sessions/...jsonl` are search references, not files that `memory_get` can read. Find the text with `sessions_search`, then open it with `sessions_history`.
- **Project notes missing from a reply:** automatic project recall stops after one second, and the Gateway logs `project memory recall skipped`. The agent can still use the memory tools.

## Memory search

With an embedding provider, `memory_search` combines search by meaning with keyword search. OpenAI embeddings are the default. Set `memory.search.provider` to use another provider or a local model. See [Memory search](/concepts/memory-search).

## Memory engines

<CardGroup cols={3}>
<Card title="Builtin (default)" icon="database" href="/concepts/memory-builtin">
SQLite-based. Works out of the box with keyword search, vector similarity, and
hybrid search. No extra dependencies.
</Card>
<Card title="Honcho" icon="brain" href="/concepts/memory-honcho">
AI-native cross-session memory with user modeling, semantic search, and
multi-agent awareness. Plugin install.
</Card>
<Card title="LanceDB" icon="layers" href="/plugins/memory-lancedb">
LanceDB-backed memory with OpenAI-compatible embeddings, auto-recall,
auto-capture, and local Ollama embedding support. Plugin install.
</Card>
</CardGroup>

## Knowledge wiki layer

The bundled `memory-wiki` plugin turns memory into a maintained knowledge base with structured claims, evidence, contradiction and freshness tracking, and dashboards. It adds the tools `wiki_status`, `wiki_search`, `wiki_get`, `wiki_apply`, and `wiki_lint`. It works beside your memory plugin and does not replace it. Browse it in the Control UI under Agents → Memory → **Memory wiki** ([details](/plugins/memory-wiki#browsing-the-wiki-in-the-control-ui)).

<CardGroup cols={1}>
<Card title="Memory Wiki" icon="book" href="/plugins/memory-wiki">
Compiles durable memory into a provenance-rich wiki vault with claims,
dashboards, bridge mode, and Obsidian-friendly workflows.
</Card>
</CardGroup>

## Automatic memory flush

Before [compaction](/concepts/compaction) summarizes your conversation, OpenClaw runs a silent turn that reminds the agent to save important context to memory. This is on by default. To turn it off, set `agents.defaults.compaction.memoryFlush.enabled: false`.

- The built-in plugin adds new text to the daily note. It never rewrites existing notes. Another memory plugin can save with its own tools.
- The built-in flush is skipped when the sandbox gives read-only or no workspace access. Skipping or failing the flush does not stop compaction.
- The flush uses the session's model and its fallbacks. To keep it local, use a local model and local fallbacks for the session.

To confirm that a fact was saved, check the notes. Plugin authors: see [Pre-compaction memory flush](/plugins/sdk-overview/memory-and-context#pre-compaction-memory-flush).

## Import past sessions

Use **Import memory → From past sessions** or [`openclaw memory session-backfill`](/cli/memory#memory-session-backfill) to preview and import trusted excerpts. Imported excerpts are searchable even with transcript search off. Memory plugins that do not index workspace files, including Knowledge, cannot find them.

## Existing Dreaming data

Dreaming is removed from builds that include the retirement change. Builds that
do not include that change still support it. Archived guides from releases that
included Dreaming:

- Dreaming: [stable](https://github.com/openclaw/openclaw/blob/v2026.12.15/docs/concepts/dreaming.md) or [beta](https://github.com/openclaw/openclaw/blob/v2026.12.18-beta.1/docs/concepts/dreaming.md).
- Configuration: [stable](https://github.com/openclaw/openclaw/blob/v2026.12.15/docs/reference/memory-config.md) or [beta](https://github.com/openclaw/openclaw/blob/v2026.12.18-beta.1/docs/reference/memory-config.md).
- Memory commands: [stable](https://github.com/openclaw/openclaw/blob/v2026.12.15/docs/cli/memory.md) or [beta](https://github.com/openclaw/openclaw/blob/v2026.12.18-beta.1/docs/cli/memory.md).
- File permissions: [stable](https://github.com/openclaw/openclaw/blob/v2026.12.15/docs/gateway/config-agents/workspace-and-bootstrap.md#agentsdefaultsworkspacefilemode) or [beta](https://github.com/openclaw/openclaw/blob/v2026.12.18-beta.1/docs/gateway/config-agents/workspace-and-bootstrap.md#agentsdefaultsworkspacefilemode).

When you upgrade to a build that includes the retirement change:

- Your `MEMORY.md` (with earlier promotions), daily notes, `DREAMS.md`, existing reports, and session transcripts stay in place. Reports are not searchable.
- OpenClaw removes the scheduled sweeps, recognized machine files under `memory/.dreams/`, and old Dreaming records in the database. It does not make a Dreaming archive.
- OpenClaw ignores the `dreaming` settings in Memory Core and LanceDB, and `bridge.indexDreamReports` in Memory Wiki. It removes the Memory Core and LanceDB settings when it can safely edit the file. Read-only and shared include files can keep them.
- `openclaw memory forget` still works on earlier session imports and reports.

## CLI

```bash
openclaw memory status          # Check index status and provider
openclaw memory search "query"  # Search from the command line
openclaw memory index --force   # Rebuild the index
```

## Further reading

- [Memory architecture](/concepts/memory-architecture): storage, indexing, and retrieval
- [Memory provenance and deletion](/concepts/memory-provenance): `memory forget`
- [Memory configuration reference](/reference/memory-config): all config keys
- [Active memory](/concepts/active-memory): sub-agent memory for interactive chats
- [User model](/concepts/user-model): lasting preferences and profile facts

## Related

- [`openclaw memory`](/cli/memory) — command reference for inspecting and editing memory
