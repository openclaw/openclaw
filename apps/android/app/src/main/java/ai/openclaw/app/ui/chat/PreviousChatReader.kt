package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatMessage
import androidx.compose.runtime.State
import androidx.compose.runtime.saveable.SaveableStateRegistry

internal data class PreviousChatPosition(
  val listIndex: Int = -1,
  val openResults: Int = 0,
  val observedCalls: Set<String> = emptySet(),
)

internal class PreviousChatReader private constructor(
  val state: ChatReaderState,
  val expandedWorkKeys: Set<String>,
) {
  fun matches(owner: ChatComposerOwner): Boolean =
    owner.gatewayStableId != null && owner.routingVerified && '|' !in owner.agentId && '|' !in owner.sessionKey &&
      listOf(owner.gatewayStableId, owner.agentId, owner.sessionKey).joinToString("|") == state.ownerSessionKey

  fun forOwner(owner: ChatComposerOwner): PreviousChatReader? {
    if (!matches(owner)) return null
    val parts = listOf(checkNotNull(owner.gatewayStableId), owner.agentId, owner.sessionKey)
    return PreviousChatReader(state.copy(ownerSessionKey = chatReaderOwnerKey(parts)), expandedWorkKeys)
  }

  companion object {
    fun read(registry: SaveableStateRegistry): PreviousChatReader? {
      val registrations = registry.performSave().values
      val values = registrations.flatten()
      if (values.none { it is List<*> && it.size == 5 && it.first() == "Chat" && it.all { field -> field is String } }) return null
      val snapshot =
        values
          .filterIsInstance<State<*>>()
          .mapNotNull { it.value as? List<*> }
          .singleOrNull { fields ->
            fields.size == 13 && fields[0] == true && fields[2] is Boolean &&
              (fields[3] == "" || ChatScrollFollowTarget.entries.any { it.name == fields[3] }) &&
              fields[4] is Boolean && fields[5] is Boolean && fields[7] is Boolean && fields[9] is Boolean &&
              fields[1] is String && fields[6] is String && fields[8] is String && fields[10] is String &&
              fields[11] is String && fields[12] is Int
          }?.requireNoNulls() ?: return null
      val work =
        registrations
          .singleOrNull { fields -> fields.any { (it as? State<*>)?.value === snapshot } }
          ?.mapNotNull { (it as? State<*>)?.value as? List<*> }
          ?.singleOrNull { keys -> keys.isNotEmpty() && keys.all { it is String && it.isNotBlank() } }
          ?.filterIsInstance<String>()
          ?.toSet()
          .orEmpty()
      val state = createChatReaderStateSaver().restore(snapshot) ?: return null
      return PreviousChatReader(state.withPreviousPosition(values), work)
    }

    private fun ChatReaderState.withPreviousPosition(values: List<Any?>): ChatReaderState {
      val row = readingItemKey
      if (!initialized || followTarget != null || row == null) return this
      if (row.startsWith("message:") && readingOffset >= 0) {
        val index =
          values
            .filterIsInstance<List<*>>()
            .singleOrNull { it.size == 2 && it[0] is Int && it[1] == readingOffset }
            ?.first() as? Int
        val position = index?.takeIf { it >= 0 }?.let { PreviousChatPosition(listIndex = it) }
        return copy(previousPosition = position)
      }
      if (!row.startsWith("tools:")) return this
      val flags =
        values
          .filterIsInstance<Map<*, *>>()
          .mapNotNull { it[row] as? Map<*, *> }
          .singleOrNull()
          ?.values
          .orEmpty()
      val choices = flags.filterIsInstance<List<*>>().map { list -> list.map { (it as? State<*>)?.value as? Boolean } }
      val group = choices.singleOrNull { it.size == 2 }
      if (group?.get(0) != true || group[1] == null) return this
      val limit = if (group[1] == true) Int.MAX_VALUE else COMPLETED_TOOL_DETAIL_LIMIT
      val results = choices.filter { it.size == 1 }
      val pending =
        if (row != "tools:root" && results.isNotEmpty() && results.all { it.single() == true }) {
          PreviousChatPosition(openResults = results.size)
        } else {
          null
        }
      return copy(readingToolLimit = limit, previousPosition = pending)
    }
  }
}

internal class PreviousWorkMatch(
  private val matches: Map<String, String?>,
  val remaining: Set<String>,
) {
  val expanded = matches.values.filterNotNull().toSet()

  fun keysFor(summary: ChatTimelineItem.WorkedSummary): Set<String> = summary.identity.previousWorkKeys().filterTo(mutableSetOf()) { matches[it] == summary.disclosureKey }
}

private fun ChatMessage.previousWorkKeys(): Set<String> = setOfNotNull(entryId, idempotencyKey, id)

internal fun PreparedChatHistory.matchPreviousWork(
  previousKeys: Set<String>,
  historySettled: Boolean = true,
): PreviousWorkMatch {
  if (previousKeys.isEmpty() || workSpans.isEmpty()) return PreviousWorkMatch(emptyMap(), previousKeys)
  val matches = mutableMapOf<String, String?>()
  for (span in workSpans) {
    for (key in span.identity.previousWorkKeys()) {
      if (key in previousKeys) matches[key] = if (key in matches) null else workDisclosureKey(span)
    }
  }
  return PreviousWorkMatch(
    matches = matches,
    remaining = if (historySettled) previousKeys - matches.keys else previousKeys,
  )
}

private fun String.previousHistoryTail(): String = substringAfter(':', "").replaceFirst(":runs=0:subagents=false:tools=", ":runs=0:tools=")

private fun ChatReaderState.matchesPreviousHistory(timeline: ChatTimeline): Boolean {
  val tail = latestContentVersion?.previousHistoryTail()?.takeIf(String::isNotEmpty) ?: return false
  return latestUserMessageVersion == timeline.latestUserMessageVersion && tail == timeline.latestContentVersion.previousHistoryTail()
}

private const val IDLE_READER_SUFFIX = ":runs=0:tools=:stream=0:outbox=:questions="

internal fun ChatReaderState.provisionalMessageIndex(timeline: ChatTimeline): Int? {
  val index = previousPosition?.listIndex?.takeIf { it >= 0 } ?: return null
  val newer =
    if (matchesPreviousHistory(timeline)) {
      0
    } else {
      val tail = latestContentVersion?.previousHistoryTail() ?: return null
      if (!tail.endsWith(IDLE_READER_SUFFIX) || !timeline.latestContentVersion.previousHistoryTail().endsWith(IDLE_READER_SUFFIX)) return null
      timeline.previousHistoryBoundary(tail.removeSuffix(IDLE_READER_SUFFIX), latestUserMessageVersion) ?: return null
    }
  return (newer + index).takeIf { timeline.items.getOrNull(it) is ChatTimelineItem.Message }
}

internal fun ChatReaderState.restoreResults(
  group: ChatTimelineItem.ToolActivity,
  disclosure: ChatToolDisclosure,
  timeline: ChatTimeline? = null,
  historySettled: Boolean = false,
): ChatReaderState {
  val pending = previousPosition ?: return this
  if (pending.openResults == 0 || chatTimelineItemKey(group) != readingItemKey || disclosure.openResults.isNotEmpty()) return this
  val visible = group.tools.take(disclosure.limit).filter { completedToolKind(it.activity.name) != CompletedToolKind.Progress }
  val changed = latestContentVersion != null && (timeline == null || !matchesPreviousHistory(timeline))
  if (changed && !historySettled) return this
  val calls = visible.mapNotNull { it.activity.toolCallId?.takeIf(String::isNotBlank) }.toSet()
  if (calls.size != visible.size || calls.size > pending.openResults || !calls.containsAll(pending.observedCalls)) return copy(previousPosition = null)
  if (calls.size < pending.openResults || visible.any { !completedToolResultPresentation(it.activity).expandable }) {
    return copy(previousPosition = pending.copy(observedCalls = calls))
  }
  if (changed) {
    if (visible.any { it.activity.result == null && !it.activity.hasFailedOutcome }) return copy(previousPosition = pending.copy(observedCalls = calls))
    return copy(previousPosition = null)
  }
  for (entry in visible) disclosure.toggle(group.resultKey(entry))
  return copy(previousPosition = null)
}
