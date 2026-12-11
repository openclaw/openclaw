import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { Check } from "typebox/value";
import {
  OCCURRENCE_FORMAT,
  isOccurrencePeriod,
  readClaimOccurrence,
  recordOccurrence,
} from "./claim-occurrence.js";
import { EvidenceInspector, inspectEvidence } from "./evidence-files.js";
import { DiaryLines, diaryHeading, type DiaryPosition } from "./memory-import-sources.js";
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
export type PlannedItem = Resolution & {
  duplicateOf?: string;
  sameAs?: number;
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

type DiaryPassage = { assertion: string; support: string; heading?: string };

function matchDiaryPassage(
  source: DiaryPosition,
  current: string,
  saved: DiaryPassage,
  subject?: string,
) {
  const { assertion, heading } = saved;
  if (
    (heading && heading !== source.heading) ||
    (!assertion.includes(current) && !current.includes(assertion))
  ) {
    return false;
  }
  let support = saved.support.trim();
  let within = support.indexOf(assertion);
  if (!support || within < 0 || support.includes(assertion, within + 1)) {
    return undefined;
  }
  if (heading && !source.context.includes(support) && subject && assertion.includes(subject)) {
    support = assertion;
    within = 0;
  }
  const at = source.context.indexOf(support);
  if (
    !(heading ? source.coversHeading : source.coversDiary) ||
    at < 0 ||
    source.context.includes(support, at + 1)
  ) {
    return undefined;
  }
  const begin = at + within,
    end = begin + assertion.length,
    finish = source.offset + current.length;
  if (finish <= begin || end <= source.offset) {
    return false;
  }
  return begin <= source.offset && finish <= end ? true : undefined;
}

function matchLegacyDiaryPassage(
  inspector: EvidenceInspector,
  citation: Evidence,
  body: string,
  current: string,
  source: DiaryPosition,
  subject?: string,
) {
  const fullFile = citation.sha256 === source.sha256;
  if (
    fullFile &&
    ((citation.start_line && source.startLine < citation.start_line) ||
      (citation.end_line && source.endLine > citation.end_line))
  ) {
    return false;
  }
  const explicit = citation.quote?.trim().replaceAll("\r\n", "\n");
  const literal = Boolean(body) && (body.includes(current) || current.includes(body));
  const assertion =
    explicit && (explicit === current || body.includes(explicit))
      ? explicit
      : literal
        ? body
        : current;
  const locator = explicit || assertion;
  if (!locator.includes(assertion)) {
    return locator.includes(current) || current.includes(locator) ? undefined : false;
  }
  const overlap =
    Math.max(locator.length, literal ? 0 : Math.min(body.length, REMEMBER_EXCERPT_MAX_BYTES)) - 1;
  const lines = new DiaryLines();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let tail = "",
    cr = "",
    entry = -1,
    matches = 0,
    applicable = false,
    possibleEntry = false,
    bodySeen = false;
  let passage: DiaryPassage | undefined;
  const scan = (chunk?: Uint8Array) => {
    for (const line of lines.read(chunk)) {
      let text = cr + decoder.decode(line.bytes, { stream: true });
      cr = text.endsWith("\r") ? "\r" : "";
      if (cr) {
        text = text.slice(0, -1);
      }
      if (entry !== line.entry) {
        tail = "";
      }
      entry = line.entry;
      if (
        (citation.start_line && line.number < citation.start_line) ||
        (citation.end_line && line.number > citation.end_line)
      ) {
        tail = "";
        continue;
      }
      const heading = line.anchor ? diaryHeading(line.anchor) : undefined;
      const sameEntry = !heading || heading === source.heading;
      possibleEntry ||= line.prose && sameEntry;
      const window = tail + text.replaceAll("\r\n", "\n");
      if (!literal && body) {
        bodySeen ||= window.includes(body);
      }
      const at = window.indexOf(locator, Math.max(0, tail.length - locator.length + 1));
      if (at >= 0) {
        matches += window.includes(locator, at + 1) ? 2 : 1;
        if (sameEntry) {
          applicable = true;
          const next = window.indexOf("\n", at + locator.length);
          const support = window
            .slice(window.lastIndexOf("\n", Math.max(0, at - 1)) + 1, next < 0 ? undefined : next)
            .trim();
          passage = {
            heading,
            assertion,
            support:
              support.includes(locator) && Buffer.byteLength(support) <= REMEMBER_EXCERPT_MAX_BYTES
                ? support
                : locator,
          };
        }
      }
      tail = window.slice(Math.max(0, window.length - overlap));
    }
  };
  const range = inspector.inspect(citation, literal ? 0 : REMEMBER_EXCERPT_MAX_BYTES, {
    start() {},
    write: scan,
  });
  scan();
  if ((!matches && !possibleEntry) || (matches && !applicable)) {
    return false;
  }
  const exactCitation =
    explicit === current || (!range.excerptTruncated && range.excerpt.trim() === current);
  if (!literal && !exactCitation) {
    return bodySeen || !matches ? false : undefined;
  }
  if (matches !== 1 || !passage) {
    return undefined;
  }
  if (fullFile && locator === current && assertion === current) {
    return true;
  }
  return matchDiaryPassage(source, current, passage, subject);
}

export function planDiaryObservation(
  data: Snapshot,
  withdrawn: Set<string>,
  input: { item: RememberItem; source: DiaryPosition; attribution: string },
  root: string,
  createdHere: (id: string) => boolean,
): PlannedItem {
  const { item, source } = input;
  const current = item.text.trim().replaceAll("\r\n", "\n");
  const inspector = new EvidenceInspector(root);
  const subject = resolveRememberSubject(data, item, withdrawn);
  let withdrawnMatch: string | undefined;
  let ambiguous = false;
  for (const record of data.records) {
    if (record.kind !== "claim" || !record.valid || record.metadata.record_class === "fixture") {
      continue;
    }
    const citation = occurrenceEvidence(
      record.metadata,
      readClaimOccurrence(record.metadata)?.citation,
    );
    if (!citation) {
      continue;
    }
    const own =
      citation.filename === "excerpt.txt" && record.metadata.attribution === input.attribution;
    const legacy = citation.filename === "DREAMS.md" || citation.attribution === "DREAMS.md";
    if ((!own && !legacy) || !createdHere(record.id)) {
      continue;
    }
    let match: boolean | undefined;
    if (own) {
      const heading = citation.attribution === input.attribution ? undefined : citation.attribution;
      const assertion = (citation.quote ?? record.body).trim().replaceAll("\r\n", "\n");
      if (
        (heading && heading !== source.heading) ||
        (!assertion.includes(current) && !current.includes(assertion))
      ) {
        continue;
      }
      const original = inspector.inspect(citation, REMEMBER_EXCERPT_MAX_BYTES);
      match = original.excerptTruncated
        ? undefined
        : matchDiaryPassage(
            source,
            current,
            { heading, assertion, support: original.excerpt },
            record.metadata.subject_hint,
          );
    } else {
      match = matchLegacyDiaryPassage(
        inspector,
        citation,
        record.body.trim().replaceAll("\r\n", "\n"),
        current,
        source,
        record.metadata.subject_hint,
      );
    }
    if (match !== true) {
      ambiguous ||= match === undefined;
      continue;
    }
    if (!withdrawn.has(record.id)) {
      return { ...subject, duplicateOf: record.id };
    }
    withdrawnMatch ??= record.id;
  }
  if (!withdrawnMatch && ambiguous) {
    throw new Error(
      "The retained diary passage does not identify one exact observation. Review its citation before completing DREAMS.md.",
    );
  }
  return { ...subject, duplicateOf: withdrawnMatch };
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
