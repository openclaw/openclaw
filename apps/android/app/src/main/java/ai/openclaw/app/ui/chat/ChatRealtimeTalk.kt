package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.gatewayTalkSetupDescriptionText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.requiresSetup
import ai.openclaw.app.ui.FoldAwarePrompt
import ai.openclaw.app.ui.design.ClawTheme
import android.Manifest
import android.content.pm.PackageManager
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
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.launch

internal enum class ChatRealtimeTalkLaunch {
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

/** Resolves the only side effect a Live Talk tap may perform. */
internal fun resolveChatRealtimeTalkLaunch(
  hasMicPermission: Boolean,
  requiresSetup: Boolean,
): ChatRealtimeTalkLaunch =
  when {
    !hasMicPermission -> ChatRealtimeTalkLaunch.RequestPermission
    requiresSetup -> ChatRealtimeTalkLaunch.ShowSetupMessage
    else -> ChatRealtimeTalkLaunch.StartTalk
  }

@Composable
internal fun rememberChatRealtimeTalkLauncher(viewModel: MainViewModel): (Long?) -> Unit {
  val context = LocalContext.current
  val talkSetupReadiness by viewModel.talkSetupReadiness.collectAsState()
  val currentTalkSetup by rememberUpdatedState(talkSetupReadiness.launch)
  val failureNotice by viewModel.talkFailureNotice.collectAsState()
  val setupMessage by viewModel.pendingTalkSetupMessage.collectAsState()
  val showSetupMessage = {
    viewModel.showTalkSetupMessage(gatewayTalkSetupDescriptionText(currentTalkSetup))
  }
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
  val scope = rememberCoroutineScope()
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  val control = viewModel.externalTalkControl
  var awaitingPermission by rememberSaveable { mutableStateOf(false) }
  var externalRequest by rememberSaveable { mutableStateOf<Long?>(null) }

  fun start(id: Long?) {
    if (id == null) {
      viewModel.setTalkModeEnabled(true)
    } else {
      control.activatePendingStart(id, foreground = lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED))
    }
  }

  val requestMicPermission =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
      if (!awaitingPermission) return@rememberLauncherForActivityResult
      val id = externalRequest
      awaitingPermission = false
      externalRequest = null
      // An empty result is a canceled prompt. Only an explicit denial can offer Settings.
      when (result[Manifest.permission.RECORD_AUDIO]) {
        true -> {
          if (currentTalkSetup.requiresSetup) {
            id?.let { control.cancelPendingStart(it) }
            showSetupMessage()
          } else {
            start(id)
          }
        }

        false -> {
          id?.let { control.cancelPendingStart(it) }
          scope.launch { viewModel.showSettingsForPermanentDenials(result) }
        }

        null -> {
          id?.let { control.cancelPendingStart(it) }
        }
      }
    }

  return { id ->
    when (
      resolveChatRealtimeTalkLaunch(
        hasMicPermission = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED,
        requiresSetup = talkSetupReadiness.launch.requiresSetup,
      )
    ) {
      ChatRealtimeTalkLaunch.RequestPermission -> {
        if (awaitingPermission) {
          id?.let { control.cancelPendingStart(it) }
        } else {
          awaitingPermission = true
          externalRequest = id
          requestMicPermission.launch(arrayOf(Manifest.permission.RECORD_AUDIO))
        }
      }

      ChatRealtimeTalkLaunch.ShowSetupMessage -> {
        id?.let { control.cancelPendingStart(it) }
        showSetupMessage()
      }

      ChatRealtimeTalkLaunch.StartTalk -> {
        start(id)
      }
    }
  }
}
