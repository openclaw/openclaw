import { basenameFromAnyPath } from "@openclaw/media-core/file-name";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import { isReplyMediaFailureCode } from "../auto-reply/reply-payload.js";
import { isToolResultBlock } from "../chat/tool-content.js";
import {
  isMeaningfulMediaFact,
  type MediaFact,
  readPersistedMediaFacts,
  resolveMediaFactKind,
} from "../media/media-facts.js";
import { normalizeMediaReferenceForComparison } from "../media/media-reference-comparison.js";
import { splitMediaOutput, stripMatchingMediaDirectives } from "../media/parse-output.js";
import { splitMediaFromOutput } from "../media/parse.js";
import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../shared/assistant-display-content.js";
import { parseInlineDirectives } from "../utils/directive-tags-batch.js";
import {
  hasAssistantDisplayableNonTextContent,
  isAssistantTextContentType,
} from "./chat-display-projection.helpers.js";
import { sanitizeChatHistoryContentBlock } from "./chat-display-projection.sanitize.js";
import {
  DEDUPE_TIMESTAMP_WINDOW_MS,
  extractRawRecordText,
  normalizeComparableHistoryText,
} from "./cli-session-history-index-policy.js";
import { projectTranscriptImageArtifacts } from "./transcript-image-artifacts.js";

const CLI_ASSISTANT_IDEMPOTENCY_PREFIX = "cli-assistant:";
const MANAGED_OUTGOING_MEDIA_PATH_PREFIX = "/api/chat/media/outgoing/";

export type AggregateTextRemoval = "all" | readonly string[];

export type CliAssistantAggregatePlan =
  | { mode: "drop" }
  | {
      mode: "reconcile";
      textRemoval: AggregateTextRemoval | undefined;
      ownedMediaKeys: readonly string[];
      audioAsVoice?: true;
    };

type CoveredCliAggregate = {
  id: number;
  text: string;
  plan: CliAssistantAggregatePlan;
};

type CoveredCliSegment = {
  id: number;
  text: string;
  payload?: string | null;
};

type CoveredCliAggregateResolution = {
  droppedAggregateIds: number[];
  aggregateTextRemovals: Map<number, AggregateTextRemoval>;
  droppedImportRefs: number[];
  updatedImportPayloads: Map<number, string>;
};

type RewrittenSegmentEntry = {
  text: string;
  strippedMedia: boolean;
  empty: boolean;
  message?: unknown;
};

type LocalTurn = {
  order: number;
  timestamp?: number;
  externalIdentity?: boolean;
};

type LocalTurnBucket = {
  turns: readonly LocalTurn[];
  cursor: number;
  timestampedByTime: Array<{ index: number; timestamp: number }>;
  allFrom: number[];
  openFrom: number[];
};

function suffixCounts(
  turns: readonly LocalTurn[],
  include: (turn: LocalTurn) => boolean,
): number[] {
  const counts = Array.from({ length: turns.length + 1 }, () => 0);
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    counts[index] = (counts[index + 1] ?? 0) + (turn && include(turn) ? 1 : 0);
  }
  return counts;
}

function createLocalTurnBucket(turns: readonly LocalTurn[]): LocalTurnBucket {
  const timestampedByTime = turns
    .map((turn, index) =>
      turn.timestamp === undefined ? undefined : { index, timestamp: turn.timestamp },
    )
    .filter((entry): entry is { index: number; timestamp: number } => entry !== undefined)
    .toSorted((left, right) =>
      left.timestamp === right.timestamp
        ? left.index - right.index
        : left.timestamp - right.timestamp,
    );
  return {
    turns,
    cursor: 0,
    timestampedByTime,
    allFrom: suffixCounts(turns, () => true),
    openFrom: suffixCounts(turns, (turn) => turn.externalIdentity !== true),
  };
}

export function isCliAssistantAggregateMessage(message: unknown, role?: string): boolean {
  const record = asOptionalRecord(message);
  const resolvedRole = role ?? normalizeOptionalString(record?.role);
  const key =
    normalizeOptionalString(record?.idempotencyKey) ??
    normalizeOptionalString(asOptionalRecord(record?.["__openclaw"])?.idempotencyKey);
  return resolvedRole === "assistant" && key?.startsWith(CLI_ASSISTANT_IDEMPOTENCY_PREFIX) === true;
}

function extractAssistantDisplayBlockText(blocks: readonly unknown[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    const item = asOptionalRecord(block);
    if (!item || !isAssistantTextContentType(item.type)) {
      continue;
    }
    const text = readStringValue(item.text);
    if (text !== undefined) {
      parts.push(text);
    }
  }
  return parts.join("\n");
}

function collectAssistantMediaDirectiveKeys(text: string): Set<string> {
  const keys = new Set<string>();
  if (!/media:/i.test(text)) {
    return keys;
  }
  const parsed = splitMediaOutput(text, { extractAudioDirectives: false });
  for (const url of parsed.mediaUrls ?? []) {
    const key = normalizeMediaReferenceForComparison(url);
    if (key) {
      keys.add(key);
    }
  }
  return keys;
}

function isManagedOutgoingMediaReference(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.startsWith(MANAGED_OUTGOING_MEDIA_PATH_PREFIX)) {
    return true;
  }
  try {
    return new URL(trimmed, "http://localhost").pathname.startsWith(
      MANAGED_OUTGOING_MEDIA_PATH_PREFIX,
    );
  } catch {
    return false;
  }
}

function directMediaKey(candidate: unknown): string | undefined {
  if (
    typeof candidate !== "string" ||
    candidate.trim().length === 0 ||
    isManagedOutgoingMediaReference(candidate)
  ) {
    return undefined;
  }
  return normalizeMediaReferenceForComparison(candidate);
}

function matchManagedSources(
  sources: readonly MediaFact[],
  remaining: Map<string, number>,
  owned: Set<string>,
) {
  const byKind = new Map<string, { count: number; keys: string[] }>();
  for (const source of sources) {
    const kind = resolveMediaFactKind(source);
    if (!kind || !remaining.has(kind)) {
      continue;
    }
    const keys = [source.url, source.path]
      .map(directMediaKey)
      .filter((key): key is string => key !== undefined && !owned.has(key));
    if (keys.length > 0) {
      const entries = byKind.get(kind) ?? { count: 0, keys: [] };
      entries.count += 1;
      entries.keys.push(...keys);
      byKind.set(kind, entries);
    }
  }
  for (const [kind, entries] of byKind) {
    const available = remaining.get(kind) ?? 0;
    if (entries.count <= available) {
      for (const key of entries.keys) {
        owned.add(key);
      }
    }
    remaining.set(kind, Math.max(0, available - entries.count));
  }
}

function indexAttachmentSources(sources: readonly (string | undefined)[]) {
  const byName = new Map<string, string | null>();
  for (const source of sources) {
    const key = directMediaKey(source);
    if (!key) {
      continue;
    }
    const name = basenameFromAnyPath(URL.parse(key)?.pathname ?? key);
    const previous = byName.get(name);
    byName.set(name, previous === undefined || previous === key ? key : null);
  }
  return byName;
}

function displayableAttachment(value: unknown) {
  const attachment = asOptionalRecord(value);
  const kind = attachment?.kind;
  return typeof attachment?.label === "string" &&
    (kind === "image" || kind === "audio" || kind === "video" || kind === "document")
    ? { kind, label: attachment.label, url: attachment.url, code: attachment.code }
    : undefined;
}

function savedMediaUrl(item: Record<string, unknown>): string | undefined {
  const url = normalizeOptionalString(item.url);
  const source = asOptionalRecord(item.source);
  switch (item.type) {
    case "image":
      return url ?? (item.omitted === true ? undefined : normalizeOptionalString(source?.url));
    case "image_url":
      return normalizeOptionalString(asOptionalRecord(item.image_url)?.url);
    case "input_image":
      return (
        normalizeOptionalString(item.image_url) ??
        normalizeOptionalString(asOptionalRecord(item.image_url)?.url)
      );
    case "attachment":
      return normalizeOptionalString(displayableAttachment(item.attachment)?.url);
    case "audio":
      return url ?? (source?.type === "url" ? normalizeOptionalString(source.url) : undefined);
    case "video":
      return url;
    default:
      return undefined;
  }
}

function stripOwnedMediaDirectivesFromText(
  text: string,
  ownedMediaKeys: ReadonlySet<string>,
  audioAsVoice = false,
): { text: string; stripped: boolean } {
  if (ownedMediaKeys.size === 0 || !/media:/i.test(text)) {
    return { text, stripped: false };
  }
  const result = stripMatchingMediaDirectives(text, (url) =>
    ownedMediaKeys.has(normalizeMediaReferenceForComparison(url)),
  );
  if (!result.stripped || !audioAsVoice || !result.text.includes("[[")) {
    return result;
  }
  const cleaned = parseInlineDirectives(result.text, { stripReplyTags: false });
  return cleaned.audioAsVoice ? { text: cleaned.text, stripped: true } : result;
}

export function inspectCliAssistantAggregate(
  message: unknown,
): CliAssistantAggregatePlan | undefined {
  const record = asOptionalRecord(message);
  if (!record) {
    return undefined;
  }
  const display = Array.isArray(record[ASSISTANT_DISPLAY_CONTENT_FIELD])
    ? (record[ASSISTANT_DISPLAY_CONTENT_FIELD] as readonly unknown[])
    : undefined;
  const hasContentNonText = hasAssistantDisplayableNonTextContent(record);
  const hasDisplayNonText = display
    ? hasAssistantDisplayableNonTextContent({ content: display })
    : false;
  const hasDisplayBlock = display ? hasDisplayNonText : hasContentNonText;
  const mediaFacts = (readPersistedMediaFacts(record) ?? []).filter(isMeaningfulMediaFact);
  const hasMediaFacts = mediaFacts.length > 0;
  const delivery = asOptionalRecord(record.openclawDelivery);
  const rawDeliveryUrls = delivery?.mediaUrls;
  const audioAsVoice = delivery?.audioAsVoice === true;
  const deliveryMediaUrls = Array.isArray(rawDeliveryUrls)
    ? rawDeliveryUrls.filter(
        (url): url is string => typeof url === "string" && url.trim().length > 0,
      )
    : [];
  const plainText = !hasContentNonText && !hasMediaFacts && deliveryMediaUrls.length === 0;
  if (!display && plainText) {
    return { mode: "drop" };
  }

  const rawContentText = extractRawRecordText(record);
  const displayText = display ? extractAssistantDisplayBlockText(display) : "";
  const caption = normalizeComparableHistoryText(displayText);
  const matchesReply = (text: string) =>
    text.length > 0 &&
    (text === normalizeComparableHistoryText(rawContentText) ||
      text ===
        normalizeComparableHistoryText(
          splitMediaFromOutput(rawContentText, { extractAudioDirectives: false }).text,
        ));
  if (!hasDisplayBlock) {
    if (hasMediaFacts || (caption && !matchesReply(caption))) {
      return undefined;
    }
    if (plainText) {
      return { mode: "drop" };
    }
    const contentMediaKeys = collectAssistantMediaDirectiveKeys(rawContentText);
    const deliveryKeys = deliveryMediaUrls
      .map(normalizeMediaReferenceForComparison)
      .filter((key) => key.length > 0);
    return deliveryKeys.length > 0 && deliveryKeys.every((key) => contentMediaKeys.has(key))
      ? { mode: "drop" }
      : undefined;
  }

  const displayMediaKeys = displayText
    ? collectAssistantMediaDirectiveKeys(displayText)
    : new Set<string>();
  const ownedMediaKeySet = new Set<string>();
  let errorSources: Map<string, string | null> | undefined;
  const managedCounts = new Map<string, number>();
  const delivered = new Set(deliveryMediaUrls);
  let rawMediaKeys: Set<string> | undefined;
  const mediaBlocks =
    display ?? (Array.isArray(record.content) ? (record.content as readonly unknown[]) : undefined);
  let projectedInlineBlocks: readonly unknown[] | undefined;
  for (let index = 0; index < (mediaBlocks?.length ?? 0); index += 1) {
    const item = asOptionalRecord(mediaBlocks?.[index]);
    if (!item) {
      continue;
    }
    if (item.type === "attachment_error") {
      const error = displayableAttachment(item.attachment);
      if (!error || !isReplyMediaFailureCode(error.code)) {
        continue;
      }
      errorSources ??= indexAttachmentSources([
        ...deliveryMediaUrls,
        ...mediaFacts.flatMap((fact) => [fact.url, fact.path]),
      ]);
      const key = errorSources.get(error.label);
      if (key && resolveMediaFactKind({ url: key }) === error.kind) {
        ownedMediaKeySet.add(key);
      }
      continue;
    }
    const url = savedMediaUrl(item);
    if (!url) {
      if (item.type === "image") {
        const source = asOptionalRecord(item.source);
        const hasData = [item.data, source?.data].some(
          (value) => typeof value === "string" && value.length > 0,
        );
        if (hasData) {
          if (projectedInlineBlocks === undefined) {
            const projected = asOptionalRecord(projectTranscriptImageArtifacts(message));
            const projectedField = display ? ASSISTANT_DISPLAY_CONTENT_FIELD : "content";
            projectedInlineBlocks = Array.isArray(projected?.[projectedField])
              ? (projected[projectedField] as readonly unknown[])
              : [];
          }
          const projectedItem = asOptionalRecord(projectedInlineBlocks[index]);
          if (typeof projectedItem?.artifactId === "string" && projectedItem.artifactId) {
            managedCounts.set("image", (managedCounts.get("image") ?? 0) + 1);
          }
        }
      }
      continue;
    }
    const visible = asOptionalRecord(sanitizeChatHistoryContentBlock(item).block);
    if (!visible || savedMediaUrl(visible) !== url) {
      continue;
    }
    if (url.startsWith(MANAGED_OUTGOING_MEDIA_PATH_PREFIX)) {
      rawMediaKeys ??= collectAssistantMediaDirectiveKeys(rawContentText);
      if (!rawMediaKeys.has(url) && !delivered.has(url) && !ownedMediaKeySet.has(url)) {
        const kind =
          item.type === "attachment"
            ? displayableAttachment(item.attachment)?.kind
            : item.type === "audio" || item.type === "video"
              ? item.type
              : "image";
        if (kind) {
          managedCounts.set(kind, (managedCounts.get(kind) ?? 0) + 1);
        }
      }
    }
    ownedMediaKeySet.add(url);
  }
  if (managedCounts.size > 0) {
    matchManagedSources(mediaFacts, managedCounts, ownedMediaKeySet);
    matchManagedSources(
      [...delivered].map((url) => ({ url })),
      managedCounts,
      ownedMediaKeySet,
    );
  }
  const ownedMediaKeys = [...ownedMediaKeySet];
  const repeatedKeys = ownedMediaKeys.filter((key) => displayMediaKeys.has(key));
  const remainingCaption =
    repeatedKeys.length > 0
      ? normalizeComparableHistoryText(
          stripOwnedMediaDirectivesFromText(displayText, ownedMediaKeySet, audioAsVoice).text,
        )
      : caption;
  const stripText = display
    ? matchesReply(remainingCaption) ||
      (remainingCaption.length > 0 &&
        ownedMediaKeys.length > 0 &&
        remainingCaption ===
          normalizeComparableHistoryText(
            stripOwnedMediaDirectivesFromText(rawContentText, ownedMediaKeySet, audioAsVoice).text,
          ))
    : rawContentText.length > 0;
  if (!stripText && ownedMediaKeys.length === 0) {
    return undefined;
  }
  return {
    mode: "reconcile",
    ownedMediaKeys,
    textRemoval: stripText ? "all" : repeatedKeys.length > 0 ? repeatedKeys : undefined,
    ...(audioAsVoice ? { audioAsVoice: true } : {}),
  };
}

function stripTextBlocks(
  blocks: readonly unknown[],
  strip: (text: string) => string | undefined,
): readonly unknown[] {
  let changed = false;
  const filtered: unknown[] = [];
  for (const block of blocks) {
    const item = asOptionalRecord(block);
    if (item && isAssistantTextContentType(item.type) && typeof item.text === "string") {
      const text = strip(item.text);
      if (text !== undefined) {
        changed = true;
        if (text.length > 0) {
          filtered.push({ ...item, text });
        }
        continue;
      }
    }
    filtered.push(block);
  }
  return changed ? filtered : blocks;
}

export function stripCoveredAggregateTextForDisplay(
  message: unknown,
  removal: AggregateTextRemoval = "all",
): unknown {
  const projected = projectTranscriptImageArtifacts(
    message,
    (image) => sanitizeChatHistoryContentBlock(image).block,
  );
  const record = asOptionalRecord(projected);
  if (!record || record.role !== "assistant") {
    return message;
  }
  const field = Array.isArray(record[ASSISTANT_DISPLAY_CONTENT_FIELD])
    ? ASSISTANT_DISPLAY_CONTENT_FIELD
    : "content";
  const current = record[field];
  const media = removal === "all" ? undefined : new Set(removal);
  const nextFieldValue = Array.isArray(current)
    ? stripTextBlocks(current, (text) => {
        if (!media) {
          return "";
        }
        const result = stripOwnedMediaDirectivesFromText(text, media);
        return result.stripped ? result.text : undefined;
      })
    : typeof current === "string" && current.length > 0 && !media
      ? []
      : current;
  const changed = nextFieldValue !== current;
  const topLevelText =
    typeof record.text === "string" && record.text.length > 0 ? record.text : undefined;
  const nextTopLevelText =
    topLevelText === undefined
      ? undefined
      : media
        ? stripOwnedMediaDirectivesFromText(topLevelText, media)
        : { text: "", stripped: true };
  const topLevelChanged = nextTopLevelText?.stripped === true;
  if (!changed && !topLevelChanged) {
    return message;
  }
  const next: Record<string, unknown> = {
    ...record,
    ...(changed ? { [field]: nextFieldValue } : {}),
  };
  if (topLevelChanged && nextTopLevelText) {
    if (nextTopLevelText.text.length > 0) {
      next.text = nextTopLevelText.text;
    } else {
      delete next.text;
    }
  }
  return next;
}

function stripOwnedMediaDirectivesFromImportedMessage(
  message: unknown,
  ownedMediaKeys: ReadonlySet<string>,
  audioAsVoice: boolean,
): { message: unknown; changed: boolean; empty: boolean } {
  const record = asOptionalRecord(message);
  if (!record || ownedMediaKeys.size === 0) {
    return { message, changed: false, empty: false };
  }
  let changed = false;
  const stripField = (value: unknown): string | undefined => {
    if (typeof value !== "string") {
      return undefined;
    }
    const stripped = stripOwnedMediaDirectivesFromText(value, ownedMediaKeys, audioAsVoice);
    if (!stripped.stripped) {
      return undefined;
    }
    changed = true;
    return normalizeComparableHistoryText(stripped.text).length > 0 ? stripped.text : "";
  };
  const nextText = stripField(record.text) ?? record.text;
  const nextContent = Array.isArray(record.content)
    ? stripTextBlocks(record.content, stripField)
    : (stripField(record.content) ?? record.content);
  if (!changed) {
    return { message, changed: false, empty: false };
  }
  const hasVisibleContent =
    typeof nextContent === "string"
      ? normalizeComparableHistoryText(nextContent).length > 0
      : Array.isArray(nextContent) &&
        nextContent.some((block) => {
          const item = asOptionalRecord(block);
          return !(
            item &&
            isAssistantTextContentType(item.type) &&
            typeof item.text === "string" &&
            normalizeComparableHistoryText(item.text).length === 0
          );
        });
  const hasVisibleText =
    typeof nextText === "string" && normalizeComparableHistoryText(nextText).length > 0;
  const next: Record<string, unknown> = {
    ...record,
    ...(nextContent !== record.content ? { content: nextContent } : {}),
  };
  if (nextText !== record.text) {
    if (typeof nextText === "string" && nextText.trim().length > 0) {
      next.text = nextText;
    } else {
      delete next.text;
    }
  }
  return { message: next, changed: true, empty: !hasVisibleContent && !hasVisibleText };
}

function findCoveringSegmentRun(
  aggregateText: string,
  segments: readonly CoveredCliSegment[],
  consumed: ReadonlySet<CoveredCliSegment>,
  readEntry?: (segment: CoveredCliSegment) => RewrittenSegmentEntry,
): CoveredCliSegment[] | undefined {
  const entries = readEntry
    ? segments.map((segment) => (consumed.has(segment) ? undefined : readEntry(segment)))
    : undefined;
  for (let start = 0; start < segments.length; start += 1) {
    let acc = "";
    let sawStrippedMedia = false;
    for (let end = start; end < segments.length; end += 1) {
      const segment = segments[end];
      if (!segment || consumed.has(segment)) {
        break;
      }
      const entry = entries?.[end];
      const text = entry ? entry.text : segment.text;
      acc = acc && text ? `${acc} ${text}` : acc || text;
      if (entry) {
        sawStrippedMedia ||= entry.strippedMedia;
      }
      if (acc === aggregateText && (!entries || sawStrippedMedia)) {
        let last = end;
        if (entries) {
          while (last + 1 < segments.length) {
            const nextSegment = segments[last + 1];
            const nextEntry = entries[last + 1];
            if (
              !nextSegment ||
              !nextEntry ||
              consumed.has(nextSegment) ||
              nextEntry.text !== "" ||
              !nextEntry.strippedMedia
            ) {
              break;
            }
            last += 1;
          }
        }
        return segments.slice(start, last + 1);
      }
      if (entries ? acc.length > aggregateText.length : acc.length >= aggregateText.length) {
        break;
      }
    }
  }
  return undefined;
}

function isEligibleTurn(
  bucket: LocalTurnBucket,
  index: number,
  excludeExternalIdentity: boolean,
): boolean {
  if (index < bucket.cursor) {
    return false;
  }
  const turn = bucket.turns[index];
  if (!turn) {
    return false;
  }
  return !(excludeExternalIdentity && turn.externalIdentity === true);
}

function firstTimestampIndex(
  entries: ReadonlyArray<{ timestamp: number }>,
  target: number,
  after: boolean,
): number {
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const timestamp = entries[mid]?.timestamp;
    if (timestamp === undefined || (after ? timestamp <= target : timestamp < target)) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

function acceptAlignedTurn(
  bucket: LocalTurnBucket,
  index: number,
  acceptedOrder: number,
): number | undefined {
  const order = bucket.turns[index]?.order;
  if (order !== acceptedOrder) {
    return undefined;
  }
  bucket.cursor = index + 1;
  return order;
}

function onlyRemainingTurn(
  bucket: LocalTurnBucket,
  excludeExternalIdentity: boolean,
  acceptedOrder: number,
): number | undefined {
  const counts = excludeExternalIdentity ? bucket.openFrom : bucket.allFrom;
  if ((counts[bucket.cursor] ?? 0) !== 1) {
    return undefined;
  }
  for (let index = bucket.cursor; index < bucket.turns.length; index += 1) {
    if (isEligibleTurn(bucket, index, excludeExternalIdentity)) {
      return acceptAlignedTurn(bucket, index, acceptedOrder);
    }
  }
  return undefined;
}

function takeAlignedLocalTurn(
  bucket: LocalTurnBucket,
  timestamp: number | undefined,
  acceptedOrder: number,
  excludeExternalIdentity: boolean,
): number | undefined {
  if (timestamp !== undefined && bucket.timestampedByTime.length > 0) {
    const start = firstTimestampIndex(
      bucket.timestampedByTime,
      timestamp - DEDUPE_TIMESTAMP_WINDOW_MS,
      false,
    );
    const end = firstTimestampIndex(
      bucket.timestampedByTime,
      timestamp + DEDUPE_TIMESTAMP_WINDOW_MS,
      true,
    );
    let matched: number | undefined;
    for (let index = start; index < end; index += 1) {
      const turnIndex = bucket.timestampedByTime[index]?.index;
      if (turnIndex === undefined) {
        continue;
      }
      if (!isEligibleTurn(bucket, turnIndex, excludeExternalIdentity)) {
        continue;
      }
      if (matched !== undefined) {
        return undefined;
      }
      matched = turnIndex;
    }
    if (matched !== undefined) {
      return acceptAlignedTurn(bucket, matched, acceptedOrder);
    }
  }
  return onlyRemainingTurn(bucket, excludeExternalIdentity, acceptedOrder);
}

export function isNativeToolResultMessage(message: unknown): boolean {
  const record = asOptionalRecord(message);
  const content = record?.content;
  if (record?.role !== "user" || !Array.isArray(content) || content.length === 0) {
    return false;
  }
  return content.every((block) => {
    const item = asOptionalRecord(block);
    return item ? isToolResultBlock(item) : false;
  });
}

export type LocalCoverageUser = {
  id: number;
  text: string;
  timestamp: number | null;
  externalIdentity: boolean;
};

type ImportedCoverageNote = {
  role: string | null;
  timestamp: number | null;
  duplicate: boolean;
  claudeAssistant: boolean;
  matchedLocalTurn?: number;
  matchedLocalText?: string | null;
  matchedByIdentity?: boolean;
  excludeExternalIdentity?: boolean;
  toolResult?: boolean;
  hasText?: boolean;
};

export function resolveCoveredCliAggregates(params: {
  aggregates: ReadonlyArray<CoveredCliAggregate>;
  segments: ReadonlyArray<CoveredCliSegment>;
}): CoveredCliAggregateResolution {
  const resolution: CoveredCliAggregateResolution = {
    droppedAggregateIds: [],
    aggregateTextRemovals: new Map(),
    droppedImportRefs: [],
    updatedImportPayloads: new Map(),
  };
  if (params.aggregates.length === 0 || params.segments.length === 0) {
    return resolution;
  }
  const parsedPayloads = new Map<number, unknown>();
  const readParsedPayload = (segment: CoveredCliSegment): unknown => {
    if (!segment.payload || !/media:/i.test(segment.text)) {
      return undefined;
    }
    if (!parsedPayloads.has(segment.id)) {
      parsedPayloads.set(segment.id, JSON.parse(segment.payload));
    }
    return parsedPayloads.get(segment.id);
  };
  const consumed = new Set<CoveredCliSegment>();
  for (const aggregate of params.aggregates) {
    let run = findCoveringSegmentRun(aggregate.text, params.segments, consumed);
    let rewriteSegment: ((segment: CoveredCliSegment) => RewrittenSegmentEntry) | undefined;
    if (aggregate.plan.mode === "reconcile" && aggregate.plan.ownedMediaKeys.length > 0) {
      const ownedMediaKeys = new Set(aggregate.plan.ownedMediaKeys);
      const audioAsVoice = aggregate.plan.audioAsVoice === true;
      const cache = new Map<number, RewrittenSegmentEntry>();
      rewriteSegment = (segment: CoveredCliSegment): RewrittenSegmentEntry => {
        const existing = cache.get(segment.id);
        if (existing) {
          return existing;
        }
        const parsed = readParsedPayload(segment);
        if (parsed === undefined) {
          const entry: RewrittenSegmentEntry = {
            text: segment.text,
            strippedMedia: false,
            empty: false,
          };
          cache.set(segment.id, entry);
          return entry;
        }
        const result = stripOwnedMediaDirectivesFromImportedMessage(
          parsed,
          ownedMediaKeys,
          audioAsVoice,
        );
        const entry: RewrittenSegmentEntry = result.changed
          ? {
              text: result.empty
                ? ""
                : normalizeComparableHistoryText(
                    extractRawRecordText(asOptionalRecord(result.message) ?? {}),
                  ),
              strippedMedia: true,
              empty: result.empty,
              message: result.message,
            }
          : { text: segment.text, strippedMedia: false, empty: false };
        cache.set(segment.id, entry);
        return entry;
      };
      if (!run || !run.some((segment) => rewriteSegment!(segment).strippedMedia)) {
        run =
          findCoveringSegmentRun(aggregate.text, params.segments, consumed, rewriteSegment) ?? run;
      }
    }
    if (!run) {
      continue;
    }
    for (const segment of run) {
      consumed.add(segment);
    }
    if (aggregate.plan.mode === "drop") {
      resolution.droppedAggregateIds.push(aggregate.id);
      continue;
    }
    if (aggregate.plan.textRemoval) {
      resolution.aggregateTextRemovals.set(aggregate.id, aggregate.plan.textRemoval);
    }
    if (rewriteSegment) {
      for (const segment of run) {
        const entry = rewriteSegment(segment);
        if (!entry.strippedMedia) {
          continue;
        }
        if (entry.empty) {
          resolution.droppedImportRefs.push(segment.id);
        } else if (entry.message !== undefined) {
          resolution.updatedImportPayloads.set(segment.id, JSON.stringify(entry.message));
        }
      }
    }
  }
  return resolution;
}

export function createCliAssistantCoverage(): {
  setLocalUsers(users: readonly LocalCoverageUser[]): void;
  noteImported(entry: ImportedCoverageNote): { segmentTurn?: number };
  release(): void;
} {
  let buckets: Map<string, LocalTurnBucket> | undefined;
  let importedTurn: number | undefined;

  return {
    setLocalUsers(users) {
      const grouped = new Map<string, LocalTurn[]>();
      for (const user of users) {
        const turn: LocalTurn = {
          order: user.id,
          ...(user.timestamp === null ? {} : { timestamp: user.timestamp }),
          ...(user.externalIdentity ? { externalIdentity: true } : {}),
        };
        const existing = grouped.get(user.text);
        if (existing) {
          existing.push(turn);
        } else {
          grouped.set(user.text, [turn]);
        }
      }
      buckets = new Map();
      for (const [text, turns] of grouped) {
        buckets.set(text, createLocalTurnBucket(turns));
      }
      importedTurn = undefined;
    },
    noteImported(entry) {
      if (entry.role === "user") {
        if (entry.toolResult) {
          return {};
        }
        if (entry.matchedByIdentity) {
          importedTurn = entry.matchedLocalTurn;
          return {};
        }
        if (entry.matchedLocalTurn === undefined) {
          importedTurn = undefined;
          return {};
        }
        const bucket = entry.matchedLocalText ? buckets?.get(entry.matchedLocalText) : undefined;
        importedTurn = bucket
          ? takeAlignedLocalTurn(
              bucket,
              entry.timestamp ?? undefined,
              entry.matchedLocalTurn,
              entry.excludeExternalIdentity === true,
            )
          : undefined;
        return {};
      }
      if (
        entry.claudeAssistant &&
        !entry.duplicate &&
        entry.hasText &&
        importedTurn !== undefined
      ) {
        return { segmentTurn: importedTurn };
      }
      return {};
    },
    release() {
      buckets = undefined;
      importedTurn = undefined;
    },
  };
}
