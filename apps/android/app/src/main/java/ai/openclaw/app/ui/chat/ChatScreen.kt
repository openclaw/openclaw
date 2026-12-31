package ai.openclaw.app.ui.chat

import ai.openclaw.app.ChatDraftPlacement
import ai.openclaw.app.DesktopCommandPresentation
import ai.openclaw.app.GatewayApprovalKind
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.PendingAssistantAutoSend
import ai.openclaw.app.ProviderAuthController
import ai.openclaw.app.chat.ChatBrowserTab
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatFastMode
import ai.openclaw.app.chat.ChatFollowUpMode
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageCost
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.OUTBOX_RENAME_CHANGED_ERROR
import ai.openclaw.app.chat.OUTBOX_RENAME_UNVERIFIED_ERROR
import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.chat.SessionBranch
import ai.openclaw.app.chat.VoiceNoteRecorderState
import ai.openclaw.app.chat.chatMessagePeers
import ai.openclaw.app.chat.chatOutboxQueueFailureText
import ai.openclaw.app.chat.desktopHandoffQuestion
import ai.openclaw.app.chat.isTranscriptOnlyOpenClawAssistant
import ai.openclaw.app.chat.questionsForSession
import ai.openclaw.app.chat.queuedRenameTitle
import ai.openclaw.app.chat.resolveChatComposerOwner
import ai.openclaw.app.chat.resolveGatewayDefaultAgentId
import ai.openclaw.app.currentAppLanguage
import ai.openclaw.app.gatewayConnectionStatusForDisplay
import ai.openclaw.app.i18n.joinedNativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.operatorScopesAllowAdmin
import ai.openclaw.app.operatorScopesAllowRead
import ai.openclaw.app.operatorScopesAllowWrite
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.requiresSetup
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import ai.openclaw.app.selectedChatModelSendBlockingReason
import ai.openclaw.app.ui.AppModalBottomSheet
import ai.openclaw.app.ui.ChatExecApprovalCard
import ai.openclaw.app.ui.ProviderSignInDialog
import ai.openclaw.app.ui.TabletopPaneBounds
import ai.openclaw.app.ui.copyGatewayDiagnosticsReport
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.LARGE_FONT_SCALE
import ai.openclaw.app.ui.design.sessionColor
import ai.openclaw.app.ui.foldAwareSheet
import ai.openclaw.app.ui.gatewayDiagnosticsEndpoint
import ai.openclaw.app.ui.relativeSessionTime
import ai.openclaw.app.ui.rememberWindowDisplayFeatureState
import ai.openclaw.app.ui.sidebarAttentionSessionKey
import android.os.SystemClock
import android.widget.Toast
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.window.layout.DisplayFeature
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.Instant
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

private class ChatBranchOpening(
  val session: ChatModelPickerSession,
  val selectionGeneration: Long,
)

private data class ChatBrowserPresentation(
  val identity: List<String>,
  val tab: ChatBrowserTab,
)

/** Full chat surface that wires MainViewModel state to messages, attachments, voice, and composer actions. */
@Composable
internal fun ChatScreen(
  viewModel: MainViewModel,
  talkActive: Boolean,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onToggleTalk: () -> Unit,
  onOpenDashboard: (String) -> Unit,
  onOpenGatewaySettings: () -> Unit,
  onOpenProvidersModels: () -> Unit = onOpenGatewaySettings,
  onOpenAutomation: ((jobId: String) -> Unit)? = null,
  chatUnobscured: Boolean = true,
  tabletopPanes: TabletopPaneBounds? = null,
  features: List<DisplayFeature> = emptyList(),
  offlineNotice: ChatOfflineNoticeKind,
) {
  var liveCameraTarget by remember { mutableStateOf<SelectedTalkTarget?>(null) }
  var talkStarting by remember { mutableStateOf(false) }
  liveCameraTarget?.let { target ->
    key(target) { LiveCameraDialog(viewModel, target, onDismiss = { liveCameraTarget = null }) }
  }
  val messages by viewModel.chatMessages.collectAsState()
  val sideAnswers by viewModel.chatSideAnswers.collectAsState()
  val messageReactions by viewModel.chatMessageReactions.collectAsState()
  val canReact by viewModel.chatCanReact.collectAsState()
  val reactionViewerId by viewModel.chatReactionViewerId.collectAsState()
  val readerId by viewModel.chatReaderId.collectAsState()
  val browserPresentation =
    remember(messages) {
      messages.asReversed().firstNotNullOfOrNull { message ->
        message.content.indices.reversed().firstNotNullOfOrNull { index ->
          val activity = message.content[index].toolActivity
          activity?.browserTab?.let { tab ->
            ChatBrowserPresentation(
              identity = activity.toolCallId?.let { listOf("tool", it) } ?: listOf("message", message.id, index.toString()),
              tab = tab,
            )
          }
        }
      }
    }
  val dismissedBrowserPresentations by viewModel.chatBrowserDismissals.collectAsState()
  val controlPage by viewModel.gatewayControlPage.collectAsState()
  val sourcePreviewConfig by viewModel.gatewaySourcePreviewConfig.collectAsState()
  val historyLoading by viewModel.chatHistoryLoading.collectAsState()
  val historyAccess by viewModel.chatHistoryAccess.collectAsState()
  val historyPaging by viewModel.chatHistoryPaging.collectAsState()
  val sessionCreating by viewModel.chatSessionCreating.collectAsState()
  val errorText by viewModel.chatError.collectAsState()
  val errorOffersRefresh by viewModel.chatErrorOffersRefresh.collectAsState()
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
  val pendingToolCalls by viewModel.chatToolActivities.collectAsState()
  val questions by viewModel.chatQuestions.collectAsState()
  val approvalInbox by viewModel.execApprovalInbox.collectAsState()
  val progressCard by viewModel.chatProgressCard.collectAsState()
  val sessions by viewModel.chatSessions.collectAsState()
  val swarmGroups by viewModel.chatSwarmGroups.collectAsState()
  val sessionBranches by viewModel.chatSessionBranches.collectAsState()
  val sessionBranchesLoading by viewModel.chatSessionBranchesLoading.collectAsState()
  val sessionBranchSwitching by viewModel.chatSessionBranchSwitching.collectAsState()
  val chatCommands by viewModel.chatCommands.collectAsState()
  val chatDraft by viewModel.chatDraft.collectAsState()
  val chatShareDrafts by viewModel.chatShareDrafts.collectAsState()
  val pendingAssistantAutoSend by viewModel.pendingAssistantAutoSend.collectAsState()
  val assistantAutoSendInFlight by viewModel.assistantAutoSendInFlight.collectAsState()
  val remoteAddress by viewModel.remoteAddress.collectAsState()
  val outboxItems by viewModel.chatOutboxItems.collectAsState()
  val admittingMessageId by viewModel.chatAdmittingMessageId.collectAsState()
  val outboxPresentationRestored by viewModel.chatOutboxPresentationRestored.collectAsState()
  val messageSpeechState by viewModel.chatMessageSpeech.collectAsState()
  val manualHost by viewModel.manualHost.collectAsState()
  val manualPort by viewModel.manualPort.collectAsState()
  val manualTls by viewModel.manualTls.collectAsState()
  val modelCatalog by viewModel.chatModelCatalog.collectAsState()
  val modelFavorites by viewModel.modelFavorites.collectAsState()
  val modelRecents by viewModel.modelRecents.collectAsState()
  val selectedModelRef by viewModel.chatSelectedModelRef.collectAsState()
  val defaultModelRef by viewModel.chatDefaultModelRef.collectAsState()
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
  val fastMode = (activeSession?.effectiveFastMode ?: activeSession?.fastMode ?: selectedCatalogModel?.effectiveFastMode ?: ChatFastMode.Off).isEnabled
  val modelSelectionLocked = activeSession?.modelSelectionLocked == true
  val permissionModePending = activeSession?.permissionModePending == true
  val sessionSettingsPending = sessionKey in pendingSessionSettingsKeys
  val fastModeRequestSupported =
    fastModeRequestSupportedForSelection(
      selectedModelRef = selectedModelRef,
      sessionModelProvider = activeSession?.modelProvider,
      catalog = modelCatalog,
    )
  val fastModeSupported =
    fastModeSupportedForSelection(
      requestSupported = fastModeRequestSupported,
      hasConfiguredFastModeOverride = activeSession?.fastMode != null,
    )
  val gatewayAddress = gatewayDiagnosticsEndpoint(remoteAddress = remoteAddress, manualHost = manualHost, manualPort = manualPort, manualTls = manualTls)
  val gatewayProblemMessage = gatewayConnectionDisplay.problem?.message?.takeIf { it.isNotBlank() }
  val offlineStatus = gatewayConnectionStatusForDisplay(gatewayProblemMessage ?: gatewayConnectionDisplay.statusText)
  val gatewayOffline = !gatewayConnectionDisplay.isConnected
  val effectiveGatewayDefaultAgentId =
    resolveGatewayDefaultAgentId(activeGatewayStableId, gatewayDefaultAgentId, gatewayComposerDefaultAgentOwner)
  val sessionAgentId = resolveAgentIdFromMainSessionKey(sessionKey) ?: sessionOwnerAgentId ?: effectiveGatewayDefaultAgentId ?: "main"
  LaunchedEffect(activeGatewayStableId, sessionKey, selectionGeneration, sessionAgentId, gatewayConnectionDisplay.isConnected) {
    if (liveCameraTarget != null && (!gatewayConnectionDisplay.isConnected || liveCameraTarget != viewModel.selectedTalkTarget())) liveCameraTarget = null
  }
  val composerOwner =
    resolveChatComposerOwner(
      gatewayStableId = activeGatewayStableId,
      gatewayDefaultAgentId = sessionOwnerAgentId ?: gatewayDefaultAgentId,
      lastVerifiedOwner = if (sessionOwnerAgentId == null) gatewayComposerDefaultAgentOwner else null,
      sessionKey = sessionKey,
      mainSessionKey = mainSessionKey,
    )
  val currentSessionOutboxItems =
    outboxItemsForSession(
      items = outboxItems,
      sessionKey = sessionKey,
      mainSessionKey = mainSessionKey,
      ownerAgentId = composerOwner.agentId,
      messages = messages,
    )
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
  var providerSignIn by remember { mutableStateOf<ProviderAuthController?>(null) }

  fun openProviderSignIn() {
    val controller = viewModel.createProviderAuthController(composerOwner)
    if (controller != null) providerSignIn = controller else onOpenProvidersModels()
  }
  LaunchedEffect(composerOwner, selectionGeneration, gatewayConnectionDisplay.isConnected) {
    providerSignIn?.close()
    providerSignIn = null
  }
  providerSignIn?.let { controller ->
    ProviderSignInDialog(controller) {
      controller.close()
      providerSignIn = null
    }
  }
  val pendingApproval =
    approvalInbox.approvals.firstOrNull { approval ->
      val key = approval.sessionKey?.takeIf { it.isNotBlank() } ?: return@firstOrNull false
      approval.kind == GatewayApprovalKind.Exec &&
        sidebarAttentionSessionKey(key, approval.agentId ?: effectiveGatewayDefaultAgentId) == sidebarAttentionSessionKey(sessionKey, sessionAgentId)
    }
  val activeAgentId = sessionAgentId
  val activeAgent = gatewayAgents.firstOrNull { it.id == activeAgentId }
  val headerCatalogState by viewModel.sessionCatalogState.collectAsState()
  val activeSessionTitle = chatHeaderSessionTitle(activeSession) { nativeString("New chat") }
  val activeProjectLabel = chatHeaderProjectLabel(sessionKey = sessionKey, catalogs = headerCatalogState.catalogs)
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
  val canPresentDesktop = foreground && composerOwnerReady && chatUnobscured && !talkStarting && liveCameraTarget == null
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

  // Admission reads current settings, not the last composed enabled state.
  fun currentEffortSession() =
    viewModel.chatSessions.value.firstOrNull {
      isActiveSessionChoice(it.key, viewModel.chatSessionKey.value, viewModel.mainSessionKey.value)
    }

  fun currentFastModeRequestSupported() =
    fastModeRequestSupportedForSelection(
      selectedModelRef = viewModel.chatSelectedModelRef.value,
      sessionModelProvider = currentEffortSession()?.modelProvider,
      catalog = viewModel.chatModelCatalog.value,
    )

  fun canChangeThinking() =
    operatorScopesAllowWrite(viewModel.operatorScopes.value) &&
      chatThinkingSupported(
        selection = viewModel.chatThinkingLevelSelection.value,
        fallbackSupported = thinkingSupportedForSelection(viewModel.chatSelectedModelRef.value, viewModel.chatModelCatalog.value),
      )

  fun canChangeFastMode(expected: ChatComposerOwner) =
    chatFastModeControlEnabled(
      supported =
        fastModeSupportedForSelection(
          requestSupported = currentFastModeRequestSupported(),
          hasConfiguredFastModeOverride = currentEffortSession()?.fastMode != null,
        ),
      writeAuthorized = operatorScopesAllowWrite(viewModel.operatorScopes.value),
      connected = viewModel.gatewayConnectionDisplay.value.isConnected,
      gatewayAvailable = viewModel.chatHealthOk.value,
      loading = viewModel.chatHistoryLoading.value || viewModel.chatSessionCreating.value,
      sending = expected in composerState.sendStates.value,
      activeRun = viewModel.pendingRunCount.value > 0,
      streaming = viewModel.chatStreamingAssistant.value?.text != null,
      settingsMutationPending = viewModel.chatSessionKey.value in viewModel.chatPendingSessionSettingsKeys.value,
    )

  fun canChangeModel() = viewModel.gatewayConnectionDisplay.value.isConnected && operatorScopesAllowWrite(viewModel.operatorScopes.value)

  val modelPicker =
    rememberChatPicker(viewModel) {
      canChangeModel() || canChangeThinking()
    }
  val accessPicker = rememberChatPicker(viewModel) { canChangeModel() }
  val contextPicker =
    rememberChatPicker(viewModel) {
      viewModel.gatewayConnectionDisplay.value.isConnected && operatorScopesAllowRead(viewModel.operatorScopes.value)
    }
  var composerAnchor by remember { mutableStateOf<LayoutCoordinates?>(null) }

  var effortPreview by remember(
    modelPicker.visible,
    composerOwner,
    selectedModelRef,
    selectionGeneration,
    thinkingLevel,
    thinkingLevelSelection.options,
    canWriteSessionSettings,
  ) { mutableStateOf<String?>(null) }
  val reviewDiff = rememberChatPicker(viewModel)
  val attachmentPicker = rememberChatPicker(viewModel)
  val sendOptions = rememberChatPicker(viewModel)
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

  val pickers = listOf(modelPicker, accessPicker, contextPicker, reviewDiff, branchPicker, attachmentPicker, sendOptions)
  rememberWindowDisplayFeatureState { publication -> pickers.forEach { it.publishFeatures(publication) } }
  SideEffect {
    pickers.forEach { it.refreshTarget() }
    branchOpening?.let { isCurrentBranchOpening(it) }
  }
  DisposableEffect(pickers) {
    onDispose { pickers.forEach { it.dispose() } }
  }
  var detailsExpanded by rememberSaveable { mutableStateOf(false) }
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
  val modelChoices =
    remember(modelCatalog, modelFavorites, modelRecents) {
      chatModelPickerChoices(
        catalog = modelCatalog,
        favorites = modelFavorites,
        recents = modelRecents,
      )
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

  LaunchedEffect(composerOwner) {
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
    if (claimed.placement != ChatDraftPlacement.Replace) focusComposer(ComposerFocus.End)
  }

  LaunchedEffect(composerOwner, pendingSendAdmissionIds) {
    pendingSendAdmissionIds.forEach { admissionId ->
      viewModel.acknowledgeChatComposerSendAdmission(composerOwner, admissionId)
    }
  }

  // The process queue remembers the first owner; only an explicit alias/identity resolution
  // migrates that claim. Navigating elsewhere must never retarget a shared payload.
  LaunchedEffect(chatShareDraft?.id, lifecycleState, composerOwner, shareOwnerRevision) {
    if (!lifecycleState.isAtLeast(Lifecycle.State.RESUMED)) return@LaunchedEffect
    val share = chatShareDraft ?: return@LaunchedEffect
    val ownerSnapshot = composerOwner
    viewModel.withChatShareDraftLease(share.id, ownerSnapshot) {
      val staged =
        withContext(Dispatchers.IO) {
          stageChatShareDraft(share) { attachment ->
            loadSharedAttachment(resolver, attachment)
          }
        }
      if (!viewModel.isCurrentChatComposerOwner(ownerSnapshot)) return@withChatShareDraftLease
      if (viewModel.chatShareDraftForOwner(ownerSnapshot, mainSessionKey)?.id != share.id) {
        return@withChatShareDraftLease
      }
      // A non-resumed Activity must not acknowledge into its hidden composer; the next visible
      // Activity keeps the process-owned head and retries the complete import instead.
      if (!lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
        return@withChatShareDraftLease
      }
      // Keep the head pending through both mutations: Send stays gated until text and images
      // have been merged together, and disposal before this point leaves the head for retry.
      inputDrafts[ownerSnapshot] =
        mergeSharedChatText(sharedText = staged.text, currentInput = inputDrafts[ownerSnapshot])
      composerState.addAttachments(
        ownerSnapshot,
        staged.attachments,
        omittedBeforeAdmission = staged.failedAttachmentCount + staged.droppedAttachmentCount,
        unsupportedCount = staged.unsupportedAttachmentCount,
        unreadableMetadataCount = staged.unreadableMetadataCount,
      )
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

  val headerContent: @Composable ((() -> Unit)?, () -> Unit) -> Unit = { onJumpToLatest, dismissDetails ->
    ChatHeader(
      sessionOwner = composerOwner,
      contextUsage = contextUsage,
      contextEnabled = composerOwnerReady && gatewayConnectionDisplay.isConnected && operatorScopesAllowRead(operatorScopes),
      onOpenContext = {
        dismissDetails()
        contextPicker.open(composerOwner, sessionKey)
      },
      activeAgent = activeAgent,
      projectLabel = activeProjectLabel,
      sessionTitle = activeSessionTitle,
      sessionColor = activeSession?.color,
      showSidebarButton = showSidebarButton,
      onOpenSidebar = {
        dismissDetails()
        onOpenSidebar()
      },
      onJumpToLatest =
        onJumpToLatest?.let { jump ->
          {
            dismissDetails()
            jump()
          }
        },
      healthOk = healthOk,
      pendingRunCount = pendingRunCount,
      waitingForApproval = pendingApproval != null,
      sessionCreating = sessionCreating,
      newChatEnabled = newChatEnabled,
      workspaceGit = workspaceGit,
      sessionDiffAvailable = sessionDiffAvailable,
      branches = sessionBranches,
      branchSwitchEnabled = viewModel.isCurrentChatSelection(composerOwner, selectionGeneration),
      onNewChatInWorktree = {
        dismissDetails()
        startNewChat(true)
      },
      modelDiscoveryRetrying = modelDiscoveryRetrying,
      onRefresh = refreshChat,
      onOpenDashboard = {
        dismissDetails()
        onOpenDashboard(sessionKey)
      },
      onOpenBrowser =
        browserPresentation?.takeIf { composerOwnerReady }?.let {
          {
            dismissDetails()
            viewModel.reopenChatBrowser(composerOwner)
          }
        },
      onOpenReviewDiff = {
        dismissDetails()
        reviewDiff.open(composerOwner, sessionKey)
      },
      onOpenBranchSwitcher = {
        dismissDetails()
        openBranches()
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
  val conversationStatus: @Composable () -> Unit = {
    if (pendingApproval != null) {
      key(composerOwner, pendingApproval.id) {
        ChatExecApprovalCard(pendingApproval, viewModel.chatComposerAgentName(composerOwner), viewModel::resolveExecApproval)
      }
    }
    errorText?.takeIf { it.isNotBlank() }?.let { error ->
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
        TalkMicrophoneButton(
          muted = talkMicrophoneMuted,
          onClick = { viewModel.setTalkMicrophoneMuted(!talkMicrophoneMuted) },
        )
      }
    }
    ChatSwarmProgress(groups = swarmGroups)
  }
  val fastModeEnabled =
    chatFastModeControlEnabled(
      supported = fastModeSupported,
      writeAuthorized = canWriteSessionSettings,
      connected = gatewayConnectionDisplay.isConnected,
      gatewayAvailable = healthOk,
      loading = historyLoading || sessionCreating,
      sending = sendInFlight,
      activeRun = pendingRunCount > 0,
      streaming = streamingAssistant != null,
      settingsMutationPending = sessionSettingsPending,
    )

  fun sendDraft(
    owner: ChatComposerOwner,
    mode: ChatFollowUpMode = ChatFollowUpMode.Automatic,
  ) {
    // Re-read the ViewModel so a stale click callback cannot beat StateFlow recomposition.
    if (viewModel.chatShareDraftForOwner(owner, mainSessionKey) != null || owner in composerState.sendStates.value) return
    if (!viewModel.isCurrentChatComposerOwner(owner)) return
    val result = viewModel.beginChatComposerSend(owner = owner, thinking = viewModel.chatThinkingLevel.value, followUpMode = mode)
    sendMessageTooLong = result == ChatComposerSendStartResult.MessageTooLong
    sendCheckpointFull = result == ChatComposerSendStartResult.CheckpointFull
  }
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
    sideAnswers = sideAnswers,
    messageReactions = messageReactions,
    reactionViewerId = reactionViewerId,
    peers = peers,
    origins = origins,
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
    onReviewChanges = if (sessionDiffAvailable) ({ reviewDiff.open(composerOwner, sessionKey) }) else null,
    localSendAdmission = pendingSendAdmissionIds.lastOrNull(),
    activeRunCount = selectedActiveRun.count,
    waitingForApproval = pendingApproval != null,
    replyPhase = chatReplyPhase(selectedActiveRun, sendingMessageIds),
    messageDelivery = { message ->
      if (message.idempotencyKey?.removeSuffix(":user") in sendingMessageIds) ({ ChatSendingLabel() }) else null
    },
    activeRunId = selectedActiveRun.runId,
    activeRunThinking = selectedActiveRun.thinking,
    pendingToolCalls = pendingToolCalls,
    questions = sessionQuestions,
    streamingAssistant = streamingAssistant,
    refreshingReplies = refreshingReplies,
    healthOk = healthOk,
    gatewayOffline = gatewayOffline,
    showRecovery = offlineNotice == ChatOfflineNoticeKind.Panel,
    outboxItems = currentSessionOutboxItems.filterNot { it.id in renameWarnings || it.status == ChatOutboxStatus.Queued },
    recoveryOutboxItems =
      outboxItemsForRecovery(
        items = outboxItems,
      ),
    onRetryOutbox = viewModel::retryChatOutboxCommand,
    onDeleteOutbox = viewModel::deleteChatOutboxCommand,
    onResolveQuestion = viewModel::resolveChatQuestion,
    onQuestionDraftChanged = viewModel::updateChatQuestionDraft,
    onSkipQuestion = viewModel::skipChatQuestion,
    onOpenDesktop = { prompt ->
      if (composerOwnerReady && foreground && chatUnobscured) {
        presentedDesktopCommand = null
        desktopPromptOwner = prompt.promptOwner
      }
    },
    onStarterPrompt = { prompt -> if (viewModel.isCurrentChatComposerOwner(composerOwner)) inputDrafts[composerOwner] = prompt },
    onReplyMessage = { target -> if (viewModel.setChatReply(target, composerOwner)) focusComposer(ComposerFocus.End) },
    onReplyInNewChat = viewModel::replyInNewChat.takeIf { newChatEnabled && composerOwnerReady },
    originalRequest = originalRequest,
    onQuoteText = { value -> viewModel.quoteInChatDraft(value, composerOwner) },
    sessionActionsEnabled =
      pendingRunCount == 0 &&
        !sessionBranchSwitching &&
        outboxPresentationRestored &&
        currentSessionOutboxItems.none { it.status.isPending },
    onRewindMessage = { entryId -> viewModel.rewindChatAtEntry(entryId, composerOwner) },
    onForkMessage = { entryId -> viewModel.forkChatAtEntry(entryId, composerOwner, selectionGeneration) },
    speechState = messageSpeechState,
    onToggleListen = viewModel::toggleChatMessageSpeech,
    inlineMediaPlaybackBlocked = inlineMediaPlaybackBlocked,
    resolveInlineWidgetResource = viewModel::resolveInlineWidgetResource,
    sourcePreviewConfig = sourcePreviewConfig,
    loadSourceFavicon = viewModel::loadChatSourceFavicon,
    loadImageArtifact = viewModel::loadChatImageArtifact,
    loadMediaArtifact = viewModel::loadChatMediaArtifact,
    loadOutboxImagePreview = viewModel::loadChatOutboxImagePreview,
    modifier = Modifier.fillMaxSize().imePadding(),
    tabletopPanes = tabletopPanes,
    features = features,
    conversationStatus = conversationStatus,
    browser = { availableHeight ->
      if (composerOwnerReady && dismissedBrowserPresentations[composerOwner] != browserPresentation?.identity) {
        browserPresentation?.let { presentation ->
          key(composerOwner, selectionGeneration) {
            ChatBrowserCard(
              tab = presentation.tab,
              sessionKey = sessionKey,
              page = controlPage,
              connected = gatewayConnectionDisplay.isConnected,
              canControl = operatorScopesAllowAdmin(operatorScopes),
              availableHeight = availableHeight,
              onClose = { viewModel.dismissChatBrowser(composerOwner, presentation.identity) },
            )
          }
        }
      }
    },
    header = { onJumpToLatest, compactHeight, tabletop ->
      if ((!compactHeight || tabletop) && !detailsExpanded) headerContent(onJumpToLatest) { detailsExpanded = false }
    },
  ) { onJumpToLatest, compactHeight, tabletop ->
    ChatComposer(
      owner = composerOwner,
      onInputPositioned = { composerAnchor = it },
      agentName = viewModel.chatComposerAgentName(composerOwner),
      ownerReady = composerOwnerReady,
      compactHeight = compactHeight,
      detailsExpanded = detailsExpanded,
      onDetailsExpandedChange = { detailsExpanded = it },
      conversationHeader = { dismissDetails -> headerContent(onJumpToLatest, dismissDetails) },
      composerNotices = {
        ChatQueuedMessages(
          messages = remember(currentSessionOutboxItems, admittingMessageId) { chatWaitingMessages(currentSessionOutboxItems, admittingMessageId) },
          steering = steeringMessages,
          chatTitle = activeSessionTitle,
          loadImagePreview = viewModel::loadChatOutboxImagePreview,
          onEdit = viewModel::editQueuedChatMessage,
          onDiscard = viewModel::discardQueuedChatMessage,
        )
        if (!tabletop) conversationStatus()
        renameWarnings.forEach { (id, warning) ->
          ComposerWarning(warning) {
            TextButton(onClick = { if (viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) viewModel.retryChatOutboxCommand(id) }) { Text(nativeString("Retry")) }
            TextButton(onClick = { if (viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) viewModel.deleteChatOutboxCommand(id) }) { Text(nativeString("Delete")) }
          }
        }
        replies[composerOwner]?.let { target ->
          ChatReplyPill(
            target = target,
            onOpenOriginal = target.entryId?.let { id -> { originalRequest = ChatOriginalRequest(id) } },
            onCancel = { viewModel.setChatReply(null, composerOwner) },
          )
        }
      },
      progressCard = progressCard,
      progressCardPaused = progressCard?.let { progressCardIsPaused(it, selectedActiveRun.count, activeSession) } == true,
      focusRequest = composerFocus?.takeIf { foreground && chatUnobscured && pickers.none { it.visible != null } },
      onFocusHandled = { composerFocus = null },
      onFocusEnd = { focusComposer(ComposerFocus.End) },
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
                chatSelectedEffortLabel(effortPreview ?: thinkingLevel, thinkingLevelSelection.options, currentAppLanguage().languageTag)
              } else {
                null
              },
            fast = fastMode,
          )
        },
      modelPickerEnabled = canWriteSessionSettings && (gatewayConnectionDisplay.isConnected || thinkingSupported),
      permissionLabel = if (permissionModePending) nativeString("Applying permissions…") else chatPermissionModeLabel(activeSession?.permissionMode),
      permissionsEnabled = gatewayConnectionDisplay.isConnected && canWriteSessionSettings,
      offlineNotice = if (healthOk) ChatOfflineNoticeKind.None else offlineNotice,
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
      onOpenModelPicker = { modelPicker.open(composerOwner, sessionKey) },
      onOpenPermissions = { accessPicker.open(composerOwner, sessionKey) },
      onOpenAttachments = { attachmentPicker.open(composerOwner, sessionKey) },
      onRemoveAttachment = { id -> composerState.removeAttachments(composerOwner, setOf(id)) },
      onRetryAttachment = { id -> viewModel.retryChatComposerAttachment(id) },
      shareReview = {},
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
            val transcript = dictationController.start()
            // Recognition can finish after navigation. Only the composer that started
            // dictation may receive its transcript; otherwise a late result crosses drafts.
            if (transcript != null && viewModel.isCurrentChatComposerOwner(ownerSnapshot)) {
              inputDrafts[ownerSnapshot] =
                appendChatDictationTranscript(inputDrafts[ownerSnapshot], transcript)
            }
            // Send waits for the last words. A recognition failure keeps the draft for another try.
            val send = sendAfterDictation && dictationController.state.value !is ChatDictationState.Failure
            sendAfterDictation = false
            if (send) sendDraft(ownerSnapshot)
          }
        }
      },
      talkActive = talkActive,
      talkStarting = talkStarting,
      onToggleTalk = {
        if (talkActive || viewModel.talkSetupReadiness.value.launch.requiresSetup) {
          onToggleTalk()
        } else if (!talkStarting) {
          val target = viewModel.selectedTalkTarget()
          talkStarting = true
          scope.launch {
            try {
              if (viewModel.shouldStartWebRtcTalk(target)) liveCameraTarget = target else onToggleTalk()
            } catch (failure: CancellationException) {
              throw failure
            } catch (_: Exception) {
              viewModel.showTalkSetupMessage(nativeText("Could not load Talk configuration. Check the selected Gateway and try again."))
            } finally {
              talkStarting = false
            }
          }
        }
      },
      onFixConnection = onOpenGatewaySettings,
      onRetryConnection = viewModel::refreshGatewayConnection,
      onOpenProvidersModels = { openProviderSignIn() },
      onCopyDiagnostics = {
        copyGatewayDiagnosticsReport(
          context = context,
          screen = "chat composer",
          gatewayAddress = gatewayAddress,
          statusText = offlineStatus,
        )
      },
      onAbort = viewModel::abortChat,
      onSend = { sendDraft(composerOwner, ChatFollowUpMode.Automatic) },
      onOpenSendOptions =
        if (healthOk && selectedActiveRun.count > 0 && !selectedActiveRun.stopping) {
          { sendOptions.open(composerOwner, sessionKey) }
        } else {
          null
        },
    )
  }

  sendOptions.visible?.let { opening ->
    key(opening) {
      ChatSendOptions(
        opening = opening,
        composerAnchor = composerAnchor,
        admit = { sendOptions.admit(opening) },
        onDismiss = { sendOptions.retire(opening) },
        onSend = { mode -> sendDraft(opening.composerOwner, mode) },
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
      ChatComposerPopover(
        geometry = opening.geometry,
        title = nativeString("Context window"),
        composerAnchor = composerAnchor,
        admit = { contextPicker.admit(opening) },
        onDismiss = { contextPicker.retire(opening) },
      ) {
        ChatContextPopoverContent(contextUsage, messages)
      }
    }
  }

  modelPicker.visible?.let { opening ->
    // Capture values, not the collectAsState delegates: an old callback must not
    // adopt a new model/profile before Compose replaces its slider subtree.
    val modelRef = selectedModelRef
    val generation = selectionGeneration
    val selectedId = thinkingLevel
    val options = thinkingLevelSelection.options

    fun selectionIsCurrent() =
      viewModel.isCurrentChatSelection(opening.composerOwner, generation) &&
        viewModel.chatSelectedModelRef.value == modelRef &&
        viewModel.chatThinkingLevel.value == selectedId &&
        viewModel.chatThinkingLevelSelection.value.options == options

    // The original callback target never becomes the newest opening after a coalesced close/open.
    fun currentSession() =
      viewModel.chatSessions.value.firstOrNull {
        isActiveSessionChoice(it.key, opening.sessionKey, viewModel.mainSessionKey.value)
      }

    key(opening) {
      ChatComposerPopover(
        geometry = opening.geometry,
        title = nativeString("Model"),
        composerAnchor = composerAnchor,
        admit = { modelPicker.admit(opening) },
        onDismiss = { modelPicker.retire(opening) },
      ) { admitAction ->
        ChatModelPickerContent(
          models = modelChoices,
          favorites = modelFavorites.toSet(),
          selectedModelLabel = selectedModelLabel.orEmpty(),
          selectedModelRef = selectedModelRef,
          defaultModelRef = defaultModelRef,
          modelSelectionLocked = modelSelectionLocked,
          selectionEnabled = gatewayConnectionDisplay.isConnected,
          effortControls =
            if (!thinkingSupported && !fastModeEnabled && !fastMode) {
              null
            } else {
              {
                ChatEffortControls(
                  admit = admitAction,
                  modelRef = modelRef,
                  selectionGeneration = generation,
                  options = options,
                  selectedId = selectedId,
                  thinkingSupported = thinkingSupported,
                  thinkingLevelEnabled = canWriteSessionSettings,
                  fastMode = fastMode,
                  fastModeEnabled = canChangeFastMode(opening.composerOwner),
                  onPreviewChange = { level ->
                    if (level == null || (selectionIsCurrent() && modelPicker.admit(opening) && canChangeThinking())) {
                      effortPreview = level
                    }
                  },
                  onSelect = { level ->
                    if (selectionIsCurrent() && modelPicker.admit(opening) && canChangeThinking()) {
                      viewModel.setChatThinkingLevel(level)
                    }
                  },
                  onFastModeChange = { enabled ->
                    if (selectionIsCurrent() && modelPicker.admit(opening) && canChangeFastMode(opening.composerOwner)) {
                      viewModel.setChatSessionFastMode(
                        sessionKey = opening.sessionKey,
                        enabled = enabled,
                        clearOverride = !currentFastModeRequestSupported(),
                      )
                    }
                  },
                )
              }
            },
          admit = admitAction,
          onSelect = { modelRef ->
            val model = viewModel.chatModelCatalog.value.firstOrNull { it.providerQualifiedRef() == modelRef }
            if (modelPicker.admit(opening) && currentSession()?.modelSelectionLocked != true &&
              (modelRef == null || model?.let(::chatModelPickerAction) == ChatModelPickerAction.Select)
            ) {
              modelPicker.retire(opening)
              viewModel.setChatSessionModel(sessionKey = opening.sessionKey, modelRef = modelRef)
            }
          },
          onOpenProviders = { ref ->
            val model = viewModel.chatModelCatalog.value.firstOrNull { it.providerQualifiedRef() == ref }
            if (modelPicker.admit(opening) &&
              model?.let(::chatModelPickerAction) == ChatModelPickerAction.OpenProviders
            ) {
              modelPicker.retire(opening)
              openProviderSignIn()
            }
          },
          onToggleFavorite = { ref ->
            val model = viewModel.chatModelCatalog.value.firstOrNull { it.providerQualifiedRef() == ref }
            if (modelPicker.admit(opening) && currentSession()?.modelSelectionLocked != true &&
              model != null && model.available != false
            ) {
              viewModel.toggleModelFavorite(ref)
            }
          },
        )
      }
    }
  }

  accessPicker.visible?.let { opening ->
    fun currentSession() =
      viewModel.chatSessions.value.firstOrNull {
        isActiveSessionChoice(it.key, opening.sessionKey, viewModel.mainSessionKey.value)
      }

    fun admitPermissions(): Boolean =
      accessPicker.admit(opening) &&
        viewModel.chatPermissionSettingsAvailable.value &&
        currentSession()?.let { !it.sessionId.isNullOrBlank() && it.permissionModePending != true } == true &&
        opening.sessionKey !in viewModel.chatPendingSessionSettingsKeys.value

    key(opening) {
      ChatComposerPopover(
        geometry = opening.geometry,
        title = nativeString("Permissions"),
        composerAnchor = composerAnchor,
        admit = { accessPicker.admit(opening) },
        onDismiss = { accessPicker.retire(opening) },
        maximumWidth = 340.dp,
      ) { admitAction ->
        Column {
          val notice =
            when {
              permissionModePending -> nativeString("Applying permissions…")
              !permissionSettingsAvailable -> nativeString("Update the Gateway to change session permissions.")
              activeSession?.sessionId.isNullOrBlank() -> nativeString("Refresh this chat before changing permissions.")
              else -> null
            }
          notice?.let { Text(it, style = ClawTheme.type.caption, modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) }
          ChatPermissionPicker(
            selectedMode = activeSession?.permissionMode,
            canSelectFull = canAdminSessionSettings,
            enabled =
              permissionSettingsAvailable && !activeSession?.sessionId.isNullOrBlank() &&
                gatewayConnectionDisplay.isConnected && canWriteSessionSettings && !permissionModePending && !sessionSettingsPending,
            onBack = { if (admitAction()) accessPicker.retire(opening) },
            onSelect = { mode ->
              if (admitAction() && admitPermissions() && canSelectChatPermissionMode(mode, operatorScopesAllowAdmin(viewModel.operatorScopes.value))) {
                viewModel.setChatSessionPermissionMode(opening.sessionKey, mode)
                accessPicker.retire(opening)
              }
            },
          )
        }
      }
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
  reviewDiff.visible?.let { opening ->
    key(opening) {
      SessionDiffSheet(
        viewModel = viewModel,
        opening = opening,
        admit = { reviewDiff.admit(opening) },
        onDismiss = { if (reviewDiff.admit(opening)) reviewDiff.retire(opening) },
        onReference = { reference ->
          if (reviewDiff.admit(opening) && viewModel.isCurrentChatComposerOwner(opening.composerOwner)) {
            val owner = opening.composerOwner
            val draft = inputDrafts[owner]
            inputDrafts[owner] = draft + (if (draft.isEmpty() || draft.endsWith("\n")) "" else "\n") + reference
            reviewDiff.retire(opening)
            Toast.makeText(context, nativeString("Reference added to chat"), Toast.LENGTH_SHORT).show()
          }
        },
      )
    }
  }
}

internal enum class ChatOfflineNoticeKind { None, Reconnecting, Panel }

private const val CHAT_RECONNECT_HINT_MS = 3_000L

internal fun resolveChatOfflineNotice(
  display: GatewayConnectionDisplay,
  offlineMs: Long?,
): ChatOfflineNoticeKind =
  when {
    display.isConnected -> ChatOfflineNoticeKind.None
    offlineMs == null || display.statusText == "Offline" -> ChatOfflineNoticeKind.Panel
    display.problem?.run { pauseReconnect || isPairingRequired } == true -> ChatOfflineNoticeKind.Panel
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
    delay(CHAT_RECONNECT_HINT_MS - (SystemClock.elapsedRealtime() - droppedAt))
    elapsed = SystemClock.elapsedRealtime() - droppedAt
  }
  return resolveChatOfflineNotice(display, elapsed)
}

@Composable
private fun rememberChatPicker(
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun BranchSwitcherSheet(
  opening: ChatModelPickerSession,
  branches: List<SessionBranch>,
  selectionEnabled: Boolean,
  onDismiss: () -> Unit,
  onSelect: (String) -> Unit,
) {
  AppModalBottomSheet(
    modifier = Modifier.foldAwareSheet(opening.geometry),
    onDismissRequest = onDismiss,
    sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    containerColor = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
  ) {
    LazyColumn(
      modifier = Modifier.fillMaxWidth().heightIn(max = 560.dp),
      contentPadding = PaddingValues(bottom = 24.dp),
    ) {
      item {
        Text(
          text = nativeString("Switch branch"),
          modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
          style = ClawTheme.type.title,
          color = ClawTheme.colors.text,
        )
        HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
      }
      itemsIndexed(branches, key = { _, branch -> branch.leafEntryId }) { _, branch ->
        Surface(
          onClick = { if (!branch.active) onSelect(branch.leafEntryId) },
          enabled = selectionEnabled && !branch.active,
          modifier = Modifier.semantics { selected = branch.active },
          color = if (branch.active) ClawTheme.colors.surfacePressed else Color.Transparent,
          contentColor = ClawTheme.colors.text,
        ) {
          Row(
            modifier = Modifier.fillMaxWidth().heightIn(min = ClawTheme.spacing.touchTarget).padding(horizontal = 20.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
          ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
              Text(
                text = branch.headline.trim().takeIf(String::isNotEmpty) ?: nativeString("Untitled branch"),
                style = ClawTheme.type.body,
                color = ClawTheme.colors.text,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
              )
              Text(
                text = branchMetadataText(branch),
                style = ClawTheme.type.caption,
                color = ClawTheme.colors.textMuted,
              )
            }
            if (branch.active) {
              Icon(
                imageVector = Icons.Default.Check,
                contentDescription = nativeString("Current branch"),
                tint = ClawTheme.colors.primary,
              )
            }
          }
        }
      }
    }
  }
}

internal fun branchMessageCountText(count: Int): String = nativeString("Messages: \$count", count)

internal fun branchMetadataText(branch: SessionBranch): String {
  val count = branchMessageCountText(branch.messageCount)
  val updated =
    branch.updatedAt
      ?.let { timestamp -> runCatching { Instant.parse(timestamp).toEpochMilli() }.getOrNull() }
      ?.let(::relativeSessionTime)
  return if (updated == null) count else nativeString("\$count · \$updated", count, updated)
}

internal data class ChatContextSummary(
  val fraction: Float,
  val approximate: Boolean,
  val detail: String,
)

internal fun chatContextSummary(
  usage: ChatContextUsage,
  locale: Locale = Locale.getDefault(),
): ChatContextSummary? {
  val used = usage.totalTokens?.takeIf { it >= 0L } ?: return null
  val context = usage.contextTokens?.takeIf { it > 0L } ?: return null
  val fraction = (used.toDouble() / context.toDouble()).coerceIn(0.0, 1.0).toFloat()
  val approximate = usage.totalTokensFresh == false
  val approximation = if (approximate) "~" else ""
  val percent = (fraction * 100).roundToInt()
  return ChatContextSummary(
    fraction = fraction,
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

private fun isActiveSessionChoice(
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
    lower.contains("not connected") -> nativeString("Gateway is offline. Fix the connection below or copy diagnostics.")
    lower.contains("unauthorized") || lower.contains("auth") -> nativeString("Gateway authentication needs attention.")
    else -> error
  }
}
