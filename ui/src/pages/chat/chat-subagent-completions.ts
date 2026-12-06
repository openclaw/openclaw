import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  unwrapToolCallForDisplay,
  unwrapToolResultTextForDisplay,
} from "../../../../src/agents/tool-display-call.js";
import { groupToolCalls } from "../../../../src/chat/tool-call-grouping.js";
import { isToolResultContentType } from "../../../../src/chat/tool-content.js";
import {
  isSubagentCompletionMessage,
  messageSubagentCompletions,
  readSubagentCompletions,
  readCollectedSubagentCompletions,
  subagentCompletionMessage,
  type SubagentCompletion,
} from "../../../../src/shared/subagent-completion.js";
import type { ChatItem, ToolCard } from "../../lib/chat/chat-types.ts";
import { getMessageDerivations } from "../../lib/chat/message-derivations.ts";
import {
  extractToolCardsCached,
  resolveToolCardOutcome,
  withProjectedStopName,
} from "../../lib/chat/tool-cards.ts";
import { readSubagentCancellation } from "./chat-spawned-subagent.ts";
import {
  insertChatItemsByTimestamp,
  rawMessageTimestamp,
  isPendingSendMessage,
  resolveToolBlockId,
  type ChatProjection,
} from "./chat-thread-items.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";
import {
  chatItemStartsUserTurn,
  projectedContinuationBoundary,
  readProjectedContinuation,
  type ProjectedContinuationSource,
} from "./chat-turn-boundary.ts";
import { projectActivityOperations } from "./components/chat-activity-operations.ts";

function rebuildProjectedCompletion(source: unknown, completions: readonly SubagentCompletion[]) {
  const receipt = subagentCompletionMessage(source, completions);
  const continuation = readProjectedContinuation(source);
  return continuation
    ? {
        ...receipt,
        __openclaw: { ...receipt["__openclaw"], continuation: { source: continuation } },
      }
    : receipt;
}

/** Fold a repeated outcome into the confirmed stop operation in the same display turn. */
export function omitRepeatedSubagentStops(items: ChatItem[]): ChatItem[] {
  if (
    !items.some(
      (item) =>
        item.kind === "message" &&
        messageSubagentCompletions(item.message).some(({ outcome }) => outcome === "killed"),
    )
  ) {
    return items;
  }

  // Resolve transport wrappers and hidden operations the same way the activity rows do.
  const sources = new Map<ToolCard, number>();
  const prepared = new Map<ToolCard, NonNullable<ToolCard["activity"]>>();
  const suppressed = new Set<ToolCard>();
  for (const [index, item] of items.entries()) {
    const message = item.kind === "message" ? asOptionalRecord(item.message) : undefined;
    if (!message || asOptionalRecord(message["__openclaw"])?.catalogSource === true) {
      continue;
    }
    for (const card of extractToolCardsCached(message)) {
      sources.set(card, index);
      if (card.activity) {
        prepared.set(card, card.activity);
      } else if (Array.isArray(message.activity)) {
        suppressed.add(card);
      }
    }
  }
  const { groups } = projectActivityOperations(
    groupToolCalls([...sources.keys()]),
    prepared,
    suppressed,
  );
  const stops = new Map<string, { index: number; callId: string }>();
  for (const { card } of groups) {
    const stop = readSubagentCancellation(card);
    if (
      stop?.stopped &&
      stop.sessionKey &&
      stop.runId &&
      card.runId &&
      card.callId &&
      (!card.live || card.completed) &&
      resolveToolCardOutcome(card, false) === "succeeded"
    ) {
      const key = JSON.stringify([card.runId, stop.sessionKey, stop.runId]);
      if (!stops.has(key)) {
        stops.set(key, { index: sources.get(card)!, callId: card.callId });
      }
    }
  }
  if (!stops.size) {
    return items;
  }

  const projected: Array<ChatItem | undefined> = [...items];
  for (const [index, item] of items.entries()) {
    // A wake also places the resumed run in the transcript.
    if (item.kind !== "message" || readProjectedContinuation(item.message)) {
      continue;
    }
    const parentRun = transcriptRunId(item.message);
    const completions = messageSubagentCompletions(item.message);
    const remaining = completions.filter(({ outcome, sessionKey, runId, label }) => {
      const stop =
        outcome === "killed" && stops.get(JSON.stringify([parentRun, sessionKey, runId]));
      if (!stop || stop.index >= index) {
        return true;
      }
      const source = projected[stop.index];
      const message = source?.kind === "message" ? asOptionalRecord(source.message) : undefined;
      if (label && source?.kind === "message" && message) {
        projected[stop.index] = {
          ...source,
          message: withProjectedStopName(message, stop.callId, label),
        };
      }
      return false;
    });
    if (remaining.length !== completions.length) {
      projected[index] = remaining.length
        ? { ...item, message: rebuildProjectedCompletion(item.message, remaining) }
        : undefined;
    }
  }
  return projected.filter((item) => item !== undefined);
}

function insertCollectedSubagentCompletions(
  items: ChatItem[],
  hidden?: Set<string>,
  matchesSearch?: (message: unknown) => boolean,
) {
  const inserts: ChatProjection[] = [];
  for (const [index, item] of items.entries()) {
    if (item.kind !== "message") {
      continue;
    }
    const raw = asOptionalRecord(item.message);
    if (asOptionalRecord(raw?.["__openclaw"])?.catalogSource === true) {
      continue;
    }
    if (raw?.["__openclawToolStreamLive"] && raw["__openclawToolStreamResultReceived"] !== true) {
      continue;
    }
    if (!raw) {
      continue;
    }
    const derivations = getMessageDerivations(raw);
    const completedItems = (derivations.completedSubagentItems ??= (() => {
      const completed: Array<{ key: string; message: unknown }> = [];
      const blocks = Array.isArray(raw.content)
        ? raw.content.map(asOptionalRecord).filter((block) => isToolResultContentType(block?.type))
        : [];
      for (const card of extractToolCardsCached(item.message)) {
        if (unwrapToolCallForDisplay(card).name !== "agents_wait") {
          continue;
        }
        const matches = blocks.filter(
          (block) =>
            block &&
            (card.callId
              ? resolveToolBlockId(block, raw) === card.callId
              : block.name === card.name),
        );
        if (blocks.length && matches.length !== 1) {
          continue;
        }
        const retained = readSubagentCompletions(
          matches[0]?.subagentCompletions ?? raw.subagentCompletions,
        );
        const completions = retained.length
          ? retained
          : readCollectedSubagentCompletions({
              details: card.details,
              content: [
                { type: "text", text: unwrapToolResultTextForDisplay(card.outputText ?? "") },
              ],
            });
        if (!completions.length) {
          continue;
        }
        const timestamp = matches[0]?.timestamp ?? raw.timestamp;
        if (typeof timestamp !== "number") {
          continue;
        }
        const key = "subagent-finished:" + item.key + ":" + (card.callId ?? card.id);
        const message = subagentCompletionMessage(item.message, completions, {
          timestamp,
          derived: true,
        });
        message["__openclaw"] = { ...message["__openclaw"], id: key };
        completed.push({ key, message });
      }
      return completed;
    })());
    if (!completedItems.length) {
      continue;
    }
    for (const completed of completedItems) {
      if (hidden?.has(item.key) && !matchesSearch?.(completed.message)) {
        hidden.add(completed.key);
      }
      let afterKey = item.key;
      let beforeKey: string | undefined;
      const completedAt = rawMessageTimestamp(completed.message)!;
      for (const next of items.slice(index + 1)) {
        if (!chatItemStartsUserTurn(next)) {
          continue;
        }
        if (next.kind === "message" && isPendingSendMessage(next.message)) {
          beforeKey = next.key;
          break;
        }
        const timestamp =
          next.kind === "message"
            ? rawMessageTimestamp(next.message)
            : next.kind === "notice"
              ? next.timestamp
              : null;
        if (timestamp !== null && timestamp <= completedAt) {
          afterKey = next.key;
        } else {
          beforeKey = next.key;
          break;
        }
      }
      inserts.push({
        item: { kind: "message", ...completed },
        bounds: { afterKey, ...(beforeKey ? { beforeKey } : {}) },
      });
    }
  }
  insertChatItemsByTimestamp(items, inserts);
}

/** Read the result before call/result coalescing moves it to the invocation's start. */
export function projectSubagentCompletions(
  items: ChatItem[],
  showToolCalls: boolean,
  hidden?: Set<string>,
  matchesSearch?: (message: unknown) => boolean,
  soleActiveRunId?: string,
): ChatItem[] {
  if (showToolCalls) {
    insertCollectedSubagentCompletions(items, hidden, matchesSearch);
  }
  const seen = new Set<string>();
  const projected: ChatItem[] = [];
  let continuation:
    | {
        runId: string;
        source: ProjectedContinuationSource;
        key: string;
        timestamp: number;
        live?: true;
      }
    | undefined;
  for (let item of items) {
    if (item.kind !== "message") {
      if (continuation && chatItemStartsUserTurn(item)) {
        continuation = undefined;
      } else if (continuation && (item.kind === "stream" || item.kind === "reading-indicator")) {
        // Before the first output, only a matching active run can identify an anonymous indicator.
        const runId = item.runId ?? soleActiveRunId;
        if (runId === continuation.runId) {
          if (!continuation.live) {
            projected.push(projectedContinuationBoundary(continuation.key, continuation.timestamp));
            continuation.live = true;
          }
          if (!item.runId) {
            item = { ...item, runId };
          }
        } else if (runId) {
          continuation = undefined;
        }
      }
      projected.push(item);
      continue;
    }
    const completions = isSubagentCompletionMessage(item.message)
      ? showToolCalls
        ? readSubagentCompletions(item.message.subagentCompletions)
        : []
      : undefined;
    if (completions?.length === 0) {
      // A hidden receipt still marks where the parent resumes its turn.
      const source = readProjectedContinuation(item.message);
      const runId = source && transcriptRunId(item.message);
      if (runId && source) {
        continuation = {
          runId,
          source,
          key: item.key,
          timestamp: rawMessageTimestamp(item.message) ?? 0,
        };
      }
      continue;
    }
    if (continuation) {
      const runId = transcriptRunId(item.message);
      const boundary = chatItemStartsUserTurn(item);
      if (runId === continuation.runId && !boundary && !readProjectedContinuation(item.message)) {
        const message = asOptionalRecord(item.message);
        item = {
          ...item,
          message: {
            ...message,
            __openclaw: {
              ...asOptionalRecord(message?.["__openclaw"]),
              continuation: { source: continuation.source },
            },
          },
        };
      }
      if (runId || boundary) {
        continuation = undefined;
      }
    }
    if (!completions) {
      projected.push(item);
      continue;
    }
    const fresh = completions.filter((completion) => {
      const key = JSON.stringify([completion.sessionKey, completion.runId]);
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
    if (!fresh.length) {
      continue;
    }
    const previous = projected.at(-1);
    const earlier =
      previous?.kind === "message" ? messageSubagentCompletions(previous.message) : [];
    if (
      previous?.kind === "message" &&
      earlier.length &&
      hidden?.has(previous.key) === hidden?.has(item.key) &&
      transcriptRunId(previous.message) === transcriptRunId(item.message)
    ) {
      const owner = asOptionalRecord(previous.message)!;
      const derivations = getMessageDerivations(owner);
      const cached = derivations.completedSubagentGroup;
      const sources = [previous.message, item.message];
      const completionsKey = JSON.stringify(
        fresh.map(({ runId, sessionKey }) => [runId, sessionKey]),
      );
      const message =
        cached &&
        cached.completionsKey === completionsKey &&
        cached.sources.every((candidate, index) => candidate === sources[index])
          ? cached.message
          : rebuildProjectedCompletion(previous.message, [
              // An agent that settles again is named once, with its latest outcome.
              ...earlier.map(
                (entry) => fresh.find((next) => next.sessionKey === entry.sessionKey) ?? entry,
              ),
              ...fresh.filter(
                (next) => !earlier.some((entry) => entry.sessionKey === next.sessionKey),
              ),
            ]);
      derivations.completedSubagentGroup = { sources, completionsKey, message };
      projected[projected.length - 1] = { ...previous, message };
    } else {
      projected.push(
        fresh.length === completions.length
          ? item
          : {
              ...item,
              message: rebuildProjectedCompletion(item.message, fresh),
            },
      );
    }
  }
  return projected;
}
