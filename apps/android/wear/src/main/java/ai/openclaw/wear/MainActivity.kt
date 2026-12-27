package ai.openclaw.wear

import ai.openclaw.wear.shared.WearRealtimeTalkRole
import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.app.RemoteInput
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.speech.RecognizerIntent
import android.view.HapticFeedbackConstants
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.core.content.ContextCompat
import androidx.core.net.toUri
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.wear.compose.material3.AlertDialog
import androidx.wear.compose.material3.AlertDialogDefaults
import androidx.wear.compose.material3.AppScaffold
import androidx.wear.compose.material3.Text
import androidx.wear.input.RemoteInputIntentHelper
import kotlinx.coroutines.delay
import java.util.Locale

internal const val extraWearLaunchTarget = "openclaw.wear.launchTarget"

internal enum class WearLaunchTarget(
  val rawValue: String,
  val initialPage: WearHomePage,
) {
  Chat("chat", WearHomePage.Chat),
  ChooseChat("choose-chat", WearHomePage.Chat),
  Voice("voice", WearHomePage.Voice),
  ;

  companion object {
    fun fromRawValue(raw: String?): WearLaunchTarget = entries.firstOrNull { target -> target.rawValue == raw?.trim()?.lowercase() } ?: Chat
  }
}

// Launched as the watch's default assistant: open the live Talk page.
internal fun parseWearLaunchTarget(intent: Intent?): WearLaunchTarget =
  when (intent?.action) {
    Intent.ACTION_ASSIST, Intent.ACTION_VOICE_COMMAND -> WearLaunchTarget.Voice
    else -> WearLaunchTarget.fromRawValue(intent?.getStringExtra(extraWearLaunchTarget))
  }

internal fun consumeWearLaunchTarget(intent: Intent?): WearLaunchTarget =
  parseWearLaunchTarget(intent).also {
    intent?.removeExtra(extraWearLaunchTarget)
    if (intent?.action == Intent.ACTION_ASSIST || intent?.action == Intent.ACTION_VOICE_COMMAND) intent.action = Intent.ACTION_MAIN
  }

internal data class WearNavigationRequest(
  val id: Int,
  val target: WearLaunchTarget,
)

internal data class WearLaunchState(
  val initialTarget: WearLaunchTarget = WearLaunchTarget.Chat,
  val navigationRequest: WearNavigationRequest? = null,
  val nextRequestId: Int = 0,
) {
  fun next(intent: Intent?): WearLaunchState = navigate(consumeWearLaunchTarget(intent))

  fun navigate(target: WearLaunchTarget): WearLaunchState {
    val requestId = nextRequestId + 1
    return copy(
      navigationRequest = WearNavigationRequest(id = requestId, target = target),
      nextRequestId = requestId,
    )
  }

  fun handled(requestId: Int): WearLaunchState = if (navigationRequest?.id == requestId) copy(navigationRequest = null) else this

  companion object {
    fun initial(intent: Intent?): WearLaunchState {
      val target = consumeWearLaunchTarget(intent)
      val initial = WearLaunchState(initialTarget = target)
      return if (target == WearLaunchTarget.ChooseChat) initial.navigate(target) else initial
    }
  }
}

internal fun shouldRecreateForScreenshotMode(
  currentScene: WearScreenshotScene?,
  intent: Intent?,
  screenshotModeEnabled: Boolean,
): Boolean =
  screenshotModeEnabled &&
    (currentScene != null || parseWearScreenshotModeIntent(intent) != null)

class MainActivity : ComponentActivity() {
  private val viewModel: WearViewModel by viewModels()
  private var screenshotScene: WearScreenshotScene? = null
  private var launchState by mutableStateOf(WearLaunchState())

  private val screenshotModeEnabled: Boolean
    get() = applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0

  override fun onCreate(savedInstanceState: Bundle?) {
    installSplashScreen()
    super.onCreate(savedInstanceState)
    if (screenshotModeEnabled) {
      screenshotScene = parseWearScreenshotModeIntent(intent)
    }
    launchState = WearLaunchState.initial(intent)
    openNotificationSession(intent)
    setContent {
      val scene = screenshotScene
      if (scene == null) {
        OpenClawWearApp(
          viewModel = viewModel,
          settingsStore = remember { WearSettingsStore(applicationContext) },
          speaker = remember { WearReplySpeaker(applicationContext) },
          initialPage = launchState.initialTarget.initialPage,
          navigationRequest = launchState.navigationRequest,
          onMessageSubmitted = { launchState = launchState.navigate(WearLaunchTarget.Chat) },
          onNavigationRequestHandled = { requestId ->
            launchState = launchState.handled(requestId)
          },
        )
      } else {
        OpenClawWearScreenshotApp(scene)
      }
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    if (shouldRecreateForScreenshotMode(screenshotScene, intent, screenshotModeEnabled)) {
      recreate()
      return
    }
    launchState = launchState.next(intent)
    openNotificationSession(intent)
  }

  private fun openNotificationSession(intent: Intent?) {
    val sessionKey = intent?.getStringExtra(EXTRA_SESSION_KEY)?.takeIf { it.isNotBlank() }
    val phoneNodeId = intent?.getStringExtra(EXTRA_PHONE_NODE_ID)?.takeIf { it.isNotBlank() }
    val gatewayRoute = intent?.getStringExtra(EXTRA_GATEWAY_ROUTE)?.takeIf { it.isNotBlank() }
    val inputId = intent?.getStringExtra(EXTRA_INPUT_ID)
    intent?.removeExtra(EXTRA_SESSION_KEY)
    intent?.removeExtra(EXTRA_PHONE_NODE_ID)
    intent?.removeExtra(EXTRA_GATEWAY_ROUTE)
    intent?.removeExtra(EXTRA_INPUT_ID)
    if (sessionKey != null && phoneNodeId != null && gatewayRoute != null) {
      viewModel.openNotificationSession(sessionKey, phoneNodeId, gatewayRoute, inputId)
    }
  }

  override fun onStart() {
    super.onStart()
    if (screenshotScene == null) {
      (application as WearApplication).onActivityStarted()
    }
  }

  override fun onStop() {
    if (screenshotScene == null) {
      (application as WearApplication).onActivityStopped()
    }
    super.onStop()
  }
}

private data class AwaitedReply(
  val sessionKey: String,
  val runId: String,
  val previousAssistantKey: String?,
)

@Composable
internal fun OpenClawWearApp(
  viewModel: WearViewModel,
  settingsStore: WearSettingsStore,
  speaker: WearReplySpeaker,
  initialPage: WearHomePage = WearHomePage.Chat,
  navigationRequest: WearNavigationRequest? = null,
  onNavigationRequestHandled: (Int) -> Unit = {},
  onMessageSubmitted: () -> Unit = {},
) {
  val state = viewModel.state.collectAsState().value
  val snapshot = state.toConversationSnapshot()
  val speaking by speaker.isSpeaking.collectAsState()
  val speechFailed by speaker.failed.collectAsState()
  val view = LocalView.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val activity = LocalActivity.current
  val initialSettings = remember(settingsStore) { settingsStore.read() }
  var interaction by remember(state.draftTarget) { mutableStateOf(WearInteractionState.READY) }
  var themeMode by remember { mutableStateOf(initialSettings.themeMode) }
  var autoSpeak by remember { mutableStateOf(initialSettings.autoSpeak) }
  var backgroundTalk by remember { mutableStateOf(initialSettings.backgroundTalk) }
  val backgroundTalkReady by viewModel.backgroundTalkReady.collectAsState()
  var backgroundTalkBlocked by remember { mutableStateOf(!viewModel.backgroundTalkNotificationVisible()) }

  fun hasNotificationPermission(): Boolean =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      ContextCompat.checkSelfPermission(view.context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
    } else {
      view.context.getSystemService(NotificationManager::class.java).areNotificationsEnabled()
    }

  var notificationsGranted by remember { mutableStateOf(hasNotificationPermission()) }
  var microphoneGranted by remember {
    mutableStateOf(ContextCompat.checkSelfPermission(view.context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
  }
  var microphoneDenied by remember { mutableStateOf(false) }
  var microphoneSettingsRequired by remember { mutableStateOf(false) }
  var awaitingReply by remember(state.draftTarget) { mutableStateOf<AwaitedReply?>(null) }
  var previousRealtimeSnapshot by remember { mutableStateOf(snapshot) }
  var realtimeThinkingTurnId by remember { mutableStateOf<String?>(null) }
  val speakPrompt = stringResource(R.string.speak_to_agent)
  val messageLabel = stringResource(R.string.message)
  val messageTitle = stringResource(R.string.message_agent)
  val sendLabel = stringResource(R.string.send)
  val sessionSearchTitle = stringResource(R.string.search_sessions_title)
  val modelSearchTitle = stringResource(R.string.search_models_title)
  val searchLabel = stringResource(R.string.search)

  val drafts by viewModel.drafts.collectAsState()
  val target = state.draftTarget
  val draft = drafts[target]
  val pending = state.pendingReply
  val retryAttempt = draft?.attempt?.takeIf { pending == null || (pending.retryable && pending.runId == it.idempotencyKey) }

  LaunchedEffect(state.draftNotice) {
    if (state.draftNotice == WearDraftNotice.Sent) onMessageSubmitted()
  }

  fun cancelInput() {
    viewModel.finishInput()
    interaction = WearInteractionState.READY
  }

  fun submitMessage(
    origin: WearDraftTarget?,
    message: String,
    recoveryDraft: WearComposerDraft? = null,
  ) {
    interaction = WearInteractionState.READY
    val previous = awaitingReply
    val admitted =
      viewModel.sendReply(
        origin,
        message,
        recoveryDraft,
        onOriginalRestored = { runId -> awaitingReply = previous?.takeIf { it.runId == runId } },
      ) { runId ->
        awaitingReply =
          origin?.let {
            AwaitedReply(
              it.sessionKey,
              runId,
              viewModel.state.value
                .toConversationSnapshot()
                .latestAssistantMessage()
                ?.stableKey(),
            )
          }
        interaction = WearInteractionState.SENDING
        speaker.stop()
        onMessageSubmitted()
      }
    if (!admitted) view.performHapticFeedback(HapticFeedbackConstants.REJECT)
  }

  val speechLauncher =
    rememberTextInputLauncher(
      onText = { submitMessage(viewModel.finishInput(it), it) },
      onCanceled = ::cancelInput,
      readText = { it.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull() },
    )
  val textLauncher =
    rememberTextInputLauncher(
      onText = { submitMessage(viewModel.finishInput(it), it) },
      onCanceled = ::cancelInput,
    )
  val sessionSearchLauncher = rememberTextInputLauncher(onText = viewModel::searchSessions)
  val modelSearchLauncher = rememberTextInputLauncher(onText = viewModel::searchModels)

  fun leaveConversationContext() {
    awaitingReply = null
    interaction = WearInteractionState.READY
    speaker.stop()
  }

  val audioPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      microphoneGranted = granted
      // Permission availability is not recording intent. A fresh tap starts Talk,
      // including after Settings or a dialog that outlived its conversation.
      microphoneDenied = !granted
      microphoneSettingsRequired = !granted && activity?.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) == false
      if (!granted) view.performHapticFeedback(HapticFeedbackConstants.REJECT)
    }

  fun refreshNotifications(granted: Boolean) {
    if (!lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return
    val wasBlocked = !notificationsGranted || backgroundTalkBlocked
    notificationsGranted = granted
    backgroundTalkBlocked = !viewModel.backgroundTalkNotificationVisible()
    if (wasBlocked && granted && !backgroundTalkBlocked) viewModel.refreshBackgroundTalk()
  }

  fun openNotificationSettings() {
    if (activity != null) {
      WearReplyNotifier(activity).ensureChannel()
      val notificationSettings =
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
          .putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
      try {
        activity.startActivity(notificationSettings)
      } catch (_: ActivityNotFoundException) {
        activity.startActivity(
          Intent(
            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
            "package:${activity.packageName}".toUri(),
          ),
        )
      }
    }
  }

  val notificationPermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission(), ::refreshNotifications)

  DisposableEffect(lifecycleOwner, view.context) {
    val observer =
      LifecycleEventObserver { _, event ->
        if (event == Lifecycle.Event.ON_RESUME) {
          val wasGranted = microphoneGranted
          microphoneGranted = ContextCompat.checkSelfPermission(view.context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
          if (microphoneGranted) {
            microphoneDenied = false
            microphoneSettingsRequired = false
          } else if (microphoneDenied || wasGranted) {
            microphoneDenied = true
            microphoneSettingsRequired = activity?.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO) == false
          }
          refreshNotifications(hasNotificationPermission())
        }
        if (event == Lifecycle.Event.ON_PAUSE) {
          viewModel.cancelPendingRealtimeTalkStart()
        }
        if (event == Lifecycle.Event.ON_STOP) {
          speaker.stop()
          viewModel.suspendRealtimeTalk()
        }
      }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
  }

  val realtimeLive = state.realtimeTalk.active || state.realtimeCapturing
  val holdDisplay = realtimeLive && !retainBackgroundTalk(backgroundTalk, realtimeLive, backgroundTalkReady)
  DisposableEffect(view, holdDisplay) {
    view.keepScreenOn = holdDisplay
    onDispose { view.keepScreenOn = false }
  }

  fun toggleRealtimeTalk() {
    if (state.talkBusy || state.controlBusy) return
    if (state.realtimeTalk.active || state.realtimeCapturing) {
      viewModel.stopRealtimeTalk()
      return
    }
    if (!state.connected || state.selectedSession == null) return
    if (
      ContextCompat.checkSelfPermission(view.context, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED
    ) {
      speaker.stop()
      if (!lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return
      microphoneGranted = ContextCompat.checkSelfPermission(view.context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
      if (!microphoneGranted) {
        microphoneDenied = true
        return
      }
      microphoneDenied = false
      viewModel.startRealtimeTalk()
    } else {
      audioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
    }
  }

  LaunchedEffect(state.phoneNodeId, state.activeAgentId, state.selectedSession?.key, state.selectedSession?.gatewayRoute, state.connected) {
    speaker.stop()
  }

  WearReplyCompletionEffect(
    state = state,
    snapshot = snapshot,
    awaitingReplySessionId = awaitingReply?.sessionKey,
    awaitingReplyRunId = awaitingReply?.runId,
    expectedAssistantKey = awaitingReply?.previousAssistantKey,
  ) { reply ->
    awaitingReply = null
    interaction = WearInteractionState.READY
    if (reply != null) {
      view.performHapticFeedback(HapticFeedbackConstants.CONFIRM)
      if (autoSpeak && lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) speaker.speak(reply.text)
    }
  }

  LaunchedEffect(snapshot?.realtimeTalk) {
    val next = snapshot
    realtimeThinkingTurnId =
      if (next == null) {
        null
      } else {
        nextRealtimeThinkingTurnId(previousRealtimeSnapshot, next, realtimeThinkingTurnId)
      }
    previousRealtimeSnapshot = next
  }
  LaunchedEffect(realtimeThinkingTurnId) {
    val turnId = realtimeThinkingTurnId ?: return@LaunchedEffect
    delay(MINIMUM_REALTIME_THINKING_VISIBLE_MILLIS)
    if (realtimeThinkingTurnId == turnId) {
      realtimeThinkingTurnId = null
    }
  }

  DisposableEffect(speaker) {
    onDispose(speaker::shutdown)
  }

  val failure =
    state.conversationFailure
      ?: WearConversationFailure.PHONE_UNAVAILABLE.takeIf {
        state.phoneNodeId == null && !state.loading
      }
  val resolvedInteraction =
    when {
      state.conversationFailure != null || speechFailed -> WearInteractionState.ERROR
      state.sending -> WearInteractionState.SENDING
      state.hasActiveStream || state.pendingReply?.retryable == false -> WearInteractionState.AGENT_WORKING
      else -> interaction
    }

  val refreshBusy = state.loading || state.sending || state.contextChangeBusy
  val actionBusy = refreshBusy || state.hasActiveStream
  val inputEnabled = state.connected && snapshot?.activeSessionId != null && state.canSubmitReply
  val editor = state.copyEditor?.takeIf { it.target == target }
  val original = editor?.original ?: retryAttempt
  val draftText = draft?.text.orEmpty()
  val recoveryActions: (@Composable () -> Unit)? =
    if (original != null && target != null) {
      {
        WearMessageRecoveryActions(
          original = original.message,
          draft = draftText,
          editing = editor != null,
          originalUnconfirmed = original === retryAttempt,
          enabled = inputEnabled && !actionBusy,
          onStartEdit = { draft?.let { viewModel.beginDraftCopy(target, it) } },
          onEdit = { viewModel.editDraft(target, it) },
          onSend = { submitMessage(target, it, draft) },
        )
      }
    } else {
      null
    }
  val recoveryNotice = (state.draftNotice as? WearDraftNotice.Unconfirmed)?.attempt
  val dialogActions = recoveryActions.takeIf { editor != null || recoveryNotice === retryAttempt }
  OpenClawWearTheme(themeMode = themeMode) {
    AppScaffold {
      OpenClawWearScreens(
        snapshot = snapshot,
        readReply = viewModel::readReply,
        failure = failure,
        loading = state.loading,
        interaction = resolvedInteraction,
        speaking = speaking,
        speechFailed = speechFailed,
        realtimeCapturing = state.realtimeCapturing,
        realtimePlaying = state.realtimePlaying,
        realtimeStopping = state.talkStopping,
        realtimeMouthLevel = state.realtimeMouthLevel,
        realtimePlaybackFailure = if (speechFailed) WearTalkAudioFailure.AUDIO else state.realtimePlaybackFailure,
        microphonePermissionRequired = microphoneDenied && !microphoneGranted,
        microphoneSettingsRequired = microphoneSettingsRequired,
        onMicrophoneRecovery = {
          if (microphoneSettingsRequired && activity != null) {
            activity.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, "package:${activity.packageName}".toUri()))
          } else {
            audioPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
          }
        },
        realtimeThinkingOverride = realtimeThinkingTurnId != null,
        actionBusy = actionBusy,
        refreshEnabled = !refreshBusy,
        inputEnabled = inputEnabled,
        recoveryActions = recoveryActions.takeIf { dialogActions == null },
        draftText = draft?.text.takeUnless { state.sending },
        onDraftChange = { text -> target?.let { viewModel.editDraft(it, text) } },
        onSendDraft = { if (draft != null) submitMessage(target, draft.text) },
        canAbort = state.hasActiveStream || state.pendingReply != null,
        themeMode = themeMode,
        autoSpeak = autoSpeak,
        backgroundTalk = backgroundTalk,
        backgroundTalkBlocked = backgroundTalkBlocked,
        notificationsGranted = notificationsGranted,
        initialPage = initialPage,
        navigationRequest = navigationRequest,
        onNavigationRequestHandled = onNavigationRequestHandled,
        onTalk = {
          if (!viewModel.beginInput(state, onMessageSubmitted)) return@OpenClawWearScreens
          interaction = WearInteractionState.LISTENING
          val intent =
            Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
              .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
              .putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
              .putExtra(RecognizerIntent.EXTRA_PROMPT, speakPrompt)
          try {
            speechLauncher.launch(intent)
          } catch (_: ActivityNotFoundException) {
            viewModel.finishInput()
            interaction = WearInteractionState.ERROR
            view.performHapticFeedback(HapticFeedbackConstants.REJECT)
          }
        },
        onType = {
          if (!viewModel.beginInput(state, onMessageSubmitted)) return@OpenClawWearScreens
          interaction = WearInteractionState.TYPING
          try {
            textLauncher.launch(wearTextInputIntent(messageLabel, messageTitle, sendLabel))
          } catch (_: ActivityNotFoundException) {
            cancelInput()
            interaction = WearInteractionState.ERROR
          }
        },
        onRealtimeTalk = ::toggleRealtimeTalk,
        onAbort = {
          speaker.stop()
          viewModel.abort()
        },
        onSelectAgent = { agentId ->
          leaveConversationContext()
          viewModel.selectAgent(agentId)
        },
        onSelectSession = { sessionKey ->
          (
            state.sessionSearchResults.firstOrNull { it.key == sessionKey }
              ?: state.sessions.firstOrNull { it.key == sessionKey }
          )?.let { session ->
            leaveConversationContext()
            viewModel.openSession(session)
          }
        },
        onSearchSessions = { sessionSearchLauncher.launch(wearTextInputIntent(searchLabel, sessionSearchTitle, searchLabel)) },
        onLoadMoreSessionSearch = viewModel::loadMoreSessionSearch,
        onClearSessionSearch = viewModel::clearSessionSearch,
        onSelectModel = { modelRef ->
          leaveConversationContext()
          viewModel.selectModel(modelRef)
        },
        onSearchModels = { modelSearchLauncher.launch(wearTextInputIntent(searchLabel, modelSearchTitle, searchLabel)) },
        onClearModelSearch = viewModel::clearModelSearch,
        onAgentPulseVisibilityChanged = viewModel::setAgentPulseVisible,
        onAgentPulseRefresh = viewModel::refreshAgentPulse,
        onRefresh = viewModel::refreshFromControls,
        onConnectionRetry = viewModel::refresh,
        onGatewayEnabledChange = { enabled ->
          speaker.stop()
          viewModel.setGatewayEnabled(enabled)
        },
        onThemeModeChange = { selectedMode ->
          themeMode = selectedMode
          settingsStore.writeThemeMode(selectedMode)
        },
        onAutoSpeakChange = { enabled ->
          autoSpeak = enabled
          settingsStore.writeAutoSpeak(enabled)
          if (!enabled) speaker.stop()
        },
        onBackgroundTalkChange = { enabled ->
          backgroundTalk = enabled
          settingsStore.writeBackgroundTalk(enabled)
          viewModel.refreshBackgroundTalk()
        },
        onRequestNotifications = {
          if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            openNotificationSettings()
          } else if (!notificationsGranted) {
            WearReplyNotifier(view.context).ensureChannel()
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
          }
        },
        onOpenNotificationSettings = ::openNotificationSettings,
        onSpeakLatest = {
          if (lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            snapshot.latestAssistantMessage()?.text?.let(speaker::speak)
          }
        },
        onStopSpeaking = speaker::stop,
      )
      if (dialogActions != null) {
        WearMessageRecoveryDialog(
          edited = editor != null && (retryAttempt == null || draftText.trim() != editor.original.message),
          onDismiss = if (editor == null) viewModel::dismissDraftNotice else viewModel::closeDraftCopy,
          content = dialogActions,
        )
      } else {
        state.draftNotice?.let { notice ->
          AlertDialog(
            visible = true,
            onDismissRequest = viewModel::dismissDraftNotice,
            title = { Text(stringResource(notice.title)) },
            text = { Text(stringResource(notice.detail)) },
            confirmButton = { AlertDialogDefaults.ConfirmButton(onClick = viewModel::dismissDraftNotice) },
            dismissButton = {},
          )
        }
      }
    }
  }
}

@Composable
private fun rememberTextInputLauncher(
  onText: (String) -> Unit,
  onCanceled: () -> Unit = {},
  readText: (Intent) -> String? = { RemoteInput.getResultsFromIntent(it)?.getCharSequence(REPLY_RESULT_KEY)?.toString() },
): ActivityResultLauncher<Intent> =
  rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
    val text = result.data?.let(readText)
    if (result.resultCode == Activity.RESULT_OK && !text.isNullOrBlank()) {
      onText(text)
    } else {
      onCanceled()
    }
  }

private fun wearTextInputIntent(
  label: String,
  title: String,
  confirmLabel: String,
): Intent =
  RemoteInputIntentHelper.createActionRemoteInputIntent().also { intent ->
    val remoteInput = RemoteInput.Builder(REPLY_RESULT_KEY).setLabel(label).build()
    RemoteInputIntentHelper.putRemoteInputsExtra(intent, listOf(remoteInput))
    RemoteInputIntentHelper.putTitleExtra(intent, title)
    RemoteInputIntentHelper.putConfirmLabelExtra(intent, confirmLabel)
  }

@Composable
internal fun WearReplyCompletionEffect(
  state: WearUiState,
  snapshot: WearConversationSnapshot?,
  awaitingReplySessionId: String?,
  expectedAssistantKey: String?,
  awaitingReplyRunId: String? = null,
  onCompleted: (WearChatMessage?) -> Unit,
) {
  val complete by rememberUpdatedState(onCompleted)
  LaunchedEffect(
    snapshot?.activeSessionId,
    state.messages,
    state.activeRunId,
    state.streamText,
    state.sending,
    state.failure,
    state.pendingReply,
    state.replyTerminal,
    state.replyCompletion,
    state.pendingAbortRunId,
    awaitingReplySessionId,
    expectedAssistantKey,
    awaitingReplyRunId,
  ) {
    if (awaitingReplySessionId == null) return@LaunchedEffect
    if (snapshot == null || snapshot.activeSessionId != awaitingReplySessionId) {
      complete(null)
      return@LaunchedEffect
    }
    // Gateway can emit the terminal before replying to the matching Abort RPC.
    // Wait for that recorded operation result, without discarding reply ownership.
    if (awaitingReplyRunId != null && state.pendingAbortRunId == awaitingReplyRunId) return@LaunchedEffect
    val terminal = state.replyCompletion ?: state.replyTerminal
    val ownsPending = awaitingReplyRunId != null && state.pendingReply?.runId == awaitingReplyRunId
    val ownsTerminal = awaitingReplyRunId != null && terminal?.runId == awaitingReplyRunId
    if (ownsTerminal && terminal.outcome == WearReplyOutcome.Canceled) {
      complete(null)
      return@LaunchedEffect
    }
    // An Abort/history/control failure does not end the still-owned logical send.
    if (state.failure != null && !ownsPending && !ownsTerminal) {
      complete(null)
      return@LaunchedEffect
    }
    if (state.sending || state.hasActiveStream || state.pendingReply != null) return@LaunchedEffect
    // Preserved foreign finals are not evidence for this reply. The terminal
    // history must reconcile the transcript before choosing text to confirm or speak.
    if (terminal != null && terminal.history == null) return@LaunchedEffect
    if (awaitingReplyRunId != null && terminal?.runId != null && terminal.runId != awaitingReplyRunId) {
      complete(null)
      return@LaunchedEffect
    }
    val confirmationRunId = awaitingReplyRunId ?: terminal?.runId
    val terminalMessage = terminal?.message?.takeIf { it.role == "assistant" }
    val ownedMessage =
      if (terminal == null && confirmationRunId == null) {
        snapshot.latestAssistantMessage()
      } else {
        confirmationRunId?.let { runId ->
          snapshot.messages.lastOrNull { it.replyOutcomeForRun(runId) != null }
        } ?: terminalMessage?.id?.let { id ->
          // An ID-correlated canonical record may have replaced the terminal payload.
          snapshot.messages.lastOrNull { it.role == "assistant" && it.id == id }
        } ?: terminalMessage
      }
    val reply =
      newAssistantReplyForSession(
        awaitingSessionId = awaitingReplySessionId,
        activeSessionId = snapshot.activeSessionId,
        expectedAssistantKey = expectedAssistantKey,
        latestAssistantMessage = ownedMessage,
      )
    if (reply != null || terminal?.history != null || (awaitingReplyRunId != null && terminal == null)) complete(reply)
  }
}

private fun WearConversationSnapshot?.latestAssistantMessage(): WearChatMessage? =
  this
    ?.messages
    ?.lastOrNull { message ->
      message.chatRole == WearChatRole.ASSISTANT && message.text.isNotBlank()
    }

private fun WearChatMessage.stableKey(): String = id ?: role + ":" + timestamp + ":" + text.hashCode()

internal fun newAssistantReplyForSession(
  awaitingSessionId: String?,
  activeSessionId: String?,
  expectedAssistantKey: String?,
  latestAssistantMessage: WearChatMessage?,
): WearChatMessage? =
  latestAssistantMessage?.takeIf { message ->
    awaitingSessionId != null &&
      awaitingSessionId == activeSessionId &&
      message.stableKey() != expectedAssistantKey
  }

internal fun nextRealtimeThinkingTurnId(
  previous: WearConversationSnapshot?,
  next: WearConversationSnapshot,
  currentTurnId: String?,
): String? {
  if (!next.realtimeTalk.active) return null
  if (previous?.realtimeTalk?.active != true) return currentTurnId
  val previousFinalUserTurnIds =
    previous.realtimeTalk.conversation
      .asSequence()
      .filter { entry -> entry.role == WearRealtimeTalkRole.USER && entry.finalized }
      .map { entry -> entry.id }
      .toSet()
  return next.realtimeTalk.conversation
    .lastOrNull { entry ->
      entry.role == WearRealtimeTalkRole.USER &&
        entry.finalized &&
        entry.id !in previousFinalUserTurnIds
    }?.id ?: currentTurnId
}

internal const val REPLY_RESULT_KEY = "openclaw_watch_message"
private const val MINIMUM_REALTIME_THINKING_VISIBLE_MILLIS = 900L
