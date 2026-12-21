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

Knowledge has no embeddings, remote search services, query expansion, answer
synthesis, or regex search. `knowledge_records` is the exhaustive inventory;
ranked search never proves that an inventory is complete.

## Query contract

| Operation or input            | Meaning                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `knowledge_grep({query})`     | FTS5/BM25 over title, aliases, and body; all words first, then any non-stopword      |
| `mode: "all"`                 | Every word token must match; never falls back                                        |
| `mode: "any"`                 | Any word token may match                                                             |
| `mode: "phrase"`              | Word tokens in order and adjacent within one field                                   |
| `knowledge_lookup({query})`   | Exact ID, full title, or alias; returns `found`, `ambiguous`, or `missing`           |
| `kind`, `type`, `tag`         | Record kind, ontology type with alias expansion, exact case-sensitive tag            |
| `lifecycle`                   | `active` (default), `superseded`, or `all` (active plus superseded)                  |
| `limit`, `offset`             | 1–50 results (default 20), offset 0–500; follow `nextOffset` with unchanged filters  |
| `timeField`, `since`, `until` | Date filters applied before ranking; see [Dates and Chronicle](#dates-and-chronicle) |

Without `mode`, a miss on all words retries with any non-stopword. Records matching
every non-stopword rank first in that retry. BM25 orders each group. Common English
words such as `where`, `is`, and `the` alone return no default hits. Explicit modes
never retry. A match through [superseded wording](#superseded-wording) prevents
the retry. `knowledge_grep` reports the retry as `queryMode: "any"`; the shared
Gateway API `memory.search`, which has no `mode` input, reports it in `warning`.

Queries accept 1–64 word tokens within 500 characters. Punctuation separates
tokens; `OR`, `NOT`, column syntax, and quotes are not executed as FTS syntax.
Matching is case-insensitive. Decomposed diacritics fold away in any script;
precomposed letters fold to their base letters only in the Latin script
(`cafe` matches `café`). English inflections match through stemming:
`deploying` finds `deployed`, `deploys`, and `deploy`. The stemmer runs on every
word, so in other languages it can occasionally join unrelated words. There is
no prefix search or language-specific segmentation, so unsegmented CJK
substrings may not match. Composed and decomposed Unicode spellings retrieve the
same records, except that a phrase query can miss a record that mixes both forms
across its words.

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
- `via` identifies the earlier record that matched. These hits have
  `score: null`, so a memory search with `minScore` leaves them out.
- `total`, `offset`, and `nextOffset` count direct and replacement hits
  together. `lifecycle: "superseded"` and `"all"` return superseded records
  directly and do not follow replacements.

## Results and citations

Agent tools receive [list rows](/plugins/knowledge/tools#agent-response-shapes)
with a short snippet. Complete hits, as the Control UI receives them, have a
summary, lifecycle, matched fields, attribution and assertion
origin, and the stable ID, path, revision, and SHA-256 of the observed Markdown.

- Snippets are at most 480 UTF-16 characters. Body snippets carry one-based Markdown
  line ranges, counting frontmatter lines. In long bodies, a multi-word search
  can show a later passage that holds more distinct query words; phrase searches
  keep the first matching phrase. The compact tool preview shows up to 200
  UTF-16 characters around the selected passage.
- At most three verified evidence locators are included. `evidenceTruncated`
  points to `knowledge_record` for more.
- For bodies over 64 KiB, the snippet is an opening excerpt, not the match
  location (`snippet.matchLocated: false`).
- Citation hashes identify the searched revision. Compare hashes before relying
  on a later read.

BM25 weights are title 8, aliases 6, body 1. Scores are only comparable within
one query. Other scopes cannot affect rank, counts, or snippets. The shared
memory provider applies a requested minimum score before pagination.

## Index behavior

Markdown is authoritative. Each search first scans and validates the scope,
then re-indexes changed records in the store's `state.sqlite`. There is no
background indexing worker.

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

### What is rebuildable

The keyword and temporal tables in `state.sqlite` are projections, rebuilt on
the next query when missing or out of date. Re-indexing never changes stored
notes or citations.

Do not drop `state.sqlite` to rebuild search. It also holds store identity,
receipts, history, Git checkpoints, session activity, and the safeguards that
stop a stale file from resurrecting a withdrawn or superseded record. Those
cannot be rebuilt from Markdown or Git.

## Dates and Chronicle

Knowledge indexes structured dates and entity associations. Dates written only in page prose, such as older written Timeline bullets, do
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
  the source. `summary` is the relationship body (`noteRecord`), else the
  source's event claim; `claims` counts the entity's claims from that source;
  `links` lists the summary's resolvable links. Claims without a dated source
  keep their own rows. It takes occurrence time only and no `kind` filter.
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
`freshness.scannedAt`, and, for keyword queries, `freshness.indexedAt`. An
older `scannedAt` means files were unchanged, not that results are stale.
