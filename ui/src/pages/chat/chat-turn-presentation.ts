import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isTranscriptArtifactProvider } from "../../../../packages/agent-core/src/harness/session/transcript-model.js";
import { isLegacyCodexProviderId } from "../../../../src/config/legacy-codex-provider.js";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ChatItem, MessageGroup } from "../../lib/chat/chat-types.ts";
import { userTurnRunId } from "../../lib/chat/history-message-identity.ts";
import {
  normalizeMessage,
  normalizeRoleForGrouping,
  resolveMessageRole,
} from "../../lib/chat/message-normalizer.ts";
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
import { isHandoffBoundaryItem, readHandoffDisplay } from "./chat-sessions-yield.ts";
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
  boundaryId?: string;
  replyToSender?: MessageGroup["replyToSender"];
  replyToMessage?: MessageGroup["replyToMessage"];
  replyPreviousMessageId?: string;
  parts: Array<Extract<ChatItem, { kind: "stream" | "reading-indicator" }>>;
};
export function coalesceStreamRuns(
  items: RenderChatItem[],
  standaloneStatusRunId?: string,
): Array<RenderChatItem | StreamRunRenderItem> {
  const result: Array<RenderChatItem | StreamRunRenderItem> = [];
  let run: StreamRunRenderItem["parts"] = [];
  const flush = () => {
    const [first] = run;
    if (first) {
      const { runId, boundaryId } = first;
      result.push({
        kind: "stream-run",
        key: `stream-run:${first.key}`,
        parts: run,
        replyToSender: run.find((part) => part.kind === "stream")?.replyToSender,
        replyToMessage: run.find((part) => part.kind === "stream")?.replyToMessage,
        replyPreviousMessageId: run.find((part) => part.kind === "stream")?.replyPreviousMessageId,
        ...(runId ? { runId } : {}),
        ...(boundaryId ? { boundaryId } : {}),
      });
      run = [];
    }
  };
  for (const item of items) {
    if (item.kind === "stream" || item.kind === "reading-indicator") {
      const first = run[0];
      // A short live preamble can turn into saved progress on the next frame.
      // Keep the Talk indicator in its own row through both presentations.
      const standalone =
        standaloneStatusRunId !== undefined &&
        item.runId === standaloneStatusRunId &&
        item.kind === "reading-indicator";
      if (
        first &&
        (standalone || first.runId !== item.runId || first.boundaryId !== item.boundaryId)
      ) {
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
    item.messages.some(({ message }) => isProviderVoiceTranscript(message))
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

function isFinalReplyGroup(item: TurnRenderItem): item is MessageGroup {
  return (
    item.kind === "group" &&
    !item.isStreaming &&
    assistantGroupCanOwnActiveRunStatus(item) &&
    assistantMessageKind(item.messages[0]?.message, item.visibleContent) !== "commentary"
  );
}

function isRecordedOpenAIModel(record: Record<string, unknown>): boolean {
  const model = normalizeLowercaseStringOrEmpty(record.model);
  const provider = normalizeLowercaseStringOrEmpty(record.provider);
  if (!provider || !model) {
    return false;
  }
  const served = normalizeLowercaseStringOrEmpty(record.responseModel);
  const direct = provider === "openai" || isLegacyCodexProviderId(provider);
  const upstream = (id: string) =>
    parseProviderModelRef(
      !direct && id.startsWith(`${provider}/`) ? id.slice(provider.length + 1) : id,
    );
  const requested = upstream(model);
  const actual = upstream(served);
  if (actual) {
    return actual.provider === "openai";
  }
  if (direct) {
    return !requested || requested.provider === "openai";
  }
  return (
    requested?.provider === "openai" &&
    (!served ||
      served === requested.model ||
      served.replace(/-\d{4}-\d{2}-\d{2}$/, "") === requested.model)
  );
}

function isOpenAIWorkSegment(turn: TurnRenderItem[], start: number, end: number): boolean {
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
      if (!isRecordedOpenAIModel(record)) {
        return false;
      }
      foundAuthor = true;
    }
  }
  return foundAuthor;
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
  },
): Array<TurnRenderItem | WorkGroupRenderItem> {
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
    const terminalReply = turn.findLast(isFinalReplyGroup);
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
        !terminalReply.messages.some(
          ({ message }) =>
            assistantMessageCanOwnTurnActions(message, true) &&
            isRecordedOpenAIModel(asRecord(message) ?? {}),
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
            !groupEndsRunInFailure(item),
        );
      result.push(
        ...(answerLast ? [...turn.slice(0, finalReplyIndex), ...trailing, terminalReply] : turn),
      );
      continue;
    }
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
      if (item.isStreaming || groupHasVisibleReplyContent(item, includeText)) {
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
    if (!isOpenAIWorkSegment(turn, segmentStart, segmentEnd)) {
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
        if (groupEndsRunInFailure(item)) {
          answeredRuns.add(item.runId);
        } else if (isFinalReplyGroup(item)) {
          answeredRuns.add(item.runId);
          earlierRunReplies.add(item);
        }
      }
    }
    const groups: MessageGroup[] = [];
    const answers: TurnRenderItem[] = [];
    const workRunIds = new Set<string | undefined>();
    for (let index = segmentStart; index <= segmentEnd; index += 1) {
      const item = turn[index]!;
      if (
        index !== finalReplyIndex &&
        isCollapsibleWorkGroup(item) &&
        !earlierRunReplies.has(item) &&
        (index < finalReplyIndex || (!groupHasFailedResult(item) && !groupEndsRunInFailure(item)))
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
    if (groups.length === 0) {
      result.push(...turn);
      continue;
    }
    const firstAnswer = answers.find((answer): answer is MessageGroup => answer.kind === "group");
    const ownerReply =
      earlierRunReplies.size === 0
        ? terminalReply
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
