import { readMcpConnectAction } from "../../../../../src/agents/mcp-connect-action.js";
import { fnv1aUtf16 } from "../../../../../src/shared/fnv1a.js";
import { readModelFallbackNotice } from "../../../../../src/shared/model-fallback-notice.js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type { MessageGroup } from "../../../lib/chat/chat-types.ts";
import { nativeHistoryMessageIdentity } from "../../../lib/chat/history-message-identity.ts";
import { getMessageDerivations } from "../../../lib/chat/message-derivations.ts";
import { normalizeMessage } from "../../../lib/chat/message-normalizer.ts";
import { extractToolCardsCached } from "../../../lib/chat/tool-cards.ts";
import {
  agentRunFrameActiveStatusParts,
  chatItemGroups,
  coalesceAgentRunFrames,
  type AgentRunFrameRenderItem,
} from "../chat-agent-run-grouping.ts";
import {
  assistantGroupCanOwnActiveRunStatus,
  explicitlyAbortedRunId,
} from "../chat-assistant-reply.ts";
import { isHandoffBoundaryItem } from "../chat-sessions-yield.ts";
import type { SystemEventRenderItem } from "../chat-system-event-grouping.ts";
import { coalesceSystemEvents } from "../chat-system-event-grouping.ts";
import type { TranscriptPart } from "../chat-thread-incremental.ts";
import { persistedMessageEntryId, rawMessageTimestamp } from "../chat-thread-items.ts";
import {
  type buildCachedChatItems,
  findLiveStreamIndex,
  getExpansionStateVersion,
  getExplicitToolExpansion,
  getChatItemsGeneration,
  getTranscriptParts,
  setExpansionState,
} from "../chat-thread.ts";
import { isInterSessionMessage, isSessionActivityGroup } from "../chat-turn-boundary.ts";
import {
  coalesceActivityRuns,
  coalesceStreamRuns,
  collapseCompletedTurnWork,
  isActivityMessageGroup,
  resolveTurnRunDurations,
} from "../chat-turn-presentation.ts";
import { readLiveTerminalRevision } from "../terminal-message-identity.ts";
import { collectRenderableActivityGroup } from "./chat-activity-projection.ts";
import { prepareChatStreamRender } from "./chat-message-markdown-view.tsx";
import { resolveMessageGroupSenderLabel } from "./chat-message-sender.ts";
import type { StreamGroupPart } from "./chat-message-stream-view.tsx";
import {
  isVisibleChatStream,
  projectChatPositions,
  type ChatPositionIndex,
} from "./chat-position-projection.ts";
import type { LoadedReplySource } from "./chat-reply-preview.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import { createTranscriptMemo } from "./chat-transcript-memo.ts";
import { CHAT_TRANSCRIPT_ESTIMATED_ROW_PX } from "./chat-transcript-session.ts";

type ChatRenderItem = SystemEventRenderItem;

type TranscriptChain = Readonly<{
  searchActive: boolean;
  interruptedRunIds: ReadonlySet<string>;
  runDurations: ReadonlyMap<string, number>;
  workGroups: readonly Extract<ChatRenderItem, { kind: "work-group" }>[];
  collapsedItems: readonly ChatRenderItem[];
  fallback?: { key: string; source: unknown; text: string };
  recordedBackups?: ReadonlySet<string>;
  transcriptItems: readonly ChatRenderItem[];
  continuations: ReadonlyMap<string, StreamGroupPart[]>;
  live?: LiveOwner;
  parts?: readonly TranscriptChain[];
}>;

type TranscriptIndex = Readonly<{
  messageRowKeysById: ReadonlyMap<string, string>;
  transcriptMessageKeys: ReadonlyMap<string, string>;
  loadedReplySources: ReadonlyMap<string, LoadedReplySource>;
  positionIndex: ChatPositionIndex;
  rows: readonly TranscriptRow<ChatRenderItem>[];
  liveItem?: StreamOwner;
}>;

type TranscriptIndexSource = Pick<
  TranscriptChain,
  "searchActive" | "transcriptItems" | "continuations" | "live" | "parts"
>;

type LiveStream = Extract<ReturnType<typeof buildCachedChatItems>[number], { kind: "stream" }>;
type StreamOwner = Extract<ChatRenderItem, { kind: "stream-run" | "agent-run-frame" }>;
type LiveOwner = Readonly<{
  message: unknown;
  item: StreamOwner;
  transcriptIndex: number;
}>;
type ChainEntry = {
  key: readonly unknown[];
  value: TranscriptChain;
};

const chains = new WeakMap<object, ChainEntry>();
const partChains = createTranscriptMemo<TranscriptChain>();
const indexes = createTranscriptMemo<TranscriptIndex>();
const rowRevisions = createTranscriptMemo<string>();
const presentationRows = createTranscriptMemo<readonly TranscriptRow<ChatRenderItem>[]>();

function coalesceInterSessionUpdates(items: ChatRenderItem[]): ChatRenderItem[] {
  const result: ChatRenderItem[] = [];
  let pending: MessageGroup[] = [];
  const flush = () => {
    const first = pending[0];
    if (first) {
      result.push(
        pending.length === 1
          ? first
          : {
              ...first,
              runId: undefined,
              messages: pending.flatMap((group) => group.messages),
              visibleContent: pending.some((group) => group.visibleContent === "non-text")
                ? "non-text"
                : pending.some((group) => group.visibleContent === "text")
                  ? "text"
                  : "none",
            },
      );
    }
    pending = [];
  };
  for (const item of items) {
    if (
      item.kind !== "group" ||
      !isSessionActivityGroup(item) ||
      !isInterSessionMessage(item.messages[0]?.message) ||
      !item.senderSession?.sessionKey ||
      item.messages.some(({ message }) => normalizeMessage(message).replyTarget)
    ) {
      flush();
      result.push(item);
      continue;
    }
    const first = pending[0];
    if (
      first &&
      (first.senderSession?.sessionKey !== item.senderSession.sessionKey ||
        first.senderSession?.agentId !== item.senderSession.agentId ||
        first.senderSession?.label !== item.senderSession.label)
    ) {
      flush();
    }
    pending.push(item);
  }
  flush();
  return result;
}

function ownsStream(item: ChatRenderItem, stream: LiveStream): item is StreamOwner {
  return item.kind === "stream-run"
    ? item.parts.includes(stream)
    : item.kind === "agent-run-frame" &&
        item.parts.some((part) => part.kind === "stream-run" && part.parts.includes(stream));
}

type ChainOptions = {
  sessionKey: string;
  runWorking: boolean;
  searchActive: boolean;
  showToolCalls?: boolean;
  showReasoning?: boolean;
  bubbleMode?: boolean;
  recoveryRevision?: number;
  recoveredMessage?: (message: unknown) => unknown;
  messages?: readonly unknown[];
  activeRunId?: string | null;
  activeRunIds?: readonly string[];
  session?: Pick<
    GatewaySessionRow,
    "key" | "lastRunId" | "status" | "runtimeMs" | "abortedLastRun"
  >;
};

export function projectTranscriptChain(
  chatItems: ReturnType<typeof buildCachedChatItems>,
  options: ChainOptions,
): TranscriptChain {
  const { session } = options;
  const liveIndex = findLiveStreamIndex(chatItems);
  const liveStream = chatItems[liveIndex];
  const key = [
    liveStream?.kind === "stream" && isVisibleChatStream(liveStream),
    getChatItemsGeneration(chatItems),
    options.sessionKey,
    options.runWorking,
    options.searchActive,
    options.showToolCalls,
    options.showReasoning,
    options.bubbleMode,
    options.recoveryRevision,
    options.messages,
    options.activeRunId,
    JSON.stringify(options.activeRunIds),
    session?.key,
    session?.lastRunId,
    session?.status,
    session?.abortedLastRun,
    session?.runtimeMs,
    readLiveTerminalRevision(),
  ];
  const cached = chains.get(chatItems);
  if (cached?.key.every((value, index) => Object.is(value, key[index]))) {
    return cached.value;
  }
  const parts = options.searchActive ? undefined : getTranscriptParts(chatItems);
  const active = [options.activeRunId, ...(options.activeRunIds ?? [])];
  const settledRunActive = parts
    ?.slice(0, -1)
    .some(({ claims }) => active.some((runId) => runId && claims.has(`run:${runId}`)));
  const value =
    parts && parts.length > 1 && !settledRunActive
      ? joinChains(projectChainParts(parts, chatItems, liveStream, options))
      : projectChainPart(chatItems, liveStream, options);
  chains.set(chatItems, { key, value });
  return value;
}

function projectChainParts(
  parts: readonly TranscriptPart[],
  chatItems: ReturnType<typeof buildCachedChatItems>,
  liveStream: ReturnType<typeof buildCachedChatItems>[number] | undefined,
  options: ChainOptions,
): TranscriptChain[] {
  const { session } = options;
  const active = options.runWorking || options.activeRunId || options.activeRunIds?.length;
  const settled = active || liveStream ? parts.slice(0, -1) : parts;
  const idle = { ...options, runWorking: false, activeRunId: null, activeRunIds: undefined };
  const key = [
    options.showToolCalls,
    options.bubbleMode,
    options.recoveryRevision,
    session?.key,
    session?.lastRunId,
    session?.status,
    session?.abortedLastRun,
    session?.runtimeMs,
    readLiveTerminalRevision(),
  ];
  const chainParts = settled.map((part) =>
    partChains(part, key, () =>
      projectChainPart(part.items, undefined, { ...idle, messages: part.messages }),
    ),
  );
  if (settled !== parts) {
    const { messages } = parts.at(-1)!;
    const start = settled.reduce((total, { items }) => total + items.length, 0);
    chainParts.push(projectChainPart(chatItems.slice(start), liveStream, { ...options, messages }));
  }
  return chainParts;
}

function joinChains(parts: readonly TranscriptChain[]): TranscriptChain {
  const last = parts.at(-1)!;
  const transcriptItems = parts.flatMap((part) => part.transcriptItems);
  return {
    ...last,
    parts,
    transcriptItems,
    collapsedItems: parts.flatMap((part) => part.collapsedItems),
    workGroups: parts.flatMap((part) => part.workGroups),
    interruptedRunIds: new Set(parts.flatMap((part) => [...part.interruptedRunIds])),
    runDurations: joinMaps(parts.map((part) => part.runDurations)),
    live: last.live && {
      ...last.live,
      transcriptIndex:
        transcriptItems.length - last.transcriptItems.length + last.live.transcriptIndex,
    },
  };
}

const joinMaps = <K, V>(maps: readonly ReadonlyMap<K, V>[]) =>
  new Map(maps.flatMap((map) => [...map]));

function projectChainPart(
  chatItems: TranscriptPart["items"],
  liveStream: ReturnType<typeof buildCachedChatItems>[number] | undefined,
  options: ChainOptions,
): TranscriptChain {
  const streamRuns = coalesceStreamRuns([...chatItems]);
  const runDurations = resolveTurnRunDurations(streamRuns, options);
  const frames = coalesceAgentRunFrames(
    coalesceActivityRuns(
      collapseCompletedTurnWork(streamRuns, {
        ...options,
        runDurations,
        drawsGroup: (group) =>
          !isActivityMessageGroup(group) ||
          Boolean(
            collectRenderableActivityGroup([group], {
              showToolCalls: options.showToolCalls,
              showReasoning: false,
            }),
          ),
      }),
      options,
    ),
    options,
  );
  const collapsedItems = options.searchActive
    ? frames
    : coalesceSystemEvents(coalesceInterSessionUpdates(frames));
  const continuations = new Map<string, StreamGroupPart[]>();
  let fallback: TranscriptChain["fallback"];
  let recordedBackups: Set<string> | undefined;
  const recordTransition = (event: ChatRenderItem) => {
    if (event.kind !== "divider" || !event.fallback) {
      return;
    }
    fallback = {
      key: event.key,
      source: event.fallback.source,
      text: event.fallback.phase === "active" ? event.label : "",
    };
    const saved = readModelFallbackNotice(event.fallback.source);
    if (saved && saved.runId === options.activeRunId) {
      recordedBackups ??= new Set();
      recordedBackups.add(saved.phase === "restored" ? saved.fromModel : saved.toModel);
    }
  };
  const transcriptItems = collapsedItems.filter((item, index) => {
    if (item.kind === "group" && item.role === "user") {
      fallback = undefined;
    } else if (item.kind === "system-event-group") {
      item.events.forEach(recordTransition);
    } else if (item.kind === "divider") {
      recordTransition(item);
    }
    if (isHandoffBoundaryItem(item)) {
      return false;
    }
    const activity =
      item.kind === "activity-run"
        ? item
        : item.kind === "agent-run-frame" &&
            item.outcome.kind === "completed" &&
            !item.outcome.actionOwner &&
            !item.detachedGroups &&
            item.parts.length === 1 &&
            item.parts[0]?.kind === "activity-run"
          ? item.parts[0]
          : undefined;
    if (activity && !activity.groups.some((group) => group.isStreaming)) {
      return (
        Boolean(
          collectRenderableActivityGroup(activity.groups, {
            showToolCalls: options.showToolCalls,
            showReasoning: false,
          }),
        ) ||
        (item.kind === "agent-run-frame" &&
          activity.groups.some((group) =>
            group.messages.some(({ message }) =>
              extractToolCardsCached(message).some(readMcpConnectAction),
            ),
          ))
      );
    }
    const previous = collapsedItems[index - 1];
    const activeStatusParts =
      item.kind === "stream-run" && item.parts.every((part) => part.kind === "reading-indicator")
        ? item.parts
        : item.kind === "agent-run-frame"
          ? agentRunFrameActiveStatusParts(item)
          : undefined;
    const activeStatusRunId =
      item.kind === "stream-run" || item.kind === "agent-run-frame" ? item.runId : undefined;
    if (
      previous?.kind !== "group" ||
      !activeStatusParts ||
      !assistantGroupCanOwnActiveRunStatus(previous) ||
      (previous.runId !== undefined &&
        activeStatusRunId !== undefined &&
        previous.runId !== activeStatusRunId)
    ) {
      return true;
    }
    continuations.set(previous.key, activeStatusParts);
    return false;
  });
  let liveOwner: LiveOwner | undefined;
  if (liveStream?.kind === "stream") {
    const owner = collapsedItems.findLast((candidate): candidate is StreamOwner =>
      ownsStream(candidate, liveStream),
    );
    const transcriptIndex = owner ? transcriptItems.lastIndexOf(owner) : -1;
    liveOwner =
      owner && transcriptIndex >= 0
        ? {
            message: prepareChatStreamRender(liveStream).message,
            item: owner,
            transcriptIndex,
          }
        : undefined;
  }
  const interruptedRunIds = new Set(
    (options.messages ?? []).flatMap((message) => {
      const runId = explicitlyAbortedRunId(message);
      return runId ? [runId] : [];
    }),
  );
  return {
    interruptedRunIds,
    runDurations,
    collapsedItems,
    fallback,
    recordedBackups,
    transcriptItems,
    workGroups: transcriptItems.flatMap((candidate) =>
      candidate.kind === "agent-run-frame"
        ? candidate.parts.filter((part) => part.kind === "work-group")
        : candidate.kind === "work-group"
          ? [candidate]
          : [],
    ),
    continuations,
    searchActive: options.searchActive,
    live: liveOwner,
  };
}

function estimateMessageGroupSize(group: MessageGroup, compact = false): number | undefined {
  if (group.role !== "user" && group.role !== "assistant") {
    return undefined;
  }
  let size = compact ? 0 : 72;
  for (const source of group.messages) {
    for (const part of normalizeMessage(source.message).content) {
      if (part.type === "image") {
        size += 180;
      } else if (part.type === "text" && part.text) {
        let fenced = false;
        let blank = false;
        for (const line of part.text.split("\n")) {
          if (/^\s*(```|~~~)/u.test(line)) {
            fenced = !fenced;
            size += 18;
          } else if (!line.trim()) {
            if (!blank) {
              size += 16;
            }
            blank = true;
            continue;
          } else {
            size += fenced
              ? 18
              : /^\s*(#{1,6} |\|)/u.test(line)
                ? 32
                : Math.max(1, Math.ceil(line.length / 85)) * 22;
          }
          blank = false;
        }
      }
    }
  }
  return Math.max(compact ? 32 * group.messages.length : CHAT_TRANSCRIPT_ESTIMATED_ROW_PX, size);
}

function messageRevision(message: object): string {
  const facts = getMessageDerivations(message);
  let revision = facts.revision;
  if (revision === undefined) {
    const identity = nativeHistoryMessageIdentity(message) ?? JSON.stringify(message);
    revision = `${identity.length}:${fnv1aUtf16(identity)}`;
    facts.revision = revision;
  }
  return revision;
}

function countSources(items: readonly ChatRenderItem[]): number {
  let count = 0;
  for (const item of items) {
    for (const group of chatItemGroups(item)) {
      count += group.messages.length;
    }
    if (count > 512) {
      break;
    }
  }
  return count;
}

export function projectTranscriptIndex(
  chain: TranscriptIndexSource,
  sharedExpansion: Map<string, boolean>,
  props: Pick<
    ChatThreadProps,
    "assistantName" | "currentAgentId" | "agents" | "userId" | "userName" | "messageReactions"
  >,
  readerExpandedWork?: ReadonlySet<string>,
  sourceCount = countSources(chain.transcriptItems),
): TranscriptIndex {
  const { currentAgentId, messageReactions, assistantName, agents, userId, userName } = props;
  const cacheKey = [
    sharedExpansion,
    getExpansionStateVersion(sharedExpansion),
    readerExpandedWork,
    assistantName,
    currentAgentId,
    agents,
    userId,
    userName,
    messageReactions,
    sourceCount > 512,
    sourceCount > 256,
  ];
  return indexes(chain, cacheKey, (): TranscriptIndex => {
    if (chain.parts) {
      const parts = chain.parts.map((part) =>
        projectTranscriptIndex(part, sharedExpansion, props, readerExpandedWork, sourceCount),
      );
      return {
        messageRowKeysById: joinMaps(parts.map((part) => part.messageRowKeysById)),
        transcriptMessageKeys: joinMaps(parts.map((part) => part.transcriptMessageKeys)),
        loadedReplySources: joinMaps(parts.map((part) => part.loadedReplySources)),
        positionIndex: {
          markers: parts.flatMap((part) => part.positionIndex.markers),
          markerIdsByMessageId: joinMaps(
            parts.map((part) => part.positionIndex.markerIdsByMessageId),
          ),
        },
        rows: parts.flatMap((part) => part.rows),
        liveItem: parts.at(-1)!.liveItem,
      };
    }
    const expandedToolCards = readerExpandedWork?.size ? new Map(sharedExpansion) : sharedExpansion;
    for (const key of readerExpandedWork ?? []) {
      if (getExplicitToolExpansion(sharedExpansion, key) === undefined) {
        expandedToolCards.set(key, true);
      }
    }
    const prepareIdleFrameFragments = sourceCount > 512;
    const windowCompletedFrames = sourceCount > 256;
    const loadedReplySources = new Map<string, LoadedReplySource>();
    const messageRowKeysById = new Map<string, string>();
    const transcriptMessageKeys = new Map<string, string>();
    const rows: TranscriptRow<ChatRenderItem>[] = [];
    const row = (item: ChatRenderItem, key = item.key): TranscriptRow<ChatRenderItem> => {
      if (item.kind === "agent-run-frame" && (item.fragment?.first || item.fragment?.last)) {
        return { kind: "item", key, item };
      }
      const groups = chatItemGroups(item);
      const parts = item.kind === "agent-run-frame" ? item.parts : [item];
      const streaming =
        (item.kind === "agent-run-frame" && item.outcome.kind === "active") ||
        groups.some((group) => group.isStreaming) ||
        parts.some(
          (part) =>
            part.kind === "stream-run" ||
            part.kind === "stream" ||
            part.kind === "reading-indicator",
        );
      if (chain.continuations.has(item.key) || streaming) {
        return { kind: "item", key, item, streaming };
      }
      const revision = rowRevisions(item, [key, messageReactions], () => {
        const messages = groups.flatMap<unknown>((group) =>
          group.compaction
            ? [group.compaction]
            : group.messages.map(({ message }) => [
                message && typeof message === "object" ? messageRevision(message) : message,
                messageReactions?.get(persistedMessageEntryId(message) ?? "") ?? [],
              ]),
        );
        const content = JSON.stringify(
          item.kind === "agent-run-frame"
            ? [item.outcome.kind, messages]
            : messages.length
              ? messages
              : item,
        );
        return `${content.length}:${fnv1aUtf16(content)}`;
      });
      return { kind: "item", key, item, revision };
    };
    for (const item of chain.transcriptItems) {
      const rendered =
        windowCompletedFrames && item.kind === "agent-run-frame"
          ? completedFrameRows(item, expandedToolCards, prepareIdleFrameFragments ? 1 : 2)
          : [item];
      for (const rowItem of rendered) {
        const fragment = rowItem.kind === "agent-run-frame" && Boolean(rowItem.fragment);
        const estimatedSize =
          rowItem.kind === "agent-run-frame" && rowItem.outcome.kind === "completed"
            ? rowItem.parts.reduce((height, part) => height + estimatePart(part, fragment), 0)
            : rowItem.kind === "group"
              ? estimateMessageGroupSize(rowItem)
              : undefined;
        rows.push({
          ...row(rowItem),
          estimatedSize,
          prewarm: rowItem.kind === "group" || (fragment && !prepareIdleFrameFragments),
        });
      }
      if (item.kind === "work-group" && expandedToolCards.get(item.key)) {
        for (const group of item.groups) {
          rows.push(row(group, `${item.key}:${group.key}`));
        }
      }
      const parts = item.kind === "agent-run-frame" ? item.parts : [item];
      const groups = chatItemGroups(item);
      const firstGroup = groups.find((group) => group.role === "assistant") ?? groups[0];
      const senderLabel = firstGroup
        ? resolveMessageGroupSenderLabel(
            firstGroup,
            { assistantName, agents, userId, userName },
            currentAgentId,
          )
        : "";
      const fragmentKeys = new Map<string, string>();
      if (rendered.length > 1) {
        for (const rowItem of rendered) {
          for (const group of chatItemGroups(rowItem)) {
            for (const source of group.messages) {
              fragmentKeys.set(source.key, rowItem.key);
            }
          }
        }
      }
      for (const part of parts) {
        if (part.kind === "stream-run") {
          for (const stream of part.parts) {
            if (stream.kind === "stream") {
              transcriptMessageKeys.set(stream.key, item.key);
            }
          }
        } else if (part.kind === "stream") {
          transcriptMessageKeys.set(part.key, item.key);
        }
        for (const group of chatItemGroups(part)) {
          const rowKey =
            item.kind === "work-group" && expandedToolCards.get(item.key)
              ? item.key + ":" + group.key
              : item.key;
          for (const source of group.messages) {
            const sourceRowKey = fragmentKeys.get(source.key) ?? rowKey;
            transcriptMessageKeys.set(source.key, sourceRowKey);
            const sourceMessageId = persistedMessageEntryId(source.message);
            if (sourceMessageId) {
              messageRowKeysById.set(sourceMessageId, sourceRowKey);
              loadedReplySources.set(sourceMessageId, {
                message: source.message,
                messageId: source.key,
                senderLabel,
              });
            }
          }
        }
      }
    }
    const positionIndex = projectChatPositions(
      chain.transcriptItems,
      expandedToolCards,
      messageRowKeysById,
      chain.searchActive,
    );
    return {
      messageRowKeysById,
      transcriptMessageKeys,
      loadedReplySources,
      positionIndex,
      rows,
      liveItem: chain.live?.item,
    };
  });
}

function estimatePart(part: AgentRunFrameRenderItem["parts"][number], fragment: boolean): number {
  if (part.kind !== "group" || part.role === "tool") {
    return 32;
  }
  if (fragment && part.messages.length > 1) {
    return part.messages.length * CHAT_TRANSCRIPT_ESTIMATED_ROW_PX * 2;
  }
  return estimateMessageGroupSize(part, true) ?? 32;
}

function completedFrameRows(
  frame: AgentRunFrameRenderItem,
  expanded: ReadonlyMap<string, boolean>,
  messageLimit: number,
): AgentRunFrameRenderItem[] {
  if (frame.outcome.kind !== "completed" || !frame.outcome.actionOwner) {
    return [frame];
  }
  const finalPart = frame.parts.at(-1);
  const actionOwner = frame.outcome.actionOwner;
  if (
    !finalPart ||
    !chatItemGroups(finalPart).some((group) => group.messages.includes(actionOwner))
  ) {
    return [frame];
  }
  const groups = chatItemGroups(frame);
  if (groups.reduce((count, group) => count + group.messages.length, 0) <= 32) {
    return [frame];
  }
  if (
    groups.some((group) =>
      group.messages.some(
        ({ message }) =>
          normalizeMessage(message).content.some((part) => part.type === "canvas") ||
          extractToolCardsCached(message).some((card) => card.preview?.kind === "canvas"),
      ),
    )
  ) {
    return [frame];
  }
  const chunks: AgentRunFrameRenderItem["parts"][] = [];
  let pending: AgentRunFrameRenderItem["parts"] = [];
  let count = 0;
  const finishChunk = () => {
    if (pending.length) {
      chunks.push(pending);
      pending = [];
      count = 0;
    }
  };
  const append = (part: AgentRunFrameRenderItem["parts"][number]): void => {
    if (part.kind === "group" && part.role === "assistant" && part.messages.length > messageLimit) {
      let end = part.messages.length % messageLimit || messageLimit;
      for (let offset = 0; offset < part.messages.length; offset = end, end += messageLimit) {
        const messages = part.messages.slice(offset, end);
        append(
          Object.assign({}, part, {
            key: offset === 0 ? part.key : `slice:${messages[0]!.key}`,
            messages,
            timestamp: rawMessageTimestamp(messages[0]!.message) ?? part.timestamp,
          }),
        );
      }
      return;
    }
    const weight = chatItemGroups(part).reduce((total, group) => total + group.messages.length, 0);
    if (count + weight > messageLimit) {
      finishChunk();
    }
    pending.push(part);
    count += weight;
  };
  for (const [index, part] of frame.parts.entries()) {
    if (index === frame.parts.length - 1) {
      finishChunk();
    }
    if (part.kind === "work-group") {
      finishChunk();
      chunks.push([part]);
      if (expanded.get(part.key)) {
        for (const group of part.groups) {
          append(group);
        }
        finishChunk();
      }
    } else {
      append(part);
    }
  }
  finishChunk();
  if (chunks.length < 2) {
    return [frame];
  }
  const firstAssistant = groups.find((group) => group.role === "assistant");
  const work = frame.parts.find(
    (part) => part.kind === "work-group" && part.replyRunId === frame.runId,
  );
  const firstBubbleKey =
    frame.parts.flatMap((part) =>
      part.kind === "group" && part.role !== "tool"
        ? part.messages.filter((message) => message.hasVisibleContent).map((message) => message.key)
        : [],
    )[0] ?? null;
  return chunks.map((parts, index) =>
    Object.assign({}, frame, {
      key:
        index === chunks.length - 1
          ? frame.key
          : `${frame.key}:part:${parts[0]!.kind}:${parts[0]!.key}`,
      parts,
      fragment: {
        source: frame,
        first: index === 0,
        last: index === chunks.length - 1,
        firstAssistant,
        representative: firstAssistant ?? groups[0],
        firstBubbleKey: parts
          .flatMap(chatItemGroups)
          .some((group) => group.messages.some((message) => message.key === firstBubbleKey))
          ? firstBubbleKey
          : null,
        work: work?.kind === "work-group" ? work : undefined,
      },
    }),
  );
}

export function expandReplyTargetWork(
  transcriptItems: readonly ChatRenderItem[],
  expandedToolCards: Map<string, boolean>,
  messageId: string,
  messageKeys?: ReadonlySet<string>,
): void {
  const matches = (source: MessageGroup["messages"][number]) =>
    messageKeys
      ? messageKeys.has(source.key)
      : persistedMessageEntryId(source.message) === messageId;
  for (const item of transcriptItems) {
    const parts = item.kind === "agent-run-frame" ? item.parts : [item];
    for (const part of parts) {
      if (part.kind === "group" && isSessionActivityGroup(part)) {
        for (const source of part.messages) {
          if (matches(source)) {
            setExpansionState(
              expandedToolCards,
              "session-activity:" + (isInterSessionMessage(source.message) ? source.key : part.key),
              true,
            );
          }
        }
      }
      if (part.kind === "work-group" && part.groups.some((group) => group.messages.some(matches))) {
        setExpansionState(expandedToolCards, part.key, true);
      }
    }
  }
}

export type PlacedContentRow = Extract<TranscriptRow, { kind: "content" }> & {
  after?: string | null;
};

export function projectTranscriptRows(
  rows: readonly TranscriptRow<ChatRenderItem>[],
  contentRows: readonly PlacedContentRow[],
  compactActivity: boolean,
) {
  if (!compactActivity && !contentRows.length) {
    return rows;
  }
  const key = [compactActivity, ...contentRows.flatMap((row) => [row.key, row.after])];
  return presentationRows(rows, key, () => {
    const placed = contentRows.length ? Map.groupBy(contentRows, (row) => row.after) : undefined;
    const trailing = placed?.get(undefined);
    let result: TranscriptRow<ChatRenderItem>[] | undefined = placed
      ? (placed.get(null) ?? [])
      : undefined;
    placed?.delete(undefined);
    placed?.delete(null);
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!;
      const next = rows[index + 1];
      const after = placed?.get(row.key);
      const item = row.kind === "item" ? row.item : undefined;
      const following = next?.kind === "item" ? next.item : undefined;
      if (
        compactActivity &&
        !after &&
        row.kind === "item" &&
        following?.kind === "group" &&
        following.compaction &&
        !following.runId &&
        !following.startsActivityGroup &&
        (item?.kind === "activity-run" ||
          (item?.kind === "agent-run-frame" &&
            (item.outcome.kind === "active" ||
              (item.outcome.kind === "completed" && !item.outcome.actionOwner)) &&
            item.parts.every((part) => part.kind === "activity-run")))
      ) {
        (result ??= rows.slice(0, index)).push({
          ...row,
          compactActivity: true,
          revision: row.revision && row.revision + ":compact-activity",
        });
      } else {
        result?.push(row);
      }
      if (after) {
        result?.push(...after);
        placed?.delete(row.key);
      }
    }
    return placed
      ? (result ?? []).concat([...placed.values()].flat(), trailing ?? [])
      : (result ?? rows);
  });
}
