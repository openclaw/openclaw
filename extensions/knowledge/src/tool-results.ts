import type { FeatureHandlers, FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import type { Static } from "typebox";
import { Check } from "typebox/value";
import {
  DayInput,
  LastSeenInput,
  TimelineInput,
  type ChronicleOutput,
  type LastSeenOutput,
} from "./chronicle-contract.js";
import { serviceContract, type contract, type FullOutputContract } from "./contract.js";
import type { EvidenceReadOutput } from "./evidence-read-contract.js";
import type { ReconcileEvidenceOutput } from "./evidence-reconciliation-contract.js";
import { hashPrefix } from "./hash-fence.js";
import type { SourceCheckOutput, VerifyOutput } from "./ingestion-contract.js";
import type { OntologyOutput, RecordOutput } from "./inspection-contract.js";
import type { Receipt } from "./mutation-contract.js";
import type { RememberOutput } from "./remember-contract.js";
import type { FullHit, LookupOutput, SearchOutput } from "./retrieval-contract.js";
import type { StoreState } from "./stores-contract.js";
import { splitsPair } from "./text-window.js";
import {
  COMPACT_SNIPPET_CHARS,
  type LeanChronicleItem,
  type LeanChronicleOutput,
  type LeanEvidence,
  type LeanEvidenceReadOutput,
  type LeanHit,
  type LeanLastSeenOutput,
  type LeanLookupOutput,
  type LeanOntologyOutput,
  type LeanReceipt,
  type LeanRecordOutput,
  type LeanRecordsOutput,
  type LeanRememberOutput,
  type LeanSearchOutput,
  type LeanSourceCheckOutput,
  type LeanStatusOutput,
  type LeanVerifyOutput,
} from "./tool-result-contract.js";
import {
  inactive,
  pageRow,
  stripComments,
  summaryRow,
  type PageRow as PageRowValue,
  type Ref,
} from "./tool-rows.js";

// Agent tools return what an agent needs and nothing more; their inputs select
// data, never response shape. Complete receipts stay behind targeted tools
// (knowledge_mutation, knowledge_history). Control UI, operator and command
// callers receive complete outputs, through *_detail operations where an
// agent tool has none.

/** Default page size for agent search/lookup calls that omit limit. */
const AGENT_HIT_LIMIT = 10;
/** Default whole-response bound for an agent knowledge_record read. */
const AGENT_RECORD_MAX_CHARS = 12000;
// Full snippets open 100 characters before the match; keep a little lead-in.
const MATCH_OFFSET = 100,
  LEAD_IN = 40;
// A bounded record read always advances through a long body by at least this much.
const MIN_BODY_PROGRESS = 256;

const nextOffset = (value: number | null) => (value === null ? {} : { nextOffset: value });
// Snapshots exist to compare pages; a single page has nothing to compare, while a
// later page, including the last, still carries the snapshot to compare.
const paging = (next: number | null, offset: number, snapshot?: string | null) => ({
  ...(next === null ? {} : { nextOffset: next }),
  ...(snapshot && (next !== null || offset > 0) ? { snapshot } : {}),
});
const coverage = (c: { complete: boolean; message: string }) =>
  c.complete ? {} : { coverage: { complete: false as const, message: c.message } };
// knowledge_record
type InspectedEvidence = NonNullable<RecordOutput["evidence"]>[number];
// Keep the writable citation intact alongside the read-only preview.
const leanEvidence = ({
  excerpt,
  verified,
  excerptTruncated,
  ...citation
}: InspectedEvidence): Static<typeof LeanEvidence> => ({
  ...citation,
  ...(excerpt ? { excerpt } : {}),
  ...(verified ? {} : { verified: false as const }),
  ...(excerptTruncated ? { excerptTruncated: true as const } : {}),
});
const ref = (r: { id: string; title?: string }): Static<typeof Ref> => ({
  id: r.id,
  ...(r.title ? { title: r.title } : {}),
});
const present = <K extends string, V>(key: K, value: V | undefined | null) => {
  const empty = value === undefined || value === null || (Array.isArray(value) && !value.length);
  // SAFETY: the computed key is exactly K, present only with a non-empty value.
  return (empty ? {} : { [key]: value }) as Partial<Record<K, V>>;
};

function leanRecord(
  output: RecordOutput,
  input: { offset?: number; maxChars?: number; includeEvidence?: boolean },
): LeanRecordOutput {
  const r = output.record;
  const extras = {
    ...present("issues", output.issues),
    ...(output.mergedInto ? { mergedInto: ref(output.mergedInto) } : {}),
    ...(output.mergedFrom?.length ? { mergedFrom: output.mergedFrom.map(ref) } : {}),
    ...present("redirects", output.redirects),
  };
  if (!r) {
    return { record: null, ...extras };
  }
  const m = r.metadata ?? {};
  const claim = r.kind === "claim";
  // Linked pages the read summarized come first; further entity IDs follow without
  // titles. Authored IDs of merged pages count as the pages they resolve to.
  const current = (id: string) => output.redirects?.find((x) => x.from === id)?.to ?? id;
  const summarized = new Set((r.about ?? []).map((a) => a.id));
  const about = [
    ...(r.about ?? []).map(ref),
    ...[...new Set((m.entities ?? []).map(current))]
      .filter((id) => !summarized.has(id))
      .map((id) => ({ id })),
  ].slice(0, 100);
  const fields = m.fields && Object.keys(m.fields).length ? m.fields : undefined;
  // Only an occurrence date: when Knowledge recorded a claim is not when it happened.
  const date = claim ? (m.occurred_at ?? r.occurredAt) : undefined;
  const confidence = m.attribution_confidence;
  const lean: LeanRecordOutput = {
    record: {
      id: r.id,
      revision: r.revision,
      hash: r.hash,
      ...inactive(r.lifecycle),
      ...(claim ? { claimKind: r.claimKind ?? r.type } : { title: r.title, type: r.type }),
      ...(date ? { date } : {}),
      ...(m.due_at ? { dueAt: m.due_at } : {}),
      ...(r.owner ? { owner: ref(r.owner) } : {}),
      ...(r.kind === "relationship" && r.from && r.to ? { from: r.from, to: r.to } : {}),
      ...(m.aliases?.length ? { aliases: m.aliases } : {}),
      ...(m.tags?.length ? { tags: m.tags } : {}),
      ...(m.dependencies?.length ? { dependencies: m.dependencies } : {}),
      ...(fields ? { fields } : {}),
      ...(m.identity?.status === "partial"
        ? { identity: { status: "partial" as const, context: m.identity.context } }
        : {}),
      ...(about.length ? { about } : {}),
      ...(r.source ? { source: ref(r.source) } : {}),
      ...(r.attribution ? { attribution: r.attribution } : {}),
      ...(confidence && confidence.level !== "high"
        ? { attributionConfidence: { level: confidence.level, basis: confidence.basis } }
        : {}),
      ...(r.assertionOrigin && r.assertionOrigin !== "source"
        ? { assertionOrigin: r.assertionOrigin }
        : {}),
      ...(m.subject_hint ? { subjectHint: m.subject_hint } : {}),
      ...(m.superseded_by ? { supersededBy: m.superseded_by } : {}),
      ...(r.body === undefined
        ? {}
        : claim
          ? { text: claimText(output, r.body, input.offset) }
          : { body: r.body }),
    },
    ...(output.content.nextOffset === null
      ? {}
      : { nextOffset: output.content.nextOffset, totalChars: output.content.totalChars }),
    ...extras,
    ...(input.includeEvidence
      ? {
          ...present("evidence", output.evidence?.map(leanEvidence)),
          ...present("evidenceTotal", output.evidenceTotal),
          ...present("evidenceSourceTotal", output.evidenceSourceTotal),
          ...present("nextEvidenceOffset", output.nextEvidenceOffset),
          ...present(
            "sourceFiles",
            output.sourceFiles?.map(({ evidence: e, citations }) => ({
              path: e.path,
              sha256: e.sha256,
              ...(e.filename ? { filename: e.filename } : {}),
              citations,
            })),
          ),
          ...present("sourceFilesTotal", output.sourceFilesTotal),
          ...present(
            "identityEvidence",
            output.identityEvidence
              ?.filter((i) => i.evidence.length)
              .map((i) => ({ id: i.id, evidence: i.evidence.map(leanEvidence) })),
          ),
          ...present(
            "relatedStatements",
            output.relatedStatements?.map((s) => ({
              id: s.record.id,
              revision: s.record.revision,
              ...(s.record.hash ? { hash: hashPrefix(s.record.hash) } : {}),
              relation: s.relation,
              incoming: s.incoming,
              basis: s.basis,
              ...(s.text ? { text: stripComments(s.text) } : {}),
              ...(s.source ? { source: ref(s.source) } : {}),
              ...(s.assertionOrigin && s.assertionOrigin !== "source"
                ? { assertionOrigin: s.assertionOrigin }
                : {}),
            })),
          ),
        }
      : {}),
    ...present("omitted", output.omitted),
  };
  return boundLeanRecord(lean, output, input.maxChars ?? AGENT_RECORD_MAX_CHARS);
}

// maxChars bounds the complete serialized response, including the continuation
// fields a cut adds. The text window (page body or claim text) is what shrinks;
// requested evidence keeps its own limits. Identity and metadata are never cut, so
// a record whose metadata alone exceeds maxChars returns it whole with a short
// text window and a continuation.
// A cut claim shows its text as stored, so offsets continue over the stored text.
function boundLeanRecord(
  lean: LeanRecordOutput,
  output: RecordOutput,
  maxChars: number,
): LeanRecordOutput {
  const record = lean.record;
  const size = () => JSON.stringify(lean).length;
  if (!record || size() <= maxChars) {
    return lean;
  }
  const key = record.body !== undefined ? "body" : record.text !== undefined ? "text" : undefined;
  if (!key) {
    return lean;
  }
  const value = key === "text" ? (output.record?.body ?? "") : record[key]!;
  const offset = output.content.offset,
    totalChars = output.content.totalChars,
    before = { nextOffset: lean.nextOffset, totalChars: lean.totalChars, presented: record[key]! };
  lean.nextOffset = offset + value.length;
  lean.totalChars = totalChars;
  let keep = value.length;
  record[key] = value;
  while (keep > 0 && size() > maxChars) {
    keep = Math.max(0, keep - (size() - maxChars));
    if (splitsPair(value, keep)) {
      keep--;
    }
    record[key] = value.slice(0, keep);
  }
  // A response whose identity and fields alone exceed the bound still advances.
  if (keep === 0 && value.length) {
    keep = Math.min(value.length, MIN_BODY_PROGRESS);
    if (splitsPair(value, keep)) {
      keep--;
    }
    record[key] = value.slice(0, keep);
  }
  if (keep < value.length) {
    lean.nextOffset = offset + keep;
    return lean;
  }
  // Nothing was cut: keep only the continuation the read already had.
  record[key] = before.presented;
  if (before.nextOffset === undefined) {
    delete lean.nextOffset;
    delete lean.totalChars;
  } else {
    lean.nextOffset = before.nextOffset;
    lean.totalChars = before.totalChars;
  }
  return lean;
}

// Comments are stripped only from complete claim text; a window shows the text as
// stored, so offsets continue over it exactly.
const claimText = (output: RecordOutput, text: string, requestedOffset?: number) =>
  requestedOffset === undefined && output.content.offset === 0 && output.content.nextOffset === null
    ? stripComments(text)
    : text;

// knowledge_grep / knowledge_lookup
function snippet(hit: FullHit) {
  const value = hit.snippet.text;
  // A snippet that does not start at the field start has the match at MATCH_OFFSET.
  const from = hit.snippet.start > 0 ? Math.max(0, MATCH_OFFSET - LEAD_IN) : 0;
  let to = Math.min(value.length, from + COMPACT_SNIPPET_CHARS);
  if (splitsPair(value, to)) {
    to--;
  }
  return stripComments(value.slice(from, to));
}

function leanHit(hit: FullHit, withSnippet: boolean): LeanHit {
  const r = hit.record;
  return {
    id: r.id,
    // A claim's title repeats its text; the snippet shows the text.
    ...(r.kind === "claim" && withSnippet ? {} : { title: r.title }),
    ...(r.kind === "page" ? {} : { kind: r.kind }),
    type: r.type,
    revision: hit.citation.revision,
    hash: hashPrefix(hit.citation.hash),
    ...inactive(r.lifecycle),
    ...(withSnippet ? { snippet: snippet(hit) } : {}),
    ...(hit.via ? { via: { id: hit.via.id, revision: hit.via.revision } } : {}),
  };
}

const leanSearch = (o: SearchOutput): Static<typeof LeanSearchOutput> => ({
  // Tells the agent a default search fell back to any-word matching.
  ...(o.queryMode === "any" ? { queryMode: o.queryMode } : {}),
  hits: o.hits.map((h) => leanHit(h, true)),
  resultCount: o.resultCount,
  total: o.total,
  ...paging(o.nextOffset, o.offset, o.index.snapshot),
  ...coverage(o.coverage),
  ...(o.index.state === "ready"
    ? {}
    : { index: { state: "unavailable" as const, message: o.index.message } }),
});

const leanLookup = (o: LookupOutput): Static<typeof LeanLookupOutput> => ({
  outcome: o.outcome,
  hits: o.hits.map((h) => leanHit(h, false)),
  resultCount: o.resultCount,
  total: o.total,
  ...nextOffset(o.nextOffset),
  ...coverage(o.coverage),
  ...(o.redirectedFrom ? { redirectedFrom: o.redirectedFrom } : {}),
});

// knowledge_timeline / knowledge_chronicle_*
type Item = ChronicleOutput["items"][number];
const temporalRow = (r: Item["record"]): PageRowValue =>
  pageRow({ ...r, valid: true, hash: r.hash });

function leanItem(item: Item): Static<typeof LeanChronicleItem> {
  const r = item.record,
    summary = stripComments(item.summary);
  return {
    date: item.date.slice(0, 10),
    id: r.id,
    // A claim's title repeats its text, which the summary carries.
    ...(r.kind === "claim" ? {} : { title: r.title }),
    type: r.type,
    revision: r.revision,
    hash: hashPrefix(r.hash),
    ...(summary ? { summary } : {}),
    ...(item.claims === undefined ? {} : { claims: item.claims }),
    ...(item.noteRecord ? { noteRecord: item.noteRecord } : {}),
    ...inactive(r.lifecycle),
    ...(r.supersededBy ? { supersededBy: r.supersededBy } : {}),
  };
}

const leanChronicle = (o: ChronicleOutput): Static<typeof LeanChronicleOutput> => ({
  items: o.items.map(leanItem),
  total: o.total,
  ...paging(o.nextOffset, o.offset, o.snapshot),
  ...coverage(o.coverage),
  ...(o.sources ? { sources: o.sources.map(temporalRow) } : {}),
});

const leanLastSeen = (o: Static<typeof LastSeenOutput>): Static<typeof LeanLastSeenOutput> => ({
  entity: o.entity,
  last: o.last ? leanItem(o.last) : null,
  // The message explains an empty answer; a found item speaks for itself.
  ...(o.last ? {} : { message: o.message }),
  ...(o.sources ? { sources: o.sources.map(temporalRow) } : {}),
});

// knowledge_records
type RecordsFull = {
  records: Parameters<typeof summaryRow>[0][];
  endpoints?: Parameters<typeof pageRow>[0][];
  total: number;
  nextOffset: number | null;
  facets?: { kinds: Record<string, number>; origins: Record<string, number> };
};
const leanRecords = (o: RecordsFull): Static<typeof LeanRecordsOutput> => ({
  records: o.records.map((r) => summaryRow(r)),
  ...(o.endpoints ? { endpoints: o.endpoints.map(pageRow) } : {}),
  total: o.total,
  ...nextOffset(o.nextOffset),
  ...(o.facets && Object.keys(o.facets.kinds).length ? { facets: o.facets } : {}),
});

// knowledge_ontology
const nonEmpty = <K extends string, T>(key: K, value: T[] | undefined) =>
  // SAFETY: the computed key is exactly K, present only with a non-empty array.
  (value?.length ? { [key]: value } : {}) as Partial<Record<K, T[]>>;

function leanOntology(o: OntologyOutput): Static<typeof LeanOntologyOutput> {
  const definitions = o.view === "definitions";
  return {
    fingerprint: o.fingerprint,
    ...(o.available ? {} : { available: false as const }),
    ...(o.definitions
      ? {
          definitions: o.definitions.map((d) => ({
            name: d.name,
            kind: d.kind,
            description: d.description,
            // Type aliases matter when authoring against one definition, not in the catalog.
            ...(definitions ? nonEmpty("aliases", d.aliases) : {}),
            ...(d.directory ? { directory: d.directory } : {}),
            ...nonEmpty("fields", d.fields),
            ...nonEmpty("fromTypes", d.fromTypes),
            ...nonEmpty("toTypes", d.toTypes),
            ...nonEmpty("pathPrefixes", d.pathPrefixes),
            ...(d.behaviors ? { behaviors: d.behaviors } : {}),
            ...(d.records ? { records: d.records.map(pageRow) } : {}),
            ...(d.recordsTruncated ? { recordsTruncated: true } : {}),
          })),
        }
      : {}),
    ...(o.sources
      ? { sources: o.sources.map((s) => ({ path: s.path, valid: s.valid, name: s.name })) }
      : {}),
    ...(o.source ? { source: o.source } : {}),
    ...(o.issues ? { issues: o.issues, chain: o.chain ?? [] } : {}),
    ...(o.totalIssues ? { totalIssues: o.totalIssues } : {}),
    total: o.total,
    ...nextOffset(o.nextOffset),
  };
}

// knowledge_status
type StatusFull = {
  vault: string;
  agent: string;
  store: Static<typeof StoreState>;
  scope: string;
  writesEnabled: boolean;
  records: number;
  ontologyFingerprint: string;
  issues: number;
  message?: string;
};
const leanStatus = (o: StatusFull): Static<typeof LeanStatusOutput> => ({
  vault: o.vault,
  agent: o.agent,
  store: o.store,
  // Private is the default scope; only a conversation scope is called out.
  ...(o.scope === "private" ? {} : { scope: o.scope }),
  writesEnabled: o.writesEnabled,
  records: o.records,
  ontologyFingerprint: o.ontologyFingerprint,
  ...(o.issues ? { issues: o.issues } : {}),
  ...(o.message ? { message: o.message } : {}),
});

// knowledge_verify
const leanVerify = (
  o: VerifyOutput,
  input: { offset?: number },
): Static<typeof LeanVerifyOutput> => ({
  checked: o.checked,
  passed: o.passed,
  failed: o.failed,
  ...(o.problems.length ? { problems: o.problems } : {}),
  ...(o.totalProblems > o.problems.length ? { totalProblems: o.totalProblems } : {}),
  ...paging(o.nextOffset, input.offset ?? 0, o.snapshot),
  ...(o.index === "ready" ? {} : { index: "unavailable" as const }),
});

// knowledge_evidence_read
// Verification is always true on success (failures throw); the request names the record and file.
const leanEvidenceRead = (o: EvidenceReadOutput): Static<typeof LeanEvidenceReadOutput> => ({
  text: o.text,
  range: o.range,
  ...(o.nextCursor === null ? {} : { nextCursor: o.nextCursor }),
});

// Write receipts

/**
 * The new revision and hash of what changed, the state only when not published,
 * and the ontology fingerprint the next write needs.
 */
function leanReceipt(r: Receipt, keepRequestId = false): LeanReceipt {
  const items = r.items;
  return {
    ...(keepRequestId ? { requestId: r.requestId } : {}),
    id: r.id,
    revision: r.revision,
    hash: r.hash,
    ...(r.state !== "published" || !r.id ? { state: r.state, message: r.message } : {}),
    ...(items?.length
      ? {
          items: items.map(({ key, id, revision, hash }) => ({ key, id, revision, hash })),
        }
      : {}),
    ...(r.impact?.total ? { impact: { items: r.impact.items, total: r.impact.total } } : {}),
    ...(r.merge ? { merge: r.merge } : {}),
    ...(r.budget ? { budget: r.budget } : {}),
    ...(r.ontologyFingerprint ? { ontologyFingerprint: r.ontologyFingerprint } : {}),
    // A recorded local Git checkpoint is the normal case; anything else needs attention.
    ...(r.git && r.git.state !== "committed" ? { git: r.git } : {}),
  };
}

function leanRemember(o: RememberOutput): Static<typeof LeanRememberOutput> {
  const receipt = o.receipt ? leanReceipt(o.receipt, true) : null;
  if (receipt && o.receipt?.state === "conflict") {
    return {
      items: [],
      receipt,
      error: `Knowledge could not publish request ${o.receipt.requestId}. ${o.receipt.message} Inspect its receipt with knowledge_mutation.`,
    };
  }
  const receiptOnly = o.receipt?.state === "published" && o.items.length === 0;
  if (receipt && receiptOnly) {
    receipt.state = "published";
    receipt.message = o.message;
  }
  return {
    items: o.items,
    ...(receiptOnly ? { message: o.message } : {}),
    ...(o.requestId ? { requestId: o.requestId } : {}),
    receipt,
  };
}

// A changed source is reconciled against the prior batch's requestId, so it stays.
const leanSourceCheck = (
  o: Static<typeof SourceCheckOutput>,
): Static<typeof LeanSourceCheckOutput> => ({
  state: o.state,
  receipt: o.receipt ? leanReceipt(o.receipt, true) : null,
  message: o.message,
});

const leanReconcileEvidence = (o: Static<typeof ReconcileEvidenceOutput>) =>
  o.state === "preview" ? o : leanReceipt(o);

type Connection = Awaited<
  ReturnType<FeatureHandlers<FullOutputContract>["connections_detail"]>
>["connections"][number];
const isRow = (row: Connection): row is Exclude<Connection, { record: unknown }> =>
  !("record" in row);

type Handler<I, O> = (input: I, context: FeatureInvocationContext) => O | Promise<O>;

/** Project one handler's output for agent tool calls; other callers get it complete. */
function project<I, O, L>(
  handler: Handler<I, O>,
  lean: (output: O, input: I) => L,
): Handler<I, O | L> {
  return async (input, context) => {
    const output = await handler(input, context);
    return context.source === "tool" ? lean(output, input) : output;
  };
}

/** Agent search and lookup default to a short page. */
function agentLimit<I extends { limit?: number }, O>(handler: Handler<I, O>): Handler<I, O> {
  return (input, context) =>
    handler(
      context.source === "tool" && input.limit === undefined
        ? { ...input, limit: AGENT_HIT_LIMIT }
        : input,
      context,
    );
}

/**
 * Wrap the service handlers for agent tools and add the agent-only reads, which
 * call their *_detail operation with the data the agent asked for.
 */
export function leanToolResults(
  h: FeatureHandlers<FullOutputContract>,
): FeatureHandlers<typeof contract> {
  const receipt = <I>(handler: Handler<I, Receipt>) =>
    project(handler, (o: Receipt) => leanReceipt(o));
  return {
    ...h,
    record: async (input, context) =>
      leanRecord(
        await h.record_detail(
          // The agent input is a subset of the complete read's input.
          input,
          context,
        ),
        input,
      ),
    // Storage builds compact rows itself, inside its byte budget.
    connections: async (input, context) => {
      const { endpoints: _endpoints, ...output } = await h.connections_detail(input, context);
      return { ...output, connections: output.connections.filter(isRow) };
    },
    records: async (input, context) =>
      leanRecords(await h.records_detail({ ...input, includeCards: true }, context)),
    grep: agentLimit(project(h.grep, leanSearch)),
    lookup: agentLimit(project(h.lookup, leanLookup)),
    timeline: async ({ mode, ...input }, context) => {
      if (mode === "day" && Check(DayInput, input)) {
        const result = await h.chronicle_day(input, context);
        return context.source === "tool" ? leanChronicle(result) : result;
      }
      if (mode === "last_seen" && Check(LastSeenInput, input)) {
        const result = await h.chronicle_last_seen(input, context);
        return context.source === "tool" ? leanLastSeen(result) : result;
      }
      if (mode === undefined && Check(TimelineInput, input)) {
        const result = await h.timeline(input, context);
        return context.source === "tool" ? leanChronicle(result) : result;
      }
      throw new Error(
        "Invalid timeline fields for this mode. Use date for day, entity for last_seen, or since/until for a range.",
      );
    },
    history: (input, context) => {
      if (input.sequence !== undefined && Check(serviceContract.operations.revision.input, input)) {
        return h.revision(input, context);
      }
      if (Check(serviceContract.operations.history.input, input)) {
        return h.history(input, context);
      }
      throw new Error(
        "For a historical revision supply sequence, optional offset and maxChars; otherwise use id, offset and limit.",
      );
    },
    ontology: project(h.ontology, leanOntology),
    status: async ({ view }, context) => {
      if (view === "diagnostics") {
        return h.diagnostics({}, context);
      }
      const result = await h.status({}, context);
      return context.source === "tool" ? leanStatus(result) : result;
    },
    verify: project(h.verify, leanVerify),
    evidence_read: project(h.evidence_read, leanEvidenceRead),
    source_check: project(h.source_check, leanSourceCheck),
    remember: project(h.remember, leanRemember),
    reconcile_evidence: project(h.reconcile_evidence, leanReconcileEvidence),
    publish_batch: receipt(h.publish_batch),
    annotate: receipt(h.annotate),
    edit_body: receipt(h.edit_body),
    extract_section: receipt(h.extract_section),
    save_page: receipt(h.save_page),
    create_claim: receipt(h.create_claim),
    create_relationship: receipt(h.create_relationship),
    correct: receipt(h.correct),
    withdraw: receipt(h.withdraw),
    supersede: receipt(h.supersede),
    merge: receipt(({ undo, ...input }, context) => {
      if (!undo) {
        return h.merge(input, context);
      }
      const { absorbed: merged, ...rest } = input;
      const inverse = { ...rest, merged };
      if (!Check(serviceContract.operations.unmerge.input, inverse)) {
        throw new Error(
          "Undo takes the two current page fences and a reason, not a new title, body or evidence.",
        );
      }
      return h.unmerge(inverse, context);
    }),
    recall: receipt(h.recall),
    resume: receipt(h.resume),
  };
}
