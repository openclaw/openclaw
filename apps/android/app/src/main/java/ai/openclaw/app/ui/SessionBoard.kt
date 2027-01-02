package ai.openclaw.app.ui

import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.isSessionRunActive
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp

internal val sessionBoardMinWidth = 720.dp

internal data class SessionBoardColumns(
  val needsYou: List<ChatSessionEntry>,
  val working: List<ChatSessionEntry>,
  val recent: List<ChatSessionEntry>,
)

internal fun sessionBoardColumns(
  sessions: List<ChatSessionEntry>,
  needsDecision: (ChatSessionEntry) -> Boolean,
): SessionBoardColumns {
  val (needsYou, others) = sessions.partition(needsDecision)
  val (working, recent) = others.partition { isSessionRunActive(it.hasActiveRun, it.status) }
  return SessionBoardColumns(needsYou, working, recent)
}

@Composable
internal fun SessionBoard(
  sessions: List<ChatSessionEntry>,
  requests: SessionRequests,
  needsDecision: (ChatSessionEntry) -> Boolean,
  onBack: () -> Unit,
  onOpenSession: (ChatSessionEntry) -> Unit,
) {
  val columns = sessionBoardColumns(sessions, needsDecision)
  Column(Modifier.fillMaxSize()) {
    ClawTopBar(nativeString("Session board"), onNavigate = onBack)
    Row(
      modifier = Modifier.weight(1f).padding(start = 24.dp, end = 24.dp, bottom = 12.dp),
      horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      SessionBoardColumn(nativeString("Needs you"), columns.needsYou, requests, needsDecision, onOpenSession, Modifier.weight(1f))
      SessionBoardColumn(nativeString("Working"), columns.working, requests, needsDecision, onOpenSession, Modifier.weight(1f))
      SessionBoardColumn(nativeString("Recent"), columns.recent, requests, needsDecision, onOpenSession, Modifier.weight(1f))
    }
  }
}

@Composable
private fun SessionBoardColumn(
  title: String,
  sessions: List<ChatSessionEntry>,
  requests: SessionRequests,
  needsDecision: (ChatSessionEntry) -> Boolean,
  onOpenSession: (ChatSessionEntry) -> Unit,
  modifier: Modifier,
) {
  val cardShape = RoundedCornerShape(ClawTheme.radii.card)
  Column(modifier.clip(RoundedCornerShape(20.dp)).background(ClawTheme.colors.surface).padding(8.dp)) {
    ClawSectionLabel(title, Modifier.padding(start = 12.dp, top = 20.dp, end = 12.dp, bottom = 6.dp))
    LazyColumn(
      modifier = Modifier.weight(1f, fill = false),
      contentPadding = PaddingValues(bottom = 8.dp),
      verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      items(sessions, key = { it.key }) { session ->
        val request = requests.of(session)
        val signal = session.signal(needsDecision(session))
        val state = request?.status ?: signal?.let(::sessionSignalLabel)
        ClawRow(
          title = sessionPresentationTitle(session) { nativeString("Main chat") },
          modifier = Modifier.clip(cardShape).background(ClawTheme.colors.canvas).semantics { if (state != null) stateDescription = state },
          trailing = signal?.let { { SessionSignalMark(it, request, decisionTint = ClawTheme.colors.textMuted) } },
          onClick = { onOpenSession(session) },
        )
      }
    }
  }
}
