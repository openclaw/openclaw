package ai.openclaw.app.ui.chat

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
internal fun ChatComposerActivity(
  preparingAttachments: Boolean,
  queuingMessage: Boolean,
  modifier: Modifier = Modifier,
) {
  if (!preparingAttachments && !queuingMessage) return
  Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(4.dp)) {
    if (preparingAttachments) ChatComposerActivityRow(nativeString("Preparing attachments…"))
    if (queuingMessage) ChatComposerActivityRow(nativeString("Queuing message…"))
  }
}

@Composable
private fun ChatComposerActivityRow(label: String) {
  Row(
    modifier = Modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(6.dp),
  ) {
    CircularProgressIndicator(modifier = Modifier.size(14.dp), color = ClawTheme.colors.primary, strokeWidth = 2.dp)
    Text(text = label, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
  }
}
