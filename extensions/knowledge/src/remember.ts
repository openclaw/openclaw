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
import { DiaryLines, diaryMarker, type DiaryPosition } from "./memory-import-progress-contract.js";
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

type Snapshot = Awaited<ReturnType<SampleVault["scan"]>>;
type Resolution = Pick<RememberResult, "subject" | "subjectId" | "candidates">;
/** One item's resolved subject plus, when it repeats saved knowledge, the claim it repeats. */
export type PlannedItem = Resolution & {
  duplicateOf?: string;
  sameAs?: number;
  diaryOccurrence?: DiaryPosition;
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

export type DiaryObservation = { item: RememberItem; entry: DiaryPosition };

const diarySentences = new Intl.Segmenter("und", { granularity: "sentence" });

function matchesDiaryAssertion(
  saved: DiaryPosition,
  text: string,
  { entry, item }: DiaryObservation,
  sameSubject: () => boolean,
  pending: () => never,
  identified = true,
) {
  const pinned = saved.sha256 === entry.sha256;
  if (!pinned && saved.anchor && saved.anchor !== entry.anchor) {
    return false;
  }
  const quote = item.text.trim().replaceAll("\r\n", "\n");
  const covered = pinned
    ? saved.start <= entry.start && entry.end <= saved.end
    : text.includes(quote);
  const expanded = pinned
    ? entry.start <= saved.start && saved.end <= entry.end
    : quote.includes(text);
  if (!covered && !expanded) {
    return false;
  }
  if (
    !identified ||
    (!pinned &&
      !(saved.unique && (saved.anchor ? entry.unique : entry.unique === "diary") && sameSubject()))
  ) {
    return pending();
  }
  if (!covered) {
    throw new Error(
      "The observation adds text beyond a retained assertion. Record the additional finding separately before completing DREAMS.md.",
    );
  }
  return true;
}

function matchesLegacyDiaryCitation(
  inspector: EvidenceInspector,
  citation: Evidence,
  assertion: string,
  observation: DiaryObservation | undefined,
  sameSubject: () => boolean,
  pending: () => never,
) {
  const reader = new DiaryLines();
  const lines: { start: number; normalizedStart: number; anchor: string; entry: number }[] = [];
  let origin = 0,
    end = 0;
  let onlyAnchor: string | null | undefined;
  let pastRange = false;
  const locate = (chunk?: Uint8Array) => {
    if (pastRange) {
      return;
    }
    for (const line of reader.read(chunk)) {
      if (line.number < (citation.start_line ?? 1)) {
        continue;
      }
      if (citation.end_line && line.number > citation.end_line) {
        pastRange = true;
        return;
      }
      if (!lines.length) {
        const bom =
          line.start === 0 && line.bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
        origin = line.normalizedStart + (bom ? 3 : 0);
      }
      if (line.normalizedStart - origin <= REMEMBER_EXCERPT_MAX_BYTES * 4) {
        lines.push({
          start: line.start,
          normalizedStart: line.normalizedStart,
          anchor: line.anchor,
          entry: line.entry,
        });
      }
      end = line.start + line.bytes.length;
      if (line.prose) {
        onlyAnchor = onlyAnchor === undefined || onlyAnchor === line.anchor ? line.anchor : null;
      }
    }
  };
  const range = inspector.inspect(citation, REMEMBER_EXCERPT_MAX_BYTES, {
    start() {},
    write: locate,
  });
  locate();
  const first = lines[0];
  if (!first) {
    return pending();
  }
  if (observation) {
    const { entry } = observation;
    if (
      entry.sha256 === citation.sha256
        ? entry.end <= first.start || end <= entry.start
        : onlyAnchor && onlyAnchor !== entry.anchor
    ) {
      return false;
    }
  }
  const positionAt = (index: number) => {
    const normalized = origin + Buffer.byteLength(range.excerpt.slice(0, index));
    const line = lines.findLast((part) => part.normalizedStart <= normalized)!;
    return {
      byte: line.start + normalized - line.normalizedStart,
      anchor: line.anchor,
      entry: line.entry,
    };
  };
  const passage = citation.quote ?? range.excerpt;
  const within = range.excerpt.indexOf(passage);
  if (range.excerptTruncated || within < 0 || range.excerpt.includes(passage, within + 1)) {
    return pending();
  }
  if (citation.quote && observation) {
    const begin = positionAt(within),
      finish = positionAt(within + passage.length);
    const { entry } = observation;
    if (
      entry.sha256 === citation.sha256
        ? entry.end <= begin.byte || finish.byte <= entry.start
        : begin.entry === finish.entry && begin.anchor && begin.anchor !== entry.anchor
    ) {
      return false;
    }
  }
  const paragraphs = passage
    .split("\n")
    .map((line) => (diaryMarker(line) === undefined ? line : ""))
    .join("\n")
    .trim()
    .split(/\n[ \t]*\n+/);
  const verbatim = Boolean(assertion && paragraphs.some((p) => p.includes(assertion)));
  const words = verbatim ? assertion : paragraphs.length === 1 ? paragraphs[0] : undefined;
  const at = words ? passage.indexOf(words) : -1;
  if (!words || at < 0 || passage.includes(words, at + 1)) {
    return pending();
  }
  const single = verbatim || diarySentences.segment(words).containing(0)?.segment.trim() === words;
  if (!observation) {
    return single ? false : pending();
  }

  const begin = positionAt(within + at);
  return matchesDiaryAssertion(
    {
      start: begin.byte,
      end: positionAt(within + at + words.length).byte,
      anchor: begin.anchor,
      sha256: citation.sha256,
      unique: "entry",
    },
    words,
    observation,
    sameSubject,
    pending,
    verbatim || (single && words === observation.item.text.trim().replaceAll("\r\n", "\n")),
  );
}

export function planDiaryObservations(
  data: Snapshot,
  withdrawn: Set<string>,
  source: {
    attribution: string;
    root: string;
    file: string;
    agentId: string;
    creation: (id: string) => { agent_id: string | null; raw: string } | undefined;
    journalEntry: (requestId: string, recordId: string) => DiaryPosition | undefined;
  },
  observation?: DiaryObservation,
): PlannedItem[] {
  const item = observation?.item;
  const subject = item && resolveRememberSubject(data, item, withdrawn);
  const inspector = new EvidenceInspector(source.root);
  const fromDiary = (c: Evidence) =>
    c.filename === source.file ||
    c.attribution === source.file ||
    c.attribution === source.attribution;
  const matches = data.records.filter((record) => {
    if (
      record.kind !== "claim" ||
      !record.valid ||
      record.metadata.record_class === "fixture" ||
      !record.metadata.evidence?.some(fromDiary)
    ) {
      return false;
    }
    const pending = (): never => {
      throw new Error(
        `The retained diary citation for ${record.id} cannot identify one occurrence. Review that claim's citation and retry. DREAMS.md is still pending.`,
      );
    };
    const original = source.creation(record.id);
    if (!original?.agent_id) {
      return pending();
    }
    if (original.agent_id !== source.agentId) {
      return false;
    }
    const header =
      record.revision > 1 && /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(original.raw);
    if (record.revision > 1 && !header) {
      return pending();
    }
    const metadata = header
      ? hydrateMetadata(parseYaml(header[1]!), (path) => readSourceDescriptor(source.root, path))
      : record.metadata;
    const sameSubject = () => {
      const entities = metadata.entities ?? [];
      return subject?.subjectId && entities.length
        ? sameSet(entities, [subject.subjectId])
        : !metadata.subject_hint ||
            !item?.about ||
            normalize(metadata.subject_hint) === normalize(item.about);
    };
    const retained = occurrenceEvidence(metadata, readClaimOccurrence(metadata)?.citation);
    if (!retained) {
      return metadata.evidence?.some(fromDiary) ? pending() : false;
    }
    if (!fromDiary(retained)) {
      return false;
    }
    const request =
      retained.attribution === source.attribution &&
      /^artifacts\/([a-f0-9-]{36})\/excerpt\.txt$/.exec(retained.path)?.[1];
    const saved = request && source.journalEntry(request, record.id);
    const body = (header ? original.raw.slice(header[0].length) : record.body).trim();
    if (saved) {
      return Boolean(
        observation &&
        matchesDiaryAssertion(
          saved,
          body.replaceAll("\r\n", "\n"),
          observation,
          sameSubject,
          pending,
        ),
      );
    }
    const narrowed = !retained.quote && !retained.start_line && occurrenceEvidence(record.metadata);
    const citation =
      narrowed && narrowed.path === retained.path && narrowed.sha256 === retained.sha256
        ? narrowed
        : retained;
    return matchesLegacyDiaryCitation(
      inspector,
      citation,
      body.replaceAll("\r\n", "\n"),
      observation,
      sameSubject,
      pending,
    );
  });
  if (matches.length > 1) {
    throw new Error(
      "Multiple retained claims cite this diary occurrence. Review their citations before completing DREAMS.md.",
    );
  }
  return observation && subject
    ? [{ ...subject, diaryOccurrence: observation.entry, duplicateOf: matches[0]?.id }]
    : [];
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
    const { duplicateOf, sameAs: _sameAs, diaryOccurrence: _entry, ...subject } = p;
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
