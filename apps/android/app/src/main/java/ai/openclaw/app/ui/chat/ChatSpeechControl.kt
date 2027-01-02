package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.MessageSpeechPhase
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

/** Sits under the one reply being read aloud. Its button ends the reading, never the run or voice chat. */
@Composable
internal fun ChatSpeechControl(
  phase: MessageSpeechPhase,
  onToggle: () -> Unit,
) {
  val (label, action) =
    when (phase) {
      MessageSpeechPhase.Preparing -> nativeString("Preparing audio") to nativeString("Cancel")
      MessageSpeechPhase.Speaking -> nativeString("Reading aloud") to nativeString("Stop")
      MessageSpeechPhase.Failed -> nativeString("Couldn’t read aloud") to nativeString("Retry")
      MessageSpeechPhase.AudioInUse -> nativeString("Another app is using audio") to nativeString("Retry")
    }
  Row(
    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(10.dp),
  ) {
    if (phase == MessageSpeechPhase.Preparing) {
      ClawSpinner(contentDescription = null, size = 19.dp)
    } else {
      val icon = if (phase == MessageSpeechPhase.Speaking) R.drawable.ic_symbol_volume_up else R.drawable.ic_symbol_volume_off
      Icon(ImageVector.vectorResource(icon), contentDescription = null, modifier = Modifier.size(19.dp), tint = ClawTheme.colors.textMuted)
    }
    Text(label, style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium), color = ClawTheme.colors.textMuted)
    ClawTextButton(action, onToggle, contentPadding = PaddingValues(horizontal = 10.dp, vertical = 8.dp))
  }
}
