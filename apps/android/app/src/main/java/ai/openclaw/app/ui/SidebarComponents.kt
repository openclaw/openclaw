package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.sessionColor
import ai.openclaw.app.ui.design.sessionColorStripe
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val sidebarRowShape = RoundedCornerShape(26.dp)
private val sidebarChildIndent = 16.dp

internal val sidebarRowStyle: TextStyle = ClawTheme.type.body.copy(fontSize = 15.sp, lineHeight = 22.5.sp)

@Composable
internal fun SidebarSectionLabel(label: String) {
  Text(
    text = label,
    modifier = Modifier.padding(start = 16.dp, top = 14.dp, end = 16.dp, bottom = 4.dp).semantics { heading() },
    style = ClawTheme.type.groupLabel,
    color = ClawTheme.colors.textMuted,
  )
}

@Composable
internal fun SidebarCollapsibleHeader(
  label: String,
  expanded: Boolean,
  onClick: () -> Unit,
  leading: (@Composable () -> Unit)? = null,
  trailing: (@Composable () -> Unit)? = null,
  request: SidebarAttention? = null,
  hiddenSignal: SessionSignal? = null,
) {
  val signal = if (request != null) SessionSignal.Decision else hiddenSignal
  val state =
    listOfNotNull(
      nativeString(if (expanded) "Expanded" else "Collapsed"),
      request?.status ?: signal?.let(::sessionSignalLabel),
    ).joinToString(", ")
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .clip(sidebarRowShape)
        .clickable(role = Role.Button, onClick = onClick)
        .semantics { stateDescription = state }
        .padding(horizontal = 16.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    leading?.invoke()
    Text(
      text = label,
      modifier = Modifier.weight(1f),
      style = ClawTheme.type.groupLabel,
      color = ClawTheme.colors.textMuted,
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
    signal?.let { SessionSignalMark(it, request) }
    trailing?.invoke()
    SidebarDisclosureIcon(expanded)
  }
}

@Composable
internal fun SidebarDisclosureIcon(expanded: Boolean) {
  Icon(
    imageVector = ImageVector.vectorResource(if (expanded) R.drawable.ic_symbol_expand_less else R.drawable.ic_symbol_expand_more),
    contentDescription = null,
    modifier = Modifier.size(18.dp),
    tint = ClawTheme.colors.textMuted,
  )
}

@Composable
internal fun SidebarActionRow(
  label: String,
  onClick: () -> Unit,
) {
  SidebarRow(selected = null, onClick = onClick) {
    Text(label, Modifier.weight(1f), style = sidebarRowStyle, color = ClawTheme.colors.textMuted)
  }
}

@Composable
internal fun SidebarStatus(
  text: String,
  progress: Boolean = false,
) {
  Row(
    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    if (progress) ClawSpinner(contentDescription = null, size = 14.dp, strokeWidth = 2.dp)
    Text(text = text, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
  }
}

@Composable
internal fun SidebarNavigationRow(
  destination: SidebarDestination,
  selected: Boolean,
  onClick: () -> Unit,
  signal: SessionSignal? = null,
  request: SidebarAttention? = null,
) {
  SidebarRow(selected = selected, onClick = onClick, state = request?.status ?: signal?.let(::sessionSignalLabel)) {
    ClawRowIcon(destination.icon())
    SidebarRowTitle(destination.localizedLabel(), selected)
    signal?.let { SessionSignalMark(it, request) }
  }
}

@Composable
internal fun RowScope.SidebarRowTitle(
  title: String,
  selected: Boolean,
  strong: Boolean = false,
  enabled: Boolean = true,
  detail: String? = null,
) {
  Column(Modifier.weight(1f)) {
    Text(
      text = title,
      style = if (strong) sidebarRowStyle.copy(fontWeight = FontWeight.Bold) else sidebarRowStyle,
      color =
        when {
          selected -> ClawTheme.colors.selectedText
          enabled -> ClawTheme.colors.text
          else -> ClawTheme.colors.textMuted
        },
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
    if (!detail.isNullOrEmpty()) {
      Text(
        text = detail,
        style = ClawTheme.type.captionSmall,
        color = if (selected) ClawTheme.colors.selectedTextMuted else ClawTheme.colors.textMuted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
    }
  }
}

internal data class SidebarSessionChildren(
  val expanded: Boolean,
  val hiddenSignal: SessionSignal?,
  val onToggle: () -> Unit,
)

@Composable
internal fun SidebarSessionRow(
  session: ChatSessionEntry,
  selected: Boolean,
  onClick: () -> Unit,
  onOpenActions: (() -> Unit)?,
  request: SidebarAttention? = null,
  needsDecision: Boolean = request != null,
  depth: Int = 0,
  children: SidebarSessionChildren? = null,
) {
  val signal = session.signal(needsDecision) ?: children?.hiddenSignal?.takeUnless { children.expanded }
  SidebarRow(
    selected = selected,
    onClick = onClick,
    state = request?.status ?: signal?.let(::sessionSignalLabel),
    stripeColor = ClawTheme.colors.sessionColor(session.color),
    onLongClick = onOpenActions,
    depth = depth,
  ) {
    SidebarRowTitle(
      title = sessionPresentationTitle(session) { session.key },
      selected = selected,
      strong = signal == SessionSignal.Unread,
    )
    signal?.let { SessionSignalMark(it, request) }
    children?.let { SidebarSessionChildrenToggle(it) }
  }
}

@Composable
private fun SidebarSessionChildrenToggle(children: SidebarSessionChildren) {
  val label = nativeString(if (children.expanded) "Collapse child sessions" else "Expand child sessions")
  Box(
    modifier =
      Modifier
        .size(ClawTheme.spacing.touchTarget)
        .clip(CircleShape)
        .clickable(role = Role.Button, onClick = children.onToggle)
        .semantics { contentDescription = label }
        .testTag("sidebar-session-children-toggle"),
    contentAlignment = Alignment.Center,
  ) {
    SidebarDisclosureIcon(children.expanded)
  }
}

@Composable
internal fun SidebarRow(
  selected: Boolean?,
  onClick: () -> Unit,
  state: String? = null,
  enabled: Boolean = true,
  stripeColor: Color? = null,
  onLongClick: (() -> Unit)? = null,
  depth: Int = 0,
  content: @Composable RowScope.() -> Unit,
) {
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .clip(sidebarRowShape)
        .background(if (selected == true) ClawTheme.colors.accentSoft else Color.Transparent)
        .sessionColorStripe(stripeColor)
        .combinedClickable(
          enabled = enabled,
          role = Role.Button,
          onLongClickLabel = onLongClick?.let { nativeString("Session actions") },
          onLongClick = onLongClick,
          onClick = onClick,
        ).semantics {
          if (selected != null) this.selected = selected
          if (state != null) stateDescription = state
        }.padding(start = 16.dp + sidebarChildIndent * depth, end = 16.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(14.dp),
    content = content,
  )
}
