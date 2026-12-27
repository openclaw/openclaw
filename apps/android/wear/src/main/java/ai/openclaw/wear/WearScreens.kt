package ai.openclaw.wear

import ai.openclaw.wear.shared.WearRealtimeTalkEntry
import ai.openclaw.wear.shared.WearRealtimeTalkRole
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import ai.openclaw.wear.shared.WearReplyTextPage
import ai.openclaw.wear.shared.WearReplyTextStatus
import android.os.SystemClock
import android.view.HapticFeedbackConstants
import androidx.activity.compose.BackHandler
import androidx.annotation.StringRes
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.calculateEndPadding
import androidx.compose.foundation.layout.calculateStartPadding
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.wear.compose.foundation.lazy.TransformingLazyColumn
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnScope
import androidx.wear.compose.foundation.lazy.TransformingLazyColumnState
import androidx.wear.compose.foundation.lazy.rememberTransformingLazyColumnState
import androidx.wear.compose.foundation.pager.HorizontalPager
import androidx.wear.compose.foundation.pager.rememberPagerState
import androidx.wear.compose.material3.AlertDialog
import androidx.wear.compose.material3.AlertDialogDefaults
import androidx.wear.compose.material3.Button
import androidx.wear.compose.material3.ButtonDefaults
import androidx.wear.compose.material3.EdgeButton
import androidx.wear.compose.material3.EdgeButtonSize
import androidx.wear.compose.material3.HorizontalPagerScaffold
import androidx.wear.compose.material3.LocalTextConfiguration
import androidx.wear.compose.material3.ScreenScaffold
import androidx.wear.compose.material3.SurfaceTransformation
import androidx.wear.compose.material3.Text
import androidx.wear.compose.material3.lazy.TransformationSpec
import androidx.wear.compose.material3.lazy.rememberTransformationSpec
import androidx.wear.compose.material3.lazy.transformedHeight
import androidx.wear.compose.material3.minimumInteractiveComponentSize
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collect
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlin.math.ceil
import kotlin.math.sqrt

internal enum class WearHomePage {
  Chat,
  Voice,
  Controls,
  Pulse,
}

internal fun wearHomePages(agentPulseSupported: Boolean): List<WearHomePage> =
  if (agentPulseSupported) {
    WearHomePage.entries
  } else {
    WearHomePage.entries.filterNot { it == WearHomePage.Pulse }
  }

private const val VOICE_MODE_COUNT = 2
private const val VOICE_HOME_MODE = 0
private const val VOICE_THREAD_MODE = 1

@Composable
internal fun OpenClawWearScreens(
  snapshot: WearConversationSnapshot?,
  failure: WearConversationFailure?,
  loading: Boolean,
  interaction: WearInteractionState,
  speaking: Boolean,
  realtimeCapturing: Boolean,
  realtimePlaying: Boolean,
  realtimeMouthLevel: Float,
  realtimePlaybackFailure: WearTalkAudioFailure?,
  realtimeThinkingOverride: Boolean,
  actionBusy: Boolean,
  inputEnabled: Boolean,
  canAbort: Boolean,
  themeMode: WearThemeMode,
  autoSpeak: Boolean,
  notificationsGranted: Boolean,
  refreshEnabled: Boolean = !actionBusy,
  initialPage: WearHomePage = WearHomePage.Chat,
  navigationRequest: WearNavigationRequest? = null,
  draftText: String? = null,
  recoveryActions: (@Composable () -> Unit)? = null,
  onDraftChange: (String) -> Unit = {},
  onSendDraft: () -> Unit = {},
  voiceSwipeHintEnabled: Boolean = true,
  backgroundTalk: Boolean = false,
  backgroundTalkBlocked: Boolean = false,
  onBackgroundTalkChange: (Boolean) -> Unit = {},
  speechFailed: Boolean = false,
  realtimeStopping: Boolean = false,
  microphonePermissionRequired: Boolean = false,
  microphoneSettingsRequired: Boolean = false,
  onMicrophoneRecovery: () -> Unit = {},
  onNavigationRequestHandled: (Int) -> Unit = {},
  onTalk: () -> Unit,
  onType: () -> Unit,
  onRealtimeTalk: () -> Unit,
  onAbort: () -> Unit,
  onSelectAgent: (String) -> Unit,
  onSelectSession: (String) -> Unit,
  onSelectModel: (String) -> Unit,
  onSearchSessions: () -> Unit = {},
  onLoadMoreSessionSearch: () -> Unit = {},
  onClearSessionSearch: () -> Unit = {},
  onSearchModels: () -> Unit = {},
  onClearModelSearch: () -> Unit = {},
  onAgentPulseVisibilityChanged: (Boolean) -> Unit = {},
  onAgentPulseRefresh: () -> Unit = {},
  onRefresh: () -> Unit,
  onConnectionRetry: () -> Unit = onRefresh,
  onGatewayEnabledChange: (Boolean) -> Unit,
  onThemeModeChange: (WearThemeMode) -> Unit,
  onAutoSpeakChange: (Boolean) -> Unit,
  onRequestNotifications: () -> Unit,
  onOpenNotificationSettings: () -> Unit,
  onSpeakLatest: () -> Unit,
  onStopSpeaking: () -> Unit,
  readReply: suspend (WearReplyTarget, Int, String?) -> WearReplyTextPage = { _, _, _ -> WearReplyTextPage(WearReplyTextStatus.Unsupported) },
) {
  val lifecycleOwner = LocalLifecycleOwner.current
  val agentPulseSupported = snapshot?.agentPulseSupported == true
  val homePages = remember(agentPulseSupported) { wearHomePages(agentPulseSupported) }
  val initialPageIndex = homePages.indexOf(initialPage).takeIf { it >= 0 } ?: 0
  var pageCount by rememberSaveable { mutableIntStateOf(homePages.size) }
  val pagerState =
    rememberPagerState(
      initialPage = initialPageIndex,
      pageCount = { pageCount },
    )
  var lifecycleResumed by remember(lifecycleOwner) {
    mutableStateOf(
      lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED),
    )
  }
  DisposableEffect(lifecycleOwner) {
    val observer =
      LifecycleEventObserver { _, _ ->
        val resumed =
          lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        lifecycleResumed = resumed
        if (!resumed) {
          onAgentPulseVisibilityChanged(false)
        }
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose {
      lifecycleOwner.lifecycle.removeObserver(observer)
      onAgentPulseVisibilityChanged(false)
    }
  }
  LaunchedEffect(homePages) {
    // Move off a removed page before shrinking the count: the indicator indexes both together.
    // Save the published count with the pager so restoration preserves that ordering too.
    if (homePages.getOrNull(pagerState.currentPage) == null) {
      pagerState.scrollToPage(homePages.indexOf(WearHomePage.Chat))
    }
    pageCount = homePages.size
  }
  LaunchedEffect(pagerState, lifecycleResumed, snapshot != null, homePages) {
    snapshotFlow { homePages.getOrNull(pagerState.currentPage) == WearHomePage.Pulse }
      .collect { selected ->
        onAgentPulseVisibilityChanged(snapshot != null && lifecycleResumed && selected)
      }
  }
  if (snapshot == null) {
    ConnectionStateScreen(
      loading = loading,
      failure = failure,
      onRetry = onConnectionRetry,
    )
    return
  }

  val colors = OpenClawWearTheme.colors
  var openReply by remember(snapshot.phoneNodeId, snapshot.activeAgentId, snapshot.activeSessionId) { mutableStateOf<WearOpenReply?>(null) }
  val selectedReply = openReply
  val replyStillPresent =
    selectedReply == null ||
      (
        selectedReply.message?.let { it in snapshot.messages } ?: (
          selectedReply.talkEntry?.let { entry ->
            snapshot.realtimeTalk.attemptId == selectedReply.target?.attemptId && entry in snapshot.realtimeTalk.conversation
          } ?: true
        )
      )
  LaunchedEffect(replyStillPresent) { if (!replyStillPresent) openReply = null }

  fun target(
    entryId: String?,
    attemptId: String? = null,
  ): WearReplyTarget? {
    return WearReplyTarget(snapshot.phoneNodeId ?: return null, snapshot.activeSessionId ?: return null, snapshot.activeAgentId, entryId ?: return null, attemptId)
  }
  val openChat: (WearChatMessage) -> Unit = { message ->
    openReply = WearOpenReply(message = message, target = target(message.entryId), localText = message.text.takeIf { message.textTruncated == false }, supported = snapshot.replyTextSupported)
  }
  val openTalk: (WearRealtimeTalkEntry) -> Unit = { entry ->
    openReply = WearOpenReply(talkEntry = entry, target = snapshot.realtimeTalk.attemptId?.let { target(entry.id, it) }, localText = entry.text.takeIf { !entry.textTruncated && entry.fullTextAvailable }, supported = snapshot.replyTextSupported)
  }
  val voicePagerState = rememberPagerState(pageCount = { VOICE_MODE_COUNT })
  val pagerScope = rememberCoroutineScope()
  val realtimeActive = snapshot.realtimeTalk.active || realtimeCapturing
  var showVoiceSwipeHint by remember { mutableStateOf(voiceSwipeHintEnabled) }
  var realtimeStartedAtMillis by remember { mutableLongStateOf(0L) }
  var realtimeElapsedSeconds by remember { mutableLongStateOf(0L) }
  val chatPicker = remember { mutableStateOf<WearContextPicker?>(null) }
  LaunchedEffect(navigationRequest?.id, realtimeActive) {
    val request = navigationRequest ?: return@LaunchedEffect
    openReply = null
    val destination = wearLaunchPage(request.target, realtimeActive)
    val destinationIndex = homePages.indexOf(destination).takeIf { it >= 0 } ?: 0
    pagerState.scrollToPage(destinationIndex)
    val chooseChat = request.target == WearLaunchTarget.ChooseChat
    if (chooseChat && realtimeActive) return@LaunchedEffect
    if (chatPicker.value == WearContextPicker.Model) onClearModelSearch()
    if (chatPicker.value != null || chooseChat) onClearSessionSearch()
    chatPicker.value = WearContextPicker.Session.takeIf { chooseChat }
    onNavigationRequestHandled(request.id)
  }
  LaunchedEffect(pagerState.currentPage, showVoiceSwipeHint) {
    if (homePages.getOrNull(pagerState.currentPage) == WearHomePage.Voice && showVoiceSwipeHint) {
      delay(1_800L)
      showVoiceSwipeHint = false
    }
  }
  LaunchedEffect(realtimeActive) {
    if (!realtimeActive) {
      realtimeStartedAtMillis = 0L
      realtimeElapsedSeconds = 0L
      return@LaunchedEffect
    }
    if (realtimeStartedAtMillis == 0L) {
      realtimeStartedAtMillis = SystemClock.elapsedRealtime()
    }
    while (isActive) {
      realtimeElapsedSeconds =
        ((SystemClock.elapsedRealtime() - realtimeStartedAtMillis) / 1_000L)
          .coerceAtLeast(0L)
      delay(250L)
    }
  }
  BackHandler(enabled = homePages.getOrNull(pagerState.currentPage) == WearHomePage.Voice) {
    pagerScope.launch {
      pagerState.animateScrollToPage(homePages.indexOf(WearHomePage.Chat))
    }
  }
  Box(Modifier.fillMaxSize()) {
    HorizontalPagerScaffold(
      pagerState = pagerState,
      modifier =
        Modifier
          .fillMaxSize()
          .background(colors.canvas),
    ) {
      HorizontalPager(
        state = pagerState,
        modifier = Modifier.fillMaxSize(),
        rotaryScrollableBehavior = null,
      ) { page ->
        when (homePages.getOrNull(page)) {
          WearHomePage.Chat -> {
            ChatPage(
              pickerState = chatPicker,
              snapshot = snapshot,
              interaction = interaction,
              speaking = speaking,
              actionBusy = actionBusy,
              inputEnabled = inputEnabled,
              canAbort = canAbort,
              draftText = draftText,
              recoveryActions = recoveryActions,
              onDraftChange = onDraftChange,
              onSendDraft = onSendDraft,
              onTalk = onTalk,
              onType = onType,
              onAbort = onAbort,
              onSelectAgent = onSelectAgent,
              onSelectSession = onSelectSession,
              onSelectModel = onSelectModel,
              onSearchSessions = onSearchSessions,
              onLoadMoreSessionSearch = onLoadMoreSessionSearch,
              onClearSessionSearch = onClearSessionSearch,
              onSearchModels = onSearchModels,
              onClearModelSearch = onClearModelSearch,
              speechFailed = speechFailed,
              onSpeakLatest = onSpeakLatest,
              onStopSpeaking = onStopSpeaking,
              onOpenReply = openChat,
            )
          }

          WearHomePage.Voice -> {
            VoicePage(
              state =
                WearVoiceState(
                  realtimeTalk = snapshot.realtimeTalk,
                  realtimeStopping = realtimeStopping,
                  speaking = speaking,
                  realtimeCapturing = realtimeCapturing,
                  realtimePlaying = realtimePlaying,
                  realtimeMouthLevel = realtimeMouthLevel,
                  realtimePlaybackFailure = realtimePlaybackFailure,
                  realtimeThinkingOverride = realtimeThinkingOverride,
                  realtimeElapsedSeconds = realtimeElapsedSeconds,
                  actionBusy = actionBusy,
                  inputEnabled = inputEnabled,
                  microphonePermissionRequired = microphonePermissionRequired,
                  microphoneSettingsRequired = microphoneSettingsRequired,
                ),
              voicePagerState = voicePagerState,
              onMicrophoneRecovery = onMicrophoneRecovery,
              showSwipeHint = showVoiceSwipeHint && homePages.getOrNull(pagerState.currentPage) == WearHomePage.Voice,
              onOpenReply = openTalk,
              onTalk = onTalk,
              onType = onType,
              onRealtimeTalk = onRealtimeTalk,
              onStopSpeaking = onStopSpeaking,
            )
          }

          WearHomePage.Controls -> {
            ControlsPage(
              snapshot = snapshot,
              themeMode = themeMode,
              autoSpeak = autoSpeak,
              backgroundTalk = backgroundTalk,
              backgroundTalkBlocked = backgroundTalkBlocked,
              realtimeActive = realtimeActive,
              notificationsGranted = notificationsGranted,
              actionBusy = actionBusy,
              refreshEnabled = refreshEnabled,
              onThemeModeChange = onThemeModeChange,
              onAutoSpeakChange = onAutoSpeakChange,
              onBackgroundTalkChange = onBackgroundTalkChange,
              onRequestNotifications = onRequestNotifications,
              onOpenNotificationSettings = onOpenNotificationSettings,
              onRefresh = onRefresh,
              onGatewayEnabledChange = onGatewayEnabledChange,
            )
          }

          WearHomePage.Pulse -> {
            AgentPulsePage(
              snapshot = snapshot,
              onRefresh = onAgentPulseRefresh,
            )
          }

          else -> {}
        }
      }
    }
    if (selectedReply != null && replyStillPresent) {
      key(selectedReply) {
        ReplyReader(selectedReply, readReply, onDismiss = { openReply = null })
      }
    }
  }
}

internal fun wearLaunchPage(
  target: WearLaunchTarget,
  realtimeActive: Boolean,
): WearHomePage = if (realtimeActive) WearHomePage.Voice else target.initialPage

@Composable
private fun ChatPage(
  pickerState: MutableState<WearContextPicker?>,
  onOpenReply: (WearChatMessage) -> Unit,
  snapshot: WearConversationSnapshot,
  speechFailed: Boolean,
  interaction: WearInteractionState,
  speaking: Boolean,
  actionBusy: Boolean,
  inputEnabled: Boolean,
  canAbort: Boolean,
  draftText: String?,
  recoveryActions: (@Composable () -> Unit)?,
  onDraftChange: (String) -> Unit,
  onSendDraft: () -> Unit,
  onTalk: () -> Unit,
  onType: () -> Unit,
  onAbort: () -> Unit,
  onSelectAgent: (String) -> Unit,
  onSelectSession: (String) -> Unit,
  onSelectModel: (String) -> Unit,
  onSearchSessions: () -> Unit,
  onLoadMoreSessionSearch: () -> Unit,
  onClearSessionSearch: () -> Unit,
  onSearchModels: () -> Unit,
  onClearModelSearch: () -> Unit,
  onSpeakLatest: () -> Unit,
  onStopSpeaking: () -> Unit,
) {
  val listState = rememberTransformingLazyColumnState()
  val coroutineScope = rememberCoroutineScope()
  val visibleMessages = snapshot.messages.takeLast(VISIBLE_MESSAGE_COUNT)
  val streamingText = snapshot.streamingAssistantText?.takeIf(String::isNotBlank)
  val hasAssistant = snapshot.messages.any { message -> message.chatRole == WearChatRole.ASSISTANT }
  val latestAnchorIndex =
    wearChatLatestAnchorIndex(
      visibleMessageCount = visibleMessages.size,
      hasStreaming = streamingText != null,
      canAbort = canAbort,
    )
  val contentRevision =
    wearChatContentRevision(
      sessionId = snapshot.activeSessionId,
      messages = visibleMessages,
      streamingText = streamingText,
      latestAnchorIndex = latestAnchorIndex,
    )
  val followState =
    rememberThreadFollowState(listState, contentRevision, latestAnchorIndex, sessionId = snapshot.activeSessionId)
  var contextPicker by pickerState

  fun clearContextPickerSearch() {
    when (contextPicker) {
      WearContextPicker.Session -> onClearSessionSearch()
      WearContextPicker.Model -> onClearModelSearch()
      else -> Unit
    }
  }

  fun finishContextPicker() {
    clearContextPickerSearch()
    contextPicker = null
  }

  fun closeContextPicker() {
    clearContextPickerSearch()
    contextPicker = contextPicker?.let(::wearContextPickerAfterClose)
  }

  Box(modifier = Modifier.fillMaxSize()) {
    WearPage(
      pageLabel = stringResource(R.string.chat),
      listState = listState,
    ) {
      item {
        ConversationStatus(
          interaction = interaction,
          speaking = speaking,
          gatewayConnected = snapshot.gatewayState == WearGatewayState.CONNECTED,
        )
        if (speechFailed) InlineError(stringResource(R.string.real_time_audio_failed))
      }
      if (canAbort) {
        item {
          SecondaryButton(
            label = stringResource(R.string.abort_run),
            enabled = true,
            onClick = onAbort,
          )
        }
      }
      if (visibleMessages.isEmpty() && streamingText == null) {
        item {
          EmptyPanel(
            title = stringResource(R.string.start_conversation),
            detail = stringResource(R.string.start_conversation_detail),
          )
        }
      } else {
        visibleMessages.forEach { message ->
          // Repeated unidentified messages are valid; let the list assign positional keys.
          // Namespace transcript identities separately from the list's own anchors.
          item(key = (message.entryId ?: message.id)?.let { "chat-message:$it" }) {
            MessageBubble(
              role = message.chatRole,
              text = message.text,
              truncated = message.textTruncated == true,
              onOpenReply = { onOpenReply(message) },
            )
          }
        }
        streamingText?.let { streaming ->
          item {
            StreamingBubble(text = streaming)
          }
        }
      }
      if (latestAnchorIndex >= 0) {
        item(key = "chat-end") {
          Spacer(modifier = Modifier.height(1.dp))
        }
      }
      if (hasAssistant) {
        item {
          SecondaryButton(
            label = stringResource(if (speaking) R.string.stop_speaking else R.string.speak_reply),
            enabled = !actionBusy || speaking,
            onClick = if (speaking) onStopSpeaking else onSpeakLatest,
          )
        }
      }
      if (draftText != null) {
        item(key = snapshot.draftTarget) {
          if (recoveryActions != null) {
            Box(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) { recoveryActions() }
            return@item
          }
          val colors = OpenClawWearTheme.colors
          val label = stringResource(R.string.draft)
          Column(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
          ) {
            Text(label, color = OpenClawWearTheme.canvasColors.textMuted)
            BasicTextField(
              value = draftText,
              onValueChange = onDraftChange,
              modifier =
                Modifier
                  .fillMaxWidth()
                  .background(colors.surfaceRaised, RoundedCornerShape(12.dp))
                  .semantics { contentDescription = label }
                  .padding(12.dp),
              textStyle = TextStyle(color = colors.text, fontSize = 14.sp),
              cursorBrush = SolidColor(colors.text),
              maxLines = 4,
            )
            WearButton(primary = true, label = stringResource(R.string.send), enabled = inputEnabled && !actionBusy && draftText.isNotBlank(), onClick = onSendDraft)
          }
        }
      } else {
        item {
          Row(
            modifier =
              Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
          ) {
            WearButton(
              primary = true,
              label = stringResource(R.string.talk),
              enabled = inputEnabled && !actionBusy && !speaking,
              onClick = onTalk,
              modifier = Modifier.weight(1f),
            )
            WearButton(
              primary = true,
              label = stringResource(R.string.type),
              enabled = inputEnabled && !actionBusy && !speaking,
              onClick = onType,
              modifier = Modifier.weight(1f),
            )
          }
        }
      }
      item {
        ConversationContextPicker(
          snapshot = snapshot,
          actionBusy = actionBusy,
          onOpenContextPicker = { contextPicker = WearContextPicker.Session },
        )
      }
      snapshot.failure?.let { failure ->
        item {
          InlineError(text = failureDetail(failure))
        }
      }
    }
    if (followState.value.hasNewContent && contextPicker == null) {
      NewMessagesAction(
        modifier =
          Modifier
            .align(Alignment.BottomCenter)
            .padding(bottom = 8.dp),
        listState = listState,
        coroutineScope = coroutineScope,
        followState = followState,
        latestAnchorIndex = latestAnchorIndex,
      )
    }
    contextPicker?.let { picker ->
      ContextPickerOverlay(
        picker = picker,
        snapshot = snapshot,
        actionBusy = actionBusy,
        onDismiss = ::closeContextPicker,
        onOpenAgentPicker = { contextPicker = WearContextPicker.Agent },
        onOpenModelPicker = { contextPicker = WearContextPicker.Model },
        onSelectAgent = { agentId ->
          onSelectAgent(agentId)
          finishContextPicker()
        },
        onSelectSession = { sessionId ->
          onSelectSession(sessionId)
          finishContextPicker()
        },
        onSelectModel = { modelRef ->
          onSelectModel(modelRef)
          finishContextPicker()
        },
        onSearchSessions = onSearchSessions,
        onLoadMoreSessionSearch = onLoadMoreSessionSearch,
        onSearchModels = onSearchModels,
      )
    }
  }
}

@Composable
private fun VoicePage(
  state: WearVoiceState,
  onOpenReply: (WearRealtimeTalkEntry) -> Unit,
  voicePagerState: androidx.wear.compose.foundation.pager.PagerState,
  showSwipeHint: Boolean,
  onMicrophoneRecovery: () -> Unit,
  onTalk: () -> Unit,
  onType: () -> Unit,
  onRealtimeTalk: () -> Unit,
  onStopSpeaking: () -> Unit,
) {
  val colors = OpenClawWearTheme.canvasColors
  val voicePagerScope = rememberCoroutineScope()
  val view = LocalView.current
  var previousMode by remember { mutableIntStateOf(voicePagerState.currentPage) }
  val swipeHintOffset =
    if (showSwipeHint) {
      val swipeHintTransition = rememberInfiniteTransition(label = "voice-swipe-hint")
      swipeHintTransition
        .animateFloat(
          initialValue = -14f,
          targetValue = 14f,
          animationSpec =
            infiniteRepeatable(
              animation = tween(durationMillis = 450),
              repeatMode = RepeatMode.Reverse,
            ),
          label = "voice-swipe-hint-offset",
        ).value
    } else {
      0f
    }
  LaunchedEffect(voicePagerState.currentPage) {
    if (voicePagerState.currentPage != previousMode) {
      view.performHapticFeedback(HapticFeedbackConstants.CLOCK_TICK)
      previousMode = voicePagerState.currentPage
    }
  }
  val selectMode: (Int) -> Unit = { mode ->
    voicePagerScope.launch {
      voicePagerState.animateScrollToPage(mode)
    }
  }
  Box(
    modifier =
      Modifier
        .fillMaxSize()
        .background(colors.canvas),
  ) {
    HorizontalPager(
      state = voicePagerState,
      modifier =
        Modifier
          .fillMaxSize()
          .graphicsLayer {
            translationX = if (showSwipeHint) swipeHintOffset else 0f
          },
      rotaryScrollableBehavior = null,
    ) { mode ->
      // Pad each page, not the pager clip: Thread retains its full upper touch target.
      Box(modifier = Modifier.fillMaxSize().padding(vertical = 28.dp)) {
        when (mode) {
          VOICE_HOME_MODE -> {
            VoiceHomeMode(
              voice = state,
              colors = colors,
              onMicrophoneRecovery = onMicrophoneRecovery,
              onTalk = onTalk,
              onRealtimeTalk = onRealtimeTalk,
              onStopSpeaking = onStopSpeaking,
              onOpenThread = { selectMode(VOICE_THREAD_MODE) },
            )
          }

          else -> {
            ThreadVoiceMode(
              onOpenReply = onOpenReply,
              voice = state,
              onType = onType,
              onRealtimeTalk = {
                if (state.microphonePermissionRequired && !state.realtimeTalk.active && !state.realtimeCapturing) {
                  selectMode(VOICE_HOME_MODE)
                } else {
                  onRealtimeTalk()
                }
              },
            )
          }
        }
      }
    }
    if (showSwipeHint) {
      Text(
        text = stringResource(R.string.swipe_between_voice_modes),
        color = colors.textMuted,
        fontSize = 10.sp,
        fontWeight = FontWeight.SemiBold,
        textAlign = TextAlign.Center,
        modifier =
          Modifier
            .align(Alignment.BottomCenter)
            .padding(bottom = 9.dp),
      )
    }
  }
}

@Composable
private fun ThreadVoiceMode(
  onOpenReply: (WearRealtimeTalkEntry) -> Unit,
  voice: WearVoiceState,
  onType: () -> Unit,
  onRealtimeTalk: () -> Unit,
) {
  val colors = OpenClawWearTheme.colors
  val realtimeActive = voice.realtimeTalk.active || voice.realtimeCapturing
  val thinking = !voice.realtimeStopping && (voice.realtimeThinkingOverride || voice.realtimeTalk.status == WearRealtimeTalkStatus.THINKING)
  val listState = rememberTransformingLazyColumnState()
  val coroutineScope = rememberCoroutineScope()
  val liveVoiceDescription = stringResource(R.string.talk)
  val liveClickLabel = stringResource(if (realtimeActive) R.string.stop_speaking else R.string.speak_to_agent)
  val visibleConversation = voice.realtimeTalk.conversation.takeLast(VISIBLE_REALTIME_ENTRY_COUNT)
  val contentRevision = wearThreadContentRevision(visibleConversation, thinking)
  val latestAnchorIndex = wearThreadLatestAnchorIndex(visibleConversation.size, thinking)
  val followState =
    rememberThreadFollowState(listState, contentRevision, latestAnchorIndex, realtimeActive = realtimeActive)

  Box(modifier = Modifier.fillMaxSize()) {
    TransformingLazyColumn(
      modifier =
        Modifier
          .fillMaxSize()
          .background(colors.canvas),
      state = listState,
      contentPadding = PaddingValues(top = 18.dp, bottom = 52.dp),
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
      if (visibleConversation.isEmpty() && !thinking) {
        item {
          Text(
            text = stringResource(R.string.no_live_conversation),
            color = OpenClawWearTheme.canvasColors.textMuted,
            fontSize = 12.sp,
            lineHeight = 16.sp,
            textAlign = TextAlign.Center,
            modifier = Modifier.padding(horizontal = 30.dp, vertical = 20.dp),
          )
        }
      } else {
        visibleConversation.forEach { entry ->
          item(key = entry.id) {
            MessageBubble(
              role = if (entry.role == WearRealtimeTalkRole.USER) WearChatRole.USER else WearChatRole.ASSISTANT,
              text = entry.text,
              truncated = entry.textTruncated,
              streaming = entry.streaming,
              onOpenReply = { onOpenReply(entry) },
            )
          }
        }
        if (thinking) {
          item(key = "realtime-thinking") {
            WearThreadThinking()
          }
        }
        // Follow a trailing anchor: centering a growing bubble can hide its newly streamed tail.
        item(key = "realtime-thread-end") {
          Spacer(modifier = Modifier.height(1.dp))
        }
      }
    }
    if (followState.value.hasNewContent) {
      NewMessagesAction(
        modifier =
          Modifier
            .align(Alignment.BottomCenter)
            .padding(bottom = 44.dp),
        listState = listState,
        coroutineScope = coroutineScope,
        followState = followState,
        latestAnchorIndex = latestAnchorIndex,
      )
    }
    Row(
      modifier =
        Modifier
          .align(Alignment.BottomCenter)
          .padding(bottom = 4.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Box(
        modifier =
          Modifier
            .width(70.dp)
            .minimumInteractiveComponentSize()
            .background(colors.surfaceRaised, RoundedCornerShape(24.dp))
            .border(1.dp, colors.borderStrong, RoundedCornerShape(24.dp))
            .clickable(
              enabled = voice.inputEnabled && !voice.actionBusy && !realtimeActive,
              onClickLabel = stringResource(R.string.type),
              role = Role.Button,
              onClick = onType,
            ),
        contentAlignment = Alignment.Center,
      ) {
        Text(
          text = stringResource(R.string.type),
          color =
            if (voice.inputEnabled && !voice.actionBusy && !realtimeActive) {
              colors.text
            } else {
              colors.textMuted
            },
          fontSize = 10.sp,
          fontWeight = FontWeight.SemiBold,
        )
      }
      Box(
        modifier =
          Modifier
            .minimumInteractiveComponentSize()
            .background(
              color = if (realtimeActive) colors.voiceAccent else colors.surfaceRaised,
              shape = CircleShape,
            ).border(
              width = 1.dp,
              color = colors.voiceAccent,
              shape = CircleShape,
            ).clickable(
              enabled = realtimeActive || (voice.inputEnabled && !voice.actionBusy),
              onClickLabel = liveClickLabel,
              role = Role.Button,
              onClick = onRealtimeTalk,
            ).semantics {
              contentDescription = liveVoiceDescription
            },
        contentAlignment = Alignment.Center,
      ) {
        MicrophoneGlyph(
          color = if (realtimeActive) colors.onVoiceAccent else colors.text,
          modifier = Modifier.size(18.dp),
        )
      }
    }
  }
}

@Composable
private fun rememberThreadFollowState(
  listState: TransformingLazyColumnState,
  contentRevision: WearThreadContentRevision,
  latestAnchorIndex: Int,
  sessionId: String? = null,
  realtimeActive: Boolean = true,
): MutableState<WearThreadFollowState> {
  val state = remember(sessionId) { mutableStateOf(WearThreadFollowState()) }
  LaunchedEffect(listState, sessionId) {
    snapshotFlow {
      WearThreadViewport(
        atLatest = !listState.canScrollForward,
        scrollingBackward = listState.isScrollInProgress && listState.lastScrolledBackward,
      )
    }.collect { viewport ->
      state.value = nextWearThreadFollowForViewport(state.value, viewport.atLatest, viewport.scrollingBackward)
    }
  }
  LaunchedEffect(sessionId, realtimeActive, contentRevision) {
    val update = nextWearThreadFollowForContent(state.value, contentRevision, realtimeActive)
    state.value = update.state
    if (update.scrollToLatest && latestAnchorIndex >= 0) {
      listState.requestScrollToItem(latestAnchorIndex)
    }
  }
  return state
}

@Composable
private fun NewMessagesAction(
  modifier: Modifier,
  listState: TransformingLazyColumnState,
  followState: MutableState<WearThreadFollowState>,
  latestAnchorIndex: Int,
  coroutineScope: CoroutineScope,
) {
  val colors = OpenClawWearTheme.colors
  Box(
    modifier =
      modifier
        .minimumInteractiveComponentSize()
        .background(colors.voiceAccentSoft, RoundedCornerShape(14.dp))
        .border(1.dp, colors.voiceAccent, RoundedCornerShape(14.dp))
        .clickable(
          role = Role.Button,
          onClickLabel = stringResource(R.string.show_new_messages),
          onClick = {
            followState.value = wearThreadFollowLatest(followState.value)
            if (latestAnchorIndex >= 0) {
              coroutineScope.launch { listState.animateScrollToItem(latestAnchorIndex) }
            }
          },
        ).padding(horizontal = 10.dp, vertical = 5.dp),
    contentAlignment = Alignment.Center,
  ) {
    Text(
      text = stringResource(R.string.new_messages) + " ↓",
      color = colors.voiceAccent,
      fontSize = 10.sp,
      fontWeight = FontWeight.Bold,
    )
  }
}

@Composable
private fun WearThreadThinking() {
  val colors = OpenClawWearTheme.colors
  Box(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(start = 12.dp, end = 28.dp)
        .background(colors.surfaceRaised, RoundedCornerShape(14.dp))
        .border(1.dp, colors.borderStrong, RoundedCornerShape(14.dp))
        .padding(horizontal = 12.dp, vertical = 8.dp),
  ) {
    Text(
      text = stringResource(R.string.thinking) + "…",
      color = colors.textMuted,
      fontSize = 10.sp,
      fontWeight = FontWeight.SemiBold,
    )
  }
}

internal data class WearThreadContentRevision(
  val entryCount: Int,
  val latestEntryId: String?,
  val latestText: String?,
  val latestStreaming: Boolean,
  val thinking: Boolean,
)

internal data class WearThreadFollowState(
  val contentRevision: WearThreadContentRevision? = null,
  val followingLatest: Boolean = true,
  val hasNewContent: Boolean = false,
)

internal data class WearThreadFollowUpdate(
  val state: WearThreadFollowState,
  val scrollToLatest: Boolean,
)

private data class WearThreadViewport(
  val atLatest: Boolean,
  val scrollingBackward: Boolean,
)

internal fun wearThreadContentRevision(
  conversation: List<WearRealtimeTalkEntry>,
  thinking: Boolean,
): WearThreadContentRevision {
  val latest = conversation.lastOrNull()
  return WearThreadContentRevision(
    entryCount = conversation.size,
    latestEntryId = latest?.id,
    latestText = latest?.text,
    latestStreaming = latest?.streaming == true,
    thinking = thinking,
  )
}

internal fun wearChatContentRevision(
  sessionId: String?,
  messages: List<WearChatMessage>,
  streamingText: String?,
  latestAnchorIndex: Int,
): WearThreadContentRevision =
  WearThreadContentRevision(
    entryCount = messages.size,
    latestEntryId = sessionId,
    latestText =
      buildString {
        append(latestAnchorIndex)
        messages.forEach { message ->
          append('\u0000')
          append(message.id)
          append('\u0001')
          append(message.role)
          append('\u0001')
          append(message.timestamp)
          append('\u0001')
          append(message.text)
        }
        append('\u0000')
        append(streamingText)
      },
    latestStreaming = !streamingText.isNullOrBlank(),
    thinking = false,
  )

internal fun wearChatLatestAnchorIndex(
  visibleMessageCount: Int,
  hasStreaming: Boolean,
  canAbort: Boolean,
): Int {
  if (visibleMessageCount == 0 && !hasStreaming) return -1
  return CHAT_FIXED_ITEM_COUNT +
    visibleMessageCount +
    listOf(canAbort, hasStreaming).count { it }
}

internal fun wearThreadLatestAnchorIndex(
  entryCount: Int,
  thinking: Boolean,
): Int = if (entryCount == 0 && !thinking) -1 else entryCount + if (thinking) 1 else 0

internal fun nextWearThreadFollowForContent(
  state: WearThreadFollowState,
  contentRevision: WearThreadContentRevision,
  realtimeActive: Boolean = true,
): WearThreadFollowUpdate {
  if (!realtimeActive) {
    return WearThreadFollowUpdate(
      state = WearThreadFollowState(),
      scrollToLatest = false,
    )
  }
  if (state.contentRevision == contentRevision) {
    return WearThreadFollowUpdate(state = state, scrollToLatest = false)
  }
  return WearThreadFollowUpdate(
    state =
      state.copy(
        contentRevision = contentRevision,
        hasNewContent = !state.followingLatest,
      ),
    scrollToLatest = state.followingLatest,
  )
}

internal fun nextWearThreadFollowForViewport(
  state: WearThreadFollowState,
  atLatest: Boolean,
  scrollingBackward: Boolean,
): WearThreadFollowState =
  when {
    atLatest -> state.copy(followingLatest = true, hasNewContent = false)
    scrollingBackward -> state.copy(followingLatest = false)
    else -> state
  }

internal fun wearThreadFollowLatest(state: WearThreadFollowState): WearThreadFollowState = state.copy(followingLatest = true, hasNewContent = false)

@Composable
private fun MicrophoneGlyph(
  color: Color,
  modifier: Modifier = Modifier,
) {
  Canvas(modifier = modifier) {
    val strokeWidth = size.minDimension * 0.085f
    val stroke =
      Stroke(
        width = strokeWidth,
        cap = StrokeCap.Round,
      )
    drawRoundRect(
      color = color,
      topLeft = Offset(size.width * 0.33f, size.height * 0.08f),
      size = Size(size.width * 0.34f, size.height * 0.52f),
      cornerRadius = CornerRadius(size.width * 0.17f),
      style = stroke,
    )
    drawArc(
      color = color,
      startAngle = 0f,
      sweepAngle = 180f,
      useCenter = false,
      topLeft = Offset(size.width * 0.22f, size.height * 0.26f),
      size = Size(size.width * 0.56f, size.height * 0.5f),
      style = stroke,
    )
    drawLine(
      color = color,
      start = Offset(size.width * 0.5f, size.height * 0.76f),
      end = Offset(size.width * 0.5f, size.height * 0.9f),
      strokeWidth = strokeWidth,
      cap = StrokeCap.Round,
    )
    drawLine(
      color = color,
      start = Offset(size.width * 0.34f, size.height * 0.9f),
      end = Offset(size.width * 0.66f, size.height * 0.9f),
      strokeWidth = strokeWidth,
      cap = StrokeCap.Round,
    )
  }
}

private enum class NotificationRequest { ReplyAlerts, BackgroundLive, Settings }

@Composable
private fun ControlsPage(
  snapshot: WearConversationSnapshot,
  themeMode: WearThemeMode,
  autoSpeak: Boolean,
  backgroundTalk: Boolean,
  backgroundTalkBlocked: Boolean,
  realtimeActive: Boolean,
  notificationsGranted: Boolean,
  actionBusy: Boolean,
  refreshEnabled: Boolean,
  onThemeModeChange: (WearThemeMode) -> Unit,
  onAutoSpeakChange: (Boolean) -> Unit,
  onBackgroundTalkChange: (Boolean) -> Unit,
  onRequestNotifications: () -> Unit,
  onOpenNotificationSettings: () -> Unit,
  onRefresh: () -> Unit,
  onGatewayEnabledChange: (Boolean) -> Unit,
) {
  val gatewayConnected = snapshot.gatewayState == WearGatewayState.CONNECTED
  var notificationRequest by remember { mutableStateOf<NotificationRequest?>(null) }

  notificationRequest?.let { request ->
    val dismiss = { notificationRequest = null }
    AlertDialog(
      visible = true,
      onDismissRequest = dismiss,
      title = { Text(stringResource(R.string.watch_notifications)) },
      text = {
        Text(
          stringResource(R.string.watch_notification_access, stringResource(R.string.notification_channel_name)),
          maxLines = Int.MAX_VALUE,
        )
      },
      confirmButton = {
        AlertDialogDefaults.ConfirmButton(onClick = {
          dismiss()
          if (request == NotificationRequest.Settings) {
            onOpenNotificationSettings()
          } else {
            if (request == NotificationRequest.BackgroundLive) onBackgroundTalkChange(true)
            onRequestNotifications()
          }
        })
      },
      dismissButton = { AlertDialogDefaults.DismissButton(onClick = dismiss) },
    )
  }

  WearPage(pageLabel = stringResource(R.string.controls)) {
    item {
      ConnectionPanel(snapshot = snapshot)
    }
    snapshot.failure?.let { failure ->
      item { InlineError(text = failureDetail(failure)) }
    }
    item {
      SelectionButton(
        title = stringResource(R.string.gateway),
        detail =
          stringResource(
            when {
              !snapshot.gatewayControlsSupported -> R.string.update_required
              gatewayConnected -> R.string.on
              else -> R.string.off
            },
          ),
        selected = gatewayConnected,
        enabled = snapshot.gatewayControlsSupported && !actionBusy,
        onClick = { onGatewayEnabledChange(!gatewayConnected) },
      )
    }
    item {
      ThemeModeSelector(
        themeMode = themeMode,
        onThemeModeChange = onThemeModeChange,
      )
    }
    item {
      SelectionButton(
        title = stringResource(R.string.reply_alerts),
        detail = stringResource(if (notificationsGranted) R.string.open_settings else R.string.enable_alerts),
        selected = false,
        enabled = !actionBusy,
        onClick = {
          if (notificationsGranted) onOpenNotificationSettings() else notificationRequest = NotificationRequest.ReplyAlerts
        },
      )
    }
    if (!notificationsGranted) {
      item {
        SecondaryButton(
          label = stringResource(R.string.open_notification_settings),
          enabled = !actionBusy,
          onClick = { notificationRequest = NotificationRequest.Settings },
        )
      }
    }
    item {
      SelectionButton(
        title = stringResource(R.string.auto_speak),
        detail = stringResource(if (autoSpeak) R.string.on else R.string.off),
        selected = autoSpeak,
        enabled = !actionBusy,
        onClick = { onAutoSpeakChange(!autoSpeak) },
      )
    }
    item {
      SelectionButton(
        title = stringResource(R.string.background_live),
        description = stringResource(R.string.background_live_detail),
        detail =
          stringResource(
            when {
              !backgroundTalk -> R.string.off
              backgroundTalkBlocked -> R.string.background_live_needs_notifications
              else -> R.string.on
            },
          ),
        selected = backgroundTalk && !backgroundTalkBlocked,
        enabled = if (realtimeActive) backgroundTalk else !actionBusy,
        onClick = {
          if (!backgroundTalk && !notificationsGranted) {
            notificationRequest = NotificationRequest.BackgroundLive
          } else {
            onBackgroundTalkChange(!backgroundTalk)
          }
        },
      )
    }
    if (backgroundTalk && backgroundTalkBlocked && notificationsGranted) {
      item {
        SecondaryButton(
          label = stringResource(R.string.open_notification_settings),
          enabled = !actionBusy,
          onClick = onOpenNotificationSettings,
        )
      }
    }
    item {
      PhoneBoundaryPanel()
    }
    item {
      SecondaryButton(
        label = stringResource(R.string.refresh),
        enabled = refreshEnabled,
        onClick = onRefresh,
      )
    }
  }
}

@Composable
private fun AgentPulsePage(
  snapshot: WearConversationSnapshot,
  onRefresh: () -> Unit,
) {
  val pulse = snapshot.agentPulse
  val connected = snapshot.gatewayState == WearGatewayState.CONNECTED
  WearPage(pageLabel = stringResource(R.string.pulse)) {
    if (!connected || pulse == null) {
      item {
        EmptyPanel(
          title = stringResource(if (connected && snapshot.agentPulseLoading) R.string.pulse_loading else R.string.pulse_unavailable),
          detail =
            when {
              !connected -> stringResource(R.string.gateway_offline_detail)
              snapshot.agentPulseLoading -> stringResource(R.string.pulse_loading_detail)
              snapshot.agentPulseFailure != null -> failureDetail(snapshot.agentPulseFailure)
              else -> stringResource(R.string.try_again)
            },
        )
      }
    } else {
      item { AgentPulseSwarmPanel(pulse.swarm) }
      item { AgentPulseApprovalsPanel(pulse.approvals) }
      snapshot.agentPulseFailure?.let { pulseFailure ->
        item { InlineError(text = failureDetail(pulseFailure)) }
      }
    }
    item {
      SecondaryButton(
        label = stringResource(R.string.refresh),
        enabled = !snapshot.agentPulseLoading,
        onClick = onRefresh,
      )
    }
  }
}

@Composable
private fun AgentPulseSwarmPanel(swarm: WearAgentPulseSwarm) {
  val colors = OpenClawWearTheme.colors
  val (status, statusColor) =
    when (swarm.state) {
      WearAgentPulseSwarmState.Active -> stringResource(R.string.pulse_swarm_active) to colors.warning
      WearAgentPulseSwarmState.Idle -> stringResource(R.string.pulse_swarm_idle) to colors.success
      WearAgentPulseSwarmState.Unavailable -> stringResource(R.string.pulse_unavailable) to colors.danger
    }
  Panel {
    AgentPulsePanelHeader(
      title = stringResource(R.string.pulse_swarm),
      status = status,
      statusColor = statusColor,
    )
    if (swarm.state == WearAgentPulseSwarmState.Active) {
      AgentPulseMetricRow(stringResource(R.string.pulse_groups), swarm.groups)
      AgentPulseMetricRow(stringResource(R.string.pulse_running), swarm.running)
      AgentPulseMetricRow(stringResource(R.string.pulse_done), swarm.done)
      AgentPulseMetricRow(stringResource(R.string.pulse_failed), swarm.failed)
      swarm.phases.forEachIndexed { index, phase ->
        Spacer(modifier = Modifier.height(6.dp))
        Text(
          text = stringResource(R.string.pulse_phase, index + 1),
          color = colors.text,
          fontSize = 11.sp,
          fontWeight = FontWeight.SemiBold,
        )
        Text(
          text =
            stringResource(
              R.string.pulse_phase_counts,
              phase.queued,
              phase.running,
              phase.done,
              phase.failed,
              phase.hidden,
            ),
          color = colors.textMuted,
          fontSize = 10.sp,
          lineHeight = 14.sp,
        )
      }
      if (swarm.morePhases == true) {
        Spacer(modifier = Modifier.height(4.dp))
        Text(
          text = stringResource(R.string.pulse_more_phases),
          color = colors.textMuted,
          fontSize = 10.sp,
          lineHeight = 14.sp,
          modifier = Modifier.fillMaxWidth(),
        )
      }
    }
  }
}

@Composable
private fun AgentPulseApprovalsPanel(approvals: WearAgentPulseApprovals) {
  val colors = OpenClawWearTheme.colors
  val (status, statusColor) =
    when (approvals.state) {
      WearAgentPulseApprovalsState.Ready -> stringResource(R.string.pulse_ready) to colors.success
      WearAgentPulseApprovalsState.Refreshing -> stringResource(R.string.pulse_refreshing) to colors.warning
      WearAgentPulseApprovalsState.Unavailable -> stringResource(R.string.pulse_unavailable) to colors.danger
    }
  Panel {
    AgentPulsePanelHeader(
      title = stringResource(R.string.pulse_attention),
      status = status,
      statusColor = statusColor,
    )
    if (approvals.state == WearAgentPulseApprovalsState.Ready) {
      AgentPulseMetricRow(
        label = stringResource(R.string.pulse_pending_requests),
        value = approvals.pending,
      )
    }
  }
}

@Composable
private fun AgentPulsePanelHeader(
  title: String,
  status: String,
  statusColor: Color,
) {
  Text(
    text = title,
    color = OpenClawWearTheme.colors.text,
    fontSize = 15.sp,
    fontWeight = FontWeight.SemiBold,
    modifier = Modifier.fillMaxWidth(),
  )
  Text(
    text = stringResource(R.string.pulse_status, status),
    color = statusColor,
    fontSize = 11.sp,
    fontWeight = FontWeight.SemiBold,
    modifier = Modifier.fillMaxWidth(),
  )
  Spacer(modifier = Modifier.height(6.dp))
}

@Composable
private fun AgentPulseMetricRow(
  label: String,
  value: Int?,
) {
  Row(
    modifier = Modifier.fillMaxWidth(),
    horizontalArrangement = Arrangement.SpaceBetween,
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Text(
      text = label,
      color = OpenClawWearTheme.colors.textMuted,
      fontSize = 11.sp,
      modifier = Modifier.weight(1f),
    )
    Text(
      text = value?.toString() ?: stringResource(R.string.pulse_unknown),
      color = OpenClawWearTheme.colors.text,
      fontSize = 11.sp,
      fontWeight = FontWeight.SemiBold,
    )
  }
}

@Composable
private fun ConnectionStateScreen(
  loading: Boolean,
  failure: WearConversationFailure?,
  onRetry: () -> Unit,
) {
  val colors = OpenClawWearTheme.colors
  val canvasColors = OpenClawWearTheme.canvasColors
  val listState = rememberTransformingLazyColumnState()
  ScreenScaffold(
    scrollState = listState,
    contentPadding = PaddingValues(horizontal = 24.dp),
    edgeButtonSpacing = 8.dp,
    edgeButton = {
      EdgeButton(
        onClick = onRetry,
        enabled = !loading,
        buttonSize = EdgeButtonSize.ExtraSmall,
        colors =
          ButtonDefaults.buttonColors(
            containerColor = colors.surfaceRaised,
            contentColor = colors.text,
            disabledContainerColor = colors.surface,
            disabledContentColor = colors.textMuted,
          ),
      ) {
        Text(text = stringResource(R.string.retry))
      }
    },
  ) { contentPadding ->
    TransformingLazyColumn(
      modifier = Modifier.fillMaxSize().padding(top = 32.dp).clipToBounds(),
      state = listState,
      contentPadding = contentPadding,
      horizontalAlignment = Alignment.CenterHorizontally,
    ) {
      item {
        // The recovery screen has one status, so leave room for its action on small watches.
        Column(
          modifier = Modifier.fillMaxWidth().padding(vertical = 4.dp),
          horizontalAlignment = Alignment.CenterHorizontally,
        ) {
          Text(
            text = stringResource(if (loading) R.string.checking_phone else (failure ?: WearConversationFailure.INTERNAL_ERROR).title),
            color = canvasColors.text,
            fontSize = 17.sp,
            fontWeight = FontWeight.SemiBold,
            textAlign = TextAlign.Center,
          )
          Spacer(modifier = Modifier.height(3.dp))
          Text(
            text = stringResource(if (loading) R.string.reading_conversation else (failure ?: WearConversationFailure.INTERNAL_ERROR).detail),
            color = canvasColors.textMuted,
            fontSize = 12.sp,
            lineHeight = 16.sp,
            textAlign = TextAlign.Center,
          )
        }
      }
    }
  }
}

@Composable
internal fun WearPage(
  pageLabel: String,
  modifier: Modifier = Modifier,
  listState: TransformingLazyColumnState? = null,
  content: WearPageScope.() -> Unit,
) {
  val colors = OpenClawWearTheme.colors
  val resolvedListState = listState ?: rememberTransformingLazyColumnState()
  val transformationSpec = rememberTransformationSpec()
  val configuration = LocalConfiguration.current
  val verticalInset = 32.dp
  val viewportHeight = (configuration.screenHeightDp - 64).coerceAtLeast(0).toFloat()
  val width = configuration.screenWidthDp.toFloat()
  // Shared surfaces have a 12dp side margin. Keep their visible rectangle inside the
  // circular display even with reduced motion, without shortening the reading area further.
  val horizontalInset =
    if (configuration.isScreenRound) {
      (ceil((width - sqrt((width * width - viewportHeight * viewportHeight).coerceAtLeast(0f))) / 2f) + 1f).dp - 12.dp
    } else {
      0.dp
    }
  val layoutDirection = LocalLayoutDirection.current
  ScreenScaffold(scrollState = resolvedListState) { contentPadding ->
    TransformingLazyColumn(
      modifier =
        modifier
          .fillMaxSize()
          .background(colors.canvas)
          // Keep the viewport below the clock even when its first item scrolls away.
          .padding(vertical = verticalInset)
          .clipToBounds(),
      state = resolvedListState,
      contentPadding =
        PaddingValues(
          top = 8.dp,
          bottom = 8.dp,
          start = maxOf(contentPadding.calculateStartPadding(layoutDirection), horizontalInset),
          end = maxOf(contentPadding.calculateEndPadding(layoutDirection), horizontalInset),
        ),
      horizontalAlignment = Alignment.CenterHorizontally,
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      with(WearPageScope(this, transformationSpec)) {
        item { OpenClawHeader(pageLabel = pageLabel) }
        content()
      }
    }
  }
}

internal class WearPageScope(
  private val list: TransformingLazyColumnScope,
  private val transformationSpec: TransformationSpec,
) {
  fun item(
    key: Any? = null,
    content: @Composable () -> Unit,
  ) {
    list.item(key = key) {
      val transformation = SurfaceTransformation(transformationSpec)
      // Custom cards scale as one surface, including their borders and hit targets.
      Column(
        modifier =
          Modifier
            .transformedHeight(this, transformationSpec)
            .graphicsLayer { with(transformation) { applyContainerTransformation() } },
      ) {
        content()
      }
    }
  }
}

@Composable
private fun OpenClawHeader(pageLabel: String) {
  val colors = OpenClawWearTheme.canvasColors
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 18.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
  ) {
    Text(
      text = localizedWearUppercase(stringResource(R.string.app_name)),
      color = colors.text,
      fontSize = 16.sp,
      fontWeight = FontWeight.Bold,
      letterSpacing = 0.4.sp,
      textAlign = TextAlign.Center,
      maxLines = 1,
    )
    Text(
      text = localizedWearUppercase(pageLabel),
      color = colors.textMuted,
      fontSize = 10.sp,
      fontWeight = FontWeight.SemiBold,
      letterSpacing = 1.4.sp,
      textAlign = TextAlign.Center,
    )
  }
}

@Composable
private fun ConversationContextPicker(
  snapshot: WearConversationSnapshot,
  actionBusy: Boolean,
  onOpenContextPicker: () -> Unit,
) {
  ContextPickerOption(
    title =
      stringResource(
        R.string.context_label_value,
        stringResource(R.string.session),
        snapshot.activeSessionTitle ?: stringResource(R.string.current_session),
      ),
    detail =
      stringResource(
        R.string.context_label_value,
        stringResource(R.string.agent),
        selectedAgentName(snapshot),
      ),
    status =
      stringResource(
        R.string.context_label_value,
        stringResource(R.string.model),
        selectedModelName(snapshot),
      ),
    selected = null,
    enabled = !actionBusy,
    onClick = onOpenContextPicker,
  )
}

@Composable
private fun selectedAgentName(snapshot: WearConversationSnapshot): String {
  val agent = snapshot.agents.firstOrNull { it.id == snapshot.activeAgentId }
  return listOfNotNull(agent?.emoji?.takeIf(String::isNotBlank), agent?.name ?: snapshot.activeAgentId ?: stringResource(R.string.agent)).joinToString(" ")
}

@Composable
private fun selectedModelName(snapshot: WearConversationSnapshot): String = snapshot.models.firstOrNull { it.ref == snapshot.selectedModelRef }?.name ?: snapshot.selectedModelRef ?: stringResource(R.string.model)

internal enum class WearContextPicker {
  Agent,
  Session,
  Model,
}

internal fun wearContextPickerAfterClose(picker: WearContextPicker): WearContextPicker? =
  when (picker) {
    WearContextPicker.Agent, WearContextPicker.Model -> WearContextPicker.Session
    WearContextPicker.Session -> null
  }

@Composable
private fun ContextPickerOverlay(
  picker: WearContextPicker,
  snapshot: WearConversationSnapshot,
  actionBusy: Boolean,
  onDismiss: () -> Unit,
  onOpenAgentPicker: () -> Unit,
  onOpenModelPicker: () -> Unit,
  onSelectAgent: (String) -> Unit,
  onSelectSession: (String) -> Unit,
  onSelectModel: (String) -> Unit,
  onSearchSessions: () -> Unit,
  onLoadMoreSessionSearch: () -> Unit,
  onSearchModels: () -> Unit,
) {
  BackHandler(onBack = onDismiss)
  val pageLabel =
    when (picker) {
      WearContextPicker.Agent -> stringResource(R.string.agent)
      WearContextPicker.Session -> stringResource(R.string.session)
      WearContextPicker.Model -> stringResource(R.string.model)
    }
  WearPage(pageLabel = pageLabel, modifier = Modifier.selectableGroup()) {
    fun searchControls(
      @StringRes label: Int,
      query: String?,
      onClick: () -> Unit,
    ) {
      item {
        SecondaryButton(label = stringResource(label), enabled = !actionBusy, onClick = onClick)
      }
      query?.let { item { PickerQueryLabel(query = it) } }
    }

    item {
      SecondaryButton(
        label = stringResource(R.string.close),
        enabled = true,
        onClick = onDismiss,
      )
    }
    if (picker == WearContextPicker.Session) {
      item {
        Panel {
          ContextPickerRow(
            label = stringResource(R.string.agent),
            value = selectedAgentName(snapshot),
            onClick = onOpenAgentPicker.takeIf { snapshot.agentControlsSupported && !actionBusy },
          )
          ContextPickerDivider()
          ContextPickerRow(
            label = stringResource(R.string.model),
            value = selectedModelName(snapshot),
            onClick = onOpenModelPicker.takeIf { snapshot.modelControlsSupported && !actionBusy },
          )
        }
      }
      if (snapshot.sessionSearchSupported) {
        searchControls(R.string.search_sessions, snapshot.sessionSearchQuery, onSearchSessions)
      }
    }
    if (picker == WearContextPicker.Model && snapshot.modelSearchSupported) {
      searchControls(R.string.search_models, snapshot.modelSearchQuery, onSearchModels)
    }
    when (picker) {
      WearContextPicker.Agent -> {
        snapshot.agents.forEach { agent ->
          item(key = "agent:${agent.id}") {
            ContextPickerOption(
              title = listOfNotNull(agent.emoji?.takeIf(String::isNotBlank), agent.name).joinToString(" "),
              detail = agent.id,
              status = null,
              selected = agent.id == snapshot.activeAgentId,
              enabled = !actionBusy,
              onClick = { onSelectAgent(agent.id) },
            )
          }
        }
      }

      WearContextPicker.Session -> {
        val sessions =
          if (snapshot.sessionSearchQuery == null) snapshot.sessions else snapshot.sessionSearchResults
        if (sessions.isEmpty()) {
          item { PickerEmptyResult() }
        }
        sessions.forEach { session ->
          item(key = "session:${session.id}") {
            val status =
              listOfNotNull(
                stringResource(R.string.active_on_phone).takeIf { session.activeOnPhone },
                stringResource(R.string.open_on_watch).takeIf { session.openOnWatch },
              ).joinToString(" / ").takeIf(String::isNotEmpty)
            ContextPickerOption(
              title = session.title ?: stringResource(R.string.current_session),
              detail = null,
              status = status,
              selected = session.openOnWatch,
              enabled = !actionBusy,
              onClick = { onSelectSession(session.id) },
            )
          }
        }
        if (
          snapshot.sessionSearchSupported &&
          snapshot.sessionSearchQuery != null &&
          snapshot.sessionSearchHasMore
        ) {
          item {
            SecondaryButton(
              label = stringResource(R.string.load_more),
              enabled = !actionBusy,
              onClick = onLoadMoreSessionSearch,
            )
          }
        }
      }

      WearContextPicker.Model -> {
        if (!snapshot.sessionModelCatalogSupported) {
          item { InlineError(text = stringResource(R.string.model_catalog_update_required)) }
        } else if (snapshot.modelCatalogRefreshFailed) {
          item { InlineError(text = stringResource(R.string.model_catalog_refresh_failed)) }
        }
        val models =
          if (snapshot.modelSearchQuery == null) snapshot.models else snapshot.modelSearchResults
        if (snapshot.sessionModelCatalogSupported && models.isEmpty()) {
          item { PickerEmptyResult() }
        }
        models.forEach { model ->
          item(key = "model:${model.ref}") {
            ContextPickerOption(
              title = model.name,
              detail = model.ref,
              status = null,
              selected = model.ref == snapshot.selectedModelRef,
              enabled = !actionBusy,
              onClick = { onSelectModel(model.ref) },
            )
          }
        }
      }
    }
  }
}

@Composable
private fun PickerQueryLabel(query: String) {
  Text(
    text = query,
    modifier = Modifier.padding(horizontal = 12.dp),
    color = OpenClawWearTheme.canvasColors.textMuted,
    fontSize = 11.sp,
    maxLines = 1,
    overflow = TextOverflow.Ellipsis,
  )
}

@Composable
private fun PickerEmptyResult() {
  Text(
    text = stringResource(R.string.no_matches),
    modifier = Modifier.padding(horizontal = 12.dp),
    color = OpenClawWearTheme.canvasColors.textMuted,
    fontSize = 12.sp,
    textAlign = TextAlign.Center,
  )
}

@Composable
private fun ContextPickerOption(
  title: String,
  detail: String?,
  status: String?,
  selected: Boolean?, // null is the highlighted context-navigation card, not a choice.
  enabled: Boolean,
  onClick: () -> Unit,
) {
  val colors = OpenClawWearTheme.canvasColors
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp)
        .then(
          if (selected == null) {
            Modifier.clickable(enabled = enabled, role = Role.Button, onClick = onClick)
          } else {
            Modifier.selectable(selected = selected, enabled = enabled, role = Role.RadioButton, onClick = onClick)
          },
        ).border(
          width = 1.dp,
          color = if (selected != false) colors.primary else colors.border,
          shape = RoundedCornerShape(14.dp),
        ).padding(horizontal = 12.dp, vertical = 9.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
  ) {
    Text(
      text = title,
      color = if (enabled) colors.text else colors.textMuted,
      fontSize = 12.sp,
      fontWeight = FontWeight.SemiBold,
      textAlign = TextAlign.Center,
      maxLines = 2,
      overflow = TextOverflow.Ellipsis,
    )
    detail?.takeIf(String::isNotBlank)?.let {
      Text(
        text = it,
        color = colors.textMuted,
        fontSize = 11.sp,
        textAlign = TextAlign.Center,
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
      )
    }
    status?.let {
      Text(
        text = it,
        color = colors.primary,
        fontSize = 11.sp,
        fontWeight = FontWeight.Bold,
        textAlign = TextAlign.Center,
      )
    }
  }
}

@Composable
private fun Caption(
  text: String,
  color: Color,
  maxLines: Int = LocalTextConfiguration.current.maxLines,
) {
  Text(
    text = localizedWearUppercase(text),
    color = color,
    fontSize = 10.sp,
    fontWeight = FontWeight.Bold,
    letterSpacing = 0.8.sp,
    maxLines = maxLines,
  )
}

@Composable
private fun ContextPickerRow(
  label: String,
  value: String,
  onClick: (() -> Unit)?,
) {
  val colors = OpenClawWearTheme.colors
  val enabled = onClick != null
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .clickable(
          enabled = enabled,
          role = Role.Button,
          onClick = { onClick?.invoke() },
        ).padding(vertical = 7.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
  ) {
    Caption(text = label, color = colors.textMuted, maxLines = 1)
    Text(
      text = value,
      color = if (enabled) colors.text else colors.textMuted,
      fontSize = 12.sp,
      fontWeight = FontWeight.SemiBold,
      textAlign = TextAlign.Center,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
  }
}

@Composable
private fun ContextPickerDivider() {
  Box(
    modifier =
      Modifier
        .fillMaxWidth()
        .height(1.dp)
        .background(OpenClawWearTheme.colors.borderStrong.copy(alpha = 0.45f)),
  )
}

@Composable
private fun ConversationStatus(
  interaction: WearInteractionState,
  speaking: Boolean,
  gatewayConnected: Boolean,
) {
  val colors = OpenClawWearTheme.colors
  val (label, color) =
    when {
      speaking -> stringResource(R.string.speaking) to colors.success
      interaction == WearInteractionState.LISTENING -> stringResource(R.string.listening) to colors.danger
      interaction == WearInteractionState.TYPING -> stringResource(R.string.typing) to colors.warning
      interaction == WearInteractionState.SENDING -> stringResource(R.string.sending) to colors.warning
      interaction == WearInteractionState.AGENT_WORKING -> stringResource(R.string.agent_working) to colors.warning
      interaction == WearInteractionState.ERROR -> stringResource(R.string.error) to colors.danger
      gatewayConnected -> stringResource(R.string.ready) to colors.success
      else -> stringResource(R.string.gateway_offline) to colors.danger
    }
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp)
        .background(colors.surface, RoundedCornerShape(12.dp))
        .border(1.dp, colors.borderStrong, RoundedCornerShape(12.dp))
        .padding(horizontal = 12.dp, vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    Box(
      modifier =
        Modifier
          .size(8.dp)
          .background(color, CircleShape),
    )
    Spacer(modifier = Modifier.size(7.dp))
    Text(
      text = label,
      color = colors.text,
      fontSize = 12.sp,
      fontWeight = FontWeight.SemiBold,
    )
  }
}

@Composable
private fun MessageBubble(
  role: WearChatRole,
  text: String,
  truncated: Boolean,
  streaming: Boolean = false,
  onOpenReply: () -> Unit,
) {
  val colors = OpenClawWearTheme.colors
  val isUser = role == WearChatRole.USER
  val background =
    when (role) {
      WearChatRole.USER -> colors.surfacePressed
      WearChatRole.ASSISTANT -> colors.surfaceRaised
      WearChatRole.SYSTEM -> colors.surface
    }
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(
          start = if (isUser) 28.dp else 12.dp,
          end = if (isUser) 12.dp else 28.dp,
        ).background(background, RoundedCornerShape(14.dp))
        .border(
          width = 1.dp,
          color = colors.borderStrong,
          shape = RoundedCornerShape(14.dp),
        ).padding(horizontal = 12.dp, vertical = 9.dp),
  ) {
    Caption(
      text =
        stringResource(
          when (role) {
            WearChatRole.USER -> R.string.you
            WearChatRole.ASSISTANT -> R.string.agent
            WearChatRole.SYSTEM -> R.string.system
          },
        ),
      color = if (isUser) colors.text.copy(alpha = 0.72f) else colors.textMuted,
    )
    ReplyPreview(text = text, truncated = truncated, onOpen = onOpenReply.takeIf { role == WearChatRole.ASSISTANT })
    if (streaming) {
      Text(
        text = localizedWearUppercase(stringResource(R.string.live)),
        color = colors.warning,
        fontSize = 10.sp,
        fontWeight = FontWeight.Bold,
      )
    }
  }
}

@Composable
private fun StreamingBubble(text: String) {
  val colors = OpenClawWearTheme.colors
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp)
        .background(colors.surfaceRaised, RoundedCornerShape(14.dp))
        .border(1.dp, colors.warning, RoundedCornerShape(14.dp))
        .padding(horizontal = 12.dp, vertical = 9.dp),
  ) {
    Caption(text = stringResource(R.string.agent_working), color = colors.warning)
    Text(
      text = text,
      color = colors.text,
      fontSize = 13.sp,
      lineHeight = 17.sp,
      maxLines = 8,
      overflow = TextOverflow.Ellipsis,
    )
    Text(text = stringResource(R.string.reply_stream_preview), color = colors.textMuted, fontSize = 12.sp)
  }
}

@Composable
private fun ConnectionPanel(snapshot: WearConversationSnapshot) {
  val connected = snapshot.gatewayState == WearGatewayState.CONNECTED
  val colors = OpenClawWearTheme.colors
  Panel {
    Row(verticalAlignment = Alignment.CenterVertically) {
      Box(
        modifier =
          Modifier
            .size(8.dp)
            .background(
              if (connected) colors.success else colors.danger,
              CircleShape,
            ),
      )
      Spacer(modifier = Modifier.size(7.dp))
      Caption(text = stringResource(R.string.connection), color = colors.textMuted)
    }
    Spacer(modifier = Modifier.height(5.dp))
    Text(
      text = stringResource(if (connected) R.string.gateway_connected else R.string.gateway_offline),
      color = colors.text,
      fontSize = 17.sp,
      fontWeight = FontWeight.SemiBold,
    )
    Text(
      text = stringResource(R.string.phone_ready),
      color = colors.textMuted,
      fontSize = 12.sp,
    )
  }
}

@Composable
private fun PhoneBoundaryPanel() {
  Panel {
    Caption(text = stringResource(R.string.security_boundary), color = OpenClawWearTheme.colors.textMuted)
    Spacer(modifier = Modifier.height(5.dp))
    Text(
      text = stringResource(R.string.phone_controlled),
      color = OpenClawWearTheme.colors.text,
      fontSize = 17.sp,
      fontWeight = FontWeight.SemiBold,
    )
    Text(
      text = stringResource(R.string.phone_controlled_detail),
      color = OpenClawWearTheme.colors.textMuted,
      fontSize = 12.sp,
      lineHeight = 16.sp,
    )
  }
}

@Composable
private fun ThemeModeSelector(
  themeMode: WearThemeMode,
  onThemeModeChange: (WearThemeMode) -> Unit,
) {
  val colors = OpenClawWearTheme.colors
  val shape = RoundedCornerShape(12.dp)
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp),
  ) {
    Text(
      text = localizedWearUppercase(stringResource(R.string.appearance)),
      color = OpenClawWearTheme.canvasColors.textMuted,
      fontSize = 10.sp,
      fontWeight = FontWeight.SemiBold,
      letterSpacing = 1.sp,
      modifier = Modifier.padding(start = 4.dp, bottom = 4.dp),
    )
    Row(
      modifier =
        Modifier
          .fillMaxWidth()
          .background(colors.surface, shape)
          .border(width = 1.dp, color = colors.borderStrong, shape = shape)
          .padding(3.dp),
    ) {
      WearThemeMode.entries.forEach { mode ->
        key(mode) {
          val selected = themeMode == mode
          Box(
            modifier =
              Modifier
                .weight(1f)
                .minimumInteractiveComponentSize()
                .background(
                  color = if (selected) colors.primary else Color.Transparent,
                  shape = RoundedCornerShape(9.dp),
                ).selectable(
                  selected = selected,
                  onClick = { onThemeModeChange(mode) },
                  role = Role.RadioButton,
                ),
            contentAlignment = Alignment.Center,
          ) {
            Text(
              text = stringResource(if (mode == WearThemeMode.Dark) R.string.theme_dark else R.string.theme_light),
              color = if (selected) colors.primaryText else colors.textMuted,
              fontSize = 12.sp,
              fontWeight = FontWeight.SemiBold,
              textAlign = TextAlign.Center,
              modifier = Modifier.padding(horizontal = 8.dp),
            )
          }
        }
      }
    }
  }
}

@Composable
private fun SelectionButton(
  title: String,
  detail: String,
  selected: Boolean,
  enabled: Boolean,
  description: String? = null,
  onClick: () -> Unit,
) {
  val colors = OpenClawWearTheme.colors
  Button(
    onClick = onClick,
    enabled = enabled,
    colors =
      ButtonDefaults.buttonColors(
        containerColor = if (selected) colors.primary else colors.surfaceRaised,
        contentColor = if (selected) colors.primaryText else colors.text,
        disabledContainerColor =
          if (selected) colors.primary else colors.surface,
        disabledContentColor =
          if (selected) colors.primaryText else colors.textMuted,
      ),
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp)
        .border(
          width = 1.dp,
          color =
            when {
              selected -> colors.primary
              enabled -> colors.borderStrong
              else -> colors.border
            },
          shape = RoundedCornerShape(26.dp),
        ),
    label = {
      Column(modifier = Modifier.fillMaxWidth()) {
        Text(
          text = title,
          fontSize = 14.sp,
          fontWeight = FontWeight.SemiBold,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        Text(
          text = detail,
          fontSize = 10.sp,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
        if (description != null) {
          Text(text = description, fontSize = 11.sp, lineHeight = 13.sp, maxLines = Int.MAX_VALUE)
        }
      }
    },
  )
}

@Composable
internal fun WearButton(
  label: String,
  enabled: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  primary: Boolean = false,
) {
  val colors = OpenClawWearTheme.colors
  Button(
    onClick = onClick,
    enabled = enabled,
    colors =
      ButtonDefaults.buttonColors(
        containerColor = if (primary) colors.primary else colors.surfaceRaised,
        contentColor = if (primary) colors.primaryText else colors.text,
        disabledContainerColor = colors.surface,
        disabledContentColor = colors.textMuted,
      ),
    modifier = modifier,
    label = {
      Text(
        text = label,
        modifier = Modifier.fillMaxWidth(),
        fontWeight = if (primary) FontWeight.SemiBold else null,
        textAlign = TextAlign.Center,
      )
    },
  )
}

@Composable
internal fun SecondaryButton(
  label: String,
  enabled: Boolean,
  onClick: () -> Unit,
) {
  val colors = OpenClawWearTheme.colors
  WearButton(
    label = label,
    onClick = onClick,
    enabled = enabled,
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp)
        .border(
          width = 1.dp,
          color = if (enabled) colors.borderStrong else colors.border,
          shape = RoundedCornerShape(26.dp),
        ),
  )
}

@Composable
private fun EmptyPanel(
  title: String,
  detail: String,
) {
  Panel {
    Text(
      text = title,
      color = OpenClawWearTheme.colors.text,
      fontSize = 17.sp,
      fontWeight = FontWeight.SemiBold,
      textAlign = TextAlign.Center,
      modifier = Modifier.fillMaxWidth(),
    )
    Spacer(modifier = Modifier.height(3.dp))
    Text(
      text = detail,
      color = OpenClawWearTheme.colors.textMuted,
      fontSize = 12.sp,
      lineHeight = 16.sp,
      textAlign = TextAlign.Center,
      modifier = Modifier.fillMaxWidth(),
    )
  }
}

@Composable
private fun InlineError(text: String) {
  val colors = OpenClawWearTheme.canvasColors
  Text(
    text = text,
    color = colors.danger,
    fontSize = 12.sp,
    lineHeight = 16.sp,
    textAlign = TextAlign.Center,
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 18.dp),
    maxLines = 4,
    overflow = TextOverflow.Ellipsis,
  )
}

@Composable
private fun Panel(content: @Composable ColumnScope.() -> Unit) {
  val colors = OpenClawWearTheme.colors
  Column(
    modifier =
      Modifier
        .fillMaxWidth()
        .padding(horizontal = 12.dp)
        .background(colors.surfaceRaised, RoundedCornerShape(12.dp))
        .border(
          width = 1.dp,
          color = colors.borderStrong,
          shape = RoundedCornerShape(12.dp),
        ).padding(horizontal = 14.dp, vertical = 12.dp),
    content = content,
  )
}

@Composable
private fun failureDetail(failure: WearConversationFailure?): String = stringResource((failure ?: WearConversationFailure.INTERNAL_ERROR).detail)

private const val CHAT_FIXED_ITEM_COUNT = 2
private const val VISIBLE_MESSAGE_COUNT = 8
private const val VISIBLE_REALTIME_ENTRY_COUNT = 6
