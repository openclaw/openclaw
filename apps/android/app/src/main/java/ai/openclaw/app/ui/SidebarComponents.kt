package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.isSessionRunActive
import ai.openclaw.app.chat.isWaitingForBackgroundCommand
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.sessionColor
import ai.openclaw.app.ui.design.sessionColorStripe
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.HourglassEmpty
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.NavigationDrawerItem
import androidx.compose.material3.NavigationDrawerItemDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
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
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import kotlin.math.abs

@Composable
internal fun SidebarSearchField(
  query: String,
  onQueryChange: (String) -> Unit,
  palette: SidebarPalette,
  modifier: Modifier = Modifier,
) {
  OutlinedTextField(
    value = query,
    onValueChange = onQueryChange,
    modifier = modifier.fillMaxWidth().testTag("sidebar-search"),
    singleLine = true,
    label = { Text(nativeString("Search sessions")) },
    leadingIcon = {
      Icon(
        imageVector = Icons.Default.Search,
        contentDescription = null,
      )
    },
    trailingIcon = {
      if (query.isNotEmpty()) {
        IconButton(onClick = { onQueryChange("") }, modifier = Modifier.size(48.dp)) {
          Icon(
            imageVector = Icons.Default.Close,
            contentDescription = nativeString("Clear session search"),
          )
        }
      }
    },
    colors =
      OutlinedTextFieldDefaults.colors(
        focusedTextColor = palette.text,
        unfocusedTextColor = palette.text,
        focusedContainerColor = palette.elevated,
        unfocusedContainerColor = palette.elevated,
        cursorColor = palette.text,
        focusedBorderColor = ClawTheme.colors.primary,
        unfocusedBorderColor = palette.hairline,
        focusedLabelColor = palette.text,
        unfocusedLabelColor = palette.muted,
        focusedLeadingIconColor = palette.text,
        unfocusedLeadingIconColor = palette.muted,
        focusedTrailingIconColor = palette.text,
        unfocusedTrailingIconColor = palette.muted,
      ),
  )
}

@Composable
internal fun SidebarSectionTitle(
  label: String,
  palette: SidebarPalette,
  modifier: Modifier = Modifier,
) {
  Text(
    text = label,
    style = ClawTheme.type.caption.copy(fontWeight = FontWeight.SemiBold),
    color = palette.muted,
    modifier = modifier.semantics { heading() }.padding(horizontal = 12.dp, vertical = 6.dp),
    maxLines = 1,
  )
}

@Composable
internal fun SidebarDisclosureIcon(
  expanded: Boolean,
  palette: SidebarPalette,
) {
  Icon(
    imageVector = if (expanded) Icons.Default.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
    contentDescription = null,
    tint = palette.muted,
    modifier = Modifier.size(18.dp),
  )
}

@Composable
internal fun SidebarCollapsibleHeader(
  label: String,
  expanded: Boolean,
  palette: SidebarPalette,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  iconContent: (@Composable () -> Unit)? = null,
  trailingContent: (@Composable () -> Unit)? = null,
  attention: SidebarAttention? = null,
  /** Work in children this collapsed section hides; announced with the expansion state. */
  hiddenActivity: SidebarSessionActivity? = null,
) {
  val expansionState = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
  val activityState = hiddenActivity?.let { sidebarSessionActivityLabel(it) }
  Row(
    modifier =
      modifier
        .fillMaxWidth()
        .heightIn(min = 48.dp)
        .clip(RoundedCornerShape(10.dp))
        .clickable(role = Role.Button, onClick = onClick)
        .semantics { stateDescription = listOfNotNull(expansionState, activityState).joinToString(", ") }
        .padding(horizontal = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    SidebarDisclosureIcon(expanded, palette)
    iconContent?.invoke()
    Text(
      text = label,
      style = ClawTheme.type.body,
      color = palette.text,
      modifier = Modifier.weight(1f),
      maxLines = 1,
      overflow = TextOverflow.Ellipsis,
    )
    attention?.let { SidebarAttentionIndicator(it, palette) }
    hiddenActivity?.let { SidebarSessionActivityIndicator(activity = it, palette = palette) }
    trailingContent?.invoke()
  }
}

@Composable
internal fun SidebarActionRow(
  label: String,
  icon: ImageVector,
  palette: SidebarPalette,
  onClick: () -> Unit,
) {
  SidebarRowSurface(selected = null, palette = palette, onClick = onClick) {
    Spacer(modifier = Modifier.size(28.dp))
    Text(
      text = label,
      style = ClawTheme.type.body,
      color = palette.muted,
      modifier = Modifier.weight(1f),
      maxLines = 1,
    )
    Icon(imageVector = icon, contentDescription = null, tint = palette.muted, modifier = Modifier.size(18.dp))
  }
}

@Composable
internal fun SidebarNavigationRow(
  destination: SidebarDestination,
  selected: Boolean,
  pinned: Boolean? = null,
  palette: SidebarPalette,
  onClick: () -> Unit,
  canMoveUp: Boolean,
  canMoveDown: Boolean,
  onMove: (Int) -> Boolean,
  onDragActiveChange: (Boolean) -> Unit,
) {
  val currentOnMove by rememberUpdatedState(onMove)
  val pinStateDescription =
    pinned?.let { nativeString(if (it) "Pinned" else "Not pinned") }
  val moveUpLabel = nativeString("Move up")
  val moveDownLabel = nativeString("Move down")

  SidebarRowDrag(
    dragKey = destination,
    onDragCommit = { onMove(it) },
    onDragActiveChange = onDragActiveChange,
    commitOnRelease = false,
  ) { visualDragging, dragModifier ->
    NavigationDrawerItem(
      label = {
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
        ) {
          Text(
            text = destination.localizedLabel(),
            style = ClawTheme.type.body,
            modifier = Modifier.weight(1f),
            maxLines = 1,
          )
          if (pinned == true) {
            Icon(
              painter = painterResource(R.drawable.ic_web_check),
              contentDescription = nativeString("Pinned"),
              tint = palette.text,
              modifier = Modifier.size(18.dp),
            )
          }
        }
      },
      selected = selected,
      onClick = onClick,
      icon = {
        Icon(
          imageVector = destination.icon,
          contentDescription = null,
          modifier = Modifier.size(20.dp),
        )
      },
      modifier =
        Modifier
          .fillMaxWidth()
          .heightIn(min = 48.dp)
          .semantics {
            if (pinStateDescription != null) stateDescription = pinStateDescription
            customActions =
              buildList {
                if (canMoveUp) add(CustomAccessibilityAction(moveUpLabel) { currentOnMove(-1) })
                if (canMoveDown) add(CustomAccessibilityAction(moveDownLabel) { currentOnMove(1) })
              }
          }.then(dragModifier),
      shape = RoundedCornerShape(10.dp),
      colors =
        NavigationDrawerItemDefaults.colors(
          selectedContainerColor = palette.selection,
          unselectedContainerColor = if (visualDragging) palette.elevated else Color.Transparent,
          selectedIconColor = palette.text,
          unselectedIconColor = palette.text,
          selectedTextColor = palette.text,
          unselectedTextColor = palette.text,
        ),
    )
  }
}

internal enum class SidebarSessionActivity {
  Queued,
  Running,
  WaitingForCommand,
  WaitingForCommandUnread,
  Unread,
  Failed,
}

private val sidebarFailureStatuses = setOf("failed", "timeout", "killed", "error")

internal fun sidebarSessionActivity(
  status: String?,
  lastRunError: String?,
  hasActiveRun: Boolean?,
  unread: Boolean,
  continuing: Boolean = false,
  waitingForCommand: Boolean = false,
): SidebarSessionActivity? {
  val normalizedStatus = status?.trim()?.lowercase()
  val active = isSessionRunActive(hasActiveRun, normalizedStatus)
  return when {
    !lastRunError.isNullOrBlank() || normalizedStatus in sidebarFailureStatuses -> SidebarSessionActivity.Failed
    normalizedStatus == "queued" && active -> SidebarSessionActivity.Queued
    continuing || active -> SidebarSessionActivity.Running
    waitingForCommand && unread -> SidebarSessionActivity.WaitingForCommandUnread
    waitingForCommand -> SidebarSessionActivity.WaitingForCommand
    unread -> SidebarSessionActivity.Unread
    else -> null
  }
}

internal fun ChatSessionEntry.sidebarActivity(continuing: Boolean = false): SidebarSessionActivity? =
  sidebarSessionActivity(status, lastRunError, hasActiveRun, unread == true, continuing, waitingForCommand = isWaitingForBackgroundCommand())

internal fun sidebarSessionActivityLabel(activity: SidebarSessionActivity): String =
  when (activity) {
    SidebarSessionActivity.Failed -> nativeString("Run failed")
    SidebarSessionActivity.Queued -> nativeString("Queued")
    SidebarSessionActivity.Running -> nativeString("Working")
    SidebarSessionActivity.WaitingForCommand -> nativeString("Waiting for a background command")
    SidebarSessionActivity.WaitingForCommandUnread ->
      listOf(SidebarSessionActivity.WaitingForCommand, SidebarSessionActivity.Unread).joinToString(", ", transform = ::sidebarSessionActivityLabel)
    SidebarSessionActivity.Unread -> nativeString("Needs attention")
  }

@Composable
internal fun SidebarSessionActivityIndicator(
  activity: SidebarSessionActivity,
  palette: SidebarPalette,
) {
  when (activity) {
    SidebarSessionActivity.Queued,
    SidebarSessionActivity.Failed,
    -> {
      val failed = activity == SidebarSessionActivity.Failed
      Icon(
        imageVector = if (failed) Icons.Default.ErrorOutline else Icons.Default.HourglassEmpty,
        contentDescription = if (failed) nativeString("Run failed") else nativeString("Queued"),
        modifier = Modifier.size(if (failed) 16.dp else 15.dp),
        tint = if (failed) ClawTheme.colors.danger else palette.muted,
      )
    }

    SidebarSessionActivity.Running -> {
      CircularProgressIndicator(
        modifier = Modifier.size(15.dp).clearAndSetSemantics { stateDescription = nativeString("Working") },
        color = ClawTheme.colors.primary,
        strokeWidth = 2.dp,
      )
    }

    SidebarSessionActivity.WaitingForCommand,
    SidebarSessionActivity.WaitingForCommandUnread,
    -> {
      Row(
        modifier = Modifier.clearAndSetSemantics { stateDescription = sidebarSessionActivityLabel(activity) },
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Canvas(Modifier.size(15.dp)) {
          val dashes = PathEffect.dashPathEffect(floatArrayOf(2.805.dp.toPx(), 2.3.dp.toPx()))
          drawCircle(palette.muted, radius = 6.5.dp.toPx(), style = Stroke(2.dp.toPx(), pathEffect = dashes))
        }
        if (activity == SidebarSessionActivity.WaitingForCommandUnread) SidebarUnreadDot()
      }
    }

    SidebarSessionActivity.Unread -> {
      SidebarUnreadDot(Modifier.clearAndSetSemantics { stateDescription = sidebarSessionActivityLabel(activity) })
    }
  }
}

@Composable
private fun SidebarUnreadDot(modifier: Modifier = Modifier) {
  Box(modifier.size(7.dp).clip(CircleShape).background(ClawTheme.colors.primary))
}

/** Disclosure for a session row that owns nested child sessions. */
internal data class SidebarSessionChildren(
  val count: Int,
  val expanded: Boolean,
  /** Work hidden inside a collapsed parent, so it stays visible without expanding. */
  val collapsedActivity: SidebarSessionActivity?,
  val onToggle: () -> Unit,
)

private val sidebarChildIndent = 16.dp

@Composable
internal fun SidebarSessionRow(
  session: ChatSessionEntry,
  selected: Boolean,
  palette: SidebarPalette,
  onClick: () -> Unit,
  onDragCommit: ((Int) -> Unit)? = null,
  onDragActiveChange: (Boolean) -> Unit = {},
  attention: SidebarAttention? = null,
  depth: Int = 0,
  children: SidebarSessionChildren? = null,
) {
  val activity = session.sidebarActivity()
  val sessionStateDescription =
    attention?.status ?: activity?.let { sidebarSessionActivityLabel(it) } ?: nativeString("Selected").takeIf { selected }
  SidebarRowSurface(
    selected = selected,
    stateDescription = sessionStateDescription,
    palette = palette,
    stripeColor = ClawTheme.colors.sessionColor(session.color),
    onClick = onClick,
    dragKey = session.key,
    onDragCommit = onDragCommit,
    onDragActiveChange = onDragActiveChange,
    contentPadding = PaddingValues(start = 12.dp + sidebarChildIndent * depth, end = 12.dp, top = 8.dp, bottom = 8.dp),
  ) {
    Column(modifier = Modifier.weight(1f)) {
      Text(
        text = sessionPresentationTitle(session) { session.key },
        style = ClawTheme.type.body,
        color = palette.text,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      Text(
        text = attention?.status ?: sessionListSubtitle(session, fallback = sessionSourceLabel(session.key), activeRunLabel = sessionStateDescription),
        style = ClawTheme.type.caption,
        color = palette.muted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
    }
    if (attention != null) {
      SidebarAttentionIndicator(attention, palette)
    } else {
      activity?.let { SidebarSessionActivityIndicator(activity = it, palette = palette) }
    }
    if (session.pinned == true) {
      Icon(
        imageVector = Icons.Default.PushPin,
        contentDescription = nativeString("Pinned"),
        modifier = Modifier.size(13.dp),
        tint = palette.muted,
      )
    }
    children?.let { SidebarSessionChildrenToggle(it, palette) }
  }
}

@Composable
private fun SidebarSessionChildrenToggle(
  children: SidebarSessionChildren,
  palette: SidebarPalette,
) {
  // The toggle merges the count and chevron into one control, read as "3, Expand child sessions".
  Row(
    modifier =
      Modifier
        .heightIn(min = 48.dp)
        .clip(RoundedCornerShape(10.dp))
        .clickable(role = Role.Button, onClick = children.onToggle)
        .testTag("sidebar-session-children-toggle")
        .padding(horizontal = 6.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    if (!children.expanded) {
      children.collapsedActivity?.let { SidebarSessionActivityIndicator(activity = it, palette = palette) }
    }
    Text(text = children.count.toString(), style = ClawTheme.type.caption, color = palette.muted)
    Icon(
      imageVector = if (children.expanded) Icons.Default.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
      contentDescription =
        if (children.expanded) {
          nativeString("Collapse child sessions")
        } else {
          nativeString("Expand child sessions")
        },
      tint = palette.muted,
      modifier = Modifier.size(18.dp),
    )
  }
}

@Composable
internal fun SidebarRowSurface(
  selected: Boolean?,
  stateDescription: String? = null,
  palette: SidebarPalette,
  enabled: Boolean = true,
  stripeColor: Color? = null,
  onClick: () -> Unit,
  dragKey: Any? = null,
  onDragCommit: ((Int) -> Unit)? = null,
  onDragActiveChange: (Boolean) -> Unit = {},
  contentPadding: PaddingValues = PaddingValues(horizontal = 12.dp, vertical = 8.dp),
  content: @Composable RowScope.() -> Unit,
) {
  SidebarRowDrag(
    dragKey = dragKey,
    enabled = enabled,
    onDragCommit = onDragCommit,
    onDragActiveChange = onDragActiveChange,
  ) { visualDragging, dragModifier ->
    Row(
      modifier =
        Modifier
          .fillMaxWidth()
          .heightIn(min = 48.dp)
          .clip(RoundedCornerShape(10.dp))
          .background(
            if (selected == true) {
              palette.selection
            } else if (visualDragging) {
              palette.elevated
            } else {
              Color.Transparent
            },
          ).sessionColorStripe(stripeColor)
          .then(
            if (selected == null) {
              Modifier.clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            } else {
              Modifier.selectable(enabled = enabled, selected = selected, role = Role.Button, onClick = onClick)
            },
          ).then(
            if (stateDescription == null) {
              Modifier
            } else {
              Modifier.semantics { this.stateDescription = stateDescription }
            },
          ).then(dragModifier)
          .padding(contentPadding),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(10.dp),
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
