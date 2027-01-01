package ai.openclaw.app.ui.chat

import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.layout
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun ChatSystemNoticeRow(item: ChatTimelineItem.SystemNotice) {
  ChatEventLine(label = item.label, body = item.body)
}

@Composable
internal fun ChatSystemDividerRow(item: ChatTimelineItem.SystemDivider) {
  ChatEventLine(label = listOfNotNull(item.label, item.metric).joinToString(" · "), body = item.secondary)
}

/** A quiet divider for something that happened to the conversation rather than in it. */
@Composable
internal fun ChatEventLine(
  label: String,
  modifier: Modifier = Modifier,
  body: String? = null,
) {
  val style = ClawTheme.type.captionSmall.copy(fontWeight = FontWeight.Medium, lineHeight = 18.sp, textAlign = TextAlign.Center)
  Column(modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
      HorizontalDivider(Modifier.weight(1f), color = ClawTheme.colors.border)
      Text(label, Modifier.leaveRoomForLines(), style = style, color = ClawTheme.colors.textMuted)
      HorizontalDivider(Modifier.weight(1f), color = ClawTheme.colors.border)
    }
    body?.takeIf { it.isNotBlank() }?.let { Text(it, style = style, color = ClawTheme.colors.textMuted) }
  }
}

/** A short label gives its spare width to the lines; a long one wraps before they disappear. */
private fun Modifier.leaveRoomForLines(): Modifier =
  layout { measurable, constraints ->
    val label = measurable.measure(constraints.copy(maxWidth = (constraints.maxWidth - 72.dp.roundToPx()).coerceAtLeast(constraints.minWidth)))
    layout(label.width, label.height) { label.place(0, 0) }
  }
