package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.SessionFilter
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawListPanel
import ai.openclaw.app.ui.rememberSessionBrowserSearchState
import ai.openclaw.app.ui.resolveSessionBrowserEntries
import ai.openclaw.app.ui.sessionPresentationTitle
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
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

internal fun matchingSessionReferences(
  sessions: List<ChatSessionEntry>,
  currentSessionKey: String,
  query: String,
  title: (ChatSessionEntry) -> String,
): List<ChatSessionEntry> =
  resolveSessionBrowserEntries(sessions.distinctBy { it.key }, currentSessionKey, SessionFilter.Recent, recentFirst = true)
    .filter { it.key != currentSessionKey && ":subagent:" !in it.key && title(it).contains(query.trim(), ignoreCase = true) }
    .sortedByDescending { title(it).equals(query.trim(), ignoreCase = true) }
    .take(6)

@Composable
internal fun SessionReferenceList(
  viewModel: MainViewModel,
  sessions: List<ChatSessionEntry>,
  currentSessionKey: String,
  query: String,
  onSelect: (title: String, sessionKey: String) -> Unit,
) {
  val search = rememberSessionBrowserSearchState(viewModel, sessions, query, archived = false)
  val title = { session: ChatSessionEntry -> sessionPresentationTitle(session) { nativeString("Main thread") } }
  val matches =
    remember(sessions, search.entries, currentSessionKey, query) {
      matchingSessionReferences(sessions + search.entries, currentSessionKey, query, title)
    }
  if (matches.isEmpty()) return
  ClawListPanel(items = matches) { session ->
    ClawListItem(title = title(session), maxLines = 1, onClick = { onSelect(title(session), session.key) })
  }
}
