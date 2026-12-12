import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import {
  OCCURRENCE_FORMAT,
  isOccurrencePeriod,
  readClaimOccurrence,
  recordOccurrence,
} from "./claim-occurrence.js";
import {
  diaryEntries,
  diaryHeading,
  diaryHeadingMatch,
  retainedDiaryPassage,
  type DiaryBatch,
  type DiaryEntry,
} from "./diary-passage.js";
import { EvidenceInspector, inspectEvidence } from "./evidence-files.js";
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
import { historicalInferenceKey, inferSubject, resolveHint } from "./subject-infer.js";
import type { SampleVault } from "./vault.js";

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

function passageHits(
  entries: DiaryEntry[],
  text: string,
  heading?: string,
  citation?: Evidence,
  requiredSupport?: string,
) {
  const hits: { entry: number; offset: number; support: string }[] = [];
  const fallback: typeof hits = [];
  for (const [index, entry] of entries.entries()) {
    const match = heading ? diaryHeadingMatch(entry.heading, heading) : "exact";
    const matches = match === "exact" ? hits : fallback;
    if (!match || matches.length === 2) {
      continue;
    }
    for (let at = entry.text.indexOf(text); at >= 0; at = entry.text.indexOf(text, at + 1)) {
      if (citation?.start_line) {
        const line = entry.firstLine + entry.text.slice(0, at).split("\n").length - 1;
        if (line < citation.start_line || line + text.split("\n").length - 1 > citation.end_line!) {
          continue;
        }
      }
      const support = retainedDiaryPassage(entry.text, at, text);
      if (requiredSupport !== undefined && support !== requiredSupport) {
        continue;
      }
      matches.push({ entry: index + 1, offset: at, support });
      if (hits.length === 2) {
        return hits;
      }
      if (matches.length === 2) {
        break;
      }
    }
  }
  return hits.length ? hits : fallback;
}

export function planDiaryBatch(
  data: Snapshot,
  withdrawn: Set<string>,
  input: { items: readonly RememberItem[]; attribution: string },
  diary: DiaryBatch,
  root: string,
  createdHere: (id: string) => boolean,
): PlannedItem[] {
  const inspector = new EvidenceInspector(root);
  const archives = new Map<string, DiaryEntry[]>([[diary.sha256, diary.entries]]);
  const verified = new Map<Evidence, ReturnType<EvidenceInspector["inspect"]>>();
  const retained = (citation: Evidence) => {
    let result = verified.get(citation);
    if (!result) {
      result = inspector.inspect(citation, REMEMBER_EXCERPT_MAX_BYTES);
      verified.set(citation, result);
    }
    return result;
  };
  const candidates = data.records.filter(
    (record) =>
      record.kind === "claim" &&
      record.valid &&
      record.metadata.record_class !== "fixture" &&
      record.metadata.evidence?.some(
        (e) =>
          e.filename === "DREAMS.md" ||
          e.attribution === "DREAMS.md" ||
          (e.filename === "excerpt.txt" && record.metadata.attribution === input.attribution),
      ) &&
      createdHere(record.id),
  );
  return diary.observations.map((observation, index) => {
    const subject = resolveRememberSubject(data, input.items[index]!, withdrawn);
    const { entry, quote, offset } = observation;
    let enclosing = index;
    for (const [otherIndex, other] of diary.observations.entries()) {
      const otherEnd = other.offset + other.quote.length;
      if (other.entry !== entry || otherEnd <= offset || offset + quote.length <= other.offset) {
        continue;
      }
      if (other.offset <= offset && otherEnd >= offset + quote.length) {
        const length = diary.observations[enclosing]!.quote.length;
        if (
          other.quote.length > length ||
          (other.quote.length === length && otherIndex < enclosing)
        ) {
          enclosing = otherIndex;
        }
      } else if (other.offset < offset || otherEnd > offset + quote.length) {
        throw new Error(
          "Two diary observations overlap. Submit separate assertions or one exact quote for the same observation.",
        );
      }
    }
    if (enclosing !== index) {
      return { ...subject, sameAs: enclosing };
    }
    let withdrawnId: string | undefined,
      ambiguous = false;
    const current = diary.entries[entry - 1]!;
    const heading = current.heading;
    const couldOverlap = (text: string) => {
      if (!text) {
        return false;
      }
      const start = Math.max(0, offset - text.length + 1);
      const end = offset + quote.length + text.length - 1;
      return text.includes(quote) || current.text.slice(start, end).includes(text);
    };
    for (const record of candidates) {
      const assertion = record.body.trim().replaceAll("\r\n", "\n");
      const related = couldOverlap(assertion);
      for (const citation of record.metadata.evidence ?? []) {
        const own =
          citation.filename === "excerpt.txt" && record.metadata.attribution === input.attribution;
        if (!own && citation.filename !== "DREAMS.md" && citation.attribution !== "DREAMS.md") {
          continue;
        }
        const cited = citation.quote?.trim().replaceAll("\r\n", "\n");
        const locator = cited?.includes(assertion) ? cited : assertion;
        const anchored = Boolean(assertion) && (!cited || locator.includes(cited));
        let savedHeading: string, support: string;
        if (own) {
          savedHeading =
            citation.attribution && citation.attribution !== input.attribution
              ? diaryHeading(citation.attribution)
              : "";
          if (savedHeading === "DREAMS.md") {
            savedHeading = "";
          }
          if (
            !diaryHeadingMatch(savedHeading, heading) ||
            (!related && cited && !couldOverlap(cited))
          ) {
            continue;
          }
          support = retained(citation).excerpt.trim();
          if (!anchored || !support.includes(locator)) {
            if (couldOverlap(cited || support)) {
              ambiguous = true;
            }
            continue;
          }
          if (!related) {
            continue;
          }
        } else {
          const checked = retained(citation);
          let original = archives.get(citation.sha256);
          if (!original) {
            original = diaryEntries(
              new TextDecoder("utf-8", { fatal: true }).decode(
                inspector.originalBytes(citation, checked.size),
              ),
            );
            archives.set(citation.sha256, original);
          }
          const hits = anchored ? passageHits(original, locator, undefined, citation) : [];
          if (!hits.length) {
            if (
              (!cited || couldOverlap(cited)) &&
              passageHits(original, quote, heading, citation).length
            ) {
              ambiguous = true;
            }
            continue;
          }
          if (!related) {
            continue;
          }
          if (hits.length > 1) {
            if (passageHits(original, locator, heading, citation).length) {
              ambiguous = true;
            }
            continue;
          }
          const hit = hits[0]!;
          savedHeading = original[hit.entry - 1]!.heading;
          if (!diaryHeadingMatch(savedHeading, heading)) {
            continue;
          }
          support = hit.support;
        }
        const hits = passageHits(diary.entries, locator, savedHeading, undefined, support);
        const assertionAt = locator.indexOf(assertion);
        if (hits.length !== 1 || assertionAt < 0 || locator.includes(assertion, assertionAt + 1)) {
          ambiguous = true;
          continue;
        }
        const hit = hits[0]!,
          start = hit.offset + assertionAt,
          end = start + assertion.length;
        if (hit.entry !== entry || end <= offset || offset + quote.length <= start) {
          continue;
        }
        if (start > offset || end < offset + quote.length) {
          ambiguous = true;
          continue;
        }
        if (!withdrawn.has(record.id)) {
          return { ...subject, duplicateOf: record.id };
        }
        withdrawnId = record.id;
      }
    }
    if (!withdrawnId && ambiguous) {
      throw new Error(
        "The retained diary citation does not identify one observation. Review the passage before completing the diary.",
      );
    }
    return { ...subject, duplicateOf: withdrawnId };
  });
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

function itemAssertionKey(item: RememberItem) {
  return assertionKey({ ...item, assertion_origin: item.origin });
}

/** Match a suppressed item only when it made the same historical subject lookup. */
export function legacyRememberRepeatKey(item: RememberItem): string {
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
    items: readonly (RememberItem & { excerpt?: string })[];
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
    const partialDate = isOccurrencePeriod(item.occurred_at);
    const excerpt = item.excerpt ?? input.excerpt;
    // Both saved and within-call duplicates must describe the same assertion.
    let current: LoadedRecord | undefined;
    let otherAttribution: LoadedRecord | undefined;
    const submittedDigest =
      partialDate && excerpt !== undefined ? occurrenceExcerptDigest(excerpt) : undefined;
    // A null match means multiple corrections identify the remembered excerpt.
    let correction: LoadedRecord | null | undefined;
    for (const r of claims) {
      if (!matchesClaim(r, item.kind, text, entities)) {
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

/** Reconstruct the response from the decisions made when this save was accepted. */
export function rememberOutput(
  plan: PlannedItem[],
  receipt: Receipt | null,
  duplicateOnly = false,
  replayed = false,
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
        status: saved && first === n && !replayed ? ("inserted" as const) : ("duplicate" as const),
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
