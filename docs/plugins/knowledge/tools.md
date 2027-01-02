---
summary: "Knowledge agent tools: inputs, defaults, pagination, response limits, remembering, structured authoring, and attachments"
read_when:
  - You are calling knowledge_* tools directly or writing a skill that uses them
  - You need the pagination, limit, or response-budget rules for Knowledge reads
  - You are authoring claims, relationships, or page edits through tools
title: "Knowledge tools"
sidebarTitle: "Tools"
---

Reference for the `knowledge_*` agent tools. Part of the
[Knowledge plugin](/plugins/knowledge) guide.

Every tool acts on the calling agent's store and partition; no tool takes a store,
agent, or scope argument. The built-in `coding` and `full` tool profiles include
these tools. Explicit tool denies and narrower policies still apply.

## Agent response shapes

Agent tools return compact responses. Empty and default fields are left out.

- **List rows** (connections, records, search, lookup, timeline) carry the record
  ID, revision, and the first 16 characters of its hash. Pages add title and
  type. Claims add kind, text (`truncated: true` past 4,000 characters), linked
  page titles, and source page. Relationships add `from` and `to`. `lifecycle`
  and `assertionOrigin` appear only when not `active` or `source`.
- **Single records** (`knowledge_record`) return the full hash and the body or
  claim text; see [Reading records](#reading-records).
- **Write receipts** return the record `id`, new `revision` and `hash`, and the
  `ontologyFingerprint` the next write needs. Pending or conflicted receipts add
  `state` and `message`. `knowledge_mutation` returns the complete receipt.
- `nextOffset` appears only while another page remains.

Every `expectedHash` accepts the full hash or a lowercase prefix of at least 16
characters, so you can use a list row's hash directly.

## Ontology

`knowledge_status` reports availability, record counts and the ontology fingerprint; `view: "diagnostics"` returns validation findings and [possible duplicates](/plugins/knowledge/corrections#merge-duplicate-pages) instead.

`knowledge_ontology` inspects the vocabulary of the effective store.

| Task                 | Input                                                           | Output                                                                      |
| -------------------- | --------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Discover vocabulary  | `{}`                                                            | Catalog: names, kinds, descriptions, and the fingerprint writes need        |
| Prepare a page write | `{"view":"definitions","name":"project"}`                       | Structured fields, allowed values, filing, endpoint constraints, provenance |
| Browse a kind        | `{"kind":"page","limit":20}`                                    | Filtered catalog with `nextOffset`                                          |
| See examples         | `{"view":"definitions","name":"project","includeRecords":true}` | Up to 20 record summaries per type with `recordsTruncated`                  |
| List source files    | `{"view":"sources"}`                                            | Authorized source paths, validity, and size                                 |
| Read one manifest    | `{"view":"sources","sourcePath":"ontology.yaml"}`               | The selected YAML, 12,000 characters by default                             |
| Diagnose activation  | `{"view":"diagnostics"}`                                        | Paginated issues and inheritance chain                                      |

Definitions default to 10 per page; other views to 50. `limit` accepts 1–100.
Follow `nextOffset` with unchanged view and filters. For source text, `maxChars`
accepts 256–65,536. Normal authoring uses `definitions`; raw YAML is for debugging
a manifest. See [Records and ontology](/plugins/knowledge/records-and-ontology).

## Reading records

`knowledge_record({id})` returns the ID, revision, full hash, and any validation
issues or redirects. Pages add title, type, aliases, tags, dependencies, fields,
and the body. Claims add kind, dates, owner, linked pages, source, attribution,
and text.

| Input                   | Effect                                                                                                                                                |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `offset`, `maxChars`    | `maxChars` (default 12,000) bounds the whole response by shortening the text; identity and metadata are never cut. Follow `nextOffset` with `offset`. |
| `includeEvidence: true` | Citation locators and short excerpts (4,000 characters total).                                                                                        |
| `evidenceOffset`        | Continue citations from `nextEvidenceOffset`, 20 per response.                                                                                        |

Compare hashes across chunks and restart if the record changes. Never replace a
page from an incomplete body. Missing or duplicate IDs return `record: null`.

`knowledge_evidence_read({id, path, sha256})` reads a saved source passage as
UTF-8 text, with optional `startLine`/`endLine`. Follow `nextCursor` with the same
id, path, and hash until it is absent. `maxChars` is 256–3,000 (default 3,000).
Use `knowledge_attachment` for binary sources. Read a source that came from a
related claim through that claim's ID.

## Listing and connections

`knowledge_records` lists every record, in pages of
[list rows](#agent-response-shapes). It filters by kind, ontology type or alias,
ID/title/alias substring, dates, and assertion origin. The default covers current
records; `lifecycle: "all"` adds historical and invalid ones.

`knowledge_connections({id})` returns one row per connection. Filter with
`direction` and `historical`.

| Direction              | Meaning                                              |
| ---------------------- | ---------------------------------------------------- |
| `incoming`, `outgoing` | Typed, evidenced relationships                       |
| `dependents`           | Records that declare this record as a dependency     |
| `claims`               | Claims that name this page as an entity or owner     |
| `links`                | Markdown links authored in this record               |
| `backlinks`            | Derived reverse links; not proof of an authored link |

Connections return 20 rows by default, at most 100, within a 24 KiB response.
Follow `nextOffset` with unchanged filters and compare `snapshot`.
`historical: true` includes superseded records, never withdrawn ones.

## Search and lookup

- `knowledge_grep({query})` ranks titles, aliases, and bodies by keyword. Modes
  are `all`, `any`, and `phrase`.
- `knowledge_lookup({query})` resolves an exact ID, full title, or alias and
  returns `found`, `ambiguous`, or `missing`. Never treat the first ambiguous hit
  as the identity.

Both default to active records and accept `kind`, `type`, `tag`, `limit` (1–50,
default 10 for agents and 20 otherwise), `offset`, and `lifecycle` (`active`,
`superseded`, or `all`). Search hits add a short snippet.
`index.state: "unavailable"` with `total: null` is a failed search, not zero
matches. See [Retrieval and dates](/plugins/knowledge/retrieval).

Active results with an ontology include `expectedVaultId` and
`expectedOntologyFingerprint` in `writeFences`. Each claim or relationship has
a [correctionRef](/plugins/knowledge/corrections#correct-a-claim-or-relationship)
for the current record.

## Remembering claims

`knowledge_remember` is the simplest way to save claims from a conversation. One
call takes:

| Input         | Meaning                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------ |
| `attribution` | Who said it, or a file location                                                                  |
| `excerpt`     | The supporting passage, at most 16 KiB                                                           |
| `items`       | 1–20 claims, each with `text` and a claim `kind`                                                 |
| `subject`     | Per item, optional: the page the claim is about                                                  |
| `about`       | Per item, optional: a free description, such as `"garden pilot launch"`; saved as `subject_hint` |
| `origin`      | Per item: `source` (default) or `user_belief`. Agent inference is rejected                       |
| `requestId`   | Optional UUID; pass one to be able to recover a lost reply                                       |

Items also accept dates. Use `YYYY` or `YYYY-MM` when the source is no more
precise. The occurrence timeline leaves such claims out; find them with
`knowledge_records` without a date filter.

For user quotes, pass the speaker's name as `attribution` and copy their words
from any message they sent during the current turn. Copy numbers and dates whole
and as written: neither `$1200` nor `$1` matches `$1,200`. A `user_belief` item
always needs the user's own words.

The whole save is refused when an item directly reverses its passage, such as “The
pump is running” against “The pump is not running.” The refusal names the item;
resubmit the supported claims.

For a workspace file, pass `attribution: { filePath, start_line, end_line }`, and
optionally `sha256` to pin a version. Knowledge checks the quote against those
lines and keeps the file as evidence. Pass `quoteOnly: true` to keep just the
quoted passage. The agent is instructed to use this option for automatic saves.
During a pre-compaction flush, Knowledge always keeps just the quote.

When a claim’s attribution starts with `Document:` and a space, you get a
`sourceCheck` in `knowledge_grep`,
`knowledge_lookup` and `knowledge_record` results. When the chat may use `read`,
Knowledge reads the file the quote came from through that tool and reports
`verified` (the quote is still on the lines it was saved from) or `changed` (it
isn't). Empty and whitespace-only files count as changed. A year quoted from a
date still matches if the date has the same year. When you save a quote, use a
complete name or number. For example, `ocl-guest` cannot stand for
`ocl-guest-east`.
Knowledge reports `unavailable` when the chat cannot read the file as requested,
the file is missing, the saved passage exceeds 16 KiB, or Knowledge has no
workspace file on record. If you cite just part of a saved quote, Knowledge
checks the corresponding lines in the original file. When it cannot tell which
lines they were, it reports `unavailable`.
For multiple citations, a changed passage takes precedence. Knowledge reports
`verified` only when it can check every citation and all still match.
Knowledge records the file for quotes saved with a `filePath` citation and for
files attached with `knowledge_attach_file`; bytes uploaded with
`knowledge_attach` carry no file path, so claims citing them report
`unavailable`. The saved quote stays available as what the source said when it
was saved.

The Knowledge Index lists these claims by ID. The agent uses `knowledge_record`
when available. It can also check claims with `knowledge_lookup` or
`knowledge_grep`. If an owner’s private chat has no way to retrieve records,
the agent gets the saved titles of listed document claims as unchecked snapshots.
General memory search and the attribution line of a saved
record identify the quote as an unchecked snapshot.
`knowledge_records`, `knowledge_timeline` and `knowledge_evidence_read` show saved
text without a check.
For a file already saved in Knowledge, use
`{ source: evidence.source, start_line, end_line }`.

To retry a save, pass the original `requestId` and identical input. To check
whether it was accepted, use `knowledge_mutation` with that ID. If an identical
retry reports a payload mismatch after an upgrade, use `knowledge_resume` with
that ID.

```json
{
  "attribution": "user in openclaw session 8f3a, 2026-10-19",
  "excerpt": "Use option B, it ships sooner.",
  "items": [
    {
      "text": "Chose option B because it ships sooner.",
      "kind": "decision",
      "subject": "Garden Pilot"
    }
  ]
}
```

What happens to each item:

- **Subject given.** An exact match on a page ID, title, or alias links the
  claim. Otherwise the claim is saved unlinked and reports `ambiguous` or
  `missing`.
- **No subject.** Knowledge looks in `about`, then the text, for exactly one
  entity page (person, company, concept, project, or deal). `infer_subject: false`
  turns this off for the item.
- **Exact repeat.** It returns `duplicate` with the existing ID. Text, kind,
  subjects, origin, dates, and owner must all match.

New claims are saved together with one receipt and cite the excerpt. The tool
never creates or changes pages. [Maintenance](/plugins/knowledge/maintenance) can
link unlinked claims later.

## Pages and body edits

`knowledge_save_page` creates or edits a page. Edits need the existing `id`,
`expectedRevision`, and `expectedHash`. `aliases`, `tags`, and `dependencies`
(at most 100 each) and `fields` replace their collections when supplied; an empty
collection clears, and omission preserves. Unknown authored frontmatter survives.
To cite lines of a source that is already saved, add
`{source, start_line, end_line}` to `attachments`, using the `source` ID from
`knowledge_record` evidence. Knowledge fills in the rest of the citation from the
saved source.

`knowledge_edit_body` changes one range of an active page body without
resending it:

- Read the relevant content windows with a consistent hash first.
- Supply `expectedVaultId`, `expectedRevision`, `expectedHash`,
  `expectedOntologyFingerprint`, the record ID, a new request UUID, and a reason.
- `start` is inclusive and `end` exclusive, in UTF-16 offsets over the full body
  (not frontmatter). Equal offsets insert; an empty replacement deletes.

A single body or replacement is limited to 48,000 characters. A complete record
can grow to 5,000,000 UTF-8 bytes, but page bodies have a smaller
[budget](#page-budgets).

## Page budgets

Page bodies have a size budget, counted in characters without frontmatter.

| Page      | Budget                                                      |
| --------- | ----------------------------------------------------------- |
| Hub       | 12,000 characters: one default `knowledge_record` body read |
| Any other | 24,000 characters: two default reads                        |

A page is a hub when at least 10 distinct current pages link to or from it, its
link count is at or above `pageBudgets.hubPercentile` (default 90), and the
partition has at least 20 current pages. Claims and typed relationships do not
count.

The budget applies to every tool that writes a page body:

- A write that makes a body **larger than before and larger than its budget** is
  rejected, and nothing is saved.
- A write that keeps a body the same size or smaller always succeeds.
- Claims, relationships, and `knowledge_remember` are never limited. A fact can
  always be saved as a claim.
- Direct edits on disk are not limited.

A rejection is a normal result with `state: "rejected"`. `message` says what to
do, and `budget.pages` lists each page that would exceed its budget:

| Field                            | Meaning                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------- |
| `currentChars`, `attemptedChars` | Body size before and after the rejected write                                                 |
| `budgetChars`                    | The page's budget                                                                             |
| `hub`                            | Whether the page is a hub, and the values used to decide                                      |
| `sections`                       | Up to six largest sections: `heading`, `level`, `start`/`end` offsets, size, subsection count |
| `sections[].candidates`          | Up to three connected pages that could take the section, with their remaining `headroomChars` |

Move content instead of deleting it. Extract a section to a listed candidate or a
new page, then read the page again and retry.

### Extract a section

`knowledge_extract_section` moves one heading section to another page:

```json
{
  "requestId": "<new UUID>",
  "expectedVaultId": "<observed vault UUID>",
  "expectedOntologyFingerprint": "<ontology fingerprint>",
  "source": { "id": "<page ID>", "expectedRevision": 89, "expectedHash": "<hash>" },
  "sectionStart": 41230,
  "destination": { "title": "OpenClaw release process", "type": "project" },
  "summary": "Releases are cut weekly from main; details moved to their own page.",
  "reason": "OpenClaw is over its page budget."
}
```

- `sectionStart` is the UTF-16 offset of the heading line, from a rejection's
  `sections` or a fresh full read. The section runs to the next heading of the
  same or a higher level.
- `destination` is either `{title, type, aliases?}` for a new page, or
  `{id, expectedRevision, expectedHash}` for an existing page connected to the
  source by a link or a typed relationship. The section is appended there.
- The source keeps the heading line, `summary`, and a link to the destination.
- Relative inline links are adjusted. The request is rejected if a link would
  break, such as a reference-style link whose definition stays behind. Rewrite
  such links as inline or `[[id|label]]` links first.
- Evidence cited in the section is copied to the destination; add more with
  `evidence`.
- Claims linked from the section also get the destination as an entity. They keep
  the source; remove it with `knowledge_annotate` `entities` if it no longer
  applies.
- The destination's own budget applies. If anything fails, nothing changes.

## Claims and relationships

Before authoring:

1. Read `knowledge_status` and `knowledge_ontology`; keep the vault ID and the
   ontology `fingerprint`. Resolve existing pages.
2. Save source files with `knowledge_attach`, or reuse evidence from another
   record. Verify line numbers and quotes against the source.
3. For relationships, supply a fresh lowercase UUID as `requestId`. For
   `knowledge_create_claim` it is optional; supply one if the receipt could be
   lost. Retry with the same ID and identical input.

```json
{
  "requestId": "<new UUID>",
  "expectedVaultId": "<observed vault UUID>",
  "expectedOntologyFingerprint": "<ontology fingerprint>",
  "title": "Release commitment",
  "body": "Alex committed to delivering the release on Friday.",
  "claim_kind": "commitment",
  "assertion_origin": "source",
  "attribution": "Alex, meeting transcript line 12",
  "entities": ["<project page ID>"],
  "dependencies": ["<meeting page ID>"],
  "owner": "<resolved person page ID>",
  "due_at": "2026-09-25",
  "evidence": [
    {
      "path": "<retained artifact path>",
      "sha256": "<observed hash>",
      "start_line": 12,
      "end_line": 12
    }
  ]
}
```

- Claim kinds: `fact`, `preference`, `decision`, `commitment`, `event`, `belief`.
  Origins: `source`, `user_belief`, `agent_inference`. Omit unknown owners and
  dates.
- `knowledge_create_relationship` uses the same inputs plus `from`, `to`, an
  ontology `label`, and optional ontology `fields`.
- `knowledge_annotate` adds metadata without changing assertion text or lifecycle:
  source page, identity uncertainty, attribution confidence, continuity links, or
  extra evidence. Identity candidates are set only here. `entities` and
  `addEvidence` are top-level siblings of `annotations`, not fields inside it.
  `entities: []` unlinks a claim.
- `knowledge_annotate` `aliases: { add, remove }` changes an active page's
  aliases. An identity alias such as `email:<address>` that another active page of
  the same type already has is rejected; merge the pages if they are one entity.
- An annotate call that changes nothing is rejected.
- Creates never overwrite an assertion. Use
  [corrections](/plugins/knowledge/corrections) for lifecycle changes.

A reused request ID with a changed payload or operation is rejected.

## Attachments

`knowledge_attach` saves original source files. Send sequential base64 chunks
of at most 48 KiB decoded, with a stable request UUID, filename, media type,
attribution, byte offset, and `final` flag. Files can be larger than one chunk.
Retry identical chunks after an interruption. The completed receipt
returns `evidence`; append it with `knowledge_save_page` `attachments`.

`knowledge_attachment({id, path, sha256, offset})` downloads an original
referenced by an authorized record, in chunks of at most 32 KiB decoded. Follow
`nextOffset` until it is `null`. No tool accepts an arbitrary host path. See
[Evidence files](/plugins/knowledge/evidence).

## Receipts, history, and recovery

A request with a stale revision or hash is rejected and creates no receipt. Read
the current record and submit a new request.

- A receipt without `state`, or with `state: "published"`, is a successful save.
  This holds even when `git` reports `pending` or `unavailable`.
- Complete receipts (`knowledge_mutation`, `knowledge_history`) add `requestId`,
  `path`, `at`, and the Git commit. `indexed: false` means the record becomes
  searchable at the next search.
- `knowledge_history` lists receipts and revisions. Pass a revision's `sequence`
  to read its text, and continue with `offset: content.nextOffset`.
- `knowledge_mutation` inspects one request. Use `includeFiles: false` for the
  receipt only. Files page 3 at a time; use `contentField` (`before`, `proposed`,
  or `displaced`) and `charOffset` to continue one text field.
- `knowledge_resume` finishes an interrupted save or retries its Git commit with
  the original request ID. It never overwrites a conflict.

## Ingestion and dates

- `knowledge_publish_batch`, `knowledge_verify`, and `knowledge_source_check`:
  see [Ingestion workflows](/plugins/knowledge/ingestion).
- `knowledge_timeline`: see [Retrieval and dates](/plugins/knowledge/retrieval#dates-and-chronicle).

## Live state

The Control UI refreshes on changes, on reconnect, and every 30 seconds while
visible. Status reports the private-partition watcher as `live`: `watching`,
`unavailable`, or `stopped`.
