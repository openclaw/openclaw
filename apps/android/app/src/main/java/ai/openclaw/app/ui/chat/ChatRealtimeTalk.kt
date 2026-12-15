package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.VoiceCaptureMode
import ai.openclaw.app.chat.SelectedTalkTarget
import ai.openclaw.app.gatewayTalkSetupDescriptionText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.requiresSetup
import ai.openclaw.app.ui.FoldAwarePrompt
import ai.openclaw.app.ui.design.ClawTheme
import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.LocalActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MicOff
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.launch

internal enum class ChatRealtimeTalkLaunch {
  AlreadyStarted,
  ShowGatewayMessage,
  RequestPermission,
  ShowSetupMessage,
  StartTalk,
}

@Composable
internal fun TalkMicrophoneButton(
  muted: Boolean,
  onClick: () -> Unit,
) {
  val state = if (muted) nativeString("Microphone muted") else nativeString("Microphone on")
  IconButton(
    onClick = onClick,
    modifier = Modifier.size(ClawTheme.spacing.touchTarget).semantics { stateDescription = state },
  ) {
    Icon(
      imageVector = if (muted) Icons.Default.MicOff else Icons.Default.Mic,
      contentDescription = if (muted) nativeString("Unmute microphone") else nativeString("Mute microphone"),
      tint = if (muted) ClawTheme.colors.warning else ClawTheme.colors.textMuted,
    )
  }
}

/** Resolves the only side effect a Live Talk tap may perform. Offline is reported before a microphone prompt that would lead nowhere. */
internal fun resolveChatRealtimeTalkLaunch(
  hasMicPermission: Boolean,
  requiresSetup: Boolean,
  talkActive: Boolean = false,
  gatewayConnected: Boolean = true,
): ChatRealtimeTalkLaunch =
  when {
    talkActive -> ChatRealtimeTalkLaunch.AlreadyStarted
    !gatewayConnected -> ChatRealtimeTalkLaunch.ShowGatewayMessage
    !hasMicPermission -> ChatRealtimeTalkLaunch.RequestPermission
    requiresSetup -> ChatRealtimeTalkLaunch.ShowSetupMessage
    else -> ChatRealtimeTalkLaunch.StartTalk
  }

@Composable
internal fun rememberChatRealtimeTalkLauncher(viewModel: MainViewModel): (MainViewModel.AssistantTalkStartRequest?) -> Unit {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val talkSetupReadiness by viewModel.talkSetupReadiness.collectAsState()
  val currentTalkSetup by rememberUpdatedState(talkSetupReadiness.launch)
  ChatTalkNotice(viewModel)
  val showSetupMessage = {
    viewModel.showTalkSetupMessage(gatewayTalkSetupDescriptionText(currentTalkSetup))
  }
  val startTalk = { expectedTarget: SelectedTalkTarget? ->
    if (currentTalkSetup.requiresSetup) {
      showSetupMessage()
    } else {
      viewModel.ensureTalkStarted(expectedTarget)
    }
  }
  val scope = rememberCoroutineScope()
  val activity = LocalActivity.current
  DisposableEffect(viewModel, activity) {
    onDispose {
      if (activity?.isChangingConfigurations != true) viewModel.takeTalkPermissionRequest()
    }
  }
  val requestMicPermission =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
      val request = viewModel.takeTalkPermissionRequest()
      // An empty result is a canceled prompt. Only an explicit denial can offer Settings.
      when (result[Manifest.permission.RECORD_AUDIO]) {
        true -> {
          if (
            request != null &&
            request.target == viewModel.selectedTalkTarget() &&
            lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)
          ) {
            val refusal = request.assistantRequest?.let(viewModel::assistantTalkStartRefusal)
            if (refusal == null) startTalk(request.target) else viewModel.showAssistantTalkStartRefusal(refusal)
          }
        }

        false -> {
          scope.launch { viewModel.showSettingsForPermanentDenials(result) }
        }

        null -> {}
      }
    }

  return launch@{ assistantRequest ->
    val refusal = assistantRequest?.let(viewModel::assistantTalkStartRefusal)
    if (refusal != null) {
      viewModel.showAssistantTalkStartRefusal(refusal)
      return@launch
    }
    when (
      resolveChatRealtimeTalkLaunch(
        hasMicPermission = context.hasRecordAudioPermission(),
        requiresSetup = talkSetupReadiness.launch.requiresSetup,
        talkActive = viewModel.voiceCaptureMode.value == VoiceCaptureMode.TalkMode,
        gatewayConnected = viewModel.talkGatewayConnected(),
      )
    ) {
      ChatRealtimeTalkLaunch.AlreadyStarted -> {
        return@launch
      }

      ChatRealtimeTalkLaunch.ShowGatewayMessage -> {
        viewModel.showTalkGatewayUnavailable()
      }

      ChatRealtimeTalkLaunch.RequestPermission -> {
        if (viewModel.beginTalkPermissionRequest(assistantRequest, viewModel.selectedTalkTarget())) {
          requestMicPermission.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
        }
      }

      ChatRealtimeTalkLaunch.ShowSetupMessage -> {
        showSetupMessage()
      }

      ChatRealtimeTalkLaunch.StartTalk -> {
        startTalk(null)
      }
    }
  }
}

@Composable
internal fun ChatTalkNotice(viewModel: MainViewModel) {
  val failureNotice by viewModel.talkFailureNotice.collectAsState()
  val setupMessage by viewModel.pendingTalkSetupMessage.collectAsState()
  val shownFailure = failureNotice
  val shownSetup = setupMessage
  (shownFailure?.text ?: shownSetup?.resolveNativeTextResource())?.let { message ->
    val dismissMessage = {
      if (shownFailure != null) {
        viewModel.acknowledgeTalkModeFailure(shownFailure)
      } else if (shownSetup != null) {
        viewModel.dismissTalkSetupMessage(shownSetup)
      }
    }
    FoldAwarePrompt(
      onDismissRequest = dismissMessage,
      title = nativeString("Talk"),
      text = { Text(message, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted) },
      actions = {
        TextButton(onClick = dismissMessage) { Text(nativeString("OK")) }
      },
    )
  }
}

private fun Context.hasRecordAudioPermission(): Boolean = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
