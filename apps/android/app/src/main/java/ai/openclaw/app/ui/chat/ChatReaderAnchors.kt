package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.CHAT_HISTORY_TRUNCATION_SUFFIX
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatController
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.ChatMessageContent
import androidx.compose.foundation.lazy.LazyListLayoutInfo
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.LocalPinnableContainer
import androidx.compose.ui.layout.PinnableContainer
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.IntSize
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withTimeoutOrNull
import kotlin.math.roundToInt

private const val REPLY_HANDOFF_TIMEOUT_MS = 2_000L

internal class ChatReaderAnchors(
  val listState: LazyListState?,
  var restoredPosition: List<Int>? = null,
) {
  internal class Row(
    val owner: ChatReaderAnchors,
    val key: Any,
    val container: PinnableContainer?,
  ) {
    val points = mutableSetOf<ChatReaderAnchor>()
  }

  private class Reading(
    val point: ChatReaderAnchor,
    val coordinates: LayoutCoordinates,
    val local: Offset,
    var text: String?,
    val character: Int?,
    val preferredY: Float,
    var viewportSize: IntSize,
    var extentHeight: Float,
  ) {
    var targetY = preferredY
    var awaitingPlacement: Int? = null
    var pins: List<PinnableContainer.PinnedHandle> = emptyList()
  }

  private data class ReplyPosition(
    val rowKey: String,
    val text: String,
    val occurrence: Int,
    val character: Int,
    val targetY: Float,
    val truncated: Boolean,
  )

  private var pendingReply by mutableStateOf<ReplyPosition?>(null)
  val hasPendingReply: Boolean get() = pendingReply != null
  private val rows = mutableMapOf<Any, Row>()
  private var viewport: LayoutCoordinates? = null
  private var reading by mutableStateOf<Reading?>(null)
  var revision by mutableIntStateOf(0)
    private set
  val layoutInfo: LazyListLayoutInfo? get() = listState?.layoutInfo

  @Composable
  fun rememberReaderReply(
    owner: ChatComposerOwner,
    stream: ChatController.StreamingAssistant?,
    history: PreparedChatHistory,
    refreshingReplies: List<ChatController.ReplyRefresh>,
  ): ChatController.StreamingAssistant? {
    var held by remember(this) { mutableStateOf<ChatController.StreamingAssistant?>(null) }
    val live = stream?.takeIf { it.owner?.owner == owner && it.text.isNotBlank() }
    val last = held
    if (last == null || (live != null && live.readerKey == last.readerKey)) {
      SideEffect { held = live }
      return stream
    }
    val paused = reading?.takeIf { it.point.row.key == chatTimelineItemKey(ChatTimelineItem.StreamingAssistant(last.text)) }
    if (paused == null || (stream != null && stream.owner?.owner != owner)) {
      SideEffect { held = live }
      return stream
    }
    val refresh = refreshingReplies.firstOrNull { it.run == last.owner || (it.run.owner == owner && it.readerKey == last.readerKey) }
    val run = refresh?.run ?: stream?.takeIf { it.readerKey == last.readerKey }?.owner ?: checkNotNull(last.owner)
    val saved =
      history.rows.asReversed().firstNotNullOfOrNull { item ->
        val message = (item as? ChatTimelineItem.Message)?.message ?: return@firstNotNullOfOrNull null
        item.takeIf { message.role == "assistant" && message.runId == run.runId && !message.isSyntheticDisplay && message.phase != "commentary" }
      }
    if (saved != null) {
      SideEffect {
        held = live
        if (reading === paused) {
          val position = paused.bookmark(saved)
          clearReading()
          pendingReply = position
        }
      }
      return stream
    }
    if (refresh == null) {
      LaunchedEffect(last.readerKey) {
        delay(REPLY_HANDOFF_TIMEOUT_MS)
        held = null
      }
    }
    if (last.owner == run) return last
    val acknowledged = last.copy(owner = run)
    SideEffect { held = acknowledged }
    return acknowledged
  }

  private fun Row.matchingText(
    paragraph: String,
    previewCharacter: Int? = null,
  ): Sequence<ChatReaderAnchor> {
    val cutoff = if (previewCharacter != null) points.lastOrNull { it.textLayout != null } else null
    return points.asSequence().filter { point ->
      val layout = point.textLayout ?: return@filter false
      val rendered = layout.layoutInput.text.text
      if (point !== cutoff || previewCharacter == null) return@filter rendered.startsWith(paragraph)
      val preview = rendered.removeSuffix(CHAT_HISTORY_TRUNCATION_SUFFIX)
      preview.startsWith(paragraph) || (preview.length > previewCharacter && paragraph.startsWith(preview))
    }
  }

  private fun Reading.bookmark(saved: ChatTimelineItem.Message): ReplyPosition? {
    val paragraph = text ?: return null
    val offset = character ?: return null
    val occurrence = point.row.matchingText(paragraph).indexOf(point)
    return ReplyPosition(chatTimelineItemKey(saved), paragraph, occurrence, offset, targetY, saved.message.truncated)
  }

  private fun ReplyPosition.findPoint(row: Row): ChatReaderAnchor? = row.matchingText(text, character.takeIf { truncated }).elementAtOrNull(occurrence)

  private fun ReplyPosition.restore(
    point: ChatReaderAnchor,
    view: LayoutCoordinates,
  ): Reading? {
    if (point.measurement !== layoutInfo) return null
    val coordinates = point.coordinates?.takeIf { it.isAttached } ?: return null
    val layout = point.textLayout ?: return null
    val glyph = layout.getBoundingBox(character)
    return Reading(point, coordinates, glyph.topLeft, layout.layoutInput.text.text, character, targetY, view.size, glyph.height)
  }

  suspend fun settleReply(layout: () -> ChatReaderLayout) {
    val reply = pendingReply ?: return
    val state = checkNotNull(listState)
    try {
      withTimeoutOrNull(REPLY_HANDOFF_TIMEOUT_MS) {
        val targetLayout = layout()
        val index = targetLayout.timeline.items.indexOfFirst { chatTimelineItemKey(it) == reply.rowKey }
        if (index < 0) return@withTimeoutOrNull
        if (layoutInfo?.visibleItemsInfo?.none { it.key == reply.rowKey } != false) {
          state.scrollToItem(targetLayout.index(index))
        }
        val positions =
          snapshotFlow { Triple(revision, layoutInfo, pendingReply to layout()) }.map { (_, info, target) ->
            if (target.first !== reply) return@map null
            if (target.second.timeline.items.none { chatTimelineItemKey(it) == reply.rowKey } ||
              viewport?.let { it.isAttached && it.size.width > 0 && it.size.height > 0 } != true
            ) {
              clearReading()
              return@map null
            }
            if (info?.visibleItemsInfo?.none { it.key == reply.rowKey } != false) return@map null
            val row = rows[reply.rowKey] ?: return@map null
            if (reply.findPoint(row) == null && row.points.all { it.measurement === info }) {
              clearReading()
              return@map null
            }
            current()?.takeIf { it.first.point.row === row }
          }
        val (point, y) = positions.first { pendingReply !== reply || it != null } ?: return@withTimeoutOrNull
        val row = layoutInfo?.visibleItemsInfo?.firstOrNull { it.key == reply.rowKey } ?: return@withTimeoutOrNull
        val delta = (y - point.targetY).roundToInt()
        if (delta != 0) {
          point.awaitingPlacement = point.point.placement
          state.scrollToItem(row.index, -row.offset + delta)
          val (settled, actualY) =
            positions.first { position ->
              if (pendingReply !== reply) return@first true
              val (candidate, currentY) = position ?: return@first false
              val remaining = (currentY - candidate.targetY).roundToInt()
              remaining == 0 || (remaining > 0 && !state.canScrollForward) || (remaining < 0 && !state.canScrollBackward)
            } ?: return@withTimeoutOrNull
          if (pendingReply !== reply) return@withTimeoutOrNull
          if ((actualY - settled.targetY).roundToInt() != 0) settled.targetY = actualY
        }
        if (pendingReply === reply) pendingReply = null
      }
    } finally {
      if (pendingReply === reply) clearReading()
    }
  }

  fun invalidate() {
    clearReading()
    // A same-position explicit pause may finish without another layout. Re-arm
    // observation at the settled point before the next content measurement.
    revision++
  }

  fun clearReading() {
    pendingReply = null
    releaseReading()
  }

  private fun releaseReading() {
    val previous = reading
    reading = null
    previous?.pins?.forEach { it.release() }
  }

  fun viewportPlaced(coordinates: LayoutCoordinates) {
    viewport = coordinates
    revision++
  }

  fun placed() {
    revision++
  }

  fun attach(row: Row) {
    rows[row.key] = row
  }

  fun detach(row: Row) {
    if (rows[row.key] === row) rows.remove(row.key)
    if (reading?.point?.row === row) invalidate()
  }

  fun detach(point: ChatReaderAnchor) {
    point.row.points.remove(point)
    if (reading?.point === point) invalidate()
  }

  private fun position(
    value: Reading,
    view: LayoutCoordinates,
  ): Float? {
    val point = value.point
    if (point !in point.row.points || point.coordinates !== value.coordinates || !value.coordinates.isAttached) return null
    val local =
      value.character?.let { character ->
        val layout = point.textLayout ?: return null
        val text = layout.layoutInput.text.text
        if (!text.startsWith(checkNotNull(value.text))) return null
        value.text = text
        layout.getBoundingBox(character)
      } ?: Rect(
        value.local,
        Offset(
          value.coordinates.size.width
            .toFloat(),
          value.coordinates.size.height
            .toFloat(),
        ),
      )
    if (local.isEmpty) return null
    val top = view.localPositionOf(value.coordinates, local.topLeft).y
    val height = view.localPositionOf(value.coordinates, local.bottomRight).y - top
    // Width reflow can move scroll boundaries without changing the glyph's height.
    // Reapply the preferred position on geometry changes, retaining real clamps between them.
    if (value.viewportSize != view.size || value.extentHeight != height) {
      value.targetY = value.preferredY.coerceIn(0f, (view.size.height - height).coerceAtLeast(0f))
      value.viewportSize = view.size
      value.extentHeight = height
    }
    return top
  }

  private fun select(
    row: Row,
    view: LayoutCoordinates,
  ): Reading? =
    row.points
      .mapNotNull { point ->
        if (point.measurement !== layoutInfo) return@mapNotNull null
        val coordinates = point.coordinates?.takeIf { it.isAttached } ?: return@mapNotNull null
        val visible = view.localBoundingBoxOf(coordinates).intersect(Rect(0f, 0f, view.size.width.toFloat(), view.size.height.toFloat()))
        if (visible.width <= 0f || visible.height <= 0f) return@mapNotNull null
        val layout = point.textLayout
        val local = coordinates.localPositionOf(view, visible.topLeft)
        if (layout == null) {
          val bottom = view.localPositionOf(coordinates, Offset(coordinates.size.width.toFloat(), coordinates.size.height.toFloat())).y
          Reading(point, coordinates, local, null, null, visible.top, view.size, bottom - visible.top)
        } else {
          val firstLine = layout.getLineForVerticalPosition(local.y)
          val bottom = coordinates.localPositionOf(view, visible.bottomRight).y
          val lastLine = layout.getLineForVerticalPosition(bottom)
          val text = layout.layoutInput.text.text
          (layout.getLineStart(firstLine) until layout.getLineEnd(lastLine)).firstNotNullOfOrNull { character ->
            if (text[character].isWhitespace()) return@firstNotNullOfOrNull null
            val glyph = layout.getBoundingBox(character)
            val top = view.localPositionOf(coordinates, glyph.topLeft)
            val end = view.localPositionOf(coordinates, glyph.bottomRight)
            if (glyph.width > 0f && glyph.height > 0f && visible.contains(top) && end.x <= visible.right && end.y <= visible.bottom) {
              Reading(point, coordinates, glyph.topLeft, text, character, top.y, view.size, end.y - top.y)
            } else {
              null
            }
          }
        }
      }.minByOrNull { it.targetY }

  private fun acquire(view: LayoutCoordinates) {
    if (reading != null) releaseReading()
    val visible = layoutInfo?.visibleItemsInfo.orEmpty().sortedBy { it.index }
    val restored =
      pendingReply?.let { reply ->
        if (visible.none { it.key == reply.rowKey }) return
        val row = rows[reply.rowKey] ?: return
        val point = reply.findPoint(row) ?: return
        reply.restore(point, view) ?: return
      }
    val indices = if (layoutInfo?.reverseLayout == true) visible.indices else visible.indices.reversed()
    for (index in indices) {
      val row = rows[visible[index].key] ?: continue
      if (restored != null && restored.point.row !== row) continue
      val selected = restored ?: select(row, view) ?: continue
      // LazyList positions pinned extras consecutively. Keep the intervening rows
      // measured too, so a caption/Thinking gap cannot shorten the reading distance.
      selected.pins = visible.take(index + 1).mapNotNull { rows[it.key]?.container?.pin() }
      reading = selected
      if (restored != null) revision++
      return
    }
  }

  private fun current(): Pair<Reading, Float>? {
    val view = viewport?.takeIf { it.isAttached } ?: return null
    // Resizing reflows the same content; keep its reading point until final placement.
    val previous = reading?.takeIf { rows[it.point.row.key] === it.point.row }
    // layoutInfo can publish before placement. Only the retained point's final
    // callback qualifies its coordinates for that exact measured list layout.
    if (previous != null && previous.point in previous.point.row.points && previous.coordinates.isAttached &&
      previous.point.measurement !== layoutInfo
    ) {
      return null
    }
    val y = previous?.let { position(it, view) }
    if (previous == null || y == null) {
      acquire(view)
      return null
    }
    if (previous.awaitingPlacement?.let { previous.point.placement <= it } == true) return null
    previous.awaitingPlacement = null
    return previous to y
  }

  fun needsCorrection(): Boolean = current()?.let { (point, y) -> (point.targetY - y).roundToInt() != 0 } == true

  fun correct(
    scroll: (Float) -> Float,
  ) {
    val (point, y) = current() ?: return
    val direction = if (layoutInfo?.reverseLayout == true) 1 else -1
    val requested = ((point.targetY - y) * direction).roundToInt().toFloat()
    if (requested == 0f) return
    val placement = point.point.placement
    val consumed = scroll(requested)
    if (reading !== point) return
    // A fast-path scroll can defer placement. Keep the target until that layout,
    // accounting only for a real clamp rather than absorbing coalesced content growth.
    point.targetY -= (requested - consumed) * direction
    point.awaitingPlacement = placement.takeIf { consumed != 0f }
  }
}

internal class ChatReaderAnchor(
  val row: ChatReaderAnchors.Row,
) {
  var coordinates: LayoutCoordinates? = null
  var textLayout: TextLayoutResult? = null
  val onTextLayout: (TextLayoutResult) -> Unit = { textLayout = it }
  var measurement: LazyListLayoutInfo? = null
  var placement = 0
  val modifier =
    Modifier.onGloballyPositioned {
      coordinates = it
      measurement = row.owner.layoutInfo
      placement++
      row.owner.placed()
    }
}

// Only the live assistant text part can hand a viewport to a newly delivered entry.
// Row-local saveable state continues to own ordinary history and recycled readers.
internal class ChatCodeReaderHandoff(
  val owner: ChatComposerOwner,
  val key: String,
  var runId: String,
  messages: List<ChatMessage>,
) {
  private fun ChatMessage.belongsToRun() = role == "assistant" && !isSyntheticDisplay && runId == this@ChatCodeReaderHandoff.runId

  var liveText: String? = null
  private val earlier by lazy(LazyThreadSafetyMode.NONE) { messages.mapTo(mutableSetOf()) { it.entryId ?: it.id } }
  var destination: String? = null
    private set

  private data class Block(
    val code: String,
    val language: String?,
    val position: () -> Pair<Int, Int>,
  )

  private val blocks = mutableMapOf<String, Block>()
  val hasBlocks: Boolean get() = blocks.isNotEmpty()

  fun resolveEntry(
    messages: List<ChatMessage>,
    visibleContent: (ChatMessage) -> List<ChatMessageContent>,
  ): String? {
    destination?.let { return it }
    val text = liveText?.takeIf(String::isNotEmpty) ?: return null
    // A run can deliver commentary before its answer, including the very same fences.
    val message =
      messages.singleOrNull { candidate ->
        candidate.belongsToRun() && (candidate.entryId ?: candidate.id) !in earlier &&
          visibleContent(candidate).firstOrNull { it.type == "text" && it.toolActivity == null && !it.text.isNullOrBlank() }?.text?.startsWith(text) == true
      }
    return message?.let { it.entryId ?: it.id }
  }

  private fun bind(entry: String) {
    destination = entry
    earlier.clear()
    liveText = null
  }

  fun initialPosition(
    path: String?,
    code: String,
    language: String?,
  ): Pair<Int, Int>? = blocks[path]?.takeIf { it.code == code && it.language == language }?.position?.invoke()

  fun consume(
    path: String?,
    entry: String,
  ) {
    bind(entry)
    blocks.remove(path)
  }

  fun observe(
    path: String,
    code: String,
    language: String?,
    scroll: LazyListState,
  ): () -> Unit {
    val block = Block(code, language) { scroll.firstVisibleItemIndex to scroll.firstVisibleItemScrollOffset }
    blocks[path] = block
    return {
      // History may arrive a frame after the live row leaves the composition.
      if (blocks[path] === block) {
        val position = block.position()
        if (position.first == 0 && position.second == 0) blocks.remove(path) else blocks[path] = block.copy(position = { position })
      }
    }
  }
}

internal data class ChatCodeReaderRow(
  val run: ChatCodeReaderHandoff,
  val entry: String? = null,
)

internal val LocalChatCodeReaderHandoff = staticCompositionLocalOf<ChatCodeReaderRow?> { null }

@Composable
internal fun rememberChatCodeReaderForRow(
  messages: List<ChatMessage>,
  stream: ChatController.StreamingAssistant?,
  owner: ChatComposerOwner,
  activeRunCount: Int,
  visibleContent: (ChatMessage) -> List<ChatMessageContent>,
): (ChatTimelineItem) -> ChatCodeReaderRow? {
  val runs = remember(owner) { linkedMapOf<String, ChatCodeReaderHandoff>() }
  val identity = stream?.owner?.takeIf { it.owner == owner }
  val readerKey = stream?.readerKey?.takeIf { identity != null }
  val live =
    remember(runs, readerKey) {
      readerKey?.let { runs[it] ?: ChatCodeReaderHandoff(owner, it, checkNotNull(identity).runId, messages) }
    }
  val settled =
    remember(runs, messages, live, visibleContent) {
      buildMap {
        for (run in runs.values) {
          if (run !== live && run.hasBlocks) run.resolveEntry(messages, visibleContent)?.let { put(it, run) }
        }
      }
    }
  val expired =
    remember(runs, messages, live) {
      runs.values.filter { run ->
        run !== live && (!run.hasBlocks || run.destination?.let { entry -> messages.none { (it.entryId ?: it.id) == entry } } == true)
      }
    }
  SideEffect {
    runs.values.removeAll(expired)
    if (live != null && identity != null) {
      live.runId = identity.runId
      live.liveText = stream.text
      if (runs.values.lastOrNull() !== live) {
        runs.remove(live.key)
        runs[live.key] = live
        // Retire abandoned streams when another one starts. Both sides of a
        // terminal/history gap can still arrive while no run is active.
        val pending = runs.filterValues { it.destination == null }
        pending.keys.take((pending.size - activeRunCount - 1).coerceAtLeast(0)).forEach(runs::remove)
      }
    }
  }
  return { item ->
    when (item) {
      is ChatTimelineItem.StreamingAssistant -> {
        live?.let { ChatCodeReaderRow(it) }
      }

      is ChatTimelineItem.Message -> {
        val id = item.message.entryId ?: item.message.id
        settled[id]?.takeIf { item.message.runId == it.runId && !item.message.isSyntheticDisplay }?.let { ChatCodeReaderRow(it, id) }
      }

      else -> {
        null
      }
    }
  }
}

@Composable
internal fun rememberFenceScroll(
  path: String?,
  code: String,
  language: String?,
  live: Boolean,
): LazyListState {
  val row = LocalChatCodeReaderHandoff.current
  val handoff = row?.run
  return key(if (live) handoff?.owner else null, if (live) handoff?.key else null) {
    val initial = remember { if (live) handoff?.initialPosition(path, code, language) else null }
    val scroll = rememberLazyListState(initial?.first ?: 0, initial?.second ?: 0)
    if (row?.entry != null) {
      SideEffect {
        row.run.initialPosition(path, code, language)?.let { (index, offset) ->
          // History can arrive before settlement and already have its own reading position.
          if (scroll.firstVisibleItemIndex == 0 && scroll.firstVisibleItemScrollOffset == 0) {
            scroll.requestScrollToItem(index, offset)
          }
          row.run.consume(path, row.entry)
        }
      }
    }
    if (live && handoff != null && path != null) {
      DisposableEffect(handoff, path, code, language, scroll) {
        onDispose(handoff.observe(path, code, language, scroll))
      }
    }
    scroll
  }
}

private val LocalChatReaderRow = staticCompositionLocalOf<ChatReaderAnchors.Row?> { null }

@Composable
internal fun ChatReaderItem(
  key: Any,
  content: @Composable () -> Unit,
) {
  val owner = LocalChatReaderNavigation.current?.anchors
  if (owner == null) {
    content()
    return
  }
  val container = LocalPinnableContainer.current
  val row = remember(owner, key, container) { ChatReaderAnchors.Row(owner, key, container) }
  DisposableEffect(row) {
    owner.attach(row)
    onDispose { owner.detach(row) }
  }
  CompositionLocalProvider(LocalChatReaderRow provides row) {
    content()
  }
}

@Composable
internal fun rememberChatReaderAnchor(identity: Any? = Unit): ChatReaderAnchor? {
  val row = LocalChatReaderRow.current ?: return null
  val point = remember(row, identity) { ChatReaderAnchor(row) }
  DisposableEffect(point) {
    row.points.add(point)
    onDispose { row.owner.detach(point) }
  }
  return point
}
