package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatHistoryPaging
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatPeer
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawSearchField
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

private const val FIND_CONTEXT_CHARS = 160

internal data class ChatFindMatch(
  val message: ChatMessage,
  val rowKey: String,
  val insideWork: Boolean,
  val text: String,
  val start: Int,
  val end: Int,
)

internal fun findInChat(
  timeline: List<ChatTimelineItem>,
  messages: List<ChatMessage>,
  query: String,
): List<ChatFindMatch> {
  val needle = query.trim()
  if (needle.isEmpty()) return emptyList()
  val matches = mutableMapOf<String, ChatFindMatch>()
  for (item in timeline) {
    fun collect(row: ChatTimelineItem.Message) {
      row.message.find(needle, item)?.let { matches[row.message.id] = it }
    }
    when (item) {
      is ChatTimelineItem.Message -> collect(item)
      is ChatTimelineItem.IncomingMessages -> item.messages.forEach(::collect)
      is ChatTimelineItem.WorkedSummary -> item.work.forEach { if (it is ChatTimelineItem.Message) collect(it) }
      else -> Unit
    }
  }
  return messages.mapNotNull { matches.remove(it.id) }
}

private fun ChatMessage.find(
  needle: String,
  item: ChatTimelineItem,
): ChatFindMatch? {
  val text = chatMessagePlainText(content)
  val at = text.indexOf(needle, ignoreCase = true)
  if (at < 0) return null
  val from = if (at <= FIND_CONTEXT_CHARS) 0 else text.indexOf(' ', at - FIND_CONTEXT_CHARS).let { if (it in 0..<at) it + 1 else at }
  val matchEnd = at + needle.length
  val to = if (text.length - matchEnd <= FIND_CONTEXT_CHARS) text.length else maxOf(matchEnd, text.lastIndexOf(' ', matchEnd + FIND_CONTEXT_CHARS))
  val lead = if (from > 0) "…" else ""
  val start = lead.length + at - from
  return ChatFindMatch(
    message = this,
    rowKey = chatTimelineItemKey(item),
    insideWork = item is ChatTimelineItem.WorkedSummary,
    text = lead + text.substring(from, to) + if (to < text.length) "…" else "",
    start = start,
    end = start + needle.length,
  )
}

@Composable
internal fun ChatFindHeader(
  query: String,
  onQueryChange: (String) -> Unit,
) {
  val focus = remember { FocusRequester() }
  LaunchedEffect(focus) { focus.requestFocus() }
  ClawSearchField(
    value = query,
    onValueChange = onQueryChange,
    placeholder = nativeString("Find in chat"),
    modifier = Modifier.padding(horizontal = 8.dp).focusRequester(focus),
  )
}

@Composable
internal fun ChatFindResults(
  matches: List<ChatFindMatch>,
  paging: ChatHistoryPaging,
  online: Boolean,
  peers: Map<String, ChatPeer>,
  origins: ChatOriginNavigation,
  onLoadOlder: () -> Unit,
  onOpen: (ChatFindMatch) -> Unit,
  contentPadding: PaddingValues,
  modifier: Modifier = Modifier,
) {
  LazyColumn(
    modifier = modifier.fillMaxSize().background(ClawTheme.colors.canvas),
    contentPadding = contentPadding,
    verticalArrangement = Arrangement.spacedBy(14.dp),
  ) {
    if (paging.hasOlder && online) {
      item(key = "older") { ChatHistoryOlderBoundary(paging, enabled = true, showBoundary = false, onLoad = onLoadOlder) }
    }
    if (matches.isEmpty()) {
      item(key = "empty") {
        ClawEmptyState(nativeString("No messages found"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_search_off))
      }
    }
    items(matches, key = { "hit:${it.message.id}" }) { match ->
      val message = match.message
      val peer = peers[message.id]
      val source = message.origin?.let { origins.name(it) ?: nativeString("Forwarded messages") }
      val user = message.role == "user" && peer == null && source == null
      val speaker = source ?: peer?.let { it.agentId?.let(origins.agentName) ?: it.name ?: nativeString("Unknown sender") } ?: nativeString(if (user) "You" else "Assistant")
      Column(Modifier.fillMaxWidth().clickable(role = Role.Button, onClickLabel = nativeString("Show in chat")) { onOpen(match) }) {
        if (source != null) {
          Text(source, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        } else if (peer != null) {
          ChatPeerName(peer, origins)
        }
        ChatBubbleContainer(user = user, peer = peer != null, speaker = speaker) {
          ChatFindText(match)
        }
      }
    }
  }
}

@Composable
private fun ChatFindText(match: ChatFindMatch) {
  var layout by remember(match) { mutableStateOf<TextLayoutResult?>(null) }
  val mark = ClawTheme.colors.accentSoft
  val markText = ClawTheme.colors.selectedText
  Text(
    text =
      buildAnnotatedString {
        append(match.text)
        addStyle(SpanStyle(color = markText), match.start, match.end)
      },
    modifier =
      Modifier.drawBehind {
        layout?.let { drawMark(it, match) { topLeft, size -> drawRoundRect(mark, topLeft, size, CornerRadius(4.dp.toPx())) } }
      },
    style = ClawTheme.type.body.copy(fontWeight = FontWeight.Medium),
    onTextLayout = { layout = it },
  )
}

private fun DrawScope.drawMark(
  layout: TextLayoutResult,
  match: ChatFindMatch,
  draw: DrawScope.(Offset, Size) -> Unit,
) {
  for (line in layout.getLineForOffset(match.start)..layout.getLineForOffset(match.end - 1)) {
    val from = maxOf(match.start, layout.getLineStart(line))
    val to = minOf(match.end, layout.getLineEnd(line, visibleEnd = true))
    if (from >= to) continue
    val boxes = listOf(layout.getBoundingBox(from), layout.getBoundingBox(to - 1))
    val left = boxes.minOf { it.left }
    draw(Offset(left, layout.getLineTop(line)), Size(boxes.maxOf { it.right } - left, layout.getLineBottom(line) - layout.getLineTop(line)))
  }
}
