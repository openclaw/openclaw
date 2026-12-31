import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ChatItem, MessageGroup, SystemEventGroup } from "../../lib/chat/chat-types.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import {
  assistantMessageCanOwnTurnActions,
  groupEndsRunInFailure,
  hasTerminalRunOutcome,
} from "./chat-assistant-reply.ts";
import { persistedMessageEntryId } from "./chat-thread-item-identity.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";
import {
  chatItemStartsDisplayTurn,
  chatItemStartsUserTurn,
  hasForwardedSource,
  assistantGroupIsIndependentBoundary,
  type ProjectedContinuationSource,
} from "./chat-turn-boundary.ts";
import {
  joinActivityRuns,
  type ActivityRunRenderItem,
  type CompletedTurnRenderItem,
  type StreamRunRenderItem,
  type WorkGroupRenderItem,
} from "./chat-turn-presentation.ts";

type AgentRunFramePart =
  | MessageGroup
  | WorkGroupRenderItem
  | ActivityRunRenderItem
  | StreamRunRenderItem;

type FrameWake = { source: ProjectedContinuationSource; timestamp: number };

export type AgentRunFrameRenderItem = {
  kind: "agent-run-frame";
  key: string;
  runId: string;
  boundaryId: string;
  outcome:
    | { kind: "active" }
    | { kind: "completed"; actionOwner: MessageGroup["messages"][number] | null }
    | { kind: "interrupted" }
    | { kind: "failed" };
  parts: AgentRunFramePart[];
  wakes?: ReadonlyMap<AgentRunFramePart, FrameWake>;
  fragment?: {
    source: AgentRunFrameRenderItem;
    first: boolean;
    last: boolean;
    firstAssistant: MessageGroup | undefined;
    representative: MessageGroup | undefined;
    firstBubbleKey: string | null;
    gap: "none" | "block" | "activity" | "opening" | null;
    work: WorkGroupRenderItem | undefined;
  };
  detachedGroups?: MessageGroup[];
};

type AgentRunFrameInput = CompletedTurnRenderItem | ActivityRunRenderItem;

export function chatItemGroups(
  item: AgentRunFrameInput | AgentRunFrameRenderItem | SystemEventGroup | ChatItem,
): MessageGroup[] {
  if (item.kind === "agent-run-frame") {
    return item.parts.flatMap(chatItemGroups);
  }
  if (item.kind === "group") {
    return [item];
  }
  if (item.kind === "work-group" || item.kind === "activity-run") {
    return item.groups;
  }
  return [];
}

function itemRunId(item: AgentRunFramePart): string | undefined {
  if (item.kind === "work-group") {
    if (item.replyRunId) {
      return item.replyRunId;
    }
    if (item.ownerless || item.groups.some(hasForwardedSource)) {
      return undefined;
    }
  }
  if (item.kind === "stream-run") {
    return item.runId;
  }
  const groups = chatItemGroups(item);
  const runId = groups[0]?.runId;
  return runId && groups.every((group) => group.runId === runId) ? runId : undefined;
}

function itemIsActive(item: AgentRunFramePart): boolean {
  if (item.kind === "stream-run") {
    return item.parts.some(
      (part) => part.kind === "reading-indicator" || (part.kind === "stream" && part.isStreaming),
    );
  }
  return chatItemGroups(item).some((group) => group.isStreaming);
}

function groupBoundaryId(group: MessageGroup): string | undefined {
  const firstMessage = group.messages[0]?.message;
  const identity = readSessionMessageIdentity(firstMessage);
  const runId = identity?.runId;
  if (runId) {
    return `send:${runId}`;
  }
  return identity?.id ? `entry:${identity.id}` : undefined;
}

function frameKey(runId: string, boundaryId: string, segmentId: string | undefined): string {
  return `agent-run:${JSON.stringify(segmentId ? [runId, boundaryId, segmentId] : [runId, boundaryId])}`;
}

function completedFrameActionOwner(
  parts: AgentRunFramePart[],
): MessageGroup["messages"][number] | null {
  const messages = parts
    .flatMap(chatItemGroups)
    .flatMap((group) => (group.role === "assistant" ? group.messages : []));
  const explicit = messages.findLast(({ message }) =>
    assistantMessageCanOwnTurnActions(message, true),
  );
  if (explicit) {
    return explicit;
  }
  const lastPart = parts.at(-1);
  if (lastPart?.kind !== "group" || lastPart.role !== "assistant") {
    return null;
  }
  const last = lastPart.messages.at(-1);
  return last && assistantMessageCanOwnTurnActions(last.message) ? last : null;
}

export function agentRunFrameActiveStatusParts(
  frame: AgentRunFrameRenderItem,
): StreamRunRenderItem["parts"] | undefined {
  if (frame.outcome.kind !== "active") {
    return undefined;
  }
  const parts = frame.parts.flatMap((part) => (part.kind === "stream-run" ? part.parts : []));
  return parts.length > 0 &&
    frame.parts.every(
      (part) =>
        part.kind === "stream-run" &&
        part.parts.every((streamPart) => streamPart.kind === "reading-indicator"),
    )
    ? parts
    : undefined;
}

function repliesToEarlierMessage(
  item: AgentRunFrameInput,
  turnMessageId: string | undefined,
): boolean {
  return chatItemGroups(item).some((group) =>
    group.messages.some(({ message }) => {
      const target = normalizeMessage(message).replyTarget;
      return target?.kind === "id" && target.id !== turnMessageId;
    }),
  );
}

export function coalesceAgentRunFrames(
  items: AgentRunFrameInput[],
  opts: {
    searchActive?: boolean;
    showToolCalls?: boolean;
    messages?: readonly unknown[];
    activeRunId?: string | null;
    activeRunIds?: readonly string[];
    session?: Pick<GatewaySessionRow, "lastRunId" | "abortedLastRun">;
  } = {},
): Array<AgentRunFrameInput | AgentRunFrameRenderItem> {
  if (opts.searchActive) {
    return items;
  }
  const result: Array<AgentRunFrameInput | AgentRunFrameRenderItem> = [];
  const terminalRuns = new Set<string>();
  const activeRunIds = new Set(opts.activeRunIds);
  for (const message of opts.messages ?? []) {
    const id = transcriptRunId(message);
    const record = asRecord(message);
    if (id && record?.role === "assistant") {
      const terminal = hasTerminalRunOutcome(message, id);
      if (terminal) {
        activeRunIds.delete(id);
        terminalRuns.add(id);
      }
    }
  }
  let boundaryId: string | undefined;
  let presentationBoundaryKey: string | undefined;
  const emittedFrameKeys = new Set<string>();
  let segmentId: string | undefined;
  let runId: string | undefined;
  let parts: AgentRunFramePart[] = [];
  let detached: MessageGroup[] = [];
  let opened: { runId: string; boundaryId: string | undefined } | undefined;
  let resuming = false;
  let afterHandoff = false;
  let wake: FrameWake | undefined;
  let turnMessageId: string | undefined;
  let wakes = new Map<AgentRunFramePart, FrameWake>();
  const addPart = (item: AgentRunFramePart) => {
    const last = parts.at(-1);
    const joined =
      afterHandoff && last && (!wake || (wake.source === "exec" && opts.showToolCalls !== false))
        ? joinActivityRuns(last, item)
        : undefined;
    const opening = joined ? last && wakes.get(last) : wake;
    afterHandoff = false;
    wake = undefined;
    if (joined) {
      parts[parts.length - 1] = joined;
    } else {
      parts.push(item);
    }
    if (opening) {
      wakes.set(joined ?? item, opening);
    }
  };
  const flush = (failed = false) => {
    const frameRunId = opened?.runId ?? runId;
    const openedBoundaryId = opened ? opened.boundaryId : boundaryId;
    const handedOff = opened !== undefined;
    opened = undefined;
    resuming = false;
    afterHandoff = false;
    wake = undefined;
    if (!runId || !frameRunId || parts.length === 0) {
      return;
    }
    const active =
      runId === opts.activeRunId || activeRunIds.has(runId) || parts.some(itemIsActive);
    const interrupted =
      !active &&
      !handedOff &&
      !terminalRuns.has(runId) &&
      frameRunId !== opts.activeRunId &&
      opts.session?.abortedLastRun === true &&
      opts.session.lastRunId === runId;
    const actionOwner = active || failed ? null : completedFrameActionOwner(parts);
    const frameBoundaryId = openedBoundaryId ?? `send:${frameRunId}`;
    const frameSegmentId =
      segmentId ??
      parts
        .flatMap((part) => (part.kind === "stream-run" ? part.parts : []))
        .find((part) => part.kind === "stream" && part.key.includes(":after:"))?.key;
    const semanticKey = frameKey(frameRunId, frameBoundaryId, frameSegmentId);
    const key = emittedFrameKeys.has(semanticKey)
      ? frameKey(
          frameRunId,
          frameBoundaryId,
          JSON.stringify([presentationBoundaryKey, parts[0]!.key]),
        )
      : semanticKey;
    emittedFrameKeys.add(semanticKey);
    const detachedGroups = detached.filter((group) => group.runId === runId);
    result.push({
      kind: "agent-run-frame",
      key,
      runId,
      boundaryId: frameBoundaryId,
      outcome: failed
        ? { kind: "failed" }
        : active
          ? { kind: "active" }
          : interrupted
            ? { kind: "interrupted" }
            : { kind: "completed", actionOwner },
      parts,
      ...(wakes.size > 0 ? { wakes } : {}),
      ...(detachedGroups.length > 0 ? { detachedGroups } : {}),
    });
    parts = [];
    wakes = new Map();
    runId = undefined;
  };
  for (const item of items) {
    if (
      item.kind === "notice" &&
      item.handoffBoundary &&
      !item.startsTurn &&
      runId &&
      parts.length > 0
    ) {
      opened ??= { runId, boundaryId };
      resuming = true;
      afterHandoff = true;
      if (item.continuationSource) {
        wake = { source: item.continuationSource, timestamp: item.timestamp };
      }
      continue;
    }
    if (
      item.kind !== "group" &&
      item.kind !== "work-group" &&
      item.kind !== "activity-run" &&
      item.kind !== "stream-run"
    ) {
      flush();
      result.push(item);
      boundaryId = item.kind === "notice" && item.startsTurn ? item.boundaryId : undefined;
      segmentId = boundaryId ? undefined : item.key;
      continue;
    }
    const boundaryGroup = chatItemGroups(item)[0];
    if (boundaryGroup && chatItemStartsDisplayTurn(boundaryGroup)) {
      flush();
      detached = [];
      presentationBoundaryKey = boundaryGroup.key;
      segmentId = undefined;
      const nextBoundaryId = groupBoundaryId(boundaryGroup);
      if (boundaryGroup.role === "user") {
        turnMessageId = persistedMessageEntryId(boundaryGroup.messages[0]?.message) ?? undefined;
      }
      if (
        boundaryGroup.role === "user" ||
        hasForwardedSource(boundaryGroup) ||
        assistantGroupIsIndependentBoundary(boundaryGroup) ||
        !nextBoundaryId
      ) {
        result.push(item);
        boundaryId = nextBoundaryId;
        continue;
      }
      boundaryId = nextBoundaryId;
    }
    const candidateRunId = itemRunId(item);
    if (
      resuming &&
      !candidateRunId &&
      (item.kind === "stream-run" || (item.kind === "group" && item.role === "assistant"))
    ) {
      addPart(item);
      continue;
    }
    if (
      resuming &&
      candidateRunId &&
      candidateRunId !== runId &&
      repliesToEarlierMessage(item, turnMessageId)
    ) {
      flush();
      afterHandoff = false;
    }
    if (resuming && candidateRunId && candidateRunId !== runId) {
      boundaryId = undefined;
      runId = candidateRunId;
      resuming = false;
    }
    if (runId && candidateRunId && runId !== candidateRunId) {
      flush();
      boundaryId = undefined;
      segmentId = undefined;
    }
    if (!candidateRunId) {
      flush();
      result.push(item);
      if (item.kind === "work-group" && item.ownerless) {
        detached.push(...item.groups);
      }
      if (item.kind === "activity-run") {
        const lastBoundary = item.groups.findLast(chatItemStartsUserTurn);
        if (lastBoundary) {
          boundaryId = groupBoundaryId(lastBoundary);
          presentationBoundaryKey = lastBoundary.key;
          segmentId = undefined;
        } else if (item.groups.some((group) => group.runId === undefined)) {
          boundaryId = undefined;
          segmentId = item.key;
        }
      } else {
        boundaryId = undefined;
        segmentId = item.key;
      }
      continue;
    }
    const failed =
      !(item.kind === "work-group" && item.replyRunId) &&
      chatItemGroups(item).some(groupEndsRunInFailure);
    runId = candidateRunId;
    addPart(item);
    if (failed) {
      flush(true);
      boundaryId = undefined;
      segmentId = item.key;
    } else if (item.kind === "group" && item.recipientSession) {
      flush();
    }
  }
  flush();
  return result;
}
