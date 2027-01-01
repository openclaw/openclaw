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
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.zIndex
import kotlin.math.abs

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
  canMoveUp: Boolean,
  canMoveDown: Boolean,
  onMove: (Int) -> Boolean,
  onDragActiveChange: (Boolean) -> Unit,
  pinned: Boolean? = null,
) {
  val currentOnMove by rememberUpdatedState(onMove)
  val pinState = pinned?.let { nativeString(if (it) "Pinned" else "Not pinned") }
  val moveUp = nativeString("Move up")
  val moveDown = nativeString("Move down")
  SidebarRow(
    selected = selected,
    onClick = onClick,
    state = pinState,
    dragKey = destination,
    onDragCommit = { onMove(it) },
    onDragActiveChange = onDragActiveChange,
    commitOnRelease = false,
    semantics =
      Modifier.semantics {
        customActions =
          buildList {
            if (canMoveUp) add(CustomAccessibilityAction(moveUp) { currentOnMove(-1) })
            if (canMoveDown) add(CustomAccessibilityAction(moveDown) { currentOnMove(1) })
          }
      },
  ) {
    ClawRowIcon(destination.icon())
    SidebarRowTitle(destination.localizedLabel(), selected)
    if (pinned == true) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted)
    }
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
  onDragCommit: ((Int) -> Unit)? = null,
  onDragActiveChange: (Boolean) -> Unit = {},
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
    dragKey = session.key,
    onDragCommit = onDragCommit,
    onDragActiveChange = onDragActiveChange,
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
  dragKey: Any? = null,
  onDragCommit: ((Int) -> Unit)? = null,
  onDragActiveChange: (Boolean) -> Unit = {},
  commitOnRelease: Boolean = true,
  depth: Int = 0,
  semantics: Modifier = Modifier,
  content: @Composable RowScope.() -> Unit,
) {
  SidebarRowDrag(
    dragKey = dragKey,
    enabled = enabled,
    onDragCommit = onDragCommit,
    onDragActiveChange = onDragActiveChange,
    commitOnRelease = commitOnRelease,
  ) { dragging, dragModifier ->
    val fill =
      when {
        selected == true -> ClawTheme.colors.accentSoft
        dragging -> ClawTheme.colors.surfacePressed
        else -> Color.Transparent
      }
    val action =
      if (selected == null) {
        Modifier.clickable(enabled = enabled, role = Role.Button, onClick = onClick)
      } else {
        Modifier.selectable(selected = selected, enabled = enabled, role = Role.Button, onClick = onClick)
      }
    Row(
      modifier =
        Modifier
          .fillMaxWidth()
          .heightIn(min = ClawTheme.spacing.touchTarget)
          .clip(sidebarRowShape)
          .background(fill)
          .sessionColorStripe(stripeColor)
          .then(action)
          .then(if (state == null) Modifier else Modifier.semantics { stateDescription = state })
          .then(semantics)
          .then(dragModifier)
          .padding(start = 16.dp + sidebarChildIndent * depth, end = 16.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(14.dp),
      content = content,
    )
  }
}

@Composable
private fun SidebarRowDrag(
  dragKey: Any?,
  enabled: Boolean = true,
  onDragCommit: ((Int) -> Unit)?,
  onDragActiveChange: (Boolean) -> Unit,
  commitOnRelease: Boolean = true,
  content: @Composable (visualDragging: Boolean, dragModifier: Modifier) -> Unit,
) {
  val dragThresholdPx = with(LocalDensity.current) { 48.dp.toPx() }
  val haptic = LocalHapticFeedback.current
  val currentOnDragCommit by rememberUpdatedState(onDragCommit)
  val currentOnDragActiveChange by rememberUpdatedState(onDragActiveChange)
  var dragOffset by remember(dragKey) { mutableFloatStateOf(0f) }
  var dragging by remember(dragKey) { mutableStateOf(false) }
  val cancelDrag = {
    dragOffset = 0f
    if (dragging) {
      dragging = false
      currentOnDragActiveChange(false)
    }
  }
  val finishDrag = {
    val commit = currentOnDragCommit
    if (commitOnRelease && commit != null && abs(dragOffset) >= dragThresholdPx) {
      commit(if (dragOffset < 0f) -1 else 1)
    }
    cancelDrag()
  }
  val dragModifier =
    if (!enabled || onDragCommit == null) {
      Modifier
    } else {
      Modifier.pointerInput(dragKey, dragThresholdPx) {
        // Compose owns pointer cancellation; a fold during a held drag is best effort.
        detectDragGesturesAfterLongPress(
          onDragStart = {
            dragOffset = 0f
            dragging = true
            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
            currentOnDragActiveChange(true)
          },
          onDragEnd = finishDrag,
          onDragCancel = cancelDrag,
        ) { change, dragAmount ->
          change.consume()
          dragOffset += dragAmount.y
          if (!commitOnRelease && abs(dragOffset) >= dragThresholdPx) {
            val direction = if (dragOffset < 0f) -1 else 1
            currentOnDragCommit?.invoke(direction)
            dragOffset -= direction * dragThresholdPx
          }
        }
      }
    }

  val visualDragging = dragging
  Box(
    modifier =
      Modifier
        .fillMaxWidth()
        .zIndex(if (visualDragging) 1f else 0f)
        .graphicsLayer {
          translationY = if (visualDragging) dragOffset else 0f
          scaleX = if (visualDragging) 1.015f else 1f
          scaleY = if (visualDragging) 1.015f else 1f
          shadowElevation = if (visualDragging) 10.dp.toPx() else 0f
        },
  ) {
    content(visualDragging, dragModifier)
    if (visualDragging) {
      HorizontalDivider(
        color = ClawTheme.colors.primary,
        thickness = 2.dp,
        modifier = Modifier.align(if (dragOffset < 0f) Alignment.TopCenter else Alignment.BottomCenter),
      )
    }
  }
}
