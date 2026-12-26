package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.SessionFilter
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.rememberSessionBrowserSearchState
import ai.openclaw.app.ui.resolveSessionBrowserEntries
import ai.openclaw.app.ui.sessionPresentationTitle
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.net.URLEncoder

private val sessionReferenceToken = Regex("""(?:^|[\s(\[{])#(?!\d+(?![\p{L}\p{N}_-]))([^\s#\].,;:!?)}](?:(?![.,;:!?)}]+(?:\s|\z))[^\n#\]]){0,63})?\z""")
private val markdownPunctuation = Regex("""[!-/:-@\[-`{-~]""")

internal fun sessionReferenceQuery(input: String): String? {
  if (input.trimStart().startsWith("/")) return null
  return sessionReferenceToken.find(input)?.groupValues?.get(1)
}

internal fun sessionReferenceLink(
  title: String,
  sessionKey: String,
  basePath: String,
): String {
  val label =
    title
      .replace(Regex("[\r\n]+"), " ")
      .replace(markdownPunctuation) { "\\${it.value}" }
      .replace("\\[", "&#91;")
      .replace("\\(", "&#40;")
  val key = URLEncoder.encode(sessionKey, "UTF-8").replace("%3A", ":")
  return "[$label](${basePath.trimEnd('/')}/chat?session=$key) "
}

@Composable
internal fun SessionReferencePanel(
  viewModel: MainViewModel,
  sessions: List<ChatSessionEntry>,
  currentSessionKey: String,
  query: String,
  modifier: Modifier,
  onSelect: (title: String, sessionKey: String) -> Unit,
) {
  val search = rememberSessionBrowserSearchState(viewModel, sessions, query, archived = false, titlesOnly = true)
  val title = { session: ChatSessionEntry -> sessionPresentationTitle(session) { nativeString("Main thread") } }
  val matches =
    remember(search, sessions, currentSessionKey) {
      val entries = if (search.loading) sessions.filter { title(it).contains(search.query, ignoreCase = true) } else search.entries
      resolveSessionBrowserEntries(entries, currentSessionKey, SessionFilter.Recent, recentFirst = true)
        .filter { it.key != currentSessionKey }
        .sortedWith(
          compareByDescending<ChatSessionEntry> { title(it).equals(search.query, ignoreCase = true) }
            .thenByDescending { it.lastActivityAt ?: it.updatedAtMs ?: 0L },
        ).take(12)
    }
  if (matches.isEmpty()) return
  ClawPanel(modifier = modifier, contentPadding = PaddingValues(0.dp)) {
    Column(modifier = Modifier.verticalScroll(rememberScrollState())) {
      matches.forEachIndexed { index, session ->
        if (index > 0) HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
        Surface(onClick = { onSelect(title(session), session.key) }, color = Color.Transparent, contentColor = ClawTheme.colors.text) {
          Text(
            text = title(session),
            style = ClawTheme.type.label,
            modifier =
              Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .wrapContentHeight()
                .padding(horizontal = 11.dp, vertical = 6.dp),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
    }
  }
}
