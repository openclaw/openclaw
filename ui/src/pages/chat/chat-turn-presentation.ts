import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isTranscriptArtifactProvider } from "../../../../packages/agent-core/src/harness/session/transcript-model.js";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ChatItem, MessageGroup } from "../../lib/chat/chat-types.ts";
import { userTurnRunId } from "../../lib/chat/history-message-identity.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import {
  normalizeMessage,
  normalizeRoleForGrouping,
  resolveMessageRole,
} from "../../lib/chat/message-normalizer.ts";
import { resolveMessageVisibleContent } from "../../lib/chat/message-visibility.ts";
import { hasVisiblePreparedActivity } from "../../lib/chat/tool-call-grouping.ts";
import { extractToolCardsCached, isToolCardError } from "../../lib/chat/tool-cards.ts";
import {
  assistantGroupCanOwnActiveRunStatus,
  assistantMessageCanOwnTurnActions,
  assistantMessageIsInterrupted,
  assistantMessageKind,
  groupEndsRunInFailure,
  isProviderVoiceTranscript,
  resolveAssistantReplyPhase,
} from "./chat-assistant-reply.ts";
import { assistantOutcomeIsCapped, splitReasoningContent } from "./chat-message-recovery.ts";
import {
  isHandoffBoundaryItem,
  readHandoffDisplay,
  toolCardNeedsUserAction,
} from "./chat-sessions-yield.ts";
import { isKeyedAssistantStreamFallbackMessage } from "./chat-thread-run-identity.ts";
import {
  assistantGroupIsIndependentBoundary,
  chatItemStartsUserTurn,
  hasForwardedSource,
} from "./chat-turn-boundary.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";

const TERMINAL_WORK_STATUSES = new Set(["done", "failed", "timeout", "killed"]);

export function isActivityMessageGroup(group: MessageGroup, bubbleMode = false): boolean {
  if (normalizeRoleForGrouping(group.role) !== "tool") {
    return false;
  }
  if (
    bubbleMode &&
    group.messages.some(
      (item) => item.hasVisibleContent && resolveMessageRole(item.message) === "assistant",
    )
  ) {
    return false;
  }
  const cards = group.messages.flatMap((item) => extractToolCardsCached(item.message));
  return (
    Boolean(group.compaction) ||
    bubbleMode ||
    group.messages.length > 1 ||
    cards.length > 0 ||
    group.messages.some(({ message }) => hasVisiblePreparedActivity(message))
  );
}

type RenderChatItem = ChatItem | MessageGroup;
export type StreamRunRenderItem = {
  kind: "stream-run";
  key: string;
  runId?: string;
  replyToSender?: MessageGroup["replyToSender"];
  replyToMessage?: MessageGroup["replyToMessage"];
  replyPreviousMessageId?: string;
  parts: Array<Extract<ChatItem, { kind: "stream" | "reading-indicator" }>>;
};
export function coalesceStreamRuns(
  items: RenderChatItem[],
): Array<RenderChatItem | StreamRunRenderItem> {
  const result: Array<RenderChatItem | StreamRunRenderItem> = [];
  let run: StreamRunRenderItem["parts"] = [];
  const flush = () => {
    const [first] = run;
    if (first) {
      const { runId } = first;
      result.push({
        kind: "stream-run",
        key: `stream-run:${first.key}`,
        parts: run,
        replyToSender: run.find((part) => part.kind === "stream")?.replyToSender,
        replyToMessage: run.find((part) => part.kind === "stream")?.replyToMessage,
        replyPreviousMessageId: run.find((part) => part.kind === "stream")?.replyPreviousMessageId,
        ...(runId ? { runId } : {}),
      });
      run = [];
    }
  };
  for (const item of items) {
    if (item.kind === "stream" || item.kind === "reading-indicator") {
      const first = run[0];
      if (first && first.runId !== item.runId) {
        flush();
      }
      run.push(item);
      continue;
    }
    flush();
    result.push(item);
  }
  flush();
  return result;
}

export type WorkGroupRenderItem = {
  kind: "work-group";
  key: string;
  groups: MessageGroup[];
  replyRunId?: string;
  ownerless?: true;
  durationMs: number | null;
};

export type ActivityRunRenderItem = {
  kind: "activity-run";
  key: string;
  groups: MessageGroup[];
};

type TurnRenderItem = RenderChatItem | StreamRunRenderItem;

function isTurnOutputGroup(item: TurnRenderItem): item is MessageGroup {
  return (
    item.kind === "group" &&
    (item.role === "assistant" || item.role === "tool") &&
    !(item.compaction && !item.runId) &&
    !assistantGroupIsIndependentBoundary(item)
  );
}

function isCollapsibleWorkGroup(item: TurnRenderItem): item is MessageGroup {
  if (
    item.kind !== "group" ||
    (item.compaction && !item.runId) ||
    item.isStreaming ||
    groupHasVisibleReplyContent(item, false) ||
    item.messages.some(
      ({ message }) =>
        isProviderVoiceTranscript(message) ||
        messageSubagentCompletions(message).length > 0 ||
        extractToolCardsCached(message).some(toolCardNeedsUserAction),
    )
  ) {
    return false;
  }
  const role = item.role.toLowerCase();
  return (
    role === "tool" ||
    (role === "assistant" &&
      !assistantGroupIsIndependentBoundary(item) &&
      assistantMessageKind(item.messages[0]?.message, item.visibleContent) !== "final_answer" &&
      (item.visibleContent !== "text" ||
        item.messages.every(({ message }) => resolveAssistantReplyPhase(message) === "commentary")))
  );
}

function groupHasFailedResult(group: MessageGroup): boolean {
  return group.messages.some(({ message }) =>
    extractToolCardsCached(message).some(isToolCardError),
  );
}

function groupHasVisibleReplyContent(group: MessageGroup, includeText: boolean): boolean {
  if (group.role.toLowerCase() === "tool") {
    return group.messages.some(({ message }) =>
      normalizeMessage(message).content.some(
        (part) => part.type === "canvas" && part.preview.surface === "assistant_message",
      ),
    );
  }
  return group.visibleContent === "non-text" || (includeText && group.visibleContent === "text");
}

type ReplyClassification = {
  outcome: unknown;
  visibleContent: MessageGroup["visibleContent"];
};

function classifyReplyMessage(
  message: unknown,
  groupVisibleContent: MessageGroup["visibleContent"],
  outcomeOf: (message: unknown) => unknown,
): ReplyClassification {
  const outcome = outcomeOf(message);
  return {
    outcome,
    visibleContent: assistantOutcomeIsCapped(message)
      ? resolveMessageVisibleContent(outcome, normalizeMessage(outcome))
      : groupVisibleContent,
  };
}

function groupIsCappedWithoutVisibleAnswer(
  item: MessageGroup,
  outcomeOf: (message: unknown) => unknown,
): boolean {
  return (
    item.messages.length > 0 &&
    item.messages.every(
      ({ message }) =>
        assistantOutcomeIsCapped(message) &&
        classifyReplyMessage(message, item.visibleContent, outcomeOf).visibleContent === "none",
    )
  );
}

function isFinalReplyGroup(
  item: TurnRenderItem,
  outcomeOf: (message: unknown) => unknown,
): item is MessageGroup {
  if (
    item.kind !== "group" ||
    item.isStreaming ||
    !assistantGroupCanOwnActiveRunStatus(item) ||
    groupIsCappedWithoutVisibleAnswer(item, outcomeOf)
  ) {
    return false;
  }
  const first = classifyReplyMessage(item.messages[0]?.message, item.visibleContent, outcomeOf);
  return (
    assistantMessageKind(first.outcome, first.visibleContent) !== "commentary" &&
    !groupEndsRunInFailure(item, outcomeOf)
  );
}

function isReplyBoundaryGroup(
  item: MessageGroup,
  outcomeOf: (message: unknown) => unknown,
): boolean {
  return (
    assistantGroupCanOwnActiveRunStatus(item) &&
    item.messages.some(({ message }) => {
      const { outcome, visibleContent } = classifyReplyMessage(
        message,
        item.visibleContent,
        outcomeOf,
      );
      return (
        Boolean(extractTextCached(outcome)?.trim() || visibleContent === "non-text") &&
        assistantMessageKind(outcome, visibleContent) !== "commentary"
      );
    })
  );
}

function failedAttemptGroups(
  turn: TurnRenderItem[],
  outcomeOf: (message: unknown) => unknown,
): ReadonlySet<MessageGroup> {
  const groups = turn.filter((item): item is MessageGroup => item.kind === "group");
  const boundaryFailed = (group: MessageGroup) =>
    groupEndsRunInFailure(group, outcomeOf) || groupIsCappedWithoutVisibleAnswer(group, outcomeOf)
      ? true
      : isReplyBoundaryGroup(group, outcomeOf)
        ? false
        : undefined;
  const failed = new Set<MessageGroup>();
  const unresolved = new Set<MessageGroup>();
  const later = new Map<string | undefined, boolean>();
  let followingRunId: string | undefined;
  const firstBoundary = new Map<string, number>();
  groups.forEach((group, index) => {
    if (group.runId !== undefined && !firstBoundary.has(group.runId)) {
      if (boundaryFailed(group) !== undefined) {
        firstBoundary.set(group.runId, index);
      }
    }
  });
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index]!;
    const ownOutcome = boundaryFailed(group);
    if (ownOutcome !== undefined) {
      later.set(group.runId, ownOutcome);
    }
    if (ownOutcome !== undefined || group.runId !== undefined) {
      followingRunId = group.runId;
    }
    const settledEarlier =
      group.runId !== undefined && (firstBoundary.get(group.runId) ?? index) < index;
    const outcome =
      ownOutcome ??
      later.get(group.runId ?? followingRunId) ??
      (settledEarlier ? undefined : later.get(undefined));
    if (outcome === undefined) {
      unresolved.add(group);
    } else if (outcome) {
      failed.add(group);
    }
  }
  const earlier = new Map<string | undefined, boolean>();
  let previous: boolean | undefined;
  for (const group of groups) {
    const ownOutcome = boundaryFailed(group);
    if (ownOutcome !== undefined) {
      earlier.set(group.runId, ownOutcome);
      previous = ownOutcome;
    } else if (
      unresolved.has(group) &&
      (group.runId === undefined ? previous : (earlier.get(group.runId) ?? earlier.get(undefined)))
    ) {
      failed.add(group);
    }
  }
  return failed;
}

function hasWorkAuthor(turn: TurnRenderItem[], start: number, end: number): boolean {
  let foundAuthor = false;
  for (let index = start; index <= end; index++) {
    const item = turn[index]!;
    if (item.kind !== "group") {
      continue;
    }
    for (const { message } of item.messages) {
      const record = asRecord(message);
      if (
        record?.role !== "assistant" ||
        isTranscriptArtifactProvider(record.provider) ||
        isKeyedAssistantStreamFallbackMessage(record) ||
        readHandoffDisplay(record) ||
        messageSubagentCompletions(record).length > 0
      ) {
        continue;
      }
      foundAuthor = true;
    }
  }
  return foundAuthor;
}

function splitMixedWorkGroup(
  group: MessageGroup,
  recoveredMessage?: (message: unknown) => unknown,
): { reasoning: MessageGroup; visible: MessageGroup } | null {
  const item: TurnRenderItem = group;
  if (
    group.role.toLowerCase() !== "assistant" ||
    assistantGroupIsIndependentBoundary(group) ||
    isCollapsibleWorkGroup(item) ||
    group.messages.some(({ message }) => isProviderVoiceTranscript(message))
  ) {
    return null;
  }
  const reasoningMessages: MessageGroup["messages"] = [];
  const visibleMessages: MessageGroup["messages"] = [];
  for (const source of group.messages) {
    const parts = splitReasoningContent(source.message, recoveredMessage?.(source.message));
    if (!parts) {
      visibleMessages.push(source);
      continue;
    }
    reasoningMessages.push({
      ...source,
      key: `${source.key}:reasoning`,
      message: parts.reasoning,
      hasVisibleContent: true,
    });
    if (parts.visible) {
      visibleMessages.push({ ...source, message: parts.visible });
    }
  }
  if (reasoningMessages.length === 0 || visibleMessages.length === 0) {
    return null;
  }
  return {
    reasoning: {
      ...group,
      key: `${group.key}:reasoning`,
      messages: reasoningMessages,
      visibleContent: "none",
    },
    visible: { ...group, messages: visibleMessages },
  };
}

function turnUserMessages(turn: TurnRenderItem[]): unknown[] {
  const boundary = turn[0];
  if (!boundary || boundary.kind === "stream-run") {
    return [];
  }
  if (boundary.kind === "group") {
    return boundary.role.toLowerCase() === "user"
      ? boundary.messages.map(({ message }) => message)
      : [];
  }
  return boundary.kind === "message" && chatItemStartsUserTurn(boundary) ? [boundary.message] : [];
}

type RunTimingOptions = {
  sessionKey: string;
  session?: Pick<GatewaySessionRow, "key" | "lastRunId" | "status" | "runtimeMs">;
};

function recordedOutputTime(message: unknown) {
  const time = asRecord(asRecord(message)?.["__openclaw"])?.recordTimestampMs;
  return typeof time === "number" && Number.isFinite(time) ? time : undefined;
}

export function resolveTurnRunDurations(
  items: readonly TurnRenderItem[],
  opts: RunTimingOptions,
): ReadonlyMap<string, number> {
  const durations = new Map<string, number>();
  const session = opts.session;
  if (session && session.key !== opts.sessionKey) {
    return durations;
  }
  const starts = new Map<string, number>();
  const ends = new Map<string, number>();
  for (const item of items) {
    if (item.kind === "group" && hasForwardedSource(item)) {
      continue;
    }
    const messages =
      item.kind === "group"
        ? item.messages.map(({ message }) => message)
        : item.kind === "message"
          ? [item.message]
          : [];
    for (const message of messages) {
      const promptRunId = userTurnRunId(message);
      const timestamp = asRecord(message)?.timestamp;
      if (promptRunId) {
        if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp >= 0) {
          starts.set(promptRunId, starts.get(promptRunId) ?? timestamp);
        }
        continue;
      }
      const runId = item.kind === "group" && item.role !== "user" ? item.runId : undefined;
      const recordedAt = recordedOutputTime(message);
      if (runId && recordedAt !== undefined) {
        ends.set(runId, Math.max(ends.get(runId) ?? Number.NEGATIVE_INFINITY, recordedAt));
      }
    }
  }
  for (const [runId, startedAt] of starts) {
    const endedAt = ends.get(runId);
    if (endedAt !== undefined && endedAt >= startedAt) {
      durations.set(runId, endedAt - startedAt);
    }
  }
  if (session?.lastRunId && !TERMINAL_WORK_STATUSES.has(session.status ?? "")) {
    durations.delete(session.lastRunId);
  }
  return durations;
}

export function collapseCompletedTurnWork(
  items: TurnRenderItem[],
  opts: {
    sessionKey: string;
    runWorking: boolean;
    bubbleMode?: boolean;
    searchActive?: boolean;
    session?: Pick<GatewaySessionRow, "key" | "lastRunId" | "status" | "runtimeMs">;
    runDurations?: ReadonlyMap<string, number>;
    showReasoning?: boolean;
    drawsGroup?: (group: MessageGroup) => boolean;
    recoveredMessage?: (message: unknown) => unknown;
  },
): Array<TurnRenderItem | WorkGroupRenderItem> {
  const outcomeOf = (message: unknown) =>
    assistantOutcomeIsCapped(message)
      ? (opts.recoveredMessage?.(message) ?? { ...asRecord(message), stopReason: "error" })
      : message;
  const [scope, agentId, kind, sessionId, ...extraParts] = normalizeLowercaseStringOrEmpty(
    opts.sessionKey,
  ).split(":");
  const isDashboardSession =
    scope === "agent" &&
    Boolean(agentId) &&
    kind === "dashboard" &&
    Boolean(sessionId) &&
    extraParts.length === 0;
  if (!isDashboardSession || opts.searchActive || opts.bubbleMode) {
    return items;
  }
  const runDurations = opts.runDurations ?? resolveTurnRunDurations(items, opts);
  const turns: TurnRenderItem[][] = [];
  let currentTurn: TurnRenderItem[] = [];
  for (const item of items) {
    if (item.kind !== "stream-run" && chatItemStartsUserTurn(item) && currentTurn.length > 0) {
      turns.push(currentTurn);
      currentTurn = [];
    }
    currentTurn.push(item);
  }
  if (currentTurn.length > 0) {
    turns.push(currentTurn);
  }

  const steerTarget = opts.runWorking
    ? turnUserMessages(turns.at(-1) ?? [])
        .map(persistedSteerTargetRunId)
        .findLast((runId) => runId !== null)
    : undefined;
  const targetTurnIndex = steerTarget
    ? turns.findIndex((turn) =>
        turnUserMessages(turn).some((message) => userTurnRunId(message) === steerTarget),
      )
    : -1;
  const liveTurnIndex = opts.runWorking
    ? targetTurnIndex >= 0
      ? targetTurnIndex
      : turns.length - 1
    : -1;

  const result: Array<TurnRenderItem | WorkGroupRenderItem> = [];
  const showReasoning = opts.showReasoning !== false;
  const drawsGroup = opts.drawsGroup ?? (() => true);
  for (const [turnIndex, turn] of turns.entries()) {
    const isLive =
      turnIndex === liveTurnIndex ||
      turn.some(
        (item) => item.kind === "stream-run" || (item.kind === "group" && item.isStreaming),
      );
    if (isLive) {
      result.push(...turn);
      continue;
    }
    const terminalReply = turn.findLast((item): item is MessageGroup =>
      isFinalReplyGroup(item, outcomeOf),
    );
    if (!terminalReply) {
      result.push(...turn);
      continue;
    }
    const finalReplyIndex = turn.lastIndexOf(terminalReply);
    let segmentStart = finalReplyIndex;
    let segmentEnd = segmentStart;
    const lastHandoff = turn.findLastIndex(isHandoffBoundaryItem);
    while (segmentStart > 0) {
      const previous = turn[segmentStart - 1]!;
      if (
        !isTurnOutputGroup(previous) &&
        !(previous.kind === "notice" && previous.handoffBoundary && !previous.startsTurn)
      ) {
        break;
      }
      segmentStart -= 1;
    }
    if (
      lastHandoff >= 0 &&
      (lastHandoff >= finalReplyIndex ||
        !terminalReply.messages.some(({ message }) =>
          assistantMessageCanOwnTurnActions(outcomeOf(message), true),
        ))
    ) {
      const trailing = turn.slice(finalReplyIndex + 1);
      const answerLast =
        terminalReply.runId !== undefined &&
        trailing.length > 0 &&
        trailing.every(
          (item) =>
            isCollapsibleWorkGroup(item) &&
            item.runId === terminalReply.runId &&
            !groupHasFailedResult(item) &&
            !groupEndsRunInFailure(item, outcomeOf),
        );
      result.push(
        ...(answerLast ? [...turn.slice(0, finalReplyIndex), ...trailing, terminalReply] : turn),
      );
      continue;
    }
    const failedGroups = failedAttemptGroups(turn, outcomeOf);
    const replyRunIds = new Set<string>();
    for (const item of turn) {
      if (item.kind === "stream-run") {
        if (item.runId) {
          replyRunIds.add(item.runId);
        }
        continue;
      }
      if (item.kind !== "group" || item.runId === undefined) {
        continue;
      }
      const includeText = item.role.toLowerCase() !== "tool";
      if (
        !failedGroups.has(item) &&
        (item.isStreaming || groupHasVisibleReplyContent(item, includeText))
      ) {
        replyRunIds.add(item.runId);
      }
    }
    while (segmentEnd + 1 < turn.length) {
      const next = turn[segmentEnd + 1]!;
      if (!isTurnOutputGroup(next) || (next.runId && !replyRunIds.has(next.runId))) {
        break;
      }
      segmentEnd += 1;
    }
    if (!hasWorkAuthor(turn, segmentStart, segmentEnd)) {
      result.push(...turn);
      continue;
    }
    const earlierRunReplies = new Set<MessageGroup>();
    if (terminalReply.runId !== undefined) {
      const answeredRuns = new Set([terminalReply.runId]);
      for (let index = finalReplyIndex - 1; index >= segmentStart; index -= 1) {
        const item = turn[index]!;
        if (item.kind !== "group" || !item.runId || answeredRuns.has(item.runId)) {
          continue;
        }
        if (groupEndsRunInFailure(item, outcomeOf)) {
          answeredRuns.add(item.runId);
        } else if (isFinalReplyGroup(item, outcomeOf)) {
          answeredRuns.add(item.runId);
          earlierRunReplies.add(item);
        }
      }
    }
    const groups: MessageGroup[] = [];
    const answers: TurnRenderItem[] = [];
    const workRunIds = new Set<string | undefined>();
    let splitTerminalReply: MessageGroup | undefined;
    for (let index = segmentStart; index <= segmentEnd; index += 1) {
      const item = turn[index]!;
      const group = item.kind === "group" ? item : undefined;
      const split =
        showReasoning && group ? splitMixedWorkGroup(group, opts.recoveredMessage) : null;
      const workAllowed =
        group !== undefined &&
        !failedGroups.has(group) &&
        (index < finalReplyIndex ||
          (!groupHasFailedResult(group) && !groupEndsRunInFailure(group, outcomeOf)));
      if (split && workAllowed && isCollapsibleWorkGroup(split.reasoning)) {
        groups.push(split.reasoning);
        if (earlierRunReplies.size > 0) {
          let runId = split.reasoning.runId;
          for (let next = index + 1; runId === undefined && next <= segmentEnd; next += 1) {
            const later = turn[next]!;
            runId = later.kind === "group" ? later.runId : undefined;
          }
          workRunIds.add(runId);
        }
        if (index === finalReplyIndex) {
          splitTerminalReply = split.visible;
        }
        answers.push(split.visible);
        continue;
      }
      if (
        index !== finalReplyIndex &&
        isCollapsibleWorkGroup(item) &&
        !earlierRunReplies.has(item) &&
        !(group && failedGroups.has(group)) &&
        (index < finalReplyIndex ||
          (!groupHasFailedResult(item) && !groupEndsRunInFailure(item, outcomeOf)))
      ) {
        groups.push(item);
        if (earlierRunReplies.size > 0) {
          let runId = item.runId;
          for (let next = index + 1; runId === undefined && next <= segmentEnd; next += 1) {
            const later = turn[next]!;
            runId = later.kind === "group" ? later.runId : undefined;
          }
          workRunIds.add(runId);
        }
      } else {
        answers.push(item);
      }
    }
    if (!groups.some(drawsGroup)) {
      result.push(...turn);
      continue;
    }
    const firstAnswer = answers.find((answer): answer is MessageGroup => answer.kind === "group");
    const ownerReply =
      earlierRunReplies.size === 0
        ? (splitTerminalReply ?? terminalReply)
        : workRunIds.size === 1 && firstAnswer && workRunIds.has(firstAnswer.runId)
          ? firstAnswer
          : undefined;
    const firstOutput = turn[segmentStart]!;
    const resumed = lastHandoff >= segmentStart;
    const owner = resumed && isTurnOutputGroup(firstOutput) ? firstOutput : ownerReply;
    const replyRunId =
      owner &&
      !hasForwardedSource(owner) &&
      !groups.some(hasForwardedSource) &&
      (owner === firstOutput ||
        answers
          .slice(0, answers.indexOf(owner))
          .every(
            (answer) =>
              answer.kind === "group" &&
              !hasForwardedSource(answer) &&
              answer.runId === owner.runId,
          ))
        ? owner.runId
        : undefined;
    let durationMs = replyRunId ? (runDurations.get(replyRunId) ?? null) : null;
    if (resumed && replyRunId && replyRunId !== terminalReply.runId) {
      const prompt = turnUserMessages(turn).find(
        (message) => userTurnRunId(message) === replyRunId,
      );
      const start = asRecord(prompt)?.timestamp;
      const end = recordedOutputTime(terminalReply.messages.at(-1)?.message);
      durationMs =
        typeof start === "number" && start >= 0 && end !== undefined && end >= start
          ? end - start
          : null;
    }
    result.push(...turn.slice(0, segmentStart));
    result.push({
      kind: "work-group",
      key: `work:${terminalReply.key}`,
      groups,
      ...(replyRunId ? { replyRunId } : {}),
      ...(earlierRunReplies.size > 0 && !replyRunId ? { ownerless: true as const } : {}),
      durationMs,
    });
    result.push(...answers, ...turn.slice(segmentEnd + 1));
  }
  return result;
}

export type CompletedTurnRenderItem = TurnRenderItem | WorkGroupRenderItem;

function isActivityGroup(group: MessageGroup): boolean {
  if (group.compaction && !group.runId) {
    return false;
  }
  if (group.isStreaming || group.visibleContent === "non-text" || hasForwardedSource(group)) {
    return false;
  }
  if (
    group.messages.some(({ message, hasVisibleContent }) => {
      const record = asRecord(message);
      return (
        record?.role === "assistant" &&
        (hasVisibleContent ||
          resolveAssistantReplyPhase(message) === "final_answer" ||
          assistantMessageIsInterrupted(message) ||
          record.stopReason === "error")
      );
    })
  ) {
    return false;
  }
  const role = group.role.toLowerCase();
  return (
    role === "tool" ||
    (role === "assistant" &&
      group.visibleContent === "none" &&
      group.messages.some(({ message }) => extractToolCardsCached(message).length > 0))
  );
}

function activityRun(groups: MessageGroup[]): ActivityRunRenderItem {
  return { kind: "activity-run", key: `activity:${groups[0]!.key}`, groups };
}

export function joinActivityRuns(
  first: CompletedTurnRenderItem | ActivityRunRenderItem,
  next: CompletedTurnRenderItem | ActivityRunRenderItem,
): ActivityRunRenderItem | undefined {
  const groupsOf = (item: CompletedTurnRenderItem | ActivityRunRenderItem) =>
    item.kind === "activity-run"
      ? item.groups
      : item.kind === "group" && isActivityGroup(item)
        ? [item]
        : undefined;
  const before = groupsOf(first);
  const after = groupsOf(next);
  return before && after && !after[0]?.startsActivityGroup
    ? activityRun([...before, ...after])
    : undefined;
}

export function coalesceActivityRuns(
  items: CompletedTurnRenderItem[],
  opts: { searchActive?: boolean } = {},
): Array<CompletedTurnRenderItem | ActivityRunRenderItem> {
  if (opts.searchActive) {
    return items;
  }
  const result: Array<CompletedTurnRenderItem | ActivityRunRenderItem> = [];
  let groups: MessageGroup[] = [];
  const flush = () => {
    const [first] = groups;
    if (!first) {
      return;
    }
    result.push(activityRun(groups));
    groups = [];
  };
  for (const item of items) {
    if (item.kind === "group" && isActivityGroup(item)) {
      if (item.startsActivityGroup) {
        flush();
      }
      groups.push(item);
      continue;
    }
    flush();
    result.push(item);
  }
  flush();
  return result;
}
