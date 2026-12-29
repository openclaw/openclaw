import { extractBalancedJsonPrefix } from "@openclaw/normalization-core";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { readNodePermissionRequest } from "../../../../packages/gateway-protocol/src/node-permissions.js";
import { readMcpConnectAction } from "../../../../src/agents/mcp-connect-action.js";
import { stripOpenClawMcpToolPrefix } from "../../../../src/agents/tool-display-call.js";
import {
  isToolCallContentType,
  isToolResultContentType,
} from "../../../../src/chat/tool-content.js";
import { composeTranscriptDisplay } from "../../../../src/chat/transcript-display-position.js";
import type { ChatItem, ToolCard } from "../../lib/chat/chat-types.ts";
import {
  isStandaloneToolMessageForDisplay,
  normalizeRoleForGrouping,
  resolveMessageRole,
} from "../../lib/chat/message-normalizer.ts";
import { readPreparedActivity } from "../../lib/chat/tool-call-grouping.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import {
  buildMessageItems,
  hasRenderableNormalizedMessage,
  rawMessageTimestamp,
  resolveToolBlockId,
} from "./chat-thread-items.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";
import { coalesceToolActivityMessages } from "./chat-tool-activity-coalesce.ts";
import {
  chatItemStartsUserTurn,
  projectedContinuationBoundary,
  readProjectedContinuation,
} from "./chat-turn-boundary.ts";
import type { ChatRunContinuation } from "./tool-stream-contract.ts";

function readYieldReceipt(card: ToolCard): Record<string, unknown> | null {
  const details = asRecord(card.details);
  if (details && Object.hasOwn(details, "status")) {
    return details;
  }
  const receipt = extractBalancedJsonPrefix((card.outputText ?? "").trimStart(), {
    openers: ["{"],
  });
  return receipt?.startIndex === 0 ? (safeParseJsonRecord(receipt.json) ?? null) : null;
}

function handoffToolName(name: unknown): unknown {
  return typeof name === "string" ? stripOpenClawMcpToolPrefix(name) : name;
}

function isSessionsYieldTool(name: unknown): boolean {
  return handoffToolName(name) === "sessions_yield";
}

function isConfirmedYield(card: ToolCard): boolean {
  return (
    isSessionsYieldTool(card.name) &&
    Object.hasOwn(card, "args") &&
    card.completed === true &&
    card.isError !== true &&
    readYieldReceipt(card)?.status === "yielded"
  );
}

function isPublicHandoffTool(name: unknown): boolean {
  const tool = handoffToolName(name);
  return (
    tool === "github_publish" ||
    tool === "image_generate" ||
    tool === "video_generate" ||
    tool === "music_generate"
  );
}

function isConfirmedPublicHandoff(card: ToolCard): boolean {
  if (
    !isPublicHandoffTool(card.name) ||
    !Object.hasOwn(card, "args") ||
    card.completed !== true ||
    card.isError === true
  ) {
    return false;
  }
  const receipt = readYieldReceipt(card);
  return (
    receipt?.status === "started" &&
    receipt.async === true &&
    (handoffToolName(card.name) === "github_publish"
      ? receipt.yielded === true
      : typeof receipt.taskId === "string" && receipt.taskId.length > 0)
  );
}

export function hasHandoffToolCall(message: unknown): boolean {
  return extractToolCardsCached(message).some(
    (card) => isSessionsYieldTool(card.name) || isPublicHandoffTool(card.name),
  );
}

export function isHandoffBoundaryItem(item: { kind: string; handoffBoundary?: boolean }): boolean {
  return item.kind === "notice" && item.handoffBoundary === true;
}

export type HandoffDisplay = { yieldedAt: number; resumedAt?: number };

export function readHandoffDisplay(message: unknown): HandoffDisplay | undefined {
  const handoff = asRecord(asRecord(message)?.openclawHandoff);
  return typeof handoff?.yieldedAt === "number"
    ? {
        yieldedAt: handoff.yieldedAt,
        ...(typeof handoff.resumedAt === "number" ? { resumedAt: handoff.resumedAt } : {}),
      }
    : undefined;
}

const spokenAcknowledgments = new WeakMap<
  ToolCard,
  { text: string; handoff: HandoffDisplay; message: Record<string, unknown> }
>();

function spokenAcknowledgment(
  card: ToolCard,
  text: string,
  handoff: HandoffDisplay,
  runId: string | undefined,
) {
  const cached = spokenAcknowledgments.get(card);
  if (
    cached?.text === text &&
    cached.handoff.yieldedAt === handoff.yieldedAt &&
    cached.handoff.resumedAt === handoff.resumedAt
  ) {
    return cached.message;
  }
  const message = {
    role: "assistant",
    content: [{ type: "text", text }],
    timestamp: handoff.yieldedAt,
    ...(runId ? { runId } : {}),
    openclawHandoff: handoff,
  };
  spokenAcknowledgments.set(card, { text, handoff, message });
  return message;
}

type PendingSessionsYield = {
  timestamp: number | null;
  runId?: string;
};

type WorkingStatusItem = Extract<ChatItem, { kind: "reading-indicator" }>;

function isTurnStatus(item: ChatItem): item is WorkingStatusItem {
  return item.kind === "reading-indicator";
}

function scanSessionsYieldItems(
  items: ChatItem[],
  showToolCalls: boolean,
): { items: ChatItem[]; pending: PendingSessionsYield | null } {
  const projected: ChatItem[][] = [];
  let pending: PendingSessionsYield | null = null;
  let laterActivity = false;
  let laterActivityAt: number | undefined;
  const laterRuns = new Set<string>();
  let working: { slot: ChatItem[]; item: WorkingStatusItem; askedAt?: number } | undefined;
  let insideWorkingTurn = false;
  const turnRuns = new Set<string>();
  const handoffRunIds: string[] = [];
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    const message = item.kind === "message" ? asRecord(item.message) : null;
    const cards = message ? extractToolCardsCached(message) : [];
    const yieldCards = cards.filter((card) => isSessionsYieldTool(card.name));
    const yields = yieldCards.filter(isConfirmedYield);
    const lastYield = yields.at(-1);
    const boundary: ChatItem[] = [];
    const handoff = lastYield ?? cards.findLast(isConfirmedPublicHandoff);
    if (handoff) {
      boundary.push({
        kind: "notice",
        key: `yield:${item.key}:${handoff.id}`,
        handoffBoundary: true,
        text: "",
        timestamp: (message && rawMessageTimestamp(message)) ?? 0,
      });
    }
    if (lastYield) {
      const timestamp = message ? rawMessageTimestamp(message) : null;
      const resumed =
        laterActivity ||
        [...laterRuns].some(
          (runId) => lastYield.runId !== undefined && runId !== lastYield.runId,
        ) ||
        (insideWorkingTurn &&
          working !== undefined &&
          !working.item.waitingOn &&
          !working.item.runId);
      const handoffRunId = lastYield.runId ?? transcriptRunId(message);
      if (
        insideWorkingTurn &&
        handoffRunId &&
        (handoffRunId !== working?.item.runId || working?.item.waitingOn === "subagents") &&
        !handoffRunIds.includes(handoffRunId)
      ) {
        handoffRunIds.unshift(handoffRunId);
      }
      const facts = readYieldReceipt(lastYield);
      const acknowledgment =
        typeof facts?.acknowledgment === "string" ? facts.acknowledgment.trim() : "";
      if (acknowledgment) {
        const resumedAt = resumed
          ? (laterActivityAt ?? (insideWorkingTurn ? working?.item.startedAt : undefined))
          : undefined;
        boundary.unshift({
          kind: "message",
          key: `yield-ack:${item.key}:${lastYield.id}`,
          message: spokenAcknowledgment(
            lastYield,
            acknowledgment,
            {
              yieldedAt: timestamp ?? 0,
              ...(resumedAt !== undefined ? { resumedAt } : {}),
            },
            handoffRunId,
          ),
        });
      }
      if (!resumed) {
        pending = {
          timestamp: timestamp !== null && timestamp > 0 ? timestamp : null,
          ...(lastYield.runId ? { runId: lastYield.runId } : {}),
        };
      }
      laterActivity = true;
    }
    let remaining: ChatItem[] = [item];
    const hiddenPublicCards = showToolCalls
      ? []
      : cards.filter(
          (card) =>
            isPublicHandoffTool(card.name) &&
            !readNodePermissionRequest(asRecord(card.details)?.permissionMissing),
        );
    const filterTools = yieldCards.length > 0 || hiddenPublicCards.length > 0;
    if (
      message &&
      filterTools &&
      !showToolCalls &&
      isStandaloneToolMessageForDisplay(message) &&
      (yieldCards.length > 0 || hiddenPublicCards.length === cards.length)
    ) {
      remaining = [];
    } else if (message && filterTools && Array.isArray(message.content)) {
      const yieldIds = new Set(yieldCards.map((card) => card.callId));
      const ids = new Set(yields.map((card) => card.callId));
      const hiddenPublicIds = new Set(hiddenPublicCards.map((card) => card.callId));
      const content = message.content.filter((block: unknown) => {
        const raw = asRecord(block);
        if (!raw || (!isToolCallContentType(raw.type) && !isToolResultContentType(raw.type))) {
          return true;
        }
        const id = resolveToolBlockId(raw, message);
        if (!showToolCalls) {
          return (
            yieldCards.length === 0 &&
            (id ? !hiddenPublicIds.has(id) : !isPublicHandoffTool(raw.name))
          );
        }
        if (
          isToolCallContentType(raw.type) &&
          (id ? yieldIds.has(id) : isSessionsYieldTool(raw.name))
        ) {
          return false;
        }
        return id ? !ids.has(id) : !(yields.length > 0 && isSessionsYieldTool(raw.name));
      });
      remaining = content.length
        ? [
            {
              ...item,
              kind: "message",
              message: {
                ...message,
                content,
                activity: readPreparedActivity(message).filter((activity) =>
                  showToolCalls
                    ? !yieldIds.has(activity.toolCallId ?? activity.itemId)
                    : yieldCards.length === 0 &&
                      !hiddenPublicIds.has(activity.toolCallId ?? activity.itemId),
                ),
              },
            },
          ]
        : [];
    }
    const slot = [...remaining, ...boundary];
    projected.push(slot);
    if (isTurnStatus(item)) {
      working = { slot, item };
      insideWorkingTurn = true;
    } else if (insideWorkingTurn && chatItemStartsUserTurn(item)) {
      const askedAt = message ? rawMessageTimestamp(message) : null;
      if (working && askedAt !== null && askedAt > 0) {
        working.askedAt = askedAt;
      }
      insideWorkingTurn = false;
    }
    const runId = message
      ? transcriptRunId(message)
      : item.kind === "stream" || item.kind === "reading-indicator"
        ? item.runId
        : undefined;
    if (runId) {
      laterRuns.add(runId);
      if (insideWorkingTurn) {
        turnRuns.add(runId);
      }
    }
    if (
      chatItemStartsUserTurn(item) ||
      item.kind === "stream" ||
      (message !== null &&
        normalizeRoleForGrouping(resolveMessageRole(message)) === "assistant" &&
        hasRenderableNormalizedMessage(message))
    ) {
      laterActivity = true;
      laterActivityAt = chatItemStartsUserTurn(item)
        ? undefined
        : ((message
            ? rawMessageTimestamp(message)
            : item.kind === "stream"
              ? item.startedAt
              : null) ?? laterActivityAt);
    }
  }
  const status = working;
  if (
    status?.askedAt !== undefined &&
    handoffRunIds.length > 0 &&
    [...turnRuns].every((runId) => runId === status.item.runId || handoffRunIds.includes(runId))
  ) {
    status.slot[status.slot.indexOf(status.item)] = {
      ...status.item,
      startedAt: Math.min(status.item.startedAt, status.askedAt),
      request: {
        askedAt: status.askedAt,
        runIds: handoffRunIds.filter((runId) => runId !== status.item.runId),
      },
    };
  }
  return { items: projected.toReversed().flat(), pending };
}

export function toolCardNeedsUserAction(card: ToolCard): boolean {
  return Boolean(
    readNodePermissionRequest(asRecord(card.details)?.permissionMissing) ||
    readMcpConnectAction(card),
  );
}

function keepsRowWithToolsHidden(item: ChatItem): boolean {
  if (item.kind !== "message") {
    return true;
  }
  const cards = extractToolCardsCached(item.message);
  const message = asRecord(item.message);
  const hasContent =
    (message?.role === "assistant" || message?.role === "user") &&
    (typeof message.content === "string"
      ? Boolean(message.content.trim())
      : Array.isArray(message.content) &&
        message.content.some((block) => {
          const type = asRecord(block)?.type;
          return !isToolCallContentType(type) && !isToolResultContentType(type);
        }));
  return (
    cards.length === 0 ||
    hasContent ||
    hasHandoffToolCall(item.message) ||
    readProjectedContinuation(item.message) !== undefined ||
    cards.some(toolCardNeedsUserAction)
  );
}

type LiveWake = { liveContinuation?: ChatRunContinuation | null; soleActiveRunId?: string };

function projectContinuations(items: ChatItem[], live: LiveWake = {}): ChatItem[] {
  let continued: string | undefined | null = null;
  let wake = live.liveContinuation;
  const wakeRunId = wake?.runId === live.soleActiveRunId ? wake?.runId : undefined;
  let answered = false;
  const opensLiveWake = (item: ChatItem) => {
    const starts = chatItemStartsUserTurn(item);
    const runId =
      item.kind === "message"
        ? transcriptRunId(item.message)
        : item.kind === "stream" || item.kind === "reading-indicator"
          ? item.runId
          : undefined;
    const reached = !starts && runId !== undefined && runId === wake?.runId;
    const opens =
      reached &&
      answered &&
      !(item.kind === "message" && readProjectedContinuation(item.message) !== undefined);
    if (reached) {
      wake = null;
    }
    answered = starts ? false : answered || item.kind === "message";
    return opens;
  };
  return items.flatMap<ChatItem>((source) => {
    const item =
      wakeRunId && (source.kind === "stream" || source.kind === "reading-indicator")
        ? { ...source, runId: source.runId ?? wakeRunId }
        : source;
    if (opensLiveWake(item)) {
      return [projectedContinuationBoundary(item.key, 0), item];
    }
    if (item.kind !== "message") {
      return [item];
    }
    const runId = transcriptRunId(item.message);
    const marked = readProjectedContinuation(item.message) !== undefined;
    const opens = marked && continued !== runId;
    continued = marked ? runId : null;
    return opens
      ? [projectedContinuationBoundary(item.key, rawMessageTimestamp(item.message) ?? 0), item]
      : [item];
  });
}

export function projectSessionsYieldItems(
  items: ChatItem[],
  showToolCalls = true,
  complete?: readonly ChatItem[],
  live?: LiveWake,
): ChatItem[] {
  const shown = showToolCalls ? items : items.filter(keepsRowWithToolsHidden);
  const projected = scanSessionsYieldItems(projectContinuations(shown, live), showToolCalls).items;
  const status = complete?.find(isTurnStatus);
  const completeKeys = complete && new Set(complete.map((item) => item.key));
  const visible = completeKeys
    ? projected.filter(
        (item) => !item.key.startsWith("yield-status:") || completeKeys.has(item.key),
      )
    : projected;
  return status
    ? visible.map((item) => (isTurnStatus(item) && item.key === status.key ? status : item))
    : visible;
}

const pendingYieldByHistory = new WeakMap<readonly unknown[], PendingSessionsYield | null>();

export function pendingSessionsYield(messages: readonly unknown[]): PendingSessionsYield | null {
  if (pendingYieldByHistory.has(messages)) {
    return pendingYieldByHistory.get(messages) ?? null;
  }
  const { pending } = scanSessionsYieldItems(
    coalesceToolActivityMessages(buildMessageItems(composeTranscriptDisplay([...messages]))),
    true,
  );
  pendingYieldByHistory.set(messages, pending);
  return pending;
}
