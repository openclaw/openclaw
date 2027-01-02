package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.isSessionRunActive
import ai.openclaw.app.chat.isWaitingForBackgroundCommand
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawTheme
import androidx.annotation.DrawableRes
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.onVisibilityChanged
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale

internal enum class SessionSignal {
  Decision,
  Failed,
  Queued,
  Working,
  WaitingForCommand,
  WaitingForCommandUnread,
  Unread,
}

internal val SessionSignal?.showsUnread: Boolean
  get() = this == SessionSignal.Unread || this == SessionSignal.WaitingForCommandUnread

private val failedRunStatuses = setOf("failed", "timeout", "killed", "error")

internal fun sessionSignal(
  status: String?,
  lastRunError: String?,
  hasActiveRun: Boolean?,
  unread: Boolean,
  continuing: Boolean = false,
  needsDecision: Boolean = false,
  waitingForCommand: Boolean = false,
): SessionSignal? {
  val runStatus = status?.trim()?.lowercase()
  val active = isSessionRunActive(hasActiveRun, runStatus)
  return when {
    needsDecision -> SessionSignal.Decision
    !lastRunError.isNullOrBlank() || runStatus in failedRunStatuses -> SessionSignal.Failed
    runStatus == "queued" && active -> SessionSignal.Queued
    continuing || active -> SessionSignal.Working
    waitingForCommand && unread -> SessionSignal.WaitingForCommandUnread
    waitingForCommand -> SessionSignal.WaitingForCommand
    unread -> SessionSignal.Unread
    else -> null
  }
}

internal fun ChatSessionEntry.signal(needsDecision: Boolean = false): SessionSignal? =
  sessionSignal(
    status = status,
    lastRunError = lastRunError,
    hasActiveRun = hasActiveRun,
    unread = unread == true,
    needsDecision = needsDecision,
    waitingForCommand = isWaitingForBackgroundCommand(),
  )

internal fun sessionSignalLabel(signal: SessionSignal): String =
  when (signal) {
    SessionSignal.Decision -> {
      nativeString("Needs attention")
    }

    SessionSignal.Failed -> {
      nativeString("Run failed")
    }

    SessionSignal.Queued -> {
      nativeString("Queued")
    }

    SessionSignal.Working -> {
      nativeString("Working")
    }

    SessionSignal.WaitingForCommand -> {
      nativeString("Waiting for a background command")
    }

    SessionSignal.WaitingForCommandUnread -> {
      listOf(SessionSignal.WaitingForCommand, SessionSignal.Unread).joinToString(", ", transform = ::sessionSignalLabel)
    }

    SessionSignal.Unread -> {
      nativeString("Unread")
    }
  }

@Composable
internal fun SessionSignalMark(
  signal: SessionSignal,
  request: SidebarAttention? = null,
  iconSize: Dp = 18.dp,
  spinnerSize: Dp = 20.dp,
  spinnerStroke: Dp = 2.5.dp,
  dotSize: Dp = 9.dp,
  decisionTint: Color = ClawTheme.colors.warning,
) {
  when (signal) {
    SessionSignal.Decision -> {
      val question = request?.first?.kind == SidebarAttentionKind.Question
      SignalIcon(if (question) R.drawable.ic_symbol_help_outline else R.drawable.ic_symbol_approval, iconSize, decisionTint)
    }

    SessionSignal.Failed -> {
      SignalIcon(R.drawable.ic_symbol_error_outline, iconSize, ClawTheme.colors.danger)
    }

    SessionSignal.Queued, SessionSignal.Working -> {
      var visible by remember { mutableStateOf(false) }
      Box(Modifier.size(spinnerSize).onVisibilityChanged(minFractionVisible = 0f) { visible = it }) {
        if (visible) ClawSpinner(contentDescription = null, size = spinnerSize, strokeWidth = spinnerStroke)
      }
    }

    SessionSignal.WaitingForCommand, SessionSignal.WaitingForCommandUnread -> {
      val color = ClawTheme.colors.textMuted
      Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        Canvas(Modifier.size(15.dp)) {
          val dashes = PathEffect.dashPathEffect(floatArrayOf(2.8.dp.toPx(), 2.3.dp.toPx()))
          drawCircle(color, radius = 6.5.dp.toPx(), style = Stroke(2.dp.toPx(), pathEffect = dashes))
        }
        if (signal.showsUnread) UnreadSignalDot(dotSize)
      }
    }

    SessionSignal.Unread -> {
      UnreadSignalDot(dotSize)
    }
  }
}

@Composable
private fun UnreadSignalDot(dotSize: Dp) {
  Box(Modifier.size(dotSize).background(ClawTheme.colors.accent, CircleShape))
}

@Composable
private fun SignalIcon(
  @DrawableRes icon: Int,
  size: Dp,
  tint: Color,
) {
  Icon(ImageVector.vectorResource(icon), contentDescription = null, modifier = Modifier.size(size), tint = tint)
}

internal class SessionRequests(
  private val requests: List<SidebarAttentionRequest>,
  private val agentId: String?,
  private val gatewayStableId: String?,
) {
  private val bySession = requests.groupBy(SidebarAttentionRequest::sessionKey)

  fun of(session: ChatSessionEntry): SidebarAttention? = summarizeSidebarAttention(bySession[canonicalKey(session)].orEmpty(), gatewayStableId)

  fun of(keys: Collection<String>): SidebarAttention? =
    summarizeSidebarAttention(
      keys.mapTo(mutableSetOf()) { sidebarAttentionSessionKey(it, agentId) }.flatMap { bySession[it].orEmpty() },
      gatewayStableId,
    )

  fun ofAll(sessions: Collection<ChatSessionEntry>): SidebarAttention? = summarizeSidebarAttention(sessions.mapTo(mutableSetOf(), ::canonicalKey).flatMap { bySession[it].orEmpty() }, gatewayStableId)

  fun missingFrom(sessions: Collection<ChatSessionEntry>): List<ChatSessionEntry> {
    val loaded = sessions.mapTo(mutableSetOf(), ::canonicalKey)
    return bySession
      .filterKeys { key -> key !in loaded && key.startsWith("agent:${agentId ?: "main"}:") }
      .map { (key, pending) -> ChatSessionEntry(key = key, ownerAgentId = agentId, updatedAtMs = pending.minOf { it.createdAtMs }.takeIf { it != Long.MAX_VALUE }) }
  }

  private fun canonicalKey(session: ChatSessionEntry): String = sidebarAttentionSessionKey(session.key, session.ownerAgentId ?: agentId)
}

internal fun sessionDetail(
  session: ChatSessionEntry,
  request: SidebarAttention?,
  nowMs: Long,
): String =
  request?.let { it.first.preview.ifBlank { it.status } }
    ?: sessionListSubtitle(
      session,
      fallback = session.lastMessagePreview?.trim()?.takeIf(String::isNotEmpty) ?: sessionChannelLabel(session.key).orEmpty(),
      nowMs = nowMs,
      activeRunLabel = nativeString("Working"),
    )

internal fun sessionChannelLabel(sessionKey: String): String? = sessionSourceLabel(sessionKey).takeUnless { it == nativeString("OpenClaw") }

internal fun ChatSessionEntry.declaresAttention(nowMs: Long): Boolean = agentStatus?.let { it.attention != null && it.expiresAt > nowMs } == true

internal val ChatSessionEntry.activityAtMs: Long? get() = lastActivityAt ?: updatedAtMs

private fun clockPattern(use24Hour: Boolean) = if (use24Hour) "H:mm" else "h:mm"

internal fun sessionTimeLabel(
  atMs: Long,
  nowMs: Long,
  use24Hour: Boolean,
  zone: ZoneId = ZoneId.systemDefault(),
  locale: Locale = Locale.getDefault(),
): String {
  val at = Instant.ofEpochMilli(atMs).atZone(zone)
  val today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
  val days = ChronoUnit.DAYS.between(at.toLocalDate(), today)
  val pattern =
    when {
      days <= 0L -> {
        clockPattern(use24Hour)
      }

      days == 1L -> {
        return nativeString("Yesterday")
      }

      days < 7L -> {
        "EEE"
      }

      at.year == today.year -> {
        android.text.format.DateFormat
          .getBestDateTimePattern(locale, "MMMd")
      }

      else -> {
        android.text.format.DateFormat
          .getBestDateTimePattern(locale, "yMMMd")
      }
    }
  return DateTimeFormatter.ofPattern(pattern, locale).format(at)
}

@Composable
internal fun rememberSessionRequests(viewModel: MainViewModel): SessionRequests {
  val questions by viewModel.chatQuestions.collectAsState()
  val approvals by viewModel.execApprovalInbox.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val ownerAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val gatewayId by viewModel.activeGatewayStableId.collectAsState()
  return remember(questions, approvals, defaultAgentId, ownerAgentId, gatewayId) {
    SessionRequests(sidebarAttentionRequests(questions, approvals.approvals, defaultAgentId), ownerAgentId ?: defaultAgentId, gatewayId)
  }
}
