package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.VoiceCaptureMode
import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.hasPermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.requiresSetup
import ai.openclaw.app.ui.RefreshOnResume
import ai.openclaw.app.ui.VoiceFooter
import ai.openclaw.app.ui.VoiceHeading
import ai.openclaw.app.ui.VoicePage
import ai.openclaw.app.ui.VoiceSettingsScreen
import ai.openclaw.app.ui.VoiceWindow
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.voiceAgentName
import ai.openclaw.app.ui.voiceGatewayName
import ai.openclaw.app.voice.TalkFailureNotice
import ai.openclaw.app.voice.TalkPhase
import ai.openclaw.app.voice.TalkPresentation
import android.Manifest
import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.core.app.ActivityCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch

internal enum class TalkEntryStep {
  MicrophoneAccess,
  MicrophoneBlocked,
  MicrophoneBusy,
  GatewayOffline,
  ProviderUnavailable,
}

/** Owns one tap on Talk, from setup and microphone access to a relay conversation or a call. */
@Stable
internal class TalkEntry(
  private val viewModel: MainViewModel,
  private val context: Context,
  private val scope: CoroutineScope,
  target: SelectedTalkTarget? = null,
  step: TalkEntryStep? = null,
  unspokenReply: String? = null,
) {
  var target by mutableStateOf(target)
    private set
  var step by mutableStateOf(step)
    private set
  var starting by mutableStateOf(false)
    private set
  var callTarget by mutableStateOf<SelectedTalkTarget?>(null)
    private set
  var setupOpen by mutableStateOf(false)
  var talkOpen by mutableStateOf(false)
  var settingsOpen by mutableStateOf(false)
  var unspokenReply by mutableStateOf(unspokenReply)
    private set
  var reachedConversation by mutableStateOf(false)
    private set
  private var talkActive by mutableStateOf(false)

  val occupied: Boolean get() = starting || step != null || callTarget != null

  /** A desktop request waits for a page the person must answer, and opens above a running conversation. */
  fun allowsDesktop(
    captureMode: VoiceCaptureMode,
    failure: TalkFailureNotice?,
  ): Boolean =
    !occupied && !setupOpen && unspokenReply == null && failure?.endedTalk != true &&
      talkActive == (captureMode == VoiceCaptureMode.TalkMode)

  fun start() {
    if (occupied) return
    if (viewModel.talkSetupReadiness.value.launch.requiresSetup) {
      viewModel.requireTalkSetup()
      setupOpen = true
      return
    }
    viewModel.clearTalkSetupCheck()
    proceed(viewModel.selectedTalkTarget())
  }

  /** Continues the original tap. A conversation selected later never inherits it. */
  fun proceed(requested: SelectedTalkTarget? = target) {
    if (starting) return
    if (requested == null || requested != viewModel.selectedTalkTarget()) {
      close()
      return
    }
    target = requested
    step =
      when {
        !context.hasPermission(Manifest.permission.RECORD_AUDIO) -> TalkEntryStep.MicrophoneAccess
        viewModel.isLocalMicrophoneInUse() || context.isInAnotherCall() -> TalkEntryStep.MicrophoneBusy
        !viewModel.gatewayConnectionDisplay.value.isConnected -> TalkEntryStep.GatewayOffline
        else -> null
      }
    if (step != null) return
    launchStarting {
      try {
        if (viewModel.shouldStartWebRtcTalk(requested)) callTarget = requested else viewModel.startTalkAfterPermission(requested)
        target = null
      } catch (error: CancellationException) {
        throw error
      } catch (_: Exception) {
        if (requested == viewModel.selectedTalkTarget()) step = TalkEntryStep.ProviderUnavailable else close()
      }
    }
  }

  /** [granted] is null when Android closed the prompt without an answer. */
  fun onMicrophoneResult(
    granted: Boolean?,
    canAskAgain: Boolean,
  ) {
    when (granted) {
      true -> proceed()
      false -> if (canAskAgain) close() else step = TalkEntryStep.MicrophoneBlocked
      null -> Unit
    }
  }

  fun retryProvider() {
    val requested = target
    launchStarting(after = { ready -> if (ready) proceed(requested) }) {
      !viewModel.checkTalkSetup().launch.requiresSetup
    }
  }

  fun close() {
    target = null
    step = null
  }

  /** Opens the conversation once per start, so returning to the chat never reopens it. */
  fun onTalkChanged(
    active: Boolean,
    phase: TalkPhase,
  ) {
    if (active && !talkActive) {
      reachedConversation = false
      unspokenReply = null
      talkOpen = true
    } else if (!active && talkActive) {
      talkOpen = false
      if (unspokenReply == null) settingsOpen = false
    }
    talkActive = active
    if (active && phase != TalkPhase.Starting) reachedConversation = true
  }

  /** The microphone stops with the audio; the person reads the reply and decides what to do next. */
  fun keepUnspokenReply(notice: TalkFailureNotice) {
    unspokenReply = notice.unspokenReply ?: return
    viewModel.acknowledgeTalkModeFailure(notice)
    viewModel.setTalkModeEnabled(false)
  }

  fun closeReply() {
    unspokenReply = null
    settingsOpen = false
  }

  fun endCall() {
    callTarget = null
  }

  /** Leaving the conversation or losing its Gateway ends whatever this tap had opened. */
  fun onSelectionChanged(connected: Boolean) {
    val selected = viewModel.selectedTalkTarget()
    if (target != null && target != selected) close()
    if (callTarget != null && (!connected || callTarget != selected)) callTarget = null
  }

  private fun launchStarting(block: suspend () -> Unit) = launchStarting(after = {}, block = block)

  private fun <T> launchStarting(
    after: (T) -> Unit,
    block: suspend () -> T,
  ) {
    if (starting) return
    starting = true
    scope.launch {
      val result =
        try {
          block()
        } finally {
          starting = false
        }
      after(result)
    }
  }
}

/** Android reports phone calls and calls in other apps through the shared audio mode. */
private fun Context.isInAnotherCall(): Boolean =
  when (getSystemService(AudioManager::class.java)?.mode) {
    AudioManager.MODE_IN_CALL, AudioManager.MODE_IN_COMMUNICATION -> true
    else -> false
  }

@Composable
internal fun rememberTalkEntry(
  viewModel: MainViewModel,
  onOpenConnection: () -> Unit = {},
): TalkEntry {
  val context = LocalContext.current
  val activity = LocalActivity.current
  val scope = rememberCoroutineScope()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayId by viewModel.activeGatewayStableId.collectAsState()
  val entry =
    rememberSaveable(
      viewModel,
      saver =
        listSaver<TalkEntry, java.io.Serializable?>(
          save = { listOf(it.target, it.step, it.unspokenReply) },
          restore = { TalkEntry(viewModel, context, scope, it[0] as SelectedTalkTarget?, it[1] as TalkEntryStep?, it[2] as String?) },
        ),
    ) { TalkEntry(viewModel, context, scope) }
  val microphonePermission =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
      entry.onMicrophoneResult(
        granted = result[Manifest.permission.RECORD_AUDIO],
        canAskAgain = activity != null && ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.RECORD_AUDIO),
      )
    }
  LaunchedEffect(gatewayId) { entry.setupOpen = false }
  LaunchedEffect(gatewayId, connection.isConnected) {
    if (connection.isConnected) viewModel.refreshTalkSetupReadiness()
  }
  RefreshOnResume(LocalLifecycleOwner.current, entry) {
    if (entry.step == TalkEntryStep.MicrophoneBlocked && context.hasPermission(Manifest.permission.RECORD_AUDIO)) entry.proceed()
  }
  val captureMode by viewModel.voiceCaptureMode.collectAsState()
  val talk by viewModel.talkPresentation.collectAsState()
  val failure by viewModel.talkFailureNotice.collectAsState()
  val talkActive = captureMode == VoiceCaptureMode.TalkMode
  LaunchedEffect(talkActive, talk.phase) { entry.onTalkChanged(talkActive, talk.phase) }
  LaunchedEffect(failure) { failure?.takeIf { it.unspokenReply != null }?.let(entry::keepUnspokenReply) }
  TalkWindow(
    viewModel = viewModel,
    entry = entry,
    talk = talk.takeIf { talkActive && entry.talkOpen },
    failure = failure?.takeIf { it.unspokenReply == null },
    connected = connection.isConnected,
    onAllowMicrophone = { microphonePermission.launch(arrayOf(Manifest.permission.RECORD_AUDIO)) },
    onOpenSettings = { context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))) },
  )
  val callEndUnconfirmed by viewModel.liveCallEndUnconfirmed.collectAsState()
  if (callEndUnconfirmed && entry.callTarget == null) {
    val close = viewModel::acknowledgeLiveCallEnd
    VoiceWindow(onDismissRequest = close) {
      LiveCallEndPage(
        end = LiveCallEnd.Unconfirmed,
        gatewayName = voiceGatewayName(viewModel),
        onNewCall = close,
        onOpenConnection = {
          close()
          onOpenConnection()
        },
        onClose = close,
      )
    }
  }
  entry.callTarget?.let { target ->
    key(target) { LiveCameraDialog(viewModel, target, onOpenConnection = onOpenConnection, onDismiss = entry::endCall) }
  }
  if (entry.setupOpen) {
    TalkSetupSheet(
      gatewayName = voiceGatewayName(viewModel),
      onCheck = {
        entry.setupOpen = false
        viewModel.repeatTalkSetupCheck()
      },
      onDismiss = { entry.setupOpen = false },
    )
  }
  return entry
}

/** One window for every step of a Talk tap, so moving between steps never flashes the chat. */
@Composable
private fun TalkWindow(
  viewModel: MainViewModel,
  entry: TalkEntry,
  talk: TalkPresentation?,
  failure: TalkFailureNotice?,
  connected: Boolean,
  onAllowMicrophone: () -> Unit,
  onOpenSettings: () -> Unit,
) {
  val step = entry.step
  val reply = entry.unspokenReply
  val ended = failure?.takeIf { it.endedTalk }
  if (step == null && reply == null && ended == null && talk == null) return
  val agentName = voiceAgentName(viewModel)
  val settingsOpen = entry.settingsOpen && step == null && (reply != null || talk != null)
  val endTalk = { viewModel.setTalkModeEnabled(false) }
  val back: () -> Unit =
    when {
      settingsOpen -> ({ entry.settingsOpen = false })
      step != null -> entry::close
      reply != null -> entry::closeReply
      ended != null -> ({ viewModel.acknowledgeTalkModeFailure(ended) })
      talk?.phase == TalkPhase.Starting -> endTalk
      else -> ({ entry.talkOpen = false })
    }
  VoiceWindow(onDismissRequest = back) {
    when {
      settingsOpen -> {
        VoiceSettingsScreen(viewModel = viewModel, onBack = back, onOpenPhoneCapabilities = onOpenSettings)
      }

      step != null -> {
        TalkEntryPage(
          step = step,
          agentName = agentName,
          gatewayName = voiceGatewayName(viewModel),
          busy = entry.starting,
          connected = connected,
          onAllowMicrophone = onAllowMicrophone,
          onOpenSettings = onOpenSettings,
          onRetry = { if (step == TalkEntryStep.ProviderUnavailable) entry.retryProvider() else entry.proceed() },
          onReconnect = viewModel::refreshGatewayConnection,
          onClose = back,
        )
      }

      reply != null -> {
        TalkUnspokenReplyPage(viewModel, agentName, reply, onCheckAudio = { entry.settingsOpen = true }, onClose = back)
      }

      ended != null -> {
        TalkIssuePage(
          icon = R.drawable.ic_symbol_mic_off,
          title = if (entry.reachedConversation) nativeString("Talk ended") else nativeString("Couldn’t start Talk"),
          message = ended.text,
          action = nativeString("Retry"),
          onAction = {
            viewModel.acknowledgeTalkModeFailure(ended)
            entry.start()
          },
          onClose = back,
        )
      }

      talk != null -> {
        TalkConversationPage(viewModel, agentName, talk, failure, onBack = back, onEnd = endTalk, onOpenSettings = { entry.settingsOpen = true })
      }
    }
  }
}

@Composable
internal fun TalkEntryPage(
  step: TalkEntryStep,
  agentName: String,
  gatewayName: String,
  busy: Boolean,
  connected: Boolean,
  onAllowMicrophone: () -> Unit,
  onOpenSettings: () -> Unit,
  onRetry: () -> Unit,
  onReconnect: () -> Unit,
  onClose: () -> Unit,
) {
  val icon: Int
  val title: String
  val message: String
  val action: String
  val onAction: () -> Unit
  when (step) {
    TalkEntryStep.MicrophoneAccess -> {
      icon = R.drawable.ic_symbol_mic_none
      title = nativeString("Use the microphone?")
      message = nativeString("OpenClaw needs microphone access to talk with \$agentName.", agentName)
      action = nativeString("Allow microphone")
      onAction = onAllowMicrophone
    }

    TalkEntryStep.MicrophoneBlocked -> {
      icon = R.drawable.ic_symbol_mic_off
      title = nativeString("Microphone blocked")
      message = nativeString("Allow microphone access for OpenClaw in Android settings.")
      action = nativeString("Open settings")
      onAction = onOpenSettings
    }

    TalkEntryStep.MicrophoneBusy -> {
      icon = R.drawable.ic_symbol_mic_off
      title = nativeString("Microphone in use")
      message = nativeString("Finish the other recording or call, then try again.")
      action = nativeString("Try again")
      onAction = onRetry
    }

    TalkEntryStep.GatewayOffline -> {
      icon = R.drawable.ic_symbol_cloud_off
      title = nativeString("\$gatewayName is offline", gatewayName)
      message = nativeString("Talk needs a Gateway connection.")
      action = if (connected) nativeString("Try again") else nativeString("Reconnect")
      onAction = if (connected) onRetry else onReconnect
    }

    TalkEntryStep.ProviderUnavailable -> {
      icon = R.drawable.ic_symbol_settings_voice
      title = nativeString("Talk provider unavailable")
      message = nativeString("Check the voice provider and its credentials on \$gatewayName, then try again.", gatewayName)
      action = nativeString("Try again")
      onAction = onRetry
    }
  }
  TalkIssuePage(icon, title, message, action, onAction, onClose, busy)
}

@Composable
internal fun TalkIssuePage(
  icon: Int,
  title: String,
  message: String,
  action: String,
  onAction: () -> Unit,
  onClose: () -> Unit,
  busy: Boolean = false,
  offersChat: Boolean = true,
) {
  VoicePage(
    title = nativeString("Talk"),
    onBack = onClose,
    centered = true,
    footer = {
      VoiceFooter(
        secondary = if (offersChat) ({ ClawTextButton(nativeString("Open chat"), onClose, it) }) else null,
        primary = { ClawPrimaryButton(action, onAction, it, enabled = !busy, loading = busy) },
      )
    },
  ) {
    VoiceHeading(icon = ImageVector.vectorResource(icon), title = title, text = message, centered = true)
  }
}
