# Identity and links

## Resolve before asking

When resolving many entities (a roster, a meeting's topics), resolve them all in
one pass before drafting and keep the results in a work file (name → record ID,
how it matched, confidence). Reuse that map; don't search the same name again.

Run in order and stop at the first clear answer. Never ask the user "who is X?"
when Knowledge or the source already says.

1. Use `knowledge_lookup` for a known record ID, stored title or declared alias.
   If the source has a stable account ID, look up
   its namespaced alias (`email:<address>`, `github:<login>`, `discord:<user id>`,
   `slack:<user id>`); one key on two pages means a duplicate. `found` is a candidate:
   confirm it with `knowledge_record({id, maxChars: 1000})`.
2. For a name without an exact key, or on `missing` or `ambiguous`,
   use `knowledge_grep` with the expected `type`
   and a small `limit` (about 5); try spelling variants and synonyms. A hit
   count is not an answer; confirm candidates with a summary read. Read a full
   body only for a page you will update, once.
3. Check retained sources and context: `knowledge_connections` (`claims`,
   `incoming`, `outgoing`, `dependents`). Use `knowledge_timeline({entity: id})`
   for dated records, or add `mode: "last_seen"` for the latest dated context.
4. Web research only when needed to settle identity or spelling, with public
   hints from steps 1–3. Never send
   private context to public search. Fold what you learn back into the page.
5. Ask only if ambiguity blocks a write, and ask with a hypothesis: what you
   searched, what you found, and a confirmable guess ("Is X the ops lead at
   Acme?"), with confirm / correct / skip. Otherwise leave the mention unresolved.

**Confident enough not to ask:** the page already states the role or relationship,
or three or more dated entries describe the same role.

**Hypotheses, not proof:** an email domain (`jane@acme.com` suggests Acme; check
the company page), a display name, a filled role field, repeated copies of one
assertion, an invite list. Keep ambiguous candidates separate.

- A handle or mononym can be a complete identity. For a genuinely unresolved one,
  set `identity: {status: "partial", context: "..."}`. Candidates need an
  observed page ID, basis and evidence, and are added to the saved page with
  `knowledge_annotate`; they do not merge pages.
- Add spelling variants and identity keys as aliases only after identity is
  confirmed. On an existing page, use `knowledge_annotate` with
  `aliases: {add: [...]}` and `addEvidence` citing the source; it keeps the other
  aliases and the body, so don't rewrite the page to add one. A rejection naming
  another page that has the key means a duplicate: merge, don't force it.
- Two pages confirmed as one entity: `knowledge_merge` (see `knowledge-correct`).
  A lookup with `redirectedFrom` found a merged page; use the returned ID.
- For chat authors, use provider-scoped stable author IDs across display-name
  changes. Don't create another profile for an already resolved handle.
- Source context, employment and speaker identity are distinct. A company name in
  a participant label does not establish `works_at`.

## When to create a page

When in doubt, don't. A missing page can be created later; a junk page wastes
attention and degrades search.

- **Person:** they took part (spoke, were addressed, or other evidence shows they
  were present), or you will likely deal with them again and the source says
  something substantive about them. An invite-list-only name gets no page.
- **Company, project or concept:** the source says something substantive about
  it (a decision, commitment, status update, plan or real discussion), or it is
  a reusable idea worth referencing again. A passing mention gets no page.
- **Never a page for:** a tool or platform merely used along the way; a garbled
  or unverified proper noun (write it in prose as `Name (unverified spelling)`);
  a low-confidence identification; bots or spam.
- **Sub-features and small workstreams** (one plugin, one PR) get a claim or a
  source note on the parent project, not a page.
- **Type:** pick the declared ontology type whose definition fits
  (`knowledge_ontology`), preferring a specific one when it exists. In the shipped
  ontology, ongoing initiatives (open-source projects, internal programs,
  workstreams) are `project`; organizations and the products they sell are
  `company`.
- Find before creating: search, then create only if nothing matches.

## Links

- Inside pages, link with wikilinks to observed paths or titles. These create
  References/Referenced-by navigation only. They are not typed relationships,
  `entities` or `dependencies`.
- An authored source → entity link gives the entity a derived backlink. The
  entity's way back to the source is its source note
  ([source notes](source-notes.md)), not a page link.
- Link the source to every identified entity that has a page. Never
  link a garbled name or a low-confidence guess: a wrong link pollutes the graph
  more than a missing one.
- Never hand-write References/Referenced-by lists. Never guess an ambiguous link
  target; use the observed path.
