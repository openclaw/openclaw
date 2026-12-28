import {
  CHARS_PER_TOKEN_ESTIMATE,
  estimateStringChars,
} from "@openclaw/normalization-core/cjk-chars";
import type { AgentMessage } from "../../types.js";
import { isRuntimeContextCarrier } from "../messages.js";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../session/background-result-placement.js";
import {
  iterateSessionContextEntries,
  projectSessionContextMessage,
  projectSessionEntryMessage,
} from "../session/session.js";
import {
  classifyToolPairingFacts,
  type ToolPairingMessageFact,
} from "../session/tool-pairing-facts.js";
import { collectToolPairingMessageFact } from "../session/tool-result-pairing.js";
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
    pairing: message ? collectToolPairingMessageFact(message) : undefined,
  };
}

function createToolPairCutResolver(messages: ToolPairingMessageFact[], entryIndexes: number[]) {
  const ranges: Array<{ start: number; end: number }> = [];
  const matched = new Set<number>();
  const entryIndexAt = (messageIndex: number): number => {
    const entryIndex = entryIndexes[messageIndex];
    if (entryIndex === undefined) {
      throw new Error("Tool pairing references a message outside the compaction entries");
    }
    return entryIndex;
  };
  for (const frame of classifyToolPairingFacts(messages)) {
    const start = entryIndexAt(frame.startIndex);
    let end = start;
    for (const occurrence of frame.occurrences) {
      if (occurrence.result) {
        const index = entryIndexAt(occurrence.result.index);
        matched.add(index);
        end = Math.max(end, index);
      }
    }
    if (end === start) {
      continue;
    }
    const previous = ranges.at(-1);
    if (previous && start <= previous.end) {
      previous.end = Math.max(previous.end, end);
    } else {
      ranges.push({ start, end });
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
  return { resolveCutPoint, matched };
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
): {
  firstKeptEntryIndex: number;
  turnStartIndex: number;
  isSplitTurn: boolean;
} {
  const facts: Array<CompactionCutEntryFact | undefined> = [];
  let placements: Map<SessionTreeEntry, number> | undefined;
  for (let index = startIndex; index < endIndex; index++) {
    const entry = entries[index];
    if (entry) {
      facts[index] = collectCompactionCutEntryFact(entry);
      if (entry.type === "custom" && entry.customType === BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE) {
        (placements ??= new Map()).set(entry, index);
      }
    }
  }
  const budget = constraints?.budget;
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
        ? (constraints?.budget?.estimateTokens(message) ?? estimateTokens(message))
        : 0;
    },
    !placements || !budget
      ? undefined
      : (start, cut) => {
          let tokens = 0;
          let first = cut;
          const payloads = new Set<string>();
          for (const selected of iterateSessionContextEntries(entries)) {
            const index = selected.placement && placements?.get(selected.placement);
            if (index === undefined || index < start) {
              continue;
            }
            first = Math.min(first, index);
            payloads.add(selected.entry.id);
            const message = projectSessionContextMessage(selected);
            if (message) {
              tokens += budget.estimateTokens(message);
            }
          }
          return { tokens, first, payloads };
        },
  );
}

type PlacedResults = { tokens: number; first: number; payloads: Set<string> };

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
  measurePlacedResults?: (start: number, cut: number) => PlacedResults,
): { firstKeptEntryIndex: number; turnStartIndex: number; isSplitTurn: boolean } {
  const retention = constraints?.budget;
  let cutIndex: number | undefined;
  let firstMessage = endIndex;
  let lastAllowedCut = endIndex - 1;
  const toolMessages: ToolPairingMessageFact[] = [];
  const toolEntryIndexes: number[] = [];
  for (let i = startIndex; i < endIndex; i++) {
    const entry = entries[i];
    if (
      entry &&
      constraints?.requestBoundary?.preserve &&
      entry.id === constraints.requestBoundary.entryId
    ) {
      lastAllowedCut = i;
    }
    if (firstMessage === endIndex && entry?.hasMessage) {
      firstMessage = i;
    }
    if (entry?.isCutPoint) {
      cutIndex = i;
    }
    const pairing = entry?.pairing;
    if (
      pairing?.role === "toolResult" ||
      (pairing?.role === "assistant" && pairing.calls.length > 0)
    ) {
      toolMessages.push(pairing);
      toolEntryIndexes.push(i);
    }
  }
  if (cutIndex === undefined) {
    return { firstKeptEntryIndex: startIndex, turnStartIndex: -1, isSplitTurn: false };
  }
  const { resolveCutPoint, matched } = createToolPairCutResolver(toolMessages, toolEntryIndexes);
  cutIndex = resolveCutPoint(cutIndex);
  lastAllowedCut = resolveCutPoint(lastAllowedCut);
  let accumulatedTokens = 0;
  let promoted: number | undefined;

  for (let i = endIndex - 1; i >= startIndex; i--) {
    const entry = entries[i];
    if (!entry?.hasMessage) {
      continue;
    }
    if (entry.isCutPoint) {
      cutIndex = resolveCutPoint(i);
    }
    accumulatedTokens += estimateEntryTokens(i);
    if (accumulatedTokens >= keepRecentTokens) {
      if (retention && keepRecentTokens > 0 && matched.has(i)) {
        const groupStart = resolveCutPoint(i);
        if (groupStart > firstMessage && groupStart < cutIndex) {
          promoted = groupStart;
          cutIndex = groupStart;
        }
      }
      break;
    }
  }
  cutIndex = Math.min(cutIndex, lastAllowedCut);
  let placed: PlacedResults | undefined;
  if (retention) {
    let retainedTokens = 0;
    let fittingCut = endIndex;
    let tailLimit = retention.maxTokens;
    for (let i = endIndex - 1; i >= cutIndex; i--) {
      const entry = entries[i];
      retainedTokens += entry?.hasMessage ? estimateEntryTokens(i) : 0;
      if (i === promoted && measurePlacedResults && fittingCut !== endIndex) {
        let start = i;
        while (start > startIndex && adjacentMetadata(entries[start - 1])) {
          start--;
        }
        placed = measurePlacedResults(start, i);
        retainedTokens += placed.tokens;
      }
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
  let retainedStart: number | undefined;
  let storedTailBytes = 0;
  let storedTailEvents = 0;
  if (constraints?.storedHistory) {
    const stored = constraints.storedHistory;
    let retainedBytes = 0;
    let retainedEvents = 0;
    let fittingCut = endIndex;
    const group = cutIndex === promoted ? placed : undefined;
    const first = group?.first ?? cutIndex;
    for (let i = endIndex - 1; i >= first; i--) {
      const entry = entries[i];
      if (entry) {
        retainedBytes += stored.entryBytes.get(entry.id) ?? 0;
        group?.payloads.delete(entry.id);
      }
      retainedEvents++;
      if (i === first && group) {
        for (const id of group.payloads) {
          retainedBytes += stored.entryBytes.get(id) ?? 0;
          retainedEvents++;
        }
      }
      if (retainedBytes > stored.maxBytes || retainedEvents > stored.maxEvents) {
        break;
      }
      if (i <= cutIndex && i !== first) {
        continue;
      }
      const candidate = Math.max(i, cutIndex);
      if (
        candidate <= lastAllowedCut &&
        entries[candidate]?.isCutPoint &&
        resolveCutPoint(candidate) === candidate
      ) {
        fittingCut = candidate;
        retainedStart = i;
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
  cutIndex = retainedStart ?? cutIndex;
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
