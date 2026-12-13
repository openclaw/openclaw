import { defineFeatureContract } from "openclaw/plugin-sdk/feature-contract";
import { Type } from "typebox";
import {
  AttachInput,
  AttachFileInput,
  AttachOutput,
  AttachmentInput,
  AttachmentOutput,
} from "./attachment-contract.js";
import { EditBodyInput } from "./body-edit-contract.js";
import {
  TimelineInput,
  DayInput,
  SinceInput,
  LastSeenInput,
  ChronicleOutput,
  LastSeenOutput,
  TemporalFilters,
} from "./chronicle-contract.js";
import { ConnectionsInput, ConnectionsOutput } from "./connections-contract.js";
import { EvidenceReadInput, EvidenceReadOutput } from "./evidence-read-contract.js";
import {
  ReconcileEvidenceInput,
  ReconcileEvidenceOutput,
} from "./evidence-reconciliation-contract.js";
import {
  BatchToolInput,
  SourceCheckInput,
  SourceCheckOutput,
  VerifyInput,
  VerifyOutput,
} from "./ingestion-contract.js";
import {
  RecordInput,
  RecordOutput,
  OntologyInput,
  OntologyOutput,
  CardSummary,
  Summary,
} from "./inspection-contract.js";
import { SCRIBE_ASSESSMENT_LIMITS as limits } from "./limits.js";
import { MaintenanceStatus } from "./maintenance-contract.js";
import {
  MemoryImportProgressInput,
  MemoryImportProgressOutput,
} from "./memory-import-progress-contract.js";
import { text } from "./model.js";
import {
  AnnotateInput,
  ExtractSectionInput,
  SavePage,
  ClaimInput,
  RelationshipInput,
  CorrectToolInput,
  WithdrawInput,
  MergeInput,
  UnmergeInput,
  SupersedeInput,
  RecallInput,
  Receipt,
  HistoryEntry,
  GitStatus,
  requestId,
} from "./mutation-contract.js";
import { HUB_PAGE_BUDGET_CHARS, PAGE_BUDGET_CHARS } from "./page-budget.js";
import { QueryFreshness } from "./query-freshness.js";
import { RecentInput, RecentOutput } from "./recent.js";
import { RelinkInput, RelinkOutput } from "./relink-contract.js";
import { conversationTools, RememberInput, RememberOutput } from "./remember-contract.js";
import { SearchInput, SearchOutput, LookupInput, LookupOutput } from "./retrieval-contract.js";
import { ScribeCheckpointInput, ScribeCheckpointOutput } from "./scribe-checkpoint-contract.js";
import { SessionActivityInput, SessionActivityOutput } from "./session-activity.js";
import {
  AgentProxyInput,
  GrantChangeInput,
  StoreState,
  StoresChangeInput,
  StoresChangeOutput,
  StoresSnapshot,
} from "./stores-contract.js";
import { TextWindowInput, TextWindowContent, RecoveryContent } from "./text-window-contract.js";
import {
  LeanChronicleOutput,
  LeanEvidenceReadOutput,
  LeanLastSeenOutput,
  LeanLookupOutput,
  LeanOntologyOutput,
  LeanReceipt,
  LeanRecordOutput,
  LeanRecordsOutput,
  LeanRememberOutput,
  LeanSearchOutput,
  LeanSourceCheckOutput,
  LeanStatusOutput,
  LeanVerifyOutput,
  LeanConnectionsOutput,
  AgentConnectionsInput,
  AgentRecordInput,
} from "./tool-result-contract.js";

const empty = Type.Object({}, { additionalProperties: false });
const issue = Type.Object({ path: text(500), code: text(80), message: text(1000) });
const record = CardSummary;
const chars = (n: number) => n.toLocaleString("en-US");
const BUDGET_NOTE = ` Page bodies have a size budget: ${chars(HUB_PAGE_BUDGET_CHARS)} characters for hub pages (the most-linked pages), ${chars(PAGE_BUDGET_CHARS)} otherwise. Growth past it returns a receipt with state=rejected and budget (sizes, hub degree, largest sections, connected candidates) and saves nothing; same-size and shrinking edits always succeed. Extract sections with knowledge_extract_section; claims are never limited.`;
const issues = Type.Array(issue, { maxItems: 1000 });
const MergeCandidate = Type.Object(
  {
    type: text(64),
    key: text(200),
    strength: Type.Union([Type.Literal("identity-key"), Type.Literal("title")]),
    pages: Type.Array(
      Type.Object({ id: text(96), title: text(200) }, { additionalProperties: false }),
      { maxItems: 100 },
    ),
  },
  { additionalProperties: false },
);
const StatusOutput = Type.Object(
  {
    service: Type.Literal("knowledge"),
    phase: Type.Union([
      Type.Literal("read-only-explorer"),
      Type.Literal("page-editor"),
      Type.Literal("structured-writes"),
    ]),
    limits: Type.Object({
      recordBytes: Type.Integer(),
      bodyInputChars: Type.Integer(),
      textPageChars: Type.Integer(),
      recordResponseBytes: Type.Integer(),
    }),
    backendRevision: text(80),
    instanceId: text(80),
    startedAt: text(40),
    checkedAt: text(40),
    snapshot: Type.Optional(text(64)),
    vault: text(80),
    agent: text(80),
    store: StoreState,
    message: Type.Optional(text(300)),
    scope: text(80),
    writesEnabled: Type.Boolean(),
    live: Type.Union([
      Type.Literal("stopped"),
      Type.Literal("watching"),
      Type.Literal("unavailable"),
    ]),
    records: Type.Integer(),
    validRecords: Type.Integer(),
    definitions: Type.Integer(),
    ontologyAvailable: Type.Boolean(),
    ontologyFingerprint: text(64),
    issues: Type.Integer(),
  },
  { additionalProperties: false },
);
const RecordsInput = Type.Object(
  {
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    kind: Type.Optional(
      Type.Union([Type.Literal("page"), Type.Literal("claim"), Type.Literal("relationship")]),
    ),
    includeCards: Type.Optional(Type.Boolean()),
    includeEndpoints: Type.Optional(Type.Boolean()),
    ...TemporalFilters,
    assertionOrigin: Type.Optional(text(30)),
    type: Type.Optional(text(64)),
    query: Type.Optional(text(200)),
    lifecycle: Type.Optional(Type.Union([Type.Literal("active"), Type.Literal("all")])),
  },
  { additionalProperties: false },
);
const RecordsOutput = Type.Object({
  records: Type.Array(record, { maxItems: 100 }),
  endpoints: Type.Optional(Type.Array(Summary, { maxItems: 200 })),
  total: Type.Integer(),
  offset: Type.Integer(),
  nextOffset: Type.Union([Type.Integer(), Type.Null()]),
  freshness: QueryFreshness,
  facets: Type.Optional(
    Type.Object({
      kinds: Type.Record(Type.String(), Type.Integer()),
      origins: Type.Record(Type.String(), Type.Integer()),
    }),
  ),
});
// Agent tool inputs select data, never response shape: the UI-only *_detail
// operations keep the presentation options.
const AgentRecordsInput = Type.Omit(RecordsInput, ["includeCards", "includeEndpoints"], {
  additionalProperties: false,
});
// Agent tools return a lean projection by default (see tool-results.ts); every
// other caller, and an agent asking for full detail, gets the complete output.
const receipt = Type.Union([LeanReceipt, Receipt]);
const chroniclePage = Type.Union([LeanChronicleOutput, ChronicleOutput]);
const lastSeen = Type.Union([LeanLastSeenOutput, LastSeenOutput]);
const status = Type.Union([LeanStatusOutput, StatusOutput]);
const HistoryListInput = Type.Object(
  {
    id: Type.Optional(text(96)),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
  },
  { additionalProperties: false },
);
const HistoryListOutput = Type.Object({
  git: GitStatus,
  entries: Type.Array(HistoryEntry, { maxItems: 50 }),
  mutations: Type.Array(Receipt, { maxItems: 50 }),
  nextOffset: Type.Union([Type.Integer(), Type.Null()]),
});
const RevisionInput = Type.Object(
  { sequence: Type.Integer({ minimum: 1 }), ...TextWindowInput },
  { additionalProperties: false },
);
const RevisionOutput = Type.Object({
  raw: Type.Union([text(65536), Type.Null()]),
  content: Type.Union([TextWindowContent, Type.Null()]),
});
const DiagnosticsOutput = Type.Object({
  issues,
  total: Type.Integer(),
  truncated: Type.Boolean(),
  checkedAt: text(40),
  mergeCandidates: Type.Optional(Type.Array(MergeCandidate, { maxItems: 100 })),
});
export const contract = defineFeatureContract({
  pluginId: "knowledge",
  operations: {
    timeline: {
      kind: "query",
      description:
        "List records by structured date. Filter by entity, since/until, order, or group=source. Default timeField is occurred_at; use recorded_at/updated_at for Knowledge changes or due_at for commitments. For events since a date use since and order=asc. mode=day takes date, optional week (Monday–Sunday) and timezone; date-only events stay on their authored day. mode=last_seen takes entity and optional occurredOnOrBefore; a mention is not proof of contact and null means no eligible dated record. Use knowledge_records for month/year-only claims. Follow nextOffset with unchanged filters and snapshot.",
      // The selected-agent proxy calls service operations by name, without tool selectors.
      direct: { input: TimelineInput, output: ChronicleOutput },
      input: Type.Object(
        {
          ...TimelineInput.properties,
          mode: Type.Optional(Type.Union([Type.Literal("day"), Type.Literal("last_seen")])),
          date: Type.Optional(DayInput.properties.date),
          week: DayInput.properties.week,
          timezone: DayInput.properties.timezone,
          occurredOnOrBefore: LastSeenInput.properties.occurredOnOrBefore,
        },
        { additionalProperties: false },
      ),
      output: Type.Union([chroniclePage, lastSeen]),
      tool: { name: "knowledge_timeline", label: "Read knowledge timeline" },
    },
    chronicle_day: {
      kind: "query",
      description:
        "Events and dated assertions on a YYYY-MM-DD day, or its Monday–Sunday week. Timestamp days use timezone (IANA, default UTC); date-only records stay on their authored calendar day. Optional entity ID/kind filters. Structured dates only. Items match knowledge_timeline. Page using nextOffset and snapshot.",
      input: DayInput,
      output: chroniclePage,
    },
    chronicle_since: {
      kind: "query",
      description:
        "Structured events and dated assertions occurring on/after since, optionally through until, oldest first. This is world time, not newly imported content; use timeline timeField=recorded_at/updated_at for storage time. Dates use UTC query boundaries. Items match knowledge_timeline. Page with nextOffset and snapshot.",
      input: SinceInput,
      output: chroniclePage,
    },
    chronicle_last_seen: {
      kind: "query",
      description:
        "Find the latest dated context for an entity before an occurrence cutoff, at or before occurredOnOrBefore (default now). A dated mention is not proof of a meeting or physical interaction. Null means no eligible dated record, not proof of no contact; a message then explains the scope. Undated prose is not inferred.",
      input: LastSeenInput,
      output: lastSeen,
    },

    session_activity: {
      kind: "query",
      description:
        "Operator-only session activity inspection. Current eligible records only; reads are best effort, writes retain original host session provenance.",
      input: SessionActivityInput,
      output: SessionActivityOutput,
    },
    verify: {
      kind: "query",
      description:
        "Verify up to 100 published records in one bounded structural check: current eligibility, retained evidence, references, reconciled indexing and supplied expectations. Expected revision and owner/dates/source_page/from/to/label compare exactly, expectedHash as the full hash or a 16+ character prefix; null asserts absence, omitted skips. expectedEntities/expectedDependencies require membership, allowing extras. expectedLinks requires authored links resolving to supplied IDs, optionally at an exact resolver href; automatic backlinks do not count. Derive expectations from intended work, not saved output. Returns counts and exceptions only (20/page, max 50); follow nextOffset with unchanged records and snapshot. Does not evaluate meaning, speaker attribution, chronology, quote wording or source completeness.",
      input: VerifyInput,
      output: Type.Union([LeanVerifyOutput, VerifyOutput]),
      tool: { name: "knowledge_verify", label: "Verify knowledge publication" },
    },
    source_check: {
      kind: "query",
      description:
        "Check a provider/source key plus exact retained-byte SHA-256 before repeat ingestion. Returns missing, unchanged or changed and the latest scoped batch receipt, even if publication needs recovery. Does not search legacy individual publications, infer semantic equivalence, or prove outputs remain current. Verify returned IDs; never resurrect inactive records. Changed bytes require explicit reconciliation against the prior requestId.",
      input: SourceCheckInput,
      output: Type.Union([LeanSourceCheckOutput, SourceCheckOutput]),
      tool: { name: "knowledge_source_check", label: "Check ingested source" },
    },
    publish_batch: {
      kind: "action",
      description:
        "Publish 1–25 items; max 1 MiB. Unique item keys: 1–40 characters, start with lowercase a-z, then only a-z, 0-9, _ or - (e.g. morgan_hale, not MorganHale). Refs must match keys exactly. Batch-level UUID, vault ID, ontology hash. Refs: @key; body links: [[@key|label]]. Upload evidence first; no inline source. Page edit: existing id + revision + hash. Arrays/fields replace; omitted preserves. Validate all, then journal. Retry: same UUID + payload, or knowledge_resume. Source unchanged: old receipt; new payload ignored. Source changed: reconcile, set expectedPreviousRequestId. Receipt state/Git applies to all items. No dedup, correction or rollback." +
        BUDGET_NOTE,
      input: BatchToolInput,
      output: receipt,
      tool: { name: "knowledge_publish_batch", label: "Publish knowledge batch" },
    },
    reconcile_evidence: {
      kind: "action",
      description:
        "Explicit revision/hash/vault/ontology-fenced source representation migration or reviewed current-page evidence reconciliation. Run dryRun=true first, inspect byte counts, then dryRun=false with current fences. Omit evidence to preserve associations; supplied evidence replaces only an active page current set, retaining annotation support. Preserve Timeline support after reading it; no removal inferred from prose. Originals, descriptors and historical revisions are never deleted. expanded restores full descriptors as a new revision, not a binary downgrade. Body and unrelated metadata are unchanged. Retry identical mutation UUID/payload after uncertainty.",
      input: ReconcileEvidenceInput,
      output: Type.Union([LeanReceipt, ReconcileEvidenceOutput]),
      tool: { name: "knowledge_reconcile_evidence", label: "Reconcile knowledge evidence" },
    },
    annotate: {
      kind: "action",
      description:
        "Revision-fenced, evidence-backed metadata annotation without changing assertion text or lifecycle. Set source-page association, identity uncertainty/candidates, speaker-attribution confidence, continuity links, or explicit fixture classification; replace a claim's linked entity pages (entities); append retained evidence to an unchanged assertion; add or remove a page's aliases (aliases.add, aliases.remove) without rewriting its body. entities, aliases and addEvidence are top-level siblings beside annotations, not inside it; omit annotations for entity-, alias- or evidence-only changes. An identity-key alias (email:<address>) already on another active page of the same type is rejected; merge those pages instead. Omitted fields are preserved; supplied arrays replace. Only fixture classification may change historical records. Similarity is not supersession, candidate identity is not a merge, and source grouping is not an ingestion batch. Inspect the target and evidence first; a reason and exact revision/hash are required.",
      input: AnnotateInput,
      output: receipt,
      tool: { name: "knowledge_annotate", label: "Annotate knowledge context" },
    },
    recent: {
      kind: "query",
      description:
        "Read scoped activity with one item per published correction/withdrawal. Cursor paging pins an upper history sequence; current eligibility is rechecked on every read. Inactive assertion content stays in explicit history. Imports are observations, not inferred creations.",
      input: RecentInput,
      output: RecentOutput,
    },
    attach: {
      kind: "action",
      description:
        "When a read returns readRef, pass only readRef and attribution to retain that original in this run. Use the returned evidence in knowledge_create_claim. For programmatic byte uploads, prefer knowledge_attach_file for host-workspace originals. Otherwise chain authorized file-reading/encoding results directly into knowledge_attach; never regenerate, print or copy base64 through a model or child agent. This is upload, not knowledge_attachment (read). Retain an original source file in the authorized vault scope. Generate a distinct lowercase UUID requestId per file, never a filename/source ID and never shared by different files. Send base64 chunks of up to 48 KiB decoded, sequential byte offsets, the same requestId/filename/attribution for all chunks, and final=true on the last chunk. Retry identical chunks after interruption. No total file-size or evidence-count cap. A complete receipt returns evidence to append via save_page.attachments. Uploading alone does not create a page. No local filesystem path is accepted.",
      input: Type.Union([
        Type.Object(
          {
            readRef: Type.String({ minLength: 1, maxLength: 96 }),
            attribution: AttachInput.properties.attribution,
          },
          { additionalProperties: false },
        ),
        AttachInput,
      ]),
      output: AttachOutput,
      tool: { name: "knowledge_attach", label: "Attach knowledge source file" },
    },
    attach_file: {
      kind: "action",
      description:
        "Retain a host-workspace original without copying bytes through the model. Supply filePath within the host-selected workspace, observed sha256, fresh lowercase UUID requestId, filename and attribution; retain expectedVaultId from status. Streams bounded chunks internally and returns only the normal attachment receipt. Reuse identical arguments to resume/replay. Rejects aliases, workspace escapes and sandbox paths. For remote bytes use programmatic knowledge_attach, never model-generated base64. Upload alone does not publish a page; append returned evidence to save_page.attachments.",
      input: AttachFileInput,
      output: AttachOutput,
      tool: { name: "knowledge_attach_file", label: "Attach workspace source file" },
    },
    evidence_read: {
      kind: "query",
      description:
        "Read a retained source passage as UTF-8 text using a locator from search or record inspection. Supply record id/path/sha256; optional inclusive line bounds. Returns the passage text and line range. Continue with nextCursor and the same id/path/hash while it is returned: that completes the passage, not just the citation list. Reauthorizes and verifies source bytes each call. CRLF is normalized to LF. Binary sources use knowledge_attachment. Verification checks bytes/ranges, not interpretation.",
      input: EvidenceReadInput,
      output: Type.Union([LeanEvidenceReadOutput, EvidenceReadOutput]),
      tool: { name: "knowledge_evidence_read", label: "Read source passage" },
    },
    attachment: {
      kind: "query",
      description:
        "DOWNLOAD retained bytes: use knowledge_attachment, not knowledge_attach (upload). Read the original bytes of a file referenced by an authorized record. Supply the evidence path and sha256 from knowledge_record. Returns a base64 chunk; follow nextOffset until null. Binary files are preserved without text conversion. No arbitrary filesystem paths or unreferenced files are exposed.",
      input: AttachmentInput,
      output: AttachmentOutput,
      tool: { name: "knowledge_attachment", label: "Read knowledge source file" },
    },
    edit_body: {
      kind: "action",
      description:
        "Edit one exact active-page body range without resending the record. Read the body with knowledge_record first; start inclusive/end exclusive are UTF-16 offsets in the full body (not raw Markdown/frontmatter). start=end inserts, empty replacement deletes. Maximum replacement 48,000 characters; complete request remains bounded. Mandatory observed vault/revision/hash/ontology fences reject stale edits. Preserves unrelated metadata/evidence; publishes a normal revision/history/receipt. The complete UTF-8 record including frontmatter must fit 5,000,000 bytes. Reuse identical requestId/payload after uncertainty; no implicit rebasing or fuzzy matching." +
        BUDGET_NOTE,
      input: EditBodyInput,
      output: receipt,
      tool: { name: "knowledge_edit_body", label: "Edit knowledge body" },
    },
    extract_section: {
      kind: "action",
      description:
        "Move one heading section of an active page to a new page or an existing connected page (linked either way or by a typed relationship) in one fenced publication. Use it to shrink a page over its body budget instead of truncating. The section moves verbatim, links still resolve, and source evidence it quotes or names is carried. The source keeps the heading plus your one-line summary and a link to the destination. Claims the section links to that name the source as a subject get the destination as primary subject and keep their existing subjects; remove the source with knowledge_annotate entities when it no longer applies. Supply sectionStart (heading offset) from a budget rejection or fresh read and fresh source/destination fences. Nothing changes unless every record validates. Reuse identical requestId/payload after uncertainty.",
      input: ExtractSectionInput,
      output: receipt,
      tool: { name: "knowledge_extract_section", label: "Extract knowledge section" },
    },
    save_page: {
      kind: "action",
      description:
        "Create or edit a page in the authorized scope. requestId must be a generated lowercase UUID, never a source ID or slug; it may be omitted only during a host pre-compaction memory flush, when Knowledge derives it from the flush ID and normalized title. Creates omit id/expectedRevision/expectedHash; edits require all three from knowledge_record. Reuse requestId and identical payload for retries; inspect knowledge_mutation after an uncertain result. Calls share a serialized service lane, not a multi-record transaction. Aliases, tags, dependencies and fields replace their collections when supplied (empty clears); omission preserves on edit. To change only aliases, use knowledge_annotate aliases. Optional expectedOntologyFingerprint fences the observed schema. Append file evidence returned by knowledge_attach using attachments (no count cap). Legacy source text remains supported; saved pages are immediately available with no approval step. A published receipt is a completed save; accepted publication conflicts retain recovery material and block publication. Requests rejected before acceptance are not saved." +
        BUDGET_NOTE,
      input: SavePage,
      output: receipt,
      tool: { name: "knowledge_save_page", label: "Save knowledge page" },
    },
    ...conversationTools,
    memory_import_progress: {
      kind: "action",
      description:
        "Learn from Memory. Start with check for the selected workspace files. Follow nextAction and nextCursor. Complete saves cited items and checkpoints the source. Use save for partial batches.",
      input: MemoryImportProgressInput,
      output: MemoryImportProgressOutput,
      tool: {
        name: "knowledge_memory_import_progress",
        label: "Save or check Memory import progress",
      },
    },
    scribe_checkpoint: {
      kind: "action",
      description:
        "Knowledge scribe runs only: per-source progress for this agent, kept in the store's database rather than on pages. read returns the given keys, or entries in key order (optional prefix; pass next as after). record upserts up to 100 entries {key, state, expiresAt?}: state is a flat object of short values; an entry is dropped after its expiresAt date (YYYY-MM-DD) in timezone (IANA; default UTC). Pass the scribe’s configured timezone on reads and records. remove deletes keys. Record an entry only after its source's ingestion is verified.",
      input: ScribeCheckpointInput,
      output: ScribeCheckpointOutput,
      tool: { name: "knowledge_scribe_checkpoint", label: "Read or save scribe progress" },
    },
    remember: {
      kind: "action",
      description:
        "Save 1–20 claims supported by one verbatim passage. For user quotes, attribution is the speaker. For file quotes, attribution is an object with filePath and inclusive start_line/end_line. This save retains and verifies the original. Exact repeats return the saved claim. Skip guesses and work in progress. Commitments do not schedule actions.",
      input: RememberInput,
      output: Type.Union([LeanRememberOutput, RememberOutput]),
      tool: { name: "knowledge_remember", label: "Remember knowledge" },
    },
    relink: {
      kind: "action",
      description:
        "Link remembered claims saved without a subject to the one entity page each names, in this store partition only. Zero-LLM: the claim's recorded source page if it is an entity, else exactly one entity page named by ID, title or alias with no competing name; ambiguous and unnamed claims stay unlinked. Run dryRun=true first to review counts and examples; follow nextCursor. Each link is an entities annotation; claim text, evidence and lifecycle are unchanged.",
      input: RelinkInput,
      output: RelinkOutput,
      tool: { name: "knowledge_relink", label: "Relink remembered claims" },
    },
    create_claim: {
      kind: "action",
      description:
        "Publish one evidence-backed claim (fact, preference, decision, commitment, event or belief). Agent chooses what the source supports; no automatic extraction or semantic deduplication. Required current ontology fingerprint comes from knowledge_ontology. Explicit attribution and assertion_origin distinguish source statements, user beliefs and agent inference. Unknown owner/dates remain absent. occurred_at can be a year, month, day or offset timestamp. due_at preserves a day or offset timestamp; validity/expiry are UTC instants. No task is scheduled. Reuse the exact request and payload for retries; no claim overwrite or lifecycle mutation.",
      input: Type.Object(
        { ...ClaimInput.properties, requestId: Type.Optional(ClaimInput.properties.requestId) },
        { additionalProperties: false },
      ),
      output: receipt,
      tool: { name: "knowledge_create_claim", label: "Create knowledge claim" },
    },
    create_relationship: {
      kind: "action",
      description:
        "Publish one directed, evidenced relationship between existing active pages. Inspect knowledge_ontology for label, fields, endpoint constraints and required current fingerprint. Attribution and nonempty retained evidence are mandatory. Same endpoint pair is not automatically merged. Exact retries reuse the receipt. Markdown links are not asserted relationships.",
      input: RelationshipInput,
      output: receipt,
      tool: { name: "knowledge_create_relationship", label: "Create knowledge relationship" },
    },
    correct: {
      kind: "action",
      description:
        "Correct a claim or relationship with authorization, reason, record revision/hash and ontology fingerprint (knowledge_status). For a claim date change send only kind and occurred_at in replacement. Its body and evidence are retained; supply evidence only to change citations. Other corrections require a complete same-kind create payload. Read authored text at offset 0; omit excerpt, excerptTruncated and verified from forwarded citations. Missing assertionOrigin means source. One publication supersedes the original. Exact retries recover its receipt.",
      input: CorrectToolInput,
      output: receipt,
      tool: { name: "knowledge_correct", label: "Correct knowledge" },
    },
    withdraw: {
      kind: "action",
      description:
        "Agent-only withdrawal of one exact page, claim, or explicit relationship by ID, observed revision/hash, and reason. Copy expectedHash from the matching record or write receipt. Preserves original/evidence/history; not physical erasure. A durable tombstone prevents stale restores from resurrecting the record. Active retrieval excludes known dependents without rewriting them. Withdraw an edge by its record ID, never by endpoint pair. Reuse identical request/payload for retries.",
      input: WithdrawInput,
      output: receipt,
      tool: { name: "knowledge_withdraw", label: "Withdraw knowledge" },
    },
    supersede: {
      kind: "action",
      description:
        "Retire earlier active claims by an already-saved outcome without rewriting it. Put the outcome’s record id, revision and hash in by, and the exact old claims’ fences in superseded. Give this operation its own requestId, not the outcome’s requestId. All targets must share a linked page with the outcome. Current reads exclude the retired claims; history retains their evidence and reason. undo=true restores claims this tool superseded by the same outcome.",
      input: SupersedeInput,
      output: receipt,
      tool: { name: "knowledge_supersede", label: "Supersede claims" },
    },
    merge: {
      kind: "action",
      description:
        "Merge two same-type pages only when confirmed to be one entity, never on similar names alone. The absorbed ID redirects to the survivor; its aliases, tags, missing fields and evidence transfer without rewriting links. Both current page fences and a reason are required. Optional title, body and evidence apply only when merging. Set undo=true with the same survivor and absorbed IDs and fresh fences to undo that merge, preserving later edits; undo does not roll back a title or body. Reuse identical request/payload for retries.",
      direct: { input: MergeInput, output: Receipt },
      input: Type.Object(
        { ...MergeInput.properties, undo: Type.Optional(Type.Boolean()) },
        { additionalProperties: false },
      ),
      output: receipt,
      tool: { name: "knowledge_merge", label: "Merge duplicate pages" },
    },
    unmerge: {
      kind: "action",
      description:
        "Agent-only undo of one knowledge_merge. The merged page becomes active again with its own ID, and the survivor loses the aliases, tags, fields and evidence that merge added (fields edited since are kept). A body or title written during the merge is not reverted. Supply both pages' current revision/hash and a reason. Reuse identical request/payload for retries.",
      input: UnmergeInput,
      output: receipt,
    },
    recall: {
      kind: "action",
      description:
        "Agent tool for explicit automatic-recall approval, in owner-private conversations or conversations an owner granted saves to private knowledge. Set a short summary plus optional trigger phrases, importance and host project keys on one exact active record; the service supplies approval identity/time. Source and agent-inference claims cannot be approved. Clear removes recall metadata. Revision/hash preconditions and exact request replay use the normal publication receipt and local Git checkpoint path. Corrections do not inherit approval.",
      input: RecallInput,
      output: receipt,
      tool: { name: "knowledge_recall", label: "Curate automatic recall" },
    },
    connections: {
      kind: "query",
      description:
        "Inspect a record's connections: typed incoming/outgoing relationships, dependents, claims, authored Markdown links and derived backlinks. One row per connection: direction, id, revision and 16-character hash; pages add title/type, claims add kind, day, text (truncated past 4,000 characters), linked page titles and source, relationships add from/to. Lifecycle, assertion origin and uncertainty appear only when notable. A backlink is derived navigation, not an authored reverse link. Read knowledge_record for provenance. Default 20 rows, max 100, byte-bounded and may return fewer. Follow nextOffset with unchanged filters and compare snapshot (returned when paging). historical=true includes inactive/superseded, never withdrawn records.",
      input: AgentConnectionsInput,
      output: LeanConnectionsOutput,
      tool: { name: "knowledge_connections", label: "Inspect knowledge connections" },
    },
    connections_detail: {
      kind: "query",
      description:
        "Control UI connections: the knowledge_connections rows, or with view=full complete record summaries, evidence previews, claim cards (includeCards) and endpoint summaries (includeEndpoints).",
      input: ConnectionsInput,
      output: ConnectionsOutput,
    },

    resume: {
      kind: "action",
      description:
        "Resume an accepted publication or retry its local Git checkpoint in the authorized scope after interruption. Does not overwrite conflicts. Use the original requestId.",
      input: Type.Object({ requestId }, { additionalProperties: false }),
      output: receipt,
      tool: { name: "knowledge_resume", label: "Resume knowledge publication" },
    },
    revision: {
      kind: "query",
      description:
        "Read a retained revision snapshot from authorized history by sequence. The snapshot is historical, not current knowledge. Follow content.nextOffset with offset and the same sequence; maxChars is a window, not file capacity.",
      input: RevisionInput,
      output: RevisionOutput,
    },
    mutation: {
      kind: "query",
      description:
        "Inspect publication recovery, not source uploads or record content. Use includeFiles=false for receipt-only checks; retained before/proposed/displaced files default to 3/page with nextOffset for batches. Each file has bounded before/proposed/displaced windows with content nextOffset/totalChars. Keep the file offset fixed and use contentField (default proposed) plus charOffset to continue one text field. Compare its content hash across pages; restart on change. A null receipt means no accepted page/assertion mutation was found in this scope; it is not an upload receipt. After an uncertain result, replay the original payload/ID, not a replacement request. Does not resolve or overwrite a conflict.",
      input: Type.Object(
        {
          requestId,
          contentField: Type.Optional(
            Type.Union([
              Type.Literal("before"),
              Type.Literal("proposed"),
              Type.Literal("displaced"),
            ]),
          ),
          charOffset: TextWindowInput.offset,
          maxChars: TextWindowInput.maxChars,
          includeFiles: Type.Optional(Type.Boolean()),
          offset: Type.Optional(Type.Integer({ minimum: 0 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 3 })),
        },
        { additionalProperties: false },
      ),
      output: Type.Object({
        totalFiles: Type.Optional(Type.Integer()),
        nextOffset: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
        receipt: Type.Union([Receipt, Type.Null()]),
        files: Type.Array(
          Type.Object({
            path: text(500),
            before: Type.Union([text(65536), Type.Null()]),
            proposed: text(65536),
            displaced: Type.Union([text(65536), Type.Null()]),
            content: RecoveryContent,
          }),
          { maxItems: 3 },
        ),
      }),
      tool: { name: "knowledge_mutation", label: "Inspect knowledge publication" },
    },
    history: {
      kind: "query",
      description:
        "List revision history and mutation receipts (optional id, offset, limit). Supply sequence instead to read one historical snapshot, not current knowledge; follow content.nextOffset with the same sequence, offset and optional maxChars.",
      direct: { input: HistoryListInput, output: HistoryListOutput },
      input: Type.Object(
        {
          ...HistoryListInput.properties,
          sequence: Type.Optional(RevisionInput.properties.sequence),
          maxChars: TextWindowInput.maxChars,
        },
        { additionalProperties: false },
      ),
      output: Type.Union([HistoryListOutput, RevisionOutput]),
      tool: { name: "knowledge_history", label: "Knowledge history" },
    },
    status: {
      kind: "query",
      description:
        "Read vault availability, scope, write access, record count and ontology fingerprint. For validation findings and possible duplicate pages instead, set view=diagnostics. A matching title alone does not establish identity. Neither view repairs records.",
      direct: { input: empty, output: StatusOutput },
      input: Type.Object(
        { view: Type.Optional(Type.Literal("diagnostics")) },
        { additionalProperties: false },
      ),
      output: Type.Union([status, DiagnosticsOutput]),
      tool: { name: "knowledge_status", label: "Knowledge status" },
    },
    grep: {
      kind: "query",
      description:
        "Find authorized records by title, alias, or body (SQLite FTS5; no embeddings). Default: active records, all words; on a miss, any non-stopword (queryMode=any). Stopwords alone give no default hits. English inflections match. Explicit all/any/phrase never retry; phrase requires adjacent words in order. No raw FTS or regex. Saved pages need no approval. lifecycle=superseded/all includes history, never withdrawn records. Active searches list replacements matched by superseded wording after direct hits; via identifies the earlier revision. Filters apply before ranking. Compact hits: id, page title, type, revision, 16-character hash, snippet; default limit 10. index and total=null mean retrieval failed, not zero hits. Restart pagination if the snapshot changes. For exhaustive inventory, use knowledge_records.",
      input: SearchInput,
      output: Type.Union([LeanSearchOutput, SearchOutput]),
      tool: { name: "knowledge_grep", label: "Search knowledge" },
    },
    lookup: {
      kind: "query",
      description:
        "Resolve a known exact ID, full title or alias. This is not keyword search; use knowledge_grep for discovery and after a missing result. No keyword-search fallback. Resolve that exact identity in the trusted scope; returns found, ambiguous or missing without choosing an ambiguous identity. Names/aliases normalize Unicode, case and whitespace; IDs are case-sensitive. Active records by default, with no approval step; historical filters are explicit. Invalid, withdrawn and unavailable dependencies are excluded. Independent of keyword indexing. Agents get id, title, type, revision and 16-character hash per hit. Use knowledge_record for full inspection and knowledge_records for exhaustive listing.",
      input: LookupInput,
      output: Type.Union([LeanLookupOutput, LookupOutput]),
      tool: { name: "knowledge_lookup", label: "Resolve knowledge identity" },
    },
    records: {
      kind: "query",
      description:
        "List current eligible authorized records exhaustively with pagination, optionally filtered by kind, ontology type/alias, ID/title/alias text, dates or assertion origin. Rows: id, revision, 16-character hash; pages add title/type, claims add kind, occurrence (else recording day), text, linked page titles and source, relationships add from/to. lifecycle=all is an explicit historical inventory including inactive/invalid records. Responses are byte-bounded and may return fewer rows than requested; follow nextOffset, not offset+limit.",
      input: AgentRecordsInput,
      output: LeanRecordsOutput,
      tool: { name: "knowledge_records", label: "Browse knowledge" },
    },
    records_detail: {
      kind: "query",
      description:
        "Control UI inventory: complete record summaries, with claim cards (includeCards) and relationship endpoint summaries (includeEndpoints).",
      input: RecordsInput,
      output: RecordsOutput,
    },

    record: {
      kind: "query",
      description:
        "Read one saved record by stable ID: id, revision, full hash; pages add title, type, aliases, tags, dependencies, non-empty domain fields and body; claims add kind, date, due date, owner, linked pages, source, attribution and text; partial identity, supersession and merge redirects appear when present. maxChars (default 12,000) bounds the whole response by shortening the text, never identity or metadata; follow nextOffset with offset and compare hashes. includeEvidence=true adds citation locators and short excerpts (follow nextEvidenceOffset with evidenceOffset); read full passages with knowledge_evidence_read. Use knowledge_verify for structural and link checks and knowledge_connections for neighbors. Missing/duplicate IDs return null. For edits, read every authored window starting at offset 0.",
      input: AgentRecordInput,
      output: LeanRecordOutput,
      tool: { name: "knowledge_record", label: "Inspect knowledge" },
    },
    notify_record: {
      kind: "action",
      description:
        "Mention a person in a conversation and open this Knowledge record from their Inbox.",
      input: Type.Object(
        {
          id: RecordInput.properties.id,
          sessionKey: Type.String({ minLength: 1, maxLength: 512 }),
          profileId: Type.String({ minLength: 1, maxLength: 256 }),
          requestId,
        },
        { additionalProperties: false },
      ),
      output: Type.Object(
        { messageId: text(256), replayed: Type.Boolean() },
        { additionalProperties: false },
      ),
    },
    record_detail: {
      kind: "query",
      description:
        "Control UI record read: the complete record with selectable view (content/summary/raw), metadata (compact/full/none), verified evidence, connected summaries and resolved links, each paged and byte-bounded.",
      input: RecordInput,
      output: RecordOutput,
    },

    ontology: {
      kind: "query",
      description:
        "Inspect authorized ontology with progressive detail. Default catalog lists types with kind and description (50/page) plus the full fingerprint writes need. Use view=definitions with name for structured authoring fields, endpoint constraints and provenance (10/page); no serialized duplicate. includeRecords adds up to 20 examples/type; use knowledge_records for exhaustive records. view=sources lists source paths; add sourcePath for YAML only when debugging/editing a source, bounded by maxChars (12,000 default). view=diagnostics pages issues. Follow nextOffset using the same view/filters; source offsets are characters, other offsets are items. Behavior flags describe definitions, not implemented workflows.",
      input: OntologyInput,
      output: Type.Union([LeanOntologyOutput, OntologyOutput]),
      tool: { name: "knowledge_ontology", label: "Inspect ontology" },
    },
    diagnostics: {
      kind: "query",
      description:
        "Read current authorized-scope validation findings and merge candidates. mergeCandidates groups current pages of one type that share an identity-key alias such as discord:<id> (strong) or a title (weak); confirm identity before calling knowledge_merge. Not a mutation or ingestion history. Files are never repaired or rewritten.",
      input: empty,
      output: DiagnosticsOutput,
    },
    scribe_preflight: {
      kind: "query",
      description:
        "Check the selected agent's required Scribe tools without starting work or changing policy.",
      input: Type.Object(
        {
          agent: text(64),
          scribe: Type.Union([
            text(64),
            Type.Object(
              {
                readsSkills: Type.Boolean(),
                mcpTools: Type.Array(text(limits.toolIdChars), { maxItems: limits.tools }),
              },
              { additionalProperties: false },
            ),
          ]),
        },
        { additionalProperties: false },
      ),
      output: Type.Object({ missing: Type.Array(text(128)) }, { additionalProperties: false }),
    },
    scribe_assess: {
      kind: "action",
      description:
        "Decide from an installed source's skills and read-only tools whether a scribe could learn from it, and draft its run recipe when it can. Starts no work and saves nothing.",
      input: Type.Object(
        {
          source: text(limits.sourceChars),
          skills: Type.Array(
            Type.Object(
              {
                name: text(limits.skillNameChars),
                content: Type.String({ maxLength: limits.skillContentChars }),
              },
              { additionalProperties: false },
            ),
            { maxItems: limits.skills },
          ),
          tools: Type.Array(
            Type.Object(
              {
                id: text(limits.toolIdChars),
                description: Type.String({ maxLength: limits.descriptionChars }),
              },
              { additionalProperties: false },
            ),
            { maxItems: limits.tools },
          ),
        },
        { additionalProperties: false },
      ),
      output: Type.Object(
        {
          worth: Type.Boolean(),
          reason: Type.String({ maxLength: 600 }),
          recipe: Type.Optional(Type.String({ maxLength: 4000 })),
        },
        { additionalProperties: false },
      ),
    },
    maintenance_status: {
      kind: "query",
      description:
        "Operator view of the scheduled maintenance pass: schedule, next run, and the last pass per store.",
      input: empty,
      output: MaintenanceStatus,
    },
    stores_snapshot: {
      kind: "query",
      description:
        "Operator settings: agents, effective store assignments and store inventory. Never creates storage.",
      input: Type.Object({ includeRecordCounts: Type.Optional(Type.Boolean()) }),
      output: StoresSnapshot,
    },
    stores_change: {
      kind: "action",
      description:
        "Operator settings: change one agent's store assignment (share its store, use a shared store, or use its own). Requires operator admin access and the current settings revision.",
      input: StoresChangeInput,
      output: StoresChangeOutput,
    },
    stores_grant: {
      kind: "action",
      description:
        "Operator settings: grant, change or revoke one conversation's read, write or read-write access to its agent's private knowledge. Requires operator admin access and the current grants revision.",
      input: GrantChangeInput,
      output: StoresChangeOutput,
    },
    stores_change_status: {
      kind: "query",
      description:
        "Operator settings: reconcile and report the outcome of an assignment change by request ID.",
      input: Type.Object({ requestId }, { additionalProperties: false }),
      output: StoresChangeOutput,
    },
    agent_query: {
      kind: "query",
      description:
        "Operator inspection: run one read operation against a selected agent's effective store.",
      input: AgentProxyInput,
      output: Type.Unknown(),
    },
    agent_action: {
      kind: "action",
      description:
        "Operator inspection: run one operator-permitted change against a selected agent's effective store.",
      input: AgentProxyInput,
      output: Type.Unknown(),
    },
  },
  events: { changed: Type.Object({}, { additionalProperties: false }) },
});

type Operations = typeof contract.operations;
type FullOutputs = {
  chronicle_day: typeof ChronicleOutput;
  chronicle_since: typeof ChronicleOutput;
  chronicle_last_seen: typeof LastSeenOutput;
  verify: typeof VerifyOutput;
  source_check: typeof SourceCheckOutput;
  publish_batch: typeof Receipt;
  reconcile_evidence: typeof ReconcileEvidenceOutput;
  annotate: typeof Receipt;
  evidence_read: typeof EvidenceReadOutput;
  edit_body: typeof Receipt;
  extract_section: typeof Receipt;
  save_page: typeof Receipt;
  remember: typeof RememberOutput;
  create_claim: typeof Receipt;
  create_relationship: typeof Receipt;
  correct: typeof Receipt;
  withdraw: typeof Receipt;
  supersede: typeof Receipt;
  unmerge: typeof Receipt;
  recall: typeof Receipt;
  resume: typeof Receipt;
  grep: typeof SearchOutput;
  lookup: typeof LookupOutput;
  ontology: typeof OntologyOutput;
};
// Agent-only reads; the Control UI uses their *_detail operations.
type AgentOnly = "record" | "records" | "connections";
/**
 * The contract as the service implements it and as Control UI, operator and
 * command callers receive it: every operation returns its complete output.
 * Only agent tool calls are projected to the lean shapes.
 */
export type FullOutputContract = Omit<typeof contract, "operations"> & {
  operations: {
    [K in Exclude<keyof Operations, AgentOnly>]: Operations[K] extends { direct: infer S }
      ? Omit<Operations[K], "input" | "output"> & S
      : K extends keyof FullOutputs
        ? Omit<Operations[K], "output"> & { output: FullOutputs[K] }
        : Operations[K];
  };
};
