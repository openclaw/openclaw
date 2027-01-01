package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.chat.SessionSnooze
import ai.openclaw.app.chat.isSessionRunActive
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.sessionColor
import ai.openclaw.app.ui.design.sessionColorNames
import ai.openclaw.app.ui.design.sessionColorStripe
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

@Composable
internal fun SessionRow(
  entry: SessionTreeEntry,
  request: SidebarAttention?,
  needsDecision: Boolean,
  snoozed: Boolean,
  nowMs: Long,
  use24Hour: Boolean,
  pinAccess: PersonalSessionPinAccess,
  categories: List<String>,
  expanded: Boolean,
  onToggleExpanded: () -> Unit,
  viewModel: MainViewModel,
  coroutineScope: CoroutineScope,
  onOpenChat: () -> Unit,
  onRename: () -> Unit,
  onNewGroup: () -> Unit,
  onDelete: () -> Unit,
) {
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
  var menuExpanded by remember { mutableStateOf(false) }

  Box(Modifier.fillMaxWidth()) {
    Column(
      modifier =
        Modifier
          .fillMaxWidth()
          .clip(RoundedCornerShape(ClawTheme.radii.button))
          .sessionColorStripe(ClawTheme.colors.sessionColor(session.color))
          .semantics { if (state != null) stateDescription = state }
          .combinedClickable(
            role = Role.Button,
            onClick = {
              viewModel.switchChatSession(session.key, session.ownerAgentId)
              onOpenChat()
            },
            onLongClick = { menuExpanded = true },
          ).heightIn(min = 74.dp)
          .padding(start = 20.dp + 18.dp * entry.depth.coerceAtMost(3), top = 13.dp, end = 20.dp, bottom = 13.dp),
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
          modifier = Modifier.padding(end = if (entry.hasChildren) 36.dp else 0.dp),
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
    if (entry.hasChildren) {
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(if (expanded) R.drawable.ic_symbol_expand_less else R.drawable.ic_symbol_expand_more),
        contentDescription = nativeString(if (expanded) "Collapse child sessions" else "Expand child sessions"),
        onClick = onToggleExpanded,
        modifier = Modifier.align(Alignment.BottomEnd).padding(end = 8.dp),
        tint = ClawTheme.colors.textMuted,
      )
    }
    SessionMenu(
      session = session,
      expanded = menuExpanded,
      nowMs = nowMs,
      pinAccess = pinAccess,
      categories = categories,
      viewModel = viewModel,
      coroutineScope = coroutineScope,
      onDismiss = { menuExpanded = false },
      onOpenChat = onOpenChat,
      onRename = onRename,
      onNewGroup = onNewGroup,
      onDelete = onDelete,
    )
  }
}

@Composable
private fun SessionMenu(
  session: ChatSessionEntry,
  expanded: Boolean,
  nowMs: Long,
  pinAccess: PersonalSessionPinAccess,
  categories: List<String>,
  viewModel: MainViewModel,
  coroutineScope: CoroutineScope,
  onDismiss: () -> Unit,
  onOpenChat: () -> Unit,
  onRename: () -> Unit,
  onNewGroup: () -> Unit,
  onDelete: () -> Unit,
) {
  var submenu by remember { mutableStateOf<SessionRowSubmenu?>(null) }
  val selectedColor = session.color.takeIf { it in sessionColorNames }
  val canChangeArchived = !session.sessionId.isNullOrBlank()
  val snoozePresets = remember(expanded, submenu) { SessionSnooze.presets(System.currentTimeMillis()) }

  fun dismissMenu() {
    submenu = null
    onDismiss()
  }

  fun setSnooze(wakeAtMs: Long?) {
    coroutineScope.launch {
      viewModel.patchChatSession(
        ChatSessionPatch(
          key = session.key,
          ownerAgentId = session.ownerAgentId,
          snoozedUntil = wakeAtMs,
          clearSnooze = wakeAtMs == null,
          expectedSessionId = session.sessionId,
        ),
      )
    }
  }

  fun setArchived(archived: Boolean) {
    coroutineScope.launch {
      viewModel.patchChatSession(
        ChatSessionPatch(
          key = session.key,
          ownerAgentId = session.ownerAgentId,
          expectedSessionId = session.sessionId,
          archived = archived,
        ),
      )
    }
  }

  AppDropdownMenu(
    expanded = expanded,
    onDismissRequest = ::dismissMenu,
  ) {
    if (submenu == null) {
      SessionMenuItem(nativeString("Color")) { submenu = SessionRowSubmenu.Color }
    }
    if (submenu == SessionRowSubmenu.Color) {
      SessionMenuItem(nativeString("← Back")) { submenu = null }
      (listOf(null) + sessionColorNames).forEach { name ->
        DropdownMenuItem(
          text = { Text(sessionColorLabel(name), style = ClawTheme.type.body) },
          leadingIcon = {
            ClawTheme.colors.sessionColor(name)?.let { color ->
              Box(modifier = Modifier.size(16.dp).background(color, CircleShape))
            }
          },
          trailingIcon = {
            if (selectedColor == name) Icon(Icons.Default.Check, contentDescription = nativeString("Selected"))
          },
          onClick = {
            dismissMenu()
            coroutineScope.launch {
              viewModel.patchChatSession(
                ChatSessionPatch(
                  key = session.key,
                  ownerAgentId = session.ownerAgentId,
                  color = name,
                  clearColor = name == null,
                ),
              )
            }
          },
        )
      }
    } else if (submenu == SessionRowSubmenu.Snooze) {
      SessionMenuItem(nativeString("← Back")) { submenu = null }
      snoozePresets.forEach { preset ->
        val time = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).format(Instant.ofEpochMilli(preset.wakeAtMs).atZone(ZoneId.systemDefault()))
        SessionMenuItem(nativeString("\$title · \$time", preset.title, time)) {
          dismissMenu()
          setSnooze(preset.wakeAtMs)
        }
      }
    } else if (session.archived == true) {
      if (canChangeArchived) {
        SessionMenuItem(nativeString("Unarchive")) {
          dismissMenu()
          setArchived(false)
        }
      }
      SessionMenuItem(nativeString("Delete…")) {
        dismissMenu()
        onDelete()
      }
    } else if (submenu == SessionRowSubmenu.Group) {
      SessionMenuItem(nativeString("← Back")) { submenu = null }
      categories.forEach { category ->
        SessionMenuItem(category) {
          dismissMenu()
          coroutineScope.launch {
            viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, category = category))
          }
        }
      }
      SessionMenuItem(nativeString("New group…")) {
        dismissMenu()
        onNewGroup()
      }
      if (!session.category.isNullOrBlank()) {
        SessionMenuItem(nativeString("Remove from group")) {
          dismissMenu()
          coroutineScope.launch {
            viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, clearCategory = true))
          }
        }
      }
    } else {
      val nextPinned = pinAccess.nextSessionPin(session, nowMs)
      val pinLabel =
        when {
          pinAccess == PersonalSessionPinAccess.Unsupported -> nativeString("Update the Gateway to change personal session pins.")
          !pinAccess.canEdit(session.sharingRole) -> nativeString("Personal pins are read-only here.")
          nextPinned == false -> nativeString("Unpin")
          else -> nativeString("Pin")
        }
      SessionMenuItem(pinLabel, enabled = nextPinned != null) {
        if (nextPinned == null) return@SessionMenuItem
        dismissMenu()
        coroutineScope.launch {
          viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, pinned = nextPinned))
        }
      }
      if (canSnoozeSession(session)) {
        if (session.isSnoozed(nowMs)) {
          SessionMenuItem(nativeString("Wake session · \$wakeLabel", SessionSnooze.wakeLabel(requireNotNull(session.localSnoozeWakeMs), nowMs))) {
            dismissMenu()
            setSnooze(null)
          }
        } else {
          SessionMenuItem(nativeString("Snooze")) { submenu = SessionRowSubmenu.Snooze }
        }
      }
      SessionMenuItem(if (session.unread == true) nativeString("Mark as read") else nativeString("Mark as unread")) {
        dismissMenu()
        coroutineScope.launch {
          viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, unread = session.unread != true))
        }
      }
      SessionMenuItem(nativeString("Rename…")) {
        dismissMenu()
        onRename()
      }
      if (session.modelSelectionLocked != true) {
        SessionMenuItem(
          nativeString(
            if (session.hasActiveRun == true) "Fork from last completed message" else "Fork",
          ),
        ) {
          dismissMenu()
          coroutineScope.launch {
            val newKey =
              viewModel.forkChatSession(
                session.key,
                session.ownerAgentId,
                fromLastCompleted = session.hasActiveRun == true,
              )
            if (newKey != null) {
              viewModel.switchChatSession(newKey, session.ownerAgentId)
              onOpenChat()
            }
          }
        }
      }
      SessionMenuItem(nativeString("Move to group")) { submenu = SessionRowSubmenu.Group }
      if (canChangeArchived) {
        SessionMenuItem(nativeString("Archive")) {
          dismissMenu()
          setArchived(true)
        }
      }
      // Delete is archive-gated: the bounded operator session lacks
      // operator.admin, and the gateway only grants write-scope deletes
      // for archived sessions. Archived rows keep the Delete item.
    }
  }
}

private enum class SessionRowSubmenu { Color, Group, Snooze }

private fun sessionColorLabel(name: String?): String =
  when (name) {
    "red" -> nativeString("Red")
    "blue" -> nativeString("Blue")
    "green" -> nativeString("Green")
    "yellow" -> nativeString("Yellow")
    "purple" -> nativeString("Purple")
    "orange" -> nativeString("Orange")
    "pink" -> nativeString("Pink")
    "cyan" -> nativeString("Cyan")
    else -> nativeString("Default")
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
  return declaredAttention ?: failedAttention ?: agentStatus?.note ?: queued ?: observer ?: activeRunLabel?.takeIf { running } ?: fallback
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
