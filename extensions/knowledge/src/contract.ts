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
const BUDGET_NOTE = ` Page growth beyond ${chars(HUB_PAGE_BUDGET_CHARS)} characters for hubs (most-linked pages) or ${chars(PAGE_BUDGET_CHARS)} otherwise rejects the write. See receipt.budget for sizes, hub degree, largest sections and connected candidates. Use knowledge_extract_section. Same-size edits, shrinking edits and claims are exempt.`;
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
export const contract = defineFeatureContract({
  pluginId: "knowledge",
  operations: {
    timeline: {
      kind: "query",
      description:
        "Chronological structured records, optionally scoped to an entity page ID and date range. Defaults to occurrence time; choose recorded_at/updated_at for when Knowledge changed or due_at for commitments. No dates inferred from prose or ingestion. Explicit source-event claims fold matching meeting pages. group=source with entity returns its Timeline: one row per dated source with their relationship note and claim count. Unknown dates excluded. Agents get compact items (day, id, title for pages, type, revision, 16-character hash, summary, claim count). Follow nextOffset with the same filters and returned snapshot; restart on change.",
      input: TimelineInput,
      output: Type.Union([LeanChronicleOutput, ChronicleOutput]),
      tool: { name: "knowledge_timeline", label: "Read knowledge timeline" },
    },
    chronicle_day: {
      kind: "query",
      description:
        "Events and dated assertions on a YYYY-MM-DD day, or its Monday–Sunday week. Timestamp days use timezone (IANA, default UTC); date-only records stay on their authored calendar day. Optional entity ID/kind filters. Structured dates only. Items match knowledge_timeline. Page using nextOffset and snapshot.",
      input: DayInput,
      output: Type.Union([LeanChronicleOutput, ChronicleOutput]),
      tool: { name: "knowledge_chronicle_day", label: "What happened on this day" },
    },
    chronicle_since: {
      kind: "query",
      description:
        "Structured events and dated assertions occurring on/after since, optionally through until, oldest first. This is world time, not newly imported content; use timeline timeField=recorded_at/updated_at for storage time. Dates use UTC query boundaries. Items match knowledge_timeline. Page with nextOffset and snapshot.",
      input: SinceInput,
      output: Type.Union([LeanChronicleOutput, ChronicleOutput]),
      tool: { name: "knowledge_chronicle_since", label: "What happened since" },
    },
    chronicle_last_seen: {
      kind: "query",
      description:
        "Find the latest dated context for an entity before an occurrence cutoff, at or before occurredOnOrBefore (default now). A dated mention is not proof of a meeting or physical interaction. Null means no eligible dated record, not proof of no contact; a message then explains the scope. Undated prose is not inferred.",
      input: LastSeenInput,
      output: Type.Union([LeanLastSeenOutput, LastSeenOutput]),
      tool: { name: "knowledge_chronicle_last_seen", label: "Latest dated entity context" },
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
        "Check up to 100 published records for eligibility, retained evidence, references, indexing and intended values. Supply expectations from the intended work. Scalars match exactly, expectedHash accepts a prefix, null requires absence and omission skips. expectedEntities/expectedDependencies allow extras. expectedLinks must be authored and resolve to the supplied IDs and optional href. Returns counts and structural exceptions (20/page, max 50). Follow nextOffset with the same records and snapshot. Review meaning, speaker, chronology, quotes and source completeness separately.",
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
        "Update evidence-backed metadata after inspecting the target and evidence. Set source page, identity candidates, attribution confidence, continuity or fixture class in annotations. Top-level entities replaces a claim's page links, addEvidence appends citations and aliases.add/remove edits page names. These can be sent without annotations. A same-type active page sharing an identity-key alias blocks the change. Merge confirmed duplicates only. Omitted fields persist, supplied arrays replace. Only fixture class can change historical records. Similarity, candidate identities and source grouping do not change lifecycle. Requires reason and current revision/hash. Leaves assertion text and lifecycle intact.",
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
        "Upload original bytes from an authorized programmatic reader/encoder directly. Use knowledge_attach_file for workspace paths. Never generate, print or relay base64 through a model or child agent. Start at offset 0. For each chunk (up to 48 KiB decoded), use the same filename, attribution and lowercase UUID generated for this file. Use receivedBytes as the next offset. Set final=true on the last chunk. Retry identical chunks. No total file-size or evidence-count cap. Append the receipt's evidence to save_page.attachments to publish.",
      input: AttachInput,
      output: AttachOutput,
      tool: { name: "knowledge_attach", label: "Attach knowledge source file" },
    },
    attach_file: {
      kind: "action",
      description:
        "Retain an original from the host-selected workspace. Supply its filePath, observed sha256, filename, attribution, fresh lowercase UUID and expectedVaultId from status. Streams in chunks. Retry identical arguments. Rejects aliases, paths outside the workspace and sandbox paths. Use knowledge_attach for remote bytes. Append the receipt's evidence to save_page.attachments to publish.",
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
        "Download an authorized record's original bytes. Use the evidence path and sha256 from knowledge_record. Decode each data chunk from base64 and append its bytes. Pass nextOffset as offset until null. For uploads use knowledge_attach.",
      input: AttachmentInput,
      output: AttachmentOutput,
      tool: { name: "knowledge_attachment", label: "Read knowledge source file" },
    },
    edit_body: {
      kind: "action",
      description:
        "Edit an active page using UTF-16 offsets in the full body from knowledge_record. Replace [start,end), insert at start=end or delete with empty text. Limit 48,000 replacement characters and 5,000,000 UTF-8 bytes including frontmatter. Supply observed vault, revision, hash and ontology fences. Stale ranges reject. Preserves metadata and evidence and publishes a revision and receipt. Retry identical requestId/payload." +
        BUDGET_NOTE,
      input: EditBodyInput,
      output: receipt,
      tool: { name: "knowledge_edit_body", label: "Edit knowledge body" },
    },
    extract_section: {
      kind: "action",
      description:
        "Move a heading section verbatim to a new or connected page (link either way or typed relationship). Use sectionStart from a budget rejection or fresh read, plus current source/destination fences. The source keeps the heading, your one-line summary and a link. Links retain their targets. Cited source evidence is copied to the destination. Linked claims naming the source gain the destination as primary subject and keep other subjects. Remove obsolete subjects with knowledge_annotate entities. All records must validate together. Retry identical requestId/payload.",
      input: ExtractSectionInput,
      output: receipt,
      tool: { name: "knowledge_extract_section", label: "Extract knowledge section" },
    },
    save_page: {
      kind: "action",
      description:
        "Create a page without id/expectedRevision/expectedHash. To edit, supply all three from knowledge_record. Generate a lowercase UUID per call, except during host pre-compaction flush. Retry identical requestId/payload and inspect knowledge_mutation after uncertainty. Each call writes one page. Supplied aliases, tags, dependencies and fields replace their collections (empty clears). Omitted collections persist. Use knowledge_annotate for alias-only edits. expectedOntologyFingerprint guards the observed schema. Upload original files and append their evidence to attachments (no count cap). Reserve source for short, exact inline user text. Published pages are immediately available. Accepted conflicts retain recovery data and block publication. Pre-acceptance rejections save nothing." +
        BUDGET_NOTE,
      input: SavePage,
      output: receipt,
      tool: { name: "knowledge_save_page", label: "Save knowledge page" },
    },
    ...conversationTools,
    memory_import_progress: {
      kind: "action",
      description:
        "Learn from Memory only. Check up to 100 selected workspace-relative paths and get available SHA-256 hashes and completed paths. Supply an observed hash when the host cannot read the workspace. After all saves for one file finish, or it has nothing new to save, complete it using the path and hash from check. Sources are left unchanged.",
      input: MemoryImportProgressInput,
      output: MemoryImportProgressOutput,
      tool: {
        name: "knowledge_memory_import_progress",
        label: "Save or check Memory import progress",
      },
    },
    remember: {
      kind: "action",
      description:
        "Cheapest durable save: 1–20 claims (decision, preference, commitment, fact, event, belief) in one call, no search or readback needed. Give short attribution and the supporting conversation excerpt; it is retained as their evidence. Optional subject (exact page ID, title or alias) links each claim to a uniquely matching page; otherwise it is saved unlinked and reported. Never creates pages. Exact repeats return duplicate with the saved claim. One claim per item; never agent inference. Save outcomes, not progress toward them, and prefer the user's words over your observations. Commitments are not scheduled. Use knowledge-capture to revise page prose.",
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
        "Publish one evidence-backed claim (fact, preference, decision, commitment, event or belief). Agent chooses what the source supports; no automatic extraction or semantic deduplication. Required current ontology fingerprint comes from knowledge_ontology. Explicit attribution and assertion_origin distinguish source statements, user beliefs and agent inference. Unknown owner/dates remain absent. occurred_at and due_at preserve date-only or offset timestamp precision; validity/expiry are UTC instants. No task is scheduled. Reuse the exact request and payload for retries; no claim overwrite or lifecycle mutation.",
      input: ClaimInput,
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
        "Agent-only explicit correction of an exact claim or typed relationship. Inspect the target's revision/hash and current ontology first. Publish a complete evidence-backed replacement of the same kind and supersede the original in one recoverable logical mutation. User correction evidence may be retained with knowledge_attach. Reason is required; contradiction alone is not authorization. Same request/payload returns the same receipt; pending/conflicted publication blocks reads. Receipt includes original/replacement IDs and known unresolved dependencies; no automatic propagation rewrite or erasure.",
      input: CorrectToolInput,
      output: receipt,
      tool: { name: "knowledge_correct", label: "Correct knowledge" },
    },
    withdraw: {
      kind: "action",
      description:
        "Agent-only withdrawal of one exact page, claim, or explicit relationship by ID, observed revision/hash, and reason. Preserves original/evidence/history; not physical erasure. A durable tombstone prevents stale restores from resurrecting the record. Active retrieval excludes known dependents without rewriting them. Withdraw an edge by its record ID, never by endpoint pair. Reuse identical request/payload for retries.",
      input: WithdrawInput,
      output: receipt,
      tool: { name: "knowledge_withdraw", label: "Withdraw knowledge" },
    },
    supersede: {
      kind: "action",
      description:
        "Mark 1–25 active claims superseded by one existing active claim, e.g. an outcome replacing status updates. Every claim must share a linked page with its replacement. Self-supersession is rejected. Earlier text, evidence and history persist with superseded_by and reason. The replacement stays intact. Use knowledge_correct to publish a new replacement. Superseded claims appear in historical reads and knowledge_history. undo=true restores only claims superseded by this tool and replacement. Supply current revision/hash fences and a reason. Retry identical requestId/payload.",
      input: SupersedeInput,
      output: receipt,
      tool: { name: "knowledge_supersede", label: "Supersede claims" },
    },
    merge: {
      kind: "action",
      description:
        "Merge two same-type pages only when the user or a source confirms one identity. The absorbed ID redirects to the survivor across claims, relationships, links, Timeline and lookups. Existing references persist. The survivor gains the absorbed title, aliases, tags, missing fields and evidence. Its field values win and conflicts are reported. Supply both revision/hash fences and a reason. Optionally supply identity evidence, a new title or a combined body within the page budget. Bodies stay separate by default. Inspect candidates with knowledge_diagnostics. Undo with knowledge_unmerge. Retry identical requestId/payload.",
      input: MergeInput,
      output: receipt,
      tool: { name: "knowledge_merge", label: "Merge duplicate pages" },
    },
    unmerge: {
      kind: "action",
      description:
        "Agent-only undo of one knowledge_merge. The merged page becomes active again with its own ID, and the survivor loses the aliases, tags, fields and evidence that merge added (fields edited since are kept). A body or title written during the merge is not reverted. Supply both pages' current revision/hash and a reason. Reuse identical request/payload for retries.",
      input: UnmergeInput,
      output: receipt,
      tool: { name: "knowledge_unmerge", label: "Undo a page merge" },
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
        "List typed incoming/outgoing relationships, dependents, claims, authored links and derived backlinks for one record. Rows carry direction, ID, revision, hash prefix and kind-specific details. Claim text truncates at 4,000 characters. Inspect provenance with knowledge_record. Default 20 rows, max 100 within the byte limit. Follow nextOffset with identical filters and compare snapshot. historical=true includes inactive and superseded records and excludes withdrawn ones.",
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
      input: Type.Object(
        { sequence: Type.Integer({ minimum: 1 }), ...TextWindowInput },
        { additionalProperties: false },
      ),
      output: Type.Object({
        raw: Type.Union([text(65536), Type.Null()]),
        content: Type.Union([TextWindowContent, Type.Null()]),
      }),
      tool: { name: "knowledge_revision", label: "Inspect knowledge revision" },
    },
    mutation: {
      kind: "query",
      description:
        "Inspect a publication by requestId. A null receipt means no accepted mutation in scope. Use includeFiles=false for the receipt alone. Page recovery files (default 3) with nextOffset. Within a file keep its offset fixed, select contentField (default proposed) and pass charOffset=file.content[contentField].nextOffset. Restart if its hash changes. After uncertainty replay the original ID and payload. Inspect uploads separately. Conflicts require explicit recovery.",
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
        "Inspect authorized mutation receipts and observed revision history, including pending/conflict states. Not keyword search.",
      input: Type.Object(
        {
          id: Type.Optional(text(96)),
          offset: Type.Optional(Type.Integer({ minimum: 0 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
        },
        { additionalProperties: false },
      ),
      output: Type.Object({
        git: GitStatus,
        entries: Type.Array(HistoryEntry, { maxItems: 50 }),
        mutations: Type.Array(Receipt, { maxItems: 50 }),
        nextOffset: Type.Union([Type.Integer(), Type.Null()]),
      }),
      tool: { name: "knowledge_history", label: "Knowledge history" },
    },
    status: {
      kind: "query",
      description:
        "Read availability and counts for the authorized scope of this agent's knowledge store: vault, agent, store state, writesEnabled, record count and the ontology fingerprint writes need (scope only when not private, issues only when present). Write receipts also return the fingerprint.",
      input: empty,
      output: Type.Union([LeanStatusOutput, StatusOutput]),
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
        "Resolve an exact ID, title or alias within scope. IDs are case-sensitive. Names normalize Unicode, case and whitespace. Returns found, ambiguous or missing independently of the keyword index. Use knowledge_grep to discover or follow up a miss. Defaults to active records. Historical filters are explicit. Invalid, withdrawn and unavailable dependencies are excluded. Hits give ID, title, type, revision and hash prefix. Use knowledge_record for details or knowledge_records for inventory.",
      input: LookupInput,
      output: Type.Union([LeanLookupOutput, LookupOutput]),
      tool: { name: "knowledge_lookup", label: "Resolve knowledge identity" },
    },
    records: {
      kind: "query",
      description:
        "List current eligible authorized records exhaustively with pagination, optionally filtered by kind, ontology type/alias, ID/title/alias text, dates or assertion origin. Rows: id, revision, 16-character hash; pages add title/type, claims add kind, day, text, linked page titles and source, relationships add from/to. lifecycle=all is an explicit historical inventory including inactive/invalid records. Responses are byte-bounded and may return fewer rows than requested; follow nextOffset, not offset+limit.",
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
        "Read one saved record by stable ID: id, revision, full hash; pages add title, type, aliases, tags, dependencies, non-empty domain fields and body; claims add kind, date, due date, owner, linked pages, source, attribution and text; partial identity, supersession and merge redirects appear when present. maxChars (default 12,000) bounds the whole response by shortening the text, never identity or metadata; follow nextOffset with offset and compare hashes. includeEvidence=true adds citation locators and short excerpts (follow nextEvidenceOffset with evidenceOffset); read full passages with knowledge_evidence_read. Use knowledge_verify for structural and link checks and knowledge_connections for neighbors. Missing/duplicate IDs return null. Never edit from a truncated body.",
      input: AgentRecordInput,
      output: LeanRecordOutput,
      tool: { name: "knowledge_record", label: "Inspect knowledge" },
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
        "List authorized types and descriptions (50/page) and the fingerprint for writes. For fields, endpoint constraints and provenance use view=definitions with name (10/page). includeRecords adds up to 20 examples/type. Use knowledge_records for a full list. view=sources lists paths. Read YAML for debugging with sourcePath and maxChars (default 12,000). view=diagnostics lists issues. Follow nextOffset with the same view/filters. Source offsets count characters, others count items. Behavior flags describe definitions only.",
      input: OntologyInput,
      output: Type.Union([LeanOntologyOutput, OntologyOutput]),
      tool: { name: "knowledge_ontology", label: "Inspect ontology" },
    },
    diagnostics: {
      kind: "query",
      description:
        "Read current authorized-scope validation findings and merge candidates. mergeCandidates groups current pages of one type that share an identity-key alias such as discord:<id> (strong) or a title (weak); confirm identity before calling knowledge_merge. Not a mutation or ingestion history. Files are never repaired or rewritten.",
      input: empty,
      output: Type.Object({
        issues,
        total: Type.Integer(),
        truncated: Type.Boolean(),
        checkedAt: text(40),
        mergeCandidates: Type.Optional(Type.Array(MergeCandidate, { maxItems: 100 })),
      }),
      tool: { name: "knowledge_diagnostics", label: "Vault diagnostics" },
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
  timeline: typeof ChronicleOutput;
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
  merge: typeof Receipt;
  unmerge: typeof Receipt;
  recall: typeof Receipt;
  resume: typeof Receipt;
  status: typeof StatusOutput;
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
    [K in Exclude<keyof Operations, AgentOnly>]: K extends keyof FullOutputs
      ? Omit<Operations[K], "output"> & { output: FullOutputs[K] }
      : Operations[K];
  };
};
