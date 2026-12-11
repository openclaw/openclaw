import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import {
  OCCURRENCE_FORMAT,
  isOccurrencePeriod,
  readClaimOccurrence,
  recordOccurrence,
} from "./claim-occurrence.js";
import { EvidenceInspector, inspectEvidence } from "./evidence-files.js";
import { parseYaml } from "./files.js";
import { id as recordId, type Envelope, type Evidence, type LoadedRecord } from "./model.js";
import type { ClaimInput, Receipt } from "./mutation-contract.js";
import {
  citationKey,
  occurrenceEvidence,
  occurrenceExcerptDigest,
  occurrenceSource,
} from "./occurrence-evidence.js";
import {
  REMEMBER_EXCERPT_MAX_BYTES,
  type RememberItem,
  type RememberOutput,
  type RememberResult,
} from "./remember-contract.js";
import { exactLookup } from "./retrieval.js";
import { hydrateMetadata, readSourceDescriptor } from "./source-records.js";
import { historicalInferenceKey, inferSubject, resolveHint } from "./subject-infer.js";
import type { SampleVault } from "./vault.js";

export type RetainedRememberItem = Omit<RememberItem, "origin"> & {
  origin?: ClaimInput["assertion_origin"];
};

type Snapshot = Awaited<ReturnType<SampleVault["scan"]>>;
type Resolution = Pick<RememberResult, "subject" | "subjectId" | "candidates">;
/** One item's resolved subject plus, when it repeats saved knowledge, the claim it repeats. */
export type PlannedItem = Resolution & { duplicateOf?: string; sameAs?: number };
export type ClaimPayload = Omit<
  ClaimInput,
  "requestId" | "expectedVaultId" | "expectedOntologyFingerprint"
>;

const normalize = (value: string) =>
  value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const sameSet = (a: string[], b: string[]) =>
  a.length === b.length && a.every((v) => b.includes(v));

function citationContains(
  inspector: EvidenceInspector,
  citation: Evidence,
  passage: ReturnType<EvidenceInspector["inspect"]>,
  text: string,
) {
  if (citation.quote) {
    return citation.quote.includes(text);
  }
  if (passage.excerpt.includes(text)) {
    return true;
  }
  if (!passage.excerptTruncated) {
    return false;
  }
  try {
    inspector.inspect({ ...citation, quote: text });
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === "Evidence locator does not match") {
      return false;
    }
    throw error;
  }
}

type CitedObservation = { record: LoadedRecord; requiresDate: boolean };

export function claimsCitingImport(
  data: Snapshot,
  input: { attribution: string; excerpt: string; items: readonly RetainedRememberItem[] },
  root: string,
  file: string,
  creation: (id: string) => { agent_id: string | null; raw: string } | undefined,
  agentId: string,
) {
  const texts = new Set(input.items.map((item) => normalize(item.text)));
  const inspector = new EvidenceInspector(root);
  const quote = input.excerpt.replaceAll("\r\n", "\n");
  const cited: CitedObservation[] = [];
  const supported = new Set<string>();
  for (const record of data.records) {
    if (
      record.kind !== "claim" ||
      !record.valid ||
      record.metadata.record_class === "fixture" ||
      !texts.has(normalize(record.body))
    ) {
      continue;
    }
    const occurrence = readClaimOccurrence(record.metadata);
    const date = recordOccurrence(record.metadata, occurrence);
    const partial = occurrence?.originalPeriod || isOccurrencePeriod(date);
    let sameObservation = false;
    let created: ReturnType<typeof creation>;
    let legacyAgent: boolean | undefined;
    for (const citation of record.metadata.evidence ?? []) {
      const attributed = citation.attribution === input.attribution;
      if (!attributed) {
        if (
          citation.attribution !== file &&
          citation.filename !== file &&
          !citation.path.endsWith(`/${file}`)
        ) {
          continue;
        }
        if (legacyAgent === undefined) {
          created = creation(record.id);
          legacyAgent = !created?.agent_id || created.agent_id === agentId;
        }
        if (!legacyAgent) {
          continue;
        }
      }
      const passage = inspector.inspect(citation, quote.length);
      const covers = citationContains(inspector, citation, passage, quote);
      if (covers) {
        supported.add(record.id);
      }
      const retained = citation.quote ?? (!passage.excerptTruncated ? passage.excerpt : "");
      const observation = record.body.trim();
      sameObservation ||=
        covers ||
        Boolean(retained.trim() && quote.includes(retained)) ||
        Boolean(
          observation &&
          quote.includes(observation) &&
          citationContains(inspector, citation, passage, observation),
        );
      if (sameObservation && supported.has(record.id)) {
        break;
      }
    }
    if (!sameObservation) {
      continue;
    }
    let sameOccurrence = false;
    let primary = date ? occurrenceEvidence(record.metadata, occurrence?.citation) : undefined;
    if (date && !primary && !occurrence?.citation && record.revision > 1) {
      created ??= creation(record.id);
      const header =
        created && /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(created.raw);
      if (header) {
        const original = hydrateMetadata(parseYaml(header[1]!), (path) =>
          readSourceDescriptor(root, path),
        );
        const citation = occurrenceEvidence(original);
        const key = citation && citationKey(citation, original.attribution);
        if (key && recordOccurrence(original) === date) {
          primary = occurrenceEvidence(record.metadata, key);
        }
      }
    }
    if (primary) {
      const passage = inspector.inspect(primary, quote.length);
      sameOccurrence =
        (!passage.excerptTruncated &&
          Boolean(passage.excerpt.trim()) &&
          (partial
            ? `\n${quote}\n`.includes(`\n${passage.excerpt}\n`)
            : quote.includes(passage.excerpt))) ||
        (!partial && citationContains(inspector, primary, passage, quote));
    }
    if (!partial || sameOccurrence) {
      cited.push({ record, requiresDate: Boolean(date && !sameOccurrence) });
    }
  }
  return { cited, supported };
}

/** Preserve source precision and assertion scope instead of treating equal words as equal facts. */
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

function itemAssertionKey(item: RetainedRememberItem) {
  return assertionKey({ ...item, assertion_origin: item.origin });
}

/** Match a suppressed item only when it made the same historical subject lookup. */
export function legacyRememberRepeatKey(item: RetainedRememberItem): string {
  const subject = item.subject?.trim();
  const claim = [item.kind, normalize(item.text), itemAssertionKey(item)];
  if (subject) {
    // Titles and aliases fold case. A literal record ID also makes an exact lookup.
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

/** A bare passage locator identifies bytes and lines, leaving the source origin unspecified. */
const locatorFields = new Set(["path", "sha256", "start_line", "end_line", "quote"]);
function isBareOccurrenceLocator(citation: Evidence): boolean {
  return Object.entries(citation).every(
    ([field, value]) => value === undefined || locatorFields.has(field),
  );
}

/** Select the original passage without overwriting a different submitted origin. */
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
  // A bare locator can hash to the original descriptor while also describing
  // another source. Prefer an exact citation only if its submitted fields select it.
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
  // Descriptor IDs and explicitly authored origin metadata must reach the
  // encoder unchanged. Only a bare passage locator can inherit an origin.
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

/** A date-only correction keeps the original precision for redelivery of the same evidence. */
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

/** Keep the current occurrence and the original source period in separate fields. */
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

/**
 * Resolve one item's subject. A named subject uses exact ID/title/alias
 * lookup and never guesses; an omitted one is inferred from the `about` hint,
 * then the claim text, only when it names exactly one entity page and no
 * competing name.
 */
function resolveRememberSubject(
  data: Snapshot,
  item: RetainedRememberItem,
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

/**
 * Plan one remember call against the current authorized snapshot.
 * Each item gets a subject resolution and, when an active claim with the same
 * normalized text, kind, linked subjects and assertion metadata exists (or an earlier item
 * in this call says the same thing), a duplicate marker so nothing is rewritten.
 */
export function planRemember(
  data: Snapshot,
  active: LoadedRecord[],
  input: {
    items: readonly (RetainedRememberItem & { excerpt?: string })[];
    attribution: string;
    excerpt?: string;
  },
  withdrawn: Set<string>,
  cited: readonly CitedObservation[] = [],
): PlannedItem[] {
  const claims = active.filter((r) => r.kind === "claim" && r.lifecycle === "active");
  const planned: PlannedItem[] = [];
  const keys: Array<string | undefined> = [];
  for (const item of input.items) {
    const resolution = resolveRememberSubject(data, item, withdrawn);
    const entities = resolution.subjectId ? [resolution.subjectId] : [];
    const text = normalize(item.text);
    const assertion = itemAssertionKey(item);
    const partialDate = isOccurrencePeriod(item.occurred_at);
    const excerpt = item.excerpt ?? input.excerpt;
    // Both saved and within-call duplicates must describe the same assertion.
    let current: LoadedRecord | undefined;
    let otherAttribution: LoadedRecord | undefined;
    const submittedDigest =
      partialDate && excerpt !== undefined ? occurrenceExcerptDigest(excerpt) : undefined;
    // A null match means multiple corrections identify the remembered excerpt.
    let correction: LoadedRecord | null | undefined;
    const matches = (record: LoadedRecord) =>
      normalize(record.body) === text && sameSet(record.metadata.entities ?? [], entities);
    const fromSource = cited.flatMap(({ record, requiresDate }) => {
      const occurrence = recordOccurrence(record.metadata);
      return (!requiresDate || item.occurred_at) &&
        normalize(record.body) === text &&
        assertionKey({ ...record.metadata, assertion_origin: item.origin }, occurrence) ===
          assertionKey({ ...item, assertion_origin: item.origin }, item.occurred_at ?? occurrence)
        ? [record]
        : [];
    });
    const unique = fromSource.length === 1 ? fromSource[0] : undefined;
    const retained =
      fromSource.find(
        (record) => matches(record) && recordOccurrence(record.metadata) === item.occurred_at,
      ) ??
      (unique && (unique.lifecycle !== "active" || !item.subject?.trim() || matches(unique))
        ? unique
        : undefined);
    if (retained) {
      keys.push(undefined);
      planned.push({ ...resolution, duplicateOf: retained.id });
      continue;
    }
    for (const r of claims) {
      if (r.metadata.claim_kind !== item.kind || !matches(r)) {
        continue;
      }
      const stored = readClaimOccurrence(r.metadata);
      // Older untagged claims used the top-level occurrence as their repeat key.
      const occurrence =
        stored || partialDate ? recordOccurrence(r.metadata, stored) : r.metadata.occurred_at;
      if (assertionKey(r.metadata, occurrence) === assertion) {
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
    // Prefer the matching current source, including an unverified current
    // period that cannot be distinguished from a correction to a different day.
    const existing = current ?? correction ?? otherAttribution;
    // Exact repeat inside this call collapses to its first occurrence.
    // An unverified excerpt can still be compared exactly within this submission.
    const passage =
      partialDate && !submittedDigest && excerpt !== undefined ? { excerpt } : submittedDigest;
    const key = JSON.stringify([item.kind, text, entities, assertion, passage]),
      earlier = keys.indexOf(key);
    // Only an insert can supply a within-call duplicate. A source-specific
    // match against a correction does not cover another excerpt.
    keys.push(existing || (partialDate && passage === undefined) ? undefined : key);
    planned.push({
      ...resolution,
      ...(existing ? { duplicateOf: existing.id } : earlier >= 0 ? { sameAs: earlier } : {}),
    });
  }
  return planned;
}

/** Shorten a long claim to a title at a word boundary. */
function title(text: string): string {
  const clean = text.trim().replace(/\s+/gu, " ");
  if (clean.length <= 200) {
    return clean;
  }
  const cut = truncateUtf16Safe(clean, 199),
    space = cut.lastIndexOf(" ");
  return `${(space > 100 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** Build the claim one remembered item publishes, citing the retained excerpt.
 * An unmatched subject leaves the claim without entities; nothing is guessed. */
export function claimPayload(
  item: RetainedRememberItem,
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

/** Reconstruct the response from the decisions made when this save was accepted. */
export function rememberOutput(
  plan: PlannedItem[],
  receipt: Receipt | null,
  duplicateOnly = false,
): RememberOutput {
  if (receipt && receipt.state !== "published") {
    return { items: [], receipt, message: receipt.message };
  }
  const inserted = new Map((receipt?.items ?? []).map((i) => [Number(i.key.slice(1)), i.id]));
  const items = plan.map((p, n) => {
    const first = p.sameAs ?? n,
      saved = inserted.get(first);
    const { duplicateOf, sameAs: _sameAs, ...subject } = p;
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
    ...(duplicateOnly && receipt ? { requestId: receipt.requestId } : {}),
    message: `${items.filter((i) => i.status === "inserted").length} saved, ${items.filter((i) => i.status === "duplicate").length} already saved${inferred ? `, ${inferred} linked by inference from the text` : ""}${unlinked ? `, ${unlinked} unlinked because the subject did not match exactly one page` : ""}. A published receipt is a completed save.`,
  };
}
