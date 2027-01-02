package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSubagent
import ai.openclaw.app.chat.ChatSubagentState
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/** Why the turn resumed, and how each child ended. Collapsing it leaves the reply in place. */
@Composable
internal fun ChatDelegationReceipt(
  item: ChatTimelineItem.DelegationReceipt,
  roster: List<ChatSubagent>,
  onOpen: (ChatSubagent) -> Unit,
) {
  var expanded by rememberSaveable(item.key) { mutableStateOf(true) }
  val children = item.children.map { completion -> completion.subagent(roster.firstOrNull { it.key == completion.sessionKey }) }
  val waited = item.waitedMs?.takeIf { it >= 1_000 }?.let(::formatChatDurationCompact)
  val label =
    when {
      waited != null -> nativeString("Resumed after waiting \$waited", waited)
      children.size == 1 -> nativeString("1 subagent finished")
      else -> nativeString("\$count subagents finished", children.size)
    }
  Column {
    ChatActivityLine(label = label, expanded = expanded, onClick = { expanded = !expanded }, icon = R.drawable.ic_symbol_history, activity = false)
    if (!expanded) return@Column
    children.mapNotNull { it.interruption() }.takeIf { it.isNotEmpty() }?.let { notes ->
      Text(notes.joinToString(" "), Modifier.padding(vertical = 8.dp), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
    }
    children.forEach { child ->
      SubagentRow(child, { onOpen(child) }, PaddingValues(horizontal = 4.dp, vertical = 12.dp), spacing = 16.dp, nameColor = ClawTheme.colors.textMuted)
    }
  }
}

private fun ChatSubagent.interruption(): String? =
  when (state) {
    ChatSubagentState.Failed -> nativeString("\$name failed.", name)
    ChatSubagentState.TimedOut -> nativeString("\$name timed out.", name)
    ChatSubagentState.Stopped -> nativeString("\$name was stopped.", name)
    else -> null
  }

/** The turn is quiet because its children are still at work. One child is named and opens directly. */
@Composable
internal fun ChatSubagentWaitLine(
  children: List<ChatSubagent>,
  onOpen: (ChatSubagent?) -> Unit,
) {
  val only = children.singleOrNull { !it.state.finished }
  val label = if (only == null) nativeString("Waiting on subagents") else nativeString("Waiting on \$name", only.name)
  Row(
    Modifier
      .clip(RoundedCornerShape(ClawTheme.radii.control))
      .clickable(role = Role.Button) { onOpen(only) }
      .heightIn(min = ClawTheme.spacing.touchTarget)
      .semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
    horizontalArrangement = Arrangement.spacedBy(10.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    if (only == null) SubagentGlyph(20.dp, ClawTheme.colors.textMuted) else SubagentMark(only.key, 20.dp)
    Row(Modifier.weight(1f, fill = false), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
      Text(label, Modifier.weight(1f, fill = false), style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold), color = ClawTheme.colors.textMuted, maxLines = 1, overflow = TextOverflow.Ellipsis)
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_chevron_right), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted.copy(alpha = 0.7f))
    }
  }
}
