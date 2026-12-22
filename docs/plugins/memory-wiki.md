---
summary: "memory-wiki: compiled knowledge vault with provenance, claims, dashboards, and bridge mode"
read_when:
  - You want persistent knowledge beyond plain MEMORY.md notes
  - You are configuring the bundled memory-wiki plugin
  - You need separate wiki vaults for agents in one Gateway
  - You want to understand wiki_search, wiki_get, or bridge mode
title: "Memory wiki"
---

`memory-wiki` is a bundled plugin that compiles durable knowledge into a wiki:
pages with structured claims, evidence, provenance, and dashboards. It sits beside
the active memory plugin (`memory-core`, Honcho, and others), which keeps owning
recall and indexing.

```bash
openclaw plugins enable memory-wiki
```

Enablement applies to a running Gateway automatically. See [Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

- `memory_search` for one broad recall pass across the configured corpora
- `wiki_search` / `wiki_get` for wiki-specific ranking, provenance, or page-level belief structure
- `memory_search corpus=all` to span both, when the active memory plugin supports corpus selection

## Vault modes

`vaultMode` chooses where wiki inputs come from:

| Mode                 | Inputs                                                                                                                                                                                 |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `isolated` (default) | Its own vault and sources, with no dependency on the active memory plugin.                                                                                                             |
| `bridge`             | Public artifacts and event logs exported by the active memory plugin.                                                                                                                  |
| `unsafe-local`       | Explicit local private paths on the same machine. Experimental and non-portable; use it only when you understand the trust boundary and need filesystem access that bridge mode lacks. |

`vault.scope` separately chooses whether all agents use one vault (`global`, the default) or
each agent gets its own (`agent`). Agent scope works with `isolated` and `bridge`;
configuration validation rejects it with `unsafe-local`. See [Per-agent vaults](#per-agent-vaults).

Bridge mode can index exported memory artifacts (`indexMemoryRoot`), daily notes
(`indexDailyNotes`), and memory event logs (`followMemoryEvents`). It skips symlinked source
paths. With `bridge.readMemoryArtifacts` on, `openclaw wiki status`, `openclaw wiki doctor`, and
`openclaw wiki bridge import` go through the running Gateway.

If bridge mode reports zero exported artifacts, run `openclaw wiki doctor`, then confirm that the
active memory plugin supports public artifacts.

Bridge and unsafe-local sources must be valid UTF-8. A source with malformed bytes fails to import,
and its existing wiki page is kept. Back up the file, convert a copy to UTF-8 using its original
encoding, then retry `openclaw wiki bridge import` or `openclaw wiki unsafe-local import`.

## Vault layout

```text
<vault>/
  AGENTS.md
  WIKI.md
  index.md
  inbox.md
  entities/
  concepts/
  syntheses/
  sources/
  reports/
  _attachments/
  _views/
  .openclaw-wiki/
```

- `sources/`: imported raw material and bridge/unsafe-local-backed pages
- `entities/`: durable things, people, systems, projects, objects
- `concepts/`: ideas, patterns, policies, and OKF imports
- `syntheses/`: compiled summaries and maintained rollups
- `reports/`: generated dashboards

Managed content stays inside generated blocks. Human note blocks are preserved across regeneration.

## Open Knowledge Format imports

```bash
openclaw wiki okf import ./bundles/ga4
```

This imports an unpacked Open Knowledge Format bundle into pages under `concepts/`.

- Each non-reserved `.md` file is a concept and needs a non-empty `type` frontmatter field. A missing `type` produces a `missing-type` warning and the file is skipped. Unknown types are accepted.
- `index.md` and `log.md` are reserved and never imported.
- Each page keeps the OKF concept ID, source path, `type`, `resource`, `tags`, timestamp, and full producer frontmatter.
- Internal OKF links become wiki links and `relationships` entries with `kind: okf-link`. Broken links, external links, and links in code are left unchanged.

Keep handwritten notes in the page's `## Notes` slot, between
`<!-- openclaw:human:start -->` and `<!-- openclaw:human:end -->`. Re-import preserves that block and
can replace any text outside it. If a marker is missing, restore it before retrying the import.

## Structured claims and evidence

Pages carry `claims` frontmatter so claims can be tracked, scored, contested, and traced to sources.

- Each claim can include `id`, `text`, `status`, `confidence`, `evidence[]`, and `updatedAt`.
- Each evidence entry can include `kind`, `sourceId`, `path`, `lines`, `weight`, `confidence`, `privacyTier`, `note`, and `updatedAt`.

## Agent-facing entity metadata

Entity pages carry routing metadata for people, teams, systems, or projects:

- `entityType`: for example `person`, `team`, `system`, `project`
- `canonicalId`: stable identity key across aliases and imports
- `aliases`: names, handles, or labels that resolve to the same page
- `privacyTier`: free-form string. Anything but `public` (for example `local-private`, `sensitive`, `confirm-before-use`) is flagged in `reports/privacy-review.md`
- `bestUsedFor` / `notEnoughFor`: compact routing hints
- `lastRefreshedAt`: source-refresh timestamp, separate from page edit time
- `personCard`: optional person-specific routing card
- `relationships`: typed edges to related pages

For a people wiki, start with `reports/person-agent-directory.md`, then open the person page with
`wiki_get` before using contact details or inferred facts.

<Accordion title="Entity page example">
```yaml
pageType: entity
entityType: person
id: entity.example-person
canonicalId: maintainer.example-person
aliases:
  - Alex
  - example-handle
privacyTier: local-private
bestUsedFor:
  - Example project routing
notEnoughFor:
  - legal approval
lastRefreshedAt: "2026-04-29T00:00:00.000Z"
personCard:
  handles:
    - "@example-handle"
  socials:
    - "https://x.example/example-handle"
  emails:
    - alex@example.com
  timezone: America/Chicago
  lane: Example project
  askFor:
    - Example rollout questions
  avoidAskingFor:
    - unrelated billing decisions
  confidence: 0.8
  privacyTier: confirm-before-use
relationships:
  - targetId: entity.other-person
    targetTitle: Other Person
    kind: collaborates-with
    confidence: 0.7
    evidenceKind: discrawl-stat
claims:
  - id: claim.example.routing
    text: Alex is useful for example-project routing.
    status: supported
    confidence: 0.9
    evidence:
      - kind: maintainer-whois
        sourceId: source.maintainers
        privacyTier: local-private
```
</Accordion>

## Compile pipeline

Compile turns wiki pages into the snapshot used by search, prompt supplements, and dashboards. Source
edits and vault restores take effect only after the next compile. With `ingest.autoCompile` on, changed
imports trigger it; otherwise run `openclaw wiki compile`. If you compile in a separate process after
rolling back a vault, also reload the plugin.

Compile keeps existing indexes and dashboard notes when it cannot read their files, and reports the
error. Fix the filesystem error and compile again.

`openclaw wiki chatgpt rollback` preserves pages you edited after the import in a recovery directory and
reports them. You can retry an interrupted rollback. It does not protect against power loss or programs
that still hold a deleted page open.

## Dashboards and health reports

With `render.createDashboards` enabled, compile maintains dashboards under `reports/`:

| Report                              | Tracks                                             |
| ----------------------------------- | -------------------------------------------------- |
| `reports/open-questions.md`         | pages with unresolved questions                    |
| `reports/contradictions.md`         | contradiction note clusters                        |
| `reports/low-confidence.md`         | low-confidence pages and claims                    |
| `reports/claim-health.md`           | claims missing structured evidence                 |
| `reports/stale-pages.md`            | stale or unknown freshness                         |
| `reports/person-agent-directory.md` | person/entity routing cards                        |
| `reports/relationship-graph.md`     | structured relationship edges                      |
| `reports/provenance-coverage.md`    | evidence class coverage                            |
| `reports/privacy-review.md`         | non-public privacy tiers needing review before use |

To rebuild a missing dashboard, run `openclaw wiki compile`. This does not restore notes or metadata from
the deleted file.

Compile sets `pageType`, `id`, and `title` on each report, keeps a nonblank `status` or uses `active`, and
sets `updatedAt` when it rewrites the file. It normally preserves fields you add to the frontmatter. If the
frontmatter contains an anchor, an alias, an explicit YAML tag, or a non-string top-level key, comments and
numeric spellings can be lost and large numeric IDs can be rounded. Quote IDs that must keep every digit.

## Search and retrieval

Set `search.backend` to `shared` (use the shared memory search flow when available) or `local` (search the
wiki only), and `search.corpus` to `wiki`, `memory`, or `all`. Contested, stale, and fresh claims influence
ranking.

Search modes (`--mode` / tool `mode` param):

| Mode              | Boosts                                                         |
| ----------------- | -------------------------------------------------------------- |
| `auto`            | balanced default                                               |
| `find-person`     | person-like entities, aliases, handles, socials, primary IDs   |
| `route-question`  | agent cards, ask-for/best-used-for hints, relationship context |
| `source-evidence` | source pages and structured evidence metadata                  |
| `raw-claim`       | matching structured claims; returns claim/evidence metadata    |

When a result matches a structured claim, `wiki_search` returns `matchedClaimId`, `matchedClaimStatus`,
`matchedClaimConfidence`, `evidenceKinds`, and `evidenceSourceIds`. Text output includes compact `Claim:`
and `Evidence:` lines.

## Agent tools

| Tool          | Purpose                                                                                           |
| ------------- | ------------------------------------------------------------------------------------------------- |
| `wiki_status` | current vault mode and scope, resolved agent, health, Obsidian CLI availability                   |
| `wiki_search` | search wiki pages and, when configured, the shared memory corpus                                  |
| `wiki_get`    | read a page by id or path, falling back to the shared memory corpus when shared search is enabled |
| `wiki_apply`  | narrow synthesis and metadata changes                                                             |
| `wiki_lint`   | structural checks, provenance gaps, contradictions, open questions                                |

`wiki_search` has a 30-second deadline. A timeout or cancellation returns a tool error, not an empty result.
For a known page, use `wiki_get`.

`memory_search` and `memory_get` can also reach the wiki when the active memory plugin supports corpus
selection.

<Warning>
For `wiki_apply` `update_metadata`, the `claims`, `questions`, `contradictions`, and `sourceIds` you supply
replace the complete stored list. Read the page with `wiki_get` first and include every entry you want to
keep. Omit a list to preserve it, or pass `[]` to clear it. Results include `metadataListChanges` with
`before`/`after` counts.
</Warning>

## Browsing the wiki in the Control UI

In the [Control UI](/web/control-ui), open **Agents → Memory → Memory wiki**. The tab groups synthesis,
entity, and concept pages, plus source and report pages that carry claims, questions, or contradictions.
Other sources and reports are under **Imported Insights**. With agent-scoped vaults, both show the selected
agent's vault.

With Knowledge selected as the memory engine, **Browse Knowledge** and **Search Knowledge records** open the
[Knowledge reader](/plugins/knowledge/control-ui) instead. You do not need to import the records or compile
the wiki.

Each dashboard shows at most the newest 2,500 cards. If the tab says the dashboards are rebuilding, reload it
shortly. If it says a compile is required, run `openclaw wiki compile`, then reload.

The UI uses the Gateway methods `wiki.overview`, `wiki.get`, and `wiki.importInsights`.

## Prompt and context behavior

`context.includeCompiledDigestPrompt` appends a compact snapshot to memory prompt sections: top pages and
claims, contradiction and question counts, and confidence/freshness qualifiers. It is off by default because
it changes the prompt.

## Configuration

Put config under `plugins.entries.memory-wiki.config`:

```json5
{
  plugins: {
    entries: {
      "memory-wiki": {
        enabled: true,
        config: {
          vaultMode: "isolated",
          vault: {
            scope: "global",
            path: "~/.openclaw/wiki/main",
            renderMode: "obsidian",
          },
          obsidian: {
            enabled: true,
            useOfficialCli: true,
            vaultName: "OpenClaw Wiki",
          },
          bridge: {
            enabled: false,
            readMemoryArtifacts: true,
            indexDailyNotes: true,
            indexMemoryRoot: true,
            followMemoryEvents: true,
          },
          unsafeLocal: {
            allowPrivateMemoryCoreAccess: false,
            paths: [],
          },
          ingest: {
            autoCompile: true,
          },
          search: {
            backend: "shared",
            corpus: "wiki",
          },
          context: {
            includeCompiledDigestPrompt: false,
          },
          render: {
            createBacklinks: true,
            createDashboards: true,
          },
        },
      },
    },
  },
}
```

| Key                                        | Values / default                               | Notes                                                                                      |
| ------------------------------------------ | ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `vaultMode`                                | `isolated` (default), `bridge`, `unsafe-local` | chooses input and integration behavior                                                     |
| `vault.scope`                              | `global` (default), `agent`                    | one shared vault or one child vault per agent                                              |
| `vault.path`                               | global default `<state-dir>/wiki/main`         | exact vault globally; agent-scope parent defaults to `<state-dir>/wiki`                    |
| `vault.renderMode`                         | `native` (default), `obsidian`                 | `obsidian` writes Obsidian-friendly pages instead of native output                         |
| `bridge.readMemoryArtifacts`               | default `true`                                 | import active memory plugin public artifacts                                               |
| `bridge.ownership`                         | `sandboxed-only` (default), `owner`            | scope bridge-page reads only for sandboxed callers, or for every caller                    |
| `bridge.followMemoryEvents`                | default `true`                                 | include event logs in bridge mode                                                          |
| `unsafeLocal.allowPrivateMemoryCoreAccess` | default `false`                                | required to run `unsafe-local` imports                                                     |
| `unsafeLocal.paths`                        | default `[]`                                   | explicit local paths to import in `unsafe-local` mode                                      |
| `ingest.autoCompile`                       | default `true`                                 | rebuild compiled output after imported sources change                                      |
| `search.backend`                           | `shared` (default), `local`                    | `shared` uses the shared memory search flow when available; `local` searches the wiki only |
| `search.corpus`                            | `wiki` (default), `memory`, `all`              | which corpus wiki search covers                                                            |
| `context.includeCompiledDigestPrompt`      | default `false`                                | append the selected agent's compact digest snapshot to memory prompt sections              |
| `render.createBacklinks`                   | default `true`                                 | generate related blocks from saved data                                                    |
| `render.createDashboards`                  | default `true`                                 | generate dashboard pages                                                                   |

The state directory is `~/.openclaw`, or `OPENCLAW_STATE_DIR` when set.

If your config still contains `ingest.maxConcurrentJobs`, `ingest.allowUrlIngest`,
`render.preserveHumanBlocks`, or `obsidian.openAfterWrites`, run `openclaw doctor --fix` to remove them. The
wiki's behavior does not change.

### Bridge page visibility in a shared vault

When agents share one global wiki but should retrieve only their own imported memory notes, set
`bridge.ownership` to `owner`. Bridge pages without ownership metadata are then hidden. Native wiki pages stay
shared, including aggregate pages that may mention other agents' material. A caller without a resolved agent
cannot read bridge pages.

With the default, `sandboxed-only`, non-sandboxed callers can read every bridge page and sandboxed callers see
only their own. CLI reads use the configured default agent unless you pass `--agent`.

This filters wiki query results, not filesystem access or compiled prompt digests. Use per-agent vaults to
separate the whole wiki.

### Per-agent vaults

Set `vault.scope` to `agent` to give every agent a separate wiki. `vault.path` becomes a parent directory, and
OpenClaw appends the normalized agent id:

```json5
{
  agents: {
    ownership: "explicit",
    defaults: {
      systemAgent: { agentId: "support" },
      authInheritance: { agentId: "support" },
    },
    entries: {
      support: { workspace: "~/.openclaw/workspace" },
      marketing: {},
    },
  },
  talk: { agentId: "support" },
  plugins: {
    entries: {
      "memory-wiki": {
        enabled: true,
        config: {
          vaultMode: "bridge",
          vault: {
            scope: "agent",
            path: "~/.openclaw/wiki",
          },
          bridge: {
            enabled: true,
            readMemoryArtifacts: true,
          },
        },
      },
    },
  },
}
```

This resolves to `~/.openclaw/wiki/support` and `~/.openclaw/wiki/marketing`.

Agent tools, prompt digests, and wiki results in `memory_search` / `memory_get` use the active agent's vault.
CLI calls use the configured default agent unless you pass `--agent <agentId>`. Gateway calls in a multi-agent
setup require `agentId`.

In bridge mode, an agent-scoped vault imports only artifacts whose `agentIds` includes that agent.

<Warning>
Changing `vault.scope` does not copy or split an existing vault. In agent scope,
an explicitly configured `vault.path` becomes a parent directory, so move or
import existing pages deliberately before switching production agents. Back up
the vault first.

Per-agent vaults are not an operating-system security boundary. Plugins and unsandboxed
tools with host filesystem access can still read another agent's directory. Use
[sandboxing](/gateway/sandboxing) or
[separate Gateway profiles](/gateway/multiple-gateways) when agents do not trust
each other.
</Warning>

### Example: builtin memory + bridge mode

Builtin memory handles recall, and `memory-wiki` compiles entities, claims, dashboards, and source pages:

```json5
{
  plugins: {
    entries: {
      "memory-wiki": {
        enabled: true,
        config: {
          vaultMode: "bridge",
          bridge: {
            enabled: true,
            readMemoryArtifacts: true,
            indexDailyNotes: true,
            indexMemoryRoot: true,
            followMemoryEvents: true,
          },
          search: {
            backend: "shared",
            corpus: "all",
          },
          context: {
            includeCompiledDigestPrompt: false,
          },
        },
      },
    },
  },
}
```

## CLI

```bash
openclaw wiki status
openclaw wiki doctor
openclaw wiki init
openclaw wiki ingest ./notes/alpha.md
openclaw wiki compile
openclaw wiki lint
openclaw wiki search "alpha"
openclaw wiki get entity.alpha
openclaw wiki apply synthesis "Alpha Summary" --body "..." --source-id source.alpha
openclaw wiki bridge import
openclaw wiki obsidian status
```

See [CLI: wiki](/cli/wiki) for the full command reference, including `wiki okf import`, `wiki apply metadata`,
`wiki unsafe-local import`, `wiki chatgpt import` / `wiki chatgpt rollback`, and `wiki obsidian`.

## Obsidian support

With `vault.renderMode: "obsidian"`, the plugin writes Obsidian-friendly Markdown. It can also use the official
`obsidian` CLI to check status, search the vault, open a page, run a command, and open the daily note. Obsidian is
optional.

Configuration validation rejects `obsidian.useOfficialCli: true` with `vault.scope: "agent"`, because
`obsidian.vaultName` is global. Use the wiki tools and CLI instead, or keep an Obsidian-operated wiki in global
scope.

## Recommended workflow

1. Keep the active memory plugin for recall.
2. Enable `memory-wiki`, starting with `isolated` mode unless you want bridge mode.
3. Use `wiki_search` / `wiki_get` when provenance matters.
4. Use `wiki_apply` for narrow changes. Do not hand-edit generated blocks.
5. Run `wiki_lint` after meaningful changes, and check the dashboards for stale or contradictory pages.

## Related docs

- [Memory Overview](/concepts/memory)
- [CLI: memory](/cli/memory)
- [CLI: wiki](/cli/wiki)
- [Plugin SDK overview](/plugins/sdk-overview)
- [Memory LanceDB](/plugins/memory-lancedb)
