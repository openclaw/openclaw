---
summary: "Correct, withdraw, supersede, merge, and unmerge Knowledge records while preserving originals and history"
read_when:
  - A saved Knowledge claim or relationship is wrong and needs replacing
  - Earlier Knowledge claims are replaced by a claim that already exists, such as status snapshots by their outcome
  - You need to retract a Knowledge record without deleting history
  - Two Knowledge pages turn out to describe the same person or entity
title: "Knowledge corrections and merges"
sidebarTitle: "Corrections and merges"
---

Fix, replace, withdraw, or merge saved records. Part of the
[Knowledge plugin](/plugins/knowledge) guide.

Only agents can make these changes. Ask the agent, or use the `knowledge-correct`
skill.

## Correct a claim or relationship

Find the active claim or relationship with `knowledge_grep`. If several
results still fit, ask which one to change. Copy the selected hit's
`correctionRef` unchanged into `knowledge_correct`. If the record has changed since the
search, read it again before deciding whether the correction applies.

You can also identify the target with `id`, `expectedRevision`, `expectedHash`,
`expectedOntologyFingerprint` and an optional `expectedVaultId`. Use only
one form per request.

Include a nonblank `reason` and a same-kind `replacement`. Knowledge generates
a `requestId` and returns it in the receipt. To recover across calls if the reply
is lost, supply a fresh lowercase UUID up front and reuse it with the same input.

- To correct a claim from a saved document, read the source page with
  `knowledge_record` and `includeEvidence: true`. If the citation has a `source`
  ID, send it with the supporting lines in
  `{kind: "claim", body, evidence: [{source, start_line, end_line}]}`.
  Otherwise copy the full citation into `evidence`, including `path` and `sha256`.
  Omit `excerpt`, `excerptTruncated`, and `verified`. Include `attribution` on a
  citation if the passage credits a different speaker. Supply the claim’s
  `attribution` if the citations lack a common one. The title defaults to the claim
  text. Knowledge keeps `claim_kind` and `assertion_origin` by default.
  Set `assertion_origin` if the basis changes, for example when a document
  confirms an earlier inference. Include `due_at` only for a commitment's deadline.
  A fact's deadline stays in its text.
  Compact citations keep subject links. With full citations, include `entities`
  to retain them. Both forms keep `valid_from`, `valid_until` and `expires_at`
  unless you supply new values or list the fields in `clear`.

- For a claim date change, send
  `{kind: "claim", occurred_at: "2025-02-03"}`. Knowledge keeps the other fields and
  the citations. To change the citations too, supply the complete `evidence` array with
  full SHA-256 digests.
- To replace a claim with the current user's words, send
  `{kind: "claim", userExcerpt: "..."}` with one verbatim passage of up to
  500 characters. It must appear in the current user message. The new claim
  keeps the original kind, subject links, validity dates and expiry. The
  original statement keeps its occurrence date, source page, meeting event
  marker, speaker assessment and links to earlier statements.
  The verified quote supplies the new evidence. A deadline in fact text can
  use this form too; send only `kind` and `userExcerpt`, with the date in the quote.
  Use a full replacement to change those dates, correct a belief or supply other fields
  such as a commitment deadline, owner or dependencies.
- For any other change, supply the complete claim or relationship replacement
  using its create fields.

If a claim replacement would drop saved fields, Knowledge lists them and leaves
the original current. Retry with the supported values. For a commitment, set
`due_at` to the new deadline. If the source explicitly removes the deadline,
omit the date and include `clear: ["due_at"]` in the replacement with the body
and evidence.

The target must be a valid active (or expired) claim or explicit relationship.
The replacement cannot depend on the original or its dependents.

The original keeps its content and evidence and gets a new revision with
`lifecycle: superseded`, `superseded_by`, and `lifecycle_change: {reason, at,
actor, request_id}`. The replacement is a new record at revision 1 with
`supersedes`. If the
replacement is already saved, [supersede](#supersede-claims-by-an-existing-claim)
by it instead.

To change page text, use `knowledge_save_page` or `knowledge_edit_body` instead.

## Withdraw a record

`knowledge_withdraw` takes `requestId`, `id`, `expectedRevision`,
`expectedHash`, `reason`, and an optional `expectedVaultId`. It retracts one
page, claim, or explicit relationship, including a superseded record or one with
validation findings.

Withdrawal is not erasure. Originals, evidence, history, Git, exports, and
backups keep their content. There is no unwithdraw.

## Supersede claims by an existing claim

`knowledge_correct` writes a new replacement. When the replacement already
exists, for example a series of CI and review snapshots about one PR followed by
the claim that it merged, use `knowledge_supersede` instead so no duplicate is
written:

- `knowledge_supersede` takes `requestId`, a nonblank `reason`, an optional
  `expectedVaultId`, `by: {id, expectedRevision, expectedHash}` (the claim that
  replaces them), and `superseded`: 1 to 25 `{id, expectedRevision,
  expectedHash}` fences of the earlier claims. Use the replacement's record ID
  for `by.id`, not its `requestId`.
- `by` must be a current claim in the caller's scope: active, not expired, and
  not hidden by an unavailable dependency. Each earlier claim must be an active
  claim, listed once, other than `by`, and share at least one linked page
  (`entities` or source page) with `by`. Link them first with
  `knowledge_annotate` if needed.
- Each earlier claim keeps its text, evidence, attribution, and history and gets
  a new revision with `lifecycle: superseded`, `superseded_by`, and
  `lifecycle_change`. `by` is not rewritten. The receipt has
  `operation: "supersede"`, `replacementId`, the dependents in `impact`, and
  one `items` entry per superseded claim.

To undo a supersession, call `knowledge_supersede` again with `undo: true`, the
same `by`, and the superseded claims' current fences (from the receipt's
`items` or `knowledge_record`). Each claim becomes active again without
`superseded_by`; its `lifecycle_change` records the undo reason. The receipt has
`operation: "unsupersede"`. Undo applies only to supersessions this tool made;
for a claim replaced by `knowledge_correct`, correct or withdraw the
replacement instead.

## Impact and visibility

Agent receipts for corrections, withdrawals, and supersessions return the
changed records and `impact`; the complete receipt from `knowledge_mutation`
also includes `operation`, `targetId`, `replacementId` (for corrections and
supersessions), and `reason`. `impact.items` lists authorized direct and
transitive dependents through `dependencies`, `entities`, `owner`, and
relationship endpoints. Knowledge does not repair these records. Inspect and fix them
yourself.

Inactive records and their dependents are left out of lookup, search, connections, and
counts. To see them, use `knowledge_records({lifecycle: "all"})` or read the exact record
or its history. Historical lookup and search include superseded records, never withdrawn
ones. A page hidden by an inactive dependency can still be edited by exact ID.

## Recovery and safeguards

After a lost response, repeat the exact request with the original `requestId`
or use `knowledge_resume`. If you don’t have the ID, check the record and its
history first. A different payload under the same ID is rejected. A conflict
blocks reads of the record until it is reviewed and keeps both versions.

Restoring an old Markdown file cannot bring back a withdrawn or superseded record. That
protection is stored in `state.sqlite`, so back it up together with the vault.

## Merge duplicate pages

When two pages of the same type are confirmed to be one entity (the user said so
or a source states it), merge them instead of correcting each claim:

- `knowledge_merge` takes `requestId`, `reason`, `survivor: {id,
  expectedRevision, expectedHash}`, `absorbed: {id, expectedRevision,
  expectedHash}`, and optional `title`, `body`, and identity `evidence`.
- The absorbed page stays on disk with `lifecycle: merged` and `merged_into`.
  Records that name it are not rewritten; every read resolves the reference to
  the survivor.
- The survivor gains the absorbed title and aliases, tags, evidence, and fields
  it lacks. Its own field values win; conflicts are reported. Bodies are never
  merged automatically; supply `body` to write a combined one. A combined body
  is subject to the [page budget](/plugins/knowledge/tools#page-budgets).
- New writes that reference a merged page are rejected with the survivor's ID.
- Chains resolve up to 8 hops to an active page. Cycles, dead ends, and longer
  chains are invalid, and records that name them are hidden.

Use `undo: true` with a new request ID, reason and fresh fences for both pages to restore the absorbed page.
Undo removes what the merge added, but keeps later edits and does not revert a title or body.

`knowledge_status({view: "diagnostics"})` reports `mergeCandidates`: pages of one
type that share a namespaced identity alias such as `discord:<id>` or `email:<address>` (strong) or
an exact normalized title (weak). Confirm identity before merging; never merge on
name similarity alone. Automatic merging, merging claims or relationships, and
merging across types are not supported.
