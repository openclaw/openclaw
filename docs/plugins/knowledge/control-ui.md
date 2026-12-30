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

Apart from restoring an earlier version of a page, you cannot edit records here. **Ask**
starts a new session with the selected agent and sends your request with the record attached. The Scribes tab starts and controls scribes.
The page does not need the **Custom plugin UI** Labs setting.

## Knowledge page

Open **Knowledge** from the Control UI sidebar.

- **Recent** and **Browse** list records; **Search** runs keyword retrieval.
- **Browse** counts current pages, claims, and connections.
- **Scribes** lists, starts, and controls [scribes](/plugins/knowledge/scribes).
  For apps connected through MCP with OAuth, your agent's model checks descriptions
  of available read-only tools when you open this tab. If the app has no Scribe,
  Knowledge can suggest one without reading your records. You may need to start
  a chat first so the agent can see the app's tools. If the check fails, reload
  the page to try again.
  Under **Suggested**, choose **Set up…** to review what a connected app can share.
  To change how long the agent can spend checking each group of tools, set
  `"knowledge.scribe-assess"` in [`timeouts`](/gateway/configuration-reference#operation-timeouts)
  in milliseconds. The default is 180,000 ms (three minutes).
  **Start daily Scribe** reads the past seven days now and again at 7 AM each day.
  Open the subject page to check each saved claim and its supporting passage.
  If the app's access changes, open **Automations** and choose **More actions → Delete**
  for the old schedule. Return to **Scribes** to set it up again.
- Entity pages show a **Timeline** with one row per dated source, linked claims with
  evidence, connections, backlinks, and original files under **File details**.
- The clock button on a page, claim, or connection with more than one version opens its
  earlier versions. On an active page, **Restore** brings back the title and text of the
  version you are reading. Open **Changes** in the confirmation to see what will be removed
  and what will come back, and check for facts corrected since. The replaced version stays
  in the list. Aliases, fields, sources, and linked claims stay as they are now. Restoring
  needs `operator.write`.
- **Activity & issues** shows validation findings and local Git checkpoint state.
- The agent selector chooses whose store to view.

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

## Page addresses

The page stores its navigation in Control UI `p.*` query parameters:

- `p.agent` selects the agent and `p.vault` the store. Neither grants access. If the
  agent now uses a different store, the page says so instead of opening the record.
- `p.record` is the stable record ID, so renames do not change the address.
- `p.scribe` (with `p.view=scribes`) opens one scribe's detail.
- `p.view`, `p.section`, `p.kind`, `p.type`, `p.q`, `p.filter`, `p.history`,
  `p.origin`, `p.offset`, `p.upper`, `p.before`, and `p.back` keep the view,
  search, filters, settings section, and pagination. Invalid values reset to
  defaults.

## Links in chat

Agents cite saved records with inline Markdown links to the Knowledge page. For
a Control UI served at the origin root:

```text
[Title](/plugin?plugin=knowledge&id=overview&p.agent=AGENT&p.vault=VAULT&p.record=RECORD)
```

Values are URL-encoded. If the agent does not know the Control UI base path, it writes the
title and record ID instead of a link.

## Session activity panel

The **Knowledge** chat side panel lists records the agent found, read, or changed
in the current session. Filter by All, Reads, or Writes, and select a card for a
preview. **Open full page** opens the record on the Knowledge page.

- Writes are always recorded. Reads and searches can be missing, and your own browsing,
  evidence downloads, and revision-history reads are not recorded. This is not a security
  audit log.
- Events are kept in the store's `state.sqlite` and are not pruned.
- The panel covers private-store activity in this session only; a session reset starts a
  new list. Withdrawn, removed, and hidden records are not shown.
- A preview shows the current content, not the revision at the time.
