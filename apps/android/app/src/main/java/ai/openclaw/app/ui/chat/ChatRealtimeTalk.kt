package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.FoldAwarePrompt
import ai.openclaw.app.ui.design.ClawTheme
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription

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

/** Keeps a finished conversation's failure readable until the person acknowledges it. */
@Composable
internal fun TalkFailurePrompt(viewModel: MainViewModel) {
  val notice by viewModel.talkFailureNotice.collectAsState()
  notice?.let { failure ->
    val dismiss = { viewModel.acknowledgeTalkModeFailure(failure) }
    FoldAwarePrompt(
      onDismissRequest = dismiss,
      title = nativeString("Talk"),
      text = { Text(failure.text, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted) },
      actions = {
        TextButton(onClick = dismiss) { Text(nativeString("OK")) }
      },
    )
  }
}
