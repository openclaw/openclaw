package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.chat.SessionSnooze
import ai.openclaw.app.chat.isSessionRunActive
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.sessionColor
import ai.openclaw.app.ui.design.sessionColorNames
import ai.openclaw.app.ui.design.sessionColorStripe
import androidx.compose.foundation.BorderStroke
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
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.StarBorder
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Surface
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
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

@Composable
internal fun SessionRow(
  entry: SessionTreeEntry,
  currentSessionKey: String,
  filter: SessionFilter,
  nowMs: Long,
  compact: Boolean,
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
  val active = session.key == currentSessionKey
  val hasChildren = entry.hasChildren
  val collapsedDescendantState = entry.descendantState.takeIf { !expanded && (hasChildren || it.hasActionableState) }
  val showWakeTime = filter == SessionFilter.Snoozed
  val subtitle =
    collapsedDescendantState?.presentationLabel()
      ?: sessionListSubtitle(
        session,
        fallback = if (active) nativeString("Current thread") else nativeString("OpenClaw thread"),
        nowMs = nowMs,
      )
  val metadata =
    if (showWakeTime && session.isSnoozed(nowMs)) {
      nativeString("Wakes \$wakeLabel", SessionSnooze.wakeLabel(requireNotNull(session.localSnoozeWakeMs), nowMs))
    } else {
      (session.lastActivityAt ?: session.updatedAtMs)?.let { relativeSessionTime(it, nowMs) } ?: nativeString("now")
    }
  var menuExpanded by remember { mutableStateOf(false) }
  var submenu by remember { mutableStateOf<SessionRowSubmenu?>(null) }
  val selectedColor = session.color.takeIf { it in sessionColorNames }
  val canChangeArchived = !session.sessionId.isNullOrBlank()
  val snoozePresets = remember(menuExpanded, submenu) { SessionSnooze.presets(System.currentTimeMillis()) }

  fun dismissMenu() {
    menuExpanded = false
    submenu = null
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

  Surface(color = Color.Transparent, contentColor = ClawTheme.colors.text) {
    Box {
      Column {
        Row(
          modifier =
            Modifier
              .fillMaxWidth()
              .semantics {
                if (session.unread == true) stateDescription = nativeString("Unread")
              }.combinedClickable(
                onClick = {
                  viewModel.switchChatSession(session.key, session.ownerAgentId)
                  onOpenChat()
                },
                onLongClick = {
                  submenu = null
                  menuExpanded = true
                },
              ).heightIn(min = 58.dp)
              .padding(start = (entry.depth.coerceAtMost(3) * 18).dp)
              .sessionColorStripe(ClawTheme.colors.sessionColor(session.color))
              .padding(vertical = 5.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
        ) {
          Box(modifier = Modifier.size(ClawTheme.spacing.touchTarget), contentAlignment = Alignment.Center) {
            if (hasChildren) {
              IconButton(onClick = onToggleExpanded) {
                Icon(
                  imageVector =
                    if (expanded) {
                      Icons.Default.KeyboardArrowDown
                    } else {
                      Icons.AutoMirrored.Filled.KeyboardArrowRight
                    },
                  contentDescription =
                    if (expanded) {
                      nativeString("Collapse child sessions")
                    } else {
                      nativeString("Expand child sessions")
                    },
                  modifier = Modifier.size(18.dp),
                  tint = ClawTheme.colors.textMuted,
                )
              }
            }
          }

          Surface(
            modifier = Modifier.size(32.dp),
            shape = RoundedCornerShape(ClawTheme.radii.control),
            color = Color.Transparent,
            border = BorderStroke(1.dp, ClawTheme.colors.borderStrong),
          ) {
            Box(contentAlignment = Alignment.Center) {
              Icon(
                imageVector = if (active) Icons.Default.StarBorder else Icons.Outlined.ChatBubbleOutline,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
                tint = ClawTheme.colors.text,
              )
            }
          }

          Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxxs)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
              Text(
                text = sessionPresentationTitle(session) { nativeString("Main thread") },
                style = ClawTheme.type.body,
                color = ClawTheme.colors.text,
                modifier = Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
              )
              if (active || session.unread == true || session.pinned == true) {
                Row(
                  modifier = Modifier.size(width = 40.dp, height = 16.dp),
                  verticalAlignment = Alignment.CenterVertically,
                  horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End),
                ) {
                  if (active) {
                    Box(modifier = Modifier.size(4.dp).clip(CircleShape).background(ClawTheme.colors.success))
                  }
                  if (session.unread == true) {
                    Box(modifier = Modifier.size(6.dp).clip(CircleShape).background(ClawTheme.colors.primary))
                  }
                  if (session.pinned == true) {
                    Icon(imageVector = Icons.Default.PushPin, contentDescription = nativeString("Pinned"), modifier = Modifier.size(13.dp), tint = ClawTheme.colors.textMuted)
                  }
                }
              }
              SessionDescendantSignals(collapsedDescendantState, visible = compact)
            }
            if (showWakeTime) {
              Text(text = metadata, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 2)
            }
            if (!compact) {
              Text(text = subtitle, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 1)
              Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                SessionMiniTag(text = nativeString("Workspace"))
                SessionMiniTag(text = if (active) nativeString("Current") else nativeString("OpenClaw"))
              }
            }
          }

          Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxxs)) {
            Icon(imageVector = Icons.Outlined.ChatBubbleOutline, contentDescription = null, modifier = Modifier.size(13.dp), tint = ClawTheme.colors.textMuted)
            if (!showWakeTime) {
              Text(text = metadata, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 1)
            }
          }
        }
        HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
      }
      AppDropdownMenu(
        expanded = menuExpanded,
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
              menuExpanded = false
              setArchived(false)
            }
          }
          SessionMenuItem(nativeString("Delete…")) {
            menuExpanded = false
            onDelete()
          }
        } else if (submenu == SessionRowSubmenu.Group) {
          SessionMenuItem(nativeString("← Back")) { submenu = null }
          categories.forEach { category ->
            SessionMenuItem(category) {
              dismissMenu()
              coroutineScope.launch {
                viewModel.patchChatSession(session.toActionTarget(null).groupPatch(category))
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
              session.sidebarParentHidden == true -> nativeString("This thread can't be pinned while its parent is hidden.")
              !session.isPinnable() -> nativeString("Pin the parent thread instead.")
              else -> nativeString("Pin")
            }
          SessionMenuItem(pinLabel, enabled = nextPinned != null) {
            if (nextPinned == null) return@SessionMenuItem
            menuExpanded = false
            coroutineScope.launch {
              viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, pinned = nextPinned))
            }
          }
          if (canSnoozeSession(session)) {
            if (session.isSnoozed(nowMs)) {
              SessionMenuItem(nativeString("Wake session · \$wakeLabel", SessionSnooze.wakeLabel(requireNotNull(session.localSnoozeWakeMs), nowMs))) {
                menuExpanded = false
                setSnooze(null)
              }
            } else {
              SessionMenuItem(nativeString("Snooze")) { submenu = SessionRowSubmenu.Snooze }
            }
          }
          SessionMenuItem(if (session.unread == true) nativeString("Mark as read") else nativeString("Mark as unread")) {
            menuExpanded = false
            coroutineScope.launch {
              viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, unread = session.unread != true))
            }
          }
          SessionMenuItem(nativeString("Rename…")) {
            menuExpanded = false
            onRename()
          }
          if (session.modelSelectionLocked != true) {
            SessionMenuItem(
              nativeString(
                if (session.hasActiveRun == true) "Fork from last completed message" else "Fork",
              ),
            ) {
              menuExpanded = false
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
              menuExpanded = false
              setArchived(true)
            }
          }
          // Delete is archive-gated: the bounded operator session lacks
          // operator.admin, and the gateway only grants write-scope deletes
          // for archived sessions. Archived rows keep the Delete item.
        }
      }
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
  Box(modifier = Modifier.padding(top = 6.dp)) {
    Text(
      text = title,
      style = ClawTheme.type.label,
      color = ClawTheme.colors.textMuted,
      modifier =
        Modifier.combinedClickable(
          onClick = {},
          onLongClick = { menuExpanded = true },
        ),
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

@Composable
private fun SessionMiniTag(text: String) {
  Surface(
    shape = RoundedCornerShape(5.dp),
    color = Color.Transparent,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
    contentColor = ClawTheme.colors.textMuted,
  ) {
    Text(text = text, modifier = Modifier.padding(horizontal = 4.dp, vertical = 0.5.dp), style = ClawTheme.type.caption, maxLines = 1)
  }
}

/** Snoozing or filing a chat hides its saved pin from the roster rank; it does not remove the preference. */
internal fun PersonalSessionPinAccess.nextSessionPin(
  session: ChatSessionEntry,
  nowMs: Long,
): Boolean? =
  when {
    this !is PersonalSessionPinAccess.Verified || !canEdit(session.sharingRole) -> null
    !session.isSnoozed(nowMs) && session.pinned == true -> false
    !session.isSnoozed(nowMs) && session.isPinnable() -> true
    session.key in savedKeys -> false
    else -> null
  }

/** Same rule as isPinnableSessionEntry in the Gateway, which refuses to pin child sessions. */
internal fun ChatSessionEntry.isPinnable(): Boolean {
  val agentId = resolveAgentIdFromMainSessionKey(key)
  if (key.removePrefix("agent:$agentId:").startsWith("subagent:") || sidebarParentHidden == true) return false
  if (sidebarRoot == true) return true
  if (sidebarParentKey != null || !spawnedBy.isNullOrBlank()) return false
  val parentKey = parentSessionKey?.trim().orEmpty()
  return parentKey.isEmpty() || parentKey == "agent:$agentId:main"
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

@Composable
internal fun SessionDescendantSignals(
  state: SessionDescendantState?,
  visible: Boolean,
) {
  if (!visible) return
  state?.presentationSignals()?.let { signals ->
    Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
      signals.forEach { signal ->
        Icon(
          imageVector = signal.icon,
          contentDescription = signal.label,
          modifier = Modifier.size(13.dp),
          tint = signal.color,
        )
      }
    }
  }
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
