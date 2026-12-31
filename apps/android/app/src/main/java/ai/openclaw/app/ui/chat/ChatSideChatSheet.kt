package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatFastMode
import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatPermissionMode
import ai.openclaw.app.chat.SideChat
import ai.openclaw.app.chat.VoiceNoteRecorderState
import ai.openclaw.app.chat.chatOutboxQueueFailureText
import ai.openclaw.app.chat.questionsForSession
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.operatorScopesAllowAdmin
import ai.openclaw.app.operatorScopesAllowWrite
import ai.openclaw.app.providerQualifiedRef
import ai.openclaw.app.selectedChatModelSendBlockingReason
import ai.openclaw.app.ui.AppModalBottomSheet
import ai.openclaw.app.ui.ChatExecApprovalCard
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.rememberWindowDisplayFeatureState
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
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
  onOpenProvidersModels: () -> Unit,
  onDismiss: () -> Unit,
) {
  key(sideChat) {
    AppModalBottomSheet(
      onDismissRequest = onDismiss,
      sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
      containerColor = ClawTheme.colors.surfaceRaised,
      contentColor = ClawTheme.colors.text,
    ) {
      SideChatConversation(viewModel, sideChat, talkActive, talkStarting, onToggleTalk, onOpenProvidersModels, onDismiss)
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
  onOpenProvidersModels: () -> Unit,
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
  val historyLoading by chat.historyLoading.collectAsState()
  val historyAccess by chat.historyAccess.collectAsState()
  val historyPaging by chat.historyPaging.collectAsState()
  val sessions by chat.sessions.collectAsState()
  val history by chat.messages.collectAsState()
  val sideAnswers by chat.sideAnswers.collectAsState()
  val transcriptAnchor by chat.transcriptAnchor.collectAsState()
  val activeRun by chat.selectedActiveRunPresentation.collectAsState()
  val toolCalls by chat.toolActivities.collectAsState()
  val streaming by chat.streamingAssistant.collectAsState()
  val refreshingReplies by chat.refreshingReplies.collectAsState()
  val questions by chat.questions.collectAsState()
  val progressCard by chat.progressCard.collectAsState()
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
  val sourcePreviews by viewModel.gatewaySourcePreviewConfig.collectAsState()

  val session = sessions.firstOrNull { it.key == sessionKey }
  val model = catalog.firstOrNull { it.providerQualifiedRef() == modelRef }
  val thinkingSupported = chatThinkingSupported(thinking, thinkingSupportedForSelection(modelRef, catalog))
  val fastMode = (session?.effectiveFastMode ?: session?.fastMode ?: model?.effectiveFastMode ?: ChatFastMode.Off).isEnabled
  val fastModeRequest = fastModeRequestSupportedForSelection(modelRef, session?.modelProvider, catalog)
  val connected = connection.isConnected
  val writable = connected && operatorScopesAllowWrite(scopes)
  val fastModeEnabled = writable && healthOk && activeRun.count == 0 && fastModeSupportedForSelection(fastModeRequest, session?.fastMode != null)
  val approval = approvals.approvals.firstOrNull { it.sessionKey == sessionKey }
  val sending = owner in sendStates
  val admissions = sendStates[owner]?.pendingAdmissionIds.orEmpty()
  LaunchedEffect(admissions) { admissions.forEach { viewModel.acknowledgeChatComposerSendAdmission(owner, it) } }

  // The copied conversation is already behind the sheet; show only what was said here.
  val messages = remember(history) { history.filterNot { it.displayPosition?.inherited == true } }
  val dictation = rememberChatDictationController(viewModel)
  val dictationState by dictation.state.collectAsState()
  val dictationPartial by dictation.partialTranscript.collectAsState()
  var detailsExpanded by remember { mutableStateOf(false) }
  var focus by remember { mutableStateOf<ComposerFocus?>(null) }
  var tooLong by remember { mutableStateOf(false) }
  val pickers = rememberSideChatPickers(viewModel, sideChat)

  ChatMessageList(
    wrapsContent = true,
    sessionKey = sessionKey,
    mainSessionKey = mainSessionKey,
    fullMessageOwner = owner,
    selectionGeneration = generation,
    gatewayCatalogRevision = revision,
    prepareFullMessageRead = { chat.prepareFullMessageRead(owner, generation, revision, it) },
    session = session,
    messages = messages,
    sideAnswers = sideAnswers,
    messageReactions = emptyMap(),
    reactionViewerId = null,
    onReact = null,
    transcriptAnchor = transcriptAnchor,
    historyLoading = historyLoading,
    historyAccess = historyAccess,
    historyPaging = if (messages.size == history.size) historyPaging else ChatHistoryPaging(),
    onRefresh = chat::refresh,
    onLoadHistoryPage = chat::loadHistoryPage,
    localSendAdmission = admissions.lastOrNull(),
    activeRunCount = activeRun.count,
    waitingForApproval = approval != null,
    activeRunId = activeRun.runId,
    activeRunClockKey = activeRun.clockKey,
    activeRunOutputTokens = activeRun.outputTokens,
    pendingToolCalls = toolCalls,
    questions = questionsForSession(questions, sessionKey, mainSessionKey, owner.agentId),
    streamingAssistant = streaming,
    refreshingReplies = refreshingReplies,
    healthOk = healthOk,
    gatewayOffline = !connected,
    showRecovery = false,
    outboxItems = outboxItemsForSession(outbox, sessionKey, mainSessionKey, owner.agentId, history),
    recoveryOutboxItems = emptyList(),
    onRetryOutbox = chat::retryOutboxCommand,
    onDeleteOutbox = chat::deleteOutboxCommand,
    onResolveQuestion = chat::resolveQuestion,
    onQuestionDraftChanged = chat::updateQuestionDraft,
    onSkipQuestion = chat::skipQuestion,
    onOpenDesktop = {},
    onStarterPrompt = { drafts[owner] = it },
    onReplyMessage = { reply ->
      drafts[owner] = listOf(reply, drafts[owner]).filter(String::isNotBlank).joinToString("\n\n")
      focus = ComposerFocus.End
    },
    sessionActionsEnabled = false,
    onRewindMessage = {},
    onForkMessage = {},
    speechState = null,
    onToggleListen = viewModel::toggleChatMessageSpeech,
    inlineMediaPlaybackBlocked = talkActive,
    resolveInlineWidgetResource = viewModel::resolveInlineWidgetResource,
    sourcePreviewConfig = sourcePreviews,
    loadSourceFavicon = viewModel::loadChatSourceFavicon,
    loadImageArtifact = chat::loadImageArtifact,
    loadMediaArtifact = chat::loadMediaArtifact,
    loadOutboxImagePreview = chat::loadOutboxImagePreview,
    modifier = Modifier.fillMaxWidth().imePadding(),
    tabletopPanes = null,
    features = emptyList(),
    conversationStatus = {},
    browser = {},
    header = { _, _, _ -> SideChatHeader(onDismiss) },
  ) { _, _, _ ->
    ChatComposer(
      owner = owner,
      containerColor = ClawTheme.colors.surfacePressed,
      gutter = 16.dp,
      onInputPositioned = { pickers.anchor = it },
      agentName = viewModel.chatComposerAgentName(owner),
      ownerReady = connected && healthOk,
      compactHeight = false,
      detailsExpanded = detailsExpanded,
      onDetailsExpandedChange = { detailsExpanded = it },
      conversationHeader = {},
      composerNotices = {
        approval?.let { key(it.id) { ChatExecApprovalCard(it, viewModel.chatComposerAgentName(owner), viewModel::resolveExecApproval) } }
        val notice = error?.takeIf(String::isNotBlank)?.let { userFacingChatError(it, connected) } ?: nativeString("Gateway disconnected.").takeIf { !connected }
        notice?.let {
          ChatNotice(title = nativeString("Chat needs attention"), body = it) {
            if (connected) TextButton(onClick = chat::refresh) { Text(nativeString("Refresh")) }
          }
        }
      },
      progressCard = progressCard,
      progressCardPaused = progressCard?.let { progressCardIsPaused(it, activeRun.count, session) } == true,
      focusRequest = focus,
      onFocusHandled = { focus = null },
      onFocusEnd = { focus = ComposerFocus.End },
      readValue = { drafts[owner] },
      onValueChange = {
        tooLong = false
        drafts[owner] = it
      },
      attachments = attachments[owner].orEmpty(),
      thinkingLevel = thinkingLevel,
      thinkingOptions = thinking.options,
      thinkingSupported = thinkingSupported,
      thinkingLevelEnabled = writable,
      fastMode = fastMode,
      fastModeEnabled = fastModeEnabled,
      selectedModelLabel = model?.name?.takeIf(String::isNotBlank) ?: modelRef?.substringAfterLast('/') ?: nativeString("Model"),
      modelPickerEnabled = writable && session?.modelSelectionLocked != true,
      offlineNotice = ChatOfflineNoticeKind.None,
      offlineStatus = "",
      activeRunCount = activeRun.count,
      shareStaging = composer.hasPendingImport(owner),
      sendInFlight = sending,
      shareImportNotice = attachmentNotices[owner]?.let(::attachmentOmissionGuidance) ?: chatOutboxQueueFailureText().takeIf { tooLong },
      modelUnavailableMessage = chatModelUnavailableText(selectedChatModelSendBlockingReason(healthOk, modelRef, catalog)),
      onDismissShareImportNotice = {
        tooLong = false
        composer.clearAttachmentOmission(owner)
      },
      commands = emptyList(),
      onOpenEffortPicker = { pickers.effort.open(owner, sessionKey) },
      onOpenModelPicker = { pickers.openModels(ChatComposerPickerPage.Models) },
      onOpenAttachments = { pickers.attachments.open(owner, sessionKey) },
      onRemoveAttachment = { composer.removeAttachments(owner, setOf(it)) },
      voiceNoteState = VoiceNoteRecorderState.Idle,
      voiceNoteElapsedMs = 0L,
      voiceNoteLevel = 0f,
      recordVoiceNoteEnabled = false,
      onStartVoiceNote = {},
      onCancelVoiceNote = {},
      onFinishVoiceNote = {},
      dictationState = dictationState,
      dictationPartialTranscript = dictationPartial,
      dictationEnabled = !talkActive && activeRun.count == 0 && !sending,
      onToggleDictation = {
        if (dictationState.isActive) {
          dictation.finish()
        } else {
          scope.launch { dictation.start()?.let { drafts[owner] = appendChatDictationTranscript(drafts[owner], it) } }
        }
      },
      talkActive = talkActive,
      onToggleTalk = onToggleTalk,
      talkStarting = talkStarting,
      onFixConnection = {},
      onRetryConnection = viewModel::refreshGatewayConnection,
      onOpenProvidersModels = onOpenProvidersModels,
      onCopyDiagnostics = {},
      onAbort = chat::abort,
      onSend = { tooLong = viewModel.beginChatComposerSend(owner, thinkingLevel).let { it == ChatComposerSendStartResult.MessageTooLong || it == ChatComposerSendStartResult.CheckpointFull } },
    )
  }
  pickers.effort.visible?.let { opening ->
    key(opening) {
      ChatEffortPopover(
        opening = opening,
        composerAnchor = pickers.anchor,
        admit = { pickers.effort.admit(opening) },
        modelRef = modelRef,
        selectionGeneration = generation,
        options = thinking.options,
        selectedId = thinkingLevel,
        thinkingSupported = thinkingSupported,
        thinkingLevelEnabled = writable,
        fastMode = fastMode,
        fastModeEnabled = fastModeEnabled,
        onPreviewChange = {},
        onSelect = chat::setThinkingLevel,
        onFastModeChange = { chat.setSessionFastMode(sessionKey, it, clearOverride = !fastModeRequest) },
        onDismiss = { pickers.effort.retire(opening) },
      )
    }
  }
  pickers.attachments.visible?.let { opening ->
    key(opening) { SideChatAttachmentMenu(viewModel, opening, pickers, session?.permissionMode, writable) }
  }
  SideChatModelPopover(viewModel, sideChat, pickers, writable = writable, canAdmin = operatorScopesAllowAdmin(scopes), onOpenProvidersModels)
}

@Composable
private fun SideChatHeader(onDismiss: () -> Unit) {
  Row(
    Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 16.dp, top = 4.dp, end = 8.dp, bottom = 4.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(
      nativeString("Side Chat"),
      modifier = Modifier.weight(1f).padding(horizontal = 8.dp).semantics { heading() },
      style = ClawTheme.type.title.copy(fontSize = 21.sp, lineHeight = 27.sp, fontWeight = FontWeight.SemiBold, letterSpacing = (-0.5).sp),
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
    Box(Modifier.padding(start = 4.dp)) {
      IconButton(onClick = onDismiss, modifier = Modifier.size(ClawTheme.spacing.touchTarget)) {
        Icon(Icons.Default.Close, contentDescription = nativeString("Close"), modifier = Modifier.size(24.dp))
      }
    }
  }
}

/** Popovers anchor to the sheet's own window, so the open chat's pickers cannot serve it. */
private class SideChatPickers(
  private val sideChat: SideChat,
  val models: ChatModelPickerSessionOwner,
  val effort: ChatModelPickerSessionOwner,
  val attachments: ChatModelPickerSessionOwner,
) {
  lateinit var media: SideChatMedia
  var anchor by mutableStateOf<LayoutCoordinates?>(null)
  var page by mutableStateOf(ChatComposerPickerPage.Models)
  val all get() = listOf(models, effort, attachments)

  fun openModels(next: ChatComposerPickerPage) {
    page = next
    models.open(sideChat.owner, sideChat.owner.sessionKey)
  }
}

@Composable
private fun rememberSideChatPickers(
  viewModel: MainViewModel,
  sideChat: SideChat,
): SideChatPickers {
  val canWrite: (Any) -> Boolean = { viewModel.gatewayConnectionDisplay.value.isConnected && operatorScopesAllowWrite(viewModel.operatorScopes.value) }
  val models = rememberChatPicker(viewModel, canWrite)
  val effort = rememberChatPicker(viewModel, canWrite)
  val attachments = rememberChatPicker(viewModel)
  val pickers = remember(sideChat, models, effort, attachments) { SideChatPickers(sideChat, models, effort, attachments) }
  pickers.media = rememberSideChatMedia(viewModel, sideChat.owner)
  rememberWindowDisplayFeatureState { publication -> pickers.all.forEach { it.publishFeatures(publication) } }
  SideEffect { pickers.all.forEach { it.refreshTarget() } }
  DisposableEffect(pickers) { onDispose { pickers.all.forEach { it.dispose() } } }
  return pickers
}

@Composable
private fun SideChatModelPopover(
  viewModel: MainViewModel,
  sideChat: SideChat,
  pickers: SideChatPickers,
  writable: Boolean,
  canAdmin: Boolean,
  onOpenProvidersModels: () -> Unit,
) {
  val chat = sideChat.controller
  val owner = sideChat.owner
  val sessions by chat.sessions.collectAsState()
  val session = sessions.firstOrNull { it.key == owner.sessionKey }
  val catalog by chat.modelCatalog.collectAsState()
  val modelRef by chat.selectedModelRef.collectAsState()

  pickers.models.visible?.let { opening ->
    val defaultRef by chat.defaultModelRef.collectAsState()
    val favorites by viewModel.modelFavorites.collectAsState()
    val recents by viewModel.modelRecents.collectAsState()
    val permissions = pickers.page == ChatComposerPickerPage.Permissions
    key(opening) {
      ChatComposerPopover(
        geometry = opening.geometry,
        title = if (permissions) nativeString("Permissions") else nativeString("Model"),
        composerAnchor = pickers.anchor,
        admit = { pickers.models.admit(opening) },
        onDismiss = { pickers.models.retire(opening) },
        maximumWidth = if (permissions) 340.dp else 440.dp,
      ) { admit ->
        if (permissions) {
          ChatPermissionPicker(
            selectedMode = session?.permissionMode,
            canSelectFull = canAdmin,
            enabled = writable && chat.canSetSessionPermissionMode() && session?.permissionModePending != true,
            onBack = { if (admit()) pickers.models.retire(opening) },
            onSelect = { mode ->
              if (admit() && canSelectChatPermissionMode(mode, canAdmin)) {
                chat.setSessionPermissionMode(owner.sessionKey, mode)
                pickers.models.retire(opening)
              }
            },
          )
        } else {
          ChatModelPickerContent(
            models = remember(catalog, favorites, recents) { chatModelPickerChoices(catalog, favorites, recents) },
            favorites = favorites.toSet(),
            selectedModelLabel = modelRef?.substringAfterLast('/') ?: nativeString("Model"),
            selectedModelRef = modelRef,
            defaultModelRef = defaultRef,
            modelSelectionLocked = session?.modelSelectionLocked == true,
            admit = admit,
            onSelect = { ref ->
              if (admit()) {
                pickers.models.retire(opening)
                chat.setSessionModel(owner.sessionKey, ref)
              }
            },
            onOpenProviders = {
              if (admit()) {
                pickers.models.retire(opening)
                onOpenProvidersModels()
              }
            },
            onToggleFavorite = viewModel::toggleModelFavorite,
          )
        }
      }
    }
  }
}

@Composable
private fun SideChatAttachmentMenu(
  viewModel: MainViewModel,
  opening: ChatModelPickerSession,
  pickers: SideChatPickers,
  permissionMode: ChatPermissionMode?,
  writable: Boolean,
) {
  val owner = opening.composerOwner
  val drafts = viewModel.chatComposerState.textDrafts

  fun pick(launch: () -> Unit) {
    if (!pickers.attachments.admit(opening)) return
    launch()
    pickers.attachments.retire(opening)
  }
  ChatAttachmentMenu(
    opening = opening,
    composerAnchor = pickers.anchor,
    admit = { pickers.attachments.admit(opening) },
    onDismiss = { pickers.attachments.retire(opening) },
    permissionMode = permissionMode,
    permissionModePending = false,
    permissionsEnabled = writable,
    onOpenPermissions = { pick { pickers.openModels(ChatComposerPickerPage.Permissions) } },
    onOpenCamera = { pick(pickers.media.camera) },
    onBrowseGallery = { pick(pickers.media.gallery) },
    onPickFile = { pick(pickers.media.files) },
    onLocation = { location -> pick { drafts[owner] = mergeSharedChatText(location, drafts[owner]) } },
  )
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
    viewModel.importChatComposerAttachments(lease.owner, lease.authorizationId, viewModel.mainSessionKey.value, uris, CHAT_COMPOSER_MAX_ATTACHMENTS) {
      loadPickedMediaOrDocumentAttachment(resolver, it)
    }
  }
  val gallery = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(CHAT_COMPOSER_MAX_ATTACHMENTS), ::import)
  val files = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { import(listOfNotNull(it)) }
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val camera = rememberChatCameraCapture(viewModel, owner, mainSessionKey)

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
