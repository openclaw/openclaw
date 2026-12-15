import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import {
  OCCURRENCE_FORMAT,
  isOccurrencePeriod,
  readClaimOccurrence,
  recordOccurrence,
} from "./claim-occurrence.js";
import { inspectEvidence } from "./evidence-files.js";
import {
  hasUnresolvedImportDate,
  importQuoteLabel,
  importSentenceText,
  matchingImportEntries,
  memoryImportSentences,
} from "./memory-import-dates.js";
import type { MemoryImportLearning } from "./memory-import-progress-contract.js";
import { id as recordId, type Envelope, type Evidence, type LoadedRecord } from "./model.js";
import type { ClaimInput, Receipt } from "./mutation-contract.js";
import {
  citationKey,
  occurrenceEvidence,
  occurrenceExcerptDigest,
  occurrenceSource,
} from "./occurrence-evidence.js";
import {
  NOTHING_SAVED,
  REMEMBER_EXCERPT_MAX_BYTES,
  type RememberItem,
  type RememberOutput,
  type RememberResult,
} from "./remember-contract.js";
import { exactLookup } from "./retrieval.js";
import { historicalInferenceKey, inferSubject, resolveHint } from "./subject-infer.js";
import type { SampleVault } from "./vault.js";

type Snapshot = Awaited<ReturnType<SampleVault["scan"]>>;
type Resolution = Pick<RememberResult, "subject" | "subjectId" | "candidates">;
export type PlannedItem = Resolution & {
  duplicateOf?: string;
  sameAs?: number;
  unresolvedDate?: true;
};
export type ClaimPayload = Omit<
  ClaimInput,
  "requestId" | "expectedVaultId" | "expectedOntologyFingerprint"
>;

const normalize = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && a.every((v) => b.includes(v));

function matchesClaim(
  record: LoadedRecord,
  kind: Envelope["claim_kind"],
  text: string,
  entities: string[],
) {
  return (
    record.metadata.claim_kind === kind &&
    normalize(record.body) === text &&
    sameSet(record.metadata.entities ?? [], entities)
  );
}

const assertionKey = (
  metadata: Pick<
    Envelope,
    | "assertion_origin"
    | "occurred_at"
    | "due_at"
    | "valid_from"
    | "valid_until"
    | "expires_at"
    | "owner"
  >,
  occurrence = metadata.occurred_at,
) =>
  JSON.stringify([
    metadata.assertion_origin ?? "source",
    occurrence,
    metadata.due_at,
    metadata.valid_from,
    metadata.valid_until,
    metadata.expires_at,
    metadata.owner,
  ]);

function itemAssertionKey(item: RememberItem) {
  return assertionKey({ ...item, assertion_origin: item.origin });
}

export function legacyRememberRepeatKey(item: RememberItem): string {
  const subject = item.subject?.trim();
  const claim = [item.kind, normalize(item.text), itemAssertionKey(item)];
  if (subject) {
    return JSON.stringify([
      claim,
      "named",
      normalize(subject),
      Check(recordId, subject) ? subject : null,
    ]);
  }
  const infer = item.infer_subject !== false;
  const hint = infer ? item.about?.trim() : undefined;
  return JSON.stringify([
    claim,
    hint ? [hint.toLowerCase().replace(/\s+/gu, " "), historicalInferenceKey(hint)] : null,
    infer ? historicalInferenceKey(item.text) : null,
  ]);
}

const locatorFields = new Set(["path", "sha256", "start_line", "end_line", "quote"]);
function isBareOccurrenceLocator(citation: Evidence): boolean {
  return Object.entries(citation).every(
    ([field, value]) => value === undefined || locatorFields.has(field),
  );
}

function retainedOccurrenceEvidence(old: Envelope, before: Evidence, metadata: Envelope) {
  const evidence = metadata.evidence ?? [];
  const originalKey = citationKey(before, old.attribution);
  if (!originalKey) {
    return undefined;
  }
  const matches = (locator: Evidence, passage: Evidence) =>
    locator.path === passage.path &&
    locator.sha256 === passage.sha256 &&
    locator.start_line === passage.start_line &&
    locator.end_line === passage.end_line &&
    (locator.source === undefined || locator.source === occurrenceSource(passage)) &&
    (["filename", "mediaType", "size"] as const).every(
      (key) => locator[key] === undefined || locator[key] === passage[key],
    ) &&
    (locator.attribution === undefined ||
      locator.attribution === (passage.attribution ?? old.attribution));
  const compatible = evidence.filter((locator) => matches(locator, before));
  const uniquelyIdentifies = (locator: Evidence, submittedKey: string) =>
    !old.evidence?.some(
      (other) => matches(locator, other) && citationKey(other, old.attribution) !== originalKey,
    ) &&
    !evidence.some(
      (other) =>
        matches(locator, other) && citationKey(other, metadata.attribution) !== submittedKey,
    );
  if (
    compatible.some(
      (locator) =>
        citationKey(locator, metadata.attribution) === originalKey &&
        uniquelyIdentifies(locator, originalKey),
    )
  ) {
    return { evidence, citation: originalKey };
  }
  const locator = compatible[0];
  if (!locator || !compatible.every(isBareOccurrenceLocator)) {
    return undefined;
  }
  const submittedKey = citationKey(locator, metadata.attribution);
  if (
    !submittedKey ||
    compatible.some((citation) => citationKey(citation, metadata.attribution) !== submittedKey) ||
    !uniquelyIdentifies(locator, submittedKey)
  ) {
    return undefined;
  }
  const { quote: _previousQuote, ...origin } = before;
  const retainedKey = citationKey({ ...origin, ...locator }, metadata.attribution);
  if (!retainedKey) {
    return undefined;
  }
  const selected = new Set(compatible);
  return {
    evidence: evidence.map((citation) =>
      selected.has(citation) ? Object.assign({}, origin, citation) : citation,
    ),
    citation: retainedKey,
  };
}

function originalOccurrencePeriod(
  prior: LoadedRecord,
  next: ClaimInput,
  metadata: Envelope,
  sourceRoot: string,
) {
  const old = prior.metadata;
  const stored = readClaimOccurrence(old);
  const effective = recordOccurrence(old, stored);
  const period = stored?.originalPeriod ?? (isOccurrencePeriod(effective) ? effective : undefined);
  if (
    !period ||
    prior.body.trim() !== next.body.trim() ||
    old.claim_kind !== next.claim_kind ||
    old.attribution !== metadata.attribution ||
    old.source_page !== metadata.source_page ||
    Boolean(old.source_event) !== Boolean(metadata.source_event) ||
    !sameSet(old.entities ?? [], next.entities ?? []) ||
    assertionKey(old, period) !== assertionKey(metadata, period)
  ) {
    return undefined;
  }
  const before = occurrenceEvidence(old, stored?.citation);
  if (!before) {
    return undefined;
  }
  const retained = retainedOccurrenceEvidence(old, before, metadata);
  if (!retained) {
    return undefined;
  }
  const passage = inspectEvidence(sourceRoot, before, REMEMBER_EXCERPT_MAX_BYTES);
  const excerptSha256 = occurrenceExcerptDigest(passage.excerpt, passage.excerptTruncated);
  if (!excerptSha256 || (stored?.originalPeriod && stored.excerptSha256 !== excerptSha256)) {
    return undefined;
  }
  metadata.evidence = retained.evidence;
  return {
    originalPeriod: period,
    citation: retained.citation,
    excerptSha256,
  };
}

export function applyClaimOccurrence(
  metadata: Envelope,
  input: ClaimInput,
  sourceRoot: string,
  corrected?: LoadedRecord,
) {
  const when = input.occurred_at;
  const period = when && when.length <= 7 ? when : undefined;
  if (when && !period) {
    metadata.occurred_at = when;
  }
  const original = corrected && originalOccurrencePeriod(corrected, input, metadata, sourceRoot);
  if (period || original) {
    const sole = original ? undefined : occurrenceEvidence(metadata);
    metadata.claim_occurrence = {
      format: OCCURRENCE_FORMAT,
      ...(period ? { period } : {}),
      ...(original ?? (sole ? { citation: citationKey(sole, metadata.attribution) } : {})),
    };
  }
}

function resolveRememberSubject(
  data: Snapshot,
  item: RememberItem,
  withdrawn: Set<string>,
): Resolution {
  const subject = item.subject;
  if (!subject?.trim()) {
    if (item.infer_subject === false) {
      return { subject: "none" };
    }
    const hinted = item.about ? resolveHint(data, item.about, withdrawn) : undefined;
    const inferred = hinted?.id ? hinted : inferSubject(data, item.text, withdrawn);
    return inferred.id ? { subject: "inferred", subjectId: inferred.id } : { subject: "none" };
  }
  const found = exactLookup(data, { query: subject, kind: "page", limit: 10 }, withdrawn);
  if (found.outcome === "found") {
    return { subject: "attached", subjectId: found.hits[0]!.record.id };
  }
  if (found.outcome === "ambiguous") {
    return {
      subject: "ambiguous",
      candidates: found.hits.map((h) => ({ id: h.record.id, title: h.record.title })),
    };
  }
  return { subject: "missing" };
}

type ImportSource = {
  root: string;
  verified: boolean;
  lines: readonly string[];
  quotes?: readonly (string | undefined)[];
  hash: string;
  clipped: boolean;
};

function sameImportPassage(
  source: ImportSource,
  original: Evidence | undefined,
  text: string,
  date: string | undefined,
  verifiedSentence = false,
) {
  if (!original) {
    return false;
  }
  const current = matchingImportEntries(source.lines, text);
  if (date && current.length > 1) {
    return false;
  }
  if (original.sha256 === source.hash && (!date || !source.clipped)) {
    return true;
  }
  if (!original.size || original.size > REMEMBER_EXCERPT_MAX_BYTES) {
    return false;
  }
  const passage = inspectEvidence(source.root, original, REMEMBER_EXCERPT_MAX_BYTES);
  if (passage.excerptTruncated) {
    return false;
  }
  const lines = passage.excerpt.split(/\r?\n/u);
  const previous = matchingImportEntries(lines, text);
  const sentence = importSentenceText(text);
  if (verifiedSentence || (!date && current.length < 2 && previous.length < 2)) {
    const claim = normalize(sentence);
    const unique = (entries: readonly string[]) =>
      memoryImportSentences(entries).filter((entry) => normalize(entry) === claim).length === 1;
    if (verifiedSentence || unique(source.lines)) {
      return unique(lines);
    }
  }
  if (previous.length !== 1 || current.length !== 1 || previous[0] !== current[0]) {
    return false;
  }
  return date === undefined || previous[0] === sentence || previous[0] === date + " — " + sentence;
}

export function planRemember(
  data: Snapshot,
  active: LoadedRecord[],
  input: {
    items: readonly (RememberItem & { excerpt?: string })[];
    submittedImportItems?: MemoryImportLearning["items"];
    importSource?: ImportSource;
    attribution: string;
    excerpt?: string;
  },
  withdrawn: Set<string>,
): PlannedItem[] {
  const claims = active.filter((r) => r.kind === "claim" && r.lifecycle === "active");
  const planned: PlannedItem[] = [];
  const keys: Array<string | undefined> = [];
  for (const item of input.items) {
    const resolution = resolveRememberSubject(data, item, withdrawn);
    const entities = resolution.subjectId ? [resolution.subjectId] : [];
    const text = normalize(item.text);
    const assertion = itemAssertionKey(item);
    const submitted = input.submittedImportItems?.[planned.length];
    const omitted = submitted && hasUnresolvedImportDate(submitted, item);
    const undated = assertionKey({ assertion_origin: item.origin });
    const datedImport = submitted && assertion !== undated;
    const proposedAssertion =
      omitted && submitted && !datedImport
        ? assertionKey({
            assertion_origin: submitted.origin,
            occurred_at: submitted.occurred_at ?? undefined,
            due_at: submitted.due_at ?? undefined,
            valid_from: submitted.valid_from ?? undefined,
            expires_at: submitted.expires_at ?? undefined,
          })
        : undefined;
    let retained: LoadedRecord | null | undefined;
    const partialDate = isOccurrencePeriod(item.occurred_at);
    const excerpt = item.excerpt ?? input.excerpt;
    const quote = input.importSource?.quotes?.[planned.length];
    const ambiguousOccurrence =
      omitted &&
      (item.kind === "event" || item.kind === "commitment") &&
      input.importSource &&
      matchingImportEntries(input.importSource.lines, item.text).length > 1;
    let current: LoadedRecord | undefined;
    let otherAttribution: LoadedRecord | undefined;
    const submittedDigest =
      partialDate && excerpt !== undefined ? occurrenceExcerptDigest(excerpt) : undefined;
    let correction: LoadedRecord | null | undefined;
    for (const r of claims) {
      if (!matchesClaim(r, item.kind, text, entities)) {
        continue;
      }
      const stored = readClaimOccurrence(r.metadata);
      const occurrence =
        stored || partialDate ? recordOccurrence(r.metadata, stored) : r.metadata.occurred_at;
      const recorded = assertionKey(r.metadata, occurrence);
      const sameSource = r.metadata.attribution === input.attribution;
      const prior = submitted ? occurrenceEvidence(r.metadata, stored?.citation) : undefined;
      const sameQuote =
        quote !== undefined &&
        prior?.quote !== undefined &&
        (prior.quote === importQuoteLabel(quote) ||
          importSentenceText(quote) === importSentenceText(prior.quote));
      if (submitted && recorded === undated && !datedImport) {
        if (quote || prior?.quote) {
          const same =
            quote && prior?.quote
              ? sameQuote
              : !ambiguousOccurrence &&
                input.importSource &&
                sameImportPassage(input.importSource, prior, item.text, undefined);
          if (!sameSource || !same) {
            continue;
          }
          current = r;
          break;
        }
        if (ambiguousOccurrence) {
          continue;
        }
      }
      if (
        datedImport &&
        recorded === undated &&
        input.importSource &&
        sameSource &&
        (prior?.quote
          ? sameQuote
          : sameImportPassage(
              input.importSource,
              prior,
              item.text,
              item.valid_from ?? item.expires_at ?? item.occurred_at ?? item.due_at,
              Boolean(item.valid_from || item.expires_at || !quote),
            ))
      ) {
        retained = retained === undefined ? r : null;
        continue;
      }
      if (
        submitted &&
        !datedImport &&
        (item.kind === "event" || (item.kind === "commitment" && omitted) || recorded !== assertion)
      ) {
        if (!sameSource) {
          continue;
        }
        const sameAssertion =
          recorded === assertion ||
          (proposedAssertion !== undefined
            ? recorded === proposedAssertion
            : assertionKey({
                assertion_origin: r.metadata.assertion_origin,
                owner: r.metadata.owner,
                valid_until: r.metadata.valid_until,
              }) === assertion);
        if (
          !sameAssertion ||
          !input.importSource ||
          (!sameQuote &&
            !sameImportPassage(
              input.importSource,
              prior,
              item.text,
              occurrence ?? r.metadata.due_at ?? r.metadata.valid_from ?? r.metadata.expires_at,
            ))
        ) {
          continue;
        }
        if (recorded !== assertion) {
          retained = retained === undefined ? r : null;
          continue;
        }
      }
      if (recorded === assertion) {
        if (!partialDate) {
          current = r;
          break;
        }
        const currentDigest = data.verifiedOccurrenceExcerpts.get(r.path);
        if (currentDigest && submittedDigest && currentDigest !== submittedDigest) {
          continue;
        }
        const exact = currentDigest && currentDigest === submittedDigest;
        if (r.metadata.attribution === input.attribution) {
          if (exact) {
            current = r;
            break;
          }
          current ??= r;
        } else if (
          !otherAttribution ||
          (exact && !data.verifiedOccurrenceExcerpts.has(otherAttribution.path))
        ) {
          otherAttribution = r;
        }
      }
      if (
        !partialDate ||
        !stored?.originalPeriod ||
        stored.originalPeriod !== item.occurred_at ||
        assertionKey(r.metadata, item.occurred_at) !== assertion ||
        excerpt === undefined ||
        input.attribution !== r.metadata.attribution
      ) {
        continue;
      }
      const verifiedDigest = data.verifiedOccurrenceExcerpts.get(r.path);
      if (verifiedDigest && submittedDigest === verifiedDigest) {
        correction = correction === undefined ? r : null;
      }
    }
    const existing = current ?? correction ?? otherAttribution ?? retained;
    const unresolved =
      retained && retained === existing
        ? datedImport || (omitted && input.importSource?.verified)
        : omitted;
    if (retained && retained === existing && (item.valid_from || item.expires_at)) {
      throw new Error(
        `${NOTHING_SAVED} Review the undated claim ${retained.id} before importing this validity window. Leave the file pending.`,
      );
    }
    const passage =
      partialDate && !submittedDigest && excerpt !== undefined ? { excerpt } : submittedDigest;
    const batchAssertion = proposedAssertion ?? assertion;
    const key = JSON.stringify([item.kind, text, entities, batchAssertion, passage]),
      earlier = keys.indexOf(key);
    keys.push(existing || (partialDate && passage === undefined) ? undefined : key);
    planned.push({
      ...resolution,
      ...(unresolved ? { unresolvedDate: true as const } : {}),
      ...(existing ? { duplicateOf: existing.id } : earlier >= 0 ? { sameAs: earlier } : {}),
    });
  }
  return planned;
}

function title(text: string): string {
  const clean = text.trim().replace(/\s+/gu, " ");
  if (clean.length <= 200) {
    return clean;
  }
  const cut = truncateUtf16Safe(clean, 199),
    space = cut.lastIndexOf(" ");
  return `${(space > 100 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function claimPayload(
  item: RememberItem,
  plan: PlannedItem,
  evidence: Evidence,
  attribution: string,
): ClaimPayload {
  return {
    title: title(item.text),
    body: item.text,
    claim_kind: item.kind,
    assertion_origin: item.origin ?? "source",
    attribution,
    evidence: [evidence],
    ...(plan.subjectId ? { entities: [plan.subjectId] } : {}),
    ...(item.about ? { subject_hint: item.about.trim() } : {}),
    ...(item.occurred_at ? { occurred_at: item.occurred_at } : {}),
    ...(item.due_at ? { due_at: item.due_at } : {}),
    ...(item.valid_from ? { valid_from: item.valid_from } : {}),
    ...(item.expires_at ? { expires_at: item.expires_at } : {}),
  };
}

export function rememberOutput(
  plan: PlannedItem[],
  receipt: Receipt | null,
  duplicateOnly = false,
): RememberOutput & { unresolvedDate?: true } {
  if (receipt && receipt.state !== "published") {
    return { items: [], receipt, message: receipt.message };
  }
  const inserted = new Map((receipt?.items ?? []).map((i) => [Number(i.key.slice(1)), i.id]));
  const items = plan.map((p, n) => {
    const first = p.sameAs ?? n,
      saved = inserted.get(first);
    const { duplicateOf, sameAs: _sameAs, unresolvedDate: _unresolvedDate, ...subject } = p;
    return Object.assign(
      {
        status: saved && first === n ? ("inserted" as const) : ("duplicate" as const),
        id: saved ?? duplicateOf ?? plan[first]!.duplicateOf!,
      },
      subject,
    );
  });
  const unlinked = items.filter((i) => i.subject === "ambiguous" || i.subject === "missing").length,
    inferred = items.filter((i) => i.subject === "inferred").length;
  return {
    items,
    receipt: duplicateOnly ? null : receipt,
    ...(plan.some((item) => item.unresolvedDate) ? { unresolvedDate: true as const } : {}),
    ...(duplicateOnly && receipt ? { requestId: receipt.requestId } : {}),
    message: `${items.filter((i) => i.status === "inserted").length} saved, ${items.filter((i) => i.status === "duplicate").length} already saved${inferred ? `, ${inferred} linked by inference from the text` : ""}${unlinked ? `, ${unlinked} unlinked because the subject did not match exactly one page` : ""}. A published receipt is a completed save.`,
  };
}
