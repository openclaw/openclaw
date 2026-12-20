package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatFastMode
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.VoiceNoteRecorderState
import ai.openclaw.app.chat.questionsForSession
import ai.openclaw.app.chat.resolveChatComposerOwner
import ai.openclaw.app.chat.runCatchingCancellable
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.operatorScopesAllowAdmin
import ai.openclaw.app.operatorScopesAllowRead
import ai.openclaw.app.operatorScopesAllowWrite
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.selectedChatModelSendBlockingReason
import ai.openclaw.app.ui.AppModalBottomSheet
import ai.openclaw.app.ui.ExecApprovalCard
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.LocalSaveableStateRegistry
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import java.util.UUID

internal fun sideChatVisibleMessages(
  messages: List<ChatMessage>,
  showContext: Boolean,
): List<ChatMessage> = if (showContext) messages else messages.filterNot { it.displayPosition?.inherited == true }

internal class SideChatDraft(
  initialQuestion: String,
) {
  var commandId: String? = null
    private set
  var text by mutableStateOf(initialQuestion)
    private set
  var initialPending by mutableStateOf(text.isNotBlank())
    private set
  var sending by mutableStateOf(false)
    private set
  var refused by mutableStateOf(false)
    private set

  fun edit(value: String) {
    initialPending = false
    if (text != value) commandId = null
    text = value
    refused = false
  }

  fun beginSend(): String? {
    if (sending || text.isBlank()) return null
    initialPending = false
    sending = true
    if (commandId == null) commandId = UUID.randomUUID().toString()
    refused = false
    return text
  }

  fun complete(
    sent: String,
    accepted: Boolean,
  ) {
    sending = false
    if (accepted && text == sent) edit("")
    refused = !accepted
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatSideChatSheet(
  viewModel: MainViewModel,
  child: ChatController,
  draft: SideChatDraft,
  onDismiss: () -> Unit,
) {
  key(child) {
    AppModalBottomSheet(
      onDismissRequest = onDismiss,
      sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
      containerColor = ClawTheme.colors.surface,
      contentColor = ClawTheme.colors.text,
    ) {
      CompositionLocalProvider(LocalSaveableStateRegistry provides null) {
        SideChatContent(viewModel, child, draft, onDismiss)
      }
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SideChatContent(
  viewModel: MainViewModel,
  child: ChatController,
  draft: SideChatDraft,
  onDismiss: () -> Unit,
) {
  val sessionKey by child.sessionKey.collectAsState()
  val agentId by child.sessionOwnerAgentId.collectAsState()
  val generation by child.selectionGeneration.collectAsState()
  val gatewayId by viewModel.activeGatewayStableId.collectAsState()
  val revision by viewModel.gatewayCatalogRevision.collectAsState()
  val mainKey by viewModel.mainSessionKey.collectAsState()
  val defaultAgent by viewModel.gatewayDefaultAgentId.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val handoff by viewModel.gatewayConnectionHandoff.collectAsState()
  val scopes by viewModel.operatorScopes.collectAsState()
  val owner = resolveChatComposerOwner(gatewayId, agentId ?: defaultAgent, sessionKey = sessionKey, mainSessionKey = mainKey)
  val healthy by child.healthOk.collectAsState()
  val loading by child.historyLoading.collectAsState()
  val sessions by child.sessions.collectAsState()
  val session = sessions.firstOrNull { it.key == sessionKey }
  val messages by child.messages.collectAsState()
  val anchor by child.transcriptAnchor.collectAsState()
  val paging by child.historyPaging.collectAsState()
  val sideAnswers by child.sideAnswers.collectAsState()
  val active by child.selectedActiveRunPresentation.collectAsState()
  val tools by child.toolActivities.collectAsState()
  val streaming by child.streamingAssistant.collectAsState()
  val questions by child.questions.collectAsState()
  val progress by child.progressCard.collectAsState()
  val outbox by child.outboxItems.collectAsState()
  val error by child.errorText.collectAsState()
  val inbox by viewModel.execApprovalInbox.collectAsState()
  val catalog by child.modelCatalog.collectAsState()
  val modelRef by child.selectedModelRef.collectAsState()
  val defaultRef by child.defaultModelRef.collectAsState()
  val level by child.thinkingLevel.collectAsState()
  val selection by child.thinkingLevelSelection.collectAsState()
  val model = catalog.firstOrNull { it.providerQualifiedRef() == modelRef }
  val modelLabel = model?.name?.takeIf(String::isNotBlank) ?: modelRef?.substringAfterLast('/') ?: nativeString("Model")
  val blocked = selectedChatModelSendBlockingReason(healthy, modelRef, catalog)
  val thinkingSupported = chatThinkingSupported(selection, thinkingSupportedForSelection(modelRef, catalog))
  val connected = connection.isConnected && !handoff.pending
  val writable = connected && operatorScopesAllowWrite(scopes) && child.isCurrentComposerOwner(owner)
  val scope = rememberCoroutineScope()
  var showContext by remember { mutableStateOf(false) }
  var details by remember { mutableStateOf(false) }
  var pickModel by remember { mutableStateOf(false) }
  var pickEffort by remember { mutableStateOf(false) }
  val visible = remember(messages, showContext) { sideChatVisibleMessages(messages, showContext) }
  val hasContext = remember(messages) { messages.any { it.displayPosition?.inherited == true } }

  fun current() =
    !viewModel.gatewayConnectionHandoff.value.pending && viewModel.gatewayConnectionDisplay.value.isConnected &&
      viewModel.activeGatewayStableId.value == owner.gatewayStableId && child.selectionGeneration.value == generation &&
      child.isCurrentComposerOwner(owner)

  fun canWrite() = current() && operatorScopesAllowWrite(viewModel.operatorScopes.value)

  fun send() {
    if (!canWrite() || !child.healthOk.value) return
    val text = draft.beginSend() ?: return
    val commandId = checkNotNull(draft.commandId)
    scope.launch {
      var accepted = false
      try {
        accepted =
          runCatchingCancellable {
            child.sendMessageAwaitAcceptance(
              message = text,
              thinkingLevel = child.thinkingLevel.value,
              attachments = emptyList(),
              expectedOwner = owner,
              idempotencyKey = commandId,
              canAdmit = { canWrite() && child.healthOk.value },
            )
          }.getOrDefault(false)
      } finally {
        draft.complete(text, accepted)
      }
    }
  }

  LaunchedEffect(writable, healthy, loading, blocked) {
    if (draft.initialPending && writable && healthy && !loading && blocked == null) send()
  }

  val status: @Composable () -> Unit = {
    val notice =
      when {
        !connected -> nativeString("Gateway disconnected.")
        !operatorScopesAllowWrite(scopes) -> nativeString("Read only")
        !error.isNullOrBlank() -> userFacingChatError(error.orEmpty(), true)
        draft.refused -> nativeString("Could not send message. Try again.")
        else -> null
      }
    if (notice != null) {
      Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(notice, modifier = Modifier.weight(1f), style = ClawTheme.type.caption, color = ClawTheme.colors.warning)
        if (connected && operatorScopesAllowRead(scopes)) {
          TextButton(onClick = { if (current()) child.refresh() }) { Text(nativeString("Refresh")) }
        }
      }
    }
    if (connected && (operatorScopesAllowAdmin(scopes) || "operator.approvals" in scopes)) {
      inbox.approvals.filter { it.sessionKey == sessionKey }.forEach { approval ->
        key(approval.id) {
          ExecApprovalCard(approval) { id, decision ->
            val now = viewModel.operatorScopes.value
            if (current() && (operatorScopesAllowAdmin(now) || "operator.approvals" in now) &&
              viewModel.execApprovalInbox.value.approvals
                .any { it == approval && it.id == id }
            ) {
              viewModel.resolveExecApproval(id, decision)
            }
          }
        }
      }
    }
  }

  ChatMessageList(
    sessionKey = sessionKey,
    mainSessionKey = mainKey,
    fullMessageOwner = owner,
    selectionGeneration = generation,
    gatewayCatalogRevision = revision,
    prepareFullMessageRead = { child.prepareFullMessageRead(owner, generation, revision, it) },
    session = session,
    messages = visible,
    sideAnswers = sideAnswers,
    messageReactions = emptyMap(),
    reactionViewerId = null,
    onReact = null,
    transcriptAnchor = anchor,
    historyLoading = loading,
    historyPaging = paging,
    onLoadHistoryPage = { if (current() && operatorScopesAllowRead(viewModel.operatorScopes.value)) child.loadHistoryPage(it) },
    localSendAdmission = null,
    activeRunCount = active.count,
    activeRunId = active.runId,
    activeRunClockKey = active.clockKey,
    activeRunOutputTokens = active.outputTokens,
    pendingToolCalls = tools,
    questions = questionsForSession(questions.filter { it.record.sessionKey == sessionKey }, sessionKey, mainKey, owner.agentId),
    streamingAssistant = streaming,
    healthOk = healthy,
    gatewayOffline = !connected,
    outboxItems = outboxItemsForSession(outbox, sessionKey, mainKey, owner.agentId, messages),
    recoveryOutboxItems = emptyList(),
    onRetryOutbox = { if (canWrite()) child.retryOutboxCommand(it) },
    onDeleteOutbox = { if (canWrite()) child.deleteOutboxCommand(it) },
    onResolveQuestion = { prompt, answers -> if (canWrite()) child.resolveQuestion(prompt, answers) },
    onQuestionDraftChanged = child::updateQuestionDraft,
    onSkipQuestion = { if (canWrite()) child.skipQuestion(it) },
    onStarterPrompt = draft::edit,
    onReplyMessage = { draft.edit(listOf(it, draft.text).filter(String::isNotBlank).joinToString("\n\n")) },
    sessionActionsEnabled = false,
    onRewindMessage = {},
    onForkMessage = {},
    speechState = null,
    onToggleListen = null,
    inlineMediaPlaybackBlocked = false,
    resolveInlineWidgetResource = viewModel::resolveInlineWidgetResource,
    sourcePreviewConfig = null,
    loadSourceFavicon = viewModel::loadChatSourceFavicon,
    loadImageArtifact = child::loadImageArtifact,
    loadMediaArtifact = child::loadMediaArtifact,
    loadOutboxImagePreview = child::loadOutboxImagePreview,
    modifier = Modifier.fillMaxSize().imePadding(),
    tabletopPanes = null,
    features = emptyList(),
    conversationStatus = status,
    browser = {},
    header = { _, _, _ ->
      Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(nativeString("Side chat"), style = ClawTheme.type.title, modifier = Modifier.weight(1f))
        if (hasContext) {
          TextButton(onClick = { showContext = !showContext }) {
            Text(if (showContext) nativeString("Hide context") else nativeString("Show context"))
          }
        }
        IconButton(onClick = onDismiss) { Icon(Icons.Default.Close, contentDescription = nativeString("Close")) }
      }
    },
  ) { _, compact, _ ->
    ChatComposer(
      onInputPositioned = {},
      agentName = null,
      ownerReady = writable && healthy,
      compactHeight = compact,
      detailsExpanded = details,
      onDetailsExpandedChange = { details = it },
      conversationHeader = {},
      composerNotices = status,
      progressCard = progress,
      value = draft.text,
      onValueChange = draft::edit,
      attachments = emptyList(),
      thinkingLevel = level,
      thinkingOptions = selection.options,
      thinkingSupported = thinkingSupported,
      thinkingLevelEnabled = writable,
      fastMode = (session?.effectiveFastMode ?: session?.fastMode ?: model?.effectiveFastMode ?: ChatFastMode.Off).isEnabled,
      fastModeEnabled = false,
      selectedModelLabel = modelLabel,
      modelPickerEnabled = writable && session?.modelSelectionLocked != true,
      healthOk = healthy,
      gatewayOffline = false,
      offlineStatus = "",
      activeRunCount = active.count,
      shareStaging = false,
      sendInFlight = draft.sending,
      shareImportNotice = null,
      modelUnavailableMessage = chatModelUnavailableText(blocked),
      onDismissShareImportNotice = {},
      commands = emptyList(),
      onOpenEffortPicker = { pickEffort = true },
      onOpenModelPicker = { pickModel = true },
      onOpenAttachments = null,
      onRemoveAttachment = {},
      voiceNoteState = VoiceNoteRecorderState.Idle,
      voiceNoteElapsedMs = 0L,
      voiceNoteLevel = 0f,
      recordVoiceNoteEnabled = false,
      onStartVoiceNote = {},
      onCancelVoiceNote = {},
      onFinishVoiceNote = {},
      dictationState = ChatDictationState.Idle,
      dictationPartialTranscript = "",
      dictationEnabled = false,
      onToggleDictation = {},
      talkActive = false,
      onToggleTalk = null,
      onFixConnection = {},
      onOpenProvidersModels = { pickModel = true },
      onCopyDiagnostics = {},
      onAbort = { if (canWrite()) child.abort() },
      onSend = ::send,
    )
  }

  if (pickModel || pickEffort) {
    AppModalBottomSheet(
      onDismissRequest = {
        pickModel = false
        pickEffort = false
      },
      sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
      containerColor = ClawTheme.colors.surface,
      contentColor = ClawTheme.colors.text,
    ) {
      if (pickModel) {
        var favorites by remember { mutableStateOf(emptySet<String>()) }
        ChatModelPickerContent(
          models = chatModelPickerChoices(catalog, emptyList(), emptyList()).filter { chatModelPickerAction(it) == ChatModelPickerAction.Select },
          favorites = favorites,
          selectedModelLabel = modelLabel,
          selectedModelRef = modelRef,
          defaultModelRef = defaultRef,
          modelSelectionLocked = session?.modelSelectionLocked == true,
          admit = ::canWrite,
          onSelect = { ref ->
            val choice = child.modelCatalog.value.firstOrNull { it.providerQualifiedRef() == ref }
            if (canWrite() && child.sessions.value.none { it.key == sessionKey && it.modelSelectionLocked == true } &&
              (ref == null || choice?.let(::chatModelPickerAction) == ChatModelPickerAction.Select)
            ) {
              pickModel = false
              child.setSessionModel(sessionKey, ref)
            }
          },
          onOpenProviders = {},
          onToggleFavorite = { favorites = if (it in favorites) favorites - it else favorites + it },
        )
      } else {
        ChatEffortSliderControl(
          options = selection.options,
          selectedId = level,
          enabled = writable && thinkingSupported,
          onSelect = { value ->
            if (canWrite() && child.selectedModelRef.value == modelRef && child.thinkingLevelSelection.value == selection && selection.options.any { it.id == value }) {
              child.setThinkingLevel(value)
              pickEffort = false
            }
          },
        )
      }
    }
  }
}
