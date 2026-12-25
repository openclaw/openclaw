---
summary: "Knowledge: an evidence-backed Markdown vault, memory provider, Scribes, and Control UI explorer for OpenClaw agents"
read_when:
  - You want agents to remember decisions, preferences, people, and projects with retained source evidence
  - You are choosing between memory-core, memory-wiki, and Knowledge
  - You are enabling or configuring the bundled knowledge plugin
  - You are sharing one knowledge store between several agents
title: "Knowledge"
---

Knowledge is a bundled memory provider that gives your agents a linked,
evidence-backed Markdown vault for people, organizations, projects, decisions,
commitments, and source documents. Every saved claim and relationship keeps its
supporting source, and you can browse everything in the Control UI.

Knowledge ships with OpenClaw and stays off until you select it as the memory
provider. Switching does not need a Gateway restart and leaves your existing
`memory-core` files untouched.

## What Knowledge does

- **Records with evidence:** pages (people, companies, projects, concepts, sources),
  claims (facts, preferences, decisions, commitments, events, beliefs), and typed
  relationships, stored as Markdown files. Claims and relationships must cite a source.
- **Automatic recall:** agents see a short index of active pages and recent claims. You
  can approve summaries for automatic recall, and add an optional
  [recall gate](/plugins/knowledge/memory-provider#recall-gate). The gate sends the user
  message and page excerpts or labels to the Decision provider you choose.
- **Scribes:** [Scribes](/plugins/knowledge/scribes) learn from conversations, Granola
  meetings, or Slack channels, and import `memory-core` notes. When an administrator
  connects to the Control UI, Knowledge schedules weekly consolidation for the default
  agent.
- **History:** you can correct, supersede, withdraw, or merge records without erasing
  the originals. Knowledge also commits changes to a local Git repository when `git` is
  installed.

Knowledge does not use embeddings. It searches by keyword, exact identity, and date.

<a id="turn-it-on-in-one-minute" />

## Enable Knowledge

If you use Memory Core, open **Settings → Memory → Overview** and select
**Switch to Knowledge**. This changes memory search for all agents and
leaves your other memory settings alone. Knowledge doesn't support automatic
recall from past private chats through **Remember across conversations**.

The guided switch keeps Memory Core on if changes require a restart or its memory
includes non-text files. It imports notes from the same folders as Memory Core,
including configured extra paths, even when memory search is off.
File exclusions still apply. Profile instructions in `USER.md` still load separately at the start of a session.

Knowledge starts searching immediately. [Learn from Memory](/plugins/knowledge/scribes)
copies each agent’s notes in the background using that agent’s default model.
You can close the page. If OpenClaw restarts, the import resumes and skips
unchanged notes it already copied.

Each agent reads its own `MEMORY.md` and notes from its memory folders, including
daily and reset notes. OpenClaw copies saved LanceDB memories directly. Agents
that share a Knowledge store can see memories copied into it.

After notes and saved memories, the import learns from past conversations enabled
for Memory search or **Remember across conversations**. Private-only recall imports only private
conversations, never group chats or channels. Each agent’s model reviews the
selected sources and saves what it learns in Knowledge. The import uses the
chat-history Scribe’s saved positions for current conversations instead of
learning the same earlier messages again. It still reviews newer messages, unread
chats and messages whose time is unknown. Older retained conversation windows and
archives are reviewed in full because their coverage is unknown; this can repeat
facts already learned. Disabled history and excluded or forgotten content are
skipped, including after a restart, except for an interrupted save described below.
The import finishes only after each remaining selected note and conversation is
imported or reviewed with nothing to save.

Check each agent’s progress in **Settings → Memory → Overview** or **Knowledge**.
If one chat cannot be imported, the other chats and agents continue. Knowledge
stays on and may have only some of your memories. Your original files stay in place.
Choose **Retry** to finish the failed imports. A deleted chat no longer holds up
the import; anything already copied stays in Knowledge. Choose **Switch back to
Memory Core** to search the originals again without removing the copied facts.

If a history save was interrupted, excluding its source or turning history off
before it resumes can block Knowledge reads and writes. Re-enable that source or
history and choose **Retry** to finish the pending save; this does not cancel it.
Recovery after permanently forgetting the source has not been verified.

To switch without importing, select Knowledge for the memory slot in your configuration:

```json5
{
  plugins: {
    slots: {
      memory: "knowledge",
    },
  },
}
```

You do not need a `plugins.entries.knowledge` entry or a `plugins.allow` entry.
Knowledge stays off if plugins are globally disabled, if `knowledge` is in
`plugins.deny`, or if `plugins.entries.knowledge.enabled` is `false`.

To import your old notes later, open **Knowledge → Scribes** and run **Learn from
Memory** once.

To check that Knowledge is running:

```bash
openclaw plugins inspect knowledge --runtime --json
openclaw gateway call plugins.sessionAction --params '{"pluginId":"knowledge","actionId":"status","payload":{}}' --json
```

Then open **Knowledge** in the Control UI sidebar.

## Everyday workflows

- **Save something:** tell your agent _"Remember that we chose Postgres over SQLite for
  the billing service"_. Agents also save decisions, commitments, and preferences on
  their own.
- **Keep the vault current:** open **Knowledge → Scribes** and turn on
  [the scribes you want](/plugins/knowledge/scribes).
- **Browse:** search, open entity pages and **Timelines**, and download original files on
  the [Knowledge page](/plugins/knowledge/control-ui). Click **Ask** on a record to start
  a chat about it.
- **Fix a record:** ask the agent to
  [correct, supersede, withdraw, or merge](/plugins/knowledge/corrections) it.
- **Share a vault:** list several agents under one [named store](#stores-and-agent-membership).

## How it relates to other memory plugins

Only one plugin can own `plugins.slots.memory`, so selecting Knowledge replaces
`memory-core` or another memory plugin.

| Plugin                                      | Role                                                                                                                                             |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `memory-core` (default)                     | `MEMORY.md` and daily notes, semantic and hybrid search, `memory_search`/`memory_get`.                                                           |
| [`memory-wiki`](/plugins/memory-wiki)       | Companion plugin. Compiles a wiki beside the active memory plugin; does not own the slot.                                                        |
| [`memory-lancedb`](/plugins/memory-lancedb) | External memory provider with LanceDB vector search and auto-capture.                                                                            |
| `knowledge`                                 | Memory provider with typed records, mandatory evidence on claims, keyword retrieval, journaled writes, local Git history, and a native explorer. |

Switching back to another provider leaves the vault intact.

## Configuration

All settings live under `plugins.entries.knowledge.config`. Every key is
optional.

```json5
{
  plugins: {
    slots: {
      memory: "knowledge",
    },
    entries: {
      knowledge: {
        config: {
          operatorRead: true,
          writesEnabled: true,
          stores: {
            personal: { label: "Personal", agents: ["main", "research"] },
          },
          maintenance: {
            enabled: true,
            schedule: "30 3 * * *",
            timezone: "America/Los_Angeles",
          },
        },
      },
    },
  },
}
```

| Key                         | Type     | Default           | Meaning                                                                                                                                      |
| --------------------------- | -------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `operatorRead`              | boolean  | `true`            | Let authenticated operators with `operator.read` (or higher) inspect stores in the Control UI and operator RPC.                              |
| `writesEnabled`             | boolean  | `true`            | Allow agent writes. When `false`, write tools reject, the memory prompt omits save guidance, and no flush plan is offered.                   |
| `stores`                    | object   | `{}`              | Named shared stores. Keys match `^[a-z][a-z0-9-]{0,47}$`. Agents not listed use their own isolated store.                                    |
| `stores.<name>.label`       | string   | the store key     | Display name in the Control UI (1–80 characters). Not a path or identity.                                                                    |
| `stores.<name>.agents`      | string[] | required          | Agent IDs that use this store (at most 100). An empty list keeps the store without members.                                                  |
| `pageBudgets.hubPercentile` | number   | `90`              | Link-degree percentile at which a page is a hub and gets the smaller body budget. See [Page budgets](/plugins/knowledge/tools#page-budgets). |
| `maintenance.enabled`       | boolean  | `true`            | Run the scheduled maintenance pass.                                                                                                          |
| `maintenance.schedule`      | string   | `"30 3 * * *"`    | Five-field cron expression for the pass.                                                                                                     |
| `maintenance.timezone`      | string   | Gateway host zone | IANA time zone for the schedule.                                                                                                             |
| `recallGate`                | object   | absent            | Optional decision-model recall gate. Off when absent. See [Recall gate](/plugins/knowledge/memory-provider#recall-gate).                     |

`operatorRead` and `writesEnabled` apply to every store. Changes to `stores` take effect
without a reload.

## Stores and agent membership

By default each agent gets its own isolated store. A named entry under `stores` lets
several agents share one store and records which agent wrote each change.

- An agent can belong to only one named store. An agent listed twice cannot use
  Knowledge until you remove the duplicate.
- A store is created when an agent first uses it.
- Removing a named store from configuration does not delete its data.

Direct chats with the owner use the store's private area. Group and other conversations
see only their own area unless an owner grants them read, or read and save, access to the
private one. Manage membership and access in **Settings → Stores & sharing** on the
Knowledge page (requires `operator.admin`).

See [Stores and access](/plugins/knowledge/stores-and-access).

## Where Knowledge keeps data

Knowledge keeps all state under the Gateway state directory
(`~/.openclaw` by default, or `$OPENCLAW_STATE_DIR`):

```text
<state dir>/knowledge/
  registry.sqlite       # store identities, agent bindings, maintenance schedule
  registry.id           # registry marker
  stores/<vaultId>/
    state.sqlite        # history, search index, scribe progress
    vault/              # Markdown records, retained evidence, local .git
```

Back up the registry, each store's `state.sqlite`, and its `vault/` directory together. A
copy of only the Markdown files or the Git repository is not a complete backup. On
Windows, a power failure can lose a save that was already confirmed.

## Writes and authority

- Agents save records immediately. There is no approval step.
- In the Control UI, **Restore** brings back an
  [earlier version of a page](/plugins/knowledge/control-ui). **Ask** sends any other change
  request to the agent in a new chat.
- Page bodies have a [size budget](/plugins/knowledge/tools#page-budgets). A write that
  exceeds it saves nothing and explains how to split the page. Claims are not limited.

## Tools

Selecting Knowledge enables 32 tools, limited to the calling agent's store.

| Area                  | Tools                                                                                                                                                                            |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status and vocabulary | `knowledge_status`, `knowledge_ontology`                                                                                                                                         |
| Find and read         | `knowledge_lookup`, `knowledge_grep`, `knowledge_records`, `knowledge_record`, `knowledge_connections`, `knowledge_evidence_read`                                                |
| Dates                 | `knowledge_timeline`                                                                                                                                                             |
| Remember and author   | `knowledge_remember`, `knowledge_save_page`, `knowledge_edit_body`, `knowledge_extract_section`, `knowledge_create_claim`, `knowledge_create_relationship`, `knowledge_annotate` |
| Evidence files        | `knowledge_attach_file`, `knowledge_attach`, `knowledge_attachment`, `knowledge_reconcile_evidence`                                                                              |
| Ingestion             | `knowledge_publish_batch`, `knowledge_verify`, `knowledge_source_check`                                                                                                          |
| Lifecycle             | `knowledge_correct`, `knowledge_withdraw`, `knowledge_supersede`, `knowledge_merge`, `knowledge_relink`                                                                          |
| Automatic recall      | `knowledge_recall`                                                                                                                                                               |
| History and recovery  | `knowledge_history`, `knowledge_mutation`, `knowledge_resume`                                                                                                                    |

[Scribes](/plugins/knowledge/scribes) also use `knowledge_plan_conversations`, `knowledge_finish_conversation`, `knowledge_memory_import_progress`, and `knowledge_scribe_checkpoint`. See [Tools](/plugins/knowledge/tools) for inputs and limits.

## Bundled skills

Knowledge ships nine skills that guide agents through these tools.

| Skill                           | Use                                                                                                 |
| ------------------------------- | --------------------------------------------------------------------------------------------------- |
| `knowledge-automation`          | Create and verify scheduled ingestion through the host scheduler with a retained authorized worker. |
| `knowledge-capture`             | Save decisions, preferences, facts, and short notes with attribution and readback.                  |
| `knowledge-claim-consolidation` | Consolidate claims (unlinked, on one page, or about one subject) and review pages for currency.     |
| `knowledge-correct`             | Correct or withdraw exact records and inspect affected knowledge.                                   |
| `knowledge-entities`            | Resolve and enrich people, companies, projects, and concepts with sourced profiles.                 |
| `knowledge-ingest`              | Ingest documents, articles, and conversations; learn lessons from sets of sources (`/learn`).       |
| `knowledge-meeting-ingest`      | Ingest meeting transcripts with attendee enrichment, decisions, commitments, and chronology checks. |
| `knowledge-recall`              | Answer from saved knowledge with inspectable citations. Read-only.                                  |
| `knowledge-source-ingest`       | Incrementally ingest enumerable sources with snapshot manifests and diffing.                        |

See [Ingestion workflows](/plugins/knowledge/ingestion).

## Scheduled maintenance

A daily pass (03:30 Gateway host time by default) links claims that
`knowledge_remember` saved without a subject to the one entity page they name.
It never calls a model or creates pages. It runs only while `writesEnabled` is
`true`, and it is not listed under OpenClaw automations.

See [Maintenance](/plugins/knowledge/maintenance).

## Lean resource policy

With the Gateway's `lean` resource profile, Knowledge starts on first use instead of at
Gateway startup. Scheduled maintenance does not run until then. On first use, it catches
up a missed pass.

## Capabilities and limits

Knowledge does not include:

- embeddings or semantic search
- text extraction, OCR, or transcription; original files are kept and downloadable
- connectors or a sync service; use the `knowledge-automation` skill with OpenClaw
  automations
- Git remotes, push, or sync
- a backup and restore command

Knowledge does not replace workspace bootstrap files, standing intents,
`memory-core` tools and CLI, or the file-oriented Memory UI.

## Moving from a linked or path install

Earlier releases shipped Knowledge as a separate package installed with
`openclaw plugins install` or loaded from a checkout. That copy can still take
precedence over the bundled one:

- A path in `plugins.load.paths` always wins over a bundled plugin.
  `openclaw plugins install --link` adds such a path and also creates an install
  record.
- A tracked global install from `openclaw plugins install` wins over a packaged
  bundled copy. A bundled copy compiled inside a source checkout wins over a
  tracked install.

If Knowledge is only listed in `plugins.load.paths` with no install record,
remove that path. The slot and `plugins.entries.knowledge` settings stay as they
are.

If Knowledge has an install record, uninstalling it also clears its settings.
`openclaw plugins uninstall` removes `plugins.entries.knowledge.config`, resets
`plugins.slots.memory` to `memory-core`, and leaves an
`plugins.entries.knowledge.enabled: false` marker that also blocks the bundled
copy. Restore those settings afterwards:

1. Copy your `plugins.entries.knowledge.config` (including `stores`) somewhere
   safe.
2. Preview and run the uninstall. It also removes a linked install's
   `plugins.load.paths` entry, but does not delete the linked checkout.

   ```bash
   openclaw plugins uninstall knowledge --dry-run
   openclaw plugins uninstall knowledge
   ```

3. Re-enable the plugin to replace the marker, then set
   `plugins.slots.memory` back to `"knowledge"` and restore
   `plugins.entries.knowledge.config`.

   ```bash
   openclaw plugins enable knowledge
   ```

4. Confirm that the bundled copy is loaded:

   ```bash
   openclaw plugins inspect knowledge --runtime --json
   ```

Switching copies does not move or reset your vault. Restore `stores` before agents use
Knowledge again; until then, agents from a named store use their own isolated store. The
named store's data is kept. See
[Discovery precedence](/plugins/manifest/package-json#discovery-precedence-duplicate-plugin-ids)
and [Uninstall](/cli/plugins/uninstall-and-update#uninstall).

## Related

- [Stores and access](/plugins/knowledge/stores-and-access)
- [Memory provider](/plugins/knowledge/memory-provider)
- [Tools](/plugins/knowledge/tools)
- [Records and ontology](/plugins/knowledge/records-and-ontology)
- [Retrieval and dates](/plugins/knowledge/retrieval)
- [Evidence files](/plugins/knowledge/evidence)
- [Ingestion workflows](/plugins/knowledge/ingestion)
- [Corrections and merges](/plugins/knowledge/corrections)
- [Local history](/plugins/knowledge/local-history)
- [Maintenance](/plugins/knowledge/maintenance)
- [Scribes](/plugins/knowledge/scribes)
- [Control UI](/plugins/knowledge/control-ui)
- [Memory overview](/concepts/memory)
