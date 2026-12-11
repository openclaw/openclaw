import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isTranscriptArtifactProvider } from "../../../../packages/agent-core/src/harness/session/transcript-model.js";
import { isLegacyCodexProviderId } from "../../../../src/config/legacy-codex-provider.js";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../../../../src/shared/transcript-only-openclaw-assistant.js";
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
  assistantMessageIsInterrupted,
  assistantMessageKind,
  groupEndsRunInFailure,
  isProviderVoiceTranscript,
  resolveAssistantReplyPhase,
} from "./chat-assistant-reply.ts";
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
  // Keep one activity owner as the first call gains live facts or more calls.
  // Its renderer can simplify a settled singleton without replacing the owner.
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
      if (first && (first.runId !== item.runId || first.boundaryId !== item.boundaryId)) {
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

/** Collapsed rollup of a completed turn's activity (tools, commentary, reasoning). */
export type WorkGroupRenderItem = {
  kind: "work-group";
  key: string;
  groups: MessageGroup[];
  /** Terminal reply owning this rollup’s presentation, not its nested execution identities. */
  replyRunId?: string;
  /** No visible reply owns this rollup; nested execution identities must not frame it. */
  ownerless?: true;
  durationMs: number | null;
};

export type ActivityRunRenderItem = {
  kind: "activity-run";
  key: string;
  groups: MessageGroup[];
};

type TurnRenderItem = RenderChatItem | StreamRunRenderItem;

// User input, forwarded messages and structural markers bound presentation reordering.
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
  // Only text the model labels as commentary is hideable progress. Unlabeled
  // text, such as Chat Completions text before a tool call, stays visible.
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
    // Inspection media stays with its activity. Explicit inline widgets instead
    // own a visible output surface, even when their source is a tool result.
    return group.messages.some(({ message }) =>
      normalizeMessage(message).content.some(
        (part) => part.type === "canvas" && part.preview.surface === "assistant_message",
      ),
    );
  }
  return group.visibleContent === "non-text" || (includeText && group.visibleContent === "text");
}

// Unphased providers keep the last-visible-reply policy. Explicit commentary
// cannot move the completed-work boundary past an already delivered answer.
function isFinalReplyGroup(item: TurnRenderItem): item is MessageGroup {
  return (
    item.kind === "group" &&
    !item.isStreaming &&
    assistantGroupCanOwnActiveRunStatus(item) &&
    assistantMessageKind(item.messages[0]?.message, item.visibleContent) !== "commentary"
  );
}

// The saved response, not the current picker or the (possibly OpenAI-compatible) API,
// identifies which model answered. Imported native history names only its provider.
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
  // A router can return a bare upstream ID. It confirms the requested vendor only
  // when it matches the qualified route; an unrelated bare reroute is unknown.
  return (
    requested?.provider === "openai" &&
    (!served ||
      served === requested.model ||
      served.replace(/-\d{4}-\d{2}-\d{2}$/, "") === requested.model)
  );
}

// A single Worked row can cover several runs: don't put another model's output inside it.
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

/** One timing projection for replies and work, independent of whether a turn used tools. */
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
      const recordedAt = asRecord(asRecord(message)?.["__openclaw"])?.recordTimestampMs;
      if (runId && typeof recordedAt === "number" && Number.isFinite(recordedAt)) {
        ends.set(runId, Math.max(ends.get(runId) ?? Number.NEGATIVE_INFINITY, recordedAt));
      }
    }
  }
  // Use the same persisted endpoints for newest and historical replies. Switching
  // to lifecycle runtime here changes the clock when the session moves on.
  // Missing either same-run endpoint leaves the elapsed duration unavailable.
  for (const [runId, startedAt] of starts) {
    const endedAt = ends.get(runId);
    if (endedAt !== undefined && endedAt >= startedAt) {
      durations.set(runId, endedAt - startedAt);
    }
  }
  // The live run has only a partial interval, not a completed duration.
  if (session?.lastRunId && !TERMINAL_WORK_STATUSES.has(session.status ?? "")) {
    durations.delete(session.lastRunId);
  }
  return durations;
}

/**
 * Once a turn is done, collect its activity above the preserved answers in one
 * "Worked for X" disclosure. Each partition retains source order without changing
 * the stored transcript. Live turns stay expanded; structural markers stay anchored.
 */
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
  // Channel sessions can also be opened in the Control UI, but their full
  // transcript remains the canonical presentation on message surfaces.
  // Bubble mode keeps commentary in place and lets contiguous tool activity
  // use the existing activity disclosure instead of folding narration into work.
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
    // A trailing steer names the still-working turn above it; it does not own that work.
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
    // Without a final reply, the tool rows are the turn's only visible result.
    // Keep them exposed instead of replacing the result with an opaque rollup.
    if (!terminalReply) {
      result.push(...turn);
      continue;
    }
    const finalReplyIndex = turn.lastIndexOf(terminalReply);
    // Partition the answer's output segment, including work after the last answer.
    // Never move activity across a user, forwarded input, or structural marker.
    let segmentStart = finalReplyIndex;
    let segmentEnd = segmentStart;
    while (segmentStart > 0 && isTurnOutputGroup(turn[segmentStart - 1]!)) {
      segmentStart -= 1;
    }
    // A turn that handed off keeps its work in place: while it waits, between
    // the wait ending and the resume, and once the resumed run has answered in
    // the same block. Its closing line reports the whole request instead of a
    // rollup timed for the last run.
    if (turn.some((item) => item.kind === "notice" && item.handoffBoundary)) {
      // Work the answering run recorded after its answer, such as the step
      // that sent it, still goes above that answer, where a rollup puts it, so
      // the answer stays last. Nothing moves past a handoff, which keeps a
      // handoff's own sentence above its work, and nothing moves when any of
      // it failed or ended the run: that stays where it happened.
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
    // Independent reply-less runs retain their own activity rollup, rather than
    // becoming work for an earlier answer merely because no user spoke between them.
    // Completed work may include activity after an answer only when that activity
    // belongs to a run with a visible reply, not an independent background wake.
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
      // Tool-group text is the tool's own output shown inside the card, never a
      // reply; assistant/user text is the run's visible response.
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
    // The last-visible-reply policy applies per run. A later run in the same
    // turn, such as a subagent completion the agent answered without new user
    // input, must not demote an earlier run's reply to work. A run that ended
    // in failure has no reply; the later answer recovers it.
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
    // CLI runtimes import tool rows and interim text without a run id; only the
    // persisted reply that follows them carries it. Such rows belong to that run.
    const workRunIds = new Set<string | undefined>();
    for (let index = segmentStart; index <= segmentEnd; index += 1) {
      const item = turn[index]!;
      // Only a later answer can put a failed result inside completed work.
      // Share the renderer's error classification, including structured results.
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
    // A completed rollup may span automatic resumptions. Its reply owns the
    // display only when earlier answers belong to that same run. When earlier
    // runs keep their replies, the rollup sits above the first of them; that
    // reply owns it only when all of the work belongs to its run. Work across
    // several runs stays outside any run frame.
    const firstAnswer = answers.find((answer): answer is MessageGroup => answer.kind === "group");
    const ownerReply =
      earlierRunReplies.size === 0
        ? terminalReply
        : workRunIds.size === 1 && firstAnswer && workRunIds.has(firstAnswer.runId)
          ? firstAnswer
          : undefined;
    const replyRunId =
      ownerReply &&
      !hasForwardedSource(ownerReply) &&
      !groups.some(hasForwardedSource) &&
      answers
        .slice(0, answers.indexOf(ownerReply))
        .every(
          (answer) =>
            answer.kind === "group" &&
            !hasForwardedSource(answer) &&
            answer.runId === ownerReply.runId,
        )
        ? ownerReply.runId
        : undefined;
    // Mixed-run work has no single elapsed duration.
    const durationMs = replyRunId ? (runDurations.get(replyRunId) ?? null) : null;
    result.push(...turn.slice(0, segmentStart));
    result.push({
      kind: "work-group",
      // The final reply survives older-history prepends; the first work row does not.
      key: `work:${terminalReply.key}`,
      groups,
      ...(replyRunId ? { replyRunId } : {}),
      // Above several runs' replies, work owned by none of them stays unframed
      // even when its rows share one run.
      ...(earlierRunReplies.size > 0 && !replyRunId ? { ownerless: true as const } : {}),
      durationMs,
    });
    result.push(...answers, ...turn.slice(segmentEnd + 1));
  }
  return result;
}

export type CompletedTurnRenderItem = TurnRenderItem | WorkGroupRenderItem;

// Adjacent activity is one disclosure even when automatic continuations use
// new run IDs. Visible content, not other output elsewhere in those runs,
// bounds the log. Reuse prepared visibility and cached cards in this pass.
function isActivityGroup(group: MessageGroup): boolean {
  // Manual/legacy compactions have no agent-run owner; do not assign them to
  // an earlier answer or turn merely because that work is nearby.
  if (group.compaction && !group.runId) {
    return false;
  }
  if (group.isStreaming || group.visibleContent === "non-text" || hasForwardedSource(group)) {
    return false;
  }
  // Tool-call content is normalized to the tool role. Its original assistant
  // envelope still owns narration and terminal outcomes; do not hide those.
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

/**
 * One log for two operation rows that nothing visible separates, keeping the
 * first row's identity. Undefined when either side is not an operation row.
 */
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

/** Presentation-only rollup for tool groups separated by projected turn boundaries. */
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
    const preceding = result.at(-1);
    if (
      preceding?.kind === "group" &&
      isFinalReplyGroup(preceding) &&
      preceding.messages.some(({ message }) => isOpenClawDeliveryMirrorAssistantMessage(message)) &&
      groups.every(
        (group) =>
          !group.runId &&
          group.messages.every(
            ({ message }) => asRecord(asRecord(message)?.__openclaw)?.importedFrom === "claude-cli",
          ),
      )
    ) {
      groups[0] = { ...first, detachedCommandActivity: true };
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
