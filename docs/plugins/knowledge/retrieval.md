---
summary: "Knowledge keyword search, exact lookup, citations, index behavior, and structured date queries"
read_when:
  - You want to know how knowledge_grep ranks results or why a search returned nothing
  - You are querying Knowledge by date with the timeline tool
  - You need to know which Knowledge SQLite state is rebuildable
title: "Knowledge retrieval and dates"
sidebarTitle: "Retrieval and dates"
---

Keyword search, exact identity lookup, and date queries. Part of the
[Knowledge plugin](/plugins/knowledge) guide.

Knowledge uses keyword search by default. You can enable semantic matching
for individual stores. Use `knowledge_records` for an exhaustive inventory.

## Semantic search

To find a record when the question uses different words, set
`plugins.entries.knowledge.config.semanticSearch` for its store. Use the
`vault` UUID from `knowledge_status` and an embedding provider already
configured in OpenClaw. For `local`, set `model` to the embedding model
path or Hugging Face source used by llama.cpp. OpenClaw starts configured
local services on demand. Replace the example values below.

```json5
{
  plugins: {
    entries: {
      knowledge: {
        config: {
          semanticSearch: {
            "88888888-1111-4444-8888-222222222222": {
              provider: "example-embeddings",
              model: "example-multilingual-model",
              minScore: 0.7,
            },
          },
        },
      },
    },
  },
}
```

**Privacy and cost.** The provider receives the query. The first eligible
search also starts background indexing of the store's active private records,
even after the chat closes. The provider receives each record's title, aliases
and body, up to 2,048 UTF-16 code units in total. Remote providers may
charge for this. The setting applies to everyone
authorized to search the store's private partition, including conversations
with an explicit grant. Conversation-only partitions, historical searches,
`all` and `phrase` stay keyword-only. Remove the store entry to turn this off.

Default and `any` searches consider up to 20 semantic candidates. Complete
keyword matches rank first. Other matches use cosine similarity with a
small bonus for keyword rank. Choose a cosine floor above 0 and at most 1.
Calibrate it on relevant and unrelated queries for your model. A semantic
floor does not suppress keyword hits. A semantic-only tool hit has
`semantic: true` and an opening excerpt. Read the cited record for context.

Vectors are kept in memory per store. Search uses available vectors while the
remaining records are indexed in batches. A restart or a provider change
can require a rebuild. Changed records remain searchable by keyword until
their vectors refresh. Withdrawn records are excluded immediately.

- `semantic: "building"` means some eligible records are still keyword-only.
- `semantic: "enabled"` means the selected records have current vectors.
- `semantic: "unavailable"` means query embedding failed or exceeded its
  three-second budget. Reported waits for a managed local service to start
  pause that budget and the 30-second batch budget. Startup waits are bounded
  separately by the provider timeout (two minutes if unspecified). Cancellation
  still stops the request. Keyword search remains available on timeout.
  Failed batches retry on a later search. Access failures stop the operation.

## Query contract

| Operation or input            | Meaning                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `knowledge_grep({query})`     | FTS5/BM25 over title, aliases, and body; optional semantic matches                   |
| `mode: "all"`                 | Every word token must match; never falls back                                        |
| `mode: "any"`                 | Any word token or an enabled semantic match                                          |
| `mode: "phrase"`              | Word tokens in order and adjacent within one field                                   |
| `knowledge_lookup({query})`   | Exact ID, full title, or alias; returns `found`, `ambiguous`, or `missing`           |
| `kind`, `type`, `tag`         | Record kind, ontology type with alias expansion, exact case-sensitive tag            |
| `lifecycle`                   | `active` (default), `superseded`, or `all` (active plus superseded)                  |
| `limit`, `offset`             | 1–50 results (default 20), offset 0–500; follow `nextOffset` with unchanged filters  |
| `timeField`, `since`, `until` | Date filters applied before ranking; see [Dates and Chronicle](#dates-and-chronicle) |

For keyword ranking without `mode`, a miss on all words retries with any non-stopword. Records matching
every non-stopword rank first in that retry. BM25 orders each keyword group. Common English
words such as `where`, `is`, and `the` alone return no default hits. Explicit modes
never retry. A match through [superseded wording](#superseded-wording) prevents
the retry. `knowledge_grep` reports the retry as `queryMode: "any"`; the shared
Gateway API `memory.search`, which has no `mode` input, reports it in `warning`.

Queries accept 1–64 word tokens within 500 characters. Punctuation separates
tokens; `OR`, `NOT`, column syntax, and quotes are not executed as FTS syntax.
Matching is case-insensitive. Decomposed diacritics fold away in any script, so
decomposed `άλφα` and unaccented `αλφα` match alike. Precomposed letters with
diacritics fold to their base letters across the Latin script, including Latin
Extended-A (`cafe` matches `café`, and `c` matches `č`): an unaccented query
does not reach a composed accented word in other scripts. English inflections
match through the FTS5 Porter stemmer, which the index and the query share:
`deploying` finds `deployed`, `deploys`, and `deploy`. The stemmer runs on every
word, so in other languages it can occasionally join unrelated words that end
in English suffixes. There is no prefix search or language-specific
segmentation, so unsegmented CJK substrings may not match.
Canonically equivalent Unicode spellings (composed NFC and decomposed NFD, e.g.
Greek `άλφα`) retrieve the same records: in `all` and `any` modes each word
matches its original spelling plus both canonical forms, so a partially
normalized token still matches verbatim and any word may be stored in a
different canonical form. Phrase mode matches whole phrases, so each
alternative spells the phrase one way: a uniformly spelled phrase query can
miss a record that mixes NFC and NFD spellings across different words. Stored
text, hashes, revisions, and snippet offsets stay exact.

Exact lookup accepts up to 200 characters. IDs are case-sensitive; names and
aliases are normalized (NFKC, lowercase, trimmed, whitespace collapsed) but never
fuzzy-matched. Ambiguity is computed across all matches, not from one returned
hit.

Defaults cover all active saved records. Invalid and duplicate IDs, withdrawn
records, and records whose structured dependencies, endpoints, or entities are
unavailable are excluded in every mode. Authored prose without declared
dependencies cannot be redacted automatically.

### Superseded wording

An `active` search also matches the superseded records it hides and returns
their current replacements, so a query worded like an earlier version still
finds the current answer.

- Each match follows `superseded_by` through eligible superseded records to an
  active record. A chain that reaches a missing, withdrawn, ineligible, or
  filtered-out record returns nothing.
- `kind`, `type`, `tag`, and date filters apply to the returned current record,
  not to the earlier record that matched. Earlier records rank only among those
  whose current record passes the filters.
- Replacements come after every direct match. The same ranking applies to the
  earlier records, with ties ordered by ID. A record already matched directly or reached from
  a better-ranked earlier record, appears once.
- `via` identifies the earlier record that matched by ID and revision. In the
  complete hits the Control UI receives, these hits also have
  `matches: ["superseded"]`, `score: null` (so a memory search with `minScore`
  leaves them out), an opening excerpt (`snippet.matchLocated: false`), a
  citation for the current record, and the earlier record's title, path, and
  hash in `via`.
- `total`, `offset`, and `nextOffset` count direct and replacement hits
  together. `lifecycle: "superseded"` and `"all"` return superseded records
  directly and do not follow replacements.

## Results and citations

Agent tools receive [list rows](/plugins/knowledge/tools#agent-response-shapes)
with a short snippet. Complete hits, as the Control UI receives them, have a
summary, lifecycle, matched fields, attribution and assertion
origin, and the stable ID, path, revision, and SHA-256 of the observed Markdown.

- Snippets are at most 480 UTF-16 characters with zero-based start/end offsets.
  Body snippets also carry one-based Markdown line ranges, counting frontmatter
  lines. In long bodies, a multi-word search can show a later passage if it
  contains more distinct query words together. The opening passage gets credit
  for distinct highlighted spellings, including accents and inflections. Later
  passages count exact query words after case normalization. Phrase searches
  keep the first matching phrase. The compact tool preview shows up to 200
  UTF-16 characters around the selected passage, including when the full
  excerpt starts at the beginning of the page.
- At most three verified evidence locators are included. `evidenceTruncated`
  points to `knowledge_record` for more.
- For bodies over 64 KiB, the snippet is an opening excerpt, not the match
  location (`snippet.matchLocated: false`).
- Citation hashes identify the searched revision. Compare hashes before relying
  on a later read.

The shared memory provider applies a requested minimum score before pagination.
BM25 weights are title 8, aliases 6, body 1. Scores are positive and only
comparable within one query, filter set, and corpus snapshot. Scope and filters
are applied before corpus statistics, so other scopes cannot affect rank, counts,
or snippets.

## Index behavior

Markdown is authoritative. Each search first runs the scoped scan and
validation, then reconciles per-scope FTS5 projections in the store's
`state.sqlite`: one for the searched records and one for superseded records
whose replacement chain reaches a current record. Only records whose content
hash changed are re-indexed. These tables are not shared with `memory-core` or
other plugins. Persistent-index reconciliation commits before filtered search
builds its connection-local temporary FTS corpus and ranks results. A fresh index
is read without reserving the database writer; changed records still require an
index update before results can be returned.

- A complete publication receipt's `indexed: false` (shown by
  `knowledge_mutation` and `knowledge_history`) means indexing is pending until
  the next search, not a failed save.
- `index.state: "ready"` with `lag: false` means the projections match this
  query's snapshot. Compare `snapshot` across pages and restart if it changes;
  edits to superseded records change it too.
- `index.state: "unavailable"` with `total: null` is a failed retrieval. Retry;
  exact lookup and `knowledge_records` do not depend on FTS5.
- Authority, identity, publication-conflict, and scan-limit failures reject the
  operation instead of returning an empty or partial search.
- Validation issues set `coverage.complete: false`.

There is no background indexing worker.

### What is rebuildable

The `keyword_fts_v2_*`, `keyword_rows_v2_*`, `keyword_history_fts_v2_*`, and
`keyword_history_rows_v2_*` tables, `keyword_state_v1`, and the temporal tables are
projections. Missing tables or changed fingerprints are rebuilt on the next
query. Stores indexed before stemming have `v1` keyword tables. The first search
after upgrading builds the `v2` tables and drops that scope's `v1` tables. If
you roll back, write or withdraw notes, and then upgrade again, the next search
refreshes both current and superseded wording. A checkpoint from the older
tokenizer cannot mark the newer index up to date; stored notes and citations
are unchanged by re-indexing.

Do not drop `state.sqlite` to rebuild search. It also holds store identity,
receipts, history, Git checkpoints, session activity, and withdrawal and
supersession safeguards (`keyword_withdrawals_v1`, `lifecycle_guards_v1`). Those
safeguards stop a stale active file from resurrecting a withdrawn or superseded
record, and cannot be rebuilt from Markdown or Git.

## Dates and Chronicle

Knowledge projects validated structured dates and entity associations into
scoped SQLite tables. Each date query reconciles its authorized snapshot first.
Dates written only in page prose, such as older written Timeline bullets, do
not create structured records.

| Date field    | Meaning                                                                 |
| ------------- | ----------------------------------------------------------------------- |
| `occurred_at` | When the event or statement happened. Meetings use `fields.occurred_at` |
| `recorded_at` | When the record was created in Knowledge                                |
| `updated_at`  | Authored modification time                                              |
| `due_at`      | Commitment deadline; never a scheduled action                           |

Unknown dates stay absent; recording time never stands in for occurrence. Bounds
accept a real `YYYY-MM-DD` or an ISO timestamp with seconds and an explicit time
zone. The host resolves relative dates. Bounds are inclusive, and a date-only
upper bound includes the whole UTC day. Date-only records match overlapping
ranges without claiming an exact instant.

| Question                                        | `knowledge_timeline` input                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| What records have a date?                       | Omit `mode`. Filter by `entity`, `kind`, `timeField`, range, order, or eligibility.                                           |
| What happened on a day or in its week?          | Set `mode: "day"` and `date` (`YYYY-MM-DD`). Add `week: true` for Monday–Sunday. `timezone` takes an IANA name (default UTC). |
| What happened since a date, oldest first?       | Pass `since`, optional `until`, `order: "asc"`, and `timeField: "occurred_at"`. This is occurrence time, not import time.     |
| What is the latest dated context for an entity? | Set `mode: "last_seen"` and `entity`. `occurredOnOrBefore` sets an inclusive cutoff (default now).                            |

- In a timeline or day query, `kind` matches the exact `record.type`, such as
  `decision`, `event`, or `meeting`. It is not the record-kind category used by
  `knowledge_grep` and `knowledge_lookup` (`page`, `claim`, or `relationship`).
  Omit `kind` to include all eligible dated types; `kind: "claim"` does not select
  all claims.
- To find recently recorded or updated records, query `knowledge_timeline` with
  `timeField: "recorded_at"` or `"updated_at"`. This is a current-record query,
  not a change cursor; use history for audit.
- `group: "source"` with an `entity` returns that entity's Timeline: one row per
  dated source connected to it by a relationship or a sourced claim, dated by
  the source. The row's `summary` is the body of the relationship between them
  (`noteRecord`), else the source's event claim, and `claims` counts the
  entity's claims from that source, and `links` lists the summary's links
  that resolve to a record in the same scope. Claims with no dated source, or dated
  outside their source's date, keep their own rows. It takes occurrence time only and no `kind` filter.
- A shared event claim with `source_event: true` represents its source meeting.
  On occurrence timelines it replaces the meeting page row; a `kind: "meeting"`
  query still returns the page.
- Entity filters use explicit `entities`, `owner`, endpoints, and source
  associations, not co-mentions.
- A mention does not prove attendance or contact. No match does not prove
  absence.
- `eligibility: "include_inactive"` adds superseded and expired assertions, never
  withdrawn ones. It is not a snapshot of what Knowledge knew at a past time.
- `includeSources: true` adds deduplicated source summaries within the same
  24 KiB response budget.
- Follow `nextOffset` with unchanged filters and the returned `snapshot`.

Complete query responses (Control UI) report `freshness.queriedAt`,
`freshness.scannedAt`, and, for keyword queries, `freshness.indexedAt`. An older `scannedAt` means the scan was
reused while files were unchanged, not that results are stale.
