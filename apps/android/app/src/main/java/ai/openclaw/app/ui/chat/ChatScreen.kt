package ai.openclaw.app.ui.chat

import ai.openclaw.app.DesktopCommandPresentation
import ai.openclaw.app.GatewayApprovalKind
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewayExecApprovalSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.PendingAssistantAutoSend
import ai.openclaw.app.ProviderAuthController
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatBrowserTab
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatConnectorCatalog
import ai.openclaw.app.chat.ChatDraftAccess
import ai.openclaw.app.chat.ChatFastMode
import ai.openclaw.app.chat.ChatFollowUpMode
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageCost
import ai.openclaw.app.chat.ChatModelFailure
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.chat.ChatWorkspaceConflict
import ai.openclaw.app.chat.OUTBOX_RENAME_CHANGED_ERROR
import ai.openclaw.app.chat.OUTBOX_RENAME_UNVERIFIED_ERROR
import ai.openclaw.app.chat.VoiceNoteRecorderState
import ai.openclaw.app.chat.answerableQuestionIds
import ai.openclaw.app.chat.chatMessagePeers
import ai.openclaw.app.chat.chatOutboxQueueFailureText
import ai.openclaw.app.chat.chatPlacementBlocksSend
import ai.openclaw.app.chat.connectorAllowed
import ai.openclaw.app.chat.desktopHandoffQuestion
import ai.openclaw.app.chat.draftAccess
import ai.openclaw.app.chat.isTranscriptOnlyOpenClawAssistant
import ai.openclaw.app.chat.isUnsavedLocalChat
import ai.openclaw.app.chat.questionsForSession
import ai.openclaw.app.chat.queuedRenameTitle
import ai.openclaw.app.chat.resolveChatComposerOwner
import ai.openclaw.app.chat.resolveGatewayDefaultAgentId
import ai.openclaw.app.currentAppLanguage
import ai.openclaw.app.gatewayConnectionStatusForDisplay
import ai.openclaw.app.i18n.joinedNativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.operatorScopesAllowAdmin
import ai.openclaw.app.operatorScopesAllowRead
import ai.openclaw.app.operatorScopesAllowWrite
import ai.openclaw.app.providerDisplayName
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import ai.openclaw.app.selectedChatModelSendBlockingReason
import ai.openclaw.app.ui.FoldAwareMenuItem
import ai.openclaw.app.ui.ProviderSignInDialog
import ai.openclaw.app.ui.SessionActions
import ai.openclaw.app.ui.TabletopPaneBounds
import ai.openclaw.app.ui.agentPickerState
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.LARGE_FONT_SCALE
import ai.openclaw.app.ui.findCommandApproval
import ai.openclaw.app.ui.foldAwareSheet
import ai.openclaw.app.ui.rememberWindowDisplayFeatureState
import ai.openclaw.app.ui.sessionMenuItems
import ai.openclaw.app.ui.settingsGatewayName
import ai.openclaw.app.ui.sidebarAttentionSessionKey
import ai.openclaw.app.ui.voiceGatewayName
import android.os.SystemClock
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.window.layout.DisplayFeature
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.Locale
import kotlin.math.roundToInt

/** Returns a pending assistant prompt only when chat can accept it immediately. */
internal fun resolvePendingAssistantAutoSend(
  pending: PendingAssistantAutoSend?,
  currentOwner: ChatComposerOwner,
  healthOk: Boolean,
  pendingRunCount: Int,
): PendingAssistantAutoSend? {
  val queued = pending ?: return null
  if (queued.prompt.isBlank() || queued.owner != currentOwner) return null
  if (!healthOk || pendingRunCount > 0) return null
  return queued
}

private data class ChatProviderSignIn(
  val controller: ProviderAuthController,
  val provider: String?,
  val returnToPicker: Boolean,
)

private data class OpenedPullRequest(
  val reference: String,
  val options: Boolean = false,
)

private class ChatBranchOpening(
  val session: ChatModelPickerSession,
  val selectionGeneration: Long,
)

/** Full chat surface that wires MainViewModel state to messages, attachments, voice, and composer actions. */
@Composable
internal fun ChatScreen(
  viewModel: MainViewModel,
  talkActive: Boolean,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onOpenDashboard: (String) -> Unit,
  onOpenGatewaySettings: () -> Unit,
  onOpenProvidersModels: () -> Unit = onOpenGatewaySettings,
  chatUnobscured: Boolean = true,
  tabletopPanes: TabletopPaneBounds? = null,
  features: List<DisplayFeature> = emptyList(),
  offlineNotice: ChatOfflineNoticeKind,
  onOpenSessions: () -> Unit = {},
  sessionActions: SessionActions? = null,
  onOpenChatInfo: (() -> Unit)? = null,
  onOpenAutomation: (String) -> Unit = {},
  onOpenAgents: () -> Unit = {},
) {
  val talkEntry = rememberTalkEntry(viewModel, onOpenConnection = onOpenGatewaySettings)
  val sideChat by viewModel.sideChat.collectAsState()
  val talkSetupCheck by viewModel.talkSetupCheck.collectAsState()
  val messages by viewModel.chatMessages.collectAsState()
  val displayOptions by viewModel.chatDisplayOptions.collectAsState()
  val sideAnswers by viewModel.chatSideAnswers.collectAsState()
  val messageReactions by viewModel.chatMessageReactions.collectAsState()
  val canReact by viewModel.chatCanReact.collectAsState()
  val reactionViewerId by viewModel.chatReactionViewerId.collectAsState()
  val readerId by viewModel.chatReaderId.collectAsState()
  val browserTabs = remember(messages) { chatBrowserTabs(messages) }
  val turnBrowserTabs = remember(messages) { chatTurnBrowserTabs(messages) }
  val turnAutomations = remember(messages) { chatTurnAutomations(messages) }
  val controlPage by viewModel.gatewayControlPage.collectAsState()
  val inboundMediaBasePath by viewModel.gatewayMediaBasePath.collectAsState()
  val embedScriptsAllowed by viewModel.gatewayAllowsEmbedScripts.collectAsState()
  val historyLoading by viewModel.chatHistoryLoading.collectAsState()
  val historyAccess by viewModel.chatHistoryAccess.collectAsState()
  val historyPaging by viewModel.chatHistoryPaging.collectAsState()
  val sessionCreating by viewModel.chatSessionCreating.collectAsState()
  val errorText by viewModel.chatError.collectAsState()
  val errorOffersRefresh by viewModel.chatErrorOffersRefresh.collectAsState()
  val modelFailure by viewModel.chatModelFailure.collectAsState()
  val modelDiscoveryRetrying by viewModel.chatModelDiscoveryRetrying.collectAsState()
  val refreshChat: () -> Unit = {
    viewModel.refreshChat()
    viewModel.refreshChatSessions(limit = 100)
  }
  val talkStatusText by viewModel.talkModeStatusText.collectAsState()
  val talkMicrophoneMuted by viewModel.talkMicrophoneMuted.collectAsState()
  val pendingRunCount by viewModel.pendingRunCount.collectAsState()
  val selectedActiveRun by viewModel.chatSelectedActiveRunPresentation.collectAsState()
  val healthOk by viewModel.chatHealthOk.collectAsState()
  val photoHealthState by viewModel.chatPhotoHealthState.collectAsState()
  val gatewayConnectionDisplay by viewModel.gatewayConnectionDisplay.collectAsState()
  val operatorScopes by viewModel.operatorScopes.collectAsState()
  val permissionSettingsAvailable by viewModel.chatPermissionSettingsAvailable.collectAsState()
  val canWriteSessionSettings = operatorScopesAllowWrite(operatorScopes)
  val canAdminSessionSettings = operatorScopesAllowAdmin(operatorScopes)
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  val sessionKey by viewModel.chatSessionKey.collectAsState()
  val selectionGeneration by viewModel.chatSelectionGeneration.collectAsState()
  val gatewayCatalogRevision by viewModel.gatewayCatalogRevision.collectAsState()
  val sessionDiffAvailable by viewModel.sessionDiffAvailable.collectAsState()
  val sessionOwnerAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val gatewayDefaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val gatewayComposerDefaultAgentOwner by viewModel.gatewayComposerDefaultAgentOwner.collectAsState()
  val gatewayAgents by viewModel.gatewayAgents.collectAsState()
  val thinkingLevel by viewModel.chatThinkingLevel.collectAsState()
  val thinkingLevelSelection by viewModel.chatThinkingLevelSelection.collectAsState()
  val streamingAssistant by viewModel.chatStreamingAssistant.collectAsState()
  val refreshingReplies by viewModel.chatRefreshingReplies.collectAsState()
  val toolActivities by viewModel.chatToolActivities.collectAsState()
  val questions by viewModel.chatQuestions.collectAsState()
  val approvalInbox by viewModel.execApprovalInbox.collectAsState()
  val sessions by viewModel.chatSessions.collectAsState()
  val swarmGroups by viewModel.chatSwarmGroups.collectAsState()
  val subagentRoster by viewModel.chatSubagents.collectAsState()
  val sessionBranches by viewModel.chatSessionBranches.collectAsState()
  val sessionBranchesLoading by viewModel.chatSessionBranchesLoading.collectAsState()
  val sessionBranchSwitching by viewModel.chatSessionBranchSwitching.collectAsState()
  val chatCommands by viewModel.chatCommands.collectAsState()
  val chatDraft by viewModel.chatDraft.collectAsState()
  val chatShareDrafts by viewModel.chatShareDrafts.collectAsState()
  val pendingAssistantAutoSend by viewModel.pendingAssistantAutoSend.collectAsState()
  val assistantAutoSendInFlight by viewModel.assistantAutoSendInFlight.collectAsState()
  val outboxItems by viewModel.chatOutboxItems.collectAsState()
  val admittingMessageId by viewModel.chatAdmittingMessageId.collectAsState()
  val outboxPresentationRestored by viewModel.chatOutboxPresentationRestored.collectAsState()
  val messageSpeechState by viewModel.chatMessageSpeech.collectAsState()
  val modelCatalog by viewModel.chatModelCatalog.collectAsState()
  val selectedModelRef by viewModel.chatSelectedModelRef.collectAsState()
  val pendingSessionSettingsKeys by viewModel.chatPendingSessionSettingsKeys.collectAsState()
  val micEnabled by viewModel.micEnabled.collectAsState()
  val micIsListening by viewModel.micIsListening.collectAsState()
  val micCooldown by viewModel.micCooldown.collectAsState()
  val talkModeEnabled by viewModel.talkModeEnabled.collectAsState()
  val talkModeListening by viewModel.talkModeListening.collectAsState()
  val inlineMediaPlaybackBlocked = messageSpeechState?.isActive == true || talkModeEnabled || talkModeListening
  val thinkingSupported =
    chatThinkingSupported(
      selection = thinkingLevelSelection,
      fallbackSupported = thinkingSupportedForSelection(selectedModelRef, modelCatalog),
    )
  val contextUsage = resolveChatContextUsage(sessionKey = sessionKey, mainSessionKey = mainSessionKey, sessions = sessions)
  val activeSession =
    sessions.firstOrNull {
      isActiveSessionChoice(
        choiceKey = it.key,
        sessionKey = sessionKey,
        mainSessionKey = mainSessionKey,
      )
    }
  val selectedCatalogModel = modelCatalog.firstOrNull { it.providerQualifiedRef() == selectedModelRef }
  val snackbar = remember { SnackbarHostState() }
  val workRunning = selectedActiveRun.count > 0 || activeSession?.hasActiveSubagentRun == true
  val taskProgress = rememberChatTaskProgress(viewModel, workRunning, writable = canWriteSessionSettings, snackbar)
  val goal = rememberChatGoal(viewModel, activeSession, gatewayConnectionDisplay.isConnected, workRunning, writable = canWriteSessionSettings)
  val fastMode = (activeSession?.effectiveFastMode ?: activeSession?.fastMode ?: selectedCatalogModel?.effectiveFastMode ?: ChatFastMode.Off).isEnabled
  val modelSelectionLocked = activeSession?.modelSelectionLocked == true
  val permissionModePending = activeSession?.permissionModePending == true
  val sessionSettingsPending = sessionKey in pendingSessionSettingsKeys
  val gatewayProblemMessage = gatewayConnectionDisplay.problem?.message?.takeIf { it.isNotBlank() }
  val pairedGateways by viewModel.pairedGateways.collectAsState()
  val connectionNotice = if (healthOk) ChatOfflineNoticeKind.None else offlineNotice
  val offlineStatus = gatewayConnectionStatusForDisplay(gatewayProblemMessage ?: gatewayConnectionDisplay.statusText)
  val gatewayOffline = !gatewayConnectionDisplay.isConnected
  val effectiveGatewayDefaultAgentId =
    resolveGatewayDefaultAgentId(activeGatewayStableId, gatewayDefaultAgentId, gatewayComposerDefaultAgentOwner)
  val sessionAgentId = resolveAgentIdFromMainSessionKey(sessionKey) ?: sessionOwnerAgentId ?: effectiveGatewayDefaultAgentId ?: "main"
  LaunchedEffect(activeGatewayStableId, sessionKey, selectionGeneration, sessionAgentId, gatewayConnectionDisplay.isConnected, sideChat) {
    talkEntry.onSelectionChanged(gatewayConnectionDisplay.isConnected)
  }
  val composerOwner =
    resolveChatComposerOwner(
      gatewayStableId = activeGatewayStableId,
      gatewayDefaultAgentId = sessionOwnerAgentId ?: gatewayDefaultAgentId,
      lastVerifiedOwner = if (sessionOwnerAgentId == null) gatewayComposerDefaultAgentOwner else null,
      sessionKey = sessionKey,
      mainSessionKey = mainSessionKey,
    )
  val suggestions by viewModel.chatSuggestions.collectAsState()
  val suggestion = rememberChatSuggestion(viewModel, activeSession, composerOwner, gatewayConnectionDisplay.isConnected, workRunning)
  val currentSessionOutboxItems =
    outboxItemsForSession(
      items = outboxItems,
      sessionKey = sessionKey,
      mainSessionKey = mainSessionKey,
      ownerAgentId = composerOwner.agentId,
      messages = messages,
    )
  val stoppableUploadIds by viewModel.chatStoppableUploadIds.collectAsState()
  val lastDisconnectedReply by viewModel.chatDisconnectedReply.collectAsState()
  val disconnectedReply = lastDisconnectedReply?.takeIf { it.owner == composerOwner && !healthOk }

  // A longer outage has its own panel with ways to fix the connection.
  val replyInterrupted = disconnectedReply != null && offlineNotice != ChatOfflineNoticeKind.Panel
  var openDelivery by remember(composerOwner) { mutableStateOf<ChatOutboxItem?>(null) }
  val sendingMessageIds = remember(outboxItems) { chatSendingMessageIds(outboxItems) }
  val steeringMessages =
    remember(outboxItems, messages, sessionKey, mainSessionKey, composerOwner) {
      chatSteeringMessages(outboxItemsForSession(outboxItems, sessionKey, mainSessionKey, composerOwner.agentId), messages)
    }
  val renameWarnings =
    buildMap {
      for (item in currentSessionOutboxItems) {
        if (item.status != ChatOutboxStatus.Failed) continue
        val title = queuedRenameTitle(item.text) ?: continue
        val warning =
          when (item.lastError) {
            OUTBOX_RENAME_CHANGED_ERROR -> nativeText("This chat’s name changed while you were offline. Rename to “\$title”?", title)
            OUTBOX_RENAME_UNVERIFIED_ERROR -> nativeText("Couldn’t check the previous chat name. Rename to “\$title”?", title)
            else -> continue
          }
        put(item.id, warning)
      }
    }
  var providerSignIn by remember { mutableStateOf<ChatProviderSignIn?>(null) }

  fun openProviderSignIn(
    provider: String?,
    returnToPicker: Boolean,
  ) {
    val controller = viewModel.createProviderAuthController(composerOwner)
    if (controller != null) providerSignIn = ChatProviderSignIn(controller, provider, returnToPicker) else onOpenProvidersModels()
  }
  LaunchedEffect(composerOwner, selectionGeneration) {
    providerSignIn?.controller?.close()
    providerSignIn = null
  }
  val belongsToChat = { approval: GatewayExecApprovalSummary ->
    val key = approval.sessionKey?.takeIf { it.isNotBlank() }
    approval.kind == GatewayApprovalKind.Exec && key != null &&
      sidebarAttentionSessionKey(key, approval.agentId ?: effectiveGatewayDefaultAgentId) == sidebarAttentionSessionKey(sessionKey, sessionAgentId)
  }
  val pendingApproval = approvalInbox.approvals.firstOrNull(belongsToChat)
  val approvalRecords = approvalInbox.records.filter { belongsToChat(it.request) }
  var reviewedApproval by rememberSaveable(composerOwner.sessionKey) { mutableStateOf<String?>(null) }
  var automaticReview by remember(composerOwner) { mutableStateOf<ChatCommandReceipt.Automatic?>(null) }
  var reviewedConflict by remember(composerOwner) { mutableStateOf<ChatWorkspaceConflict?>(null) }
  val dismissedConflicts by viewModel.dismissedWorkspaceConflicts.collectAsState()
  val workspaceStarts by viewModel.chatWorkspaceStarts.collectAsState()
  val workspaceBlocksSend = chatPlacementBlocksSend(activeSession?.placement, activeSession?.sessionId?.let(workspaceStarts::get))
  val activeAgentId = sessionAgentId
  val activeAgent = gatewayAgents.firstOrNull { it.id == activeAgentId }
  val activeSessionTitle = chatHeaderSessionTitle(activeSession) { nativeString("New chat") }
  val workspaceGit = activeAgent?.workspaceGit == true
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val lifecycleState by lifecycleOwner.lifecycle.currentStateFlow.collectAsState()
  val resolver = context.applicationContext.contentResolver
  val scope = rememberCoroutineScope()
  val gatewayHandoff by viewModel.gatewayConnectionHandoff.collectAsState()
  // Keep stale rendered owners disabled until all presentation flows catch up to the runtime.
  val composerOwnerReady = !gatewayHandoff.pending && viewModel.isCurrentChatComposerOwner(composerOwner)
  val sessionQuestions = questionsForSession(questions, sessionKey, mainSessionKey, activeAgentId)
  val desktopQuestions = sessionQuestions.filter { it.desktopHandoffQuestion() != null }
  var desktopPromptOwner by remember(composerOwner, controlPage) { mutableStateOf<Any?>(null) }
  var dismissedDesktopOwners by remember(composerOwner, controlPage) { mutableStateOf<Set<Any>>(emptySet()) }
  val foreground = lifecycleState.isAtLeast(Lifecycle.State.RESUMED)
  val captureMode by viewModel.voiceCaptureMode.collectAsState()
  val talkFailure by viewModel.talkFailureNotice.collectAsState()
  val canPresentDesktop = foreground && composerOwnerReady && chatUnobscured && talkEntry.allowsDesktop(captureMode, talkFailure)
  val acceptsDesktopCommand = composerOwnerReady && chatUnobscured && gatewayConnectionDisplay.isConnected
  var presentedDesktopCommand by remember(composerOwner, controlPage, selectionGeneration, acceptsDesktopCommand) {
    mutableStateOf<DesktopCommandPresentation?>(null)
  }
  LaunchedEffect(composerOwner, controlPage, desktopQuestions, canPresentDesktop) {
    val owners = desktopQuestions.map { it.promptOwner }.toSet()
    dismissedDesktopOwners = dismissedDesktopOwners.intersect(owners)
    if (desktopPromptOwner !in owners) desktopPromptOwner = null
    if (canPresentDesktop && desktopPromptOwner == null && presentedDesktopCommand == null) {
      desktopPromptOwner = desktopQuestions.firstOrNull { it.promptOwner !in dismissedDesktopOwners }?.promptOwner
    }
  }
  LaunchedEffect(lifecycleOwner, composerOwner, controlPage, selectionGeneration, acceptsDesktopCommand) {
    if (!acceptsDesktopCommand) return@LaunchedEffect
    lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
      try {
        viewModel.desktopCommands.collect { intent ->
          if (intent.page === controlPage && intent.selectionGeneration == selectionGeneration &&
            intent.agentId == composerOwner.agentId && viewModel.isCurrentChatSelection(composerOwner, intent.selectionGeneration)
          ) {
            presentedDesktopCommand = intent.takeIf { it.open }
            if (!intent.open) desktopPromptOwner?.let { dismissedDesktopOwners = dismissedDesktopOwners + it }
            desktopPromptOwner = null
          }
        }
      } finally {
        presentedDesktopCommand = null
      }
    }
  }
  presentedDesktopCommand?.takeIf { canPresentDesktop }?.let { intent ->
    key(intent.id) {
      ChatDesktopCommand(
        sourceID = intent.sourceID ?: return@let,
        page = controlPage,
        connected = gatewayConnectionDisplay.isConnected,
        foreground = foreground,
        onDismiss = { if (presentedDesktopCommand === intent) presentedDesktopCommand = null },
      )
    }
  }
  desktopQuestions.firstOrNull { it.promptOwner === desktopPromptOwner }?.takeIf { canPresentDesktop }?.let { prompt ->
    key(prompt.promptOwner) {
      ChatDesktopHandoff(
        prompt = prompt,
        page = controlPage,
        connected = gatewayConnectionDisplay.isConnected,
        foreground = foreground,
        onDismiss = {
          if (desktopPromptOwner === prompt.promptOwner) {
            dismissedDesktopOwners = dismissedDesktopOwners + prompt.promptOwner
            desktopPromptOwner = null
          }
        },
        onDraftChanged = viewModel::updateChatQuestionDraft,
        onSubmit = { expected, answers ->
          if (lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && viewModel.isCurrentChatComposerOwner(composerOwner)) {
            viewModel.resolveChatQuestion(expected, answers)
          }
        },
        onSkip = { expected ->
          if (lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) && viewModel.isCurrentChatComposerOwner(composerOwner)) {
            viewModel.skipChatQuestion(expected)
          }
        },
      )
    }
  }
  val composerState = remember(viewModel) { viewModel.chatComposerState }
  val inputDrafts = composerState.textDrafts
  val chatPeople by viewModel.chatPeople.collectAsState()
  ChatPeoplePresence(viewModel, composerOwner, activeSession?.sessionId, visible = foreground && composerOwnerReady) { inputDrafts[composerOwner] }
  val imagePickerOwnerCheckpoint =
    rememberSaveable(saver = ChatComposerMediaCheckpoint.Saver) { ChatComposerMediaCheckpoint() }
  val filePickerOwnerCheckpoint =
    rememberSaveable(saver = ChatComposerMediaCheckpoint.Saver) { ChatComposerMediaCheckpoint() }
  val voiceNoteCommitCheckpoint = remember { ChatComposerMediaCheckpoint() }
  var reopenAdd by remember(composerOwner) { mutableStateOf(false) }
  val captureCamera = rememberChatCameraCapture(viewModel, composerOwner, mainSessionKey, onBack = { reopenAdd = true })
  val replies by composerState.replies.targets.collectAsState()
  var originalRequest by remember(composerOwner) { mutableStateOf<ChatOriginalRequest?>(null) }
  val attachmentsByOwner by composerState.attachments.collectAsState()
  val attachments = attachmentsByOwner[composerOwner].orEmpty()
  val sendStates by composerState.sendStates.collectAsState()
  val attachmentNotices by composerState.attachmentNotices.collectAsState()
  val shareReviews by composerState.shareReviews.collectAsState()
  val shareOwnerRevision by viewModel.chatShareDraftOwnerRevision.collectAsState()
  val chatShareDraft =
    remember(chatShareDrafts, composerOwner, mainSessionKey, shareOwnerRevision) {
      chatShareDrafts.firstOrNull { draft ->
        viewModel.chatShareDraftTargetsOwner(draft.id, composerOwner, mainSessionKey)
      }
    }
  val shareStaging =
    composerState.isImporting(composerOwner) ||
      chatShareDraft?.let { viewModel.chatShareDraftTargetsOwner(it.id, composerOwner, mainSessionKey) } == true
  val pendingSendAdmissionIds = sendStates[composerOwner]?.pendingAdmissionIds.orEmpty()
  val currentPickerOwner by rememberUpdatedState(composerOwner)
  val currentPickerMainSessionKey by rememberUpdatedState(mainSessionKey)
  val sendInFlight = composerOwner in sendStates

  fun canChangeThinking() =
    operatorScopesAllowWrite(viewModel.operatorScopes.value) &&
      chatThinkingSupported(
        selection = viewModel.chatThinkingLevelSelection.value,
        fallbackSupported = thinkingSupportedForSelection(viewModel.chatSelectedModelRef.value, viewModel.chatModelCatalog.value),
      )

  fun canChangeModel() = viewModel.gatewayConnectionDisplay.value.isConnected && operatorScopesAllowWrite(viewModel.operatorScopes.value)

  val modelPicker =
    rememberChatPicker(viewModel) {
      canChangeModel() || canChangeThinking()
    }
  val accessPicker = rememberChatPicker(viewModel) { canChangeModel() }
  val skillPicker = rememberChatPicker(viewModel) { true }
  val connectorPicker =
    rememberChatPicker(viewModel) {
      viewModel.gatewayConnectionDisplay.value.isConnected && operatorScopesAllowRead(viewModel.operatorScopes.value)
    }
  val connectorCatalog by viewModel.chatConnectors.collectAsState()
  var connectorsFromAccess by remember { mutableStateOf(false) }
  val contextPicker =
    rememberChatPicker(viewModel) {
      viewModel.gatewayConnectionDisplay.value.isConnected && operatorScopesAllowRead(viewModel.operatorScopes.value)
    }

  val attachmentPicker = rememberChatPicker(viewModel)
  val sendOptions = rememberChatPicker(viewModel)
  var composerAnchor by remember { mutableStateOf<LayoutCoordinates?>(null) }
  val branchPicker = rememberChatPicker(viewModel)
  var branchOpening by remember(branchPicker) { mutableStateOf<ChatBranchOpening?>(null) }

  fun isCurrentBranchOpening(opening: ChatBranchOpening): Boolean {
    if (branchPicker.visible !== opening.session || opening.session.geometry.revoked) return false
    if (!viewModel.isCurrentChatSelection(opening.session.composerOwner, opening.selectionGeneration)) {
      branchPicker.retire(opening.session)
      return false
    }
    return true
  }

  LaunchedEffect(reopenAdd, foreground) {
    if (!reopenAdd || !foreground) return@LaunchedEffect
    reopenAdd = false
    attachmentPicker.open(composerOwner, sessionKey)
  }

  fun openBranches() {
    if (!viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) return
    val previous = branchPicker.visible
    branchPicker.open(composerOwner, sessionKey)
    branchPicker.visible?.takeIf { it !== previous && !it.geometry.revoked }?.let { session ->
      val opening = ChatBranchOpening(session, selectionGeneration)
      branchOpening = opening
      // Reads can start before placement; admitted operations outlive the keyed sheet.
      scope.launch {
        if (isCurrentBranchOpening(opening)) viewModel.refreshChatSessionBranches()
      }
    }
  }

  val pickers = listOf(modelPicker, accessPicker, skillPicker, connectorPicker, contextPicker, branchPicker, attachmentPicker, sendOptions)
  rememberWindowDisplayFeatureState { publication -> pickers.forEach { it.publishFeatures(publication) } }
  SideEffect {
    pickers.forEach { it.refreshTarget() }
    branchOpening?.let { isCurrentBranchOpening(it) }
  }
  DisposableEffect(pickers) {
    onDispose { pickers.forEach { it.dispose() } }
  }
  var detailsExpanded by rememberSaveable { mutableStateOf(false) }
  var reviewChanges by remember(composerOwner, selectionGeneration) { mutableStateOf(false) }
  val pullRequestFeed by viewModel.chatPullRequests.collectAsState()
  val pullRequests = pullRequestFeed.forChat(composerOwner)
  var openPullRequest by remember(composerOwner, selectionGeneration, pullRequestFeed.readerRevision) { mutableStateOf<OpenedPullRequest?>(null) }
  val hiddenPullRequests by viewModel.hiddenChatPullRequests.collectAsState()
  LaunchedEffect(composerOwner, composerOwnerReady) { if (composerOwnerReady) viewModel.showChatPullRequests(composerOwner) }
  var rewindTarget by remember(composerOwner, selectionGeneration) { mutableStateOf<ChatRewindTarget?>(null) }
  var openBrowserTab by remember(composerOwner, selectionGeneration) { mutableStateOf<ChatBrowserTab?>(null) }
  var sharingPage by remember(composerOwner, selectionGeneration) { mutableStateOf<ChatSharingPage?>(null) }
  var composerFocus by remember(composerOwner, selectionGeneration) { mutableStateOf<ComposerFocus?>(null) }

  fun focusComposer(target: ComposerFocus) {
    detailsExpanded = false
    composerFocus = target
  }

  DisposableEffect(viewModel) {
    onDispose { viewModel.cancelNewChatFocus() }
  }
  LaunchedEffect(composerOwner, selectionGeneration, composerOwnerReady) {
    if (composerOwnerReady && viewModel.takeNewChatFocus(composerOwner, selectionGeneration)) focusComposer(ComposerFocus.End)
  }
  LaunchedEffect(composerState, composerOwner) {
    composerState.mediaAdded.collect { owner ->
      if (owner == composerOwner && viewModel.isCurrentChatComposerOwner(owner)) focusComposer(ComposerFocus.PreserveSelection)
    }
  }

  var sendMessageTooLong by rememberSaveable(composerOwner) { mutableStateOf(false) }
  var sendCheckpointFull by rememberSaveable(composerOwner) { mutableStateOf(false) }

  LaunchedEffect(composerOwner, mainSessionKey, chatShareDraft?.id) {
    viewModel.resolveChatComposerOwnerAliases(to = composerOwner, mainSessionKey = mainSessionKey)
    if (shouldMigrateComposerDraft(voiceNoteCommitCheckpoint.owner, composerOwner, mainSessionKey)) {
      voiceNoteCommitCheckpoint.owner = composerOwner
    }
    viewModel.resolveChatShareDraftOwner(chatShareDraft?.id, composerOwner, mainSessionKey)
  }

  DisposableEffect(viewModel) {
    onDispose(viewModel::stopChatMessageSpeech)
  }
  val selectedModelLabel =
    if (modelSelectionLocked) {
      if (activeSession.agentRuntimeId == "codex") nativeString("Native Codex model") else nativeString("Locked session model")
    } else if (healthOk && modelCatalog.isEmpty() && errorText == null) {
      null
    } else {
      selectedModelRef?.let { selected ->
        selectedCatalogModel?.name?.takeIf { it.isNotBlank() }
          ?: selected.substringAfterLast('/')
      } ?: nativeString("Model").takeIf { modelCatalog.isNotEmpty() }
    }
  val modelUnavailableReason =
    selectedChatModelSendBlockingReason(
      gatewayReady = healthOk,
      selectedModelRef = selectedModelRef,
      catalog = modelCatalog,
    )
  val modelUnavailableMessage = chatModelUnavailableText(modelUnavailableReason)
  val micCaptureActive = micEnabled || micIsListening || micCooldown || talkModeEnabled || talkModeListening
  var sendVoiceNoteId by remember { mutableStateOf<String?>(null) }
  val voiceNoteRecorder =
    rememberVoiceNoteRecorderController(
      viewModel = viewModel,
      ownerKey = composerOwner,
      mainSessionKey = mainSessionKey,
      onFinished = { recordingId, attachment ->
        val lease = voiceNoteCommitCheckpoint.consume(recordingId) ?: return@rememberVoiceNoteRecorderController
        // Only Send delivers a recording; one that stops at its time limit waits in the draft.
        val sent = sendVoiceNoteId == recordingId && viewModel.sendChatVoiceNote(lease.owner, lease.authorizationId, attachment, viewModel.chatThinkingLevel.value)
        if (!sent) composerState.addAuthorizedAttachments(lease.owner, lease.authorizationId, listOf(attachment))
        sendVoiceNoteId = null
      },
    )
  val voiceNoteState by voiceNoteRecorder.state.collectAsState()
  val voiceNoteElapsedMs by voiceNoteRecorder.elapsedMs.collectAsState()
  val voiceNoteLevel by voiceNoteRecorder.inputLevel.collectAsState()
  val dictationController = rememberChatDictationController(viewModel)
  val dictationState by dictationController.state.collectAsState()
  val dictationPartialTranscript by dictationController.partialTranscript.collectAsState()
  val dictationLevel by dictationController.inputLevel.collectAsState()
  val dictationActive = dictationState.isActive
  var sendAfterDictation by remember(composerOwner) { mutableStateOf(false) }

  fun importPickedMedia(
    lease: ChatComposerMediaLease,
    uris: List<android.net.Uri>,
    maxAttempts: Int = uris.size,
  ) {
    if (uris.isEmpty()) {
      composerState.cancelMediaAcquisition(lease.authorizationId)
      return
    }
    val importOwner =
      if (shouldMigrateComposerDraft(lease.owner, currentPickerOwner, currentPickerMainSessionKey)) currentPickerOwner else lease.owner
    viewModel.importChatComposerAttachments(importOwner, lease.authorizationId, currentPickerMainSessionKey, uris.map { pickedAttachmentSource(resolver, it) }, maxAttempts)
  }
  val pickImages =
    rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(CHAT_COMPOSER_MAX_ATTACHMENTS)) { uris ->
      val lease = imagePickerOwnerCheckpoint.consume() ?: return@rememberLauncherForActivityResult
      importPickedMedia(lease, uris, maxAttempts = CHAT_COMPOSER_MAX_ATTACHMENTS)
    }
  val pickMediaOrDocument =
    rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
      val lease = filePickerOwnerCheckpoint.consume() ?: return@rememberLauncherForActivityResult
      importPickedMedia(lease, listOfNotNull(uri))
    }

  fun submitDraft(
    owner: ChatComposerOwner,
    mode: ChatFollowUpMode = ChatFollowUpMode.Automatic,
  ) {
    // Re-read the ViewModel so a stale click callback cannot beat StateFlow recomposition.
    if (viewModel.chatShareDraftForOwner(owner, mainSessionKey) != null || owner in composerState.sendStates.value) return
    if (!viewModel.isCurrentChatComposerOwner(owner)) return
    if (!talkActive && composerState.attachments.value[owner].isNullOrEmpty() && viewModel.canOpenSideChat()) {
      sideChatQuestion(inputDrafts[owner])?.let {
        viewModel.openSideChat(it)
        return
      }
    }
    val result = viewModel.beginChatComposerSend(owner = owner, thinking = viewModel.chatThinkingLevel.value, followUpMode = mode)
    sendMessageTooLong = result == ChatComposerSendStartResult.MessageTooLong
    sendCheckpointFull = result == ChatComposerSendStartResult.CheckpointFull
  }

  LaunchedEffect(composerOwner) {
    viewModel.clearChatConnectors()
    dictationController.cancel()
  }

  LaunchedEffect(Unit) {
    viewModel.loadCurrentChat()
    viewModel.refreshChatSessions(limit = 100)
    viewModel.refreshChatCommands()
  }

  LaunchedEffect(
    pendingAssistantAutoSend,
    assistantAutoSendInFlight,
    sendStates,
    composerOwner,
    healthOk,
    pendingRunCount,
    thinkingLevel,
  ) {
    val pending =
      resolvePendingAssistantAutoSend(
        pending = pendingAssistantAutoSend,
        currentOwner = composerOwner,
        healthOk = healthOk,
        pendingRunCount = pendingRunCount,
      ) ?: return@LaunchedEffect
    viewModel.dispatchPendingAssistantAutoSend(
      pending = pending,
      thinking = thinkingLevel,
    )
  }

  val mentionable = rememberChatMentionCandidates(viewModel, composerOwner, inputDrafts)
  val shareImportNotice =
    attachmentNotices[composerOwner]?.let(::attachmentOmissionGuidance) ?: when {
      sendMessageTooLong -> {
        joinedNativeText(
          separator = " ",
          parts =
            listOf(
              chatOutboxQueueFailureText(),
              verbatimText("${inputDrafts[composerOwner].length}/$CHAT_COMPOSER_MAX_SEND_CHARS"),
            ),
        )
      }

      sendCheckpointFull -> {
        chatOutboxQueueFailureText()
      }

      else -> {
        null
      }
    }

  LaunchedEffect(chatDraft, composerOwner, mainSessionKey) {
    val pending = chatDraft ?: return@LaunchedEffect
    val claimed =
      viewModel.consumeChatDraft(
        expected = pending,
        owner = composerOwner,
        mainSessionKey = mainSessionKey,
      ) ?: return@LaunchedEffect
    val merged =
      mergeChatDraft(draft = claimed, currentInput = inputDrafts[composerOwner], currentOwner = composerOwner) ?: return@LaunchedEffect
    inputDrafts[composerOwner] = merged
  }

  val editorFocus = remember { mutableStateOf(false) }
  val keyboardController = LocalSoftwareKeyboardController.current
  var lastSentId by remember(composerOwner) { mutableStateOf<String?>(null) }
  LaunchedEffect(composerOwner, pendingSendAdmissionIds) {
    pendingSendAdmissionIds.lastOrNull()?.let { lastSentId = it }
    pendingSendAdmissionIds.forEach { admissionId ->
      viewModel.acknowledgeChatComposerSendAdmission(composerOwner, admissionId)
    }
  }
  LaunchedEffect(lastSentId, outboxItems, admittingMessageId) {
    val id = lastSentId ?: return@LaunchedEffect
    val status = outboxItems.firstOrNull { it.id == id }?.status
    if (id == admittingMessageId || status == ChatOutboxStatus.Sending) return@LaunchedEffect
    lastSentId = null
    val accepted = status?.isPending != false
    if (accepted && editorFocus.value && inputDrafts[composerOwner].isEmpty() && composerState.attachments.value[composerOwner].isNullOrEmpty()) {
      keyboardController?.hide()
    }
  }

  // The process queue remembers the first owner; only an explicit alias/identity resolution
  // migrates that claim. Navigating elsewhere must never retarget a shared payload.
  LaunchedEffect(chatShareDraft?.id, lifecycleState, composerOwner, shareOwnerRevision) {
    if (!lifecycleState.isAtLeast(Lifecycle.State.RESUMED)) return@LaunchedEffect
    val share = chatShareDraft ?: return@LaunchedEffect
    val ownerSnapshot = composerOwner
    viewModel.withChatShareDraftLease(share.id, ownerSnapshot) {
      if (!viewModel.isCurrentChatComposerOwner(ownerSnapshot)) return@withChatShareDraftLease
      viewModel.importChatShare(ownerSnapshot, share)
      viewModel.acknowledgeChatShareDraft(share.id, ownerSnapshot)
    }
  }

  val newChatEnabled =
    !sessionCreating && !modelSelectionLocked &&
      canStartNewChat(
        pendingRunCount = pendingRunCount,
        hasQueuedMessage = pendingAssistantAutoSend != null,
        gatewayReady = healthOk && !gatewayOffline,
      )

  val startNewChat: (Boolean) -> Unit = { worktree ->
    if (newChatEnabled) {
      viewModel.startNewChat(worktree = worktree)
      viewModel.refreshChatSessions(limit = 100)
      viewModel.refreshChatCommands()
    }
  }

  sideChat?.let { opened ->
    LaunchedEffect(opened, selectionGeneration) {
      dictationController.cancel()
      if (opened.parentSelectionGeneration != selectionGeneration) viewModel.closeSideChat(opened)
    }
    ChatSideChatSheet(
      viewModel = viewModel,
      sideChat = opened,
      talkActive = talkActive,
      talkStarting = talkEntry.starting,
      onToggleTalk = { if (talkActive) viewModel.setTalkModeEnabled(false) else talkEntry.start() },
      onSignIn = { provider ->
        viewModel.closeSideChat(opened)
        openProviderSignIn(provider, returnToPicker = false)
      },
      onDismiss = { viewModel.closeSideChat(opened) },
    )
  }
  val findIcon = ImageVector.vectorResource(R.drawable.ic_symbol_search)
  val newChatIcon = ImageVector.vectorResource(R.drawable.ic_symbol_edit_square)
  val sideChatIcon = ImageVector.vectorResource(R.drawable.ic_symbol_forum)
  val dashboardIcon = ImageVector.vectorResource(R.drawable.ic_symbol_dashboard)
  val browserIcon = ImageVector.vectorResource(R.drawable.ic_symbol_language)
  val shareIcon = ImageVector.vectorResource(R.drawable.ic_symbol_person_add)
  val agentIcon = ImageVector.vectorResource(R.drawable.ic_symbol_smart_toy)
  val gatewayIcon = ImageVector.vectorResource(R.drawable.ic_symbol_dns)
  val refreshIcon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh)
  val diffIcon = ImageVector.vectorResource(R.drawable.ic_symbol_difference)
  val branchIcon = ImageVector.vectorResource(R.drawable.ic_symbol_account_tree)
  val worktreeIcon = ImageVector.vectorResource(R.drawable.ic_symbol_create_new_folder)
  val worktreeLabel = stringResource(R.string.new_chat_in_worktree)
  val unsavedChat = activeSession == null && messages.isEmpty()
  val sessionItems = if (activeSession != null && sessionActions != null) sessionMenuItems(sessionActions, viewModel, activeSession) else emptyList()
  var findQuery by rememberSaveable(composerOwner) { mutableStateOf<String?>(null) }
  val headerContent: @Composable ((() -> Unit)?, () -> Unit) -> Unit = { jumpMenuAction, dismissDetails ->
    fun item(
      id: String,
      label: String,
      icon: ImageVector,
      enabled: Boolean = true,
      action: () -> Unit,
    ) = FoldAwareMenuItem(
      id = id,
      label = label,
      onClick = {
        dismissDetails()
        action()
      },
      icon = icon,
      enabled = enabled,
    )
    ChatHeader(
      sessionOwner = composerOwner,
      activeAgent = activeAgent,
      agentName = viewModel.chatComposerAgentName(composerOwner) ?: nativeString("OpenClaw"),
      sessionTitle = activeSessionTitle,
      showIdentity = !unsavedChat,
      sessionCreating = sessionCreating,
      showSidebarButton = showSidebarButton,
      onOpenSidebar = {
        dismissDetails()
        onOpenSidebar()
      },
      onOpenChatInfo =
        onOpenChatInfo?.let { open ->
          {
            dismissDetails()
            open()
          }
        },
      jumpMenuAction = jumpMenuAction,
      audience = {
        ChatAudience(
          chatPeople,
          onClick = {
            dismissDetails()
            sharingPage = ChatSharingPage.People
          },
        )
      },
      menuItems =
        if (unsavedChat) {
          listOf(
            item("agent", nativeString("Choose agent"), agentIcon, action = onOpenAgents),
            item("gateway", nativeString("Choose Gateway"), gatewayIcon, action = onOpenGatewaySettings),
          )
        } else {
          buildList {
            add(item("new-chat", nativeString("New chat"), newChatIcon, enabled = newChatEnabled) { startNewChat(false) })
            add(item("find", nativeString("Find in chat"), findIcon) { findQuery = "" })
            if (composerOwnerReady && !talkActive && viewModel.canOpenSideChat()) add(item("side-chat", nativeString("Side Chat"), sideChatIcon) { viewModel.openSideChat() })
            add(item("dashboard", nativeString("Dashboard"), dashboardIcon) { onOpenDashboard(sessionKey) })
            if (browserTabs.isNotEmpty() && composerOwnerReady) add(item("browser", nativeString("Browser"), browserIcon) { openBrowserTab = browserTabs.first() })
            if (activeSession != null) add(item("share", nativeString("Share chat"), shareIcon) { sharingPage = ChatSharingPage.Invite })
            addAll(sessionItems)
          }
        },
      moreItems =
        buildList {
          add(
            FoldAwareMenuItem(
              id = "refresh",
              label = nativeString(if (modelDiscoveryRetrying) "Refreshing" else "Refresh chat"),
              onClick = refreshChat,
              icon = refreshIcon,
              enabled = !modelDiscoveryRetrying,
            ),
          )
          if (!unsavedChat) {
            add(
              FoldAwareMenuItem(
                id = "context",
                label = nativeString("Context"),
                onClick = {
                  dismissDetails()
                  contextPicker.open(composerOwner, sessionKey)
                },
                enabled = composerOwnerReady && gatewayConnectionDisplay.isConnected && operatorScopesAllowRead(operatorScopes),
                iconContent = { ChatContextRing(contextUsage) },
              ),
            )
          }
          if (sessionDiffAvailable) add(item("review-diff", nativeString("Review changes"), diffIcon) { reviewChanges = true })
          if (sessionBranches.size > 1) {
            add(item("branches", nativeString("Switch branch"), branchIcon, enabled = viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) { openBranches() })
          }
          if (workspaceGit) add(item("worktree", worktreeLabel, worktreeIcon, enabled = newChatEnabled) { startNewChat(true) })
        },
    )
  }
  val peers =
    remember(messages, readerId, activeSession?.sharingRole) {
      chatMessagePeers(messages, readerId, viewerOwnsChat = activeSession?.sharingRole.let { it == null || it == "owner" })
    }
  val origins =
    rememberChatOriginNavigation(
      viewModel = viewModel,
      owner = composerOwner,
      chatTitle = activeSession?.takeIf { it.peerKind == "group" || it.peerKind == "channel" }?.let { activeSessionTitle },
      origins = remember(messages) { messages.mapNotNull { it.origin }.distinct() },
      backEnabled = chatUnobscured,
      onOpenAutomation = onOpenAutomation,
    )
  val subagents =
    remember(subagentRoster, composerOwner, modelCatalog) {
      subagentRoster?.takeIf { it.owner == composerOwner }?.children.orEmpty().map { child ->
        val model = modelCatalog.firstOrNull { it.id == child.model && (child.modelProvider == null || it.provider == child.modelProvider) }
        if (model == null) child else child.copy(model = model.name)
      }
    }
  val needsSubagents = activeSession?.hasActiveSubagentRun == true || messages.any { it.completedSubagents.isNotEmpty() }
  LaunchedEffect(composerOwner, selectionGeneration, needsSubagents, healthOk) { if (needsSubagents && healthOk) viewModel.trackChatSubagents() }
  var subagentRoute by remember(composerOwner, selectionGeneration) { mutableStateOf<ChatSubagentRoute?>(null) }
  subagentRoute?.let { route ->
    ChatSubagentsSheet(
      route = route,
      onRoute = { subagentRoute = it },
      children = subagents,
      groups = swarmGroups,
      canStop = canWriteSessionSettings && gatewayConnectionDisplay.isConnected,
      onStop = { viewModel.stopChatSubagent(composerOwner, it) },
      readTranscript = { viewModel.readChatSubagent(composerOwner, it) },
    )
  }
  reviewedConflict?.let { conflict ->
    val warned = conflict.stagedResultRef == activeSession?.placement?.conflict?.stagedResultRef && conflict.stagedResultRef !in dismissedConflicts
    ChatWorkspaceConflictSheet(
      conflict = conflict,
      chatTitle = activeSessionTitle,
      onDismissWarning =
        if (warned) {
          {
            viewModel.dismissWorkspaceConflict(conflict.stagedResultRef)
            reviewedConflict = null
          }
        } else {
          null
        },
      onDismiss = { reviewedConflict = null },
    )
  }
  findCommandApproval(reviewedApproval, approvalInbox.approvals, approvalInbox.records)?.let { approval ->
    ChatCommandReviewSheet(
      approval = approval,
      agentName = viewModel.chatComposerAgentName(composerOwner),
      gatewayName = settingsGatewayName(viewModel),
      chatTitle = activeSessionTitle,
      onResolve = { viewModel.resolveExecApproval(approval.request.id, it) },
      onDismiss = { reviewedApproval = null },
    )
  }
  automaticReview?.let { receipt ->
    ChatAutomaticReviewSheet(receipt, viewModel.chatComposerAgentName(composerOwner), activeSessionTitle) { automaticReview = null }
  }
  val conversationStatus: @Composable () -> Unit = {
    if (pendingApproval != null) {
      key(composerOwner, pendingApproval.id) {
        if (activeSession == null || activeSession.draftAccess() == ChatDraftAccess.Send) {
          ChatApprovalCard(
            approval = pendingApproval,
            agentName = viewModel.chatComposerAgentName(composerOwner),
            gatewayName = settingsGatewayName(viewModel),
            onReview = { reviewedApproval = pendingApproval.id },
            onResolve = { viewModel.resolveExecApproval(pendingApproval.id, it) },
          )
        } else {
          ChatApprovalWaitingRow(pendingApproval.commandText.resolveNativeTextResource(), activeSession.ownerName)
        }
      }
    }
    // The connection line already says this; any other failure still shows while offline.
    errorText?.takeIf { it.isNotBlank() && (connectionNotice == ChatOfflineNoticeKind.None || !it.contains("not connected", ignoreCase = true)) }?.let { error ->
      ChatNotice(
        title = nativeString("Chat needs attention"),
        actionBelow = LocalDensity.current.fontScale >= LARGE_FONT_SCALE,
        body = if (errorOffersRefresh) error else userFacingChatError(error = error, gatewayConnected = gatewayConnectionDisplay.isConnected),
        trailingContent =
          if (errorOffersRefresh && gatewayConnectionDisplay.isConnected) {
            {
              ClawSecondaryButton(
                text = if (modelDiscoveryRetrying) nativeString("Refreshing") else nativeString("Refresh"),
                onClick = refreshChat,
                enabled = !modelDiscoveryRetrying,
              )
            }
          } else {
            null
          },
      )
    }
    if (talkActive) {
      ChatNotice(
        title = if (talkMicrophoneMuted) nativeString("Talk · Microphone muted") else nativeString("Talk"),
        body = talkStatusText,
      ) {
        if (!talkEntry.talkOpen) ClawTextButton(nativeString("Open"), { talkEntry.talkOpen = true })
        TalkMicrophoneButton(
          muted = talkMicrophoneMuted,
          onClick = { viewModel.setTalkMicrophoneMuted(!talkMicrophoneMuted) },
        )
      }
    }
  }
  val newChatAgents = remember(gatewayAgents, activeAgentId) { agentPickerState(gatewayAgents, activeAgentId, fallbackToFirst = gatewayAgents.isNotEmpty()) }
  ChatMessageList(
    sessionKey = sessionKey,
    mainSessionKey = mainSessionKey,
    fullMessageOwner = composerOwner,
    agentName = viewModel.chatComposerAgentName(composerOwner) ?: nativeString("OpenClaw"),
    selectionGeneration = selectionGeneration,
    gatewayCatalogRevision = gatewayCatalogRevision,
    prepareFullMessageRead = { message -> viewModel.prepareFullMessageRead(composerOwner, selectionGeneration, gatewayCatalogRevision, message) },
    session = activeSession,
    messages = remember(messages, steeringMessages) { withoutSteeringCopies(messages, steeringMessages) },
    display = displayOptions,
    sideAnswers = sideAnswers,
    messageReactions = messageReactions,
    reactionViewerId = reactionViewerId,
    peers = peers,
    subagents = subagents,
    onOpenSubagent = { child -> subagentRoute = if (child == null) ChatSubagentRoute(list = true) else ChatSubagentRoute(child = child) },
    origins = origins,
    findQuery = findQuery,
    onFindClose = { findQuery = null },
    onReact =
      if (canReact) {
        { messageId, emoji, remove ->
          if (viewModel.isCurrentChatComposerOwner(composerOwner)) {
            viewModel.chatSetMessageReaction(messageId, emoji, remove)
          }
        }
      } else {
        null
      },
    historyLoading = historyLoading,
    historyAccess = historyAccess,
    historyPaging = historyPaging,
    onRefresh = refreshChat,
    onLoadHistoryPage = { part ->
      if (viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) viewModel.loadChatHistoryPage(part)
    },
    onReviewChanges = if (sessionDiffAvailable) ({ reviewChanges = true }) else null,
    localSendAdmission = pendingSendAdmissionIds.lastOrNull(),
    activeRunCount = selectedActiveRun.count,
    waitingForApproval = pendingApproval != null,
    replyPhase = chatReplyPhase(selectedActiveRun, sendingMessageIds),
    messageDelivery = { message ->
      val id = message.idempotencyKey?.removeSuffix(":user")?.takeIf { it in sendingMessageIds }
      val photos = message.content.count { it.type == "image" }
      when {
        id == null -> null
        photos == 0 -> ChatMessageDelivery { ChatSendingLabel() }
        else -> ChatMessageDelivery(mediaPending = true) { ChatUploadProgress(photos, onStop = if (id in stoppableUploadIds) ({ viewModel.stopChatUpload(id) }) else null) }
      }
    },
    activeRunId = selectedActiveRun.runId,
    activeRunThinking = selectedActiveRun.thinking,
    pendingToolCalls = toolActivities.forOwner(composerOwner),
    questions = sessionQuestions,
    onReviewConflict = { reviewedConflict = it },
    approvals = approvalRecords,
    onReviewCommand = { receipt ->
      when (receipt) {
        is ChatCommandReceipt.Approval -> reviewedApproval = receipt.record.request.id
        is ChatCommandReceipt.Automatic -> automaticReview = receipt
      }
    },
    streamingAssistant = streamingAssistant ?: disconnectedReply?.asStreamingAssistant(),
    refreshingReplies = refreshingReplies,
    healthOk = healthOk,
    photoHealthState = photoHealthState,
    gatewayOffline = gatewayOffline,
    showRecovery = offlineNotice == ChatOfflineNoticeKind.Panel,
    outboxItems = currentSessionOutboxItems.filterNot { it.id in renameWarnings || it.status == ChatOutboxStatus.Queued },
    recoveryOutboxItems =
      outboxItemsForRecovery(
        items = outboxItems,
      ),
    onRetryOutbox = viewModel::retryChatOutboxCommand,
    onDeleteOutbox = viewModel::deleteChatOutboxCommand,
    onOpenDelivery = { openDelivery = it },
    onResolveQuestion = viewModel::resolveChatQuestion,
    onQuestionDraftChanged = viewModel::updateChatQuestionDraft,
    onSkipQuestion = viewModel::skipChatQuestion,
    answerableQuestionIds =
      remember(messages, currentSessionOutboxItems, historyPaging.gapAfterEntryId) {
        answerableQuestionIds(messages, historyPaging.gapAfterEntryId, currentSessionOutboxItems.filter { it.status.isPending }.mapNotNull { it.delivery.replyToId })
      },
    canAddAnswer = { canAddAnswer(inputDrafts[composerOwner], replies[composerOwner], it) },
    onChooseAnswer =
      if (
        composerOwnerReady &&
        !dictationActive &&
        chatBlock(activeSession, activeSession?.sessionId?.let(workspaceStarts::get)) == null &&
        !historyPaging.hasNewer &&
        (activeSession == null || activeSession.draftAccess() == ChatDraftAccess.Send)
      ) {
        { target, answer ->
          val answered = addAnswer(inputDrafts[composerOwner], target.text, answer)
          if (answered == null) {
            Toast.makeText(context, nativeString("This answer doesn’t fit. Shorten your message and tap it again."), Toast.LENGTH_LONG).show()
          } else if (viewModel.setChatReply(target, composerOwner)) {
            inputDrafts[composerOwner] = answered
          }
        }
      } else {
        null
      },
    onOpenDesktop = { prompt ->
      if (composerOwnerReady && foreground && chatUnobscured) {
        presentedDesktopCommand = null
        desktopPromptOwner = prompt.promptOwner
      }
    },
    newChat = { modifier ->
      NewChatAgent(
        state = newChatAgents,
        canChange = isUnsavedLocalChat(sessionKey, activeSession),
        onSelectAgent = viewModel::changeNewChatAgent,
        modifier = modifier,
      )
    },
    onReplyMessage = { target -> if (viewModel.setChatReply(target, composerOwner)) focusComposer(ComposerFocus.End) },
    onReplyInNewChat = viewModel::replyInNewChat.takeIf { newChatEnabled && composerOwnerReady },
    originalRequest = originalRequest,
    onQuoteText = { value -> viewModel.quoteInChatDraft(value, composerOwner) },
    sessionActionsEnabled =
      pendingRunCount == 0 &&
        !sessionBranchSwitching &&
        outboxPresentationRestored &&
        currentSessionOutboxItems.none { it.status.isPending },
    onRewindMessage = { entryId -> rewindTarget = chatRewindTarget(messages, entryId) },
    onForkMessage = { entryId -> viewModel.forkChatAtEntry(entryId, composerOwner, selectionGeneration) },
    speechState = messageSpeechState,
    onToggleListen = viewModel::toggleChatMessageSpeech,
    inlineMediaPlaybackBlocked = inlineMediaPlaybackBlocked,
    resolveInlineWidgetResource = viewModel::resolveInlineWidgetResource,
    inboundMediaBasePath = inboundMediaBasePath,
    embedScriptsAllowed = embedScriptsAllowed,
    attachmentExport = rememberChatAttachmentExportUi(viewModel.chatAttachmentExporter, online = healthOk, reconnect = viewModel::refreshGatewayConnection),
    loadImageArtifact = viewModel::loadChatImageArtifact,
    loadMediaArtifact = viewModel::loadChatMediaArtifact,
    loadOutboxImagePreview = viewModel::loadChatOutboxImagePreview,
    modifier = Modifier.fillMaxSize().imePadding(),
    tabletopPanes = tabletopPanes,
    features = features,
    conversationStatus = conversationStatus,
    nodePermissionRetryEnabled = healthOk && pendingRunCount == 0,
    onRetryNodePermission = { message -> viewModel.sendChatFollowUp(message, composerOwner) },
    browserTabs = turnBrowserTabs,
    onOpenBrowserTab = { openBrowserTab = it },
    detailsExpanded = detailsExpanded,
    turnAutomations = turnAutomations,
    automationReceipts = { ids -> ChatAutomationReceipts(viewModel, composerOwner, ids, onOpenAutomation) },
    header = { jumpMenuAction, compactHeight, tabletop ->
      val query = findQuery
      if (query != null) {
        BackHandler { findQuery = null }
        ChatFindHeader(query) { findQuery = it }
      } else if ((!compactHeight || tabletop) && !detailsExpanded) {
        headerContent(jumpMenuAction) { detailsExpanded = false }
      }
    },
  ) { onJumpToLatest, compactHeight, tabletop ->
    val hasShareDraft by remember(composerOwner, inputDrafts, attachments) {
      derivedStateOf { attachments.isNotEmpty() || inputDrafts[composerOwner].isNotBlank() }
    }
    val shareReview = shareReviews[composerOwner]?.takeIf { hasShareDraft || it.skipped.isNotEmpty() }
    val composerNotices: @Composable () -> Unit = {
      TalkSetupNotice(
        check = talkSetupCheck,
        gatewayName = voiceGatewayName(viewModel),
        onSetUp = { talkEntry.setupOpen = true },
        onDismiss = viewModel::clearTalkSetupCheck,
      )
      ChatQueuedMessages(
        messages = remember(currentSessionOutboxItems, admittingMessageId) { chatWaitingMessages(currentSessionOutboxItems, admittingMessageId) },
        steering = steeringMessages,
        chatTitle = activeSessionTitle,
        loadImagePreview = viewModel::loadChatOutboxImagePreview,
        onEdit = viewModel::editQueuedChatMessage,
        onDiscard = viewModel::discardQueuedChatMessage,
      )
      if (disconnectedReply != null && replyInterrupted) ChatInterruptedReplyStatus(disconnectedReply, viewModel::refreshGatewayConnection)
      if (inputDrafts.isRestored(composerOwner)) {
        ClawStatusStrip(
          text = nativeString("Draft restored"),
          modifier = Modifier.padding(vertical = 4.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_history),
        )
      }
      if (!tabletop) conversationStatus()
      if (connectorCatalog == ChatConnectorCatalog.Failed) ConnectorsUnavailable(onRetry = { viewModel.refreshChatConnectors(sessionKey) })
      val currentFailure = modelFailure?.takeIf { it.appliesTo(sessionKey, selectedModelRef) }
      val signInProvider = currentFailure?.takeIf { it.kind == ChatModelFailure.Kind.SignIn }?.provider ?: selectedCatalogModel?.provider?.takeIf { modelUnavailableMessage != null }
      signInProvider?.let { provider ->
        ChatModelSignInStrip(providerDisplayName(provider), onSignIn = { openProviderSignIn(provider, returnToPicker = false) })
      }
      currentFailure?.takeIf { it.kind == ChatModelFailure.Kind.UsageLimit }?.let { failure ->
        ChatModelFailureStrip(
          modelName = selectedModelLabel ?: failure.model.orEmpty(),
          enabled = canWriteSessionSettings && gatewayConnectionDisplay.isConnected && !modelSelectionLocked,
          onChangeModel = { modelPicker.open(composerOwner, sessionKey) },
        )
      }
      ChatWorkspaceNotice(viewModel, activeSession, activeSessionTitle, gatewayConnectionDisplay.isConnected, canWriteSessionSettings) { reviewedConflict = it }
      if (chatPeople.waitingForOwner) ChatOwnerApprovalNotice()
      ChatTypingLine(chatPeople.typing)
      renameWarnings.forEach { (id, warning) ->
        ComposerWarning(warning) {
          TextButton(onClick = { if (viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) viewModel.retryChatOutboxCommand(id) }) { Text(nativeString("Retry")) }
          TextButton(onClick = { if (viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) viewModel.deleteChatOutboxCommand(id) }) { Text(nativeString("Delete")) }
        }
      }
    }
    val block = chatBlock(activeSession, activeSession?.sessionId?.let(workspaceStarts::get))
    if (block != null) {
      ChatBlockedStrip(
        block = block,
        notices = {
          if (compactHeight && !tabletop) headerContent(null) {}
          composerNotices()
        },
        canRestore = gatewayConnectionDisplay.isConnected && canWriteSessionSettings && !activeSession?.sessionId.isNullOrBlank(),
        onRestore = {
          activeSession?.let { session ->
            scope.launch { viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, expectedSessionId = session.sessionId, archived = false)) }
          }
        },
        onOpenSessions = onOpenSessions,
      )
    } else if (activeSession?.draftAccess() == ChatDraftAccess.Suggest) {
      Column {
        if (!tabletop) conversationStatus()
        ChatTypingLine(chatPeople.typing)
        ChatSuggestionComposer(
          draft = inputDrafts[composerOwner],
          ownerName = activeSession.ownerName,
          waiting = suggestions.pending.lastOrNull { it.authorId == reactionViewerId },
          state = suggestions,
          connected = gatewayConnectionDisplay.isConnected,
          onDraftChange = { if (viewModel.isCurrentChatComposerOwner(composerOwner)) inputDrafts[composerOwner] = it },
          onSuggest = {
            val text = inputDrafts[composerOwner]
            scope.launch { if (viewModel.addChatSuggestion(text) && inputDrafts[composerOwner] == text) inputDrafts[composerOwner] = "" }
          },
        )
      }
    } else {
      ChatComposer(
        owner = composerOwner,
        onInputPositioned = { composerAnchor = it },
        agentName = viewModel.chatComposerAgentName(composerOwner),
        ownerReady = composerOwnerReady,
        compactHeight = compactHeight,
        detailsExpanded = detailsExpanded,
        onDetailsExpandedChange = { detailsExpanded = it },
        conversationHeader = { dismissDetails ->
          headerContent(null, dismissDetails)
          if (onJumpToLatest != null) {
            TextButton(
              onClick = {
                dismissDetails()
                onJumpToLatest()
              },
            ) { Text(nativeString("Jump to latest")) }
          }
        },
        composerNotices = {
          composerNotices()
          replies[composerOwner]?.let { target ->
            ChatReplyPill(
              target = target,
              onOpenOriginal = target.entryId?.let { id -> { originalRequest = ChatOriginalRequest(id) } },
              onCancel = { viewModel.setChatReply(null, composerOwner) },
            )
          }
        },
        workspaceBlocksSend = workspaceBlocksSend,
        activityPills = {
          val live = if (subagentRoster?.current == true) subagents.filter { !it.state.finished } else emptyList()
          val shownPullRequest = pullRequests.firstOrNull { hiddenPullRequestId(composerOwner, it) !in hiddenPullRequests }
          ChatActivityPills(
            suggestion = suggestion,
            goal = goal,
            progress = taskProgress,
            subagents = live.takeIf { it.isNotEmpty() }?.let { { ChatSubagentsPill(it) { subagentRoute = ChatSubagentRoute(list = true) } } },
            swarm = swarmGroups.takeIf { it.isNotEmpty() }?.let { groups -> { groups.forEach { group -> ChatSwarmPill(group) { subagentRoute = ChatSubagentRoute(groupId = group.groupId) } } } },
            pullRequest =
              shownPullRequest?.let { pullRequest ->
                {
                  ChatPullRequestPill(
                    pullRequest,
                    onOpen = { openPullRequest = OpenedPullRequest(pullRequest.reference) },
                    onOptions = { openPullRequest = OpenedPullRequest(pullRequest.reference, options = true) },
                  )
                }
              },
          )
        },
        snackbar = snackbar,
        focusRequest = composerFocus?.takeIf { foreground && chatUnobscured && pickers.none { it.visible != null } },
        onFocusHandled = { composerFocus = null },
        onFocusEnd = { focusComposer(ComposerFocus.End) },
        editorFocus = editorFocus,
        readValue = { inputDrafts[composerOwner] },
        onValueChange = {
          if (!viewModel.isCurrentChatComposerOwner(composerOwner)) return@ChatComposer
          sendMessageTooLong = false
          sendCheckpointFull = false
          inputDrafts[composerOwner] = it
        },
        attachments = attachments,
        model =
          selectedModelLabel?.let { name ->
            ChatComposerModel(
              name = name,
              provider = if (modelSelectionLocked) null else selectedCatalogModel?.provider ?: selectedModelRef?.substringBefore('/', "")?.ifEmpty { null },
              effort =
                if (thinkingSupported) {
                  chatSelectedEffortLabel(thinkingLevel, thinkingLevelSelection.options, currentAppLanguage().languageTag)
                } else {
                  null
                },
              fast = fastMode,
            )
          },
        modelPickerEnabled = canWriteSessionSettings && (gatewayConnectionDisplay.isConnected || thinkingSupported),
        permissionLabel = if (permissionModePending) nativeString("Applying permissions…") else chatPermissionModeLabel(activeSession?.permissionMode),
        permissionsEnabled = gatewayConnectionDisplay.isConnected && canWriteSessionSettings,
        offlineNotice = if (replyInterrupted) ChatOfflineNoticeKind.None else connectionNotice,
        gatewayName = pairedGateways.firstOrNull { it.stableId == activeGatewayStableId }?.displayName ?: nativeString("Gateway"),
        offlineStatus = offlineStatus,
        activeRunCount = selectedActiveRun.count,
        stopping = selectedActiveRun.stopping,
        shareStaging = shareStaging,
        sendInFlight = sendInFlight,
        shareImportNotice = shareImportNotice,
        modelUnavailableMessage = modelUnavailableMessage,
        onDismissShareImportNotice = {
          sendMessageTooLong = false
          sendCheckpointFull = false
          composerState.clearAttachmentOmission(composerOwner)
        },
        commands = chatCommands,
        people = mentionable,
        onMention = { person -> if (viewModel.isCurrentChatComposerOwner(composerOwner)) inputDrafts.mention(composerOwner, person) },
        onOpenModelPicker = { modelPicker.open(composerOwner, sessionKey) },
        onOpenPermissions = { accessPicker.open(composerOwner, sessionKey) },
        onOpenAttachments = { attachmentPicker.open(composerOwner, sessionKey) },
        onRemoveAttachment = { id -> composerState.removeAttachments(composerOwner, setOf(id)) },
        onRetryAttachment = { id -> viewModel.retryChatComposerAttachment(id) },
        shareNotices = { modifier ->
          shareReview?.let { review ->
            ChatShareNotices(
              skipped = review.skipped,
              attachments = attachments,
              hasDraft = hasShareDraft,
              onRetry = { id -> viewModel.retryChatComposerAttachment(id) },
              onDismiss = { composerState.clearShareReview(composerOwner) },
              modifier = modifier,
            )
          }
        },
        shareDestination =
          shareReview?.let { review ->
            { onOpenDetails ->
              ChatShareDestination(viewModel.chatComposerAgentName(composerOwner), activeSessionTitle, review.skipped, attachments, onOpenDetails)
            }
          },
        voiceNoteState = voiceNoteState,
        voiceNoteElapsedMs = voiceNoteElapsedMs,
        voiceNoteLevel = voiceNoteLevel,
        recordVoiceNoteEnabled =
          !talkActive &&
            !composerOwner.gatewayStableId.isNullOrBlank() &&
            pendingRunCount == 0 &&
            !micCaptureActive &&
            !dictationActive &&
            !sendInFlight,
        onStartVoiceNote = {
          scope.launch {
            val ownerSnapshot = composerOwner
            val mediaAuthorizationId = composerState.beginMediaAcquisition(ownerSnapshot) ?: return@launch
            if (!viewModel.isCurrentChatComposerOwner(ownerSnapshot)) {
              composerState.cancelMediaAcquisition(mediaAuthorizationId)
              return@launch
            }
            dictationController.cancel()
            val started =
              voiceNoteRecorder.start(mediaAuthorizationId) {
                voiceNoteCommitCheckpoint.consume(mediaAuthorizationId)
                composerState.cancelMediaAcquisition(mediaAuthorizationId)
              }
            if (started) {
              if (
                viewModel.isCurrentChatComposerOwner(ownerSnapshot) &&
                composerState.isMediaAcquisitionActive(mediaAuthorizationId)
              ) {
                voiceNoteCommitCheckpoint.begin(ownerSnapshot, mediaAuthorizationId, mediaAuthorizationId)
                detailsExpanded = false
              } else {
                voiceNoteRecorder.cancel()
              }
            }
          }
        },
        onCancelVoiceNote = voiceNoteRecorder::cancel,
        onSendVoiceNote = {
          sendVoiceNoteId = voiceNoteCommitCheckpoint.activeRequestId
          voiceNoteRecorder.finish()
        },
        dictationState = dictationState,
        dictationPartialTranscript = dictationPartialTranscript,
        dictationLevel = dictationLevel,
        dictationSending = sendAfterDictation,
        onCancelDictation = {
          sendAfterDictation = false
          dictationController.cancel()
        },
        onSendDictation = {
          sendAfterDictation = true
          // Speech that already ended is being transcribed; finishing it again would discard the words.
          if (dictationState != ChatDictationState.Transcribing) dictationController.finish()
        },
        dictationEnabled =
          !talkActive &&
            pendingRunCount == 0 &&
            !micCaptureActive &&
            !sendInFlight &&
            (voiceNoteState is VoiceNoteRecorderState.Idle || voiceNoteState is VoiceNoteRecorderState.Failure),
        onToggleDictation = {
          if (dictationActive) {
            dictationController.finish()
          } else {
            scope.launch {
              val ownerSnapshot = composerOwner
              val result = dictationController.startForDraft()
              val send = sendAfterDictation && result?.isFinal == true
              sendAfterDictation = false
              if (result == null || !viewModel.isCurrentChatComposerOwner(ownerSnapshot)) return@launch
              inputDrafts[ownerSnapshot] = appendChatDictationTranscript(inputDrafts[ownerSnapshot], result.text)
              if (send) submitDraft(ownerSnapshot)
            }
          }
        },
        talkActive = talkActive,
        talkStarting = talkEntry.starting,
        onToggleTalk = { if (talkActive) viewModel.setTalkModeEnabled(false) else talkEntry.start() },
        onFixConnection = onOpenGatewaySettings,
        onRetryConnection = viewModel::refreshGatewayConnection,
        onAbort = viewModel::abortChat,
        onSend = { submitDraft(composerOwner, viewModel.chatFollowUpMode.value) },
        onOpenSendOptions =
          if (healthOk && selectedActiveRun.count > 0 && !selectedActiveRun.stopping) {
            { sendOptions.open(composerOwner, sessionKey) }
          } else {
            null
          },
      )
    }
  }

  openDelivery?.let { item ->
    ChatDeliverySheet(
      item = item,
      onCheck = { viewModel.checkChatDelivery(item.id) },
      onRetry = { viewModel.retryChatOutboxCommand(item.id) },
      onDiscard = { viewModel.deleteChatOutboxCommand(item.id) },
      onDismiss = { openDelivery = null },
    )
  }

  sendOptions.visible?.let { opening ->
    key(opening) {
      ChatSendOptions(
        opening = opening,
        composerAnchor = composerAnchor,
        admit = { sendOptions.admit(opening) },
        onDismiss = { sendOptions.retire(opening) },
        onSend = { mode -> submitDraft(opening.composerOwner, mode) },
        onStop = viewModel::abortChat,
      )
    }
  }

  attachmentPicker.visible?.let { opening ->
    fun pickAttachment(
      checkpoint: ChatComposerMediaCheckpoint,
      launch: () -> Unit,
    ) {
      if (!attachmentPicker.admit(opening)) return
      val owner = opening.composerOwner
      composerState.beginMediaAcquisition(owner)?.let { authorizationId ->
        checkpoint.begin(owner, authorizationId)
        launch()
      }
      attachmentPicker.retire(opening)
    }
    LaunchedEffect(opening) { if (gatewayConnectionDisplay.isConnected) viewModel.refreshChatConnectors(opening.sessionKey) }
    key(opening) {
      ChatAddSheet(
        opening = opening,
        admit = { attachmentPicker.admit(opening) },
        onDismiss = { attachmentPicker.retire(opening) },
        onOpenCamera = {
          if (attachmentPicker.admit(opening)) {
            captureCamera()
            attachmentPicker.retire(opening)
          }
        },
        onOpenSkills = {
          attachmentPicker.retire(opening)
          skillPicker.open(composerOwner, sessionKey)
        },
        connectorsAllowed = (connectorCatalog as? ChatConnectorCatalog.Ready)?.connectors?.count { activeSession?.toolOverrides.connectorAllowed(it) },
        onOpenConnectors =
          if (gatewayConnectionDisplay.isConnected && operatorScopesAllowRead(operatorScopes) && connectorCatalog != ChatConnectorCatalog.NoAccess) {
            {
              attachmentPicker.retire(opening)
              connectorsFromAccess = false
              connectorPicker.open(composerOwner, sessionKey)
            }
          } else {
            null
          },
        onOpenBranches =
          if (sessionBranches.size > 1) {
            {
              attachmentPicker.retire(opening)
              openBranches()
            }
          } else {
            null
          },
        onBrowseGallery = {
          pickAttachment(imagePickerOwnerCheckpoint) {
            pickImages.launch(androidx.activity.result.PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo))
          }
        },
        onPickFile = {
          pickAttachment(filePickerOwnerCheckpoint) { pickMediaOrDocument.launch(arrayOf("*/*")) }
        },
        onLocation = { location ->
          if (attachmentPicker.admit(opening)) {
            val owner = opening.composerOwner
            inputDrafts[owner] = mergeSharedChatText(location, inputDrafts[owner])
            attachmentPicker.retire(opening)
          }
        },
      )
    }
  }

  contextPicker.visible?.let { opening ->
    key(opening) {
      ChatContextSheet(
        viewModel = viewModel,
        onDismiss = { contextPicker.retire(opening) },
        modifier = Modifier.foldAwareSheet(opening.geometry),
      )
    }
  }

  providerSignIn?.let { signIn ->
    val finish = {
      signIn.controller.close()
      providerSignIn = null
      if (signIn.returnToPicker) modelPicker.open(composerOwner, sessionKey)
    }
    ProviderSignInDialog(
      controller = signIn.controller,
      gatewayName = settingsGatewayName(viewModel),
      connected = gatewayConnectionDisplay.isConnected,
      initialProvider = signIn.provider,
      onRenew = { viewModel.createProviderAuthController(composerOwner)?.also { providerSignIn = signIn.copy(controller = it) } },
      onDone = { provider ->
        viewModel.resolveChatModelSignIn(provider)
        finish()
      },
      onDismiss = finish,
    )
  }

  modelPicker.visible?.let { opening ->
    key(opening) {
      ChatModelSheet(
        viewModel = viewModel,
        opening = opening,
        admit = { modelPicker.admit(opening) },
        onDismiss = { modelPicker.retire(opening) },
        onSignIn = { provider -> openProviderSignIn(provider, returnToPicker = true) },
      )
    }
  }

  skillPicker.visible?.let { opening ->
    key(opening) {
      ChatSkillSheet(
        commands = chatCommands,
        onSelect = { skill ->
          if (skillPicker.admit(opening)) {
            val owner = opening.composerOwner
            inputDrafts[owner] = draftWithSkill(inputDrafts[owner], skill)
            skillPicker.retire(opening)
            focusComposer(ComposerFocus.End)
          }
        },
        onBack = {
          if (skillPicker.admit(opening)) {
            skillPicker.retire(opening)
            attachmentPicker.open(composerOwner, sessionKey)
          }
        },
        onDismiss = { skillPicker.retire(opening) },
        modifier = Modifier.foldAwareSheet(opening.geometry),
      )
    }
  }

  connectorPicker.visible?.let { opening ->
    key(opening) {
      ChatConnectorsSheet(
        viewModel = viewModel,
        sessionKey = opening.sessionKey,
        canChange = gatewayConnectionDisplay.isConnected && canAdminSessionSettings,
        onBack = {
          if (connectorPicker.admit(opening)) {
            connectorPicker.retire(opening)
            if (connectorsFromAccess) accessPicker.open(composerOwner, sessionKey) else attachmentPicker.open(composerOwner, sessionKey)
          }
        },
        onDismiss = { connectorPicker.retire(opening) },
        modifier = Modifier.foldAwareSheet(opening.geometry),
      )
    }
  }

  accessPicker.visible?.let { opening ->
    key(opening) {
      ChatAccessSheet(
        viewModel = viewModel,
        opening = opening,
        admit = { accessPicker.admit(opening) },
        onDismiss = { accessPicker.retire(opening) },
        onOpenTools = {
          accessPicker.retire(opening)
          connectorsFromAccess = true
          connectorPicker.open(composerOwner, sessionKey)
        },
      )
    }
  }

  branchOpening?.takeIf { branchPicker.visible === it.session }?.let { opening ->
    key(opening) {
      BranchSwitcherSheet(
        opening = opening.session,
        branches = sessionBranches,
        selectionEnabled =
          canAdminSessionSettings && !sessionBranchesLoading &&
            viewModel.canSwitchChatSessionBranch(opening.session.composerOwner, opening.selectionGeneration),
        onDismiss = {
          if (isCurrentBranchOpening(opening) && branchPicker.admit(opening.session)) branchPicker.retire(opening.session)
        },
        onSelect = { leafEntryId ->
          scope.launch {
            if (isCurrentBranchOpening(opening) && branchPicker.admit(opening.session) &&
              viewModel.canSwitchChatSessionBranch(opening.session.composerOwner, opening.selectionGeneration, leafEntryId) &&
              viewModel.switchChatSessionBranch(leafEntryId)
            ) {
              branchPicker.retire(opening.session)
            }
          }
        },
      )
    }
  }
  rewindTarget?.let { target ->
    ChatRewindSheet(
      target = target,
      replacesDraft = inputDrafts[composerOwner].isNotBlank() || attachments.isNotEmpty(),
      loadImage = viewModel::loadChatImageArtifact,
      onRewind = {
        rewindTarget = null
        viewModel.rewindChatAtEntry(target.entryId, composerOwner, selectionGeneration)
      },
      onDismiss = { rewindTarget = null },
    )
  }
  sharingPage?.let { page -> ChatSharingSheet(viewModel, page, onDismiss = { sharingPage = null }) }
  openBrowserTab?.let { tab ->
    ChatBrowserSheet(
      tabs = browserTabs,
      initialTab = tab,
      sessionKey = sessionKey,
      page = controlPage,
      connected = gatewayConnectionDisplay.isConnected,
      canControl = operatorScopesAllowAdmin(operatorScopes),
      onReconnect = viewModel::refreshGatewayConnection,
      onDismiss = { openBrowserTab = null },
    )
  }
  val quoteReference: (String) -> Unit = { reference ->
    if (viewModel.addChatReference(composerOwner, reference)) {
      reviewChanges = false
      openPullRequest = null
      Toast.makeText(context, nativeString("Reference added to chat"), Toast.LENGTH_SHORT).show()
    }
  }
  if (reviewChanges) SessionDiffSheet(viewModel, composerOwner, onDismiss = { reviewChanges = false }, onReference = quoteReference)
  openPullRequest?.let { opened ->
    val current = pullRequests.firstOrNull { it.reference == opened.reference } ?: return@let
    ChatPullRequestSheet(
      viewModel = viewModel,
      owner = composerOwner,
      pullRequest = current,
      hidden = hiddenPullRequestId(composerOwner, current) in hiddenPullRequests,
      onSetHidden = { viewModel.setChatPullRequestHidden(hiddenPullRequestId(composerOwner, current), it) },
      onReference = quoteReference,
      onDismiss = { openPullRequest = null },
      startWithOptions = opened.options,
    )
  }
}

internal enum class ChatOfflineNoticeKind { None, Reconnecting, Panel }

private const val CHAT_RECONNECT_HINT_MS = 3_000L
private const val CHAT_OFFLINE_DETAILS_MS = 15_000L

internal fun resolveChatOfflineNotice(
  display: GatewayConnectionDisplay,
  offlineMs: Long?,
): ChatOfflineNoticeKind =
  when {
    display.isConnected -> ChatOfflineNoticeKind.None
    offlineMs == null || display.statusText == "Offline" -> ChatOfflineNoticeKind.Panel
    display.problem?.run { pauseReconnect || isPairingRequired } == true -> ChatOfflineNoticeKind.Panel
    offlineMs >= CHAT_OFFLINE_DETAILS_MS -> ChatOfflineNoticeKind.Panel
    offlineMs >= CHAT_RECONNECT_HINT_MS -> ChatOfflineNoticeKind.Reconnecting
    else -> ChatOfflineNoticeKind.None
  }

@Composable
internal fun rememberChatOfflineNotice(display: GatewayConnectionDisplay): ChatOfflineNoticeKind {
  var wasConnected by rememberSaveable { mutableStateOf(display.isConnected) }
  if (display.isConnected || display.statusText == "Offline") {
    SideEffect { wasConnected = display.isConnected }
    return resolveChatOfflineNotice(display, null)
  }
  if (!wasConnected) return ChatOfflineNoticeKind.Panel

  val droppedAt = rememberSaveable { SystemClock.elapsedRealtime() }
  var elapsed by remember { mutableStateOf(SystemClock.elapsedRealtime() - droppedAt) }
  LaunchedEffect(droppedAt) {
    for (threshold in longArrayOf(CHAT_RECONNECT_HINT_MS, CHAT_OFFLINE_DETAILS_MS)) {
      delay(threshold - (SystemClock.elapsedRealtime() - droppedAt))
      elapsed = SystemClock.elapsedRealtime() - droppedAt
    }
  }
  return resolveChatOfflineNotice(display, elapsed)
}

@Composable
internal fun rememberChatPicker(
  viewModel: MainViewModel,
  targetAllowed: (ChatComposerOwner) -> Boolean = { true },
): ChatModelPickerSessionOwner {
  val activity = LocalActivity.current
  val view = LocalView.current
  val lifecycleOwner = LocalLifecycleOwner.current
  return remember(viewModel, activity, view, lifecycleOwner) {
    ChatModelPickerSessionOwner(activity, view, lifecycleOwner.lifecycle) { expected ->
      viewModel.isCurrentChatComposerOwner(expected) && targetAllowed(expected)
    }
  }
}

internal fun canStartNewChat(
  pendingRunCount: Int,
  hasQueuedMessage: Boolean,
  gatewayReady: Boolean,
): Boolean = gatewayReady && pendingRunCount == 0 && !hasQueuedMessage

@Composable
internal fun ChatNotice(
  title: String,
  body: String,
  actionBelow: Boolean = false,
  trailingContent: (@Composable () -> Unit)? = null,
) {
  Surface(
    modifier = Modifier.fillMaxWidth(),
    shape = RoundedCornerShape(ClawTheme.radii.panel),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Row(
      modifier = Modifier.padding(horizontal = 11.dp, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
      Box(modifier = Modifier.size(6.dp).background(ClawTheme.colors.warning, CircleShape))
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(text = title, style = ClawTheme.type.section, color = ClawTheme.colors.text)
        Text(text = body, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        if (actionBelow) trailingContent?.invoke()
      }
      if (!actionBelow) trailingContent?.invoke()
    }
  }
}

internal data class ChatContextSummary(
  val fraction: Float,
  val percent: Int,
  val overLimit: Boolean,
  val approximate: Boolean,
  val detail: String,
)

internal fun chatContextSummary(
  usage: ChatContextUsage,
  locale: Locale = Locale.getDefault(),
): ChatContextSummary? {
  val used = usage.totalTokens?.takeIf { it >= 0L } ?: return null
  val context = usage.contextTokens?.takeIf { it > 0L } ?: return null
  val share = used.toDouble() / context.toDouble()
  val approximate = usage.totalTokensFresh == false
  val approximation = if (approximate) "~" else ""
  val percent = (share * 100).roundToInt()
  return ChatContextSummary(
    fraction = share.coerceIn(0.0, 1.0).toFloat(),
    percent = percent,
    overLimit = used > context,
    approximate = approximate,
    detail = "$approximation${formatCompactTokenCount(used, locale)} / ${formatCompactTokenCount(context, locale)} \u00b7 $approximation$percent%",
  )
}

internal fun formatContextUsageTokens(
  value: Long?,
  locale: Locale = Locale.getDefault(),
): String = value?.takeIf { it >= 0L }?.let { formatCompactTokenCount(it, locale) } ?: "\u2014"

internal fun formatContextEstimatedCost(value: Double?): String {
  val cost = value?.takeIf { it.isFinite() && it >= 0.0 } ?: return "\u2014"
  val format =
    when {
      cost == 0.0 -> "%.2f"
      cost < 0.01 -> "%.4f"
      cost < 1.0 -> "%.3f"
      else -> "%.2f"
    }
  return "\u0024" + String.format(Locale.US, format, cost)
}

internal fun latestChatMessageCost(messages: List<ChatMessage>): ChatMessageCost? {
  for (message in messages.asReversed()) {
    when (message.transcriptMarker?.kind) {
      "compaction", "reset" -> return null
    }
    if (message.role != "assistant" || message.isSyntheticDisplay || message.isTranscriptOnlyOpenClawAssistant()) continue
    return message.cost
  }
  return null
}

internal fun isActiveSessionChoice(
  choiceKey: String,
  sessionKey: String,
  mainSessionKey: String,
): Boolean {
  val mainKey = mainSessionKey.trim().ifEmpty { "main" }
  val current = sessionKey.trim().let { if (it == "main" && mainKey != "main") mainKey else it }
  return choiceKey == current
}

internal data class ChatContextUsage(
  val totalTokens: Long?,
  val totalTokensFresh: Boolean?,
  val contextTokens: Long?,
  val inputTokens: Long? = null,
  val outputTokens: Long? = null,
  val estimatedCostUsd: Double? = null,
)

internal fun resolveChatContextUsage(
  sessionKey: String,
  mainSessionKey: String,
  sessions: List<ChatSessionEntry>,
): ChatContextUsage {
  val entry =
    sessions.firstOrNull {
      isActiveSessionChoice(
        choiceKey = it.key,
        sessionKey = sessionKey,
        mainSessionKey = mainSessionKey,
      )
    }
  return ChatContextUsage(
    totalTokens = entry?.totalTokens,
    totalTokensFresh = entry?.totalTokensFresh,
    contextTokens = entry?.contextTokens,
    // sessions.list owns run-cumulative usage across model calls, tools, and retries.
    // Transcript message usage remains a separate latest-model-call detail below.
    inputTokens = entry?.inputTokens,
    outputTokens = entry?.outputTokens,
    estimatedCostUsd = entry?.estimatedCostUsd,
  )
}

internal fun userFacingChatError(
  error: String,
  gatewayConnected: Boolean,
): String {
  val lower = error.lowercase(Locale.US)
  return when {
    lower.contains("not connected") && gatewayConnected -> nativeString("Chat is still checking Gateway health.")
    lower.contains("not connected") -> nativeString("The Gateway is offline. Check the connection and try again.")
    lower.contains("unauthorized") || lower.contains("auth") -> nativeString("Gateway authentication needs attention.")
    else -> error
  }
}
