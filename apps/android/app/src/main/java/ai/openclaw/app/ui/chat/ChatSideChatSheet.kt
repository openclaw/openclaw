package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatFastMode
import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatOutboxItem
import ai.openclaw.app.chat.ChatOutboxStatus
import ai.openclaw.app.chat.SideChat
import ai.openclaw.app.chat.VoiceNoteRecorderState
import ai.openclaw.app.chat.chatOutboxQueueFailureText
import ai.openclaw.app.chat.questionsForSession
import ai.openclaw.app.currentAppLanguage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.operatorScopesAllowWrite
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.selectedChatModelSendBlockingReason
import ai.openclaw.app.ui.AppModalBottomSheet
import ai.openclaw.app.ui.design.ClawSheetHandle
import ai.openclaw.app.ui.design.ClawSheetHeader
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.findCommandApproval
import ai.openclaw.app.ui.foldAwareSheet
import ai.openclaw.app.ui.rememberWindowDisplayFeatureState
import ai.openclaw.app.ui.settingsGatewayName
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.SnackbarHostState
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.launch

/** The open chat stays behind this sheet with its draft; everything here belongs to [sideChat]. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatSideChatSheet(
  viewModel: MainViewModel,
  sideChat: SideChat,
  talkActive: Boolean,
  talkStarting: Boolean,
  onToggleTalk: () -> Unit,
  onSignIn: (String) -> Unit,
  onDismiss: () -> Unit,
) {
  key(sideChat) {
    AppModalBottomSheet(
      onDismissRequest = onDismiss,
      sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
      containerColor = ClawTheme.colors.surfaceRaised,
      contentColor = ClawTheme.colors.text,
      shape = RoundedCornerShape(topStart = ClawTheme.radii.sheet, topEnd = ClawTheme.radii.sheet),
      dragHandle = { ClawSheetHandle() },
    ) {
      SideChatConversation(viewModel, sideChat, talkActive, talkStarting, onToggleTalk, onSignIn, onDismiss)
    }
  }
}

@Composable
private fun SideChatConversation(
  viewModel: MainViewModel,
  sideChat: SideChat,
  talkActive: Boolean,
  talkStarting: Boolean,
  onToggleTalk: () -> Unit,
  onSignIn: (String) -> Unit,
  onDismiss: () -> Unit,
) {
  val chat = sideChat.controller
  val owner = sideChat.owner
  val sessionKey = owner.sessionKey
  val scope = rememberCoroutineScope()
  val composer = viewModel.chatComposerState
  val drafts = composer.textDrafts

  val generation by chat.selectionGeneration.collectAsState()
  val revision by viewModel.gatewayCatalogRevision.collectAsState()
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val scopes by viewModel.operatorScopes.collectAsState()
  val healthOk by chat.healthOk.collectAsState()
  val photoHealthState by chat.photoHealthState.collectAsState()
  val historyLoading by chat.historyLoading.collectAsState()
  val historyAccess by chat.historyAccess.collectAsState()
  val historyPaging by chat.historyPaging.collectAsState()
  val sessions by chat.sessions.collectAsState()
  val history by chat.messages.collectAsState()
  val sideAnswers by chat.sideAnswers.collectAsState()
  val activeRun by chat.selectedActiveRunPresentation.collectAsState()
  val toolCalls by chat.toolActivities.collectAsState()
  val streaming by chat.streamingAssistant.collectAsState()
  val refreshingReplies by chat.refreshingReplies.collectAsState()
  val questions by chat.questions.collectAsState()
  val outbox by chat.outboxItems.collectAsState()
  val error by chat.errorText.collectAsState()
  val approvals by viewModel.execApprovalInbox.collectAsState()
  val sendStates by composer.sendStates.collectAsState()
  val attachments by composer.attachments.collectAsState()
  val attachmentNotices by composer.attachmentNotices.collectAsState()
  val thinkingLevel by chat.thinkingLevel.collectAsState()
  val thinking by chat.thinkingLevelSelection.collectAsState()
  val catalog by chat.modelCatalog.collectAsState()
  val modelRef by chat.selectedModelRef.collectAsState()
  val mediaBasePath by viewModel.gatewayMediaBasePath.collectAsState()
  val display by viewModel.chatDisplayOptions.collectAsState()
  val embedScriptsAllowed by viewModel.gatewayAllowsEmbedScripts.collectAsState()
  val replies by composer.replies.targets.collectAsState()
  val admittingMessageId by chat.admittingMessageId.collectAsState()
  val stoppableUploadIds by chat.stoppableUploadIds.collectAsState()

  val session = sessions.firstOrNull { it.key == sessionKey }
  val model = catalog.firstOrNull { it.providerQualifiedRef() == modelRef }
  val thinkingSupported = chatThinkingSupported(thinking, thinkingSupportedForSelection(modelRef, catalog))
  val fastMode = (session?.effectiveFastMode ?: session?.fastMode ?: model?.effectiveFastMode ?: ChatFastMode.Off).isEnabled
  val connected = connection.isConnected
  val writable = connected && operatorScopesAllowWrite(scopes)
  val agentName = viewModel.chatComposerAgentName(owner)
  val title = nativeString("Side Chat")
  val approval = approvals.approvals.firstOrNull { it.sessionKey == sessionKey }
  val approvalRecords = approvals.records.filter { it.request.sessionKey == sessionKey }
  var reviewedApproval by remember { mutableStateOf<String?>(null) }
  var automaticReview by remember { mutableStateOf<ChatCommandReceipt.Automatic?>(null) }
  var openDelivery by remember { mutableStateOf<ChatOutboxItem?>(null) }
  var originalRequest by remember { mutableStateOf<ChatOriginalRequest?>(null) }
  val sending = owner in sendStates
  val admissions = sendStates[owner]?.pendingAdmissionIds.orEmpty()
  LaunchedEffect(admissions) { admissions.forEach { viewModel.acknowledgeChatComposerSendAdmission(owner, it) } }

  // The copied conversation is already behind the sheet; show only what was said here.
  val messages = remember(history) { history.filterNot { it.displayPosition?.inherited == true } }
  val sideOutbox = outboxItemsForSession(outbox, sessionKey, mainSessionKey, owner.agentId, history)
  val sendingIds = remember(outbox) { chatSendingMessageIds(outbox) }
  val steering = chatSteeringMessages(sideOutbox, messages)
  val dictation = rememberChatDictationController(viewModel)
  val dictationState by dictation.state.collectAsState()
  val dictationPartial by dictation.partialTranscript.collectAsState()
  val dictationLevel by dictation.inputLevel.collectAsState()
  var sendAfterDictation by remember { mutableStateOf(false) }
  var detailsExpanded by remember { mutableStateOf(false) }
  var focus by remember { mutableStateOf<ComposerFocus?>(null) }
  var tooLong by remember { mutableStateOf(false) }
  val snackbar = remember { SnackbarHostState() }
  val pickers = rememberSideChatPickers(viewModel, sideChat)
  val origins = rememberChatOriginNavigation(viewModel, owner, chatTitle = null, origins = emptyList(), backEnabled = false, onOpenAutomation = null)

  fun send() {
    val result = viewModel.beginChatComposerSend(owner, chat.thinkingLevel.value, viewModel.chatFollowUpMode.value)
    tooLong = result == ChatComposerSendStartResult.MessageTooLong || result == ChatComposerSendStartResult.CheckpointFull
  }

  ChatMessageList(
    wrapsContent = true,
    sessionKey = sessionKey,
    mainSessionKey = mainSessionKey,
    fullMessageOwner = owner,
    agentName = agentName ?: nativeString("OpenClaw"),
    selectionGeneration = generation,
    gatewayCatalogRevision = revision,
    prepareFullMessageRead = { chat.prepareFullMessageRead(owner, generation, revision, it) },
    session = session,
    messages = remember(messages, steering) { withoutSteeringCopies(messages, steering) },
    display = display,
    sideAnswers = sideAnswers,
    messageReactions = emptyMap(),
    reactionViewerId = null,
    peers = emptyMap(),
    origins = origins,
    subagents = emptyList(),
    onOpenSubagent = {},
    findQuery = null,
    onFindClose = {},
    onReact = null,
    historyLoading = historyLoading,
    historyAccess = historyAccess,
    historyPaging = if (messages.size == history.size) historyPaging else ChatHistoryPaging(),
    onRefresh = chat::refresh,
    onLoadHistoryPage = chat::loadHistoryPage,
    onReviewChanges = null,
    localSendAdmission = admissions.lastOrNull(),
    activeRunCount = activeRun.count,
    waitingForApproval = approval != null,
    replyPhase = chatReplyPhase(activeRun, sendingIds),
    messageDelivery = { message ->
      val id = message.idempotencyKey?.removeSuffix(":user")?.takeIf { it in sendingIds }
      val photos = message.content.count { it.type == "image" }
      when {
        id == null -> null
        photos == 0 -> ChatMessageDelivery { ChatSendingLabel() }
        else -> ChatMessageDelivery(mediaPending = true) { ChatUploadProgress(photos, onStop = if (id in stoppableUploadIds) ({ chat.stopUpload(id) }) else null) }
      }
    },
    activeRunId = activeRun.runId,
    activeRunThinking = activeRun.thinking,
    pendingToolCalls = toolCalls.forOwner(owner),
    questions = questionsForSession(questions, sessionKey, mainSessionKey, owner.agentId),
    onReviewConflict = {},
    approvals = approvalRecords,
    onReviewCommand = { receipt ->
      when (receipt) {
        is ChatCommandReceipt.Approval -> reviewedApproval = receipt.record.request.id
        is ChatCommandReceipt.Automatic -> automaticReview = receipt
      }
    },
    streamingAssistant = streaming,
    refreshingReplies = refreshingReplies,
    healthOk = healthOk,
    photoHealthState = photoHealthState,
    gatewayOffline = !connected,
    showRecovery = false,
    outboxItems = sideOutbox.filterNot { it.status == ChatOutboxStatus.Queued },
    recoveryOutboxItems = emptyList(),
    onRetryOutbox = chat::retryOutboxCommand,
    onDeleteOutbox = chat::deleteOutboxCommand,
    onOpenDelivery = { openDelivery = it },
    onResolveQuestion = chat::resolveQuestion,
    onQuestionDraftChanged = chat::updateQuestionDraft,
    onSkipQuestion = chat::skipQuestion,
    onOpenDesktop = {},
    onReplyMessage = { target -> if (viewModel.setChatReply(target, owner)) focus = ComposerFocus.End },
    originalRequest = originalRequest,
    onQuoteText = { drafts[owner] = listOf(drafts[owner], it).filter(String::isNotBlank).joinToString("\n\n") },
    sessionActionsEnabled = false,
    onRewindMessage = {},
    onForkMessage = {},
    speechState = null,
    onToggleListen = viewModel::toggleChatMessageSpeech,
    inlineMediaPlaybackBlocked = talkActive,
    resolveInlineWidgetResource = viewModel::resolveInlineWidgetResource,
    inboundMediaBasePath = mediaBasePath,
    embedScriptsAllowed = embedScriptsAllowed,
    attachmentExport = rememberChatAttachmentExportUi(viewModel.chatAttachmentExporter, online = healthOk, reconnect = viewModel::refreshGatewayConnection),
    loadImageArtifact = chat::loadImageArtifact,
    loadMediaArtifact = chat::loadMediaArtifact,
    loadOutboxImagePreview = chat::loadOutboxImagePreview,
    modifier = Modifier.fillMaxWidth().imePadding(),
    tabletopPanes = null,
    features = emptyList(),
    conversationStatus = {},
    browserTabs = emptyMap(),
    onOpenBrowserTab = {},
    turnAutomations = emptyMap(),
    automationReceipts = {},
    detailsExpanded = detailsExpanded,
    header = { _, _, _ -> ClawSheetHeader(title, onDismiss) },
  ) { _, _, _ ->
    ChatComposer(
      owner = owner,
      containerColor = ClawTheme.colors.surfacePressed,
      gutter = 16.dp,
      onInputPositioned = {},
      agentName = agentName,
      ownerReady = connected && healthOk,
      compactHeight = false,
      detailsExpanded = detailsExpanded,
      onDetailsExpandedChange = { detailsExpanded = it },
      conversationHeader = {},
      composerNotices = {
        ChatQueuedMessages(
          messages = chatWaitingMessages(sideOutbox, admittingMessageId),
          steering = steering,
          chatTitle = title,
          loadImagePreview = chat::loadOutboxImagePreview,
          onEdit = chat::editQueuedMessage,
          onDiscard = chat::discardQueuedMessage,
        )
        approval?.let {
          key(it.id) {
            ChatApprovalCard(
              approval = it,
              agentName = agentName,
              gatewayName = settingsGatewayName(viewModel),
              onReview = { reviewedApproval = it.id },
              onResolve = { decision -> viewModel.resolveExecApproval(it.id, decision) },
            )
          }
        }
        val notice = error?.takeIf(String::isNotBlank)?.let { userFacingChatError(it, connected) } ?: nativeString("Gateway disconnected.").takeIf { !connected }
        notice?.let {
          ChatNotice(title = nativeString("Chat needs attention"), body = it) {
            if (connected) TextButton(onClick = chat::refresh) { Text(nativeString("Refresh")) }
          }
        }
        replies[owner]?.let { target ->
          ChatReplyPill(
            target = target,
            onOpenOriginal = target.entryId?.let { id -> { originalRequest = ChatOriginalRequest(id) } },
            onCancel = { viewModel.setChatReply(null, owner) },
          )
        }
      },
      workspaceBlocksSend = false,
      activityPills = {},
      snackbar = snackbar,
      focusRequest = focus,
      onFocusHandled = { focus = null },
      onFocusEnd = { focus = ComposerFocus.End },
      editorFocus = remember { mutableStateOf(false) },
      readValue = { drafts[owner] },
      onValueChange = {
        tooLong = false
        drafts[owner] = it
      },
      attachments = attachments[owner].orEmpty(),
      model =
        (model?.name?.takeIf(String::isNotBlank) ?: modelRef?.substringAfterLast('/'))?.let { name ->
          ChatComposerModel(
            name = name,
            provider = model?.provider ?: modelRef?.substringBefore('/', "")?.ifEmpty { null },
            effort = if (thinkingSupported) chatSelectedEffortLabel(thinkingLevel, thinking.options, currentAppLanguage().languageTag) else null,
            fast = fastMode,
          )
        },
      modelPickerEnabled = writable && session?.modelSelectionLocked != true,
      permissionLabel = if (session?.permissionModePending == true) nativeString("Applying permissions…") else chatPermissionModeLabel(session?.permissionMode),
      permissionsEnabled = writable,
      offlineNotice = ChatOfflineNoticeKind.None,
      gatewayName = settingsGatewayName(viewModel),
      offlineStatus = "",
      activeRunCount = activeRun.count,
      stopping = activeRun.stopping,
      shareStaging = composer.isImporting(owner),
      sendInFlight = sending,
      shareImportNotice = attachmentNotices[owner]?.let(::attachmentOmissionGuidance) ?: chatOutboxQueueFailureText().takeIf { tooLong },
      modelUnavailableMessage = chatModelUnavailableText(selectedChatModelSendBlockingReason(healthOk, modelRef, catalog)),
      onDismissShareImportNotice = {
        tooLong = false
        composer.clearAttachmentOmission(owner)
      },
      commands = emptyList(),
      people = emptyList(),
      onMention = {},
      onOpenModelPicker = { pickers.models.open(owner, sessionKey) },
      onOpenPermissions = { pickers.access.open(owner, sessionKey) },
      onOpenAttachments = { pickers.attachments.open(owner, sessionKey) },
      onRemoveAttachment = { composer.removeAttachments(owner, setOf(it)) },
      onRetryAttachment = { viewModel.retryChatComposerAttachment(it) },
      shareNotices = {},
      shareDestination = null,
      voiceNoteState = VoiceNoteRecorderState.Idle,
      voiceNoteElapsedMs = 0L,
      voiceNoteLevel = 0f,
      recordVoiceNoteEnabled = false,
      onStartVoiceNote = {},
      onCancelVoiceNote = {},
      onSendVoiceNote = {},
      dictationState = dictationState,
      dictationPartialTranscript = dictationPartial,
      dictationLevel = dictationLevel,
      dictationSending = sendAfterDictation,
      dictationEnabled = !talkActive && activeRun.count == 0 && !sending,
      onToggleDictation = {
        if (dictationState.isActive) {
          dictation.finish()
        } else {
          scope.launch {
            dictation.start()?.let { drafts[owner] = appendChatDictationTranscript(drafts[owner], it) }
            val sendNow = sendAfterDictation && dictation.state.value !is ChatDictationState.Failure
            sendAfterDictation = false
            if (sendNow) send()
          }
        }
      },
      onCancelDictation = {
        sendAfterDictation = false
        dictation.cancel()
      },
      onSendDictation = {
        sendAfterDictation = true
        if (dictationState != ChatDictationState.Transcribing) dictation.finish()
      },
      talkActive = talkActive,
      onToggleTalk = onToggleTalk,
      talkStarting = talkStarting,
      onFixConnection = {},
      onRetryConnection = viewModel::refreshGatewayConnection,
      onAbort = chat::abort,
      onSend = { send() },
      onOpenSendOptions = null,
    )
  }
  findCommandApproval(reviewedApproval, approvals.approvals, approvals.records)?.let { reviewed ->
    ChatCommandReviewSheet(
      approval = reviewed,
      agentName = agentName,
      gatewayName = settingsGatewayName(viewModel),
      chatTitle = title,
      onResolve = { viewModel.resolveExecApproval(reviewed.request.id, it) },
      onDismiss = { reviewedApproval = null },
    )
  }
  automaticReview?.let { ChatAutomaticReviewSheet(it, agentName, title) { automaticReview = null } }
  openDelivery?.let { item ->
    ChatDeliverySheet(
      item = item,
      onCheck = { chat.checkDelivery(item.id) },
      onRetry = { chat.retryOutboxCommand(item.id) },
      onDiscard = { chat.deleteOutboxCommand(item.id) },
      onDismiss = { openDelivery = null },
    )
  }
  SideChatPickerSheets(viewModel, sideChat, pickers, onSignIn) { focus = ComposerFocus.End }
}

/** These open from the sheet's own window, so the open chat's pickers cannot serve it. */
private class SideChatPickers(
  val models: ChatModelPickerSessionOwner,
  val access: ChatModelPickerSessionOwner,
  val attachments: ChatModelPickerSessionOwner,
  val skills: ChatModelPickerSessionOwner,
) {
  val all = listOf(models, access, attachments, skills)
}

@Composable
private fun rememberSideChatPickers(
  viewModel: MainViewModel,
  sideChat: SideChat,
): SideChatPickers {
  val canWrite: (Any) -> Boolean = { viewModel.gatewayConnectionDisplay.value.isConnected && operatorScopesAllowWrite(viewModel.operatorScopes.value) }
  val models = rememberChatPicker(viewModel, canWrite)
  val access = rememberChatPicker(viewModel, canWrite)
  val attachments = rememberChatPicker(viewModel)
  val skills = rememberChatPicker(viewModel)
  val pickers = remember(sideChat, models, access, attachments, skills) { SideChatPickers(models, access, attachments, skills) }
  rememberWindowDisplayFeatureState { publication -> pickers.all.forEach { it.publishFeatures(publication) } }
  SideEffect { pickers.all.forEach { it.refreshTarget() } }
  DisposableEffect(pickers) { onDispose { pickers.all.forEach { it.dispose() } } }
  return pickers
}

@Composable
private fun SideChatPickerSheets(
  viewModel: MainViewModel,
  sideChat: SideChat,
  pickers: SideChatPickers,
  onSignIn: (String) -> Unit,
  onSkillAdded: () -> Unit,
) {
  val owner = sideChat.owner
  val drafts = viewModel.chatComposerState.textDrafts
  val commands by viewModel.chatCommands.collectAsState()
  val media = rememberSideChatMedia(viewModel, owner) { pickers.attachments.open(owner, owner.sessionKey) }

  pickers.models.visible?.let { opening ->
    key(opening) {
      ChatModelSheet(
        viewModel = viewModel,
        opening = opening,
        admit = { pickers.models.admit(opening) },
        onDismiss = { pickers.models.retire(opening) },
        onSignIn = onSignIn,
      )
    }
  }
  pickers.access.visible?.let { opening ->
    key(opening) {
      ChatAccessSheet(
        viewModel = viewModel,
        opening = opening,
        admit = { pickers.access.admit(opening) },
        onDismiss = { pickers.access.retire(opening) },
        onOpenTools = null,
      )
    }
  }
  pickers.attachments.visible?.let { opening ->
    fun pick(launch: () -> Unit) {
      if (!pickers.attachments.admit(opening)) return
      launch()
      pickers.attachments.retire(opening)
    }
    key(opening) {
      ChatAddSheet(
        opening = opening,
        admit = { pickers.attachments.admit(opening) },
        onDismiss = { pickers.attachments.retire(opening) },
        onOpenCamera = { pick(media.camera) },
        onBrowseGallery = { pick(media.gallery) },
        onPickFile = { pick(media.files) },
        onLocation = { location -> pick { drafts[owner] = mergeSharedChatText(location, drafts[owner]) } },
        onOpenSkills = {
          pickers.attachments.retire(opening)
          pickers.skills.open(owner, owner.sessionKey)
        },
        onOpenConnectors = null,
        connectorsAllowed = null,
        onOpenBranches = null,
      )
    }
  }
  pickers.skills.visible?.let { opening ->
    key(opening) {
      ChatSkillSheet(
        commands = commands,
        onSelect = { skill ->
          if (pickers.skills.admit(opening)) {
            drafts[owner] = draftWithSkill(drafts[owner], skill)
            pickers.skills.retire(opening)
            onSkillAdded()
          }
        },
        onBack = {
          if (pickers.skills.admit(opening)) {
            pickers.skills.retire(opening)
            pickers.attachments.open(owner, owner.sessionKey)
          }
        },
        onDismiss = { pickers.skills.retire(opening) },
        modifier = Modifier.foldAwareSheet(opening.geometry),
      )
    }
  }
}

private class SideChatMedia(
  val camera: () -> Unit,
  val gallery: () -> Unit,
  val files: () -> Unit,
)

/** Results outlive the menu that asked for them, so the launchers belong to the sheet. */
@Composable
private fun rememberSideChatMedia(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  onBack: () -> Unit,
): SideChatMedia {
  val resolver = LocalContext.current.applicationContext.contentResolver
  val composer = viewModel.chatComposerState
  val checkpoint = rememberSaveable(saver = ChatComposerMediaCheckpoint.Saver) { ChatComposerMediaCheckpoint() }

  fun import(uris: List<Uri>) {
    val lease = checkpoint.consume() ?: return
    if (uris.isEmpty()) {
      composer.cancelMediaAcquisition(lease.authorizationId)
      return
    }
    viewModel.importChatComposerAttachments(lease.owner, lease.authorizationId, viewModel.mainSessionKey.value, uris.map { pickedAttachmentSource(resolver, it) }, CHAT_COMPOSER_MAX_ATTACHMENTS)
  }
  val gallery = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(CHAT_COMPOSER_MAX_ATTACHMENTS), ::import)
  val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { import(listOfNotNull(it)) }
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val lifecycleState by LocalLifecycleOwner.current.lifecycle.currentStateFlow
    .collectAsState()
  var backFromCamera by remember { mutableStateOf(false) }
  val camera = rememberChatCameraCapture(viewModel, owner, mainSessionKey, onBack = { backFromCamera = true })
  LaunchedEffect(backFromCamera, lifecycleState) {
    if (!backFromCamera || lifecycleState != Lifecycle.State.RESUMED) return@LaunchedEffect
    backFromCamera = false
    onBack()
  }

  fun begin(launch: () -> Unit) {
    checkpoint.begin(owner, composer.beginMediaAcquisition(owner) ?: return)
    launch()
  }
  return SideChatMedia(
    camera = camera,
    gallery = { begin { gallery.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageAndVideo)) } },
    files = { begin { files.launch(arrayOf("*/*")) } },
  )
}
