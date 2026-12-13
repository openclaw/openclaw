import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { readNodePermissionRequest } from "../../../../packages/gateway-protocol/src/node-permissions.js";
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
import { placeAutomationCardsAtTurnEnd } from "./chat-automation-card-placement.ts";
import { hasAutomationActivity } from "./chat-automation-projection-loader.ts";
import { fallbackSpeedLabel } from "./chat-fallback-speed.ts";
import {
  buildCompactionActivityItem,
  buildLiveCompactionActivity,
  buildGuardianNoticeItem,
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
  rawMessageTimestamp,
  insertChatItemsByTimestamp,
  sanitizeStreamText,
  timestampAfterVisibleItems,
  transcriptPositionTimestamp,
  type TurnInsertionBounds,
} from "./chat-thread-items.ts";
import {
  applyPersistedToolInvocationBounds,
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

export type { BuildChatItemsProps } from "./chat-thread-build.types.ts";

export function buildChatItems(
  props: BuildChatItemsProps,
  inputOrder: ChatInputOrderState = { keys: [] },
  mode: "transcript" | "history" = "transcript",
  facts?: ChatItemsFacts,
): Array<ChatItem | MessageGroup> {
  let items: ChatItem[] = [];
  const inlineInvocations = new Set<string>();
  const tools = props.toolMessages.filter(
    (message): message is Record<string, unknown> => asRecord(message) !== null,
  );
  const toolItems = buildMessageItems(tools).map((item) => {
    const projection: ChatProjection<typeof item> = {
      item,
    };
    return {
      projection,
      runId: normalizeOptionalString(item.message.runId),
      callId: normalizeOptionalString(item.message.toolCallId),
      afterSend: normalizeOptionalString(item.message.openclawToolStreamAfterSendId),
      preview: extractChatMessagePreview(item.message),
    };
  });
  const { queue: queuedSends = [], streamSegments: segments } = props;
  const activeReasoning = activeChatReasoning(props.reasoning);
  let progress: ReturnType<typeof resolveWorkingProgress> | null = null;
  const resolveProgress = () => {
    if (progress) {
      return progress;
    }
    // A run that handed off has ended, but its live rows stay until the next
    // run starts. The status that follows must not take that run's identity or
    // count from its first tool call.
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
  // Retention and live status share the same explicit or inferred run ownership.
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
  // Canvas lookahead and row filtering share one result per source in this build.
  // Derived inline/canvas messages have their own identity and search text.
  const searchMatches = searchFiltering ? new Map<unknown, boolean>() : undefined;
  const matchesSearch = (message: unknown) => {
    if (!searchMatches || !matchSource) {
      return true;
    }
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
  const normalizedHistory = history.map(safeNormalizeMessage);
  const actionRequiredInMessage = (message: unknown) =>
    extractToolCardsCached(message).some(toolCardNeedsUserAction);
  const automationTools = mode === "history" ? [] : tools;
  const automation =
    props.projectAutomations &&
    (history.some(hasAutomationActivity) || automationTools.some(hasAutomationActivity))
      ? props.projectAutomations(history, automationTools, facts?.firsts)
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
  for (const [i, item] of historyItems.entries()) {
    const { message: msg, key: itemKey } = item;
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
    }
    if (
      modelNotice ||
      marker?.kind === "reset" ||
      (raw.role === "custom" && raw.customType === "session-model-change")
    ) {
      lastModelTransition = undefined;
    }
    const fallback = readModelFallbackNotice(msg);
    if (fallback) {
      const speed =
        fallback.phase === "restored" ? fallbackSpeedLabel(fallback.requestedFastMode) : undefined;
      const transition = `${fallback.phase ?? "fallback"}:${fallback.toModel}:${speed ?? ""}`;
      if (transition === lastModelTransition) {
        // Preserve separate command rows without repeating their intervening status.
        items.push(buildActivityBoundary(item));
        continue;
      }
      lastModelTransition = transition;
      items.push({
        kind: "divider",
        key: `divider:model-fallback:${itemKey}`,
        systemEvent: "info",
        label: t(
          fallback.phase === "restored"
            ? "chat.composer.modelRestoredEvent"
            : "chat.composer.modelFallbackEvent",
          { from: fallback.fromModel, to: fallback.toModel },
        ),
        description:
          [
            speed,
            fallback.reason
              ? t("chat.composer.fallbackReason", {
                  reason: fallback.reason.replace(/_/g, " "),
                })
              : undefined,
          ]
            .filter(Boolean)
            .join(" · ") || undefined,
        timestamp: rawMessageTimestamp(msg) ?? Date.now(),
      });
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
      items.push({
        ...activity,
        compactionId: activity.key,
        ...compactionRunIdentity(marker?.runId),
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
    if (marker && marker.kind === "reset") {
      latestResetAt = normalized.timestamp ?? latestResetAt;
      if (typeof marker.id !== "string") {
        facts?.indexedDividers.push(msg);
      }
      items.push(buildResetDividerItem(marker, normalized.timestamp ?? Date.now(), i));
      continue;
    }

    const role = normalizeRoleForGrouping(normalized.role);
    if (role === "system") {
      const text = extractTextCached(msg);
      if (text?.trim()) {
        items.push({ kind: "notice", key: itemKey, text, timestamp: normalized.timestamp });
      }
      continue;
    }

    const isToolResult = normalized.role.toLowerCase() === "toolresult";
    const persistedCanvasSource = isToolResult ? extractChatMessagePreview(msg) : null;
    let duplicatePersistedCanvas = false;
    if (persistedCanvasSource) {
      const identity = canvasPreviewBaseIdentity(msg, persistedCanvasSource);
      if (identity) {
        duplicatePersistedCanvas = canvasIdentities.has(identity);
        canvasIdentities.add(identity);
        if (!duplicatePersistedCanvas) {
          facts?.firsts.set(`canvas:${identity}`, msg);
        }
      }
    }
    let matchingCanvas =
      persistedCanvasSource &&
      canvasTurns[i]!.previews.find(({ preview }) =>
        canvasPreviewsMatch(preview, persistedCanvasSource.preview),
      );
    const appViewId = persistedCanvasSource?.preview.mcpApp?.viewId;
    if (
      appViewId &&
      matchingCanvas?.preview.mcpApp?.viewId === appViewId &&
      matchingCanvas.index > i &&
      !searchFiltering
    ) {
      matchingCanvas.item.message = omitOwnedCanvasPreviews(
        matchingCanvas.item.message,
        (preview) => preview.viewId === appViewId,
      );
      matchingCanvas = undefined;
    }
    if (persistedCanvasSource && matchingCanvas) {
      // Enrich the owned display row, including a later assistant shortcode,
      // without changing transcript input or introducing a second widget card.
      matchingCanvas.item.message = appendCanvasBlockToAssistantMessage(
        matchingCanvas.item.message,
        persistedCanvasSource.preview,
        persistedCanvasSource.text,
      );
    }
    const renderPersistedPreview =
      persistedCanvasSource != null &&
      !duplicatePersistedCanvas &&
      !matchingCanvas &&
      (!searchFiltering || canvasTurns[i]!.lastMatchingAssistantIndex > i);
    if (persistedCanvasSource && renderPersistedPreview) {
      items.push({
        kind: "message",
        key: canvasAssistantItemKey(msg, persistedCanvasSource, itemKey),
        message: createCanvasAssistantMessage(
          persistedCanvasSource,
          persistedCanvasSource.timestamp ?? transcriptPositionTimestamp(history, i),
        ),
      });
    }

    const hideTool =
      !props.showToolCalls &&
      isToolResult &&
      !(raw.role === "assistant" && extractTextCached(msg)?.trim()) &&
      !hasHandoffToolCall(msg) &&
      !actionRequiredInMessage(msg) &&
      // A resumed run's first row keeps its Resumed rule; its hidden tools render nothing.
      !readProjectedContinuation(msg);
    if (!hideTool && (hasRenderableNormalizedMessage(msg, normalized) || role === "assistant")) {
      hideSearchMiss(msg, itemKey);
      items.push(...projectChatSystemNotice(item, normalized, undefined, props.showToolCalls));
    }
    // The result's visible output follows its tool, even when the tool itself is hidden.
    for (const inline of pluginInlineViewItems(item, inlineInvocations)) {
      facts?.firsts.set(inline.key, msg);
      hideSearchMiss(inline.message, inline.key);
      items.push(inline);
    }
  }
  let streamOnset: Extract<ChatItem, { kind: "stream" }> | undefined;
  // History probes must not adopt inputs, resolve timing, or retire live progress.
  if (mode === "history") {
    const hidden = hiddenKeys.size > 0 ? hiddenKeys : undefined;
    return groupChatDisplayItems(props, placeAutomationCardsAtTurnEnd(items), hidden, facts);
  }
  const currentRunId =
    props.runId ??
    (props.stream !== null || queuedSends.some(shouldRenderQueuedSendInThread)
      ? resolveProgress().runId
      : null);
  const historyTurnBounds = findCurrentTurnBounds(items);
  const { pendingKeys, historicalKeys, activeInputKey } = placeChatInputs(
    items,
    history,
    props,
    inputOrder,
    currentRunId,
    hideSearchMiss,
  );
  const executionItems = () => items.filter((item) => !historicalKeys.has(item.key));
  const canvasRunBounds = createRunTurnLookup(executionItems());
  const currentTurnBounds =
    (currentRunId ? canvasRunBounds(currentRunId) : null) ??
    (activeInputKey ? { afterKey: activeInputKey } : historyTurnBounds);
  const resolveRunBounds = (
    lookup: typeof canvasRunBounds,
    runId: unknown,
    afterUserSendId?: string,
  ) =>
    (typeof runId === "string" && afterUserSendId ? lookup(runId, afterUserSendId) : null) ??
    resolveRunInsertionBounds(lookup, runId, currentRunId, currentTurnBounds, historyItems[0]) ??
    (!runId && activeInputKey ? currentTurnBounds : undefined);
  const boundToPendingInputs = (
    bounds: TurnInsertionBounds | null | undefined,
  ): TurnInsertionBounds | undefined => {
    if (pendingKeys.size === 0) {
      return bounds ?? undefined;
    }
    const { minimum, maximum } = insertionIndexesForBounds(items, bounds ?? undefined);
    const pending = items.find(
      (item, index) => index >= minimum && index < maximum && pendingKeys.has(item.key),
    );
    return pending ? { ...bounds, beforeKey: pending.key } : (bounds ?? undefined);
  };
  const widgetTails: ChatProjection[] = [];
  const completedWidgets: Array<{
    widget: ChatProjection;
    tool: ChatProjection;
    runId?: string;
    callId?: string;
  }> = [];
  for (const { projection, preview, afterSend, runId, callId } of toolItems) {
    if (!preview) {
      continue;
    }
    const baseIdentity = canvasPreviewBaseIdentity(projection.item.message, preview);
    if (baseIdentity) {
      if (canvasIdentities.has(baseIdentity)) {
        continue;
      }
      canvasIdentities.add(baseIdentity);
    }
    const canvasBounds = boundToPendingInputs(
      resolveRunBounds(canvasRunBounds, projection.item.message.runId, afterSend),
    );
    const inputKey =
      preview.preview.render === "input" ? preview.preview.viewId : preview.preview.inputViewId;
    if (inputKey && !searchFiltering) {
      // The pending tool can still be introduced by the live tail. After its
      // result arrives, place the widget with the call rather than later prose.
      const widget: ChatProjection = {
        item: {
          kind: "message",
          key: `widget:${inputKey}`,
          message: createCanvasAssistantMessage(preview, preview.timestamp),
        },
        bounds: canvasBounds,
      };
      if (preview.preview.render === "input") {
        widgetTails.push(widget);
      } else {
        completedWidgets.push({
          widget,
          tool: projection,
          runId,
          callId: preview.parentToolCallId ?? callId,
        });
      }
      continue;
    }
    attachCanvasToTurn(items, projection.item, preview, canvasBounds, searchFiltering);
  }
  const projections: ChatProjection[] = [];
  const keyedSegments = segments.filter(streamSegmentHasItemId);
  const indexedSegments = segments.filter((segment) => !streamSegmentHasItemId(segment));
  const toolLookup = createToolCallLookup<ChatProjection>();
  for (const tool of toolItems) {
    toolLookup.add(tool.runId, tool.callId, tool.projection);
  }
  // Empty user rows may have disappeared since canvas placement. Preserve the
  // earlier current-turn fallback, but resolve exact bounds over rendered rows.
  let projectionRunBounds: ReturnType<typeof createRunTurnLookup> | undefined;
  const resolveProjectionBounds = (
    runId: unknown,
    afterUserSendId?: string,
  ): TurnInsertionBounds | undefined =>
    boundToPendingInputs(
      resolveRunBounds(
        (projectionRunBounds ??= createRunTurnLookup(executionItems())),
        runId,
        afterUserSendId,
      ),
    );
  // Keep itemless progress separate without duplicating an already recorded completion.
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
        item: buildGuardianNoticeItem(notice),
        bounds: resolveProjectionBounds(notice.runId),
      });
    }
  }
  const appendStreamSegment = createStreamSegmentProjector(
    items,
    projections,
    resolveProjectionBounds,
  );
  // Durable invocation order wins over browser and Gateway timestamps.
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
    if (
      tool &&
      (props.showToolCalls ||
        hasHandoffToolCall(tool.projection.item.message) ||
        actionRequiredInMessage(tool.projection.item.message))
    ) {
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

  // Resolved questions and live notices arrive outside chat.history. Use its reset
  // marker to keep them scoped to the current transcript, including on recovery.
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
  if (props.reasoning) {
    const { runId } = props.reasoning;
    for (const reasoning of props.reasoning.items) {
      if (
        reasoning === activeReasoning ||
        !reasoning.text ||
        (props.showReasoning && reasoning.receipt?.persisted)
      ) {
        continue;
      }
      const receipt = reasoning.receipt;
      // Provider timestamps may precede the first token. The receipt keeps
      // a stream-mode preview before its exact durable tool/answer row.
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

  // Unowned projections keep their user-turn floor despite clock skew;
  // identified live tools stay in the canonical invocation's interval.
  applyPersistedToolInvocationBounds(
    items,
    toolItems.map((tool) => tool.projection),
  );
  for (const tool of toolItems) {
    const views = pluginInlineViewItems(tool.projection.item, inlineInvocations);
    // Timestamp insertion is stable on ties. Queue each view beside its own tool,
    // rather than after every simultaneous invocation.
    let index =
      props.showToolCalls && views.length
        ? projections.indexOf(tool.projection) + 1
        : projections.length;
    for (const item of [...(automation?.cards.get(tool.projection.item.message) ?? []), ...views]) {
      hideSearchMiss(item.message, item.key);
      projections.splice(index++, 0, {
        ...tool.projection,
        bounds: tool.projection.bounds ?? resolveProjectionBounds(tool.runId, tool.afterSend),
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
        // The live frame may precede the saved row's timestamp, but not its prose.
        bounds = { ...bounds, afterKey: invocationKey };
      }
    }
    projections.push({ ...widget, bounds, predecessorKey: tool.predecessorKey });
  }
  insertChatItemsByTimestamp(items, projections);

  // The active claw is telemetry, not a placeholder: it stays through visible
  // assistant text and tool cards until the run settles. The initial-load
  // skeleton still owns an otherwise empty thread, but not an active stream.
  const hasContentBeforeProgress = items.length > 0;
  if (facts) {
    facts.hasContentBeforeProgress = hasContentBeforeProgress;
  }
  const initialHistoryLoad =
    props.stream === null && props.loading === true && !hasContentBeforeProgress;
  // A non-null empty stream is the acknowledgement bridge before runWorking
  // catches up.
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
  const activeTurnBounds =
    activeReasoning || visibleText.length > 0 || showWorkingIndicator || props.subagentWait
      ? boundToPendingInputs(
          (currentRunId ? createRunTurnLookup(executionItems())(currentRunId) : null) ??
            (activeInputKey ? { afterKey: activeInputKey } : null),
        )
      : undefined;
  if (
    activeReasoning ||
    (visibleText.length > 0 && !stripHeartbeatTokenForDisplay(visibleText).shouldSkip)
  ) {
    const liveProgress = resolveProgress();
    const liveRunId = props.runId ?? props.reasoning?.runId ?? liveProgress.runId;
    // Unsaved answer text follows accepted steers at the run's live tail.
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
  if (showWorkingIndicator) {
    const workingProgress = resolveProgress();
    const workingRunId = props.runId ?? workingProgress.runId;
    const indicator: Extract<ChatItem, { kind: "reading-indicator" }> = {
      kind: "reading-indicator",
      key: workingProgress.key,
      startedAt: workingProgress.startedAt,
      ...optionalRunIdentity(workingRunId),
    };
    // A cached onset uses the indicator slot; with widgets there, rebuild on the first token.
    if (
      facts &&
      !activeReasoning &&
      !searchFiltering &&
      !widgetTails.length &&
      !completedWidgets.length
    ) {
      streamOnset = prepareChatStreamOnset(props, items, indicator, hasEmptyLiveStream);
    }
    appendActiveRunItem(items, activeTurnBounds, indicator);
  } else if (props.subagentWait && !initialHistoryLoad) {
    // The handoff ended the parent's run, not its work. Carrying that run's
    // identity keeps the claw in the same frame instead of opening another row.
    appendActiveRunItem(items, activeTurnBounds, {
      kind: "reading-indicator",
      key: `waiting-subagents:${props.sessionKey}`,
      startedAt: props.subagentWait.startedAt,
      waitingOn: "subagents",
      runId: props.subagentWait.runId,
    });
  }
  // Place output against the complete transcript before search hides any rows.
  // Pending/local inputs contribute people and turn boundaries just like history;
  // queued future inputs must remain after the live output they do not own.
  const hidden = hiddenKeys.size > 0 ? hiddenKeys : undefined;
  items = placeAutomationCardsAtTurnEnd(reconcileLiveCanvasPreviews(items, hiddenKeys));
  return groupChatDisplayItems(props, items, hidden, facts, streamOnset);
}
