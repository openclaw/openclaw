package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.VoiceHeading
import ai.openclaw.app.ui.VoicePage
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

internal enum class LiveCameraIssue { Denied, Busy, Failed }

internal data class LiveCallState(
  val connected: Boolean = false,
  val sharing: Boolean = false,
  val frontCamera: Boolean = true,
  val cameraPending: Boolean = false,
  val cameraIssue: LiveCameraIssue? = null,
)

/** Below this height the avatar gives its place to the request. */
private val avatarWithRequestHeight = 400.dp
private val consentButtonPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp)

/**
 * A call starts with audio only. [video] stays at one place in the tree for the whole call,
 * because recreating its WebView would hang up.
 */
@Composable
internal fun LiveCallScreen(
  viewModel: MainViewModel,
  agentName: String,
  call: LiveCallState,
  onEnd: () -> Unit,
  onShareCamera: () -> Unit,
  onStopCamera: () -> Unit,
  onSwitchCamera: () -> Unit,
  onOpenCameraSettings: () -> Unit,
  video: @Composable (Modifier) -> Unit,
) {
  val muted by viewModel.talkMicrophoneMuted.collectAsState()
  var askingToShare by rememberSaveable { mutableStateOf(false) }
  val consent = askingToShare && call.connected && !call.sharing && !call.cameraPending
  val share = {
    askingToShare = false
    onShareCamera()
  }
  VoicePage(
    title = if (call.sharing) nativeString("Video call") else nativeString("Voice call"),
    onBack = onEnd,
    fillsPage = true,
    footer = {
      VoiceCallControls(onEnd = onEnd) {
        if (call.connected) {
          VoiceMuteButton(viewModel, muted)
          if (!consent) {
            VoiceKey(
              icon = if (call.sharing) R.drawable.ic_symbol_videocam else R.drawable.ic_symbol_videocam_off,
              label = if (call.sharing) nativeString("Stop sharing camera") else nativeString("Share camera"),
              checked = call.sharing,
              enabled = !call.cameraPending,
              onToggle = { if (call.sharing) onStopCamera() else askingToShare = true },
            )
          }
          if (call.sharing) {
            VoiceKey(
              icon = R.drawable.ic_symbol_cameraswitch,
              label = if (call.frontCamera) nativeString("Use rear camera") else nativeString("Use front camera"),
              checked = !call.frontCamera,
              enabled = !call.cameraPending,
              onToggle = onSwitchCamera,
            )
          }
        }
      }
    },
  ) {
    BoxWithConstraints(Modifier.weight(1f).fillMaxWidth()) {
      val asksSomething = consent || call.cameraIssue != null
      val showsAvatar = !asksSomething || maxHeight >= avatarWithRequestHeight * LocalDensity.current.fontScale
      Column(
        modifier = Modifier.fillMaxSize().padding(if (call.sharing) PaddingValues(start = 4.dp, top = 4.dp, end = 4.dp, bottom = 12.dp) else PaddingValues(0.dp)),
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        val shape = RoundedCornerShape(24.dp)
        video(if (call.sharing) Modifier.weight(1f).fillMaxWidth().clip(shape) else Modifier.size(1.dp).alpha(0f))
        if (!call.connected) {
          Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
            VoiceHeading(icon = null, title = nativeString("Connecting"), text = agentName, centered = true)
          }
        } else {
          if (call.sharing) {
            Spacer(Modifier.height(20.dp))
          } else if (showsAvatar) {
            Spacer(Modifier.weight(1f))
            VoiceAgentAvatar(viewModel, agentName, size = 96.dp)
            Spacer(Modifier.height(20.dp))
          }
          VoiceAgentTitle(agentName)
          LiveCallStatus(call, muted)
          if (!call.sharing) {
            val body = Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())
            Box(body.padding(horizontal = 8.dp)) {
              when {
                consent -> LiveCameraConsent(agentName, onDecline = { askingToShare = false }, onShare = share)
                call.cameraIssue != null -> LiveCameraIssueStrip(call.cameraIssue, onRetry = share, onOpenSettings = onOpenCameraSettings)
              }
            }
          }
        }
      }
    }
  }
}

@Composable
private fun LiveCallStatus(
  call: LiveCallState,
  muted: Boolean,
) {
  val connection =
    when {
      call.sharing && call.frontCamera -> nativeString("Sharing front camera")
      call.sharing -> nativeString("Sharing rear camera")
      call.cameraPending -> nativeString("Connected · Starting camera")
      call.cameraIssue == LiveCameraIssue.Denied -> nativeString("Connected")
      else -> nativeString("Connected · Camera off")
    }
  Text(
    text = if (muted) nativeString("\$connection · Microphone muted", connection) else connection,
    modifier = Modifier.padding(top = 4.dp).semantics { liveRegion = LiveRegionMode.Polite },
    style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
    color = ClawTheme.colors.textMuted,
    textAlign = TextAlign.Center,
  )
}

@Composable
private fun LiveCameraConsent(
  agentName: String,
  onDecline: () -> Unit,
  onShare: () -> Unit,
) {
  Surface(
    modifier = Modifier.padding(top = 20.dp).fillMaxWidth(),
    shape = RoundedCornerShape(24.dp),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
  ) {
    Column(Modifier.padding(16.dp)) {
      Text(nativeString("Share your camera?"), Modifier.semantics { heading() }, style = ClawTheme.type.section.copy(fontWeight = FontWeight.Bold))
      Text(
        text = nativeString("\$agentName will see live video. You can keep talking without video.", agentName),
        modifier = Modifier.padding(top = 4.dp, bottom = 12.dp),
        style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = ClawTheme.type.label.lineHeight * 1.05f),
        color = ClawTheme.colors.textMuted,
      )
      Row(Modifier.align(Alignment.End), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        ClawTextButton(nativeString("Not now"), onDecline, contentPadding = consentButtonPadding)
        ClawPrimaryButton(nativeString("Share camera"), onShare, contentPadding = consentButtonPadding)
      }
    }
  }
}

@Composable
private fun LiveCameraIssueStrip(
  issue: LiveCameraIssue,
  onRetry: () -> Unit,
  onOpenSettings: () -> Unit,
) {
  ClawStatusStrip(
    text =
      when (issue) {
        LiveCameraIssue.Denied -> nativeString("Camera access denied")
        LiveCameraIssue.Busy -> nativeString("Another app is using the camera")
        LiveCameraIssue.Failed -> nativeString("Couldn’t share the camera")
      },
    modifier = Modifier.padding(top = 24.dp),
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_videocam_off),
    actionLabel = if (issue == LiveCameraIssue.Denied) nativeString("Settings") else nativeString("Retry"),
    onAction = if (issue == LiveCameraIssue.Denied) onOpenSettings else onRetry,
    actionPadding = 8.dp,
  )
}

/** Why a call is over. Each reason offers only the step that makes another call safe. */
internal enum class LiveCallEnd {
  Expired,
  Unconfirmed,
  Disconnected,
  ProviderStopped,
  VideoDeclined,
  StartFailed,
  WebViewOutdated,
}

@Composable
internal fun LiveCallEndPage(
  end: LiveCallEnd,
  gatewayName: String,
  onNewCall: () -> Unit,
  onOpenConnection: () -> Unit,
  onClose: () -> Unit,
) {
  val newCall = nativeString("New call")
  val viewConnection = nativeString("View connection")
  when (end) {
    LiveCallEnd.Expired -> {
      TalkIssuePage(R.drawable.ic_symbol_schedule, nativeString("Call expired"), nativeString("Start a new call to keep talking. If it expires again, reconnect to \$gatewayName.", gatewayName), newCall, onNewCall, onClose)
    }

    LiveCallEnd.Unconfirmed -> {
      TalkIssuePage(R.drawable.ic_symbol_cloud_off, nativeString("Call end unconfirmed"), nativeString("The camera stopped on this phone. \$gatewayName didn’t confirm that the call ended. Reconnect before calling again.", gatewayName), viewConnection, onOpenConnection, onClose)
    }

    LiveCallEnd.Disconnected -> {
      TalkIssuePage(R.drawable.ic_symbol_call_end, nativeString("Call disconnected"), nativeString("Reconnect to \$gatewayName before calling again.", gatewayName), viewConnection, onOpenConnection, onClose)
    }

    LiveCallEnd.ProviderStopped -> {
      TalkIssuePage(R.drawable.ic_symbol_call_end, nativeString("Call disconnected"), nativeString("Check the Talk provider on \$gatewayName, then try again.", gatewayName), newCall, onNewCall, onClose)
    }

    LiveCallEnd.VideoDeclined -> {
      TalkIssuePage(R.drawable.ic_symbol_videocam_off, nativeString("\$gatewayName declined video", gatewayName), nativeString("The call ended. Start a new voice call with the camera off."), nativeString("New voice call"), onNewCall, onClose)
    }

    LiveCallEnd.StartFailed -> {
      TalkIssuePage(R.drawable.ic_symbol_videocam_off, nativeString("Couldn’t start the call"), nativeString("Check the Talk provider on \$gatewayName, then try again.", gatewayName), nativeString("Try again"), onNewCall, onClose)
    }

    LiveCallEnd.WebViewOutdated -> {
      TalkIssuePage(R.drawable.ic_symbol_system_update, nativeString("WebView update required"), nativeString("In the Play Store, search for Android System WebView and tap Update before calling again."), nativeString("Open chat"), onClose, onClose, offersChat = false)
    }
  }
}
