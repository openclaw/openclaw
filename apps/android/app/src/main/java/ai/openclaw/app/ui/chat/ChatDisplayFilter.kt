package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatDisplayOptions

/**
 * Leaves out what the person chose not to see. Rows run newest first. The history itself never changes, and a
 * failed tool that no reply answered stays visible.
 */
internal fun List<ChatTimelineItem>.withDisplayOptions(display: ChatDisplayOptions): List<ChatTimelineItem> {
  if (display == ChatDisplayOptions()) return this
  var answered = false
  return mapNotNull { item ->
    when (item) {
      is ChatTimelineItem.ToolActivity -> {
        val shown = display.showToolCalls || (item.lastFailureMessageIndex >= 0 && !answered)
        if (item.turnBoundary) answered = false
        item.takeIf { shown }
      }

      is ChatTimelineItem.WorkedSummary -> {
        item.keeping(display)
      }

      is ChatTimelineItem.Message -> {
        val commentary = item.message.phase == "commentary"
        val hidden = commentary && answered && !display.keepCommentary && !item.message.isError && !item.hasUnresolvedTools
        val assistant =
          item.message.role
            .trim()
            .equals("assistant", ignoreCase = true)
        answered =
          when {
            item.turnBoundary || !assistant || item.message.isForwardedBoundary() -> false
            commentary -> answered
            else -> true
          }
        item.takeUnless { hidden }
      }

      else -> {
        item
      }
    }
  }
}

/** The reply that closed this stretch already covers its failures. */
private fun ChatTimelineItem.WorkedSummary.keeping(display: ChatDisplayOptions): ChatTimelineItem.WorkedSummary? {
  val kept =
    work.filter { row ->
      when (row) {
        is ChatTimelineItem.ToolActivity -> display.showToolCalls
        is ChatTimelineItem.Message -> display.keepCommentary || row.message.phase != "commentary"
        else -> true
      }
    }
  if (kept.size == work.size) return this
  if (kept.isEmpty()) return null
  val tools = kept.filterIsInstance<ChatTimelineItem.ToolActivity>()
  return copy(
    outcomes = if (display.showToolCalls) outcomes else emptyMap(),
    summary = if (tools.size == kept.size) toolGroupSummary(tools.flatMap { it.tools }.map { it.activity }) else null,
    work = kept,
  )
}
