import {
  CHARS_PER_TOKEN_ESTIMATE,
  estimateStringChars,
} from "@openclaw/normalization-core/cjk-chars";
import type { AgentMessage } from "../../types.js";
import { isRuntimeContextCarrier } from "../messages.js";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../session/background-result-placement.js";
import { projectSessionEntryMessage } from "../session/session.js";
import {
  classifyToolPairingFacts,
  type ToolPairingMessageFact,
} from "../session/tool-pairing-facts.js";
import { collectToolPairingMessageFact } from "../session/tool-result-pairing.js";
import { releasesEarlierImages } from "../session/transcript-model.js";
import type { SessionTreeEntry } from "../types.js";
import {
  formatCompactionUserLabel,
  getCompactionContent,
  stringifyCompactionValue,
} from "./utils.js";

export function getMessageFromEntryForCompaction(
  entry: SessionTreeEntry,
): AgentMessage | undefined {
  if (entry.type === "compaction") {
    return undefined;
  }
  return projectSessionEntryMessage(entry);
}

export const IMAGE_BLOCK_TOKENS = 2_000;
const IMAGE_BLOCK_CHARS = IMAGE_BLOCK_TOKENS * CHARS_PER_TOKEN_ESTIMATE;

function countCompactionContentChars(
  content: string | Array<{ type: string; content?: unknown; text?: string }>,
): number {
  const { text, omissionText } = getCompactionContent(content);
  const images =
    typeof content === "string" ? 0 : content.filter((block) => block.type === "image").length;
  return countCompactionContentCharsFromParts(estimateStringChars(text), images, omissionText);
}

function countCompactionContentCharsFromParts(
  textChars: number,
  images: number,
  omissionText?: string,
): number {
  const omissionChars = omissionText ? omissionText.length + "\n\n[Tool result]: ".length : 0;
  return textChars + images * IMAGE_BLOCK_CHARS + omissionChars;
}

function estimateCompactionChars(message: AgentMessage): number {
  if ("excludeFromContext" in message && message.excludeFromContext === true) {
    return 0;
  }
  let chars = 0;

  switch (message.role) {
    case "assistant": {
      for (const block of message.content) {
        if (block.type === "text") {
          chars += estimateStringChars(block.text);
        } else if (block.type === "thinking") {
          chars += estimateStringChars(block.thinking);
        } else if (block.type === "toolCall") {
          chars +=
            estimateStringChars(block.name) +
            estimateStringChars(stringifyCompactionValue(block.arguments));
        }
      }
      break;
    }
    case "user": {
      chars = countCompactionContentChars(message.content);
      chars += estimateStringChars(formatCompactionUserLabel(message)) - "User".length;
      break;
    }
    case "custom":
    case "toolResult": {
      chars = countCompactionContentChars(message.content);
      break;
    }
    case "bashExecution": {
      chars = estimateStringChars(message.command) + estimateStringChars(message.output);
      break;
    }
    case "branchSummary":
    case "compactionSummary": {
      chars = estimateStringChars(message.summary);
      break;
    }
  }

  return chars;
}

export function estimateTokens(message: AgentMessage): number {
  return Math.ceil(estimateCompactionChars(message) / CHARS_PER_TOKEN_ESTIMATE);
}
function isCutPointMessage(message: AgentMessage): boolean {
  return message.role === "assistant" || isTurnStartMessage(message);
}

function isTurnStartMessage(message: AgentMessage): boolean {
  const role = message.role;
  return role === "custom"
    ? !isRuntimeContextCarrier(message)
    : role === "user" ||
        role === "bashExecution" ||
        role === "branchSummary" ||
        role === "compactionSummary";
}

function isTurnStartEntry(entry: SessionTreeEntry): boolean {
  const message = getMessageFromEntryForCompaction(entry);
  return message ? isTurnStartMessage(message) : false;
}

export function findTurnStartIndex(
  entries: SessionTreeEntry[],
  entryIndex: number,
  startIndex: number,
): number {
  return findPreviousTurnStart(entryIndex, startIndex, (index) => {
    const entry = entries[index];
    return entry ? isTurnStartEntry(entry) : false;
  });
}

function findPreviousTurnStart(
  entryIndex: number,
  startIndex: number,
  isTurnStart: (index: number) => boolean,
): number {
  for (let i = entryIndex; i >= startIndex; i--) {
    if (isTurnStart(i)) {
      return i;
    }
  }
  return -1;
}

export interface CompactionRetentionConstraints {
  storedHistory?: {
    maxBytes: number;
    targetBytes: number;
    maxEvents: number;
    entryBytes: ReadonlyMap<string, number>;
    emptyTailEntryId: string;
  };
  requestBoundary?: {
    entryId: string;
    preserve: boolean;
  };
  budget?: {
    maxTokens: number;
    reserveTokens: number;
    estimateTokens: (message: AgentMessage) => number;
  };
}

export type CompactionCutEntryFact = {
  id: string;
  type: SessionTreeEntry["type"];
  hasMessage: boolean;
  isCutPoint: boolean;
  isTurnStart: boolean;
  isBackgroundResultPlacement: boolean;
  hasImageResult: boolean;
  releasesImages: boolean;
  pairing?: ToolPairingMessageFact;
};

export function collectCompactionCutEntryFact(
  entry: SessionTreeEntry,
  message = getMessageFromEntryForCompaction(entry),
): CompactionCutEntryFact {
  return {
    id: entry.id,
    type: entry.type,
    hasMessage: message !== undefined,
    isCutPoint: message ? isCutPointMessage(message) : false,
    isTurnStart: message ? isTurnStartMessage(message) : false,
    isBackgroundResultPlacement:
      entry.type === "custom" && entry.customType === BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
    hasImageResult:
      message?.role === "toolResult" && message.content.some((block) => block.type === "image"),
    releasesImages: message !== undefined && releasesEarlierImages(message),
    pairing: message ? collectToolPairingMessageFact(message) : undefined,
  };
}

function createToolPairCutResolver(
  messages: ToolPairingMessageFact[],
  entryIndexes: number[],
  boundary: number | undefined,
) {
  type Range = { start: number; end: number; complete: boolean };
  const ranges: Range[] = [];
  let boundaryGroup: Range | undefined;
  const entryIndexAt = (messageIndex: number): number => {
    const entryIndex = entryIndexes[messageIndex];
    if (entryIndex === undefined) {
      throw new Error("Tool pairing references a message outside the compaction entries");
    }
    return entryIndex;
  };
  for (const frame of classifyToolPairingFacts(messages)) {
    const start = entryIndexAt(frame.startIndex);
    let group = ranges.at(-1);
    if (!group || start > group.end) {
      group = { start, end: start, complete: true };
      ranges.push(group);
    }
    for (const { result } of frame.occurrences) {
      if (!result || result.synthetic) {
        group.complete = false;
      }
      if (result) {
        const index = entryIndexAt(result.index);
        group.end = Math.max(group.end, index);
        if (index === boundary) {
          boundaryGroup = group;
        }
      }
    }
  }

  const resolveCutPoint = (index: number): number => {
    let low = 0;
    let high = ranges.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = ranges[middle];
      if (!candidate) {
        throw new Error("Compaction tool range is missing from the selected search interval");
      }
      if (candidate.start < index) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const range = ranges[low - 1];
    return range && index <= range.end ? range.start : index;
  };
  return {
    resolveCutPoint,
    completeStart: boundaryGroup?.complete ? boundaryGroup.start : undefined,
  };
}

function createEntryCutResolver(
  entries: readonly (CompactionCutEntryFact | undefined)[],
  startIndex: number,
  endIndex: number,
  boundary?: number,
) {
  const toolMessages: ToolPairingMessageFact[] = [];
  const toolEntryIndexes: number[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    const pairing = entries[i]?.pairing;
    if (
      pairing?.role === "toolResult" ||
      (pairing?.role === "assistant" && pairing.calls.length > 0)
    ) {
      toolMessages.push(pairing);
      toolEntryIndexes.push(i);
    }
  }
  return createToolPairCutResolver(toolMessages, toolEntryIndexes, boundary);
}

/** Where the tool batch starts whose images the model has not seen, or `endIndex` without one. */
function findUnseenImageStart(
  entries: readonly (CompactionCutEntryFact | undefined)[],
  startIndex: number,
  endIndex: number,
  resolveCutPoint: (index: number) => number,
): number {
  for (let i = endIndex - 1; i >= startIndex && !entries[i]?.releasesImages; i--) {
    if (entries[i]?.hasImageResult) {
      return resolveCutPoint(i);
    }
  }
  return endIndex;
}

/** The entries that every compaction keeps because the model has not seen their images. */
export function selectUnseenImageEntries<E extends SessionTreeEntry>(entries: readonly E[]): E[] {
  const facts = entries.map((entry) => collectCompactionCutEntryFact(entry));
  const { resolveCutPoint } = createEntryCutResolver(facts, 0, facts.length);
  return entries.slice(findUnseenImageStart(facts, 0, facts.length, resolveCutPoint));
}

function adjacentMetadata(entry: CompactionCutEntryFact | undefined) {
  return (
    entry &&
    !entry.hasMessage &&
    entry.type !== "message" &&
    entry.type !== "compaction" &&
    entry.type !== "reset"
  );
}

export function findCutPoint(
  entries: readonly SessionTreeEntry[],
  startIndex: number,
  endIndex: number,
  keepRecentTokens: number,
  constraints?: CompactionRetentionConstraints,
) {
  return findCutPointWithEstimator(
    entries,
    startIndex,
    endIndex,
    keepRecentTokens,
    constraints,
    estimateTokens,
  );
}

/** The host may price a recorded prompt without replacing the canonical message. */
export function findCutPointWithEstimator(
  entries: readonly SessionTreeEntry[],
  startIndex: number,
  endIndex: number,
  keepRecentTokens: number,
  constraints: CompactionRetentionConstraints | undefined,
  estimateMessageTokens: typeof estimateTokens,
): {
  firstKeptEntryIndex: number;
  turnStartIndex: number;
  isSplitTurn: boolean;
} {
  const facts: Array<CompactionCutEntryFact | undefined> = [];
  for (let index = startIndex; index < endIndex; index++) {
    const entry = entries[index];
    if (entry) {
      facts[index] = collectCompactionCutEntryFact(entry);
    }
  }
  return findCutPointFromFacts(
    facts,
    startIndex,
    endIndex,
    keepRecentTokens,
    constraints,
    (index) => {
      const entry = entries[index];
      const message = entry ? getMessageFromEntryForCompaction(entry) : undefined;
      return message
        ? (constraints?.budget?.estimateTokens(message) ?? estimateMessageTokens(message))
        : 0;
    },
  );
}

export function findCutPointFromFacts(
  entries: readonly (CompactionCutEntryFact | undefined)[],
  startIndex: number,
  endIndex: number,
  keepRecentTokens: number,
  constraints:
    | {
        requestBoundary?: CompactionRetentionConstraints["requestBoundary"];
        storedHistory?: CompactionRetentionConstraints["storedHistory"];
        budget?: Pick<
          NonNullable<CompactionRetentionConstraints["budget"]>,
          "maxTokens" | "reserveTokens"
        >;
      }
    | undefined,
  estimateEntryTokens: (index: number) => number,
): { firstKeptEntryIndex: number; turnStartIndex: number; isSplitTurn: boolean } {
  const retention = constraints?.budget;
  let cutIndex: number | undefined;
  let firstMessage = endIndex;
  let lastPlacement = -1;
  let lastAllowedCut = endIndex - 1;
  for (let i = startIndex; i < endIndex; i++) {
    const entry = entries[i];
    if (
      entry &&
      constraints?.requestBoundary?.preserve &&
      entry.id === constraints.requestBoundary.entryId
    ) {
      lastAllowedCut = i;
    }
    if (entry?.isBackgroundResultPlacement) {
      lastPlacement = i;
    }
    if (firstMessage === endIndex && entry?.hasMessage) {
      firstMessage = i;
    }
    if (entry?.isCutPoint) {
      cutIndex = i;
    }
  }
  if (cutIndex === undefined) {
    return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
  }
  let accumulatedTokens = 0;
  let boundary: number | undefined;

  for (let i = endIndex - 1; i >= startIndex; i--) {
    const entry = entries[i];
    if (!entry?.hasMessage) {
      continue;
    }
    if (entry.isCutPoint) {
      cutIndex = i;
    }
    accumulatedTokens += estimateEntryTokens(i);
    if (accumulatedTokens >= keepRecentTokens) {
      boundary = retention && keepRecentTokens > 0 ? i : undefined;
      break;
    }
  }
  const { resolveCutPoint, completeStart } = createEntryCutResolver(
    entries,
    startIndex,
    endIndex,
    boundary,
  );
  lastAllowedCut = resolveCutPoint(lastAllowedCut);
  cutIndex = Math.min(resolveCutPoint(cutIndex), lastAllowedCut);
  if (completeStart !== undefined && completeStart > firstMessage && completeStart < cutIndex) {
    let start = completeStart;
    while (start > startIndex && adjacentMetadata(entries[start - 1])) {
      start--;
    }
    if (lastPlacement < start) {
      cutIndex = completeStart;
    }
  }
  // A summary cannot carry images, so a tool batch with images the model has not seen stays.
  const unseenStart = findUnseenImageStart(entries, startIndex, endIndex, resolveCutPoint);
  cutIndex = Math.min(cutIndex, unseenStart);
  if (retention) {
    let retainedTokens = 0;
    let fittingCut = endIndex;
    let tailLimit = retention.maxTokens;
    for (let i = endIndex - 1; i >= cutIndex; i--) {
      const entry = entries[i];
      retainedTokens += entry?.hasMessage ? estimateEntryTokens(i) : 0;
      if (retainedTokens > tailLimit) {
        break;
      }
      if (i <= lastAllowedCut && entry?.isCutPoint && resolveCutPoint(i) === i) {
        if (fittingCut === endIndex) {
          tailLimit = Math.max(retainedTokens, retention.maxTokens - retention.reserveTokens);
        }
        fittingCut = i;
      }
    }
    if (fittingCut === endIndex) {
      return { firstKeptEntryIndex: endIndex, turnStartIndex: -1, isSplitTurn: false };
    }
    cutIndex = fittingCut;
  }
  let storedTailBytes = 0;
  let storedTailEvents = 0;
  if (constraints?.storedHistory) {
    const stored = constraints.storedHistory;
    let retainedBytes = 0;
    let retainedEvents = 0;
    let fittingCut = endIndex;
    for (let i = endIndex - 1; i >= cutIndex; i--) {
      const entry = entries[i];
      retainedBytes += entry ? (stored.entryBytes.get(entry.id) ?? 0) : 0;
      retainedEvents++;
      const maxBytes = fittingCut === endIndex ? stored.maxBytes : stored.targetBytes;
      if (
        (unseenStart < cutIndex || i < unseenStart) &&
        (retainedBytes > maxBytes || retainedEvents > stored.maxEvents)
      ) {
        break;
      }
      if (i <= lastAllowedCut && entry?.isCutPoint && resolveCutPoint(i) === i) {
        fittingCut = i;
        storedTailBytes = retainedBytes;
        storedTailEvents = retainedEvents;
      }
    }
    cutIndex = fittingCut;
    if (cutIndex === endIndex) {
      return { firstKeptEntryIndex: endIndex, turnStartIndex: -1, isSplitTurn: false };
    }
  }
  const cutEntry = entries[cutIndex];
  if (!cutEntry) {
    throw new Error("compaction cut point does not reference a session entry");
  }
  const startsTurn = cutEntry.isTurnStart;
  while (cutIndex > startIndex) {
    const prevEntry = entries[cutIndex - 1];
    if (!prevEntry || !adjacentMetadata(prevEntry)) {
      break;
    }
    if (constraints?.storedHistory) {
      const stored = constraints.storedHistory;
      const bytes = storedTailBytes + (stored.entryBytes.get(prevEntry.id) ?? 0);
      if (bytes > stored.maxBytes || storedTailEvents + 1 > stored.maxEvents) {
        break;
      }
      storedTailBytes = bytes;
      storedTailEvents++;
    }
    cutIndex--;
  }
  const turnStartIndex = startsTurn
    ? -1
    : findPreviousTurnStart(cutIndex, startIndex, (index) => entries[index]?.isTurnStart === true);

  return {
    firstKeptEntryIndex: cutIndex,
    turnStartIndex,
    isSplitTurn: !startsTurn && turnStartIndex !== -1,
  };
}
