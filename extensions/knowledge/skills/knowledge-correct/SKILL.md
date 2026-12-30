---
name: knowledge-correct
description: Correct or withdraw specific saved Knowledge claims, explicit relationships, or pages at the user's request, preserving provenance and inspecting affected knowledge. Use when the user changes a previous assignment or preference, lifts a hold, retracts a statement, or refers to a Knowledge record; not automatic contradiction resolution or physical erasure.
---

# Correct saved knowledge through agent tools

Read [setup](references/setup.md) first. Read the rest only when a step needs
it, and don't reread one after compaction unless you are about to use it:
[assertions](references/assertions.md) for claim and relationship fields,
[publish](references/publish.md) and [subject pages](references/profiles.md) for
page prose, [sources](references/sources.md) for retaining a user's statement,
[recovery](references/recovery.md) for any uncertain, rejected or conflicting
write, and [verify](references/verify.md) for readback.

## Identify the owning record

Use a supplied structured record/claim ID and revision as the primary target,
not just its display label. Read `knowledge_record` with metadata and evidence;
confirm its current revision/hash. A referenced revision that changed requires
rereading and reconciling the request, not silently acting on a new assertion.
When the user changes a prior assignment or other standing fact, find the active
claim for that subject and task. On subsequent changes, target the latest active
replacement. Without an exact reference, search and inspect candidates. If none
matches or several still fit, ask which claim they mean. Saving the update as a
new claim would leave both answers current.

Distinguish an erroneous saved assertion from an unsupported answer, conflicting
source statements, and a fact that changed over time. Contradiction alone does
not authorize supersession; the one non-user case is a standing statement its own
holder explicitly replaced, including a hold they now lift for the same task
([assertions](references/assertions.md#before-creating-reuse-or-reconcile)). Do not manufacture a stored “guard fact” when no
record exists or treat a retraction as evidence for its opposite. For an all-clear, retain the new statement as evidence of the lift; the old hold is not evidence that it ended.
<!-- On ecf62e75dd88, current search returned the Orchid hold even after its all-clear was saved separately. -->

## Apply the right operation

- **Claim or explicit relationship correction:** call `knowledge_correct` with
  one target, a reason and a replacement. Copy the selected `knowledge_grep`
  hit's `correctionRef` unchanged. For an exact target without a reference,
  use `knowledge_record` for `id`, revision and hash, and `knowledge_status`
  for the vault and ontology fingerprint. Pass `id`, `expectedRevision`,
  `expectedHash`, `expectedVaultId` and `expectedOntologyFingerprint` together.
  Knowledge generates the request ID.
  To recover across calls after an interruption, supply a fresh UUID up front
  and reuse it with identical input. The operation supersedes the original and
  publishes the replacement together.
  - Read the saved document with `knowledge_record` and `includeEvidence: true`.
    If the citation has a `source` ID, cite the supporting lines with
    `{kind: "claim", body, evidence: [{source, start_line, end_line}]}`.
    This keeps subject links. Otherwise copy the full citation without
    `excerpt`, `excerptTruncated` or `verified` and include `entities` to keep links.
    Keep a passage’s own `attribution` if it differs from the document’s.
    The claim kind and assertion origin carry over by default.
    Supply the saved fields the tool names, using the new values supported by
    the source. Set `due_at` only for a commitment's deadline. Only if the source
    removes it, omit the date and send `clear: ["due_at"]` in the replacement.
  - For a plain statement from the current user, use
    `{kind: "claim", userExcerpt: "..."}` with up to 500 verbatim characters.
    Knowledge verifies the quote and saves it as a direct statement with the
    same claim kind and subject links. A deadline in fact text stays in the
    quote, without extra fields. Use a body and evidence for beliefs or
    saved structured fields such as an owner or commitment deadline.
  - For an event date alone, use `{kind: "claim", occurred_at: "YYYY-MM-DD"}`.
    This keeps the text and citations.
  - For other changes, use the same kind's create fields without inner fences.
    To reuse authored text, start at `offset: 0` and follow `nextOffset`.
- **Replaced by a claim that already exists:** call `knowledge_supersede` with
  the existing claim as `by` and the earlier claims' fences in `superseded`
  instead of correcting, which would write a duplicate of the replacement. The
  claims must share a linked page. Undo a mistaken supersession with the same
  call and `undo: true`.
- **Withdrawal without a replacement:** call `knowledge_withdraw` with the
  exact ID, revision/hash, reason and vault UUID. It accepts pages, claims and
  explicit relationships. An edge is identified by its own ID, not its endpoint
  pair. It preserves original evidence/history and is not file deletion.
- **Page prose correction:** use ordinary revision-fenced `knowledge_save_page`
  or `knowledge_edit_body`, changing only the text the correction affects and
  preserving unrelated authored material, sources and every other citation.
  Rewrite the affected State topic so it reads as current; don't append a
  dated correction section to an entity page. Page corrections are
  revisions, not replacement entity identities.
- **Two pages for one entity:** call `knowledge_merge` with the surviving page,
  the duplicate, both pages' current revision/hash and a reason. Keep the page
  with the fuller identity (real name, more connections) as the survivor; pass
  `title` to rename it and `body` when the combined page should say more than
  the survivor's current prose. The duplicate's ID, title, aliases, claims,
  relationships and links then resolve to the survivor; nothing is corrected one
  by one. To undo a mistaken merge, call `knowledge_merge` with `undo: true`, a
  new request ID, a reason, and current revision/hash for `survivor` and `absorbed`.

When the basis for a claim changes, set `assertion_origin` to `source` for a
direct statement, `user_belief` for the user's belief or `agent_inference`
for a conclusion drawn from retained premises.

## Resolve a handle or mistaken identity

Use `knowledge-entities` to find and read the handle profile, the established
person and their connected records. Retain the user's exact identification as
evidence. Update supported aliases and identity context on the existing pages;
preserve unrelated content and describe the connection to the established person.
Use that person's existing ID for future enrichment. When the handle already has
its own page, merge it into the established person's page with `knowledge_merge`
instead of writing a pointer page, withdrawing it, or correcting its claims one by
one. Merge only on identity evidence (the user's statement, a self-introduction, a
shared stable account ID), never on name similarity. `mergeCandidates` from
`knowledge_status({view: "diagnostics"})` lists pages to check, not pages to merge.
Retain the identity evidence with `knowledge_attach` and pass it as `evidence`.

Inspect affected prose, claims and relationships, including source notes, within the correction
scope. Correct mistaken attribution and unresolved identity where the new evidence
supports it, using the page/assertion operations above; preserve source labels,
verbatim quotes, event dates and correction provenance. A confirmed author identity
does not independently verify that author's factual claims.

Changes go through these tools, not manual Markdown edits, browser forms, SQL,
or separate “create then withdraw” calls. No additional approval ritual applies
to an unambiguous user-authorized correction. Follow
[recovery](references/recovery.md) for retries and conflicts; a receipt in accepted/conflict state is not a completed repair.

## Inspect propagation and report honestly

The receipt's `impact.items` identifies known scoped direct/transitive dependents
at acceptance. It does not update them. Read affected records by exact ID and
inspect their evidence. Repair only supported changes within the request's scope;
do not blindly replace dependency IDs or source quotes with the new claim.
Records depending on an inactive assertion are withheld from current discovery
until repaired; exact record/history inspection remains available.

Search for plausible prose copies as a supplementary check. Search misses,
unlinked prose, hidden scopes and incomplete indexes prevent a universal “all
copies fixed” promise. Do not alter unrelated memory or identity systems as an
automatic consequence of a Knowledge correction.

Read back the original and replacement (or withdrawn target), verify lifecycle
and evidence, and verify current lookup excludes the old assertion. Reply with
the receipt/request ID, affected record IDs, the correction/retraction reason,
and repaired versus unresolved dependencies. Mention retained history only when
relevant; never promise erasure from originals, exports or backups.
