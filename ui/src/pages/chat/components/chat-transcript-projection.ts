import { merge } from "solid-js";
import { readModelFallbackNotice } from "../../../../../src/shared/model-fallback-notice.js";
import { currentThemeBranding } from "../../../app/theme-branding.ts";
import { i18n } from "../../../i18n/index.ts";
import { channelSenderAvatarMemoKey } from "../../../lib/chat/channel-sender-avatar.ts";
import type { MessageGroup, ToolCard } from "../../../lib/chat/chat-types.ts";
import { isRealUserInput } from "../../../lib/chat/message-normalizer.ts";
import { localParticipantIdentityKey } from "../../../lib/chat/sender-label.ts";
import { extractToolCardsCached } from "../../../lib/chat/tool-cards.ts";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { parseAgentSessionKey } from "../../../lib/sessions/session-key.ts";
import { chatItemGroups } from "../chat-agent-run-grouping.ts";
import { assistantGroupCanOwnActiveRunStatus } from "../chat-assistant-reply.ts";
import type { AutomationProjection } from "../chat-automation-projection-loader.ts";
import { isChatHomeSession } from "../chat-bubble-mode.ts";
import { indexContextGrowth } from "../chat-context-growth.ts";
import { indexQuestionPrompts } from "../chat-question-placement.ts";
import { projectChatReasoning } from "../chat-reasoning.ts";
import { chatQueueRetryAction } from "../chat-send-presentation.ts";
import { indexRecordedSubagentStopNames } from "../chat-subagent-history.ts";
import { groupReadsHandoffRoster, projectSubagentStatus } from "../chat-subagent-wait.ts";
import type { SystemEventRenderItem } from "../chat-system-event-grouping.ts";
import {
  buildCachedChatItems,
  getExpansionStateVersion,
  getExplicitToolExpansion,
  getExpandedToolCards,
  getExpandedUserMessages,
  syncReasoningExpansionState,
  syncToolCardExpansionState,
  toggleExpansionState,
} from "../chat-thread.ts";
import { readAsyncQuestions } from "./chat-async-question-content.ts";
import { buildChatArchiveNotice } from "./chat-divider.ts";
import { readLocalAttachmentAvailabilitySettlement } from "./chat-message-attachment-availability.ts";
import type { NativeMessageGroupOptions } from "./chat-message-group-options.ts";
import { assistantMediaPolicyKey } from "./chat-message-media.ts";
import type { StreamGroupOptions } from "./chat-message-stream-view.tsx";
import { projectRealtimeTalkConversation } from "./chat-realtime-controls.ts";
import { createReplyPreviewResolver } from "./chat-reply-preview.ts";
import {
  getTranscriptState,
  transcriptRewindOptions,
  type ChatThreadProps,
} from "./chat-thread-interactions.ts";
import {
  createTranscriptActions,
  createTranscriptMessageOptions,
} from "./chat-transcript-actions.ts";
import {
  createLiveStatusSignature,
  projectTranscriptActivity,
} from "./chat-transcript-activity.ts";
import {
  findProjectedMessageByKey,
  latestTranscriptAnnouncement,
} from "./chat-transcript-announcement.ts";
import {
  resolveTranscriptAssistantIdentity,
  resolveTranscriptAvatarPlacement,
  resolveTranscriptParticipants,
} from "./chat-transcript-identity.ts";
import type { TranscriptRow } from "./chat-transcript-layout.ts";
import {
  expandReplyTargetWork,
  projectTranscriptChain,
  projectTranscriptIndex,
  projectTranscriptRows,
  type PlacedContentRow,
} from "./chat-transcript-message-index.ts";
import { projectTranscriptRecovery } from "./chat-transcript-recovery.ts";
import {
  GuardedTranscriptItem,
  createTranscriptRenderDependencies,
  guardChatRenderItems,
  trackTranscriptRenderDependencies,
  transcriptContextDependencies,
} from "./chat-transcript-render-guard.ts";
import type { NativeTranscriptView } from "./chat-transcript-rows.ts";
import type { ChatTranscriptSession, TranscriptHeader } from "./chat-transcript-session.ts";
import { createTranscriptStreamSource } from "./chat-transcript-stream-source.ts";

export function projectChatTranscript(
  props: ChatThreadProps,
  transcript: ChatTranscriptSession,
  search = getTranscriptState(props.paneId).search.snapshot,
  projectAutomations?: AutomationProjection,
) {
  const state = getTranscriptState(props.paneId);
  const { actions, dependencies: actionDependencies } = createTranscriptActions(
    state.transcriptRenderContext,
    props,
  );
  const actionProps = merge(props, actions);
  const recordedStopNames = indexRecordedSubagentStopNames(props.messages);
  const recordedStopNamesKey = JSON.stringify([...recordedStopNames]);
  const contextGrowth = indexContextGrowth(props.messages);
  const subagentActions = merge(actionProps, {
    recordedStopNames,
    onOpenSession: actions.onOpenSessionLink
      ? (sessionKey: string) => {
          const agentId = parseAgentSessionKey(sessionKey)?.agentId;
          if (agentId) {
            actions.onOpenSessionLink?.({ sessionKey, agentId });
          }
        }
      : undefined,
  });
  const asyncQuestionGeneration = state.asyncQuestionGeneration;
  const realtimeConversation = projectRealtimeTalkConversation(props);
  const { asyncQuestions, selectedSession: activeSession } = props;
  const activeRunIds = activeSession?.hasActiveRun ? activeSession.activeRunIds : undefined;
  const { showOwnSenderName, replyPeople } = resolveTranscriptParticipants(props);
  const mediaPolicyKey = assistantMediaPolicyKey(activeSession, props.mediaPolicyEpoch);
  const { showReasoning, reasoning } = projectChatReasoning(props);
  const assistantIdentity = resolveTranscriptAssistantIdentity(props);
  const locale = i18n.getLocale();
  const searchFiltering = search.open && Boolean(search.query.trim());
  const expandedAssistantMessages = transcript.expandedAssistantMessages;
  const recovery = projectTranscriptRecovery(expandedAssistantMessages, actionProps);
  const subagents = projectSubagentStatus(actionProps, searchFiltering);
  const yieldWaitReasons =
    activeSession &&
    !activeSession.archived &&
    !activeSession.hasActiveRun &&
    !props.runActive &&
    !props.runWorking &&
    !searchFiltering
      ? activeSession.yieldWaitReasons
      : undefined;
  const chatItemsInput = {
    paneId: props.paneId,
    sessionKey: props.sessionKey,
    archiveNotice: buildChatArchiveNotice(props.transcriptMetadata ?? activeSession),
    runId: props.runId ?? null,
    soleActiveRunId: activeRunIds?.length === 1 ? activeRunIds[0] : undefined,
    compactionStatus: props.compactionStatus,
    locale,
    messages: props.messages,
    toolMessages: props.toolMessages,
    projectAutomations,
    guardianNotices: props.guardianNotices,
    liveContextHandoff: props.contextHandoff,
    liveContinuation: props.continuation,
    fallbackRunError: props.fallbackRunError,
    streamSegments: props.streamSegments,
    get stream() {
      return props.stream ?? null;
    },
    reasoning,
    showReasoning,
    streamStartedAt: props.streamStartedAt,
    queue: props.queue,
    initialTurnId: props.initialTurnId,
    pendingInputs: props.pendingInputs,
    steeringInputs: props.steeringInputs,
    canResend: props.canResend,
    workerSetupPending: ["requested", "provisioning", "syncing", "starting"].includes(
      activeSession?.placement?.state ?? "",
    ),
    workspaceSyncPendingRunIds:
      (activeSession?.placement?.state === "active" ||
        activeSession?.placement?.state === "draining") &&
      activeSession.placement.workspaceResultReconciling === true
        ? activeSession.activeRunIds
        : undefined,
    showToolCalls: props.showToolCalls,
    persistCommentary: props.persistCommentary,
    revealedMessageKeys: props.replyMessageAccess?.revealedMessageKeys,
    runWorking: Boolean(props.runWorking),
    runFinalizing: props.runFinalizing,
    runActive: Boolean(props.runActive),
    subagentWait: subagents.placedWait,
    questionPrompts: props.questionPrompts,
    loading: props.loading,
    replyPeople,
    replyLocalPerson: localParticipantIdentityKey(props.userId),
    searchOpen: search.open,
    searchQuery: search,
    skillCommands: searchFiltering ? props.skillCommands : undefined,
    messageRecovery: searchFiltering
      ? {
          messages: expandedAssistantMessages,
          revision: recovery.revision,
          agentId: props.fullMessageAgentId,
          displayFacts: props.displayFacts,
          canFetchFullMessage: Boolean(props.loadFullAssistantMessage),
        }
      : undefined,
  } satisfies Parameters<typeof buildCachedChatItems>[0];
  const { snapshot, live, liveStreamKey, resolveLiveStream, liveReplyMissesSearch, visible } =
    createTranscriptStreamSource(chatItemsInput, searchFiltering);
  const chatItems = snapshot.items;
  state.transcriptRenderContext.artworkFrame = chatItems;
  const {
    workingIndicator,
    activityRunId,
    activityGroupKey,
    runningActivityGroupKey,
    runOutputTokens,
  } = projectTranscriptActivity(chatItems, props);
  const expandedToolCards = getExpandedToolCards(props.sessionKey);
  const expandedUserMessages = getExpandedUserMessages(props.sessionKey);
  const transcriptChainOptions = {
    sessionKey: props.sessionKey,
    messages: props.messages,
    activeRunId: props.runActive || props.runWorking ? props.runId : null,
    activeRunIds,
    runWorking: Boolean(props.runWorking),
    searchActive: searchFiltering,
    showToolCalls: props.showToolCalls,
    bubbleMode: props.chatBubbleMode === true,
    session: props.transcriptMetadata ?? activeSession,
  };
  const transcriptChain = projectTranscriptChain(chatItems, transcriptChainOptions);
  const { transcriptItems, continuations } = transcriptChain;
  if (state.observedWorkRun?.sessionKey !== props.sessionKey) {
    state.observedWorkRun = undefined;
  }
  if (state.readerExpandedWork?.sessionKey !== props.sessionKey) {
    state.readerExpandedWork = undefined;
  }
  const completedWork =
    state.observedWorkRun &&
    transcriptChain.workGroups.find(
      (work) =>
        work.replyRunId === state.observedWorkRun?.runId ||
        work.groups.some((group) => group.runId === state.observedWorkRun?.runId),
    );
  if (completedWork) {
    if (
      !transcript.canFollowEnd &&
      getExplicitToolExpansion(expandedToolCards, completedWork.key) === undefined
    ) {
      state.readerExpandedWork = {
        sessionKey: props.sessionKey,
        keys: new Set([...(state.readerExpandedWork?.keys ?? []), completedWork.key]),
      };
    }
    state.observedWorkRun = undefined;
  } else if (!props.loading && (props.runWorking || props.runActive) && props.runId) {
    state.observedWorkRun = { sessionKey: props.sessionKey, runId: props.runId };
  }

  syncToolCardExpansionState(
    props.sessionKey,
    chatItems,
    Boolean(props.autoExpandToolCalls),
    searchFiltering || !props.showToolCalls,
    props.inlineCommands,
    transcriptItems,
    props.chatBubbleMode === true,
  );
  if (!searchFiltering && expandedUserMessages.size) {
    syncReasoningExpansionState(expandedUserMessages, chatItems, reasoning, showReasoning);
  }
  const replyNavigationId = props.replyMessageAccess?.navigationId;
  if (replyNavigationId) {
    expandReplyTargetWork(
      transcriptItems,
      expandedToolCards,
      replyNavigationId,
      props.replyMessageAccess?.revealedMessageKeys,
    );
  }
  const readerExpandedWork = state.readerExpandedWork?.keys;
  const isWorkExpanded = (key: string) =>
    getExplicitToolExpansion(expandedToolCards, key) ??
    Boolean(readerExpandedWork?.has(key) || expandedToolCards.get(key));
  const {
    messageRowKeysById,
    transcriptMessageKeys,
    loadedReplySources,
    pendingSends,
    positionIndex,
    rows,
    liveItem,
  } = projectTranscriptIndex(transcriptChain, expandedToolCards, props, readerExpandedWork);
  const questionPrompts = indexQuestionPrompts(props.questionPrompts);
  const toolExpanded = (id: string, card?: ToolCard) =>
    props.inlineCommands?.readInlineToolExpansion(expandedToolCards, id, card) ??
    expandedToolCards.get(id);
  const toggleToolCardExpanded = (id: string, expanded?: boolean, item?: MessageGroup) => {
    if (!expanded) {
      const groups = item ? [item] : transcriptChain.workGroups.find((g) => g.key === id)?.groups;
      props.pluginToolIcons?.reveal?.(groups ?? [], state.transcriptRenderContext.artworkFrame!);
    }
    toggleExpansionState(expandedToolCards, id, expanded);
  };
  const showingSearchResults = searchFiltering && !props.loading;
  const noSearchHistoryRows =
    showingSearchResults && transcriptItems.every((item) => item.kind === "stream-run");
  const hasTypingActors = (props.typingActors?.length ?? 0) > 0;
  const isEmpty =
    transcriptItems.length === 0 &&
    !props.loading &&
    !subagents.wait &&
    !yieldWaitReasons?.length &&
    !hasTypingActors &&
    !realtimeConversation.hasEntries() &&
    (!props.historyPagination?.hasMore || search.open);
  const { isDirectThread, avatarPlacement } = resolveTranscriptAvatarPlacement(props, chatItems);
  transcript.layout.configureRows(props);
  const isLoading = props.loading && transcriptItems.length === 0 && !hasTypingActors;
  const showLoadingSkeleton = isLoading && props.selectedSession?.hasMessages === true;
  transcript.layout.ready &&= isEmpty;
  const presented =
    typeof props.presented === "object" ? props.presented.isPresented() : (props.presented ?? true);
  const threadContextWindow =
    props.transcriptMetadata?.contextTokens ??
    activeSession?.contextTokens ??
    props.sessions?.defaults?.contextTokens ??
    null;
  const lastTranscriptItem =
    transcriptChain.live?.transcriptIndex === transcriptItems.length - 1
      ? liveItem
      : transcriptItems.at(-1);
  const tailStatusOwner =
    lastTranscriptItem?.kind === "agent-run-frame" &&
    lastTranscriptItem.outcome.kind === "completed" &&
    lastTranscriptItem.outcome.actionOwner !== null
      ? lastTranscriptItem
      : lastTranscriptItem?.kind === "group" &&
          assistantGroupCanOwnActiveRunStatus(lastTranscriptItem)
        ? lastTranscriptItem
        : null;
  const latestAssistantItemKey =
    !props.runActive &&
    !props.runWorking &&
    !searchFiltering &&
    tailStatusOwner &&
    (tailStatusOwner.kind !== "group" || !tailStatusOwner.isStreaming)
      ? tailStatusOwner.key
      : null;
  const sharedMessageRenderOptions = createTranscriptMessageOptions(
    props,
    actions,
    state.transcriptRenderContext,
    {
      resolveLiveStream,
      interruptedRunIds: transcriptChain.interruptedRunIds,
      resolveReplyPreview: createReplyPreviewResolver(loadedReplySources, props),
      presented,
      handoffSessionLinks: subagents.links,
      agentId: props.currentAgentId ?? props.fullMessageAgentId,
      mediaPolicyKey,
      showAssistantAvatar: avatarPlacement === "gutter",
      bubbleMode: props.chatBubbleMode === true && !searchFiltering,
      contextGrowth,
    },
  );
  const bubbleActivityGroupKey =
    props.showToolCalls && !props.waitingApproval && props.retryAt === undefined && !subagents.wait
      ? runningActivityGroupKey
      : undefined;
  const messageDisclosures = {
    isUserMessageExpanded: (messageId: string) => expandedUserMessages.get(messageId) ?? false,
    onToggleUserMessageExpanded: (messageId: string) => {
      toggleExpansionState(expandedUserMessages, messageId);
    },
  };
  const saved = readModelFallbackNotice(transcriptChain.fallback?.source);
  const fallbackModel = props.runWorking && props.runId ? props.fallbackModel : undefined;
  const recorded = fallbackModel && transcriptChain.recordedBackups?.has(fallbackModel);
  const attempting =
    fallbackModel && !recorded && props.startupLabel
      ? `${props.startupLabel}: ${fallbackModel}`
      : undefined;
  const startupLabel =
    recorded && !props.fallbackWaiting ? undefined : (attempting ?? props.startupLabel);
  const retryPositions = new Map<string, number>();
  for (const pendingSend of pendingSends) {
    if (
      pendingSend.state !== "steering" &&
      chatQueueRetryAction({ ...pendingSend, state: pendingSend.state }, props)
    ) {
      retryPositions.set(pendingSend.id, retryPositions.size + 1);
    }
  }
  const streamGroupOptions = {
    ...sharedMessageRenderOptions,
    branding: props.branding,
    bubbleActivityActive: bubbleActivityGroupKey !== undefined,
    assistant: assistantIdentity,
    startupLabel,
    retryAt: props.retryAt,
    waitingApproval: props.waitingApproval,
    waitingSubagents: subagents.wait
      ? {
          ...subagents.wait,
          startedAt: workingIndicator?.request?.askedAt ?? subagents.wait.startedAt,
        }
      : undefined,
    runningSubagents: subagents.running,
    onOpenSubagents: subagents.listed ? actions.onOpenSubagents : undefined,
    runOutputTokens,
    questionPrompts,
    ...messageDisclosures,
  } satisfies StreamGroupOptions;
  const forkKey = (props.transcriptMetadata ?? props.selectedSession)?.forkSource?.sessionKey;
  const contextVisibility =
    props.sessionKey !== undefined && isChatHomeSession(props.sessionKey, props.mainKey)
      ? "references"
      : forkKey !== undefined && isChatHomeSession(forkKey, props.mainKey)
        ? "hidden"
        : undefined;
  const renderGroupOptions = (item: MessageGroup) => {
    const toggle = (id: string, expanded?: boolean) => toggleToolCardExpanded(id, expanded, item);
    const continuation = continuations.get(item.key);
    return {
      ...sharedMessageRenderOptions,
      pluginToolIcons: props.pluginToolIcons?.forGroup?.(item, chatItems) ?? props.pluginToolIcons,
      messageReactions: props.messageReactions,
      onReact: props.onReact,
      showReasoning,
      showToolCalls: props.showToolCalls,
      inlineCommands: props.inlineCommands,
      activityRunId,
      activityGroupKey,
      bubbleActivityGroupKey,
      isToolMessageExpanded: toolExpanded,
      isToolMessageExplicitlyExpanded: (id) =>
        getExplicitToolExpansion(expandedToolCards, id) === true,
      onToggleToolMessageExpanded: toggle,
      ...messageDisclosures,
      loadFullAssistantMessage: actions.loadFullAssistantMessage ?? undefined,
      getAssistantMessageExpansion: recovery.get,
      onToggleAssistantMessageExpanded: recovery.expand,
      isToolExpanded: (id: string, card?: ToolCard) => toolExpanded(id, card) ?? false,
      onToggleToolExpanded: toggle,
      subagents: subagentActions,
      assistantName: props.assistantName,
      assistantAvatar: assistantIdentity.avatar,
      assistantTextAvatar: assistantIdentity.textAvatar,
      agents: props.agents,
      senderAgentAvatars: props.senderAgentAvatars,
      mainKey: props.mainKey,
      contextVisibility,
      basePath: props.basePath,
      userId: props.userId ?? null,
      ownerChannelSenders: props.ownerChannelSenders,
      userName: props.userName ?? null,
      showOwnSenderName,
      userAvatar: props.userAvatar ?? null,
      onRetryQueuedMessage: actions.onRetryQueuedMessage,
      editingQueuedMessageId: props.editingQueuedMessageId,
      failedMessageEdit: props.failedMessageEdit,
      retryPositions,
      connected: props.connected,
      onDiscardQueuedMessage: actions.onDiscardQueuedMessage,
      onSteerNow: actions.onSteerNow,
      queuedMessageAction: props.queuedMessageAction,
      personActivity: actions.personActivity,
      avatarPlacement,
      contextWindow: threadContextWindow,
      ...transcriptRewindOptions(item, actionProps),
      activeContinuation: continuation
        ? { parts: continuation, options: streamGroupOptions }
        : undefined,
      turnDurations: transcriptChain.runDurations,
      latestAssistant: item.key === latestAssistantItemKey,
      searchResult: searchFiltering,
    } satisfies NativeMessageGroupOptions;
  };
  const workingUsageKey = JSON.stringify([
    runOutputTokens,
    subagents.statusKey,
    presented,
    bubbleActivityGroupKey,
  ]);
  const liveStatusSignature = createLiveStatusSignature(
    workingUsageKey,
    transcriptChain.runDurations,
    latestAssistantItemKey,
    continuations,
    searchFiltering,
  );
  const appliedBranding = currentThemeBranding();
  trackTranscriptRenderDependencies(state, [
    locale,
    props.branding?.mascot,
    props.branding?.brandIcon,
    props.branding?.workingIndicator,
    props.branding?.avatarHat,
    props.branding?.artwork,
    props.branding?.workingPhrases,
    appliedBranding.mascot,
    appliedBranding.brandIcon,
    appliedBranding.workingIndicator,
    appliedBranding.artwork,
    appliedBranding.avatarHat,
    expandedToolCards,
    getExpansionStateVersion(expandedToolCards),
    readerExpandedWork,
    expandedUserMessages,
    getExpansionStateVersion(expandedUserMessages),
    expandedAssistantMessages,
    recovery.revision,
    ...actionDependencies,
    props.sessionKey,
    avatarPlacement,
    props.boardProvider,
    props.boardProvider?.canPinWidgets,
    props.boardProvider?.canPinMcpApps,
    props.fullMessageAgentId,
    Boolean(props.loadFullAssistantMessage),
    showReasoning,
    props.showToolCalls,
    props.inlineCommands,
    props.chatBubbleMode,
    Boolean(props.runActive),
    [...transcriptChain.interruptedRunIds].join(" "),
    activityRunId,
    activityGroupKey,
    Boolean(props.runWorking),
    Boolean(props.runFinalizing),
    startupLabel,
    props.retryAt,
    Boolean(props.waitingApproval),
    props.questionPrompts,
    state.asyncQuestionRevision,
    props.asyncQuestions?.historyKey,
    Boolean(props.autoExpandToolCalls),
    props.assistantName,
    assistantIdentity.avatar,
    assistantIdentity.textAvatar,
    props.currentAgentId,
    props.agents,
    props.senderAgentAvatars,
    props.mainKey,
    contextVisibility,
    props.userId,
    props.ownerChannelSenders,
    props.userName,
    showOwnSenderName,
    props.userAvatar,
    ...channelSenderAvatarMemoKey(props.channelAvatar),
    props.resourceBasePath,
    props.basePath,
    props.sessionPublicOrigin,
    mediaPolicyKey,
    props.assistantAttachmentAuthToken,
    props.mediaOwner,
    props.mediaReadAllowed,
    props.connectionEpoch,
    props.canvasPluginSurfaceUrl,
    props.embedSandboxMode ?? "scripts",
    props.allowExternalEmbedUrls ?? false,
    props.linkFavicons,
    props.fetchLinkFavicon,
    props.pluginToolIcons,
    threadContextWindow,
    Boolean(props.onSetReply),
    props.messageReactions,
    props.onReact,
    Boolean(props.asyncQuestions?.submit),
    Boolean(props.onRetryQueuedMessage),
    props.editingQueuedMessageId,
    props.failedMessageEdit?.onEdit,
    ...(props.failedMessageEdit?.ids ?? []),
    ...retryPositions.keys(),
    props.connected,
    Boolean(props.onDiscardQueuedMessage),
    Boolean(props.onSteerNow),
    props.queuedMessageAction?.id,
    props.queuedMessageAction?.label,
    props.queuedMessageAction?.onAction,
    props.queuedMessageAction?.onDiscard,
    props.replyMessageAccess?.navigationId ?? "",
  ]);
  transcript.entryAnimations.project(chatItems);
  transcript.syncMessageRows(messageRowKeysById, transcriptMessageKeys, {
    messages: props.messages,
    search: search.open ? { query: search.query.trim(), empty: noSearchHistoryRows } : null,
  });
  const contentRows: PlacedContentRow[] = [];
  const appendContent = (key: string, content: NativeTranscriptView, after?: string | null) =>
    contentRows.push({
      kind: "content",
      key,
      content: new GuardedTranscriptItem([content], content),
      after,
    });
  for (const { afterMessageId, content } of realtimeConversation.blocks()) {
    appendContent(
      afterMessageId === undefined ? "realtime-talk" : `realtime-talk:${afterMessageId ?? ""}`,
      content,
      afterMessageId ? messageRowKeysById.get(afterMessageId) : afterMessageId,
    );
  }
  if (subagents.wait && !subagents.placedWait && !searchFiltering) {
    appendContent("waiting-subagents", {
      kind: "wait",
      sessionKey: props.sessionKey,
      wait: subagents.wait,
      options: streamGroupOptions,
    });
  }
  if (yieldWaitReasons?.includes("background-command")) {
    appendContent("waiting-background-process", {
      kind: "status",
      reason: "background-command",
    });
  }
  if (yieldWaitReasons?.includes("message")) {
    appendContent("waiting-message", { kind: "status", reason: "message" });
  }
  if (props.typingActors?.length) {
    appendContent("presence:typing", {
      kind: "typing",
      actors: props.typingActors,
      avatarPlacement,
      overflow: props.typingOverflow,
    });
  }
  const tail = rows.at(-1);
  const next = props.queue[0];
  const waitingLocally =
    next &&
    !next.queueMode &&
    !next.localCommandName &&
    !next.sendError &&
    (!next.sendState || next.sendState === "waiting-idle");
  if (
    (!props.runWorking || props.runFinalizing) &&
    !props.fallbackRunError &&
    !searchFiltering &&
    tail?.kind === "item" &&
    tail.item.kind === "agent-run-frame" &&
    (tail.item.outcome.kind === "completed" ||
      (tail.item.outcome.kind === "active" && props.runFinalizing)) &&
    (waitingLocally ||
      props.pendingInputs?.some(
        (input) =>
          input.queued &&
          input.state === "queued" &&
          !input.steerNow &&
          !input.paused &&
          !input.stuck &&
          isRealUserInput(input.message),
      ))
  ) {
    if (state.queuedReply?.key !== tail.key) {
      const indicator = transcript.messageElements.workingIndicators.values().next().value;
      const row = indicator?.closest<HTMLElement>(".chat-virtual-row");
      state.queuedReply =
        row?.dataset.virtualRowKey === tail.key
          ? { key: tail.key, height: row.getBoundingClientRect().height }
          : undefined;
    }
  } else {
    state.queuedReply = undefined;
  }
  const transcriptRows = projectTranscriptRows(
    tail && state.queuedReply
      ? rows.with(rows.length - 1, { ...tail, minHeight: state.queuedReply.height })
      : rows,
    contentRows,
    !searchFiltering,
  );
  const renderDependencies = createTranscriptRenderDependencies(
    state.transcriptRenderDependencies,
    (item) => {
      const groups = chatItemGroups(item);
      const hasTools = groups.some((group) =>
        group.messages.some(({ message }) => extractToolCardsCached(message).length > 0),
      );
      const readsRoster = hasTools || groups.some(groupReadsHandoffRoster);
      const hasQuestions =
        asyncQuestions &&
        groups.some((group) => group.messages.some(({ message }) => readAsyncQuestions(message)));
      return [
        liveStatusSignature(item),
        item.kind === "stream" || item.key === liveItem?.key ? resolveLiveStream : undefined,
        ...transcriptContextDependencies(item, loadedReplySources, props, presented),
        hasQuestions ? asyncQuestions : undefined,
        hasQuestions ? asyncQuestions.drafts : undefined,
        hasQuestions ? asyncQuestionGeneration : undefined,
        hasTools ? presented : undefined,
        hasTools ? sharedMessageRenderOptions.toolMessageSource : undefined,
        hasTools ? props.retainGroupedToolOutput : undefined,
        readsRoster ? subagents.rowsKey : undefined,
        hasTools ? recordedStopNamesKey : undefined,
        hasTools
          ? groups
              .flatMap((group) =>
                group.messages.flatMap(({ message }) =>
                  extractToolCardsCached(message).map(
                    (card) => contextGrowth.get(card.callId ?? "")?.tokens,
                  ),
                ),
              )
              .join(",")
          : undefined,
      ];
    },
  );
  const renderItem = guardChatRenderItems(renderDependencies, (item) => {
    if (item.kind === "system-event-group") {
      return { kind: "system-events", item };
    }
    if (item.kind === "group") {
      return { kind: "group", group: item, options: renderGroupOptions(item) };
    }
    if (item.kind === "stream-run" || item.kind === "question") {
      return item.kind === "question"
        ? { kind: "stream", parts: [item], options: { questionPrompts } }
        : { kind: "stream", parts: item.parts, options: streamGroupOptions };
    }
    if (item.kind === "work-group") {
      const workExpanded = isWorkExpanded(item.key);
      return {
        kind: "work",
        item,
        options: {
          expanded: workExpanded,
          bubbleMode: props.chatBubbleMode === true && !searchFiltering,
          onToggle: () => toggleToolCardExpanded(item.key, workExpanded),
        },
      };
    }
    if (item.kind === "activity-run") {
      const firstGroup = item.groups[0];
      if (!firstGroup) {
        return undefined;
      }
      return {
        kind: "activity",
        groups: item.groups,
        options: renderGroupOptions(firstGroup),
        presentation: "standalone",
      };
    }
    if (item.kind === "agent-run-frame") {
      return {
        kind: "frame",
        frame: item,
        options: {
          basePath: props.basePath,
          sessionPublicOrigin: props.sessionPublicOrigin,
          streamOptions: streamGroupOptions,
          renderGroupOptions,
          partDependencies: renderDependencies,
          isWorkExpanded,
          onToggleWork: toggleToolCardExpanded,
        },
      };
    }
    if (item.kind === "divider") {
      return { kind: "divider", item };
    }
    if (item.kind === "notice") {
      return {
        kind: "notice",
        item,
        modelCatalog: props.modelCatalog,
        presented,
        onPermissionRetry: actions.onPermissionRetry,
        onOpenHelper: item.helperSessionKey ? subagentActions.onOpenSession : undefined,
        recovery: props,
      };
    }
    return undefined;
  });
  state.transcriptRenderContext.threadMediaMessages = snapshot.threadMediaMessages;
  state.transcriptRenderContext.onSetReply = props.onSetReply;
  state.transcriptRenderContext.onOpenReply = (replyToId) => {
    const targetChain = searchFiltering
      ? projectTranscriptChain(
          buildCachedChatItems({ ...chatItemsInput, searchOpen: false, searchQuery: undefined }),
          {
            ...transcriptChainOptions,
            searchActive: false,
            session: activeSession,
          },
        )
      : transcriptChain;
    const targetSources =
      targetChain === transcriptChain
        ? loadedReplySources
        : projectTranscriptIndex(targetChain, expandedToolCards, props, readerExpandedWork)
            .loadedReplySources;
    const loaded = targetSources.has(replyToId);
    if (loaded) {
      expandReplyTargetWork(targetChain.transcriptItems, expandedToolCards, replyToId);
    }
    if (searchFiltering) {
      state.search.close();
    }
    if (props.replyMessageAccess) {
      props.replyMessageAccess.open(replyToId);
    } else if (loaded) {
      if (searchFiltering) {
        queueMicrotask(() => transcript.revealMessage(replyToId));
      } else {
        transcript.revealMessage(replyToId);
      }
    }
  };
  const renderRow = (row: TranscriptRow<SystemEventRenderItem>) =>
    row.kind === "item"
      ? renderItem(row.key === liveItem?.key ? liveItem : row.item)
      : (contentRows.find((content) => content.key === row.key)?.content ?? row.content);
  const announcementMediaOptions = {
    sessionKey: props.sessionKey,
    agentId: props.currentAgentId ?? props.fullMessageAgentId,
    policyKey: mediaPolicyKey,
    connectionEpoch: props.connectionEpoch,
    resourceBasePath: props.resourceBasePath,
    authToken: props.assistantAttachmentAuthToken,
  };
  const parkedAvailability = createParkedProjection(
    () => readLocalAttachmentAvailabilitySettlement(announcementMediaOptions),
    () => {
      const transcriptVisible = props.transcriptVisible ?? true;
      const panePresented =
        typeof transcriptVisible === "object" ? transcriptVisible.isPresented() : transcriptVisible;
      return panePresented && visible()();
    },
  );
  let syncedSettledStreamAnnounce: boolean | undefined;
  let syncedSettledStreamAvailabilityVersion: number | undefined;
  return {
    isDirectThread,
    positionIndex: showLoadingSkeleton
      ? { markers: [], markerIdsByMessageId: new Map() }
      : {
          ...positionIndex,
          resolveLiveMessage: (message: unknown) =>
            message === transcriptChain.live?.message
              ? (live().prepared?.message ?? message)
              : message,
        },
    isEmpty,
    noSearchMatches: () =>
      noSearchHistoryRows && (transcriptItems.length === 0 || liveReplyMissesSearch()),
    isLoading,
    showLoadingSkeleton,
    searchOpen: search.open,
    syncAnnouncement: () => {
      const announce =
        props.announceTranscript !== false && !search.open && !props.loading && !props.restoring;
      const availabilitySettlement = parkedAvailability();
      const localAvailabilityVersion = availabilitySettlement.version;
      if (
        syncedSettledStreamAnnounce === announce &&
        syncedSettledStreamAvailabilityVersion === localAvailabilityVersion &&
        liveStreamKey !== undefined &&
        !transcript.needsLiveStreamProse(liveStreamKey)
      ) {
        return;
      }
      const shouldReadLive =
        liveStreamKey !== undefined && transcript.needsLiveStreamProse(liveStreamKey);
      const currentLive = shouldReadLive ? live().part : undefined;
      const announcementChain = searchFiltering
        ? projectTranscriptChain(snapshot.unfilteredItems, {
            ...transcriptChainOptions,
            searchActive: false,
            session: activeSession,
          })
        : transcriptChain;
      transcript.syncAnnouncement(
        {
          reply: latestTranscriptAnnouncement(
            announcementChain.collapsedItems,
            searchFiltering ? undefined : liveItem,
            activeSession?.createdSurface === "side-chat",
            currentLive
              ? (streamPart) =>
                  currentLive.key === streamPart.key ? currentLive.text : streamPart.text
              : undefined,
            announcementMediaOptions,
          ),
          fallback: announcementChain.fallback,
          attempt:
            attempting && fallbackModel && props.runId
              ? { runId: props.runId, model: fallbackModel, text: attempting }
              : undefined,
          saved,
          messages: props.messages,
          mediaOptions: announcementMediaOptions,
          availabilitySettlement,
          sideChat: activeSession?.createdSurface === "side-chat",
          resolveProjectedMessage: (partKey) =>
            findProjectedMessageByKey(announcementChain.collapsedItems, partKey),
        },
        announce,
      );
      if (liveStreamKey !== undefined && !transcript.needsLiveStreamProse(liveStreamKey)) {
        syncedSettledStreamAnnounce = announce;
        syncedSettledStreamAvailabilityVersion = localAvailabilityVersion;
      } else {
        syncedSettledStreamAnnounce = undefined;
        syncedSettledStreamAvailabilityVersion = undefined;
      }
    },
    renderRows: (header: TranscriptHeader | null = null) => {
      transcript.layout.ready = !props.loading;
      return transcript.render(
        transcriptRows,
        renderRow,
        props.announceTranscript !== false && !search.open && !props.loading && !props.restoring,
        header,
        props.transcriptVisible ?? true,
        props.applicationContext,
      );
    },
  };
}
