---
summary: "Knowledge keyword search, exact lookup, citations, index behavior, and structured date queries"
read_when:
  - You want to know how knowledge_grep ranks results or why a search returned nothing
  - You are querying Knowledge by date with the timeline or chronicle tools
  - You need to know which Knowledge SQLite state is rebuildable
title: "Knowledge retrieval and dates"
sidebarTitle: "Retrieval and dates"
---

Keyword search, exact identity lookup, and date queries. Part of the
[Knowledge plugin](/plugins/knowledge) guide.

Knowledge has no embeddings, remote search services, answer synthesis, or regex
search. `knowledge_records` is the exhaustive inventory; ranked search never
proves that an inventory is complete.

## Query contract

| Operation or input            | Meaning                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------ |
| `knowledge_grep({query})`     | Search title, aliases, and body for all words first; see fallback below              |
| `mode: "any"`                 | Any word token may match                                                             |
| `mode: "phrase"`              | Word tokens in order and adjacent within one field                                   |
| `knowledge_lookup({query})`   | Exact ID, full title, or alias; returns `found`, `ambiguous`, or `missing`           |
| `kind`, `type`, `tag`         | Record kind, ontology type with alias expansion, exact case-sensitive tag            |
| `lifecycle`                   | `active` (default), `superseded`, or `all` (active plus superseded)                  |
| `limit`, `offset`             | 1–50 results (default 20), offset 0–500; follow `nextOffset` with unchanged filters  |
| `timeField`, `since`, `until` | Date filters applied before ranking; see [Dates and Chronicle](#dates-and-chronicle) |

Queries accept 1–64 word tokens within 500 characters. Punctuation separates
tokens; `OR`, `NOT`, column syntax, and quotes are not executed as FTS syntax.
Matching is case-insensitive. Some accents fold as well: decomposed Greek
`άλφα` and unaccented `αλφα` match alike. Precomposed letters with
diacritics fold to their base letters across the Latin script, including Latin
Extended-A (`cafe` matches `café`, and `c` matches `č`): an unaccented query
does not reach a composed accented word in other scripts.

In runs containing Han, kana, Thai, Lao, or Khmer text, search uses dictionary
word breaks. For example, `東京` can match inside `明日東京で会います`. This is
not substring search: a fragment of a dictionary compound can still miss.
An unspaced query term such as `明日大阪` keeps its parts adjacent and in order,
including in `all` and `any` modes. To search for the words independently,
separate them: `明日 大阪` matches either word in `any` mode or both words in any
order in `all` mode.
Thai, Lao, and Khmer marks and decomposed kana voicing signs stay part of the
word in the temporary index; Thai `ข้าว` (rice) is not `ข่าว` (news).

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

### Fallback when all words miss

When no literal match exists, including in eligible superseded wording, a
query with no explicit mode can try **one** adjustment:

- For a question starting with `what is/are`, `where is/are`, or Portuguese
  `onde está/estão`, remove the two opening words and require all remaining
  words literally. A successful search reports `matchStrategy: "question-terms"`.
- Otherwise, try specific whole-word forms for each term, still requiring
  every term. Examples include `decisão → decisões`, `combinar → combinámos`,
  `canción → canciones`, `printing → printed`, and `서울 → 서울에서`.
  A successful search reports `matchStrategy: "word-forms"`. These forms are directional,
  not a general stemmer or a way to distinguish word senses.

The shared `memory.search` response describes the adjustment in its `warning`
field alongside any coverage notice.

Explicit `all`, `any`, and `phrase` searches never use these adjustments. A
query such as `orchid refunds` does not return a page about orchids alone.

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
- Replacements come after every direct match, ranked by the earlier record's
  BM25 score, then ID. A record that is already a direct match, or reached from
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
  lines.
- At most three verified evidence locators are included. `evidenceTruncated`
  points to `knowledge_record` for more.
- For bodies over 64 KiB, the snippet is an opening excerpt, not the match
  location (`snippet.matchLocated: false`).
- Citation hashes identify the searched revision. Compare hashes before relying
  on a later read.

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

When a search needs dictionary word breaks or filtered ranking, the storage
worker can reuse its last in-memory FTS corpus. The store still reconciles each
search: the scope, content snapshot, and selected current and historical records
must match. A different query can reuse the corpus, not the previous hits.
Changing the selection or restarting the worker makes the next projected search
cold. Above two million UTF-16 code units of source Markdown, searches use a
query-local temporary corpus instead of retaining it. The persistent tables keep
their original text and format; there is no migration or background indexing.

### What is rebuildable

The `keyword_fts_v1_*`, `keyword_rows_v1_*`, `keyword_history_fts_v1_*`, and
`keyword_history_rows_v1_*` tables, `keyword_state_v1`, and the temporal tables are
projections. Missing tables or changed fingerprints are rebuilt on the next
query.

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

| Tool                            | Use                                                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `knowledge_timeline`            | Dated records, optionally by entity, kind, `timeField`, range, order, eligibility, and `includeSources` |
| `knowledge_chronicle_day`       | One day, or its Monday–Sunday week. Timestamps use the requested IANA time zone (UTC default)           |
| `knowledge_chronicle_since`     | Occurrence-time range, oldest first. Not "recently imported"                                            |
| `knowledge_chronicle_last_seen` | Latest dated context for an entity at or before `occurredOnOrBefore` (default now)                      |

- On `knowledge_timeline`, `knowledge_chronicle_day`, and
  `knowledge_chronicle_since`, `kind` matches the exact `record.type`, such as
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
