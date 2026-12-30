import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentMessage } from "../../../packages/agent-core/src/types.js";
import { deriveContextPromptTokens, hasNonzeroUsage, normalizeUsage } from "../../agents/usage.js";
import {
  type SessionTranscriptAccountingOptions,
  type SessionTranscriptAccountingSnapshot,
  type SessionTranscriptUsageSnapshot,
} from "./session-transcript-accounting.types.js";
import {
  scanSessionTranscriptTree,
  selectSessionTranscriptActiveEntries,
} from "./transcript-tree.js";

function isUnavailableContextBarrier(
  usage: NonNullable<ReturnType<typeof normalizeUsage>>,
): boolean {
  if (usage.contextUsage?.state !== "unavailable") {
    return false;
  }
  return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.total].every(
    (value) => !(typeof value === "number" && value > 0),
  );
}

function deriveTranscriptUsageSnapshot(
  usage: NonNullable<ReturnType<typeof normalizeUsage>>,
  trailingMessages: AgentMessage[],
): SessionTranscriptUsageSnapshot | undefined {
  const promptTokens = deriveContextPromptTokens({ lastCallUsage: usage });
  const outputTokens = asPositiveFiniteNumber(
    usage.contextUsage?.state === "available"
      ? usage.contextUsage.totalTokens - usage.contextUsage.promptTokens
      : usage.output,
  );
  if (!(typeof promptTokens === "number") && !(typeof outputTokens === "number")) {
    return undefined;
  }
  return {
    promptTokens,
    outputTokens,
    trailingMessages,
  };
}

function readTranscriptAccountingSnapshot(
  events: Iterable<unknown>,
  options: { includeUsage: boolean },
): { usage?: SessionTranscriptUsageSnapshot } {
  let scanUsage = options.includeUsage;
  let latestUsage: ReturnType<typeof normalizeUsage>;
  const trailingMessages: AgentMessage[] = [];
  for (const event of events) {
    const record = asOptionalRecord(event);
    if (!record) {
      continue;
    }
    const messageRecord = asOptionalRecord(record.message);
    // SAFETY: Stored message payloads use the AgentMessage serialization contract.
    const message = messageRecord as AgentMessage | undefined;
    if (scanUsage) {
      const rawUsage = messageRecord?.usage ?? record.usage;
      const usageFields = asOptionalRecord(rawUsage);
      if (
        record.type === "compaction" ||
        record.type === "reset" ||
        (messageRecord?.api === "cli" && rawUsage && usageFields?.contextUsage === undefined)
      ) {
        scanUsage = false;
        trailingMessages.length = 0;
      } else {
        const usage = normalizeUsage(usageFields);
        if (usage && isUnavailableContextBarrier(usage)) {
          scanUsage = false;
          trailingMessages.length = 0;
        } else if (usage && hasNonzeroUsage(usage)) {
          latestUsage = usage;
          scanUsage = false;
        } else if (message) {
          trailingMessages.push(message);
        }
      }
    }
    if (!scanUsage) {
      break;
    }
  }
  return {
    usage: latestUsage
      ? deriveTranscriptUsageSnapshot(latestUsage, trailingMessages.toReversed())
      : undefined,
  };
}

export function selectSessionTranscriptAccountingTail<T>(
  entries: readonly T[],
  recordOf: (entry: T) => unknown,
): readonly T[] {
  const tree = scanSessionTranscriptTree(entries.map(recordOf));
  return tree.hasLeafControl
    ? selectSessionTranscriptActiveEntries({ entries, recordOf, tree })
    : entries;
}

export function readSessionTranscriptAccountingTail(
  events: Iterable<unknown>,
  options: SessionTranscriptAccountingOptions,
): SessionTranscriptAccountingSnapshot {
  const accounting = readTranscriptAccountingSnapshot(events, options);
  return options.includeUsage ? { usage: accounting.usage } : {};
}
