---
summary: "Knowledge record format, structured claim fields, the default ontology, local ontology extensions, and Markdown links"
read_when:
  - You are reading or editing Knowledge Markdown files directly
  - You want to extend the Knowledge vocabulary with your own page or relationship types
  - You need to know how wikilinks, backlinks, and filenames work in a Knowledge vault
title: "Knowledge records and ontology"
sidebarTitle: "Records and ontology"
---

The on-disk record format, the vocabulary that types it, and how links resolve.
Part of the [Knowledge plugin](/plugins/knowledge) guide.

## Records

Each page, claim, or relationship is one UTF-8 Markdown file that starts with a
closed `---` YAML 1.2 frontmatter block. Every record has:

- `format: knowledge-record-v1`, an opaque `id`, and a positive integer
  `revision`.
- `kind: page | claim | relationship`, `title`, and `recorded_at`/`updated_at`
  UTC timestamps.
- A store-owned `scope`; see
  [Partitions](/plugins/knowledge/stores-and-access#partitions).
- `lifecycle: active | superseded | withdrawn | merged`. There is no candidate or
  approval state.
- Optional `aliases`, `tags`, and stable-ID `dependencies`.

Identity comes from the `id`, never from the filename, title, or alias. Unknown
frontmatter is kept. Exact lookup returns no record for a duplicate ID. Files with
invalid YAML or ontology data stay on disk and appear in diagnostics.

### Pages

A page has a domain `type` and ontology-defined `fields`. Without a declared
type, its path classifies it. Entity types (person, company, project, and others)
are pages. A
project's optional `fields.status` is `active`, `paused`, `completed`, or
`cancelled`, independent of record lifecycle.

### Claims

A claim has `claim_kind` (`fact`, `preference`, `decision`, `commitment`,
`event`, `belief`), `assertion_origin` (`source`, `user_belief`,
`agent_inference`), `attribution`, nonempty evidence, and the claim text as its
body. Optional `entities` reference page IDs. Unresolved speakers stay as
attribution text, never invented entity IDs.

### Relationships

A relationship has `from`, `to`, a declared ontology `label`, attribution, and
nonempty evidence. Both endpoints must be pages of permitted types. Relationships
are stored as one directed edge and traversed in both directions.

### Optional assertion fields

| Field                       | Applies to          | Meaning                                                     |
| --------------------------- | ------------------- | ----------------------------------------------------------- |
| `occurred_at`               | Claim               | Known day or timestamp of the source event or statement     |
| `claim_occurrence`          | Claim               | Tagged partial period and verified correction provenance    |
| `owner`                     | Commitment claim    | Known owner page ID; omit if unknown                        |
| `due_at`                    | Commitment claim    | Source due date or timestamp; never schedules work          |
| `valid_from`, `valid_until` | Claim, relationship | UTC validity interval, inclusive start and exclusive end    |
| `expires_at`                | Claim, relationship | UTC instant after which the assertion leaves active results |

A tool input of `occurred_at: "2025-01"` writes a `claim_occurrence` block with
`format: knowledge-occurrence-v1` and `period: "2025-01"`. A year-only event
uses a quoted `YYYY` period. A date-only correction can also retain
`originalPeriod`, which requires `citation` (the passage key) and
`excerptSha256`. Keep the source precision when editing a vault by hand.

The stored `occurred_at` and `due_at` fields accept a real `YYYY-MM-DD` date or a
timestamp with seconds and an explicit `Z` or numeric offset. No midnight or time zone is
inferred. Validity and expiry accept UTC timestamps. Unknown values must be
omitted, not empty strings. Expired, not-yet-valid, and ended assertions leave
active lookup, search, and connections; occurrence and due dates do not affect
eligibility.

### Lifecycle and merge metadata

`knowledge_correct` and `knowledge_withdraw` write `supersedes`,
`superseded_by`, and `lifecycle_change: {reason, at, actor, request_id}`.
`knowledge_merge` writes `lifecycle: merged` and `merged_into` on the absorbed
page and `merged_from` on the survivor. You cannot set these fields yourself. See
[Corrections and merges](/plugins/knowledge/corrections).

### Automatic recall block

An active record may carry a service-written `recall` block:

```yaml
recall:
  summary: "The short text approved for automatic prompt injection."
  triggers: ["standing preference", "recurring phrase"]
  importance: 8
  projects: ["github.com/example/project"]
  approved_by: owner-private
  approved_at: 2026-09-28T18:30:00.000Z
```

`summary` (1–500 characters) is the only text this block can supply.
[Recall from your messages](/plugins/knowledge/memory-provider#recall-from-your-messages) uses verified quotes separately.
`triggers` holds at most 20 phrases of 1–100 characters without newlines,
semicolons, or pipes. `importance` is 1–10. `projects` holds at most 20 host
project keys without newlines or angle brackets. An invalid block produces an
`invalid-recall` diagnostic and is never injected. See
[Automatic recall](/plugins/knowledge/memory-provider#automatic-recall).

### Displayed author

The UI shows "Saved by" when an agent saved the current revision. Operator saves,
external edits, and imports have no byline.

## Ontology

Without `ontology.yaml`, a store's private partition uses the shipped
`knowledge-default@1.0.0` vocabulary. To extend it, add a manifest at
`private/ontology.yaml`:

```yaml
format: knowledge-ontology-v1
name: research
version: 1.0.0
description: Local research vocabulary
extends: knowledge-default
definitions:
  - name: researcher
    label: Researcher
    description: A person conducting research
    kind: page
    primitive: entity
    directory: researchers/
    aliases: [person]
    fields:
      - name: specialty
        label: Specialty
        type: string
        required: true
        values: [ecology, history]
  - name: investigates
    label: Investigates
    description: A researcher investigates a project
    kind: relationship
    directory: relationships/
    fields: []
    from_types: [researcher]
    to_types: [project]
```

Other local manifests live under `ontologies/` in the same partition. `extends`
resolves by manifest name, not path or URL. An active manifest does not load if
it is malformed, has a missing dependency, a duplicate name, or a cycle, or
extends more than eight levels.

### Composition rules

- One parent per manifest. Precedence is child, then borrowed, then nearest
  parent, then earlier ancestors.
- An override replaces the whole definition; nothing is deep-merged.
- `directory` is the primary filing location. Filing elsewhere is a diagnostic,
  not an error.
- `aliases` widen queries in both directions. They do not rename records, widen
  endpoint constraints, or mean "subtype of".
- Page and relationship names share one namespace. You cannot change an inherited
  name's kind.
- Omitted relationship endpoint constraints allow any page type; nonempty
  `from_types`/`to_types` restrict exact type names.
- Primitives (`entity`, `media`, `temporal`, `annotation`, `concept`) group types
  for display. They add no fields or behavior.
- `behaviors: {extractable, expert_routing}` are declarations only and start
  nothing.
- `fields` support `string`, `number`, `boolean`, and string-array values, with
  optional `required` and string enumerations.

Selective borrowing reads only a donor's own declarations:

```yaml
borrow_from:
  - ontology: research-library
    types: [researcher]
    relationships: [investigates]
```

Requested definitions that do not exist are rejected. Prefer donors that do not
overlap.

### Default vocabulary

The default ontology has 19 page types and 19 relationships.

| Page type       | Category   | Notes                                             |
| --------------- | ---------- | ------------------------------------------------- |
| `person`        | Entity     | Optional `role`                                   |
| `company`       | Entity     | Query alias `organization`                        |
| `media`         | Media      |                                                   |
| `tweet`         | Media      | Vocabulary only; no social connector              |
| `social-digest` | Temporal   | Vocabulary only; no scheduled digest              |
| `analysis`      | Media      |                                                   |
| `atom`          | Annotation | A page, not a substitute for claims               |
| `concept`       | Concept    |                                                   |
| `source`        | Media      | Optional canonical and snapshot provenance fields |
| `deal`          | Temporal   | Vocabulary only                                   |
| `email`         | Temporal   | Vocabulary only; no email connector               |
| `slack`         | Temporal   | Vocabulary only; no Slack connector               |
| `meeting`       | Temporal   | Optional `occurred_at` string                     |
| `conversation`  | Temporal   |                                                   |
| `writing`       | Media      |                                                   |
| `project`       | Concept    | Optional `status`                                 |
| `note`          | Concept    | No automatic retyping                             |
| `event`         | Temporal   |                                                   |
| `diary`         | Temporal   | No journaling automation                          |

Relationships: `partner_of`, `relates_to`, `mentions`, `discusses`, `owes_to`,
`awaiting_reply_from`, `founded`, `works_at`, `invested_in`, `advises`,
`sourced_from`, `derived_from`, `supersedes`, `redirects_to`, `attended`,
`authored`, and `attributed_to` have unrestricted endpoints. `leads` (person →
project) and `supports` (company → project) are constrained. A relationship name
implies no inverse edges, inference, redirection, or lifecycle change.

All shipped fields are optional; extensions can require fields.

### Fingerprints

The fingerprint identifies the active definitions. Saving a claim or relationship
requires the current fingerprint, so read it again after you change the ontology.

## Filenames and links

New records get a title-based filename in the ontology's directory, such as
`people/ada-lovelace.md`. Renaming a file keeps the record's identity. Read the
record again before editing it, because its revision can change.

Inside saved pages:

- `[[path/to/page|Label]]`, `[[Title]]`, `[[Alias]]`, and relative Markdown `.md`
  links resolve within the partition. Wikilink paths may omit `.md`. Links to a
  merged page resolve to its survivor.
- In Markdown links, write `#` in a filename as `%23`: `plan%23v2.md` targets
  `plan#v2.md`.
- Ambiguous and missing targets stay unlinked and appear in diagnostics.
- Links in code, image destinations, raw HTML, and generated
  `<!-- backlinks:start --> … <!-- backlinks:end -->` sections are ignored.
- Raw HTML is escaped, and HTML comments are not rendered.

A Markdown link is navigation, not evidence of a typed relationship.
