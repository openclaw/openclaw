package ai.openclaw.app.ui.chat

import ai.openclaw.app.NodeApp
import ai.openclaw.app.chat.ChatDiffStat
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.util.Locale

/** The line for one stretch of tool calls. It opens Activity instead of growing inside the chat. */
@Composable
internal fun ChatToolActivityLine(
  item: ChatTimelineItem.ToolActivity,
  waitingForApproval: Boolean,
  thinking: Boolean,
  onOpen: (String) -> Unit,
) {
  val steps = item.activitySteps(waitingForApproval).filterIsInstance<ChatActivityStep.Tool>()
  val live = item.live && !waitingForApproval
  val labels = toolActivityLabels()
  val label =
    when {
      live -> steps.lastOrNull { it.running }?.let { runningToolLabel(it.activity) } ?: workingLabel(thinking)

      // A command waiting for approval has not run, so it cannot be counted yet.
      waitingForApproval -> completedToolGroupSummary(item.copy(tools = item.tools.filter { item.liveTools[it.identity]?.isComplete ?: (it.identity in item.settledToolKeys) }), labels).ifEmpty { return }

      else -> openOutcomeLabel(completedToolGroupSummary(item, labels).ifEmpty { nativeString("Worked") }, item)
    }
  ChatActivityLine(label = label, expanded = null, onClick = { steps.firstOrNull()?.let { onOpen(it.key) } }, live = live)
}

@Composable
internal fun toolActivityLabels(): Map<String, String> = (LocalContext.current.applicationContext as NodeApp).toolActivityLabels

internal fun readableToolName(name: String): String =
  name
    .trim()
    .replace('_', ' ')
    .replace('.', ' ')
    .split(Regex("\\s+"))
    .filter(String::isNotEmpty)
    .joinToString(" ") { word -> word.replaceFirstChar { it.titlecase(Locale.US) } }
    .ifEmpty { nativeString("Tool") }

@Composable
internal fun DiffStatChips(diff: ChatDiffStat) {
  Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
    if (diff.added > 0) {
      DiffStatChip(text = nativeString("+\${diff.added}", diff.added), color = ClawTheme.colors.success, background = ClawTheme.colors.successSoft)
    }
    if (diff.removed > 0) {
      DiffStatChip(text = nativeString("−\${diff.removed}", diff.removed), color = ClawTheme.colors.danger, background = ClawTheme.colors.dangerSoft)
    }
  }
}

@Composable
private fun DiffStatChip(
  text: String,
  color: Color,
  background: Color,
) {
  Surface(shape = RoundedCornerShape(ClawTheme.radii.control), color = background) {
    Text(
      text = text,
      modifier = Modifier.padding(horizontal = 5.dp, vertical = 1.dp),
      style = ClawTheme.type.caption.copy(fontWeight = FontWeight.SemiBold),
      color = color,
      maxLines = 1,
    )
  }
}
