package ai.openclaw.app.ui.chat

import ai.openclaw.app.ChatDraftPlacement
import ai.openclaw.app.DesktopCommandPresentation
import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.GatewayApprovalKind
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewayModelSummary
import ai.openclaw.app.GatewayModelUnavailableReason
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.NodeApp
import ai.openclaw.app.PendingAssistantAutoSend
import ai.openclaw.app.ProviderAuthController
import ai.openclaw.app.R
import ai.openclaw.app.SessionCatalog
import ai.openclaw.app.chat.ChatBrowserTab
import ai.openclaw.app.chat.ChatCommandEntry
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatDiffStat
import ai.openclaw.app.chat.ChatFastMode
import ai.openclaw.app.chat.ChatHistoryAccess
import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatMessageCost
import ai.openclaw.app.chat.ChatOutboxAttachment
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.ChatPendingToolCall
import ai.openclaw.app.chat.ChatPermissionMode
import ai.openclaw.app.chat.ChatPlanStepStatus
import ai.openclaw.app.chat.ChatProgressCard
import ai.openclaw.app.chat.ChatQuestionDraft
import ai.openclaw.app.chat.ChatQuestionPrompt
import ai.openclaw.app.chat.ChatReactionSummary
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatThinkingLevelOption
import ai.openclaw.app.chat.ChatThinkingLevelSelection
import ai.openclaw.app.chat.ChatToolActivity
import ai.openclaw.app.chat.ChatTranscriptAnchorState
import ai.openclaw.app.chat.ChatWidgetResource
import ai.openclaw.app.chat.MessageSpeechPhase
import ai.openclaw.app.chat.MessageSpeechState
import ai.openclaw.app.chat.OUTBOX_RENAME_CHANGED_ERROR
import ai.openclaw.app.chat.OUTBOX_RENAME_UNVERIFIED_ERROR
import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.chat.SessionBranch
import ai.openclaw.app.chat.VoiceNoteRecorderState
import ai.openclaw.app.chat.chatOutboxQueueFailureText
import ai.openclaw.app.chat.desktopHandoffQuestion
import ai.openclaw.app.chat.isTranscriptOnlyOpenClawAssistant
import ai.openclaw.app.chat.questionsForSession
import ai.openclaw.app.chat.queuedRenameTitle
import ai.openclaw.app.chat.resolveChatComposerOwner
import ai.openclaw.app.chat.resolveGatewayDefaultAgentId
import ai.openclaw.app.currentAppLanguage
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.gateway.GatewayLoadedMedia
import ai.openclaw.app.gateway.GatewayMediaKind
import ai.openclaw.app.gateway.GatewaySourcePreviewConfig
import ai.openclaw.app.gatewayConnectionStatusForDisplay
import ai.openclaw.app.i18n.NativeText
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
import ai.openclaw.app.requiresSetup
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import ai.openclaw.app.selectedChatModelSendBlockingReason
import ai.openclaw.app.ui.AppModalBottomSheet
import ai.openclaw.app.ui.ChatExecApprovalCard
import ai.openclaw.app.ui.FoldAwareDropdownMenu
import ai.openclaw.app.ui.FoldAwareMenuItem
import ai.openclaw.app.ui.ProviderSignInDialog
import ai.openclaw.app.ui.TabletopPaneBounds
import ai.openclaw.app.ui.copyGatewayDiagnosticsReport
import ai.openclaw.app.ui.design.ClawAgentAvatar
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ProviderBrandIcon
import ai.openclaw.app.ui.design.agentAvatarSource
import ai.openclaw.app.ui.design.sessionColor
import ai.openclaw.app.ui.foldAwareSheet
import ai.openclaw.app.ui.gatewayDiagnosticsEndpoint
import ai.openclaw.app.ui.localizedUppercase
import ai.openclaw.app.ui.relativeSessionTime
import ai.openclaw.app.ui.rememberWindowDisplayFeatureState
import ai.openclaw.app.ui.sessionPresentationTitle
import ai.openclaw.app.ui.sidebarAttentionSessionKey
import ai.openclaw.app.ui.sidebarCatalogHosts
import android.icu.text.BreakIterator
import android.os.SystemClock
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.EaseOut
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.interaction.Interaction
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.AdminPanelSettings
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Checklist
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.CreateNewFolder
import androidx.compose.material.icons.filled.Dashboard
import androidx.compose.material.icons.filled.Difference
import androidx.compose.material.icons.filled.GppMaybe
import androidx.compose.material.icons.filled.HourglassEmpty
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Language
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.Policy
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.Shield
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.StarBorder
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Videocam
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderState
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.autoSaver
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.CompositingStrategy
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.input.key.onPreInterceptKeyBeforeSoftKeyboard
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import androidx.window.layout.DisplayFeature
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.Instant
import java.util.Locale
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlin.math.sin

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

internal enum class ChatComposerPrimaryAction {
  None,
  Stop,
  Send,
  Talk,
}

/** New drafts can steer an active run; Talk retains its independent voice controls. */
internal fun resolveChatComposerPrimaryAction(
  talkActive: Boolean,
  runActive: Boolean,
  hasContent: Boolean,
): ChatComposerPrimaryAction =
  when {
    hasContent && !talkActive -> ChatComposerPrimaryAction.Send
    runActive -> ChatComposerPrimaryAction.Stop
    talkActive -> ChatComposerPrimaryAction.None
    else -> ChatComposerPrimaryAction.Talk
  }

private enum class ComposerFocus { PreserveSelection, End }

private enum class ChatComposerPickerPage { Models, Permissions }

private const val PRIMARY_ACTION_REPEAT_TAP_WINDOW_MS = 700L

internal object ChatUserMessageDisclosurePolicy {
  const val collapsedLineLimit = 12
  const val collapsedCharacterLimit = 700
  private val loneCarriageReturn = Regex("""\r(?!\n)""")

  fun collapsedPreview(text: String): String? {
    var end = minOf(text.length, collapsedCharacterLimit)
    var lineCount = 1
    for (index in 0 until end) {
      val char = text[index]
      if (char != '\r' && char != '\n') continue
      if (char == '\n' && index > 0 && text[index - 1] == '\r') continue
      if (lineCount == collapsedLineLimit) {
        end = index
        break
      }
      lineCount += 1
    }
    if (end == text.length) return null
    // One code point beyond the cutoff lets ICU recognize a cluster that crosses it.
    val boundaries = BreakIterator.getCharacterInstance(Locale.ROOT)
    boundaries.setText(text.substring(0, text.offsetByCodePoints(end, 1)))
    if (!boundaries.isBoundary(end)) end = boundaries.preceding(end)
    // Compose Text needs LF to display a lone CR as a line break in the folded preview.
    return text.substring(0, end).trimEnd().replace(loneCarriageReturn, "\n") + "…"
  }
}

internal fun shouldUseUserMessageDisclosure(
  isUser: Boolean,
  content: List<ChatMessageContent>,
): Boolean =
  isUser &&
    content.isNotEmpty() &&
    content.all { it.type == "text" } &&
    ChatUserMessageDisclosurePolicy.collapsedPreview(chatMessagePlainText(content)) != null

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
  chatUnobscured: Boolean = true,
  tabletopPanes: TabletopPaneBounds? = null,
  features: List<DisplayFeature> = emptyList(),
  offlineNotice: ChatOfflineNoticeKind,
) {
  var liveCameraTarget by remember { mutableStateOf<SelectedTalkTarget?>(null) }
  val canMonitorReplies = chatUnobscured && !talkActive && liveCameraTarget == null
  LaunchedEffect(viewModel, canMonitorReplies) {
    if (canMonitorReplies) viewModel.monitorActiveReplyConnection()
  }
  var talkStarting by remember { mutableStateOf(false) }
  liveCameraTarget?.let { target ->
    key(target) { LiveCameraDialog(viewModel, target, onDismiss = { liveCameraTarget = null }) }
  }
  val messages by viewModel.chatMessages.collectAsState()
  val sideAnswers by viewModel.chatSideAnswers.collectAsState()
  val messageReactions by viewModel.chatMessageReactions.collectAsState()
  val canReact by viewModel.chatCanReact.collectAsState()
  val reactionViewerId by viewModel.chatReactionViewerId.collectAsState()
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
  val transcriptAnchor by viewModel.chatTranscriptAnchor.collectAsState()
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
  val captureCamera = rememberChatCameraCapture(viewModel, composerOwner, mainSessionKey)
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
    composerState.hasPendingImport(composerOwner) ||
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

  val modelPicker =
    rememberChatPicker(viewModel) {
      viewModel.gatewayConnectionDisplay.value.isConnected && operatorScopesAllowWrite(viewModel.operatorScopes.value)
    }
  val contextPicker =
    rememberChatPicker(viewModel) {
      viewModel.gatewayConnectionDisplay.value.isConnected && operatorScopesAllowRead(viewModel.operatorScopes.value)
    }
  var modelPickerPage by remember { mutableStateOf(ChatComposerPickerPage.Models) }
  var composerAnchor by remember { mutableStateOf<LayoutCoordinates?>(null) }

  fun openComposerPicker(page: ChatComposerPickerPage) {
    val previous = modelPicker.visible
    modelPicker.open(composerOwner, sessionKey)
    if (modelPicker.visible !== previous) modelPickerPage = page
  }

  val effortPicker = rememberChatPicker(viewModel) { expected -> canChangeThinking() || canChangeFastMode(expected) }
  var effortPreview by remember(
    effortPicker.visible,
    composerOwner,
    selectedModelRef,
    selectionGeneration,
    thinkingLevel,
    thinkingLevelSelection.options,
    canWriteSessionSettings,
  ) { mutableStateOf<String?>(null) }
  val reviewDiff = rememberChatPicker(viewModel)
  val attachmentPicker = rememberChatPicker(viewModel)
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

  val pickers = listOf(modelPicker, contextPicker, effortPicker, reviewDiff, branchPicker, attachmentPicker)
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
    } else {
      selectedModelRef?.let { selected ->
        selectedCatalogModel?.name?.takeIf { it.isNotBlank() }
          ?: selected.substringAfterLast('/')
      } ?: nativeString("Model")
    }
  val modelUnavailableReason =
    selectedChatModelSendBlockingReason(
      gatewayReady = healthOk,
      selectedModelRef = selectedModelRef,
      catalog = modelCatalog,
    )
  val modelUnavailableMessage = chatModelUnavailableText(modelUnavailableReason)
  val micCaptureActive = micEnabled || micIsListening || micCooldown || talkModeEnabled || talkModeListening
  val voiceNoteRecorder =
    rememberVoiceNoteRecorderController(
      viewModel = viewModel,
      ownerKey = composerOwner,
      mainSessionKey = mainSessionKey,
      onFinished = { recordingId, attachment ->
        val lease = voiceNoteCommitCheckpoint.consume(recordingId) ?: return@rememberVoiceNoteRecorderController
        composerState.addAuthorizedAttachments(lease.owner, lease.authorizationId, listOf(attachment))
      },
    )
  val voiceNoteState by voiceNoteRecorder.state.collectAsState()
  val voiceNoteElapsedMs by voiceNoteRecorder.elapsedMs.collectAsState()
  val voiceNoteLevel by voiceNoteRecorder.inputLevel.collectAsState()
  val dictationController = rememberChatDictationController(viewModel)
  val dictationState by dictationController.state.collectAsState()
  val dictationPartialTranscript by dictationController.partialTranscript.collectAsState()
  val dictationActive = dictationState.isActive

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
    viewModel.importChatComposerAttachments(importOwner, lease.authorizationId, currentPickerMainSessionKey, uris, maxAttempts) { uri ->
      loadPickedMediaOrDocumentAttachment(resolver, uri)
    }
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
    if (claimed.placement == ChatDraftPlacement.BeforeExisting) focusComposer(ComposerFocus.End)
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

  val headerContent: @Composable ((() -> Unit)?, () -> Unit) -> Unit = { jumpMenuAction, dismissDetails ->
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
      jumpMenuAction = jumpMenuAction,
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
        if (viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) {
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
      },
    )
  }
  val conversationStatus: @Composable () -> Unit = {
    if (pendingApproval != null) {
      key(composerOwner, pendingApproval.id) {
        ChatExecApprovalCard(pendingApproval, viewModel.chatComposerAgentName(composerOwner), viewModel::resolveExecApproval)
      }
    }
    errorText?.takeIf { it.isNotBlank() }?.let { error ->
      ChatNotice(
        title = nativeString("Chat needs attention"),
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
  ChatMessageList(
    sessionKey = sessionKey,
    mainSessionKey = mainSessionKey,
    fullMessageOwner = composerOwner,
    selectionGeneration = selectionGeneration,
    gatewayCatalogRevision = gatewayCatalogRevision,
    prepareFullMessageRead = { message -> viewModel.prepareFullMessageRead(composerOwner, selectionGeneration, gatewayCatalogRevision, message) },
    session = activeSession,
    messages = messages,
    sideAnswers = sideAnswers,
    messageReactions = messageReactions,
    reactionViewerId = reactionViewerId,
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
    transcriptAnchor = transcriptAnchor,
    historyLoading = historyLoading,
    historyAccess = historyAccess,
    historyPaging = historyPaging,
    onRefresh = refreshChat,
    onLoadHistoryPage = { older ->
      if (viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) viewModel.loadChatHistoryPage(older)
    },
    localSendAdmission = pendingSendAdmissionIds.lastOrNull(),
    activeRunCount = selectedActiveRun.count,
    waitingForApproval = pendingApproval != null,
    activeRunId = selectedActiveRun.runId,
    activeRunClockKey = selectedActiveRun.clockKey,
    activeRunOutputTokens = selectedActiveRun.outputTokens,
    pendingToolCalls = pendingToolCalls,
    questions = sessionQuestions,
    streamingAssistant = streamingAssistant,
    refreshingReplies = refreshingReplies,
    healthOk = healthOk,
    gatewayOffline = gatewayOffline,
    showRecovery = offlineNotice == ChatOfflineNoticeKind.Panel,
    outboxItems = currentSessionOutboxItems.filterNot { it.id in renameWarnings },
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
    onReplyMessage = { value -> viewModel.setChatReplyDraft(value, composerOwner) },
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
    detailsExpanded = detailsExpanded,
    header = { jumpMenuAction, compactHeight, tabletop ->
      if ((!compactHeight || tabletop) && !detailsExpanded) headerContent(jumpMenuAction) { detailsExpanded = false }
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
        if (!tabletop) conversationStatus()
        renameWarnings.forEach { (id, warning) ->
          ComposerWarning(warning) {
            TextButton(onClick = { if (viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) viewModel.retryChatOutboxCommand(id) }) { Text(nativeString("Retry")) }
            TextButton(onClick = { if (viewModel.isCurrentChatSelection(composerOwner, selectionGeneration)) viewModel.deleteChatOutboxCommand(id) }) { Text(nativeString("Delete")) }
          }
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
      thinkingLevel = effortPreview ?: thinkingLevel,
      thinkingOptions = thinkingLevelSelection.options,
      thinkingSupported = thinkingSupported,
      thinkingLevelEnabled = canWriteSessionSettings,
      fastMode = fastMode,
      fastModeEnabled = fastModeEnabled,
      selectedModelLabel = selectedModelLabel,
      modelPickerEnabled = gatewayConnectionDisplay.isConnected && canWriteSessionSettings,
      offlineNotice = if (healthOk) ChatOfflineNoticeKind.None else offlineNotice,
      offlineStatus = offlineStatus,
      activeRunCount = selectedActiveRun.count,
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
      onOpenEffortPicker = { effortPicker.open(composerOwner, sessionKey) },
      onOpenModelPicker = { openComposerPicker(ChatComposerPickerPage.Models) },
      onOpenAttachments = { attachmentPicker.open(composerOwner, sessionKey) },
      onRemoveAttachment = { id -> composerState.removeAttachments(composerOwner, setOf(id)) },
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
      onFinishVoiceNote = voiceNoteRecorder::finish,
      dictationState = dictationState,
      dictationPartialTranscript = dictationPartialTranscript,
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
      onOpenProvidersModels = ::openProviderSignIn,
      onCopyDiagnostics = {
        copyGatewayDiagnosticsReport(
          context = context,
          screen = "chat composer",
          gatewayAddress = gatewayAddress,
          statusText = offlineStatus,
        )
      },
      onAbort = viewModel::abortChat,
      onSend = {
        // Re-read the ViewModel so a stale click callback cannot beat StateFlow recomposition.
        val currentShare = viewModel.chatShareDraftForOwner(composerOwner, mainSessionKey)
        if (currentShare != null || composerOwner in sendStates) {
          return@ChatComposer
        }
        val ownerSnapshot = composerOwner
        if (!viewModel.isCurrentChatComposerOwner(ownerSnapshot)) return@ChatComposer
        val result =
          viewModel.beginChatComposerSend(
            owner = ownerSnapshot,
            thinking = thinkingLevel,
          )
        sendMessageTooLong = result == ChatComposerSendStartResult.MessageTooLong
        sendCheckpointFull = result == ChatComposerSendStartResult.CheckpointFull
      },
    )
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
      ChatAttachmentMenu(
        opening = opening,
        composerAnchor = composerAnchor,
        admit = { attachmentPicker.admit(opening) },
        onDismiss = { attachmentPicker.retire(opening) },
        permissionMode = activeSession?.permissionMode,
        permissionModePending = permissionModePending,
        permissionsEnabled = gatewayConnectionDisplay.isConnected && canWriteSessionSettings,
        onOpenCamera = {
          if (attachmentPicker.admit(opening)) {
            captureCamera()
            attachmentPicker.retire(opening)
          }
        },
        onOpenPermissions = {
          if (attachmentPicker.admit(opening)) {
            attachmentPicker.retire(opening)
            openComposerPicker(ChatComposerPickerPage.Permissions)
          }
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

  effortPicker.visible?.let { opening ->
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

    key(opening) {
      ChatEffortPopover(
        opening = opening,
        composerAnchor = composerAnchor,
        admit = { effortPicker.admit(opening) },
        modelRef = modelRef,
        selectionGeneration = generation,
        options = options,
        selectedId = selectedId,
        thinkingSupported = thinkingSupported,
        thinkingLevelEnabled = canWriteSessionSettings,
        fastMode = fastMode,
        fastModeEnabled = canChangeFastMode(opening.composerOwner),
        onPreviewChange = { level ->
          if (level == null || (selectionIsCurrent() && effortPicker.admit(opening) && canChangeThinking())) {
            effortPreview = level
          }
        },
        onSelect = { level ->
          if (selectionIsCurrent() && effortPicker.admit(opening) && canChangeThinking()) {
            viewModel.setChatThinkingLevel(level)
          }
        },
        onFastModeChange = { enabled ->
          if (selectionIsCurrent() && effortPicker.admit(opening) && canChangeFastMode(opening.composerOwner)) {
            viewModel.setChatSessionFastMode(
              sessionKey = opening.sessionKey,
              enabled = enabled,
              clearOverride = !currentFastModeRequestSupported(),
            )
          }
        },
        onDismiss = { effortPicker.retire(opening) },
      )
    }
  }

  modelPicker.visible?.let { opening ->
    // The original callback target never becomes the newest opening after a coalesced close/open.
    fun currentSession() =
      viewModel.chatSessions.value.firstOrNull {
        isActiveSessionChoice(it.key, opening.sessionKey, viewModel.mainSessionKey.value)
      }

    fun admitPermissions(): Boolean =
      modelPicker.admit(opening) &&
        viewModel.chatPermissionSettingsAvailable.value &&
        currentSession()?.let { !it.sessionId.isNullOrBlank() && it.permissionModePending != true } == true &&
        opening.sessionKey !in viewModel.chatPendingSessionSettingsKeys.value

    key(opening) {
      val permissions = modelPickerPage == ChatComposerPickerPage.Permissions
      ChatComposerPopover(
        geometry = opening.geometry,
        title = if (permissions) nativeString("Permissions") else nativeString("Model"),
        composerAnchor = composerAnchor,
        admit = { modelPicker.admit(opening) },
        onDismiss = { modelPicker.retire(opening) },
        maximumWidth = if (permissions) 340.dp else 440.dp,
      ) { admitAction ->
        if (permissions) {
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
              onBack = { if (admitAction()) modelPicker.retire(opening) },
              onSelect = { mode ->
                if (admitAction() && admitPermissions() && canSelectChatPermissionMode(mode, operatorScopesAllowAdmin(viewModel.operatorScopes.value))) {
                  viewModel.setChatSessionPermissionMode(opening.sessionKey, mode)
                  modelPicker.retire(opening)
                }
              },
            )
          }
        } else {
          ChatModelPickerContent(
            models = modelChoices,
            favorites = modelFavorites.toSet(),
            selectedModelLabel = selectedModelLabel,
            selectedModelRef = selectedModelRef,
            defaultModelRef = defaultModelRef,
            modelSelectionLocked = modelSelectionLocked,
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

internal fun chatHeaderSessionTitle(
  session: ChatSessionEntry?,
  unnamedTitle: () -> String,
): String = session?.let { sessionPresentationTitle(it, unnamedTitle) } ?: unnamedTitle()

internal fun chatHeaderProjectLabel(
  sessionKey: String,
  catalogs: List<SessionCatalog>,
): String? {
  val normalizedKey = sessionKey.trim().takeIf(String::isNotEmpty) ?: return null
  return sidebarCatalogHosts(catalogs)
    .asSequence()
    .flatMap { it.workspaces.asSequence() }
    .firstOrNull { workspace -> workspace.sessions.any { it.sessionKey == normalizedKey } }
    ?.label
}

@Composable
private fun ChatHeader(
  sessionOwner: ChatComposerOwner,
  contextUsage: ChatContextUsage,
  contextEnabled: Boolean,
  onOpenContext: () -> Unit,
  activeAgent: GatewayAgentSummary?,
  projectLabel: String?,
  sessionTitle: String,
  sessionColor: String?,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  jumpMenuAction: (() -> Unit)?,
  healthOk: Boolean,
  pendingRunCount: Int,
  waitingForApproval: Boolean,
  sessionCreating: Boolean,
  newChatEnabled: Boolean,
  workspaceGit: Boolean,
  sessionDiffAvailable: Boolean,
  branches: List<SessionBranch>,
  branchSwitchEnabled: Boolean,
  onNewChatInWorktree: () -> Unit,
  modelDiscoveryRetrying: Boolean,
  onRefresh: () -> Unit,
  onOpenDashboard: () -> Unit,
  onOpenBrowser: (() -> Unit)?,
  onOpenReviewDiff: () -> Unit,
  onOpenBranchSwitcher: () -> Unit,
) {
  var actionsMenuShowsJump by remember(sessionOwner) { mutableStateOf<Boolean?>(null) }
  val newChatInWorktreeLabel = stringResource(R.string.new_chat_in_worktree)
  val statusLabel =
    when {
      sessionCreating -> nativeString("Loading")
      waitingForApproval -> nativeString("Waiting for approval")
      pendingRunCount > 0 -> nativeString("Working")
      healthOk -> nativeString("Ready")
      else -> nativeString("Not ready")
    }
  val statusColor =
    when {
      waitingForApproval || pendingRunCount > 0 -> ClawTheme.colors.warning
      healthOk -> ClawTheme.colors.success
      else -> ClawTheme.colors.danger
    }

  Box(modifier = Modifier.fillMaxWidth().heightIn(min = ClawTheme.spacing.touchTarget)) {
    Box(
      modifier = Modifier.align(Alignment.CenterStart).size(ClawTheme.spacing.touchTarget),
      contentAlignment = Alignment.Center,
    ) {
      if (showSidebarButton) {
        HeaderIcon(
          icon = Icons.Default.Menu,
          contentDescription = nativeString("Show Sidebar"),
          onClick = onOpenSidebar,
        )
      }
    }
    Row(
      modifier =
        Modifier
          .align(Alignment.CenterStart)
          .fillMaxWidth()
          .padding(horizontal = 52.dp)
          .clearAndSetSemantics {
            contentDescription = listOfNotNull(projectLabel, sessionTitle, statusLabel).joinToString(", ")
          },
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(9.dp),
    ) {
      val resolvedSessionColor = ClawTheme.colors.sessionColor(sessionColor)
      val avatarFallback =
        activeAgent
          ?.emoji
          ?.trim()
          ?.takeIf(String::isNotEmpty)
          ?: activeAgent
            ?.name
            ?.trim()
            ?.firstOrNull()
            ?.uppercaseChar()
            ?.toString()
          ?: "O"
      Box(
        modifier =
          Modifier
            .size(30.dp)
            .background(resolvedSessionColor ?: Color.Transparent, CircleShape),
        contentAlignment = Alignment.Center,
      ) {
        ClawAgentAvatar(
          source = activeAgent?.let(::agentAvatarSource),
          size = 26.dp,
        ) {
          Box(
            modifier = Modifier.size(26.dp).background(ClawTheme.colors.surfaceRaised, CircleShape),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              text = avatarFallback,
              style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Medium),
              color = ClawTheme.colors.text,
              maxLines = 1,
            )
          }
        }
      }
      Column(modifier = Modifier.weight(1f)) {
        projectLabel?.let { project ->
          Text(
            text = project,
            style = chatProjectStyle(),
            color = ClawTheme.colors.textMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
        Row(
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          Text(
            text = sessionTitle,
            style = chatTitleStyle(),
            color = ClawTheme.colors.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
          )
          if (sessionCreating) {
            CircularProgressIndicator(modifier = Modifier.size(12.dp), strokeWidth = 1.5.dp, color = ClawTheme.colors.textMuted)
          } else {
            Box(modifier = Modifier.size(6.dp).background(statusColor, CircleShape))
          }
        }
      }
    }
    Box(modifier = Modifier.align(Alignment.CenterEnd)) {
      HeaderIcon(
        icon = Icons.Default.MoreVert,
        contentDescription = nativeString("Chat actions"),
        onClick = { actionsMenuShowsJump = jumpMenuAction != null },
      )
      FoldAwareDropdownMenu(
        expanded = actionsMenuShowsJump != null,
        onDismissRequest = { actionsMenuShowsJump = null },
        items =
          buildList {
            if (actionsMenuShowsJump == true) {
              add(FoldAwareMenuItem("jump", nativeString("Jump to latest"), { jumpMenuAction?.invoke() }, enabled = jumpMenuAction != null))
            }
            add(
              FoldAwareMenuItem(
                "refresh",
                if (modelDiscoveryRetrying) nativeString("Refreshing") else nativeString("Refresh chat"),
                onRefresh,
                Icons.Default.Refresh,
                enabled = !modelDiscoveryRetrying,
              ),
            )
            add(
              FoldAwareMenuItem(
                "context",
                nativeString("Context"),
                onOpenContext,
                enabled = contextEnabled,
                iconContent = {
                  val summary = chatContextSummary(contextUsage)
                  CircularProgressIndicator(
                    progress = { summary?.fraction ?: 0f },
                    modifier = Modifier.size(18.dp).clearAndSetSemantics { summary?.let { stateDescription = it.detail } },
                    color = chatContextColor(summary),
                    trackColor = ClawTheme.colors.borderStrong,
                    strokeWidth = 2.dp,
                  )
                },
              ),
            )
            if (branches.size > 1) {
              add(
                FoldAwareMenuItem(
                  "branches",
                  nativeString("Switch branch"),
                  onOpenBranchSwitcher,
                  Icons.Default.ArrowDropDown,
                  enabled = branchSwitchEnabled,
                ),
              )
            }
            if (sessionDiffAvailable) {
              add(FoldAwareMenuItem("review-diff", nativeString("Review changes"), onOpenReviewDiff, Icons.Default.Difference))
            }
            add(FoldAwareMenuItem("dashboard", nativeString("Dashboard"), onOpenDashboard, Icons.Default.Dashboard))
            onOpenBrowser?.let { add(FoldAwareMenuItem("browser", nativeString("Agent browser"), it, Icons.Default.Language)) }
            if (workspaceGit) {
              add(FoldAwareMenuItem("worktree", newChatInWorktreeLabel, onNewChatInWorktree, Icons.Default.CreateNewFolder, enabled = newChatEnabled))
            }
          },
      )
    }
  }
}

@Composable
private fun HeaderIcon(
  icon: androidx.compose.ui.graphics.vector.ImageVector,
  contentDescription: String,
  onClick: () -> Unit,
) {
  Surface(
    onClick = onClick,
    modifier = Modifier.size(ClawTheme.spacing.touchTarget),
    shape = CircleShape,
    color = Color.Transparent,
    contentColor = ClawTheme.colors.text,
  ) {
    Box(contentAlignment = Alignment.Center) {
      Icon(imageVector = icon, contentDescription = contentDescription, modifier = Modifier.size(20.dp))
    }
  }
}

@Composable
private fun JumpToLatestButton(
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  Surface(
    onClick = onClick,
    modifier =
      modifier
        .size(ClawTheme.spacing.touchTarget)
        .dropShadow(CircleShape, Shadow(radius = 6.dp, color = Color.Black.copy(alpha = 0.133f), offset = DpOffset(0.dp, 1.dp)))
        .semantics { role = Role.Button },
    shape = CircleShape,
    color = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Box(contentAlignment = Alignment.Center) {
      Icon(painterResource(R.drawable.ic_symbol_arrow_downward), contentDescription = nativeString("Jump to latest"), modifier = Modifier.size(21.dp))
    }
  }
}

@Composable
private fun ChatMessageList(
  sessionKey: String,
  mainSessionKey: String,
  fullMessageOwner: ChatComposerOwner,
  selectionGeneration: Long,
  gatewayCatalogRevision: Long,
  prepareFullMessageRead: (ChatMessage) -> ChatController.FullMessageRead?,
  session: ChatSessionEntry?,
  messages: List<ChatMessage>,
  sideAnswers: Map<String, String>,
  messageReactions: Map<String, List<ChatReactionSummary>>,
  reactionViewerId: String?,
  onReact: ((String, String, Boolean) -> Unit)?,
  transcriptAnchor: ChatTranscriptAnchorState?,
  historyLoading: Boolean,
  historyAccess: ChatHistoryAccess,
  historyPaging: ChatHistoryPaging,
  onRefresh: () -> Unit,
  onLoadHistoryPage: (Boolean) -> Unit,
  localSendAdmission: String?,
  activeRunCount: Int,
  waitingForApproval: Boolean,
  activeRunId: String?,
  activeRunClockKey: String?,
  activeRunOutputTokens: Long?,
  pendingToolCalls: List<ChatPendingToolCall>,
  questions: List<ChatQuestionPrompt>,
  streamingAssistant: ChatController.StreamingAssistant?,
  refreshingReplies: List<ChatController.ReplyRefresh>,
  healthOk: Boolean,
  gatewayOffline: Boolean,
  showRecovery: Boolean,
  outboxItems: List<ChatOutboxItem>,
  recoveryOutboxItems: List<ChatOutboxItem>,
  onRetryOutbox: (String) -> Unit,
  onDeleteOutbox: (String) -> Unit,
  onResolveQuestion: (ChatQuestionPrompt, Map<String, List<String>>) -> Unit,
  onQuestionDraftChanged: (ChatQuestionPrompt, (ChatQuestionDraft) -> ChatQuestionDraft) -> Unit,
  onSkipQuestion: (ChatQuestionPrompt) -> Unit,
  onOpenDesktop: (ChatQuestionPrompt) -> Unit,
  onStarterPrompt: (String) -> Unit,
  onReplyMessage: (String) -> Unit,
  sessionActionsEnabled: Boolean,
  onRewindMessage: (String) -> Unit,
  onForkMessage: (String) -> Unit,
  speechState: MessageSpeechState?,
  onToggleListen: (String, String) -> Unit,
  inlineMediaPlaybackBlocked: Boolean,
  resolveInlineWidgetResource: suspend (String, ChatWidgetResource?) -> ChatWidgetResource?,
  sourcePreviewConfig: GatewaySourcePreviewConfig?,
  loadSourceFavicon: suspend (GatewaySourcePreviewConfig, String) -> GatewayLoadedImage?,
  loadImageArtifact: suspend (String) -> GatewayLoadedImage?,
  loadMediaArtifact: suspend (String, GatewayMediaKind, Boolean) -> GatewayLoadedMedia?,
  loadOutboxImagePreview: suspend (ChatOutboxAttachment) -> ByteArray?,
  modifier: Modifier = Modifier,
  tabletopPanes: TabletopPaneBounds?,
  features: List<DisplayFeature>,
  conversationStatus: @Composable () -> Unit,
  browser: @Composable (Dp) -> Unit,
  detailsExpanded: Boolean,
  header: @Composable ((() -> Unit)?, Boolean, Boolean) -> Unit,
  composer: @Composable ((() -> Unit)?, Boolean, Boolean) -> Unit,
) {
  val readerKey = listOf(fullMessageOwner.gatewayStableId, fullMessageOwner.agentId, sessionKey).joinToString("|")
  val history = remember(messages, sessionKey, mainSessionKey) { prepareChatHistory(messages, sessionKey, mainSessionKey) }
  val anchors = rememberChatReaderAnchors(readerKey)
  val reply =
    key(fullMessageOwner, selectionGeneration) {
      anchors.rememberReaderReply(fullMessageOwner, streamingAssistant, history, refreshingReplies)
    }
  val streamingAssistantText = reply?.text
  val subagentRunning = session?.hasActiveSubagentRun == true
  val indicatorVisible = activeRunCount > 0
  val workingRunTracker = remember(sessionKey) { ChatWorkingRunTracker(sessionKey) }
  val workingRun =
    workingRunTracker.resolve(
      indicatorVisible = indicatorVisible,
      clockKey = activeRunClockKey,
      nowElapsedMs = SystemClock.elapsedRealtime(),
      outputTokens = activeRunOutputTokens,
    )
  val turnRecapResolver = remember { TurnRecapResolver() }
  val turnRecap =
    turnRecapResolver.resolve(
      sessionKey = sessionKey,
      indicatorVisible = indicatorVisible,
      row = session,
      transcript = transcriptAnchor,
    )
  val toolBridge = remember(sessionKey) { LiveToolActivityBridge() }
  val presentedTools = remember(toolBridge, history.toolScope, pendingToolCalls) { toolBridge.update(history.toolScope, pendingToolCalls) }
  var expandedWorkKeys by rememberSaveable(
    fullMessageOwner,
    stateSaver = listSaver<Set<String>, String>(save = { it.toList() }, restore = { it.toSet() }),
  ) { mutableStateOf(emptySet()) }
  val timeline =
    remember(history, turnRecap, expandedWorkKeys, activeRunCount, activeRunId, subagentRunning, gatewayOffline, healthOk, presentedTools, questions, streamingAssistantText, outboxItems, recoveryOutboxItems) {
      history
        .buildTimeline(
          pendingRunCount = activeRunCount,
          pendingToolCalls = presentedTools,
          streamingAssistantText = streamingAssistantText,
          outboxItems = outboxItems,
          recoveryOutboxItems = recoveryOutboxItems,
          questions = questions,
          expandedWorkKeys = expandedWorkKeys,
          activeRunId = activeRunId,
          subagentRunning = subagentRunning && !gatewayOffline && healthOk,
        ).withTurnRecap(turnRecap.takeUnless { subagentRunning })
    }
  val readerScroll =
    rememberChatReaderScrollController(
      sessionKey = readerKey,
      anchors = anchors,
      timeline = timeline,
      historyLoading = historyLoading,
      localSendAdmission = localSendAdmission,
      historyPaging = historyPaging,
      onLoadOlderHistory = { if (!gatewayOffline) onLoadHistoryPage(true) },
    )
  DisposableEffect(sessionKey, turnRecapResolver) {
    onDispose { turnRecapResolver.abandonActiveWatch(sessionKey) }
  }

  val onJumpToLatest = readerScroll.jumpToLatest.takeIf { readerScroll.showJumpToLatest }
  val density = LocalDensity.current
  val listState = readerScroll.listState
  val touchTarget = ClawTheme.spacing.touchTarget
  val headerTextHeight = minimumChatLineHeight(chatProjectStyle()) + minimumChatLineHeight(chatTitleStyle())
  val readerLineHeight = minimumChatLineHeight(ClawTheme.type.body)
  val jumpFadeStart = 80.dp
  val jumpFadeEnd = 47.dp
  val jumpHeight = with(density) { jumpFadeStart.roundToPx() }
  val canFloatJump by
    remember(listState, jumpHeight, readerLineHeight, timeline, historyPaging.hasNewer, historyPaging.hasOlder) {
      derivedStateOf {
        val layout = listState.layoutInfo
        val first = listState.firstVisibleItemIndex - if (historyPaging.hasNewer) 1 else 0
        val oldest = layout.visibleItemsInfo.lastOrNull()
        val overlapsPaging = historyPaging.hasOlder && oldest?.key == "history-older" && oldest.offset < layout.viewportStartOffset + jumpHeight
        layout.viewportSize.height >= jumpHeight + readerLineHeight && !overlapsPaging && timeline.items.getOrNull(first) !is ChatTimelineItem.QuestionPrompt
      }
    }
  val floatJump = onJumpToLatest != null && !detailsExpanded && canFloatJump
  val minimumHeaderHeight =
    with(density) {
      maxOf(ClawTheme.spacing.touchTarget.roundToPx(), headerTextHeight).toDp()
    }
  val minimumReaderHeight =
    with(density) {
      maxOf(ClawTheme.spacing.touchTarget.roundToPx(), readerLineHeight).toDp()
    }
  ChatPaneLayout(
    tabletopPanes = tabletopPanes,
    features = features,
    minimumInputHeight = minimumChatInputHeight(),
    minimumHeaderHeight = minimumHeaderHeight,
    minimumReaderHeight = minimumReaderHeight,
    touchTarget = touchTarget,
    modifier = modifier,
    header = { compact, tabletop -> header(onJumpToLatest.takeUnless { floatJump }, compact, tabletop) },
    status = conversationStatus,
    composer = { compact, tabletop -> composer(onJumpToLatest, compact, tabletop) },
    transcript = { dockGap ->
      CompositionLocalProvider(LocalChatReaderNavigation provides readerScroll.navigation) {
        ChatMessageDisclosure(
          messages = messages,
          owner = fullMessageOwner,
          selectionGeneration = selectionGeneration,
          catalogRevision = gatewayCatalogRevision,
          prepareRead = prepareFullMessageRead,
        ) { visibleContent, disclosure ->
          val codeReaderFor =
            key(fullMessageOwner, selectionGeneration, sessionKey) {
              rememberChatCodeReaderForRow(messages, reply, fullMessageOwner, activeRunCount, visibleContent)
            }
          ChatBrowserLayout(browser = browser, modifier = Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
            LazyColumn(
              modifier =
                Modifier
                  .fillMaxSize()
                  .graphicsLayer { compositingStrategy = if (floatJump) CompositingStrategy.Offscreen else CompositingStrategy.Auto }
                  .drawWithContent {
                    drawContent()
                    if (floatJump) {
                      val dockTop = size.height + dockGap.toPx()
                      drawRect(
                        Brush.verticalGradient(listOf(Color.Black, Color.Transparent), startY = dockTop - jumpFadeStart.toPx(), endY = dockTop - jumpFadeEnd.toPx()),
                        blendMode = BlendMode.DstIn,
                      )
                    }
                  }.pointerInput(floatJump, dockGap) {
                    if (!floatJump) return@pointerInput
                    val hiddenTop = (dockGap - jumpFadeEnd).toPx()
                    awaitEachGesture {
                      val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                      if (down.position.y >= size.height + hiddenTop) down.consume()
                    }
                  }.nestedScroll(readerScroll.nestedScrollConnection)
                  .onGloballyPositioned(readerScroll.navigation.anchors::viewportPlaced),
              state = readerScroll.listState,
              reverseLayout = true,
              verticalArrangement = Arrangement.spacedBy(12.dp),
              contentPadding = PaddingValues(top = 6.dp, bottom = 3.dp),
            ) {
              if (historyPaging.hasNewer) {
                item(key = "history-newer") {
                  HistoryPageControl(historyPaging, older = false, enabled = !gatewayOffline) {
                    readerScroll.navigation.pause()
                    onLoadHistoryPage(false)
                  }
                }
              }
              itemsIndexed(items = timeline.items, key = { _, item -> chatTimelineItemKey(item) }) { _, item ->
                ChatReaderItem(chatTimelineItemKey(item)) {
                  when (item) {
                    is ChatTimelineItem.Message -> {
                      val messageBubble: @Composable () -> Unit = {
                        ChatBubble(
                          codeReaders = codeReaderFor(item),
                          messageId = item.message.id,
                          entryId = item.message.entryId,
                          role = item.message.role,
                          live = false,
                          content = visibleContent(item.message).filter { it.toolActivity == null },
                          timestampMs = item.message.timestampMs,
                          metadata = chatMessageMetadata(item.message),
                          interrupted = item.message.interrupted,
                          reactions = messageReactions[item.message.entryId].orEmpty(),
                          reactionViewerId = reactionViewerId,
                          onReact = onReact,
                          onReplyMessage = onReplyMessage,
                          sessionActionsEnabled = sessionActionsEnabled,
                          onRewindMessage = onRewindMessage,
                          onForkMessage = onForkMessage,
                          speechState = speechState,
                          onToggleListen = onToggleListen,
                          inlineMediaPlaybackBlocked = inlineMediaPlaybackBlocked,
                          inlineWidgetResolverReady = healthOk,
                          resolveInlineWidgetResource = resolveInlineWidgetResource,
                          loadImageArtifact = loadImageArtifact,
                          loadMediaArtifact = loadMediaArtifact,
                          sourcePreviews =
                            remember(messages, item.message, sourcePreviewConfig, activeRunId) {
                              if (item.message.runId == activeRunId || item.hasUnresolvedTools) {
                                emptyList()
                              } else {
                                extractChatSourcePreviews(
                                  messages,
                                  item.message,
                                  ChatSourceLinkContext(sourcePreviewConfig?.gatewayUrl, sourcePreviewConfig?.basePath.orEmpty(), sourcePreviewConfig?.publicOrigin),
                                )
                              }
                            },
                          sourcePreviewConfig = sourcePreviewConfig,
                          loadSourceFavicon = loadSourceFavicon,
                          senderLabel = item.message.senderLabel,
                          disclosure = { disclosure(item.message) },
                        )
                      }
                      key(fullMessageOwner, selectionGeneration) {
                        val answer = sideAnswers[item.message.id]
                        if (answer == null) {
                          messageBubble()
                        } else {
                          Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                            messageBubble()
                            val label = nativeString("Side answer")
                            ChatBubbleContainer(
                              user = false,
                              speaker = label,
                              messageActions = { modifier, body -> ChatMessageActionHost(answer, onReplyMessage, modifier, content = body) },
                            ) {
                              Text(label, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
                              ChatMarkdown(text = answer, textColor = ClawTheme.colors.text)
                            }
                          }
                        }
                      }
                    }

                    is ChatTimelineItem.OutboxCommand -> {
                      ChatOutboxBubble(
                        item = item.item,
                        loadImagePreview = loadOutboxImagePreview,
                        onRetry = { onRetryOutbox(item.item.id) },
                        onDelete = { onDeleteOutbox(item.item.id) },
                      )
                    }

                    is ChatTimelineItem.RecoveryOutboxCommand -> {
                      ChatOutboxBubble(
                        item = item.item,
                        loadImagePreview = loadOutboxImagePreview,
                        retryEnabled = false,
                        onRetry = { onRetryOutbox(item.item.id) },
                        onDelete = { onDeleteOutbox(item.item.id) },
                      )
                    }

                    is ChatTimelineItem.OutboxRecoveryHeader -> {
                      ChatNotice(
                        title = nativeString("Messages to recover"),
                        body =
                          nativeString(
                            "\${item.count} message(s) need recovery. Re-enter anything you want to keep, then delete these rows.",
                            item.count,
                          ),
                      )
                    }

                    is ChatTimelineItem.ToolActivity -> {
                      key(toolBridge) { ToolActivityDisclosure(item, sessionKey, waitingForApproval) }
                    }

                    is ChatTimelineItem.QuestionPrompt -> {
                      ChatQuestionCard(prompt = item.prompt, onDraftChanged = onQuestionDraftChanged, onSubmit = onResolveQuestion, onSkip = onSkipQuestion, onOpenDesktop = onOpenDesktop)
                    }

                    is ChatTimelineItem.WorkedSummary -> {
                      ChatWorkedSummary(item) {
                        expandedWorkKeys = if (item.expanded) expandedWorkKeys - item.key else expandedWorkKeys + item.key
                      }
                    }

                    is ChatTimelineItem.TurnRecapSummary -> {
                      ChatTurnRecapRow(item.recap)
                    }

                    is ChatTimelineItem.SystemNotice -> {
                      ChatSystemNoticeRow(item)
                    }

                    is ChatTimelineItem.SystemDivider -> {
                      ChatSystemDividerRow(item)
                    }

                    is ChatTimelineItem.StreamingAssistant -> {
                      ChatBubble(
                        codeReaders = codeReaderFor(item),
                        messageId = null,
                        entryId = null,
                        role = "assistant",
                        live = true,
                        content = listOf(ChatMessageContent(text = item.text)),
                        timestampMs = null,
                        onReplyMessage = onReplyMessage,
                        sessionActionsEnabled = false,
                        onRewindMessage = onRewindMessage,
                        onForkMessage = onForkMessage,
                        speechState = null,
                        onToggleListen = onToggleListen,
                        inlineMediaPlaybackBlocked = inlineMediaPlaybackBlocked,
                        inlineWidgetResolverReady = healthOk,
                        resolveInlineWidgetResource = resolveInlineWidgetResource,
                        loadImageArtifact = loadImageArtifact,
                        loadMediaArtifact = loadMediaArtifact,
                      )
                    }

                    ChatTimelineItem.SubagentWait -> {
                      Text(
                        text = nativeString("Waiting for subagents"),
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 4.dp),
                        style = ClawTheme.type.caption,
                        color = ClawTheme.colors.textMuted,
                      )
                    }

                    ChatTimelineItem.Thinking -> {
                      val run = workingRun
                      if (run != null && !waitingForApproval) {
                        ChatTypingIndicatorBubble(
                          runKey = run.clockKey,
                          observedAtElapsedMs = run.observedAtElapsedMs,
                          outputTokens = run.outputTokens,
                        )
                      }
                    }
                  }
                }
              }
              item(key = "history-older") {
                // Hiding a confirmed boundary during a refresh shifts the oldest visible row.
                ChatHistoryOlderBoundary(historyPaging, enabled = !gatewayOffline, showBoundary = timeline.items.isNotEmpty()) {
                  readerScroll.navigation.pause()
                  onLoadHistoryPage(true)
                }
              }
            }

            AnimatedVisibility(
              visible = floatJump,
              modifier = Modifier.align(Alignment.BottomCenter),
              enter = fadeIn(tween(180, easing = EaseOut)) + slideInVertically(tween(180, easing = EaseOut)) { with(density) { 12.dp.roundToPx() } },
              exit = ExitTransition.None,
            ) {
              JumpToLatestButton(
                onClick = readerScroll.jumpToLatest,
                modifier = Modifier.padding(start = 8.dp, top = 8.dp, end = 8.dp, bottom = 12.dp - dockGap),
              )
            }
            if (timeline.items.isEmpty() && !historyPaging.hasOlder && !historyPaging.hasNewer) {
              val empty = emptyChatState(historyLoading = historyLoading, historyAccess = historyAccess, healthOk = healthOk, gatewayOffline = gatewayOffline)
              if (empty != EmptyChatState.GatewayOffline || showRecovery) {
                EmptyChatBody(
                  state = empty,
                  onStarterPrompt = onStarterPrompt,
                  onRefresh = onRefresh,
                  modifier = Modifier.align(Alignment.Center),
                )
              }
            }
          }
        }
      }
    },
  )
}

@Composable
internal fun ChatHistoryOlderBoundary(
  paging: ChatHistoryPaging,
  enabled: Boolean,
  showBoundary: Boolean,
  onLoad: () -> Unit,
) {
  if (paging.hasOlder) {
    HistoryPageControl(paging, older = true, enabled = enabled, onClick = onLoad)
  } else if (showBoundary && paging.olderComplete) {
    Text(nativeString("Beginning of conversation"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
  }
}

@Composable
private fun HistoryPageControl(
  paging: ChatHistoryPaging,
  older: Boolean,
  enabled: Boolean,
  onClick: () -> Unit,
) {
  Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
    if (paging.failed) Text(nativeString("Could not load messages. Try again."), style = ClawTheme.type.caption, color = ClawTheme.colors.warning)
    TextButton(onClick = onClick, enabled = enabled && !paging.loading) {
      Text(
        when {
          paging.loading -> nativeString("Loading messages…")
          older -> nativeString("Load older messages")
          else -> nativeString("Load newer messages")
        },
      )
    }
  }
}

internal data class ChatWorkingRun(
  val clockKey: String,
  val observedAtElapsedMs: Long,
  val outputTokens: Long?,
)

internal class ChatWorkingRunTracker(
  private val sessionKey: String,
) {
  private var current: ChatWorkingRun? = null

  fun resolve(
    indicatorVisible: Boolean,
    clockKey: String?,
    nowElapsedMs: Long,
    outputTokens: Long?,
  ): ChatWorkingRun? {
    if (!indicatorVisible) {
      current = null
      return null
    }
    val resolvedClockKey = clockKey ?: "$sessionKey:active"
    val previous = current
    if (previous == null || previous.clockKey != resolvedClockKey) {
      return ChatWorkingRun(
        clockKey = resolvedClockKey,
        observedAtElapsedMs = nowElapsedMs,
        outputTokens = outputTokens,
      ).also { current = it }
    }
    if (previous.outputTokens != outputTokens) {
      current = previous.copy(outputTokens = outputTokens)
    }
    return current
  }
}

internal enum class EmptyChatState { Loading, Ready, HistoryUnavailable, GatewayOffline, NotReady }

internal fun emptyChatState(
  historyLoading: Boolean,
  historyAccess: ChatHistoryAccess,
  healthOk: Boolean,
  gatewayOffline: Boolean,
): EmptyChatState =
  when {
    healthOk && historyAccess == ChatHistoryAccess.Loaded -> EmptyChatState.Ready
    gatewayOffline -> EmptyChatState.GatewayOffline
    historyLoading -> EmptyChatState.Loading
    healthOk || historyAccess == ChatHistoryAccess.Refused -> EmptyChatState.HistoryUnavailable
    else -> EmptyChatState.NotReady
  }

@Composable
private fun EmptyChatBody(
  state: EmptyChatState,
  onStarterPrompt: (String) -> Unit,
  onRefresh: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val (title, body) =
    when (state) {
      EmptyChatState.Loading -> {
        ClawLoadingState(title = nativeString("Loading thread"), modifier = modifier)
        return
      }

      EmptyChatState.HistoryUnavailable -> {
        Column(modifier = modifier, horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
          Text(nativeString("Could not load messages. Try again."), style = ClawTheme.type.body, color = ClawTheme.colors.text)
          ClawSecondaryButton(text = nativeString("Refresh chat"), onClick = onRefresh)
        }
        return
      }

      EmptyChatState.Ready -> {
        nativeString("Ready when you are") to nativeString("Start with a prompt, or use voice.")
      }

      EmptyChatState.GatewayOffline -> {
        nativeString("Gateway offline") to nativeString("Use the recovery options below to reconnect.")
      }

      EmptyChatState.NotReady -> {
        nativeString("Chat not ready") to nativeString("Use Refresh chat to check Gateway health.")
      }
    }
  Column(
    modifier = modifier.fillMaxWidth().padding(horizontal = 2.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(5.dp)) {
      Text(
        text = title,
        style = ClawTheme.type.title.copy(lineHeight = 23.sp),
        color = ClawTheme.colors.text,
      )
      Text(
        text = body,
        style = ClawTheme.type.body,
        color = ClawTheme.colors.textMuted,
        textAlign = TextAlign.Center,
      )
    }
    if (state == EmptyChatState.Ready) {
      StarterPromptList(onStarterPrompt = onStarterPrompt)
    }
  }
}

@Composable
private fun StarterPromptList(onStarterPrompt: (String) -> Unit) {
  ClawPanel(contentPadding = PaddingValues(horizontal = 0.dp, vertical = 0.dp)) {
    Column {
      starterPrompts.forEachIndexed { index, prompt ->
        val message = prompt.message.resolveNativeTextResource()
        StarterPromptRow(prompt = prompt, onClick = { onStarterPrompt(message) })
        if (index != starterPrompts.lastIndex) {
          HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
        }
      }
    }
  }
}

@Composable
private fun StarterPromptRow(
  prompt: StarterPrompt,
  onClick: () -> Unit,
) {
  Surface(onClick = onClick, color = Color.Transparent, contentColor = ClawTheme.colors.text) {
    Row(
      modifier = Modifier.fillMaxWidth().heightIn(min = 54.dp).padding(horizontal = 10.dp, vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Box(
        modifier =
          Modifier
            .size(30.dp)
            .background(ClawTheme.colors.surfacePressed, RoundedCornerShape(ClawTheme.radii.row)),
        contentAlignment = Alignment.Center,
      ) {
        Text(text = prompt.mark, style = ClawTheme.type.label, color = ClawTheme.colors.text)
      }
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(text = prompt.title.resolveNativeTextResource(), style = ClawTheme.type.body, color = ClawTheme.colors.text, maxLines = 1)
        Text(text = prompt.subtitle.resolveNativeTextResource(), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
    }
  }
}

internal data class StarterPrompt(
  val mark: String,
  val title: NativeText,
  val subtitle: NativeText,
  val message: NativeText,
)

/** Default prompts shown only for an empty, connected session. */
internal val starterPrompts =
  listOf(
    StarterPrompt(
      mark = "1",
      title = nativeText("Catch me up"),
      subtitle = nativeText("Summarize recent threads and next steps."),
      message = nativeText("Catch me up on my recent OpenClaw threads and suggest next steps."),
    ),
    StarterPrompt(
      mark = "2",
      title = nativeText("Plan the work"),
      subtitle = nativeText("Turn a goal into an actionable checklist."),
      message = nativeText("Help me turn this goal into a practical checklist: "),
    ),
    StarterPrompt(
      mark = "3",
      title = nativeText("Use this phone"),
      subtitle = nativeText("Ask OpenClaw to use Android capabilities."),
      message = nativeText("What can you help me do from this phone right now?"),
    ),
  )

@Composable
internal fun ChatBubble(
  messageId: String?,
  entryId: String?,
  role: String,
  live: Boolean,
  content: List<ChatMessageContent>,
  timestampMs: Long?,
  onReplyMessage: (String) -> Unit,
  sessionActionsEnabled: Boolean,
  onRewindMessage: (String) -> Unit,
  onForkMessage: (String) -> Unit,
  speechState: MessageSpeechState?,
  onToggleListen: (String, String) -> Unit,
  inlineMediaPlaybackBlocked: Boolean,
  inlineWidgetResolverReady: Boolean,
  resolveInlineWidgetResource: suspend (String, ChatWidgetResource?) -> ChatWidgetResource?,
  loadImageArtifact: suspend (String) -> GatewayLoadedImage?,
  loadMediaArtifact: suspend (String, GatewayMediaKind, Boolean) -> GatewayLoadedMedia?,
  codeReaders: ChatCodeReaderRow? = null,
  sourcePreviews: List<ChatSourcePreview> = emptyList(),
  sourcePreviewConfig: GatewaySourcePreviewConfig? = null,
  loadSourceFavicon: suspend (GatewaySourcePreviewConfig, String) -> GatewayLoadedImage? = { _, _ -> null },
  senderLabel: String? = null,
  metadata: List<Pair<String, String>> = emptyList(),
  interrupted: Boolean = false,
  reactions: List<ChatReactionSummary> = emptyList(),
  reactionViewerId: String? = null,
  onReact: ((String, String, Boolean) -> Unit)? = null,
  disclosure: @Composable () -> Unit = {},
) {
  val normalizedRole = role.trim().lowercase(Locale.US)
  val isUser = normalizedRole == "user"
  val peerSenderLabel = senderLabel?.trim()?.takeIf { isUser && it.isNotEmpty() }
  val speaker =
    when {
      isUser -> peerSenderLabel ?: nativeString("You")
      normalizedRole == "system" -> nativeString("System")
      else -> nativeString("OpenClaw")
    }
  val caption =
    when {
      live -> nativeString("OpenClaw · Live")
      normalizedRole == "system" -> nativeString("System")
      peerSenderLabel != null -> peerSenderLabel
      else -> null
    }
  val visibleContent =
    content.filter { part ->
      when (part.type) {
        "text" -> {
          !part.text.isNullOrBlank()
        }

        "image" -> {
          true
        }

        "canvas" -> {
          normalizedRole == "assistant" && part.widget != null
        }

        else -> {
          part.type == "file" || part.isAudioAttachment() || part.isVideoAttachment()
        }
      }
    }
  // User turns keep one shape across composer, sent and transcribed states: attachments,
  // the author's text without the "See attached." placeholder, then the voice transcript.
  val attachmentMessage =
    remember(visibleContent, isUser) {
      if (isUser) splitChatAttachmentMessage(visibleContent) else ChatAttachmentMessageParts(visibleContent, null)
    }
  val displayableContent = attachmentMessage.content
  val transcript = attachmentMessage.transcript
  if (displayableContent.isEmpty() && transcript == null) return

  val messageText = chatMessagePlainText(displayableContent)
  // Copy, Select text, Share and Reply act on what the bubble shows, transcript included.
  val actionText = listOfNotNull(messageText.takeIf(String::isNotBlank), transcript).joinToString("\n\n")
  val reactionMessageId = entryId?.takeIf { !live && (isUser || normalizedRole == "assistant") }
  val canReact = reactionMessageId != null && onReact != null
  var reactionPickerOpen by remember(reactionMessageId, canReact) { mutableStateOf(false) }
  val addReaction: (() -> Unit)? = if (canReact) ({ reactionPickerOpen = true }) else null
  val collapsibleUserText = shouldUseUserMessageDisclosure(isUser, displayableContent)
  var userMessageExpanded by rememberSaveable(messageId, messageText) { mutableStateOf(false) }
  val messageSpeech = speechState?.takeIf { it.messageId == messageId }
  val canListen = !live && messageId != null && normalizedRole == "assistant" && messageText.isNotBlank()
  val toggleListen: (() -> Unit)? =
    if (canListen) {
      { onToggleListen(checkNotNull(messageId), messageText) }
    } else {
      null
    }

  ChatBubbleContainer(
    user = isUser,
    speaker = speaker,
    separateContent = true,
    messageActions = { modifier, body ->
      ChatMessageActionHost(
        text = actionText,
        onReply = onReplyMessage,
        showSessionActions = isUser && entryId != null && sessionActionsEnabled,
        onRewind = entryId?.let { value -> { onRewindMessage(value) } },
        onFork = entryId?.let { value -> { onForkMessage(value) } },
        enabled = !live,
        listenActive = messageSpeech?.isActive == true,
        onToggleListen = toggleListen,
        onAddReaction = addReaction,
        modifier = modifier,
        content = body,
      )
    },
  ) {
    // One image window for the whole message, including separated assistant runs.
    // Paging disposes previews instead of retaining every decoded bitmap in Compose.
    val imageCount = displayableContent.count { it.type == "image" && it.isDetachedChatAttachment() }
    // Keep the existing saved-state parcel shape when using primitive state at runtime.
    var imagePage by rememberSaveable(messageId, stateSaver = autoSaver<Int>()) { mutableIntStateOf(0) }
    val lastImagePage = ((imageCount - 1) / CHAT_MESSAGE_IMAGE_WINDOW).coerceAtLeast(0)
    val currentImagePage = imagePage.coerceIn(0, lastImagePage)
    val orderedContent =
      remember(displayableContent, isUser) {
        if (isUser) {
          displayableContent.filter { it.isDetachedChatAttachment() } + displayableContent.filterNot { it.isDetachedChatAttachment() }
        } else {
          displayableContent
        }
      }
    val groups = remember(orderedContent) { chatMessageContentGroups(orderedContent) }
    var imageOffset = 0
    var transcriptShown = false
    val firstTextGroup = if (codeReaders == null) -1 else groups.indexOfFirst { parts -> parts.any { it.type == "text" } }
    caption?.let {
      Text(it, modifier = Modifier.padding(horizontal = CHAT_MESSAGE_TEXT_INSET_DP.dp), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
    }
    groups.forEachIndexed { groupIndex, parts ->
      if (parts.first().isDetachedChatAttachment()) {
        val groupImageOffset = imageOffset
        imageOffset += parts.count { it.type == "image" }
        ChatMessageAttachmentGroup(
          parts = parts,
          user = isUser,
          firstImageIndex = groupImageOffset,
          imagePage = currentImagePage,
          resolverReady = inlineWidgetResolverReady,
          inboundMediaBasePath = sourcePreviewConfig?.basePath,
          loadImage = loadImageArtifact,
          loadMedia = loadMediaArtifact,
        )
      } else {
        ChatMessageTextSurface(isUser) {
          if (collapsibleUserText && messageText.isNotBlank()) {
            ChatUserMessageText(
              textParts = displayableContent.mapNotNull { it.text },
              plainText = messageText,
              expanded = userMessageExpanded,
              onExpandedChange = { userMessageExpanded = it },
            )
          }
          val firstTextIndex = if (groupIndex == firstTextGroup) parts.indexOfFirst { it.type == "text" } else -1
          parts.forEachIndexed { partIndex, part ->
            when {
              part.type == "text" && !collapsibleUserText -> {
                CompositionLocalProvider(LocalChatCodeReaderHandoff provides codeReaders.takeIf { partIndex == firstTextIndex }) {
                  ChatMarkdown(
                    text = part.text.orEmpty(),
                    textColor = ClawTheme.colors.text,
                    isStreaming = live,
                    bodyStyle = ClawTheme.type.body.copy(fontWeight = FontWeight.Normal),
                  )
                }
              }

              part.type == "text" -> {}

              (part.isAudioAttachment() || part.isVideoAttachment()) && part.hasPlayableMediaArtifact() -> {
                ChatMediaPlayerCard(
                  content = part,
                  kind = if (part.isAudioAttachment()) GatewayMediaKind.Audio else GatewayMediaKind.Video,
                  playbackBlocked = inlineMediaPlaybackBlocked,
                  loadMedia = loadMediaArtifact,
                )
              }

              part.isAudioAttachment() || part.isVideoAttachment() -> {
                ChatMediaAttachmentLabel(content = part)
              }

              part.type == "canvas" && normalizedRole == "assistant" -> {
                ChatInlineWidget(
                  preview = checkNotNull(part.widget),
                  resolverReady = inlineWidgetResolverReady,
                  resolveResource = resolveInlineWidgetResource,
                )
              }

              else -> {
                Text(text = part.fileName ?: nativeString("Attachment"), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
              }
            }
          }
          if (transcript != null && !transcriptShown) {
            transcriptShown = true
            ChatVoiceTranscriptBlock(transcript = transcript, stateKey = messageId)
          }
        }
      }
    }
    if (transcript != null && !transcriptShown) {
      ChatMessageTextSurface(isUser) {
        ChatVoiceTranscriptBlock(transcript = transcript, stateKey = messageId)
      }
    }
    ChatImagePageControls(
      imageCount = imageCount,
      currentPage = currentImagePage,
      lastPage = lastImagePage,
      onPageChange = { imagePage = it },
    )
    Column(Modifier.padding(horizontal = CHAT_MESSAGE_TEXT_INSET_DP.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      if (messageId != null) {
        ChatSourcePreviews(sourcePreviews, sourcePreviewConfig, loadSourceFavicon)
        ChatMessageLinkPreview(messageId = messageId, role = normalizedRole, content = attachmentMessage.linkPreviewContent, excludedUrls = sourcePreviews.flatMap { it.aliases }.toSet())
      }
      disclosure()
      if (interrupted) {
        Text(text = nativeString("Interrupted"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
      }
      messageSpeech?.let { speech ->
        FullChatSpeechIndicator(
          phase = speech.phase,
          onToggle = { onToggleListen(checkNotNull(messageId), messageText) },
        )
      }
      timestampMs?.let {
        ChatMessageTimestamp(
          timestampMs = it,
          metadata = if (normalizedRole == "assistant" && !live) metadata else emptyList(),
          modifier = Modifier.align(if (isUser) Alignment.End else Alignment.Start),
        )
      }
      if (reactionMessageId != null) {
        ChatMessageReactions(
          reactions = reactions,
          viewerId = reactionViewerId,
          onReact = onReact?.let { react -> { emoji, remove -> react(reactionMessageId, emoji, remove) } },
          onAddReaction = addReaction,
        )
      }
    }
  }
  if (reactionPickerOpen && canReact) {
    ChatReactionPicker(
      reactions = reactions,
      viewerId = reactionViewerId,
      onDismiss = { reactionPickerOpen = false },
      onSelect = { emoji, remove ->
        onReact(checkNotNull(reactionMessageId), emoji, remove)
        reactionPickerOpen = false
      },
    )
  }
}

@Composable
private fun FullChatSpeechIndicator(
  phase: MessageSpeechPhase,
  onToggle: () -> Unit,
) {
  val (icon, label) =
    when (phase) {
      MessageSpeechPhase.Preparing -> Icons.Default.HourglassEmpty to nativeString("Preparing audio…")
      MessageSpeechPhase.Speaking -> Icons.AutoMirrored.Filled.VolumeUp to nativeString("Speaking…")
      MessageSpeechPhase.Failed -> Icons.Default.Refresh to nativeString("Audio error · Retry")
    }
  Surface(
    onClick = onToggle,
    shape = RoundedCornerShape(999.dp),
    color = ClawTheme.colors.surfacePressed,
  ) {
    Row(
      modifier = Modifier.padding(horizontal = 9.dp, vertical = 5.dp),
      horizontalArrangement = Arrangement.spacedBy(6.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Icon(
        imageVector = icon,
        contentDescription = null,
        modifier = Modifier.size(14.dp),
        tint = ClawTheme.colors.textMuted,
      )
      Text(
        text = label,
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

/** Transcript of a voice note: a light quote under the voice row, collapsed only when tall. */
@Composable
internal fun ChatVoiceTranscriptBlock(
  transcript: String,
  stateKey: String?,
) {
  var expanded by rememberSaveable(stateKey, transcript) { mutableStateOf(false) }
  val barColor = ClawTheme.colors.textMuted.copy(alpha = 0.35f)
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .testTag("chat-voice-transcript")
        .drawBehind { drawRect(barColor, size = Size(2.dp.toPx(), size.height)) }
        .padding(start = 10.dp),
    verticalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    ChatUserMessageText(
      textParts = listOf(transcript),
      plainText = transcript,
      expanded = expanded,
      onExpandedChange = { expanded = it },
    )
  }
}

@Composable
private fun ChatUserMessageText(
  textParts: List<String>,
  plainText: String,
  expanded: Boolean,
  onExpandedChange: (Boolean) -> Unit,
) {
  val preview = ChatUserMessageDisclosurePolicy.collapsedPreview(plainText)
  val action = key(plainText) { rememberChatReaderAction() }
  val requester = remember(action) { BringIntoViewRequester() }
  var pendingPlacement by remember(action) { mutableStateOf<CompletableDeferred<IntSize>?>(null) }
  if (preview != null && !expanded) {
    val anchor = rememberChatReaderAnchor(plainText)
    Text(
      text = preview,
      modifier = anchor?.modifier ?: Modifier,
      onTextLayout = anchor?.onTextLayout,
      style = ClawTheme.type.body.copy(fontWeight = FontWeight.Normal),
      color = ClawTheme.colors.text,
    )
  } else {
    Column(
      modifier =
        Modifier.bringIntoViewRequester(requester).onGloballyPositioned { coordinates ->
          pendingPlacement?.let { pending ->
            pendingPlacement = null
            pending.complete(coordinates.size)
          }
        },
      verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      textParts.forEach { text ->
        ChatMarkdown(
          text = text,
          textColor = ClawTheme.colors.text,
          isStreaming = false,
          bodyStyle = ClawTheme.type.body.copy(fontWeight = FontWeight.Normal),
        )
      }
    }
  }

  if (preview != null) {
    val toggleLabel = if (expanded) nativeString("Close") else nativeString("View all")
    ChatMessageDisclosureButton(toggleLabel) {
      // Repeated actions from one render keep the same open/close intent.
      onExpandedChange(!expanded)
      if (expanded) {
        pendingPlacement = null
        action.pause()
      } else {
        // Only this tap requests a reveal. Restored expansion and ordinary re-layout
        // keep their reading position; placement, not a guessed frame delay, admits it.
        val placement = CompletableDeferred<IntSize>()
        pendingPlacement = placement
        action.launch {
          val size = placement.await()
          requester.bringIntoView(Rect(0f, 0f, size.width.toFloat(), action.viewportHeight(size.height).toFloat()))
        }
      }
    }
  }
}

@Composable
private fun ToolActivityDisclosure(
  item: ChatTimelineItem.ToolActivity,
  sessionKey: String,
  waitingForApproval: Boolean,
) {
  val tools = item.tools.map { it.activity }
  val stableKey = "$sessionKey:${item.disclosureKey}"
  if (tools.isEmpty()) return
  var expanded by rememberSaveable(stableKey) { mutableStateOf(false) }
  var showAll by rememberSaveable(stableKey) { mutableStateOf(false) }
  val labels = (LocalContext.current.applicationContext as NodeApp).toolActivityLabels
  val summary = completedToolGroupSummary(item, labels, waitingForApproval)
  val hasError = tools.any { it.hasFailedOutcome }
  val hasBlocked = tools.any { it.activity?.status == "blocked" }
  val hasSkipped = tools.any { it.activity?.status == "skipped" }

  fun ChatPendingToolCall.isRunning() = !isComplete && !(waitingForApproval && completedToolKind(name) == CompletedToolKind.Command)
  val running = item.liveTools.values.any { it.isRunning() }
  val state = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
  // Remeasure disclosures immediately: nested size springs leave blank space
  // while the reverse-layout transcript readjusts its bottom anchor.
  Column(
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Surface(
      onClick = {
        expanded = !expanded
        if (!expanded) showAll = false
      },
      modifier =
        Modifier
          .fillMaxWidth()
          .semantics(mergeDescendants = true) {
            role = Role.Button
            stateDescription = state
          },
      shape = RoundedCornerShape(4.dp),
      color = Color.Transparent,
      contentColor = ClawTheme.colors.textMuted,
    ) {
      Row(
        modifier = Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Icon(
          imageVector = if (hasError) Icons.Default.Close else Icons.AutoMirrored.Filled.List,
          contentDescription = null,
          modifier = Modifier.size(16.dp),
          tint = if (hasError) ClawTheme.colors.danger else ClawTheme.colors.textMuted,
        )
        Text(text = nativeString("Tool activity"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        if (hasError || hasBlocked || hasSkipped || running) {
          Text(
            text =
              if (hasError) {
                nativeString("Tool error")
              } else if (hasBlocked) {
                nativeString("Blocked")
              } else if (hasSkipped) {
                nativeString("Skipped")
              } else {
                nativeString("OpenClaw is working")
              },
            style = ClawTheme.type.caption,
            color = if (hasError || hasBlocked) ClawTheme.colors.danger else ClawTheme.colors.textMuted,
          )
        }
        Text(
          text = summary,
          modifier = Modifier.weight(1f, fill = false),
          style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Normal),
          color = ClawTheme.colors.textMuted,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        Icon(
          imageVector = if (expanded) Icons.Default.KeyboardArrowUp else Icons.AutoMirrored.Filled.KeyboardArrowRight,
          contentDescription = null,
          modifier = Modifier.size(16.dp),
          tint = ClawTheme.colors.textMuted,
        )
      }
    }
    if (expanded) {
      val guideColor = ClawTheme.colors.border
      Column(
        modifier =
          Modifier
            .padding(start = 7.dp)
            .drawBehind {
              drawLine(
                color = guideColor,
                start = Offset(0f, 0f),
                end = Offset(0f, size.height),
                strokeWidth = 1.dp.toPx(),
              )
            }.padding(start = 12.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
      ) {
        (if (showAll) item.tools else item.tools.take(COMPLETED_TOOL_DETAIL_LIMIT)).forEach { entry ->
          val tool = entry.activity
          val toolKey = entry.identity
          val rowKey = tool.toolCallId?.takeIf { id -> tools.count { it.toolCallId == id } == 1 }?.let { it to it } ?: item.liveTools[toolKey]?.presentationId?.let { it to tool.toolCallId } ?: toolKey
          key(rowKey) {
            val live = item.liveTools[toolKey]
            ToolActivityItem(
              tool = tool,
              running = live?.isRunning() == true,
              liveDiff = live?.liveDiff,
              saveableKey = rowKey,
              parentStableKey = stableKey,
            )
          }
        }
        if (!showAll && tools.size > COMPLETED_TOOL_DETAIL_LIMIT) {
          Surface(
            onClick = { showAll = true },
            modifier = Modifier.fillMaxWidth().semantics { role = Role.Button },
            shape = RoundedCornerShape(4.dp),
            color = Color.Transparent,
            contentColor = ClawTheme.colors.textMuted,
          ) {
            Row(
              modifier = Modifier.heightIn(min = ClawTheme.spacing.touchTarget).padding(vertical = 12.dp),
              horizontalArrangement = Arrangement.spacedBy(8.dp),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              Text(
                text = nativeString("Show all \${count} tools", tools.size),
                modifier = Modifier.weight(1f, fill = false),
                style = ClawTheme.type.caption,
              )
              Icon(
                imageVector = Icons.Default.KeyboardArrowDown,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
              )
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ToolActivityItem(
  tool: ChatToolActivity,
  running: Boolean,
  liveDiff: ChatDiffStat?,
  saveableKey: Pair<String, String?>,
  parentStableKey: String,
) {
  val kind = completedToolKind(tool.name)
  if (kind == CompletedToolKind.Progress) {
    ProgressToolReceipt(tool)
    return
  }
  val context = LocalContext.current
  val toolDisplayConfig = remember(context) { (context.applicationContext as NodeApp).toolDisplayConfig }
  var expanded by rememberSaveable(parentStableKey, saveableKey) { mutableStateOf(false) }
  val resultPresentation = completedToolResultPresentation(tool)
  val isError = tool.hasFailedOutcome
  val outcome = resultPresentation.outcome ?: if (running) nativeString("OpenClaw is working") else null
  val preview =
    tool.detail
      ?.lineSequence()
      ?.firstOrNull { it.isNotBlank() }
      ?.trim()
  val summary =
    if (kind == CompletedToolKind.Command) {
      completedCommandText(tool) ?: tool.activity?.title ?: completedToolDisplayName(tool.name)
    } else {
      val name = completedToolDisplayName(tool.name)
      preview?.substringAfter(": ", preview)?.let { "$name · $it" } ?: name
    }
  val expandable = resultPresentation.expandable
  val state = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
  Column(
    verticalArrangement = Arrangement.spacedBy(3.dp),
  ) {
    Surface(
      modifier =
        Modifier
          .fillMaxWidth()
          .then(if (expandable) Modifier.clickable { expanded = !expanded } else Modifier)
          .semantics(mergeDescendants = true) {
            if (expandable) {
              role = Role.Button
              stateDescription = state
            }
          },
      color = Color.Transparent,
      contentColor = ClawTheme.colors.textMuted,
    ) {
      Row(
        modifier = Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Icon(
          imageVector =
            if (isError) {
              Icons.Default.Close
            } else {
              toolDisplayConfig.iconForTool(tool.name, kind)
            },
          contentDescription = null,
          modifier = Modifier.size(16.dp),
          tint = if (isError) ClawTheme.colors.danger else ClawTheme.colors.textMuted,
        )
        outcome?.let {
          Text(text = it, style = ClawTheme.type.caption, color = if (isError || tool.activity?.status == "blocked") ClawTheme.colors.danger else ClawTheme.colors.textMuted)
        }
        Row(
          modifier = Modifier.weight(1f),
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          if (kind == CompletedToolKind.Command) {
            Text(
              text = nativeString("\$"),
              modifier = Modifier.alignByBaseline().padding(end = 2.dp),
              style = ClawTheme.type.caption.copy(fontFamily = FontFamily.Monospace),
              color = ClawTheme.colors.textMuted,
            )
          }
          Text(
            text = summary,
            modifier = Modifier.weight(1f).alignByBaseline(),
            style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Normal),
            color = ClawTheme.colors.textMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
        liveDiff?.let { DiffStatChips(it) }
        if (expandable) {
          Icon(
            imageVector = if (expanded) Icons.Default.KeyboardArrowUp else Icons.AutoMirrored.Filled.KeyboardArrowRight,
            contentDescription = null,
            modifier = Modifier.size(15.dp),
            tint = ClawTheme.colors.textSubtle,
          )
        }
      }
    }
    if (expanded && kind == CompletedToolKind.Command) {
      CompletedCommandOutput(tool)
    } else if (expanded) {
      tool.detail?.let { detail ->
        Text(
          text = detail,
          modifier = Modifier.padding(start = 2.dp, end = 8.dp),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
          maxLines = 4,
          overflow = TextOverflow.Ellipsis,
        )
      }
      resultPresentation.output?.let { result ->
        resultPresentation.outputLabel?.let { label ->
          Text(
            text = label,
            modifier = Modifier.padding(start = 2.dp, end = 8.dp),
            style = ClawTheme.type.caption.copy(fontWeight = FontWeight.SemiBold),
            color = ClawTheme.colors.textMuted,
          )
        }
        Text(
          text = result,
          modifier = Modifier.padding(start = 2.dp, end = 8.dp, bottom = 5.dp),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textSubtle,
          maxLines = 12,
          overflow = TextOverflow.Ellipsis,
        )
      }
      resultPresentation.outcome?.let { outcome ->
        Text(
          text = outcome,
          modifier = Modifier.padding(start = 2.dp, end = 8.dp, bottom = 5.dp),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
        )
      }
    }
  }
}

@Composable
private fun CompletedCommandOutput(tool: ChatToolActivity) {
  val resultPresentation = completedToolResultPresentation(tool)
  val shellShape = RoundedCornerShape(14.dp)
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(top = 5.dp, bottom = 8.dp)
        .border(1.dp, ClawTheme.colors.border, shellShape)
        .clip(shellShape)
        .heightIn(max = 360.dp)
        .verticalScroll(rememberScrollState())
        .padding(horizontal = 14.dp, vertical = 12.dp),
  ) {
    SelectionContainer {
      Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
          Text(
            text = nativeString("\$"),
            style = ClawTheme.type.caption.copy(fontFamily = FontFamily.Monospace),
            color = ClawTheme.colors.textMuted,
          )
          Text(
            text = completedCommandText(tool, singleLine = false).orEmpty(),
            modifier = Modifier.weight(1f),
            style = ClawTheme.type.caption.copy(fontFamily = FontFamily.Monospace),
            color = ClawTheme.colors.text,
          )
        }
        resultPresentation.output?.let { result ->
          Text(
            text = result,
            style = ClawTheme.type.caption.copy(fontFamily = FontFamily.Monospace),
            color = ClawTheme.colors.text,
          )
        }
        resultPresentation.outcome?.let { outcome ->
          Text(
            text = outcome,
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        }
      }
    }
  }
}

@Composable
private fun ProgressToolReceipt(tool: ChatToolActivity) {
  Row(
    modifier = Modifier.fillMaxWidth().heightIn(min = 36.dp).padding(vertical = 6.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Icon(
      imageVector = Icons.Default.Checklist,
      contentDescription = null,
      modifier = Modifier.size(16.dp),
      tint = ClawTheme.colors.textMuted,
    )
    Text(
      text = progressReceiptLabel(tool),
      modifier = Modifier.weight(1f),
      style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Normal),
      color = ClawTheme.colors.textMuted,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
  }
}

private const val COMPLETED_TOOL_DETAIL_LIMIT = 20

internal fun readableToolName(name: String): String =
  name
    .trim()
    .replace('_', ' ')
    .replace('.', ' ')
    .split(Regex("\\s+"))
    .filter(String::isNotEmpty)
    .joinToString(" ") { word -> word.replaceFirstChar { it.titlecase(Locale.US) } }
    .ifEmpty { nativeString("Tool") }

@Composable
private fun DiffStatChips(diff: ChatDiffStat) {
  Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
    if (diff.added > 0) {
      DiffStatChip(text = nativeString("+\${diff.added}", diff.added), color = ClawTheme.colors.success, background = ClawTheme.colors.successSoft)
    }
    if (diff.removed > 0) {
      DiffStatChip(text = nativeString("−\${diff.removed}", diff.removed), color = ClawTheme.colors.danger, background = ClawTheme.colors.dangerSoft)
    }
  }
}

@Composable
private fun DiffStatChip(
  text: String,
  color: Color,
  background: Color,
) {
  Surface(shape = RoundedCornerShape(ClawTheme.radii.control), color = background) {
    Text(
      text = text,
      modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp),
      style = ClawTheme.type.caption.copy(fontWeight = FontWeight.SemiBold),
      color = color,
      maxLines = 1,
    )
  }
}

@Composable
private fun ChatNotice(
  title: String,
  body: String,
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
      }
      trailingContent?.invoke()
    }
  }
}

internal fun progressCardIsComplete(
  card: ChatProgressCard,
  hasActiveRun: Boolean,
): Boolean =
  if (card.steps.isEmpty()) {
    !hasActiveRun
  } else {
    card.steps.all { it.status == ChatPlanStepStatus.Completed }
  }

internal fun progressCardIsPaused(
  card: ChatProgressCard,
  activeRunCount: Int,
  session: ChatSessionEntry?,
): Boolean =
  card.steps.any { it.status == ChatPlanStepStatus.InProgress } &&
    activeRunCount == 0 &&
    session?.hasActiveSubagentRun != true

@Composable
private fun ProgressCardPill(
  card: ChatProgressCard,
  hasActiveRun: Boolean,
  paused: Boolean,
  modifier: Modifier = Modifier,
  attachedToComposer: Boolean = false,
) {
  val steps = card.steps
  val currentStep =
    steps.firstOrNull { it.status == ChatPlanStepStatus.InProgress }
      ?: steps.firstOrNull { it.status == ChatPlanStepStatus.Pending }
      ?: steps.lastOrNull { it.status == ChatPlanStepStatus.Completed }
  val complete = progressCardIsComplete(card, hasActiveRun)
  val currentPosition = if (complete) steps.size else (steps.indexOf(currentStep) + 1).coerceAtLeast(1)
  var expanded by rememberSaveable { mutableStateOf(false) }
  LaunchedEffect(complete) {
    if (complete) expanded = false
  }
  val activityTime = relativeSessionTime(card.updatedAt.takeIf { it > 0L } ?: System.currentTimeMillis())
  val activityLabel =
    if (complete) {
      nativeString("Completed \$activityTime", activityTime)
    } else {
      nativeString("Updated \$activityTime", activityTime)
    }
  val expandedActivityLabel =
    if (steps.isEmpty()) {
      activityLabel
    } else {
      nativeString("\$activityLabel \u00b7 \$currentPosition/\${steps.size}", activityLabel, currentPosition, steps.size)
    }

  val attachedShape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp)
  val baseModifier = modifier.fillMaxWidth().heightIn(max = 240.dp).testTag("chat-progress-card")
  val progressModifier =
    if (attachedToComposer) {
      baseModifier
        .clip(attachedShape)
        .background(ClawTheme.colors.surface)
        .border(1.dp, ClawTheme.colors.borderStrong, attachedShape)
        .padding(bottom = 18.dp)
    } else {
      baseModifier
    }
  Column(modifier = progressModifier) {
    Surface(
      onClick = { expanded = !expanded },
      modifier = Modifier.fillMaxWidth().heightIn(min = 42.dp),
      shape = RoundedCornerShape(0.dp),
      color = Color.Transparent,
      contentColor = ClawTheme.colors.text,
    ) {
      Row(
        modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 15.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        if (!expanded) {
          when {
            complete -> {
              Icon(
                imageVector = Icons.Default.Check,
                contentDescription = nativeString("Completed"),
                modifier = Modifier.size(14.dp),
                tint = ClawTheme.colors.success,
              )
            }

            currentStep != null -> {
              PlanStepMarker(status = currentStep.status, paused = paused)
            }

            else -> {
              Box(modifier = Modifier.width(14.dp))
            }
          }
        }
        Text(
          text = if (expanded) nativeString("Task progress") else currentStep?.step ?: nativeString("Progress note"),
          style = ClawTheme.type.caption.copy(fontWeight = if (expanded) FontWeight.SemiBold else FontWeight.Medium),
          color = ClawTheme.colors.text,
          modifier = Modifier.weight(1f),
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        if (expanded || steps.isNotEmpty()) {
          Text(
            text = if (expanded) expandedActivityLabel else nativeString("\$currentPosition/\${steps.size}", currentPosition, steps.size),
            style = if (expanded) ClawTheme.type.caption.copy(fontWeight = FontWeight.Medium) else ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
            maxLines = 1,
          )
        }
        Icon(
          imageVector = if (expanded) Icons.Default.KeyboardArrowUp else Icons.AutoMirrored.Filled.KeyboardArrowRight,
          contentDescription = if (expanded) nativeString("Collapse progress card") else nativeString("Expand progress card"),
          modifier = Modifier.size(18.dp),
          tint = ClawTheme.colors.textMuted,
        )
      }
    }

    if (expanded) {
      Column(
        modifier =
          Modifier
            .weight(1f, fill = false)
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(start = 12.dp, end = 16.dp, bottom = 14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        card.markdown?.let { markdown ->
          ChatMarkdown(
            text = markdown,
            textColor = ClawTheme.colors.text,
            isStreaming = false,
            progressBars = true,
          )
        }
        steps.forEach { step ->
          val textColor =
            when (step.status) {
              ChatPlanStepStatus.Completed -> ClawTheme.colors.textMuted
              ChatPlanStepStatus.InProgress -> if (paused) ClawTheme.colors.textMuted else ClawTheme.colors.text
              ChatPlanStepStatus.Pending -> ClawTheme.colors.textSubtle
            }
          val textStyle =
            when (step.status) {
              ChatPlanStepStatus.InProgress -> if (paused) ClawTheme.type.caption else ClawTheme.type.label
              else -> ClawTheme.type.caption
            }
          Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
          ) {
            PlanStepMarker(status = step.status, paused = paused)
            Text(text = step.step, style = textStyle, color = textColor)
          }
        }
      }
    }
  }
}

@Composable
private fun PlanStepMarker(
  status: ChatPlanStepStatus,
  paused: Boolean,
) {
  Box(modifier = Modifier.width(14.dp), contentAlignment = Alignment.Center) {
    if (status == ChatPlanStepStatus.Completed) {
      Text(
        text = "✓",
        style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Bold),
        color = ClawTheme.colors.success,
      )
    } else if (status == ChatPlanStepStatus.InProgress && paused) {
      Icon(
        imageVector = Icons.Default.Pause,
        contentDescription = nativeString("Paused"),
        modifier = Modifier.size(14.dp),
        tint = ClawTheme.colors.textMuted,
      )
    } else {
      Box(modifier = Modifier.size(8.dp).background(if (status == ChatPlanStepStatus.InProgress) ClawTheme.colors.primary else ClawTheme.colors.textSubtle, CircleShape))
    }
  }
}

@Composable
private fun chatDraftStyle(): TextStyle = ClawTheme.type.body.copy(fontSize = 16.sp, lineHeight = 22.sp)

@Composable
private fun chatProjectStyle(): TextStyle = ClawTheme.type.caption.copy(fontSize = ClawTheme.type.captionSmall.fontSize, lineHeight = 13.sp, fontWeight = FontWeight.Normal)

@Composable
private fun chatTitleStyle(): TextStyle = ClawTheme.type.title.copy(fontSize = ClawTheme.type.section.fontSize, lineHeight = 18.sp, fontWeight = FontWeight.Medium)

@Composable
private fun minimumChatLineHeight(style: TextStyle): Int {
  // Android's nonlinear scaling resolves line height relative to the rendered font size.
  val measured = rememberTextMeasurer().measure("H", style = style, maxLines = 1, softWrap = false).size.height
  return maxOf(measured, with(LocalDensity.current) { ceil(style.lineHeight.toPx()).toInt() })
}

@Composable
private fun minimumChatInputHeight(): Dp {
  val style = chatDraftStyle()
  val wrapped = rememberTextMeasurer().measure("H\nH", style = style)
  // Multiline paragraph rounding can make a line one pixel taller than a single-line measurement.
  val lineHeight = maxOf(minimumChatLineHeight(style), ceil(wrapped.getLineBottom(0) - wrapped.getLineTop(0)).toInt())
  return with(LocalDensity.current) {
    // Match each separately rounded editor/action padding and the text's full pixel line.
    (
      maxOf(ClawTheme.spacing.touchTarget.roundToPx(), lineHeight + 8.dp.roundToPx() + 4.dp.roundToPx()) +
        ClawTheme.spacing.touchTarget.roundToPx() + 4.dp.roundToPx() * 2
    ).toDp()
  }
}

@Composable
private fun ChatComposer(
  owner: ChatComposerOwner,
  onInputPositioned: (LayoutCoordinates) -> Unit,
  agentName: String?,
  ownerReady: Boolean,
  compactHeight: Boolean,
  detailsExpanded: Boolean,
  onDetailsExpandedChange: (Boolean) -> Unit,
  conversationHeader: @Composable (() -> Unit) -> Unit,
  composerNotices: @Composable () -> Unit,
  progressCard: ChatProgressCard?,
  progressCardPaused: Boolean,
  focusRequest: ComposerFocus?,
  onFocusHandled: () -> Unit,
  onFocusEnd: () -> Unit,
  readValue: () -> String,
  onValueChange: (String) -> Unit,
  attachments: List<PendingAttachment>,
  thinkingLevel: String,
  thinkingOptions: List<ChatThinkingLevelOption>,
  thinkingSupported: Boolean,
  thinkingLevelEnabled: Boolean,
  fastMode: Boolean,
  fastModeEnabled: Boolean,
  selectedModelLabel: String,
  modelPickerEnabled: Boolean,
  offlineNotice: ChatOfflineNoticeKind,
  offlineStatus: String,
  activeRunCount: Int,
  shareStaging: Boolean,
  sendInFlight: Boolean,
  shareImportNotice: NativeText?,
  modelUnavailableMessage: NativeText?,
  onDismissShareImportNotice: () -> Unit,
  commands: List<ChatCommandEntry>,
  onOpenEffortPicker: () -> Unit,
  onOpenModelPicker: () -> Unit,
  onOpenAttachments: () -> Unit,
  onRemoveAttachment: (String) -> Unit,
  voiceNoteState: VoiceNoteRecorderState,
  voiceNoteElapsedMs: Long,
  voiceNoteLevel: Float,
  recordVoiceNoteEnabled: Boolean,
  onStartVoiceNote: () -> Unit,
  onCancelVoiceNote: () -> Unit,
  onFinishVoiceNote: () -> Unit,
  dictationState: ChatDictationState,
  dictationPartialTranscript: String,
  dictationEnabled: Boolean,
  onToggleDictation: () -> Unit,
  talkActive: Boolean,
  onToggleTalk: () -> Unit,
  talkStarting: Boolean,
  onFixConnection: () -> Unit,
  onRetryConnection: () -> Unit,
  onOpenProvidersModels: () -> Unit,
  onCopyDiagnostics: () -> Unit,
  onAbort: () -> Unit,
  onSend: () -> Unit,
) {
  val value = readValue()
  val lastPrimaryActionTap = remember(owner) { mutableLongStateOf(-PRIMARY_ACTION_REPEAT_TAP_WINDOW_MS) }
  val replacementActionReady = { SystemClock.uptimeMillis() - lastPrimaryActionTap.longValue >= PRIMARY_ACTION_REPEAT_TAP_WINDOW_MS }
  val slashCommands =
    remember(value, commands) {
      matchingSlashCommands(input = value, commands = commands)
    }
  val dictationActive = dictationState.isActive
  val hasContent = value.trim().isNotEmpty() || attachments.isNotEmpty()
  // Offline sends queue durably too (text, images, and voice notes), so the gate is identical
  // to the connected one; admission errors keep the draft when the durable queue refuses it.
  val sendEnabled =
    chatComposerSendEnabled(
      voiceNoteState = voiceNoteState,
      talkActive = talkActive,
      hasContent = hasContent,
      shareStaging = shareStaging,
      sendInFlight = sendInFlight,
      dictationActive = dictationActive,
      modelUnavailable = modelUnavailableMessage != null,
    )

  val attachedProgress = progressCard != null && voiceNoteState !is VoiceNoteRecorderState.Recording && voiceNoteState !is VoiceNoteRecorderState.Preparing
  val auxiliaryContent: @Composable (Dp) -> Unit = { availableHeight ->
    composerNotices()
    if (shareImportNotice != null) {
      ComposerWarning(shareImportNotice) {
        IconButton(onClick = onDismissShareImportNotice, modifier = Modifier.size(32.dp)) {
          Icon(Icons.Default.Close, contentDescription = nativeString("Dismiss attachment warning"))
        }
      }
    }
    if (modelUnavailableMessage != null) {
      ComposerWarning(modelUnavailableMessage) {
        TextButton(onClick = onOpenProvidersModels) {
          Text(nativeString("Providers"))
        }
      }
    }
    if (attachments.isNotEmpty()) {
      AttachmentStrip(attachments = attachments, onRemoveAttachment = onRemoveAttachment)
    }

    if (shouldShowSlashCommandMenu(value)) {
      SlashCommandPanel(
        commands = slashCommands,
        onSelect = { command ->
          onValueChange(slashCommandCompletion(command))
          onFocusEnd()
        },
        modifier = Modifier.heightIn(max = minOf(240.dp, availableHeight)),
      )
    }

    VoiceNoteRecorderError(voiceNoteState)
    ChatDictationError(dictationState)
    if (recordVoiceNoteEnabled && (dictationState as? ChatDictationState.Failure)?.reason == ChatDictationFailure.Unavailable) {
      TextButton(onClick = onStartVoiceNote) { Text(voiceNoteRecordLabel()) }
    }
    if (offlineNotice == ChatOfflineNoticeKind.Panel || (detailsExpanded && offlineNotice == ChatOfflineNoticeKind.Reconnecting)) {
      ChatOfflineNotice(
        status = offlineStatus,
        onFixConnection = onFixConnection,
        onCopyDiagnostics = onCopyDiagnostics,
      )
    } else {
      val retrying = offlineNotice == ChatOfflineNoticeKind.Reconnecting
      AnimatedVisibility(visible = retrying, enter = fadeIn(tween(240)), exit = fadeOut(tween(260))) {
        Box(Modifier.fillMaxWidth().padding(bottom = 4.dp), contentAlignment = Alignment.Center) {
          ChatReconnectPill(retrying, onRetryConnection) { onDetailsExpandedChange(true) }
        }
      }
    }
    progressCard?.let { card ->
      ProgressCardPill(card, activeRunCount > 0, progressCardPaused, Modifier.fillMaxWidth().heightIn(max = availableHeight), attachedProgress && !detailsExpanded)
    }
  }

  val inputContent: @Composable RowScope.() -> Unit = {
    val inputEnabled = ownerReady && !detailsExpanded
    val onOpenDetails: (() -> Unit)? = if (compactHeight) ({ onDetailsExpandedChange(true) }) else null
    val hardwareEnterHandler = remember { PhysicalChatSendKeyHandler() }
    val focusManager = LocalFocusManager.current
    var editorFocused by remember { mutableStateOf(false) }
    LifecycleEventEffect(Lifecycle.Event.ON_PAUSE) {
      if (editorFocused) focusManager.clearFocus()
    }
    var voiceOptionsExpanded by remember { mutableStateOf(false) }
    val draftStyle = chatDraftStyle()

    Surface(
      modifier = Modifier.weight(1f).onGloballyPositioned(onInputPositioned).testTag("chat-composer-surface"),
      shape = RoundedCornerShape(20.dp),
      color = ClawTheme.colors.surfaceRaised,
      contentColor = ClawTheme.colors.text,
      border = BorderStroke(1.dp, ClawTheme.colors.borderStrong),
      shadowElevation = 1.dp,
    ) {
      Column {
        Box(
          modifier = Modifier.fillMaxWidth().weight(1f, fill = false).padding(horizontal = 14.dp, vertical = 4.dp),
        ) {
          ChatTextFieldValueAdapter(
            value = value,
            onValueChange = onValueChange,
            keyHandler = hardwareEnterHandler,
          ) { textFieldValue, updateTextFieldValue ->
            val focusRequester = remember { FocusRequester() }
            val keyboard = LocalSoftwareKeyboardController.current
            LaunchedEffect(focusRequest, inputEnabled) {
              if (focusRequest == null || !inputEnabled) return@LaunchedEffect
              if (focusRequest == ComposerFocus.End) {
                updateTextFieldValue(textFieldValue.copy(selection = TextRange(value.length), composition = null))
              }
              if (focusRequester.requestFocus()) {
                keyboard?.show()
                onFocusHandled()
              }
            }
            val scroll = rememberScrollState()
            var textLayout by remember { mutableStateOf<androidx.compose.ui.text.TextLayoutResult?>(null) }
            val selection = textFieldValue.selection
            // Keep the moved endpoint through unrelated recomposition and manual reading.
            var selectionFollow by remember { mutableStateOf(selection to selection.end) }
            if (selection != selectionFollow.first) {
              val offset = if (selection.start != selectionFollow.first.start) selection.start else selection.end
              selectionFollow = selection to offset
            }
            val caret = textLayout?.takeIf { it.layoutInput.text.text == textFieldValue.text }?.getCursorRect(selectionFollow.second)
            val viewportHeight = scroll.viewportSize
            val sixLines = rememberTextMeasurer().measure("H\nH\nH\nH\nH\nH", style = draftStyle).size.height
            // Keep the native field bounded for paging; only its decoration contents scroll.
            // The unbounded inner text has no private overflow competing with this viewport.
            // Scroll changes themselves are deliberately not effect keys: manual reading
            // stays put until the selection or available geometry actually changes.
            LaunchedEffect(selectionFollow, caret, viewportHeight, inputEnabled) {
              val cursor = caret
              if (inputEnabled && cursor != null && viewportHeight > 0) {
                val top = scroll.value
                val target =
                  when {
                    cursor.bottom > top + viewportHeight -> ceil(cursor.bottom - viewportHeight).toInt()
                    cursor.top < top -> kotlin.math.floor(cursor.top).toInt()
                    else -> top
                  }
                if (target != top) scroll.scrollTo(target)
              }
            }
            Box(
              Modifier
                .fillMaxWidth()
                .heightIn(min = ClawTheme.spacing.touchTarget, max = with(LocalDensity.current) { sixLines.toDp() } + 12.dp)
                .padding(vertical = 6.dp),
              contentAlignment = Alignment.TopStart,
            ) {
              BasicTextField(
                value = textFieldValue,
                enabled = inputEnabled,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                // A pending IME callback must not edit the draft behind Details.
                onValueChange = { if (inputEnabled) updateTextFieldValue(it) },
                textStyle = draftStyle.copy(color = ClawTheme.colors.text),
                cursorBrush = SolidColor(ClawTheme.colors.primary),
                minLines = 1,
                maxLines = Int.MAX_VALUE,
                onTextLayout = { textLayout = it },
                modifier =
                  Modifier
                    .fillMaxWidth()
                    .focusRequester(focusRequester)
                    .semantics(mergeDescendants = true) {}
                    .onFocusChanged { editorFocused = it.isFocused }
                    .onPreInterceptKeyBeforeSoftKeyboard { event ->
                      inputEnabled &&
                        hardwareEnterHandler.handle(
                          event = event,
                          sendEnabled = sendEnabled,
                          textEmpty = textFieldValue.text.isEmpty(),
                          compositionActive = textFieldValue.composition != null,
                          onSend = onSend,
                        )
                    },
                decorationBox = { innerTextField ->
                  Box(modifier = Modifier.fillMaxWidth().verticalScroll(scroll, enabled = inputEnabled), contentAlignment = Alignment.CenterStart) {
                    if (value.isEmpty()) {
                      // BasicTextField's line limit does not constrain its decoration.
                      Text(
                        text = agentName?.let { nativeString("Message \$agentName", it) } ?: nativeString("Message"),
                        style = draftStyle,
                        color = ClawTheme.colors.textMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                      )
                    }
                    innerTextField()
                  }
                },
              )
            }
          }
        }
        ChatComposerActivity(
          dictationState = dictationState,
          partialTranscript = dictationPartialTranscript,
          preparingAttachments = shareStaging,
          queuingMessage = sendInFlight,
          modifier = Modifier.padding(horizontal = 14.dp),
        )
        BoxWithConstraints(Modifier.fillMaxWidth()) {
          val toolbarInset = if (maxWidth >= 360.dp) 4.dp else 0.dp
          val showEffort = thinkingSupported || fastModeEnabled || fastMode
          val primaryAction = resolveChatComposerPrimaryAction(talkActive, activeRunCount > 0, hasContent)
          Row(Modifier.fillMaxWidth().padding(horizontal = toolbarInset), verticalAlignment = Alignment.CenterVertically) {
            if (onOpenDetails != null) {
              IconButton(onClick = onOpenDetails, modifier = Modifier.size(ClawTheme.spacing.touchTarget)) {
                Icon(Icons.Default.MoreVert, contentDescription = nativeString("Details"))
              }
            }
            IconButton(onClick = onOpenAttachments, enabled = inputEnabled, modifier = Modifier.size(ClawTheme.spacing.touchTarget)) {
              Icon(Icons.Default.Add, contentDescription = nativeString("Add attachment"), tint = ClawTheme.colors.textMuted, modifier = Modifier.size(24.dp))
            }
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
              if (onOpenDetails != null && !detailsExpanded && offlineNotice == ChatOfflineNoticeKind.Panel) {
                TextButton(
                  onClick = onOpenDetails,
                  contentPadding = PaddingValues(horizontal = 4.dp),
                ) {
                  Text(
                    text = nativeString("Gateway offline"),
                    style = ClawTheme.type.caption,
                    color = ClawTheme.colors.warning,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                  )
                }
              } else if (onOpenDetails != null && !detailsExpanded && offlineNotice == ChatOfflineNoticeKind.Reconnecting) {
                ChatReconnectPill(true, onRetryConnection, onOpenDetails)
              } else {
                ChatComposerModelPicker(
                  label = selectedModelLabel,
                  enabled = ownerReady && modelPickerEnabled,
                  onClick = onOpenModelPicker,
                  modifier = Modifier.weight(1f, fill = false).widthIn(max = 160.dp),
                )
                if (showEffort) {
                  ChatThinkingLevelPicker(
                    options = thinkingOptions,
                    selectedId = thinkingLevel,
                    thinkingSupported = thinkingSupported,
                    thinkingLevelEnabled = thinkingLevelEnabled,
                    fastMode = fastMode,
                    fastModeEnabled = fastModeEnabled,
                    onOpen = onOpenEffortPicker,
                  )
                }
              }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
              if (talkActive) {
                LiveTalkButton(active = true, onClick = { if (ownerReady) onToggleTalk() })
              } else {
                Box {
                  ChatComposerMicButton(
                    dictationState = dictationState,
                    dictationEnabled = ownerReady && dictationEnabled,
                    voiceNoteEnabled = ownerReady && recordVoiceNoteEnabled,
                    onToggleDictation = onToggleDictation,
                    onStartVoiceNote = onStartVoiceNote,
                    onOpenVoiceOptions = if (ownerReady && (dictationEnabled || recordVoiceNoteEnabled)) ({ voiceOptionsExpanded = true }) else null,
                  )
                  FoldAwareDropdownMenu(
                    expanded = voiceOptionsExpanded,
                    onDismissRequest = { voiceOptionsExpanded = false },
                    items =
                      buildList {
                        if (ownerReady && dictationEnabled) add(FoldAwareMenuItem("dictation", nativeString("Dictation"), onToggleDictation, Icons.Default.Mic))
                        if (ownerReady && recordVoiceNoteEnabled) add(FoldAwareMenuItem("voice-note", voiceNoteRecordLabel(), onStartVoiceNote, Icons.Default.Mic))
                      },
                  )
                }
              }
              when (primaryAction) {
                ChatComposerPrimaryAction.Send -> {
                  SendButton(enabled = inputEnabled && sendEnabled, onClick = {
                    lastPrimaryActionTap.longValue = SystemClock.uptimeMillis()
                    onSend()
                  })
                }

                ChatComposerPrimaryAction.Stop -> {
                  StopButton(onClick = {
                    if (replacementActionReady()) {
                      lastPrimaryActionTap.longValue = SystemClock.uptimeMillis()
                      onAbort()
                    }
                  })
                }

                ChatComposerPrimaryAction.Talk -> {
                  LiveTalkButton(
                    active = false,
                    starting = talkStarting,
                    enabled = inputEnabled && !dictationState.isActive && !talkStarting,
                    onClick = { if (ownerReady && replacementActionReady()) onToggleTalk() },
                  )
                }

                ChatComposerPrimaryAction.None -> {}
              }
            }
          }
        }
      }
    }
  }

  BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 8.dp)) {
    val inputHeightLimit = if (compactHeight) maxHeight else maxOf(minimumChatInputHeight(), maxHeight - ClawTheme.spacing.touchTarget)
    Column(
      modifier = if (detailsExpanded) Modifier.clearAndSetSemantics {} else Modifier,
      verticalArrangement = Arrangement.spacedBy(if (attachedProgress && !compactHeight && !detailsExpanded) (-18).dp else 4.dp),
    ) {
      if (!compactHeight && !detailsExpanded) {
        BoxWithConstraints(Modifier.weight(1f, fill = false)) {
          val auxiliaryHeight = maxHeight
          Column(
            modifier = Modifier.verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(4.dp),
          ) {
            auxiliaryContent(auxiliaryHeight)
          }
        }
      }
      Row(
        modifier = Modifier.fillMaxWidth().heightIn(max = inputHeightLimit),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
      ) {
        if (voiceNoteState is VoiceNoteRecorderState.Recording || voiceNoteState is VoiceNoteRecorderState.Preparing) {
          VoiceNoteControls(
            preparing = voiceNoteState is VoiceNoteRecorderState.Preparing,
            elapsedMs = voiceNoteElapsedMs,
            level = voiceNoteLevel,
            onCancel = onCancelVoiceNote,
            onDone = onFinishVoiceNote,
            modifier = Modifier.weight(1f),
          )
        } else {
          key(owner.gatewayStableId, owner.agentId, owner.sessionKey) { inputContent() }
        }
      }
    }
    if (detailsExpanded) {
      BackHandler { onDetailsExpandedChange(false) }
      val detailsTitle = nativeString("Details")
      // Stay inside the current pane and IME constraints; a dialog would escape them.
      Surface(
        modifier = Modifier.fillMaxSize().semantics { paneTitle = detailsTitle },
        color = ClawTheme.colors.surface,
        contentColor = ClawTheme.colors.text,
      ) {
        Column {
          Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(detailsTitle, style = ClawTheme.type.label, modifier = Modifier.weight(1f))
            IconButton(onClick = { onDetailsExpandedChange(false) }, modifier = Modifier.size(ClawTheme.spacing.touchTarget)) {
              Icon(Icons.Default.Close, contentDescription = nativeString("Close"))
            }
          }
          BoxWithConstraints(Modifier.weight(1f)) {
            val auxiliaryHeight = maxHeight
            Column(
              modifier = Modifier.verticalScroll(rememberScrollState()),
              verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
              conversationHeader { onDetailsExpandedChange(false) }
              auxiliaryContent(auxiliaryHeight)
            }
          }
        }
      }
    }
  }
}

private fun attachmentOmissionGuidance(reasons: Set<ChatComposerAttachmentNotice>): NativeText {
  val parts =
    buildList {
      if (ChatComposerAttachmentNotice.UnsupportedType in reasons) {
        add(nativeText("Unsupported file type. Choose an image, audio file, video, PDF, DOCX, XLSX, PPTX, CSV, or Markdown file."))
      }
      if (ChatComposerAttachmentNotice.UnreadableMetadata in reasons) {
        add(nativeText("Could not read the file name to determine its type. Select the file again."))
      }
      if (ChatComposerAttachmentNotice.Attachment in reasons || ChatComposerAttachmentNotice.Image in reasons) {
        add(
          when {
            isNotEmpty() -> nativeText("Other files could not be added. Check file size limits and try adding them one at a time.")
            ChatComposerAttachmentNotice.Attachment in reasons -> nativeText("Could not stage an attachment for sending.")
            else -> nativeText("Some shared images were omitted or could not be added.")
          },
        )
      }
    }
  return joinedNativeText(separator = " ", parts = parts)
}

@Composable
private fun ComposerWarning(
  message: NativeText,
  action: @Composable () -> Unit,
) {
  Row(
    modifier = Modifier.fillMaxWidth(),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    Text(
      text = message.resolveNativeTextResource(),
      style = ClawTheme.type.caption,
      color = ClawTheme.colors.warning,
      modifier = Modifier.weight(1f),
    )
    action()
  }
}

internal data class ChatEffortPosition(
  val optionIndex: Int,
  val fraction: Float?,
) {
  val anchored: Boolean
    get() = fraction != null
}

internal fun chatEffortStopFractions(optionCount: Int): List<Float> =
  when {
    optionCount <= 0 -> emptyList()
    optionCount == 1 -> listOf(1f)
    else -> List(optionCount) { index -> index.toFloat() / (optionCount - 1) }
  }

internal fun resolveChatEffortPosition(
  selectedId: String,
  options: List<ChatThinkingLevelOption>,
): ChatEffortPosition {
  val normalizedSelected = selectedId.trim().lowercase(Locale.US)
  val selectedIndex = options.indexOfFirst { it.id.trim().lowercase(Locale.US) == normalizedSelected }
  val stopFractions = chatEffortStopFractions(options.size)
  val fraction =
    when {
      selectedIndex < 0 -> null
      normalizedSelected == "off" -> 0f
      else -> stopFractions[selectedIndex]
    }
  return ChatEffortPosition(optionIndex = selectedIndex, fraction = fraction)
}

internal fun chatEffortNeedleAngle(position: ChatEffortPosition): Float? = position.fraction?.let { 180f + it * 120f }

internal fun chatEffortVisualFraction(
  fraction: Float,
  layoutDirection: LayoutDirection,
): Float = if (layoutDirection == LayoutDirection.Rtl) 1f - fraction else fraction

@Composable
private fun ChatThinkingLevelPicker(
  options: List<ChatThinkingLevelOption>,
  selectedId: String,
  thinkingSupported: Boolean,
  thinkingLevelEnabled: Boolean,
  fastMode: Boolean,
  fastModeEnabled: Boolean,
  onOpen: () -> Unit,
) {
  val enabled = (thinkingSupported && thinkingLevelEnabled) || fastModeEnabled
  val languageTag = currentAppLanguage().languageTag
  val position = resolveChatEffortPosition(selectedId, options)
  val description = nativeString("Thinking")
  val dialColor = if (enabled) ClawTheme.colors.textMuted else ClawTheme.colors.textSubtle
  val needleColor = if (enabled) ClawTheme.colors.text else ClawTheme.colors.textSubtle
  val fastZoneColor = ClawTheme.colors.danger.copy(alpha = if (enabled) 1f else 0.5f)
  val boltColor = ClawTheme.colors.danger
  Surface(
    onClick = onOpen,
    enabled = enabled,
    modifier =
      Modifier.size(ClawTheme.spacing.touchTarget).semantics {
        contentDescription = description
        stateDescription = chatThinkingChipStateDescription(fastMode, selectedId, options, languageTag)
      },
    shape = CircleShape,
    color = Color.Transparent,
  ) {
    Box(contentAlignment = Alignment.Center) {
      Box(modifier = Modifier.size(28.dp).testTag("chat-thinking-gauge")) {
        Canvas(modifier = Modifier.matchParentSize()) {
          val radius = size.width * 0.43f
          val hub = Offset(center.x, size.height * 0.72f)
          val bounds = Offset(hub.x - radius, hub.y - radius)
          val dialSize = Size(radius * 2, radius * 2)
          val stroke = Stroke(width = 2.dp.toPx(), cap = StrokeCap.Butt)
          for (start in listOf(180f, 225f, 270f)) {
            drawArc(dialColor, start, 39f, false, bounds, dialSize, style = stroke)
          }
          // The red Fast zone remains part of the dial; the bolt separately marks Fast as active.
          drawArc(fastZoneColor, 315f, 45f, false, bounds, dialSize, style = stroke)
          chatEffortNeedleAngle(position)?.let { angle ->
            rotate(angle, pivot = hub) {
              drawLine(
                color = needleColor,
                start = hub,
                end = Offset(hub.x + radius * 0.83f, hub.y),
                strokeWidth = 2.dp.toPx(),
                cap = StrokeCap.Round,
              )
            }
            drawCircle(color = needleColor, radius = 1.5.dp.toPx(), center = hub)
          }
        }
        if (fastMode) {
          Canvas(
            modifier =
              Modifier
                .align(AbsoluteAlignment.TopLeft)
                .absoluteOffset(x = 16.75.dp, y = 13.dp)
                .size(7.dp)
                .testTag("chat-fast-mode-badge"),
          ) {
            // Use the wedge width: the stock Bolt vector is mostly transparent at this scale.
            val bolt =
              Path().apply {
                moveTo(size.width * 0.58f, 0f)
                lineTo(size.width * 0.2f, size.height * 0.56f)
                lineTo(size.width * 0.47f, size.height * 0.56f)
                lineTo(size.width * 0.34f, size.height)
                lineTo(size.width * 0.86f, size.height * 0.38f)
                lineTo(size.width * 0.57f, size.height * 0.38f)
                close()
              }
            drawPath(bolt, color = boltColor)
          }
        }
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatEffortSliderControl(
  options: List<ChatThinkingLevelOption>,
  selectedId: String,
  enabled: Boolean,
  onPreviewChange: (String?) -> Unit = {},
  onSelect: (String) -> Unit,
) {
  val languageTag = currentAppLanguage().languageTag
  val selectedPosition = resolveChatEffortPosition(selectedId, options)
  var previewing by remember(selectedId, options, enabled) { mutableStateOf(false) }
  val sliderState =
    remember(selectedId, options, enabled) {
      SliderState(
        value = selectedPosition.optionIndex.coerceAtLeast(0).toFloat(),
        steps = (options.size - 2).coerceAtLeast(0),
        valueRange = 0f..options.lastIndex.coerceAtLeast(0).toFloat(),
      )
    }
  var active by remember(sliderState) { mutableStateOf(true) }

  fun resetPreview() {
    sliderState.value = selectedPosition.optionIndex.coerceAtLeast(0).toFloat()
    previewing = false
    onPreviewChange(null)
  }
  val interactionSource =
    remember(sliderState) {
      val delegate = MutableInteractionSource()
      object : MutableInteractionSource by delegate {
        // Material finishes both releases and cancellations. Foundation emits
        // Cancel first; observe it synchronously rather than racing a collector.
        override suspend fun emit(interaction: Interaction) {
          if (interaction is DragInteraction.Cancel) resetPreview()
          delegate.emit(interaction)
        }

        override fun tryEmit(interaction: Interaction): Boolean {
          if (interaction is DragInteraction.Cancel) resetPreview()
          return delegate.tryEmit(interaction)
        }
      }
    }
  DisposableEffect(sliderState) {
    onDispose {
      active = false
      resetPreview()
    }
  }
  sliderState.onValueChange = { value ->
    if (active && enabled) {
      sliderState.value = value
      previewing = true
      onPreviewChange(options.getOrNull(sliderState.value.roundToInt())?.id)
    }
  }
  sliderState.onValueChangeFinished = {
    if (active && enabled && previewing) {
      options.getOrNull(sliderState.value.roundToInt())?.let { option ->
        if (!option.id.equals(selectedId, ignoreCase = true)) onSelect(option.id)
      }
    }
    resetPreview()
  }
  val sliderIndex = sliderState.value.roundToInt()
  val previewOption = if (previewing) options.getOrNull(sliderIndex) else null
  val selectedLabel =
    chatThinkingOptionLabel(
      previewOption ?: options.getOrNull(selectedPosition.optionIndex) ?: ChatThinkingLevelOption(selectedId, selectedId),
      languageTag,
    )

  Column {
    Row(
      modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 12.dp),
      horizontalArrangement = Arrangement.SpaceBetween,
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(nativeString("Effort"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.SemiBold))
      Text(selectedLabel, style = ClawTheme.type.label, color = ClawTheme.colors.primary)
    }
    // Material treats two endpoints as continuous; use explicit choices for binary
    // profiles and unknown selections so accessibility can reach every option.
    if (options.size > 2 && selectedPosition.anchored) {
      Slider(
        state = sliderState,
        enabled = enabled,
        interactionSource = interactionSource,
        modifier =
          Modifier.padding(horizontal = 20.dp).semantics {
            contentDescription = nativeString("Thinking")
            stateDescription = selectedLabel
          },
        thumb = {
          Box(
            Modifier
              .size(width = 28.dp, height = 20.dp)
              .background(
                color = if (enabled) ClawTheme.colors.text else ClawTheme.colors.textSubtle,
                shape = RoundedCornerShape(10.dp),
              ),
          )
        },
        track = { state -> ChatEffortSliderTrack(state, options.size, enabled) },
      )
      Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
      ) {
        Text(nativeString("Faster"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        Text(nativeString("Smarter"), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
      }
    } else {
      options.forEachIndexed { index, option ->
        val optionSelected = selectedPosition.optionIndex == index
        Surface(
          onClick = { if (!optionSelected) onSelect(option.id) },
          enabled = enabled,
          modifier = Modifier.fillMaxWidth().heightIn(min = ClawTheme.spacing.touchTarget).semantics { selected = optionSelected },
          color = Color.Transparent,
        ) {
          Row(
            modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
          ) {
            Text(chatThinkingOptionLabel(option, languageTag), style = ClawTheme.type.body)
            if (optionSelected) Icon(Icons.Default.Check, contentDescription = nativeString("Selected"))
          }
        }
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChatEffortSliderTrack(
  state: SliderState,
  optionCount: Int,
  enabled: Boolean,
) {
  val activeFraction = (state.value / (optionCount - 1)).coerceIn(0f, 1f)
  val inactiveColor = ClawTheme.colors.text.copy(alpha = if (enabled) 0.07f else 0.04f)
  val activeColor = ClawTheme.colors.text.copy(alpha = if (enabled) 0.18f else 0.08f)
  val dotColor = ClawTheme.colors.text.copy(alpha = if (enabled) 0.28f else 0.12f)
  Canvas(modifier = Modifier.fillMaxWidth().height(26.dp)) {
    val cornerRadius = CornerRadius(size.height / 2f, size.height / 2f)
    drawRoundRect(color = inactiveColor, cornerRadius = cornerRadius)
    if (activeFraction > 0f) {
      val activeWidth = size.width * activeFraction
      drawRoundRect(
        color = activeColor,
        topLeft = Offset(x = if (layoutDirection == LayoutDirection.Rtl) size.width - activeWidth else 0f, y = 0f),
        size = Size(width = activeWidth, height = size.height),
        cornerRadius = cornerRadius,
      )
    }
    val dotRadius = 2.dp.toPx()
    chatEffortStopFractions(optionCount).forEach { fraction ->
      val visualFraction = chatEffortVisualFraction(fraction, layoutDirection)
      drawCircle(color = dotColor, radius = dotRadius, center = Offset(size.width * visualFraction, size.height / 2f))
    }
  }
}

@Composable
private fun ChatEffortPopover(
  opening: ChatModelPickerSession,
  composerAnchor: LayoutCoordinates?,
  admit: () -> Boolean,
  modelRef: String?,
  selectionGeneration: Long,
  options: List<ChatThinkingLevelOption>,
  selectedId: String,
  thinkingSupported: Boolean,
  thinkingLevelEnabled: Boolean,
  fastMode: Boolean,
  fastModeEnabled: Boolean,
  onPreviewChange: (String?) -> Unit,
  onSelect: (String) -> Unit,
  onFastModeChange: (Boolean) -> Unit,
  onDismiss: () -> Unit,
) {
  val thinkingOptions = if (thinkingSupported) options else emptyList()
  ChatComposerPopover(opening.geometry, nativeString("Effort"), composerAnchor, admit, onDismiss) { admitAction ->
    Column(
      modifier =
        Modifier
          .fillMaxWidth()
          .verticalScroll(rememberScrollState())
          .padding(bottom = 8.dp),
    ) {
      if (thinkingOptions.isNotEmpty()) {
        // Geometry belongs to the native opening. Only the gesture subtree may
        // restart when the model/selection changes; detaching the sheet revokes it.
        key(modelRef, selectionGeneration) {
          ChatEffortSliderControl(
            options = thinkingOptions,
            selectedId = selectedId,
            enabled = thinkingLevelEnabled,
            onPreviewChange = { if (it == null || admitAction()) onPreviewChange(it) },
            onSelect = { if (admitAction()) onSelect(it) },
          )
        }
      }
      if (thinkingOptions.isNotEmpty()) {
        HorizontalDivider(color = ClawTheme.colors.border, modifier = Modifier.padding(top = 14.dp))
      }
      Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
      ) {
        Icon(Icons.Default.Bolt, contentDescription = null, tint = ClawTheme.colors.primary, modifier = Modifier.size(20.dp))
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
          Text(nativeString("Fast mode"), style = ClawTheme.type.body.copy(fontWeight = FontWeight.Medium))
          Text(
            nativeString("Faster responses, higher usage of limits."),
            style = ClawTheme.type.caption,
            color = ClawTheme.colors.textMuted,
          )
        }
        Switch(
          checked = fastMode,
          onCheckedChange = { if (admitAction()) onFastModeChange(it) },
          enabled = fastModeEnabled,
          modifier = Modifier.semantics { contentDescription = nativeString("Fast mode") },
        )
      }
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

@Composable
private fun ChatModelPickerContent(
  models: List<GatewayModelSummary>,
  favorites: Set<String>,
  selectedModelLabel: String,
  selectedModelRef: String?,
  defaultModelRef: String?,
  modelSelectionLocked: Boolean,
  admit: () -> Boolean,
  onSelect: (String?) -> Unit,
  onOpenProviders: (String) -> Unit,
  onToggleFavorite: (String) -> Unit,
) {
  var query by remember { mutableStateOf("") }
  var expandedProviders by remember { mutableStateOf(emptySet<String>()) }
  val defaultModel = models.firstOrNull { it.providerQualifiedRef() == defaultModelRef }

  val search = remember(models) { ChatModelSearch(models) }
  val matchingModels = remember(search, query) { search.search(query) }
  LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(bottom = 8.dp)) {
    item {
      if (modelSelectionLocked) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
          Text(selectedModelLabel, style = ClawTheme.type.label)
          Text(nativeString("Model selection is locked for this session."), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        }
      } else {
        BasicTextField(
          value = query,
          onValueChange = { if (admit()) query = it },
          modifier =
            Modifier
              .padding(8.dp)
              .fillMaxWidth()
              .heightIn(min = 44.dp)
              .background(ClawTheme.colors.surface, RoundedCornerShape(6.dp))
              .border(1.dp, ClawTheme.colors.border, RoundedCornerShape(6.dp))
              .semantics { contentDescription = nativeString("Search models") },
          textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text),
          cursorBrush = SolidColor(ClawTheme.colors.accent),
          singleLine = true,
          decorationBox = { editor ->
            Row(Modifier.padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
              Icon(Icons.Default.Search, contentDescription = null, tint = ClawTheme.colors.textSubtle, modifier = Modifier.size(18.dp))
              Box(Modifier.weight(1f)) {
                if (query.isEmpty()) Text(nativeString("Search models"), color = ClawTheme.colors.textSubtle, style = ClawTheme.type.body)
                editor()
              }
            }
          },
        )
      }
    }
    if (modelSelectionLocked) return@LazyColumn

    matchingModels.groupBy { it.provider }.entries.sortedBy { if (query.isBlank() && it.key == defaultModel?.provider) 0 else 1 }.forEach { (provider, entries) ->
      val expanded = query.isNotBlank() || provider in expandedProviders
      item(key = "provider-$provider") {
        Surface(
          onClick = { if (admit()) expandedProviders = if (expanded) expandedProviders - provider else expandedProviders + provider },
          modifier =
            Modifier
              .fillMaxWidth()
              .padding(horizontal = 8.dp)
              .heightIn(min = ClawTheme.spacing.touchTarget)
              .semantics { stateDescription = if (expanded) nativeString("Expanded") else nativeString("Collapsed") },
          color = Color.Transparent,
          contentColor = ClawTheme.colors.textMuted,
        ) {
          Row(Modifier.padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            ProviderBrandIcon(provider, size = 18.dp)
            Text(providerDisplayName(provider), style = ClawTheme.type.label)
            Text(entries.size.toString(), style = ClawTheme.type.caption)
            Icon(if (expanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown, contentDescription = null, modifier = Modifier.size(14.dp))
          }
        }
      }
      if (expanded) {
        itemsIndexed(entries.sortedBy { if (query.isBlank() && it.providerQualifiedRef() == defaultModelRef) 0 else 1 }, key = { _, model -> model.providerQualifiedRef() }) { _, model ->
          val ref = model.providerQualifiedRef()
          val isDefault = ref == defaultModelRef
          ChatModelPickerRow(
            model = model,
            pinned = ref in favorites,
            selected = ref == selectedModelRef,
            isDefault = isDefault,
            onSelect = { if (admit()) onSelect(ref) },
            onOpenProviders = { if (admit()) onOpenProviders(ref) },
            onToggleFavorite = { if (admit()) onToggleFavorite(ref) },
          )
        }
      }
    }
    if (query.isNotBlank() && matchingModels.isEmpty()) {
      item { Text(nativeString("No matching models"), modifier = Modifier.padding(12.dp), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted) }
    }
    item {
      Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), horizontalArrangement = Arrangement.End) {
        TextButton(onClick = { if (admit()) onSelect(null) }) { Text(nativeString("Default model")) }
      }
    }
  }
}

@Composable
private fun ChatModelPickerRow(
  model: GatewayModelSummary,
  pinned: Boolean,
  selected: Boolean,
  isDefault: Boolean,
  onSelect: () -> Unit,
  onOpenProviders: () -> Unit,
  onToggleFavorite: () -> Unit,
) {
  val action = chatModelPickerAction(model)
  val unavailable = model.available == false
  val availabilityLabel =
    if (!unavailable) {
      null
    } else {
      when (model.unavailableReason) {
        GatewayModelUnavailableReason.MissingAuth,
        GatewayModelUnavailableReason.AuthFailed,
        -> nativeString("Authentication needed")

        GatewayModelUnavailableReason.Cooldown, null -> nativeString("Unavailable")
      }
    }
  Surface(
    onClick = {
      when (action) {
        ChatModelPickerAction.Select -> onSelect()
        ChatModelPickerAction.OpenProviders -> onOpenProviders()
        ChatModelPickerAction.Disabled -> Unit
      }
    },
    enabled = action != ChatModelPickerAction.Disabled,
    modifier =
      Modifier
        .padding(horizontal = 8.dp)
        .fillMaxWidth()
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .semantics { this.selected = selected },
    shape = RoundedCornerShape(8.dp),
    color = if (selected) ClawTheme.colors.surfacePressed else Color.Transparent,
    contentColor = if (unavailable) ClawTheme.colors.textMuted else ClawTheme.colors.text,
  ) {
    Row(
      modifier = Modifier.padding(start = 12.dp, end = 0.dp, top = 4.dp, bottom = 4.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
          Text(
            text = model.name,
            style = ClawTheme.type.body.copy(fontWeight = FontWeight.Medium),
            color = if (unavailable) ClawTheme.colors.textMuted else ClawTheme.colors.text,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
          )
          if (isDefault) Text(nativeString("Default"), style = ClawTheme.type.captionSmall, color = ClawTheme.colors.textSubtle)
        }
        Text(
          text = listOfNotNull(providerDisplayName(model.provider), model.runtimeName, availabilityLabel).joinToString(" · "),
          style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Normal),
          color = if (unavailable) ClawTheme.colors.warning else ClawTheme.colors.textMuted,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        if (model.supportsTools == false) {
          Text(nativeString("Chat only. This model cannot use tools."), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        }
        val capabilities =
          listOfNotNull(
            nativeString("Images").takeIf { model.supportsVision },
            nativeString("Audio").takeIf { model.supportsAudio },
            nativeString("Video").takeIf { model.supportsVideo },
            nativeString("Documents").takeIf { model.supportsDocuments },
          )
        if (capabilities.isNotEmpty()) {
          Text(capabilities.joinToString(" · "), style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        }
      }
      if (selected) Icon(Icons.Default.Check, contentDescription = nativeString("Selected"), tint = ClawTheme.colors.textMuted, modifier = Modifier.size(18.dp))
      IconButton(onClick = onToggleFavorite, enabled = !unavailable) {
        Icon(
          imageVector = if (pinned) Icons.Default.Star else Icons.Default.StarBorder,
          contentDescription = if (pinned) nativeString("Unpin model") else nativeString("Pin model"),
          tint = if (pinned) ClawTheme.colors.primary else ClawTheme.colors.textMuted,
        )
      }
    }
  }
}

@Composable
private fun SlashCommandPanel(
  commands: List<ChatCommandEntry>,
  onSelect: (ChatCommandEntry) -> Unit,
  modifier: Modifier,
) {
  ClawPanel(modifier = modifier, contentPadding = PaddingValues(horizontal = 0.dp, vertical = 0.dp)) {
    Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
      if (commands.isEmpty()) {
        Text(
          text = nativeString("No commands found"),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
          modifier = Modifier.padding(horizontal = 11.dp, vertical = 9.dp),
        )
      } else {
        commands.forEachIndexed { index, command ->
          SlashCommandRow(command = command, onClick = { onSelect(command) })
          if (index != commands.lastIndex) {
            HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
          }
        }
      }
    }
  }
}

@Composable
private fun SlashCommandRow(
  command: ChatCommandEntry,
  onClick: () -> Unit,
) {
  Surface(onClick = onClick, color = Color.Transparent, contentColor = ClawTheme.colors.text) {
    Row(
      modifier =
        Modifier
          .fillMaxWidth()
          .heightIn(min = 48.dp)
          .padding(horizontal = 10.dp, vertical = 6.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      Text(
        text = slashCommandText(command),
        style = ClawTheme.type.label,
        color = ClawTheme.colors.text,
        modifier = Modifier.width(82.dp),
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
        Text(
          text = command.description.ifBlank { command.category ?: nativeString("Command") },
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }
    }
  }
}

@Composable
private fun ChatReconnectPill(
  enabled: Boolean,
  onRetry: () -> Unit,
  onDetails: () -> Unit,
) {
  Surface(
    shape = CircleShape,
    color = ClawTheme.colors.surfaceRaised,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
    shadowElevation = 2.dp,
  ) {
    Row(
      modifier =
        Modifier
          .combinedClickable(
            enabled = enabled,
            role = Role.Button,
            onClickLabel = nativeString("Retry connection"),
            onClick = onRetry,
            onLongClickLabel = nativeString("Details"),
            onLongClick = onDetails,
          ).heightIn(min = 44.dp)
          .padding(horizontal = 16.dp),
      horizontalArrangement = Arrangement.spacedBy(10.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) {
        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = ClawTheme.colors.textMuted)
      }
      Text(
        text = nativeString("Reconnecting…"),
        style = ClawTheme.type.body.copy(fontSize = 15.sp, fontWeight = FontWeight.Medium),
        color = ClawTheme.colors.text,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
    }
  }
}

@Composable
private fun ChatOfflineNotice(
  status: String,
  onFixConnection: () -> Unit,
  onCopyDiagnostics: () -> Unit,
) {
  ClawPanel(contentPadding = PaddingValues(horizontal = 10.dp, vertical = 9.dp)) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
      Text(
        text = nativeString("Gateway offline"),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.warning,
      )
      Text(
        text = status,
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
      )
      Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        ClawPrimaryButton(text = nativeString("Fix connection"), icon = Icons.Default.Cloud, onClick = onFixConnection, modifier = Modifier.fillMaxWidth())
        ClawSecondaryButton(text = nativeString("Copy diagnostics"), icon = Icons.Default.ContentCopy, onClick = onCopyDiagnostics, modifier = Modifier.fillMaxWidth())
      }
    }
  }
}

internal data class ChatPermissionOption(
  val mode: ChatPermissionMode?,
  val label: String,
  val description: String,
)

internal fun chatPermissionOptions(): List<ChatPermissionOption> =
  listOf(
    ChatPermissionOption(null, nativeString("Policy default"), nativeString("Follow the agent's configured policy.")),
    ChatPermissionOption(
      ChatPermissionMode.ReadOnly,
      nativeString("Read only"),
      nativeString("Read-only access; native tool approval rules still apply."),
    ),
    ChatPermissionOption(
      ChatPermissionMode.Guarded,
      nativeString("Guarded"),
      nativeString("Human review for requests beyond the session's access."),
    ),
    ChatPermissionOption(
      ChatPermissionMode.Workspace,
      nativeString("Workspace"),
      nativeString("AI review, with human fallback, for additional access."),
    ),
    ChatPermissionOption(
      ChatPermissionMode.Full,
      nativeString("Full access"),
      nativeString("Run without approval prompts, subject to host and tool policy."),
    ),
  )

internal fun chatPermissionModeLabel(mode: ChatPermissionMode?): String = chatPermissionOptions().first { it.mode == mode }.label

internal fun canSelectChatPermissionMode(
  mode: ChatPermissionMode?,
  canSelectFull: Boolean,
): Boolean = mode != ChatPermissionMode.Full || canSelectFull

@Composable
internal fun ChatPermissionIcon(
  mode: ChatPermissionMode?,
  contentDescription: String?,
  modifier: Modifier = Modifier,
) {
  val icon =
    when (mode) {
      null -> Icons.Default.Security
      ChatPermissionMode.ReadOnly -> Icons.Default.GppMaybe
      ChatPermissionMode.Guarded -> Icons.Default.Policy
      ChatPermissionMode.Workspace -> Icons.Default.AdminPanelSettings
      ChatPermissionMode.Full -> Icons.Default.Shield
    }
  Icon(icon, contentDescription = contentDescription, modifier = modifier)
}

@Composable
private fun ChatPermissionPicker(
  selectedMode: ChatPermissionMode?,
  canSelectFull: Boolean,
  enabled: Boolean = true,
  onBack: () -> Unit,
  onSelect: (ChatPermissionMode?) -> Unit,
) {
  val options = chatPermissionOptions()
  LazyColumn(
    modifier = Modifier.fillMaxWidth().heightIn(max = 560.dp),
    contentPadding = PaddingValues(bottom = 24.dp),
  ) {
    item {
      Row(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        TextButton(onClick = onBack) { Text(nativeString("Back")) }
        Text(
          text = nativeString("Permissions"),
          style = ClawTheme.type.label.copy(fontWeight = FontWeight.SemiBold),
          modifier = Modifier.padding(start = 4.dp),
        )
      }
      HorizontalDivider(color = ClawTheme.colors.border)
    }
    itemsIndexed(options, key = { _, option -> option.mode?.wireValue ?: "policy-default" }) { _, option ->
      val selected = option.mode == selectedMode
      val selectable = canSelectChatPermissionMode(option.mode, canSelectFull)
      Surface(
        onClick = { onSelect(option.mode) },
        enabled = enabled && selectable,
        modifier = Modifier.fillMaxWidth().heightIn(min = 68.dp).semantics { this.selected = selected },
        color = Color.Transparent,
      ) {
        Row(
          modifier = Modifier.padding(horizontal = 20.dp, vertical = 10.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
          ChatPermissionIcon(mode = option.mode, contentDescription = null, modifier = Modifier.size(18.dp))
          Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
              text = option.label,
              style = ClawTheme.type.body.copy(fontWeight = FontWeight.Medium),
            )
            Text(
              text = option.description,
              style = ClawTheme.type.caption.copy(fontWeight = FontWeight.Normal),
              color = ClawTheme.colors.textMuted,
            )
            if (!selectable) {
              Text(
                text = nativeString("You don’t have permission to turn on Full access."),
                style = ClawTheme.type.caption,
                color = ClawTheme.colors.warning,
              )
            }
          }
          when {
            !selectable -> Icon(Icons.Default.Lock, contentDescription = nativeString("Requires operator.admin"))
            selected -> Icon(Icons.Default.Check, contentDescription = nativeString("Selected"))
          }
        }
      }
    }
  }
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

internal fun chatThinkingChipStateDescription(
  fastMode: Boolean,
  thinkingLevel: String,
  thinkingOptions: List<ChatThinkingLevelOption>,
  languageTag: String? = null,
): String {
  val normalizedLevel = thinkingLevel.trim().ifEmpty { "off" }
  val selectedOption =
    thinkingOptions.firstOrNull { it.id.trim().equals(normalizedLevel, ignoreCase = true) }
      ?: ChatThinkingLevelOption(id = normalizedLevel, label = normalizedLevel)
  val selectedLabel = chatThinkingOptionLabel(selectedOption, languageTag)
  val fastModeState =
    if (fastMode) {
      nativeString("On")
    } else {
      nativeString("Off")
    }
  return nativeString(
    "\$selectedLabel, \$fastModeLabel: \$fastModeState",
    selectedLabel,
    nativeString("Fast mode"),
    fastModeState,
  )
}

@Composable
private fun ChatComposerModelPicker(
  label: String,
  enabled: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val description = nativeString("Model")
  Surface(
    onClick = onClick,
    enabled = enabled,
    modifier =
      modifier.heightIn(min = ClawTheme.spacing.touchTarget).semantics {
        contentDescription = description
        role = Role.Button
      },
    shape = RoundedCornerShape(ClawTheme.radii.pill),
    color = Color.Transparent,
    contentColor = if (enabled) ClawTheme.colors.textMuted else ClawTheme.colors.textSubtle,
  ) {
    BoxWithConstraints(contentAlignment = Alignment.Center) {
      val showChevron = maxWidth >= 72.dp
      Row(modifier = Modifier.padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
          text = label,
          style = ClawTheme.type.caption.copy(fontSize = ClawTheme.type.body.fontSize),
          // Android supports middle ellipsis only on one line; keep both ends of the model name visible.
          maxLines = 1,
          overflow = TextOverflow.MiddleEllipsis,
          modifier = Modifier.weight(1f, fill = false),
        )
        if (showChevron) Icon(Icons.Default.KeyboardArrowDown, contentDescription = null, modifier = Modifier.size(12.dp), tint = ClawTheme.colors.textSubtle)
      }
    }
  }
}

@Composable
private fun LiveTalkButton(
  active: Boolean,
  enabled: Boolean = true,
  starting: Boolean = false,
  onClick: () -> Unit,
) {
  val buttonDescription = if (active) nativeString("End Talk") else nativeString("Start Talk")
  ChatRoundButton(
    onClick = onClick,
    enabled = enabled,
    modifier = Modifier.semantics { contentDescription = buttonDescription },
    contentColor = if (active) ClawTheme.colors.accent else ClawTheme.colors.primaryText,
    background = if (active) Color.Transparent else ClawTheme.colors.primary,
  ) {
    if (starting) CircularProgressIndicator(modifier = Modifier.size(20.dp), strokeWidth = 2.dp) else LiveTalkWaveform(active = active, modifier = Modifier.size(20.dp))
  }
}

@Composable
private fun StopButton(onClick: () -> Unit) {
  ChatRoundButton(onClick, contentColor = ClawTheme.colors.danger, background = ClawTheme.colors.dangerSoft) {
    Icon(imageVector = Icons.Default.Stop, contentDescription = nativeString("Stop"), modifier = Modifier.size(20.dp))
  }
}

@Composable
private fun LiveTalkWaveform(
  active: Boolean,
  modifier: Modifier = Modifier,
) {
  val color = LocalContentColor.current
  val phase =
    if (active) {
      val value by rememberInfiniteTransition().animateFloat(
        initialValue = 0f,
        targetValue = (Math.PI * 2).toFloat(),
        animationSpec = infiniteRepeatable(animation = tween(durationMillis = 720, easing = LinearEasing), repeatMode = RepeatMode.Restart),
      )
      value
    } else {
      0f
    }

  Canvas(modifier = modifier) {
    val strokeWidth = 1.5.dp.toPx()
    repeat(5) { index ->
      val envelope = 1f - abs(index - 2) * 0.28f
      val pulse = if (active) 0.7f + 0.3f * ((sin(phase + index * 0.9f) + 1f) / 2f) else 1f
      val halfHeight = (size.height - strokeWidth * 2f) * envelope * pulse / 2f
      val x = size.width * (index + 0.5f) / 5f
      drawLine(
        color = color,
        start = Offset(x, center.y - halfHeight),
        end = Offset(x, center.y + halfHeight),
        strokeWidth = strokeWidth,
        cap = StrokeCap.Round,
      )
    }
  }
}

@Composable
private fun AttachmentStrip(
  attachments: List<PendingAttachment>,
  onRemoveAttachment: (String) -> Unit,
) {
  BoxWithConstraints(Modifier.fillMaxWidth()) {
    // Capture the composer width before horizontal scrolling makes the row unbounded.
    val chipMaxWidth = maxWidth
    Row(modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
      attachments.forEach { attachment ->
        if (attachment.mimeType.startsWith("image/")) {
          Column(modifier = Modifier.width(minOf(160.dp, chipMaxWidth)), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            ChatBase64Image(base64 = attachment.base64, mimeType = attachment.mimeType, source = Base64ImageSource.Composer)
            AttachmentChip(attachment = attachment, maxWidth = minOf(160.dp, chipMaxWidth), onRemove = { onRemoveAttachment(attachment.id) })
          }
        } else {
          AttachmentChip(attachment = attachment, maxWidth = chipMaxWidth, onRemove = { onRemoveAttachment(attachment.id) })
        }
      }
    }
  }
}

@Composable
private fun AttachmentChip(
  attachment: PendingAttachment,
  maxWidth: Dp,
  onRemove: () -> Unit,
) {
  val videoThumbnail =
    remember(attachment.videoThumbnailBase64) {
      attachment.videoThumbnailBase64?.let(::decodeBase64Bitmap)
    }
  Surface(
    modifier = Modifier.widthIn(max = maxWidth),
    shape = RoundedCornerShape(ClawTheme.radii.pill),
    color = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Row(
      modifier = Modifier.padding(start = 9.dp, top = 5.dp, end = 5.dp, bottom = 5.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
      if (attachment.mimeType.startsWith("audio/")) {
        Icon(imageVector = Icons.Default.Mic, contentDescription = null, modifier = Modifier.size(14.dp), tint = ClawTheme.colors.textMuted)
      } else if (attachment.mimeType.startsWith("video/")) {
        if (videoThumbnail != null) {
          Image(
            bitmap = videoThumbnail.asImageBitmap(),
            contentDescription = null,
            contentScale = ContentScale.Crop,
            modifier = Modifier.size(28.dp).clip(RoundedCornerShape(5.dp)),
          )
        } else {
          Icon(imageVector = Icons.Default.Videocam, contentDescription = null, modifier = Modifier.size(14.dp), tint = ClawTheme.colors.textMuted)
        }
      }
      Text(
        text =
          attachment.durationMs?.let { duration -> nativeString("Voice note · \${formatVoiceNoteDuration(duration)}", formatVoiceNoteDuration(duration)) }
            ?: attachment.fileName,
        modifier = Modifier.weight(1f, fill = false),
        style = ClawTheme.type.caption,
        color = ClawTheme.colors.textMuted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      ChatRoundButton(onRemove, contentColor = ClawTheme.colors.text, background = ClawTheme.colors.canvas) {
        Icon(imageVector = Icons.Default.Close, contentDescription = nativeString("Remove attachment"), modifier = Modifier.size(13.dp))
      }
    }
  }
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

@Composable
private fun SendButton(
  enabled: Boolean,
  onClick: () -> Unit,
) {
  ChatRoundButton(
    onClick,
    enabled = enabled,
    contentColor = if (enabled) ClawTheme.colors.primaryText else ClawTheme.colors.textSubtle,
    background = if (enabled) ClawTheme.colors.primary else ClawTheme.colors.surfacePressed,
  ) {
    Icon(imageVector = Icons.Default.ArrowUpward, contentDescription = nativeString("Send"), modifier = Modifier.size(20.dp))
  }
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

internal fun chatThinkingSupported(
  selection: ChatThinkingLevelSelection,
  fallbackSupported: Boolean,
): Boolean =
  if (selection.isGatewayProvided) {
    selection.options.any { it.id.trim().lowercase(Locale.US) != "off" }
  } else {
    fallbackSupported
  }

internal fun chatFastModeControlEnabled(
  supported: Boolean,
  writeAuthorized: Boolean,
  connected: Boolean,
  gatewayAvailable: Boolean,
  loading: Boolean,
  sending: Boolean,
  activeRun: Boolean,
  streaming: Boolean,
  settingsMutationPending: Boolean,
): Boolean =
  supported &&
    writeAuthorized &&
    connected &&
    gatewayAvailable &&
    !loading &&
    !sending &&
    !activeRun &&
    !streaming &&
    !settingsMutationPending

internal fun chatThinkingOptionLabel(
  option: ChatThinkingLevelOption,
  languageTag: String? = null,
): String {
  val id = option.id.trim()
  val rawLabel = option.label.trim().ifEmpty { id }
  val localizedLabel =
    if (rawLabel.equals(id, ignoreCase = true)) {
      when (id.lowercase(Locale.US)) {
        "off" -> nativeString("Off")
        "minimal" -> nativeString("Minimal")
        "low" -> nativeString("Low")
        "medium" -> nativeString("Medium")
        "high" -> nativeString("High")
        "xhigh" -> nativeString("Xhigh")
        "adaptive" -> nativeString("Adaptive")
        "max" -> nativeString("Max")
        else -> rawLabel
      }
    } else {
      rawLabel
    }
  return localizedUppercase(localizedLabel.take(1), languageTag) + localizedLabel.drop(1)
}

/** Previous/next controls for one message's image window; shown only past a single window. */
@Composable
internal fun ChatImagePageControls(
  imageCount: Int,
  currentPage: Int,
  lastPage: Int,
  onPageChange: (Int) -> Unit,
) {
  if (imageCount <= CHAT_MESSAGE_IMAGE_WINDOW) return
  val imageNavigation = rememberChatReaderAction()
  FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
    TextButton(onClick = {
      imageNavigation.pause()
      onPageChange(currentPage - 1)
    }, enabled = currentPage > 0) { Text(nativeString("Previous images")) }
    TextButton(onClick = {
      imageNavigation.pause()
      onPageChange(currentPage + 1)
    }, enabled = currentPage < lastPage) { Text(nativeString("Next images")) }
    Text(
      nativeString("Images \$first–\$last of \$count", currentPage * CHAT_MESSAGE_IMAGE_WINDOW + 1, minOf((currentPage + 1) * CHAT_MESSAGE_IMAGE_WINDOW, imageCount), imageCount),
      style = ClawTheme.type.caption,
      color = ClawTheme.colors.textMuted,
    )
  }
}
