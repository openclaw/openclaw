package ai.openclaw.app.chat

/** Messages missing between two loaded ranges of one transcript. [cursor] reads backwards from the newer range. */
data class ChatHistoryGap(
  val afterEntryId: String,
  val cursor: String,
)

internal enum class ChatHistoryPart { Older, Newer, Gap }

internal fun ChatHistory.cursorFor(part: ChatHistoryPart): String? =
  when (part) {
    ChatHistoryPart.Older -> olderCursor
    ChatHistoryPart.Newer -> newerCursor
    ChatHistoryPart.Gap -> gap?.cursor
  }

internal fun ChatHistory.paging(
  loading: Boolean,
  part: ChatHistoryPart = ChatHistoryPart.Older,
): ChatHistoryPaging =
  ChatHistoryPaging(
    hasOlder = olderCursor != null,
    hasNewer = newerCursor != null,
    loading = loading,
    olderComplete = olderComplete,
    gapAfterEntryId = gap?.afterEntryId,
    part = part,
  )

/** The newest contiguous range. Only this range may be cached or refreshed as one transcript. */
internal fun ChatHistory.belowGap(): ChatHistory {
  val gap = gap ?: return this
  return copy(
    messages = messages.drop(messages.indexOfLast { it.entryId == gap.afterEntryId } + 1),
    olderCursor = gap.cursor,
    olderComplete = false,
    loadedOlder = true,
    gap = null,
  )
}

private fun ChatHistory.aboveGap(): List<ChatMessage> = gap?.let { gap -> messages.take(messages.indexOfLast { it.entryId == gap.afterEntryId } + 1) }.orEmpty()

private fun List<ChatMessage>.newestSeq(source: String): Long? = mapNotNull { it.displayPosition }.filter { it.source == source }.maxOfOrNull { it.rawSeq }

private fun List<ChatMessage>.oldestSeq(source: String): Long? = mapNotNull { it.displayPosition }.filter { it.source == source }.minOfOrNull { it.rawSeq }

/**
 * Keeps [previous] readable above a fresh [tail] that no longer reaches it. Returns null unless the
 * Gateway positions prove that both ranges belong to one transcript, in this order.
 */
internal fun joinAcrossGap(
  previous: ChatHistory,
  tail: ChatHistory,
): ChatHistory? {
  val cursor = tail.olderCursor ?: return null
  if (previous.sessionId == null || previous.sessionId != tail.sessionId) return null
  val above = previous.belowGap()
  val last = above.messages.lastOrNull() ?: return null
  val afterEntryId = last.entryId ?: return null
  val source = last.displayPosition?.source ?: return null
  val tailSource =
    tail.messages
      .firstOrNull()
      ?.displayPosition
      ?.source
  if (tailSource != source) return null
  val newest = above.messages.newestSeq(source) ?: return null
  val oldest = tail.messages.oldestSeq(source) ?: return null
  if (oldest <= newest) return null
  return tail.copy(
    messages = above.messages + tail.messages,
    olderCursor = above.olderCursor,
    olderComplete = above.olderComplete,
    loadedOlder = above.loadedOlder,
    gap = ChatHistoryGap(afterEntryId, cursor).takeIf { oldest > newest + 1 },
  )
}

/** Restores the range above the gap after the newer range was refreshed on its own. */
internal fun ChatHistory.withRangeAboveGap(previous: ChatHistory): ChatHistory {
  val gap = previous.gap ?: return this
  // Reaching the beginning already includes everything the older range could show.
  val cursor = olderCursor ?: return this
  val above = previous.aboveGap()
  val ids = messages.mapNotNullTo(mutableSetOf()) { it.entryId }
  val meets = above.any { it.entryId in ids }
  return copy(
    messages = above.filterNot { it.entryId in ids } + messages,
    olderCursor = previous.olderCursor,
    olderComplete = previous.olderComplete,
    loadedOlder = previous.loadedOlder,
    gap = gap.copy(cursor = cursor).takeUnless { meets },
  )
}

/** Adds one page read backwards from the newer range. Returns null when it can never meet the older range. */
internal fun ChatHistory.fillGap(page: ChatHistory): ChatHistory? {
  val gap = gap ?: return this
  val above = aboveGap()
  val aboveIds = above.mapNotNullTo(mutableSetOf()) { it.entryId }
  val belowMessages = belowGap().messages
  val belowIds = belowMessages.mapNotNullTo(mutableSetOf()) { it.entryId }
  val source = above.lastOrNull()?.displayPosition?.source
  val newest = source?.let(above::newestSeq)
  val oldest = source?.let(page.messages::oldestSeq)
  val shared = page.messages.any { it.entryId in aboveIds }
  // Passing the older range without sharing a row means the transcript was rewritten in between.
  if (!shared && newest != null && oldest != null && oldest <= newest) return null
  val meets = shared || (newest != null && oldest == newest + 1)
  val cursor = page.olderCursor
  if (!meets && cursor == null) return null
  return copy(
    messages = above + page.messages.filterNot { it.entryId in aboveIds || it.entryId in belowIds } + belowMessages,
    gap = if (meets || cursor == null) null else gap.copy(cursor = cursor),
  )
}
