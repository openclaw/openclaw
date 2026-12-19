package ai.openclaw.app.chat

/** Recompose Gateway activity placement when separately projected history pages are joined. */
internal fun composeChatHistoryActivity(rows: List<ChatMessage>): List<ChatMessage> {
  if (rows.none { it.displayPosition?.activity != null }) return rows
  return buildList(rows.size) {
    var start = 0
    while (start < rows.size) {
      val source = rows[start].displayPosition?.source
      var end = start + 1
      while (source != null && end < rows.size && rows[end].displayPosition?.source == source) end++
      addAll(composeChatActivitySegment(rows.subList(start, end)))
      start = end
    }
  }
}

// The same-source ordering follows src/chat/transcript-display-position.ts.
private fun composeChatActivitySegment(rows: List<ChatMessage>): List<ChatMessage> {
  data class Placed(
    val message: ChatMessage,
    val seq: Long,
    val activity: ChatHistoryActivityPosition,
  )

  val placed =
    rows.mapNotNull { row ->
      val position = row.displayPosition ?: return@mapNotNull null
      position.activity?.let { Placed(row, position.rawSeq, it) }
    }
  if (placed.isEmpty()) return rows
  val stable = rows.filter { it.displayPosition?.activity == null }
  if ((1 until stable.size).any { checkNotNull(stable[it].displayPosition).rawSeq < checkNotNull(stable[it - 1].displayPosition).rawSeq }) return rows
  val scheduled = placed.sortedWith(compareBy<Placed> { it.activity.afterRawSeq ?: -1L }.thenBy { it.seq })
  return buildList(rows.size) {
    var next = 0

    fun emitBefore(seq: Long?) {
      val start = next
      while (next < scheduled.size) {
        val after = scheduled[next].activity.afterRawSeq
        if (seq != null && after != null && after >= seq) break
        next++
      }
      if (start == next) return
      // Attempts sharing a gap stay together. Each attempt orders its own starts.
      val cohorts =
        scheduled
          .subList(start, next)
          .groupBy { it.activity.scopeId }
          .values
          .sortedBy { cohort -> cohort.minOf { it.seq } }
      for (cohort in cohorts) {
        for (row in cohort.sortedWith(compareBy<Placed> { it.activity.startOrder }.thenBy { it.seq })) add(row.message)
      }
    }

    for (row in stable) {
      emitBefore(checkNotNull(row.displayPosition).rawSeq)
      add(row)
    }
    emitBefore(null)
  }
}
