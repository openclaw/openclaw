---
summary: "The Knowledge page and chat panel in the Control UI: views, settings, page addresses, links in chat, and session activity"
read_when:
  - You are browsing a Knowledge vault in the Control UI
  - You want to link to a Knowledge record from chat or another page
  - You want to see which Knowledge records an agent used in a session
title: "Knowledge Control UI"
sidebarTitle: "Control UI"
---

The Knowledge page and chat panel. Part of the
[Knowledge plugin](/plugins/knowledge) guide.

The Knowledge UI is a read-only inspector of vault records, even when agent
writes are enabled. The Scribes tab is the exception: it starts and controls
scribe sessions and their automations, never vault records directly.
**Ask** starts a new session with the selected agent and sends your request as its
first message, with the record ID, revision, and hash attached. The Knowledge
page does not need the **Custom plugin UI** Labs setting.

## Knowledge page

Open **Knowledge** from the Control UI sidebar.

- **Recent** and **Browse** list records; **Search** runs keyword retrieval.
- **Browse** shows the count for the selected view: **Pages**, **Claims**, or
  **Connections**. In **Pages**, it matches **Everything**. It opens **Pages** when
  pages exist, or **Claims** when claims are saved without pages. Choosing a view
  keeps that choice when you reload or return to Browse.
- **Scribes** lists, starts, and controls [scribes](/plugins/knowledge/scribes).
- Entity pages show a **Timeline** derived from records (one row per dated
  source, with that source's note about the entity and its claim count), linked
  claims with evidence, typed connections, references and backlinks, retained
  originals under **File details**, and revision history.
- **Activity & issues** shows validation findings and local Git checkpoint state.
- An agent selector chooses whose effective store to view. It changes only what
  you see; it does not change membership or create a store.

**Original file** downloads a retained source. Without a browser save picker,
check browser downloads to confirm it was saved.

**Settings** has four sections:

| Section          | Shows                                                                                                                                              |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Stores & sharing | Agents, their stores, membership changes, and session access; see [Stores](/plugins/knowledge/stores-and-access#manage-stores-from-the-control-ui) |
| Vocabulary       | The effective ontology: page and relationship types, fields, counts, and examples                                                                  |
| Vault status     | Store identity and status for the selected agent                                                                                                   |
| Maintenance      | Schedule, next and last run, and per-store results                                                                                                 |

Operator access needs `operator.read` (or higher) and `operatorRead: true`. A
named operator role limits browsing to its agents, and a Gateway shared by
several people requires `operator.admin`.
Store membership changes need `operator.admin`. The page shows only private
partitions; Knowledge kept for individual sessions isn’t browsable.

Views refresh on change events, on reconnect, and every 30 seconds while
visible.

## Page addresses

The page stores its navigation in Control UI `p.*` query parameters:

- `p.agent` selects an authorized viewing context and `p.vault` pins the observed
  store identity. Neither grants access. If the agent now uses a different store,
  the page explains the mismatch instead of opening a record there.
- `p.record` is the stable record ID, so renames do not change the address.
- `p.scribe` (with `p.view=scribes`) opens one scribe's detail.
- `p.view`, `p.section`, `p.kind`, `p.type`, `p.q`, `p.filter`, `p.history`,
  `p.origin`, `p.offset`, `p.upper`, `p.before`, and `p.back` keep the view,
  search, filters, settings section, and pagination. Invalid values reset to
  defaults.

Refresh and browser back/forward restore the addressed view.

## Links in chat

Agents cite saved records with inline Markdown links to the Knowledge page. For
a Control UI served at the origin root:

```text
[Title](/plugin?plugin=knowledge&id=overview&p.agent=AGENT&p.vault=VAULT&p.record=RECORD)
```

Values are URL-encoded: `agent` and `vault` from the current scoped status, and
the record ID from a read or save. A known Control UI base path is preserved;
otherwise agents fall back to a readable title with the record ID. Saved page
bodies keep using portable wikilinks.

## Session activity panel

The **Knowledge** chat side panel lists records the agent found, read, or changed
in the current session. Open it from the host's side-panel controls. Each
card shows the title, action, and time. Filter All, Reads, or Writes, switch the
order, load earlier entries, and select a card for a read-only preview. **Back
to activity** returns to the event you selected. **Open full page** opens the
displayed record on the Knowledge page.

- Writes are always recorded. Reads, lookups, searches, lists, and connection
  queries are recorded on a best-effort basis; searches and lists show as Found
  or Listed.
- Provenance comes from host tool context (agent, session, tool call); tool
  inputs cannot set it.
- Operator inspection, provider projections, evidence downloads, and
  revision-history reads are not
  recorded. This is not a security audit log.
- Events live in the store's `state.sqlite` and cannot be rebuilt from Markdown
  or Git. They are not pruned.
- The panel shows private-store activity for this session only; a session reset
  starts a new list. Withdrawn, removed, and dependency-hidden records are not
  shown. A preview shows current content, not the revision at the time.

The panel refreshes every 10 seconds while visible and on the newest entries.
