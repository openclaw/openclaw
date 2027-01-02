package ai.openclaw.app.ui

import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.SessionSnooze
import ai.openclaw.app.chat.isSessionRunActive
import ai.openclaw.app.chat.isWaitingForBackgroundCommand
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.sessionColor
import ai.openclaw.app.ui.design.sessionColorStripe
import androidx.compose.animation.core.Animatable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.awaitHorizontalTouchSlopOrCancellation
import androidx.compose.foundation.gestures.horizontalDrag
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

@Composable
internal fun SessionRow(
  entry: SessionTreeEntry,
  request: SidebarAttention?,
  needsDecision: Boolean,
  snoozed: Boolean,
  nowMs: Long,
  use24Hour: Boolean,
  expanded: Boolean,
  onToggleExpanded: () -> Unit,
  endsFamily: Boolean,
  onClick: () -> Unit,
  onOpenActions: () -> Unit,
  onWake: (() -> Unit)? = null,
) {
  if (entry.depth > 0) {
    SessionChildRow(entry, request, needsDecision, expanded, onToggleExpanded, endsFamily, onClick, onOpenActions)
    return
  }
  val session = entry.session
  val signal = session.signal(needsDecision) ?: entry.descendantState.signal.takeUnless { expanded && entry.hasChildren }
  val unread = session.unread == true
  val strong = unread || signal == SessionSignal.Decision
  val wakeAtMs = session.localSnoozeWakeMs?.takeIf { snoozed }
  val detail = wakeAtMs?.let { SessionSnooze.wakeLabel(it, nowMs) } ?: sessionDetail(session, request, nowMs)
  val state = request?.status ?: signal?.let(::sessionSignalLabel) ?: nativeString("Unread").takeIf { unread }
  val largeText = LocalDensity.current.fontScale >= 1.6f
  val time = session.activityAtMs?.takeIf { wakeAtMs == null }?.let { sessionTimeLabel(it, nowMs, use24Hour) }
  val timeText: @Composable () -> Unit = {
    if (time != null) {
      Text(
        text = time,
        style = ClawTheme.type.captionSmall.copy(lineHeight = 18.sp, fontWeight = if (unread) FontWeight.Bold else FontWeight.Medium),
        color = if (unread) ClawTheme.colors.text else ClawTheme.colors.textMuted,
        maxLines = 1,
      )
    }
  }

  Box(Modifier.fillMaxWidth().swipeToOpen(onOpenActions)) {
    Column(
      modifier =
        Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(ClawTheme.radii.button))
          .sessionColorStripe(ClawTheme.colors.sessionColor(session.color))
          .semantics { if (state != null) stateDescription = state }
          .combinedClickable(
            role = Role.Button,
            onLongClickLabel = nativeString("Session actions"),
            onLongClick = onOpenActions,
            onClick = onClick,
          ).heightIn(min = 74.dp)
          .padding(horizontal = 20.dp, vertical = 13.dp),
      verticalArrangement = Arrangement.spacedBy(if (largeText) 4.dp else 3.dp, Alignment.CenterVertically),
    ) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
          if (signal == SessionSignal.Unread) SessionSignalMark(signal, dotSize = 8.dp)
          Text(
            text = sessionPresentationTitle(session) { nativeString("Main chat") },
            modifier = Modifier.weight(1f, fill = false),
            style = ClawTheme.type.body.copy(lineHeight = 22.4.sp, letterSpacing = (-0.2).sp, fontWeight = if (strong) FontWeight.Bold else FontWeight.SemiBold),
            color = ClawTheme.colors.text,
            maxLines = if (largeText) 2 else 1,
            overflow = TextOverflow.Ellipsis,
          )
          if (session.pinned == true) {
            Icon(
              ImageVector.vectorResource(R.drawable.ic_symbol_push_pin),
              contentDescription = nativeString("Pinned"),
              modifier = Modifier.size(15.dp),
              tint = ClawTheme.colors.textMuted,
            )
          }
        }
        if (!largeText) timeText()
      }
      if (detail.isNotEmpty()) {
        Row(
          modifier =
            Modifier.padding(
              end =
                if (onWake != null) {
                  84.dp
                } else if (entry.hasChildren) {
                  36.dp
                } else {
                  0.dp
                },
            ),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
          when {
            wakeAtMs != null -> {
              Icon(
                ImageVector.vectorResource(R.drawable.ic_symbol_snooze),
                contentDescription = null,
                modifier = Modifier.size(17.dp),
                tint = ClawTheme.colors.textMuted,
              )
            }

            signal != null && signal != SessionSignal.Unread -> {
              SessionSignalMark(signal, request, iconSize = 17.dp, spinnerSize = 14.dp, spinnerStroke = 2.dp)
            }
          }
          Text(
            text = detail,
            style = ClawTheme.type.label.copy(lineHeight = 20.2.sp, fontWeight = if (strong) FontWeight.Bold else FontWeight.Normal),
            color =
              when {
                signal == SessionSignal.Decision -> ClawTheme.colors.warning
                unread -> ClawTheme.colors.text
                else -> ClawTheme.colors.textMuted
              },
            maxLines = if (largeText) 2 else 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
      if (largeText) timeText()
    }
    onWake?.let { ClawTextButton(nativeString("Wake"), onClick = it, modifier = Modifier.align(Alignment.BottomEnd).padding(end = 8.dp)) }
    if (entry.hasChildren) SessionFamilyToggle(expanded, onToggleExpanded, Modifier.align(Alignment.BottomEnd).padding(end = 8.dp))
  }
}

@Composable
private fun SessionFamilyToggle(
  expanded: Boolean,
  onToggle: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ClawPlainIconButton(
    icon = ImageVector.vectorResource(if (expanded) R.drawable.ic_symbol_expand_less else R.drawable.ic_symbol_expand_more),
    contentDescription = nativeString(if (expanded) "Collapse child sessions" else "Expand child sessions"),
    onClick = onToggle,
    modifier = modifier,
    tint = ClawTheme.colors.textMuted,
  )
}

@Composable
private fun SessionChildRow(
  entry: SessionTreeEntry,
  request: SidebarAttention?,
  needsDecision: Boolean,
  expanded: Boolean,
  onToggleExpanded: () -> Unit,
  endsFamily: Boolean,
  onClick: () -> Unit,
  onOpenActions: () -> Unit,
) {
  val session = entry.session
  val signal = session.signal(needsDecision) ?: entry.descendantState.signal.takeUnless { expanded && entry.hasChildren }
  val state = request?.status ?: signal?.let(::sessionSignalLabel)
  val line = ClawTheme.colors.border
  Box(
    Modifier
      .fillMaxWidth()
      .padding(bottom = if (endsFamily) 8.dp else 0.dp)
      .drawBehind {
        val width = 2.dp.toPx()
        val start = 24.dp.toPx()
        drawRect(line, Offset(if (layoutDirection == LayoutDirection.Ltr) start else size.width - start - width, 0f), Size(width, size.height))
      }.padding(start = 42.dp + 16.dp * (entry.depth - 1).coerceAtMost(2), end = 16.dp)
      .swipeToOpen(onOpenActions),
  ) {
    Row(
      modifier =
        Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(ClawTheme.radii.card))
          .semantics { if (state != null) stateDescription = state }
          .combinedClickable(
            role = Role.Button,
            onLongClickLabel = nativeString("Session actions"),
            onLongClick = onOpenActions,
            onClick = onClick,
          ).heightIn(min = ClawTheme.spacing.touchTarget)
          .padding(start = 12.dp, end = if (entry.hasChildren) 0.dp else 12.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
      Text(
        text = sessionPresentationTitle(session) { session.key },
        modifier = Modifier.weight(1f).padding(vertical = 7.dp),
        style = if (session.unread == true) ClawTheme.type.body.copy(fontWeight = FontWeight.Bold) else ClawTheme.type.body,
        color = ClawTheme.colors.text,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
      )
      signal?.let { SessionSignalMark(it, request) }
      if (entry.hasChildren) SessionFamilyToggle(expanded, onToggleExpanded)
    }
  }
}

@Composable
private fun Modifier.swipeToOpen(onOpen: () -> Unit): Modifier {
  val currentOnOpen by rememberUpdatedState(onOpen)
  val scope = rememberCoroutineScope()
  val offset = remember { Animatable(0f) }
  val towardStart = if (LocalLayoutDirection.current == LayoutDirection.Ltr) -1f else 1f
  return pointerInput(towardStart) {
    awaitEachGesture {
      val down = awaitFirstDown(requireUnconsumed = false)
      var distance = 0f
      val start =
        awaitHorizontalTouchSlopOrCancellation(down.id) { change, over ->
          if (over * towardStart > 0f) {
            change.consume()
            distance = over * towardStart
          }
        } ?: return@awaitEachGesture
      var releasedAt = start.uptimeMillis
      val released =
        horizontalDrag(start.id) { change ->
          distance += change.positionChange().x * towardStart
          releasedAt = change.uptimeMillis
          change.consume()
          scope.launch { offset.snapTo(distance.coerceIn(0f, 92.dp.toPx()) * towardStart) }
        }
      val travelled = distance.toDp().value
      val elapsedMs = (releasedAt - down.uptimeMillis).coerceAtLeast(1L)
      if (released && (travelled > 84f || (travelled > 26f && travelled / elapsedMs > 0.52f))) currentOnOpen()
      scope.launch { offset.animateTo(0f) }
    }
  }.graphicsLayer { translationX = offset.value }
}

@Composable
internal fun SessionGroupHeader(
  title: String,
  onRename: () -> Unit,
  onNewGroup: () -> Unit,
  onDelete: () -> Unit,
) {
  var menuExpanded by remember { mutableStateOf(false) }
  Box {
    Text(
      text = title,
      modifier =
        Modifier
          .fillMaxWidth()
          .combinedClickable(onClick = {}, onLongClick = { menuExpanded = true })
          .padding(start = 20.dp, top = 14.dp, end = 20.dp, bottom = 4.dp)
          .semantics { heading() },
      style = ClawTheme.type.groupLabel,
      color = ClawTheme.colors.textMuted,
    )
    AppDropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
      listOf(
        nativeString("Rename group…") to onRename,
        nativeString("New group…") to onNewGroup,
        nativeString("Delete group…") to onDelete,
      ).forEach { (label, action) ->
        SessionMenuItem(label) {
          menuExpanded = false
          action()
        }
      }
    }
  }
}

@Composable
private fun SessionMenuItem(
  text: String,
  enabled: Boolean = true,
  onClick: () -> Unit,
) {
  DropdownMenuItem(
    text = { Text(text, style = ClawTheme.type.body) },
    enabled = enabled,
    onClick = onClick,
  )
}

/** Snooze hides a saved pin from the roster rank; it does not remove the preference. */
internal fun PersonalSessionPinAccess.nextSessionPin(
  session: ChatSessionEntry,
  nowMs: Long,
): Boolean? =
  when {
    this !is PersonalSessionPinAccess.Verified || !canEdit(session.sharingRole) -> null
    !session.isSnoozed(nowMs) -> session.pinned != true
    session.key in savedKeys -> false
    else -> null
  }

internal fun canSnoozeSession(session: ChatSessionEntry): Boolean {
  val key = session.key.trim().lowercase()
  val agentKey = key.split(':', limit = 3).takeIf { it.size == 3 && it[0] == "agent" }
  val agentRest = agentKey?.get(2)
  return !session.sessionId.isNullOrBlank() &&
    session.archived != true &&
    session.isMain != true &&
    key !in setOf("main", "global", "unknown") &&
    agentRest != "main"
}

internal fun sessionListSubtitle(
  session: ChatSessionEntry,
  fallback: String,
  nowMs: Long = System.currentTimeMillis(),
  activeRunLabel: String? = null,
): String {
  val agentStatus =
    session.agentStatus?.takeIf { status ->
      status.expiresAt > nowMs && status.note.isNotBlank()
    }
  val declaredAttention = agentStatus?.takeIf { it.attention != null }?.note
  val runStatus = session.status?.trim()?.lowercase()
  val failureAt = session.endedAt ?: session.updatedAtMs ?: 0L
  val failedAttention =
    session.lastRunError
      ?.trim()
      ?.takeIf { it.isNotEmpty() && (runStatus == "failed" || runStatus == "timeout") && (session.lastReadAt ?: 0L) < failureAt }
  val digest = session.observerDigest
  val running = isSessionRunActive(session.hasActiveRun, runStatus)
  val digestMatchesActiveRun =
    digest
      ?.runId
      ?.trim()
      ?.takeIf(String::isNotEmpty)
      ?.let { runId -> session.activeRunIds.orEmpty().any { it.trim() == runId } } == true
  val finalDigestUnread =
    digest != null &&
      (digest.health == "done" || digest.health == "failed") &&
      (session.lastReadAt ?: 0L) < digest.updatedAt
  val observer = digest?.headline?.takeIf { (running && digestMatchesActiveRun) || (!running && finalDigestUnread) }
  // Stored queued status can outlive its reservation; this copy describes current waiting.
  val queued = nativeString("Waiting for a concurrency slot").takeIf { running && runStatus == "queued" }
  val waiting = nativeString("Waiting for a background command").takeIf { session.isWaitingForBackgroundCommand() }
  return declaredAttention ?: failedAttention ?: agentStatus?.note ?: queued ?: observer ?: waiting ?: activeRunLabel?.takeIf { running } ?: fallback
}

internal fun relativeSessionTime(
  updatedAtMs: Long,
  nowMs: Long = System.currentTimeMillis(),
): String {
  val deltaMs = (nowMs - updatedAtMs).coerceAtLeast(0L)
  val minutes = deltaMs / 60_000L
  if (minutes < 1) return nativeString("now")
  if (minutes < 60) return nativeString("\${minutes}m", minutes)
  val hours = minutes / 60
  if (hours < 24) return nativeString("\${hours}h", hours)
  val days = hours / 24
  return nativeString("\${days}d", days)
}
