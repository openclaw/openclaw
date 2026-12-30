import type { FeatureHandlers, FeatureInvocationContext } from "openclaw/plugin-sdk/feature-plugin";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { Static } from "typebox";
import type { ChronicleOutput, LastSeenOutput } from "./chronicle-contract.js";
import type { contract, FullOutputContract } from "./contract.js";
import type { EvidenceReadOutput } from "./evidence-read-contract.js";
import type { ReconcileEvidenceOutput } from "./evidence-reconciliation-contract.js";
import { hashPrefix } from "./hash-fence.js";
import type { SourceCheckOutput, VerifyOutput } from "./ingestion-contract.js";
import type { OntologyOutput, RecordOutput } from "./inspection-contract.js";
import { COMPACT_SNIPPET_CHARS, COMPACT_SNIPPET_LEAD_IN } from "./limits.js";
import type { Receipt } from "./mutation-contract.js";
import type { RememberOutput } from "./remember-contract.js";
import type { FullHit, LookupOutput, SearchOutput, WorkerSearchHit } from "./retrieval-contract.js";
import { digest } from "./scan-primitives.js";
import { canonicalJson } from "./store-revisions.js";
import { snippetBounds, splitsPair } from "./text-window.js";
import type {
  LeanChronicleItem,
  LeanChronicleOutput,
  LeanEvidence,
  LeanEvidenceReadOutput,
  LeanHit,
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
} from "./tool-result-contract.js";
import {
  inactive,
  pageRow,
  stripComments,
  summaryRow,
  type PageRow as PageRowValue,
  type Ref,
} from "./tool-rows.js";

const AGENT_HIT_LIMIT = 10;
const AGENT_RECORD_MAX_CHARS = 12000;
const MATCH_OFFSET = 100;
const MIN_BODY_PROGRESS = 256;

const nextOffset = (value: number | null) => (value === null ? {} : { nextOffset: value });
const paging = (next: number | null, offset: number, snapshot?: string | null) => ({
  ...(next === null ? {} : { nextOffset: next }),
  ...(snapshot && (next !== null || offset > 0) ? { snapshot } : {}),
});
const coverage = (c: { complete: boolean; message: string }) =>
  c.complete ? {} : { coverage: { complete: false as const, message: c.message } };
type InspectedEvidence = NonNullable<RecordOutput["evidence"]>[number];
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
  const current = (id: string) => output.redirects?.find((x) => x.from === id)?.to ?? id;
  const summarized = new Set((r.about ?? []).map((a) => a.id));
  const about = [
    ...(r.about ?? []).map(ref),
    ...[...new Set((m.entities ?? []).map(current))]
      .filter((id) => !summarized.has(id))
      .map((id) => ({ id })),
  ].slice(0, 100);
  const fields = m.fields && Object.keys(m.fields).length ? m.fields : undefined;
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

const claimText = (output: RecordOutput, text: string, requestedOffset?: number) =>
  requestedOffset === undefined && output.content.offset === 0 && output.content.nextOffset === null
    ? stripComments(text)
    : text;

function snippet(hit: WorkerSearchHit) {
  const value = hit.snippet.text;
  let from = hit.snippet.start > 0 ? MATCH_OFFSET - COMPACT_SNIPPET_LEAD_IN : 0;
  if (hit.compactMatchOffset !== undefined) {
    from = hit.compactMatchOffset - COMPACT_SNIPPET_LEAD_IN;
    if (splitsPair(value, from)) {
      from++;
    }
  }
  const { start, end } = snippetBounds(value, from, COMPACT_SNIPPET_CHARS);
  return stripComments(value, start, end, hit.compactCommentContinues);
}

function leanHit(
  hit: FullHit,
  withSnippet: boolean,
  fences?: SearchOutput["writeFences"],
): LeanHit {
  const r = hit.record;
  const hash = hashPrefix(hit.citation.hash);
  return {
    id: r.id,
    ...(r.kind === "claim" && withSnippet ? {} : { title: r.title }),
    ...(r.kind === "page" ? {} : { kind: r.kind }),
    type: r.type,
    revision: hit.citation.revision,
    hash,
    ...(fences && r.kind !== "page"
      ? {
          correctionRef: [
            r.id,
            hit.citation.revision,
            hash,
            fences.expectedVaultId,
            fences.expectedOntologyFingerprint,
          ].join(":"),
        }
      : {}),
    ...inactive(r.lifecycle),
    ...(withSnippet ? { snippet: snippet(hit) } : {}),
    ...(hit.via ? { via: { id: hit.via.id, revision: hit.via.revision } } : {}),
  };
}

const leanSearch = (
  o: SearchOutput,
  refs?: Map<string, string>,
): Static<typeof LeanSearchOutput> => ({
  ...(o.writeFences ? { writeFences: o.writeFences } : {}),
  ...(o.queryMode === "any" ? { queryMode: o.queryMode } : {}),
  hits: o.hits.map((h) => {
    const hit = leanHit(h, true, o.writeFences);
    if (refs && hit.correctionRef) {
      const short = hashPrefix(digest(hit.correctionRef));
      const key =
        refs.has(short) && refs.get(short) !== hit.correctionRef ? hit.correctionRef : short;
      refs.set(key, hit.correctionRef);
      hit.correctionRef = key;
    }
    return hit;
  }),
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

type Item = ChronicleOutput["items"][number];
const temporalRow = (r: Item["record"]): PageRowValue =>
  pageRow({ ...r, valid: true, hash: r.hash });

function leanItem(item: Item): Static<typeof LeanChronicleItem> {
  const r = item.record,
    summary = stripComments(item.summary);
  return {
    date: item.date.slice(0, 10),
    id: r.id,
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
  ...(o.last ? {} : { message: o.message }),
  ...(o.sources ? { sources: o.sources.map(temporalRow) } : {}),
});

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

type StatusFull = Static<typeof contract.operations.status.direct.output>;
const leanStatus = (o: StatusFull): Static<typeof LeanStatusOutput> => ({
  vault: o.vault,
  agent: o.agent,
  store: o.store,
  scope: o.scope,
  writesEnabled: o.writesEnabled,
  records: o.records,
  ontologyFingerprint: o.ontologyFingerprint,
  ...(o.issues ? { issues: o.issues } : {}),
  ...(o.message ? { message: o.message } : {}),
});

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

const leanEvidenceRead = (o: EvidenceReadOutput): Static<typeof LeanEvidenceReadOutput> => ({
  text: o.text,
  range: o.range,
  ...(o.nextCursor === null ? {} : { nextCursor: o.nextCursor }),
});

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

type PluginCorrections = {
  binding: string;
  readings: Set<string>;
  pages: Map<string, { sha256: string; attribution: string; source?: string }>;
  refs: Map<string, string>;
  pending: Set<string>;
};

export function pluginCorrections(
  bindings?: Readonly<Record<string, unknown>>,
): PluginCorrections | undefined {
  const run = bindings?.knowledge_plugin_corrections;
  if (!isRecord(run)) {
    return undefined;
  }
  const { refs, pending, binding, readings, pages } = run;
  if (
    refs instanceof Map &&
    pending instanceof Set &&
    typeof binding === "string" &&
    readings instanceof Set &&
    pages instanceof Map
  ) {
    return { refs, pending, binding, readings, pages };
  }
  return undefined;
}

function requireScribeEvidence(run: PluginCorrections, citations: unknown) {
  const current = new Set([...run.pages.values()].flatMap((page) => page.source ?? []));
  if (
    !Array.isArray(citations) ||
    !citations.length ||
    !citations.every(
      (item: unknown) =>
        isRecord(item) && typeof item.source === "string" && current.has(item.source),
    )
  ) {
    throw new Error(
      "Cite evidence from this run. Use knowledge_record with includeEvidence=true on the page you just saved and copy its source ID.",
    );
  }
}

const replacementKey = (replacement: unknown) =>
  `replacement:${digest(canonicalJson(replacement))}`;

export function trackPluginCorrection(run: PluginCorrections, input: unknown) {
  const args = isRecord(input) ? input : {};
  const reference = typeof args.correctionRef === "string" ? args.correctionRef : args.id;
  const refValue = typeof reference === "string" ? reference : "";
  const full = run.refs.get(refValue);
  const target = (full ?? refValue).split(":")[0]!;
  if (full || [...run.refs.values()].some((known) => known.startsWith(`${target}:`))) {
    run.pending.add(target);
    return;
  }
  run.pending.add(isRecord(args.replacement) ? replacementKey(args.replacement) : "unknown");
}

function project<I, O, L>(
  handler: Handler<I, O>,
  lean: (output: O, input: I, context: Extract<FeatureInvocationContext, { source: "tool" }>) => L,
): Handler<I, O | L> {
  return async (input, context) => {
    const output = await handler(input, context);
    return context.source === "tool" ? lean(output, input, context) : output;
  };
}

function agentLimit<I extends { limit?: number }, O>(handler: Handler<I, O>): Handler<I, O> {
  return (input, context) =>
    handler(
      context.source === "tool" && input.limit === undefined
        ? { ...input, limit: AGENT_HIT_LIMIT }
        : input,
      context,
    );
}

export function leanToolResults(
  h: FeatureHandlers<FullOutputContract>,
): FeatureHandlers<typeof contract> {
  const receipt = <I>(handler: Handler<I, Receipt>) =>
    project(handler, (o: Receipt) => leanReceipt(o));
  const grep: typeof h.grep = (input, context) => {
    const request = context.source === "tool" ? { ...input, includeMatchOffset: true } : input;
    return h.grep(request, context);
  };
  return {
    ...h,
    record: async (input, context) => {
      const output = await h.record_detail(input, context);
      const page =
        context.source === "tool" &&
        pluginCorrections(context.tool.toolBindings)?.pages.get(input.id);
      if (page) {
        for (const citation of output.evidence ?? []) {
          if (
            citation.verified &&
            citation.sha256 === page.sha256 &&
            citation.attribution === page.attribution &&
            citation.source
          ) {
            page.source = citation.source;
          }
        }
      }
      return leanRecord(output, input);
    },
    connections: async (input, context) => {
      const { endpoints: _endpoints, ...output } = await h.connections_detail(input, context);
      return { ...output, connections: output.connections.filter(isRow) };
    },
    records: async (input, context) =>
      leanRecords(await h.records_detail({ ...input, includeCards: true }, context)),
    grep: agentLimit(
      project(grep, (output, _, context) =>
        leanSearch(output, pluginCorrections(context.tool.toolBindings)?.refs),
      ),
    ),
    lookup: agentLimit(project(h.lookup, leanLookup)),
    timeline: project(h.timeline, leanChronicle),
    chronicle_day: project(h.chronicle_day, leanChronicle),
    chronicle_last_seen: project(h.chronicle_last_seen, leanLastSeen),
    chronicle_since: project(h.chronicle_since, leanChronicle),
    ontology: project(h.ontology, leanOntology),
    status: project(h.status, leanStatus),
    verify: project(h.verify, leanVerify),
    evidence_read: project(h.evidence_read, leanEvidenceRead),
    source_check: project(h.source_check, leanSourceCheck),
    remember: project((input: Parameters<typeof h.remember>[0], context) => {
      const run = context.source === "tool" && pluginCorrections(context.tool.toolBindings);
      if (run && run.pending.size) {
        throw new Error(
          "Finish the pending correction before saving new facts. Retry knowledge_correct with the same replacement and the current claim’s correctionRef or report that the Scribe needs attention.",
        );
      }
      if (run) {
        requireScribeEvidence(run, [input.attribution]);
      }
      return h.remember(input, context);
    }, leanRemember),
    reconcile_evidence: project(h.reconcile_evidence, leanReconcileEvidence),
    publish_batch: receipt(h.publish_batch),
    annotate: receipt(h.annotate),
    edit_body: receipt(h.edit_body),
    extract_section: receipt(h.extract_section),
    save_page: project(h.save_page, (published, input, context) => {
      const run = pluginCorrections(context.tool.toolBindings);
      if (run && published.state === "published" && published.id && input.source) {
        run.pages.set(published.id, {
          sha256: digest(input.source.text),
          attribution: input.source.attribution,
        });
      }
      return leanReceipt(published);
    }),
    create_claim: receipt(h.create_claim),
    create_relationship: receipt(h.create_relationship),
    correct: async (input, context) => {
      if (context.source !== "tool") {
        return h.correct(input, context);
      }
      const run = pluginCorrections(context.tool.toolBindings);
      const replacement: unknown = input.replacement;
      if (run) {
        requireScribeEvidence(run, isRecord(replacement) && replacement.evidence);
      }
      const full = input.correctionRef && run?.refs.get(input.correctionRef);
      if (run && !full) {
        throw new Error("Copy the correctionRef from a current knowledge_grep result in this run.");
      }
      const published = await h.correct(full ? { ...input, correctionRef: full } : input, context);
      if (run && published.state === "published" && published.targetId) {
        run.pending.delete("unknown");
        run.pending.delete(published.targetId);
        run.pending.delete(replacementKey(replacement));
        if (isRecord(replacement) && replacement.kind === "claim") {
          const { kind, body, due_at, evidence } = replacement;
          run.pending.delete(replacementKey({ kind, body, due_at, evidence }));
        }
      }
      return leanReceipt(published, true);
    },
    withdraw: receipt(h.withdraw),
    supersede: receipt(h.supersede),
    merge: receipt(h.merge),
    unmerge: receipt(h.unmerge),
    recall: receipt(h.recall),
    resume: receipt(h.resume),
  };
}
