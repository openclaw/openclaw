package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.SessionFilter
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawListPanel
import ai.openclaw.app.ui.relativeSessionTime
import ai.openclaw.app.ui.rememberSessionBrowserSearchState
import ai.openclaw.app.ui.resolveSessionBrowserEntries
import ai.openclaw.app.ui.sessionPresentationTitle
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import java.net.URLDecoder
import java.net.URLEncoder

private val sessionReferenceToken = Regex("""(?:^|[\s(\[{])#(?!\d+(?![\p{L}\p{N}_-]))([^\s#\].,;:!?)}](?:(?![.,;:!?)}]+(?:\s|\z))[^\n#\]]){0,63})?\z""")
private val closedCodeSpan = Regex("""(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)""")
private val sessionReferenceUrl = Regex("""(?:/[^?#]*)?/chat\?session=([^&#]+)""")
private val markdownPunctuation = Regex("""[!-/:-@\[-`{-~]""")

internal fun sessionReferenceQuery(input: String): String? {
  if (input.trimStart().startsWith("/")) return null
  val token = sessionReferenceToken.find(input) ?: return null
  // A backtick outside every closed code span: the "#" is inside code.
  if ('`' in input.take(token.range.first).replace(closedCodeSpan, "")) return null
  return token.groupValues[1]
}

/** The `#` text that ends at the cursor; nothing while text is selected or for a `#` put in front of a number. */
internal fun TextFieldValue.sessionReferenceQuery(): String? {
  if (!selection.collapsed) return null
  val query = sessionReferenceQuery(text.take(selection.start))
  return query.takeUnless { it == "" && text.getOrNull(selection.start)?.isDigit() == true }
}

/** Replaces the `#` text before the cursor with [link] and puts the cursor after it. */
internal fun TextFieldValue.withSessionReference(
  query: String,
  link: String,
): TextFieldValue {
  val linked = text.take(selection.start).dropLast(query.length + 1) + link
  return TextFieldValue(linked + text.drop(selection.start), TextRange(linked.length))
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

/** The session key in a link like the ones [sessionReferenceLink] makes, or null for every other link. */
internal fun sessionReferenceKey(destination: String): String? = sessionReferenceUrl.matchEntire(destination)?.let { runCatching { URLDecoder.decode(it.groupValues[1], "UTF-8") }.getOrNull() }

/** Opens session links in the app and every other link in [browser]. */
internal fun sessionLinkUriHandler(
  browser: UriHandler,
  openSession: (String) -> Unit,
) = object : UriHandler {
  override fun openUri(uri: String) = sessionReferenceKey(uri)?.let(openSession) ?: browser.openUri(uri)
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
      matchingSessionReferences(search.entries + sessions, currentSessionKey, query, title)
    }
  if (matches.isEmpty()) return
  ClawListPanel(items = matches) { session ->
    val time = (session.lastActivityAt ?: session.updatedAtMs)?.let { relativeSessionTime(it) }
    ClawListItem(title = title(session), metadata = time, maxLines = 1, onClick = { onSelect(title(session), session.key) })
  }
}
