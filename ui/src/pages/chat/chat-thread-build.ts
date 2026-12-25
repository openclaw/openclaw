import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readNodePermissionRequest } from "../../../../packages/gateway-protocol/src/node-permissions.js";
import {
  type ContextHandoffFact,
  readContextHandoffFact,
} from "../../../../src/shared/context-handoff-fact.js";
import { readModelFallbackNotice } from "../../../../src/shared/model-fallback-notice.js";
import { t } from "../../i18n/index.ts";
import {
  type ChatItem,
  type MessageGroup,
  advanceAccumulatedStreamText,
  streamSegmentHasItemId,
  trimAccumulatedStreamPrefix,
} from "../../lib/chat/chat-types.ts";
import { stripHeartbeatTokenForDisplay } from "../../lib/chat/heartbeat-display.ts";
import { readChatThreadMessageIdentity } from "../../lib/chat/history-message-identity.ts";
import { extractTextCached } from "../../lib/chat/message-extract.ts";
import {
  canvasPreviewsMatch,
  normalizeRoleForGrouping,
} from "../../lib/chat/message-normalizer.ts";
import { pluginInlineViewItems } from "../../lib/chat/plugin-inline-views.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";
import { formatCompactTokenCount } from "../../lib/format.ts";
import { isStandaloneTalkSpeech } from "./chat-assistant-reply.ts";
import { placeAutomationCardsAtTurnEnd } from "./chat-automation-card-placement.ts";
import { hasAutomationActivity } from "./chat-automation-projection-loader.ts";
import { promptTokens } from "./chat-context-growth.ts";
import { fallbackSpeedLabel } from "./chat-fallback-speed.ts";
import {
  buildCompactionActivityItem,
  buildLiveCompactionActivity,
  buildResetDividerItem,
  clearWorkingProgress,
  isContextCompactionMessage,
  matchesCompactionOperation,
  resolveLegacyCompactionMatch,
  resolveWorkingProgress,
  shouldRenderQueuedSendInThread,
} from "./chat-progress.ts";
import { projectResolvedQuestionPrompts } from "./chat-question-placement.ts";
import { activeChatReasoning } from "./chat-reasoning.ts";
import {
  hasHandoffToolCall,
  pendingSessionsYield,
  toolCardNeedsUserAction,
} from "./chat-sessions-yield.ts";
import {
  createSubmittedModelNoticeProjector,
  projectChatSystemNotice,
} from "./chat-system-notice.ts";
import type { BuildChatItemsProps } from "./chat-thread-build.types.ts";
import {
  attachCanvasToTurn,
  canvasAssistantItemKey,
  collectCanvasTurns,
  omitOwnedCanvasPreviews,
  reconcileLiveCanvasPreviews,
} from "./chat-thread-canvas.ts";
import { groupChatDisplayItems, prepareChatStreamOnset } from "./chat-thread-display.ts";
import {
  displayChatHistory,
  isHiddenChatCommentary,
  type ChatItemsFacts,
} from "./chat-thread-facts.ts";
import { placeChatInputs, type ChatInputOrderState } from "./chat-thread-inputs.ts";
import { isTalkTranscriptMessage } from "./chat-thread-item-identity.ts";
import {
  appendCanvasBlockToAssistantMessage,
  appendActiveRunItem,
  buildActivityBoundary,
  buildMessageItems,
  canvasPreviewBaseIdentity,
  createCanvasAssistantMessage,
  extractChatMessagePreview,
  hasRenderableNormalizedMessage,
  insertionIndexesForBounds,
  type ChatProjection,
  persistedMessageEntryId,
  rawMessageTimestamp,
  insertChatItemsByTimestamp,
  sanitizeStreamText,
  timestampAfterVisibleItems,
  transcriptPositionTimestamp,
  type TurnInsertionBounds,
} from "./chat-thread-items.ts";
import {
  activeReplyBounds,
  applyPersistedToolInvocationBounds,
  isTalkConsultRun,
  findCurrentTurnBounds,
  createRunTurnLookup,
  createToolCallLookup,
  optionalRunIdentity,
  resolveRunInsertionBounds,
  createCompactionRunLookup,
} from "./chat-thread-run-identity.ts";
import {
  createRecordedToolKeyLookup,
  createStreamSegmentProjector,
} from "./chat-thread-stream-projection.ts";
import { readProjectedContinuation, safeNormalizeMessage } from "./chat-turn-boundary.ts";
import { persistedSteerTargetRunId } from "./stream-causal-boundary.ts";
import { readNoticeContent } from "./system-notice-kinds.ts";

export type { BuildChatItemsProps } from "./chat-thread-build.types.ts";

export function buildChatItems(
  props: BuildChatItemsProps,
  inputOrder: ChatInputOrderState = { keys: [] },
  mode: "transcript" | "history" = "transcript",
  facts?: ChatItemsFacts,
): Array<ChatItem | MessageGroup> {
  const items: ChatItem[] = [];
  const inlineInvocations = new Set<string>();
  const tools =
    mode === "history"
      ? []
      : props.toolMessages.filter(
          (message): message is Record<string, unknown> => asRecord(message) !== null,
        );
  const { queue: queuedSends = [], streamSegments: segments } = props;
  let progress: ReturnType<typeof resolveWorkingProgress> | null = null;
  const resolveProgress = () => {
    if (progress) {
      return progress;
    }
    const handedOff = props.runId ? undefined : pendingSessionsYield(props.messages)?.runId;
    progress = resolveWorkingProgress(
      props.sessionKey,
      props.runId ?? null,
      props.streamStartedAt,
      queuedSends,
      handedOff ? segments.filter((segment) => segment.runId !== handedOff) : segments,
      handedOff ? tools.filter((message) => message.runId !== handedOff) : tools,
      props.initialTurnId ?? null,
    );
    return progress;
  };
  const activeCommentaryRunId =
    mode !== "history" && props.persistCommentary === false && (props.runWorking || props.runActive)
      ? normalizeOptionalString(resolveProgress().runId)
      : undefined;
  const history = facts?.history ?? displayChatHistory(props);
  if (facts) {
    facts.history = history;
  }
  const matchSource = props.searchOpen ? props.searchQuery?.matches : undefined;
  const searchFiltering = Boolean(matchSource);
  let searchMatches: Map<unknown, boolean> | undefined;
  const matchesSearch = (message: unknown) => {
    if (!matchSource) {
      return true;
    }
    searchMatches ??= new Map();
    let matches = searchMatches.get(message);
    if (matches === undefined) {
      matches = matchSource(message, props.messageRecovery, props.skillCommands);
      searchMatches.set(message, matches);
    }
    return matches;
  };
  const hiddenKeys = new Set<string>();
  const hideSearchMiss = (message: unknown, key: string) => {
    if (!matchesSearch(message)) {
      hiddenKeys.add(key);
    }
  };
  const canvasIdentities = new Set<string>();
  const claimCanvas = (
    message: unknown,
    source: Parameters<typeof canvasPreviewBaseIdentity>[1],
    historyFacts?: ChatItemsFacts,
  ) => {
    const identity = canvasPreviewBaseIdentity(message, source);
    if (!identity) {
      return true;
    }
    if (canvasIdentities.has(identity)) {
      return false;
    }
    canvasIdentities.add(identity);
    historyFacts?.firsts.set(`canvas:${identity}`, message);
    return true;
  };
  const normalizedHistory = history.map(safeNormalizeMessage);
  const showTool = (message: unknown) =>
    props.showToolCalls ||
    hasHandoffToolCall(message) ||
    extractToolCardsCached(message).some(toolCardNeedsUserAction);
  const automation =
    props.projectAutomations &&
    (history.some(hasAutomationActivity) || tools.some(hasAutomationActivity))
      ? props.projectAutomations(history, tools, facts?.firsts)
      : undefined;
  const historyItems = buildMessageItems(history);
  const canvasTurns = collectCanvasTurns(historyItems, normalizedHistory, matchesSearch);
  const compaction = props.compactionStatus;
  const liveCompaction = compaction ? buildLiveCompactionActivity(compaction) : undefined;
  const { manualMarker, hasSameRunMarker } = resolveLegacyCompactionMatch(history, compaction);
  const compactionRunIdentity = createCompactionRunLookup(history, props.runId);
  let hasPersistedCompaction = false;
  let latestResetAt: number | undefined;
  let lastModelTransition: string | undefined;
  const projectSubmittedModel = createSubmittedModelNoticeProjector();
  // A recorded switch view relabels the turn's last model change into the model that received it
  // (a fallback after a selected model, when both happen); a fallback notice may follow the reply
  // that records the view. A view with no change shown in its turn (a changed default) adds one.
  type Transition = {
    index: number;
    timestamp: number;
    from: string;
    to: string;
    description?: string;
    added?: true;
    entryId?: string;
  };
  let turnStart: number | undefined;
  let transitions: Transition[] = [];
  const fallbackDescription = (reason?: string) =>
    reason ? t("chat.composer.fallbackReason", { reason: reason.replace(/_/g, " ") }) : undefined;
  let live = props.liveContextHandoff;
  // Each handoff carries its inline sizes, or its hover detail when no sizes are known; read when its reply was built.
  const handoffs = new Map<
    string,
    ContextHandoffFact & { detail?: string; metric?: string; reason?: string }
  >();
  const settleHandoff = () => {
    const target = transitions.findLast((entry) => handoffs.has(entry.to));
    if (target) {
      const { index, timestamp, to } = target;
      const handoff = handoffs.get(to)!;
      const from = handoff.previousModel || target.from;
      const description = target.description ?? fallbackDescription(handoff.reason);
      items[index] = {
        kind: "notice",
        key: items[index]!.key,
        entryId: target.entryId,
        timestamp,
        icon: "arrowLeftRight",
        label: t("chat.systemNotice.contextHandoff", { from, to }),
        modelChange: { from, to },
        ...(handoff.metric ? { handoffMetric: handoff.metric } : { handoffDetail: handoff.detail }),
        ...(description ? { description } : {}),
        text: "",
      };
    }
    transitions = [];
    handoffs.clear();
  };
  const addHandoff = (
    handoff: ContextHandoffFact & { reason?: string },
    shown: { detail: string } | { metric: string },
    key: string,
    timestamp: number,
  ) => {
    handoffs.set(handoff.route, { ...handoff, ...shown });
    const to = handoff.route;
    if (handoff.previousModel && !transitions.some((entry) => entry.to === to)) {
      const change = { from: handoff.previousModel, to };
      const index = transitions.length === 0 && turnStart !== undefined ? turnStart : items.length;
      transitions.push({ index, timestamp, ...change, added: true });
      items.splice(index, 0, {
        kind: "notice",
        key,
        timestamp,
        label: t("chat.systemNotice.modelChanged", change),
        modelChange: change,
        text: "",
      });
    }
  };
  const formatSizes = (before: number | undefined, after: number | undefined) =>
    before !== undefined && after !== undefined
      ? { before: formatCompactTokenCount(before), after: formatCompactTokenCount(after) }
      : undefined;
  const addIdleCompacted = (
    key: string,
    timestamp: number,
    sizes: ReturnType<typeof formatSizes>,
    entryId?: string,
  ) =>
    items.push({
      kind: "notice",
      entryId,
      key,
      timestamp,
      icon: "arrowLeftRight",
      label: sizes
        ? t("chat.systemNotice.idleCompactedTokens", sizes)
        : t("chat.systemNotice.idleCompacted"),
      text: "",
    });
  for (const [i, item] of historyItems.entries()) {
    const { message: msg, key: itemKey } = item;
    const record = asRecord(msg);
    if (record?.role === "user") {
      // Late media and input steered into the running request stay within its turn.
      if (asRecord(record["__openclaw"])?.lateMedia !== true && !persistedSteerTargetRunId(msg)) {
        settleHandoff();
        turnStart = items.length;
      }
    } else {
      // Every reply of the request records its view, failed attempts included.
      const handoff = readContextHandoffFact(msg);
      // The view records the prompt it replaced; the reply recording it reports the prompt sent.
      const before = handoff?.promptTokensBefore;
      const after = before === undefined ? undefined : promptTokens(record!);
      const sizes = formatSizes(before, after);
      // A cold return of the same model has no change to relabel; its turn gets its own line.
      if (handoff?.idle && !handoffs.has("idle")) {
        handoffs.set("idle", handoff);
        addIdleCompacted(
          `notice:context-handoff:${itemKey}`,
          rawMessageTimestamp(msg) ?? Date.now(),
          sizes,
        );
      } else if (handoff && !handoffs.has(handoff.route)) {
        const matchesLive =
          live?.route === handoff.route && readChatThreadMessageIdentity(msg)?.runId === live.runId;
        addHandoff(
          matchesLive ? { ...handoff, reason: live?.reason } : handoff,
          sizes
            ? { metric: t("chat.systemNotice.contextHandoffSizes", sizes) }
            : { detail: t("chat.systemNotice.contextHandoffDone") },
          `notice:context-handoff:${itemKey}`,
          rawMessageTimestamp(msg) ?? Date.now(),
        );
        if (matchesLive) {
          live = undefined;
        }
      }
    }
    for (const card of automation?.cards.get(msg) ?? []) {
      hideSearchMiss(card.message, card.key);
      items.push(card);
    }
    if (automation?.consumed.has(msg)) {
      continue;
    }
    if (
      !props.revealedMessageKeys?.has(itemKey) &&
      isHiddenChatCommentary(props, msg, activeCommentaryRunId)
    ) {
      items.push(buildActivityBoundary(item));
      continue;
    }
    const raw = asRecord(msg) ?? {};
    const marker = asRecord(raw["__openclaw"]);
    if (facts && msg === facts.probe) {
      facts.modelBefore = projectSubmittedModel.state();
      facts.fallbackBefore = lastModelTransition;
    }
    const modelNotice = projectSubmittedModel(item);
    if (modelNotice) {
      items.push(modelNotice);
      if (modelNotice.kind === "notice" && modelNotice.modelChange) {
        transitions.push({
          index: items.length - 1,
          timestamp: modelNotice.timestamp,
          ...modelNotice.modelChange,
        });
      }
    }
    const reset = marker?.kind === "reset";
    if (
      modelNotice ||
      reset ||
      (raw.role === "custom" && raw.customType === "session-model-change")
    ) {
      lastModelTransition = undefined;
    }
    const fallback = readModelFallbackNotice(msg);
    if (fallback) {
      const restored = fallback.phase === "restored";
      const speed = restored ? fallbackSpeedLabel(fallback.requestedFastMode) : undefined;
      const transition = `${fallback.phase ?? "fallback"}:${fallback.toModel}:${speed ?? ""}`;
      if (transition === lastModelTransition) {
        items.push(buildActivityBoundary(item));
        continue;
      }
      lastModelTransition = transition;
      const reason = fallbackDescription(fallback.reason);
      // A change added for the reply this notice follows takes the notice's place.
      const added = transitions.find((entry) => entry.added && entry.to === fallback.toModel);
      const timestamp = added?.timestamp ?? rawMessageTimestamp(msg) ?? Date.now();
      const index = added?.index ?? items.length;
      transitions = transitions.filter((entry) => entry !== added);
      // A late reason can relabel a handoff above the prompt. Its saved ID
      // belongs after the reply, not on that earlier notice.
      const entryId = added ? undefined : (persistedMessageEntryId(msg) ?? undefined);
      transitions.push({
        index,
        timestamp,
        entryId,
        from: fallback.fromModel,
        to: fallback.toModel,
        description:
          [restored ? t("chat.systemNotice.contextHandoffRestored") : undefined, speed, reason]
            .filter(Boolean)
            .join(" · ") || undefined,
      });
      items[index] = {
        kind: "divider",
        key: `divider:model-fallback:${itemKey}`,
        entryId,
        fallback: { phase: restored ? "restored" : "active", source: msg },
        systemEvent: "info",
        label: t(
          restored ? "chat.composer.modelRestoredEvent" : "chat.composer.modelFallbackEvent",
          { from: fallback.fromModel, to: fallback.toModel },
        ),
        description: [speed, reason].filter(Boolean).join(" · ") || undefined,
        timestamp,
      };
      continue;
    }
    if (marker?.kind === "compaction" || isContextCompactionMessage(msg)) {
      const matchesLive = compaction?.itemId
        ? matchesCompactionOperation(msg, compaction)
        : msg === manualMarker;
      const activity = buildCompactionActivityItem(
        marker ?? {},
        rawMessageTimestamp(msg) ?? Date.now(),
        i,
      );
      if (typeof marker?.id !== "string") {
        facts?.indexedDividers.push(msg);
      }
      const entryId = persistedMessageEntryId(msg) ?? undefined;
      // A summary applied on an idle return explains the reply that follows, so it stays in view.
      if (marker?.idle === true) {
        addIdleCompacted(
          `notice:${activity.key}`,
          activity.timestamp,
          formatSizes(activity.tokensBefore, activity.tokensAfter),
          entryId,
        );
        hasPersistedCompaction ||= matchesLive;
        continue;
      }
      items.push({
        ...activity,
        compactionId: activity.key,
        entryId,
        // Keep a pending caption between this marker and later parts of the same run.
        ...(entryId && props.breakAfterMessageIds?.includes(entryId)
          ? {}
          : compactionRunIdentity(marker?.runId)),
        ...(matchesLive && liveCompaction?.durationMs != null
          ? { durationMs: liveCompaction.durationMs }
          : {}),
        ...(msg === manualMarker && liveCompaction ? { key: liveCompaction.key } : {}),
      });
      hasPersistedCompaction ||= matchesLive;
      continue;
    }
    const normalized = normalizedHistory[i];
    if (!normalized) {
      continue;
    }
    if (reset) {
      latestResetAt = normalized.timestamp ?? latestResetAt;
      if (typeof marker.id !== "string") {
        facts?.indexedDividers.push(msg);
      }
      items.push({
        ...buildResetDividerItem(marker, normalized.timestamp ?? Date.now(), i),
        entryId: persistedMessageEntryId(msg) ?? undefined,
      });
      continue;
    }

    const role = normalizeRoleForGrouping(normalized.role);
    if (role === "system") {
      const text = extractTextCached(msg);
      if (text?.trim()) {
        items.push({
          kind: "notice",
          key: itemKey,
          entryId: persistedMessageEntryId(msg) ?? undefined,
          text,
          timestamp: normalized.timestamp,
        });
      }
      continue;
    }

    const isToolResult = normalized.role.toLowerCase() === "toolresult";
    const source = isToolResult ? extractChatMessagePreview(msg) : null;
    if (source) {
      const first = claimCanvas(msg, source, facts);
      const turn = canvasTurns[i]!;
      let match = turn.previews.find(({ preview }) => canvasPreviewsMatch(preview, source.preview));
      const appViewId = source.preview.mcpApp?.viewId;
      if (
        appViewId &&
        match?.preview.mcpApp?.viewId === appViewId &&
        match.index > i &&
        !searchFiltering
      ) {
        match.item.message = omitOwnedCanvasPreviews(
          match.item.message,
          (preview) => preview.viewId === appViewId,
        );
        match = undefined;
      }
      if (match) {
        match.item.message = appendCanvasBlockToAssistantMessage(
          match.item.message,
          source.preview,
          source.text,
        );
      } else if (first && (!searchFiltering || turn.lastMatchingAssistantIndex > i)) {
        items.push({
          kind: "message",
          key: canvasAssistantItemKey(msg, source, itemKey),
          message: createCanvasAssistantMessage(
            source,
            source.timestamp ?? transcriptPositionTimestamp(history, i),
          ),
        });
      }
    }

    const visible = isToolResult
      ? showTool(msg) ||
        (raw.role === "assistant" && extractTextCached(msg)?.trim()) ||
        readProjectedContinuation(msg)
      : role === "assistant" || hasRenderableNormalizedMessage(msg, normalized);
    if (visible) {
      hideSearchMiss(msg, itemKey);
      for (const projected of projectChatSystemNotice(
        item,
        normalized,
        undefined,
        props.showToolCalls,
      )) {
        if (projected.kind === "notice") {
          projected.entryId = persistedMessageEntryId(msg) ?? undefined;
        }
        items.push(projected);
      }
    }
    for (const inline of pluginInlineViewItems(item, inlineInvocations)) {
      facts?.firsts.set(inline.key, msg);
      hideSearchMiss(inline.message, inline.key);
      items.push(inline);
    }
  }
  // The latest turn shows the view its running request was sent until a saved reply records it.
  if (live && (!props.runId || props.runId === live.runId) && !handoffs.has(live.route)) {
    addHandoff(
      live,
      { detail: t("chat.systemNotice.contextHandoffSent") },
      `notice:context-handoff:${live.runId}`,
      live.sentAt,
    );
  }
  settleHandoff();
  const group = (source: ChatItem[], onset?: Extract<ChatItem, { kind: "stream" }>) =>
    groupChatDisplayItems(
      props,
      placeAutomationCardsAtTurnEnd(source),
      hiddenKeys.size ? hiddenKeys : undefined,
      facts,
      onset,
    );
  if (mode === "history") {
    return group(items);
  }
  const fallback = props.fallbackRunError;
  if (fallback && !searchFiltering) {
    items.push({
      kind: "notice",
      key: `fallback-run-error:${fallback.runId ?? "local"}`,
      timestamp: timestampAfterVisibleItems(items, 0),
      text: fallback.summary,
      fallbackRunError: fallback,
    });
  }
  const currentRunId =
    props.runId ??
    (props.stream !== null || queuedSends.some(shouldRenderQueuedSendInThread)
      ? resolveProgress().runId
      : null);
  const historyTurnBounds = findCurrentTurnBounds(items);
  const { pendingKeys, historicalKeys, activeInputKey, steersCurrentRun } = placeChatInputs(
    items,
    history,
    props,
    inputOrder,
    currentRunId,
    hideSearchMiss,
  );
  const createExecutionLookup = () =>
    createRunTurnLookup(items.filter((item) => !historicalKeys.has(item.key)));
  const canvasRunBounds = createExecutionLookup();
  const activeInputBounds = activeInputKey ? { afterKey: activeInputKey } : undefined;
  const currentTurnBounds =
    (currentRunId ? canvasRunBounds(currentRunId) : null) ?? activeInputBounds ?? historyTurnBounds;
  const boundToPendingInputs = (bounds?: TurnInsertionBounds): TurnInsertionBounds | undefined => {
    if (!pendingKeys.size) {
      return bounds;
    }
    const { minimum, maximum } = insertionIndexesForBounds(items, bounds);
    const pending = items.find(
      (item, index) => index >= minimum && index < maximum && pendingKeys.has(item.key),
    );
    return pending ? { ...bounds, beforeKey: pending.key } : bounds;
  };
  const resolveRunBounds = (
    lookup: typeof canvasRunBounds,
    runId: unknown,
    afterUserSendId?: string,
  ) =>
    boundToPendingInputs(
      (typeof runId === "string" && afterUserSendId ? lookup(runId, afterUserSendId) : null) ??
        resolveRunInsertionBounds(
          lookup,
          runId,
          currentRunId,
          currentTurnBounds,
          historyItems[0],
        ) ??
        (!runId ? activeInputBounds : undefined),
    );
  const toolLookup = createToolCallLookup<ChatProjection>();
  const toolItems = buildMessageItems(tools).map((item) => {
    const projection: ChatProjection<typeof item> = { item };
    return {
      projection,
      runId: normalizeOptionalString(item.message.runId),
      callId: normalizeOptionalString(item.message.toolCallId),
      afterSend: normalizeOptionalString(item.message.openclawToolStreamAfterSendId),
    };
  });
  const widgetTails: ChatProjection[] = [];
  const completedWidgets: Array<{
    widget: ChatProjection;
    tool: ChatProjection;
    runId?: string;
    callId?: string;
  }> = [];
  for (const { projection, afterSend, runId, callId } of toolItems) {
    toolLookup.add(runId, callId, projection);
    const message = projection.item.message;
    const source = extractChatMessagePreview(message);
    if (!source || !claimCanvas(message, source)) {
      continue;
    }
    const canvasBounds = resolveRunBounds(canvasRunBounds, message.runId, afterSend);
    const { preview } = source;
    const input = preview.render === "input";
    const inputKey = input ? preview.viewId : preview.inputViewId;
    if (inputKey && !searchFiltering) {
      const widget: ChatProjection = {
        item: {
          kind: "message",
          key: `widget:${inputKey}`,
          message: createCanvasAssistantMessage(source, source.timestamp),
        },
        bounds: canvasBounds,
      };
      if (input) {
        widgetTails.push(widget);
      } else {
        completedWidgets.push({
          widget,
          tool: projection,
          runId,
          callId: source.parentToolCallId ?? callId,
        });
      }
      continue;
    }
    attachCanvasToTurn(items, projection.item, source, canvasBounds, searchFiltering);
  }
  const projections: ChatProjection[] = [];
  const keyedSegments = segments.filter((part) => !part.persisted && streamSegmentHasItemId(part));
  const indexedSegments = segments.filter((segment) => !streamSegmentHasItemId(segment));
  let projectionRunBounds: typeof canvasRunBounds | undefined;
  const resolveProjectionBounds = (runId: unknown, afterUserSendId?: string) => {
    const bounds = resolveRunBounds(
      (projectionRunBounds ??= createExecutionLookup()),
      runId,
      afterUserSendId,
    );
    if (typeof runId !== "string" || !isTalkConsultRun(runId) || !bounds?.afterKey) {
      return bounds;
    }
    // The introduction is already visible when a preamble becomes a timed
    // segment. Its earlier timestamp must not put it above that speech.
    const { minimum, maximum } = insertionIndexesForBounds(items, bounds);
    let index = minimum;
    while (index < maximum) {
      const item = items[index]!;
      if (item.kind !== "message" || !isStandaloneTalkSpeech(item.message)) {
        break;
      }
      index++;
    }
    return index === minimum ? bounds : { ...bounds, afterKey: items[index - 1]!.key };
  };
  if (
    liveCompaction &&
    !hasPersistedCompaction &&
    (liveCompaction.phase === "active" || !hasSameRunMarker)
  ) {
    const owner = compactionRunIdentity(compaction?.runId);
    projections.push({
      item: { ...liveCompaction, ...owner },
      bounds: owner && resolveProjectionBounds(owner.runId),
    });
  }
  if (!searchFiltering) {
    const recordedPermissions = new Set(
      props.guardianNotices?.some((notice) => notice.permissionMissing)
        ? [...props.messages, ...props.toolMessages].flatMap((message) =>
            extractToolCardsCached(message).flatMap((card) => {
              const request = readNodePermissionRequest(asRecord(card.details)?.permissionMissing);
              return request ? [JSON.stringify(request)] : [];
            }),
          )
        : [],
    );
    if (props.archiveNotice) {
      projections.push({ item: props.archiveNotice });
    }
    for (const notice of props.guardianNotices ?? []) {
      if (
        (latestResetAt !== undefined && notice.timestamp < latestResetAt) ||
        (notice.permissionMissing &&
          recordedPermissions.has(JSON.stringify(notice.permissionMissing)))
      ) {
        continue;
      }
      projections.push({
        item: readNoticeContent().buildGuardianNoticeItem(notice),
        bounds: resolveProjectionBounds(notice.runId),
      });
    }
  }
  const appendStreamSegment = createStreamSegmentProjector(
    items,
    projections,
    resolveProjectionBounds,
  );
  const recordedToolKey =
    completedWidgets.length > 0 || keyedSegments.some((segment) => segment.toolCallId)
      ? createRecordedToolKeyLookup(historyItems)
      : undefined;
  const appendToolPreamble = (
    segment: (typeof segments)[number],
    id: string | number,
    text: string,
  ) => {
    const key = `stream-seg:${props.sessionKey}:${id}`;
    const runId = normalizeOptionalString(segment.runId);
    const callId = segment.toolCallId?.trim();
    appendStreamSegment(
      segment,
      key,
      text,
      undefined,
      segment.itemId ? recordedToolKey?.(runId, callId) : undefined,
    );
    const tool = toolLookup.get(runId, callId);
    if (tool) {
      tool.predecessorKey = key;
    }
  };
  let previousAccumulatedStreamText: string | null = null;
  const maxLen = Math.max(indexedSegments.length, toolItems.length);
  for (let i = 0; i < maxLen; i++) {
    const segment = indexedSegments[i];
    if (segment) {
      const text = sanitizeStreamText(segment.text);
      const visibleText = trimAccumulatedStreamPrefix(text, previousAccumulatedStreamText);
      previousAccumulatedStreamText = advanceAccumulatedStreamText(
        previousAccumulatedStreamText,
        text,
      );
      if (visibleText.length > 0 && segment.persisted !== true) {
        appendToolPreamble(segment, i, visibleText);
      }
    }
    const tool = toolItems[i];
    if (tool && showTool(tool.projection.item.message)) {
      tool.projection.bounds = resolveProjectionBounds(tool.runId, tool.afterSend);
      projections.push(tool.projection);
    }
  }
  for (const segment of keyedSegments) {
    const text = sanitizeStreamText(segment.text);
    if (text) {
      appendToolPreamble(segment, segment.itemId!, text);
    }
  }

  const resetAt = latestResetAt;
  const questionPrompts =
    resetAt === undefined
      ? props.questionPrompts
      : props.questionPrompts?.filter((prompt) => prompt.createdAtMs >= resetAt);
  projections.push(...projectResolvedQuestionPrompts(questionPrompts, resolveProjectionBounds));

  const visibleText = trimAccumulatedStreamPrefix(
    sanitizeStreamText(props.stream ?? ""),
    previousAccumulatedStreamText,
  );
  const activeReasoning = activeChatReasoning(props.reasoning);
  if (props.reasoning) {
    const { runId } = props.reasoning;
    for (const reasoning of props.reasoning.items) {
      const { receipt } = reasoning;
      if (
        reasoning === activeReasoning ||
        !reasoning.text ||
        (props.showReasoning && receipt?.persisted)
      ) {
        continue;
      }
      const persisted = receipt?.persisted
        ? historyItems.find(({ message }) => {
            const identity = readChatThreadMessageIdentity(message);
            return (
              identity?.role === "assistant" &&
              !identity.isImported &&
              identity.id === receipt.messageId &&
              identity.runId === receipt.runId
            );
          })
        : undefined;
      appendStreamSegment(
        { runId, ts: reasoning.startedAt },
        `reasoning:${runId}:${reasoning.itemId}`,
        "",
        reasoning.text,
        persisted?.key,
      );
    }
  }

  applyPersistedToolInvocationBounds(
    items,
    toolItems.map((tool) => tool.projection),
  );
  for (const { projection, runId, afterSend } of toolItems) {
    const views = pluginInlineViewItems(projection.item, inlineInvocations);
    let index =
      props.showToolCalls && views.length
        ? projections.indexOf(projection) + 1
        : projections.length;
    for (const item of [...(automation?.cards.get(projection.item.message) ?? []), ...views]) {
      hideSearchMiss(item.message, item.key);
      projections.splice(index++, 0, {
        ...projection,
        bounds: projection.bounds ?? resolveProjectionBounds(runId, afterSend),
        item,
      });
    }
  }
  for (const { widget, tool, runId, callId } of completedWidgets) {
    let bounds = tool.bounds ?? widget.bounds;
    const invocationKey = recordedToolKey?.(runId, callId);
    if (invocationKey) {
      const { minimum, maximum } = insertionIndexesForBounds(items, bounds);
      const index = items.findIndex((item) => item.key === invocationKey);
      if (index >= minimum && index < maximum) {
        bounds = { ...bounds, afterKey: invocationKey };
      }
    }
    projections.push({ ...widget, bounds, predecessorKey: tool.predecessorKey });
  }
  insertChatItemsByTimestamp(items, projections);

  const hasContentBeforeProgress = items.length > 0;
  if (facts) {
    facts.hasContentBeforeProgress = hasContentBeforeProgress;
  }
  const initialHistoryLoad =
    props.stream === null && props.loading === true && !hasContentBeforeProgress;
  const hasEmptyLiveStream = props.stream !== null && props.stream.trim().length === 0;
  const showWorkingIndicator =
    !props.runFinalizing &&
    (!compaction || compaction.phase === "complete") &&
    ((props.runWorking === true && !initialHistoryLoad) ||
      hasEmptyLiveStream ||
      queuedSends.some(
        (item) =>
          (item.sendState === "submitting" || item.sendState === "sending") &&
          shouldRenderQueuedSendInThread(item),
      ));
  if (props.runWorking !== true && props.stream === null && !showWorkingIndicator) {
    clearWorkingProgress(props.sessionKey);
  }
  const showStream =
    activeReasoning ||
    (visibleText.length > 0 && !stripHeartbeatTokenForDisplay(visibleText).shouldSkip);
  const subagentWait = initialHistoryLoad ? undefined : props.subagentWait;
  const activeTurnBounds =
    showStream || showWorkingIndicator || subagentWait
      ? boundToPendingInputs(
          activeReplyBounds(
            items,
            (currentRunId ? createExecutionLookup()(currentRunId) : null) ?? activeInputBounds,
            currentRunId,
            segments,
            toolItems,
          ),
        )
      : undefined;
  if (showStream) {
    const liveProgress = resolveProgress();
    const liveRunId = props.runId ?? props.reasoning?.runId ?? liveProgress.runId;
    appendActiveRunItem(items, activeTurnBounds, {
      kind: "stream",
      key: liveProgress.key,
      text: visibleText,
      thinking: activeReasoning?.text,
      startedAt: timestampAfterVisibleItems(
        items,
        props.streamStartedAt ?? activeReasoning?.startedAt ?? Date.now(),
      ),
      isStreaming: true,
      ...optionalRunIdentity(liveRunId),
    });
  }
  for (const { item, bounds } of widgetTails) {
    items.splice(insertionIndexesForBounds(items, bounds).maximum, 0, item);
  }
  let streamOnset: Extract<ChatItem, { kind: "stream" }> | undefined;
  if (showWorkingIndicator) {
    const workingProgress = resolveProgress();
    const workingRunId = props.runId ?? workingProgress.runId;
    const indicator: Extract<ChatItem, { kind: "reading-indicator" }> = {
      kind: "reading-indicator",
      key: workingProgress.key,
      startedAt: workingProgress.startedAt,
      ...optionalRunIdentity(workingRunId),
    };
    const contentEnd = insertionIndexesForBounds(items, activeTurnBounds).maximum;
    let progressIndex = contentEnd;
    while (progressIndex < items.length && steersCurrentRun(items[progressIndex]!)) {
      progressIndex++;
    }
    // A spoken interruption and its reply start together above Working. Keep
    // that boundary when the first caption saves ahead of the second one.
    if (isTalkConsultRun(workingRunId)) {
      while (progressIndex < items.length) {
        const next = items[progressIndex]!;
        if (next.kind !== "message" || !isTalkTranscriptMessage(next.message)) {
          break;
        }
        progressIndex++;
      }
    }
    if (
      facts &&
      !activeReasoning &&
      !searchFiltering &&
      progressIndex === contentEnd &&
      !widgetTails.length &&
      !completedWidgets.length
    ) {
      streamOnset = prepareChatStreamOnset(props, items, indicator, hasEmptyLiveStream);
    }
    items.splice(progressIndex, 0, indicator);
  } else if (subagentWait) {
    appendActiveRunItem(items, activeTurnBounds, {
      kind: "reading-indicator",
      key: `waiting-subagents:${props.sessionKey}`,
      startedAt: subagentWait.startedAt,
      waitingOn: "subagents",
      runId: subagentWait.runId,
    });
  }
  return group(reconcileLiveCanvasPreviews(items, hiddenKeys), streamOnset);
}
