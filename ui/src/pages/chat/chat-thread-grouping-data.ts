import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { messageClientSourcesKey } from "../../../../src/chat/message-client-source.js";
import { messageSubagentCompletions } from "../../../../src/shared/subagent-completion.js";
import type { ChatItem, MessageGroup, NormalizedMessage } from "../../lib/chat/chat-types.ts";
import {
  readChatThreadMessageIdentity,
  userTurnRunId,
} from "../../lib/chat/history-message-identity.ts";
import { resolveMessageDisplayMarkdown } from "../../lib/chat/message-display.ts";
import { extractThinkingCached } from "../../lib/chat/message-extract.ts";
import { normalizeMessage, normalizeRoleForGrouping } from "../../lib/chat/message-normalizer.ts";
import { resolveMessageVisibleContent } from "../../lib/chat/message-visibility.ts";
import {
  senderIdentityKey,
  sessionParticipantIdentityKey,
  type SenderIdentity,
} from "../../lib/chat/sender-label.ts";
import { hasVisiblePreparedActivity } from "../../lib/chat/tool-call-grouping.ts";
import {
  assistantMessageCanOwnTurnActions,
  assistantMessageIsInterrupted,
  assistantMessageKind,
} from "./chat-assistant-reply.ts";
import { prepareMessagesForGrouping } from "./chat-thread-duplicates.ts";
import { persistedMessageEntryId } from "./chat-thread-item-identity.ts";
import { transcriptRunId } from "./chat-thread-run-identity.ts";
import {
  assistantGroupIsIndependentBoundary,
  assistantMessageIsAutomationResult,
  assistantMessageIsDeliveredSend,
  chatItemStartsDisplayTurn,
  chatItemStartsUserTurn,
  hasForwardedSource,
  isDirectAnswer,
  isInterSessionMessage,
  messageStartsProjectedTurnBoundary,
  readAutomationRun,
  readProjectedContinuation,
} from "./chat-turn-boundary.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import type { ChatReasoning } from "./tool-stream-contract.ts";
import { extractToolMessageRefs } from "./tool-stream-identity.ts";

type ReplyState = {
  sender?: MessageGroup["sender"];
  message?: MessageGroup["replyToMessage"];
  turnSource?: MessageGroup["replyTurnSource"];
};

export type ReplyAttributionContext = {
  items?: ChatItem[];
  people?: readonly string[];
  localPerson?: string;
  facts?: ReplyAttributionFacts;
};

export type ReplyAttributionFacts = {
  people?: ReadonlySet<string>;
  prompts?: ReadonlyMap<string, number>;
  lastReplyByPromptRun?: ReadonlyMap<string, unknown>;
};

const groupedSegments = new WeakMap<
  object,
  { inputs: unknown[]; items: Array<ChatItem | MessageGroup> }
>();

function rowsAfterHiddenTurns(items: ChatItem[], context: ChatItem[]): Set<string> {
  const visible = new Set(items.map((item) => item.key));
  const rows = new Set<string>();
  let hiddenTurn = false;
  for (const item of context) {
    if (!visible.has(item.key)) {
      hiddenTurn ||= chatItemStartsDisplayTurn(item);
    } else if (hiddenTurn) {
      rows.add(item.key);
      hiddenTurn = false;
    }
  }
  return rows;
}

function groupChatItems(
  items: ChatItem[],
  visibleReasoning: ReadonlySet<string>,
  rowsAfterHiddenTurn?: ReadonlySet<string>,
  showReasoning = false,
): Array<ChatItem | MessageGroup> {
  const reasoningKey = JSON.stringify([...visibleReasoning]);
  const result: Array<ChatItem | MessageGroup> = [];
  let source: Array<Extract<ChatItem, { kind: "message" }>> = [];
  const flush = () => {
    if (source.length === 0) {
      return;
    }
    const owner = asRecord(source[0]?.message);
    const inputs: unknown[] = [reasoningKey, showReasoning];
    for (const item of source) {
      inputs.push(
        item.key,
        item.message,
        normalizeMessage(item.message),
        item.startsTurn,
        rowsAfterHiddenTurn?.has(item.key) === true,
      );
    }
    const cached = owner && groupedSegments.get(owner);
    const grouped =
      cached &&
      cached.inputs.length === inputs.length &&
      inputs.every((input, index) => input === cached.inputs[index])
        ? cached.items
        : groupChatItemSegment(source, visibleReasoning, rowsAfterHiddenTurn, showReasoning);
    if (grouped !== cached?.items) {
      const segment = { inputs, items: grouped };
      for (const item of source) {
        const message = asRecord(item.message);
        if (message) {
          const previous = groupedSegments.get(message);
          if (previous && previous !== segment && previous.inputs.length > 0) {
            previous.inputs = [];
            previous.items = [];
          }
          groupedSegments.set(message, segment);
        }
      }
    }
    for (const item of grouped) {
      result.push(item.kind === "group" ? { ...item } : item);
    }
    source = [];
  };
  for (const [index, item] of items.entries()) {
    if (item.kind !== "message") {
      flush();
      result.push(item);
      continue;
    }
    const previous = items[index - 1];
    if (
      previous?.kind === "message" &&
      normalizeRoleForGrouping(normalizeMessage(item.message).role) === "user"
    ) {
      const normalized = normalizeMessage(previous.message);
      const role = normalizeRoleForGrouping(normalized.role);
      if (
        role !== "user" &&
        (role !== "assistant" ||
          resolveMessageVisibleContent(previous.message, normalized) === "non-text" ||
          resolveMessageDisplayMarkdown(previous.message, normalized).trim())
      ) {
        flush();
      }
    }
    source.push(item);
  }
  flush();
  return result;
}

export function visibleReasoningKeys(reasoning?: ChatReasoning | null): ReadonlySet<string> {
  return new Set(
    reasoning?.items.flatMap(({ receipt }) =>
      receipt?.persisted ? [JSON.stringify([receipt.runId, receipt.messageId])] : [],
    ),
  );
}

export function classifyPreparedChatMessage(
  item: Extract<ChatItem, { kind: "message" }>,
  normalized: NormalizedMessage,
  visibleReasoning: ReadonlySet<string>,
  showReasoning = false,
) {
  const record = asRecord(item.message);
  const identity = visibleReasoning.size ? readChatThreadMessageIdentity(item.message) : null;
  const hasVisibleReasoning =
    identity?.role === "assistant" &&
    !identity.isImported &&
    visibleReasoning.has(JSON.stringify([identity.runId, identity.id])) &&
    Boolean(extractThinkingCached(item.message));
  const normalizedRole = normalizeRoleForGrouping(normalized.role);
  const hasAssistantText =
    normalizedRole === "tool" &&
    record?.role === "assistant" &&
    (record.stopReason === "toolUse" ||
      assistantMessageCanOwnTurnActions(item.message, Boolean(normalized.senderSession))) &&
    Boolean(resolveMessageDisplayMarkdown(item.message, normalized).trim());
  const visibleContent = resolveMessageVisibleContent(item.message, normalized);
  const hasPreparedActivity =
    (normalizedRole === "assistant" || record?.customType === "subagent-delivery-failed") &&
    visibleContent === "none" &&
    hasVisiblePreparedActivity(item.message);
  const role =
    hasAssistantText || hasVisibleReasoning
      ? "assistant"
      : hasPreparedActivity
        ? "tool"
        : normalizedRole;
  const hasVisibleContent =
    messageSubagentCompletions(item.message).length > 0 ||
    hasVisibleReasoning ||
    (showReasoning && role === "assistant" && Boolean(extractThinkingCached(item.message))) ||
    visibleContent === "non-text" ||
    Boolean(resolveMessageDisplayMarkdown(item.message, normalized).trim());
  const visible = !(
    role === "assistant" &&
    !hasVisibleContent &&
    !assistantMessageIsInterrupted(item.message) &&
    record?.stopReason !== "error"
  );
  return { visibleContent, role, hasVisibleContent, visible };
}

export function groupMessages(
  items: ChatItem[],
  replyContext: ReplyAttributionContext = {},
  reasoning?: ChatReasoning | null,
  showReasoning = false,
): Array<ChatItem | MessageGroup> {
  const visibleReasoning = visibleReasoningKeys(reasoning);
  const result = groupChatItems(
    items,
    visibleReasoning,
    replyContext.items && rowsAfterHiddenTurns(items, replyContext.items),
    showReasoning,
  );
  const context = replyContext.items
    ? groupChatItems(replyContext.items, visibleReasoning, undefined, showReasoning)
    : result;
  const { people: sessionPeople, localPerson } = replyContext;
  const people = new Set(sessionPeople);
  const untypedSenders: SenderIdentity[] = [];
  const runPrompts = new Map<string, MessageGroup["messages"][number] | null>();
  const promptCounts = new Map<string, number>();
  const stateBefore = new Map<string, ReplyState>();
  let state: ReplyState = {};
  for (const item of context) {
    if (chatItemStartsUserTurn(item) && !(item.kind === "group" && item.role === "user")) {
      state = {};
    }
    if (item.kind === "stream") {
      stateBefore.set(item.key, state);
    }
    if (item.kind !== "group") {
      continue;
    }
    for (const source of item.messages) {
      stateBefore.set(source.key, state);
      if (item.role === "user") {
        const runId = userTurnRunId(source.message);
        if (runId) {
          runPrompts.set(runId, runPrompts.has(runId) ? null : source);
          promptCounts.set(runId, (promptCounts.get(runId) ?? 0) + 1);
        }
      }
    }
    if (item.role === "user") {
      if (item.sender?.identity) {
        people.add(sessionParticipantIdentityKey(item.sender.identity));
      } else if (item.sender) {
        untypedSenders.push(item.sender);
      } else if (!item.senderSession && localPerson) {
        people.add(localPerson);
      }
      const last = item.messages.at(-1);
      state = { sender: item.sender, message: item.sender ? last : undefined, turnSource: last };
    } else if (
      item.role === "assistant" &&
      (hasForwardedSource(item) || assistantGroupIsIndependentBoundary(item))
    ) {
      state = {};
    }
  }
  for (const sender of untypedSenders) {
    if (!sender.id) {
      people.add(JSON.stringify(["sender-label", sender.username ?? sender.name ?? ""]));
      continue;
    }
    const profile = sessionParticipantIdentityKey({ type: "profile", id: sender.id });
    people.add(
      people.has(profile) || profile === localPerson
        ? profile
        : JSON.stringify(["sender", sender.id]),
    );
  }
  const shared = people.size >= 2;
  const lastReplyByPromptRun = new Map<string, unknown>();
  if (replyContext.facts) {
    Object.assign(replyContext.facts, { people, prompts: promptCounts, lastReplyByPromptRun });
  }

  const states: ReplyState[] = [];
  let next: ReplyState = state;
  for (let index = result.length - 1; index >= 0; index -= 1) {
    const item = result[index]!;
    if (item.kind === "group") {
      for (const source of item.messages) {
        const known = stateBefore.get(source.key);
        if (known) {
          next = known;
          break;
        }
      }
    } else if (item.kind === "stream") {
      next = stateBefore.get(item.key) ?? next;
    }
    states[index] = next;
  }
  let previousMessageId: string | undefined;
  let directAnswer: { key: string; runId?: string } | undefined;
  for (const [index, item] of result.entries()) {
    const { sender, message, turnSource } = states[index]!;
    if (directAnswer && directAnswer.key !== turnSource?.key) {
      directAnswer = undefined;
    }
    if (item.kind !== "group" && item.kind !== "stream") {
      continue;
    }
    item.replyPreviousMessageId = previousMessageId;
    if (item.kind === "group") {
      const lastVisible =
        (item.role === "user" || item.role === "assistant") &&
        item.messages.findLast((source) => source.hasVisibleContent);
      if (lastVisible) {
        previousMessageId = persistedMessageEntryId(lastVisible.message) ?? lastVisible.key;
      }
      if (shared) {
        item.replyShared = true;
      }
      if (
        item.role !== "assistant" ||
        hasForwardedSource(item) ||
        assistantGroupIsIndependentBoundary(item) ||
        item.messages.some((source) => assistantMessageIsDeliveredSend(source.message))
      ) {
        if (item.role === "assistant" && lastVisible) {
          directAnswer = undefined;
        }
        continue;
      }
      const currentRun = item.messages.some((source) => source.replyTarget?.kind === "current")
        ? item.runId
        : undefined;
      if (item.runId && (shared || currentRun)) {
        lastReplyByPromptRun.set(item.runId, item.messages.at(-1)?.message);
      }
      const currentSource = currentRun ? runPrompts.get(currentRun) : undefined;
      if (turnSource) {
        item.replyTurnSource = turnSource;
      }
      if (currentSource) {
        item.replyCurrentSource = currentSource;
      }
      if (
        shared &&
        item.messages.every((entry) => messageSubagentCompletions(entry.message).length > 0)
      ) {
        continue;
      }
    }
    if (shared) {
      const prompt =
        item.runId && persistedSteerTargetRunId(turnSource?.message) !== item.runId
          ? runPrompts.get(item.runId)
          : undefined;
      const source = prompt ?? message;
      if (
        item.kind === "group" &&
        directAnswer &&
        directAnswer.key === source?.key &&
        (!item.runId || item.runId === directAnswer.runId) &&
        !readProjectedContinuation(item.messages[0]?.message)
      ) {
        continue;
      }
      item.replyToSender =
        prompt && prompt !== turnSource ? normalizeMessage(prompt.message).sender : sender;
      item.replyToMessage = source;
      if (item.kind === "group") {
        directAnswer =
          source && isDirectAnswer(item)
            ? { key: source.key, runId: item.runId ?? userTurnRunId(source.message) ?? undefined }
            : undefined;
      }
    }
  }
  let activityBoundary = false;
  return result.flatMap((item) => {
    if (item.kind === "compaction") {
      const startsActivityGroup = activityBoundary;
      activityBoundary = false;
      return [
        {
          kind: "group" as const,
          key: `group:${item.key}`,
          role: "tool",
          messages: [],
          compaction: item,
          timestamp: item.timestamp,
          visibleContent: "none" as const,
          isStreaming: false,
          ...(item.runId ? { runId: item.runId } : {}),
          ...(startsActivityGroup ? { startsActivityGroup: true as const } : {}),
        },
      ];
    }
    if (item.kind === "notice" && item.activityBoundary) {
      activityBoundary = true;
      return [];
    }
    if (activityBoundary && item.kind === "group") {
      activityBoundary = false;
      return [{ ...item, startsActivityGroup: true as const }];
    }
    return [item];
  });
}

function groupChatItemSegment(
  items: ChatItem[],
  visibleReasoning: ReadonlySet<string>,
  rowsAfterHiddenTurn?: ReadonlySet<string>,
  showReasoning = false,
): Array<ChatItem | MessageGroup> {
  const result: Array<ChatItem | MessageGroup> = [];
  let currentGroup: MessageGroup | null = null;
  let currentIdentity: unknown[] = [];

  const preparedItems = prepareMessagesForGrouping(items);
  for (const [index, prepared] of preparedItems.entries()) {
    if (prepared.kind !== "message") {
      if (currentGroup) {
        result.push(currentGroup);
        currentGroup = null;
      }
      result.push(prepared);
      continue;
    }

    const { item, normalized } = prepared;
    const { message, key } = item;
    const { replyTarget } = normalized;
    const { visibleContent, role, hasVisibleContent, visible } = classifyPreparedChatMessage(
      item,
      normalized,
      visibleReasoning,
      showReasoning,
    );
    if (!visible) {
      continue;
    }
    const source = {
      message,
      key,
      ...(replyTarget ? { replyTarget } : {}),
      hasVisibleContent,
    };
    const user = role === "user";
    const assistant = role === "assistant";
    const shouldSplitBySender = user || assistant;
    const senderLabel = shouldSplitBySender ? (normalized.senderLabel ?? null) : null;
    const sender = user ? normalized.sender : undefined;
    const suggestedBy = user ? normalized.suggestedBy : undefined;
    const timestamp = normalized.timestamp || Date.now();
    const runId = assistant || role === "tool" ? transcriptRunId(message) : undefined;
    const userTurnIdentity = user
      ? (persistedSteerTargetRunId(message) ?? userTurnRunId(message))
      : null;
    const replyTargetKey = assistant ? JSON.stringify(replyTarget ?? null) : null;

    const identity = [
      role,
      runId,
      userTurnIdentity,
      replyTargetKey,
      isInterSessionMessage(message),
      messageClientSourcesKey(normalized.sourceClients ?? []),
      ...(shouldSplitBySender
        ? [
            normalized.senderSession?.sessionKey,
            normalized.senderSession?.label,
            normalized.senderSession?.agentId,
            senderIdentityKey(sender),
            senderIdentityKey(suggestedBy),
          ]
        : []),
    ];
    const startsProjectedTurn =
      item.startsTurn === true ||
      rowsAfterHiddenTurn?.has(key) === true ||
      messageStartsProjectedTurnBoundary(message);
    const splitsAssistantKind =
      assistant &&
      currentGroup?.role === "assistant" &&
      assistantMessageKind(currentGroup.messages[0]?.message, currentGroup.visibleContent) !==
        assistantMessageKind(message, visibleContent);

    const next = preparedItems[index + 1];
    const nextMessage = next?.kind === "message" ? next : undefined;
    const view = nextMessage?.normalized.content[0];
    const startsViewActivity =
      role === "tool" &&
      view?.type === "plugin_view" &&
      extractToolMessageRefs(message).some(
        (ref) =>
          ref.id === view.toolCallId && ref.runId === transcriptRunId(nextMessage?.item.message),
      );

    if (
      !currentGroup ||
      startsViewActivity ||
      startsProjectedTurn ||
      Boolean(
        readAutomationRun(message) ||
        readAutomationRun(currentGroup.messages[0]?.message) ||
        assistantMessageIsAutomationResult(message) ||
        assistantMessageIsAutomationResult(currentGroup.messages[0]?.message),
      ) ||
      (isInterSessionMessage(message) && !normalized.senderSession?.sessionKey) ||
      identity.some((value, field) => value !== currentIdentity[field]) ||
      splitsAssistantKind ||
      (shouldSplitBySender && !sender?.identity && currentGroup.senderLabel !== senderLabel)
    ) {
      if (currentGroup) {
        result.push(currentGroup);
      }
      currentIdentity = identity;
      currentGroup = {
        kind: "group",
        key: `group:${role}:${key}`,
        ...(startsViewActivity ? { startsActivityGroup: true as const } : {}),
        role,
        senderLabel,
        ...(normalized.senderSession ? { senderSession: normalized.senderSession } : {}),
        ...(sender ? { sender } : {}),
        ...(suggestedBy ? { suggestedBy } : {}),
        ...(normalized.sourceClients ? { sourceClients: normalized.sourceClients } : {}),
        messages: [source],
        visibleContent,
        timestamp,
        isStreaming: false,
        ...(runId ? { runId } : {}),
      };
    } else {
      if (visibleContent === "non-text" || currentGroup.visibleContent === "none") {
        currentGroup.visibleContent = visibleContent;
      }
      currentGroup.messages.push(source);
    }
  }

  if (currentGroup) {
    result.push(currentGroup);
  }
  return result;
}
