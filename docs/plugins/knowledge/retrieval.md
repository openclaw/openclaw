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

Knowledge has no embeddings, query expansion, answer synthesis, or regex search.
To list everything, use `knowledge_records`; ranked search can leave records out.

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

Without `mode`, a search that finds no record with all words retries with any
non-stopword. Common English words such as `where`, `is`, and `the` alone return
nothing. Explicit modes never retry. `knowledge_grep` reports the retry as
`queryMode: "any"`; the Gateway method `memory.search` reports it in `warning`.

Queries accept 1–64 words within 500 characters. Punctuation separates words;
`OR`, `NOT`, and quotes have no special meaning. Matching ignores case and Latin
accents (`cafe` matches `café`) and follows English inflections (`deploying`
finds `deployed`). There is no prefix search, and parts of unsegmented Chinese,
Japanese, or Korean text may not match.

Exact lookup accepts up to 200 characters. IDs are case-sensitive. Names and
aliases ignore case and extra spaces but are never fuzzy-matched.

Search covers active saved records. Invalid, duplicate, and withdrawn records, and
records that depend on unavailable ones, are left out in every mode.

### Superseded wording

An `active` search also matches superseded records and returns their current
replacements, so a query worded like an earlier version still finds the current
answer.

- Filters apply to the current record, not to the earlier one that matched.
- Replacements come after every direct match.
- `via` names the earlier record that matched. These hits have `score: null`, so
  a memory search with `minScore` leaves them out.
- `lifecycle: "superseded"` and `"all"` return superseded records directly.

## Results and citations

Agent tools receive [list rows](/plugins/knowledge/tools#agent-response-shapes)
with a short snippet. The Control UI also receives the lifecycle, matched fields,
attribution, path, revision, and SHA-256 of each hit.

- Snippets are at most 480 characters and give line numbers that count
  frontmatter. The agent preview shows up to 200 characters.
- At most three evidence locators are included. When `evidenceTruncated` is set,
  use `knowledge_record` for more.
- For bodies over 64 KiB, the snippet is the start of the body, not the match
  (`snippet.matchLocated: false`).
- Compare hashes before relying on a later read; the record may have changed.

Title matches rank above alias matches, and both above body matches. Scores are
only comparable within one query.

## Index behavior

Each search picks up changed Markdown files before it runs.

- `indexed: false` on a receipt means the record becomes searchable at the next
  search. The save succeeded.
- Compare `snapshot` across pages and restart if it changes.
- `index.state: "unavailable"` with `total: null` is a failed search. Retry, or
  use exact lookup or `knowledge_records`.
- `coverage.complete: false` means some records have validation issues.

### What is rebuildable

The search tables in `state.sqlite` rebuild themselves on the next query.

Do not delete `state.sqlite` to rebuild search. It also holds store identity,
receipts, history, and the safeguards that keep withdrawn or superseded records
from returning. Those cannot be rebuilt from Markdown or Git.

## Dates and Chronicle

Knowledge indexes structured dates. Dates written only in page prose do not count.

| Date field    | Meaning                                                                 |
| ------------- | ----------------------------------------------------------------------- |
| `occurred_at` | When the event or statement happened. Meetings use `fields.occurred_at` |
| `recorded_at` | When the record was created in Knowledge                                |
| `updated_at`  | Authored modification time                                              |
| `due_at`      | Commitment deadline; never a scheduled action                           |

Unknown dates stay absent. Bounds accept `YYYY-MM-DD` or an ISO timestamp with
seconds and an explicit time zone. Bounds are inclusive, and a date-only upper
bound includes the whole UTC day.

| Question                                        | `knowledge_timeline` input                                                                                                    |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| What records have a date?                       | Omit `mode`. Filter by `entity`, `kind`, `timeField`, range, order, or eligibility.                                           |
| What happened on a day or in its week?          | Set `mode: "day"` and `date` (`YYYY-MM-DD`). Add `week: true` for Monday–Sunday. `timezone` takes an IANA name (default UTC). |
| What happened since a date, oldest first?       | Pass `since`, optional `until`, `order: "asc"`, and `timeField: "occurred_at"`. This is occurrence time, not import time.     |
| What is the latest dated context for an entity? | Set `mode: "last_seen"` and `entity`. `occurredOnOrBefore` sets an inclusive cutoff (default now).                            |

- `kind` here matches the exact `record.type`, such as `decision`, `event`, or
  `meeting`. `kind: "claim"` does not select all claims. Omit it to include every
  dated type.
- To find recently recorded or updated records, set `timeField` to
  `"recorded_at"` or `"updated_at"`.
- `group: "source"` with an `entity` returns that entity's Timeline: one row per
  dated source connected to it. `summary` is the relationship note or the
  source's event claim, and `claims` counts the entity's claims from that source.
  It takes occurrence time only and no `kind` filter.
- A claim with `source_event: true` replaces its meeting page row on occurrence
  timelines. A `kind: "meeting"` query still returns the page.
- Entity filters use linked entities, owners, relationships, and sources, not
  mentions in text. No match does not prove absence.
- `eligibility: "include_inactive"` adds superseded and expired records, never
  withdrawn ones. It does not show what Knowledge held at a past time.
- `includeSources: true` adds source summaries within the 24 KiB response limit.
- Follow `nextOffset` with unchanged filters and the returned `snapshot`.
