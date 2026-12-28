package ai.openclaw.app.ui.chat

import ai.openclaw.app.chat.ChatComposerOwner
import androidx.compose.runtime.State
import androidx.compose.runtime.saveable.SaveableStateRegistry

internal class PreviousChatReader private constructor(
  val state: ChatReaderState,
  private val openResults: Int,
) {
  fun forOwner(owner: ChatComposerOwner): PreviousChatReader? {
    val gateway = owner.gatewayStableId ?: return null
    if (!owner.routingVerified || '|' in owner.agentId || '|' in owner.sessionKey) return null
    val parts = listOf(gateway, owner.agentId, owner.sessionKey)
    if (parts.joinToString("|") != state.ownerSessionKey) return null
    return PreviousChatReader(state.copy(ownerSessionKey = chatReaderOwnerKey(parts)), openResults)
  }

  fun restoreResults(
    group: ChatTimelineItem.ToolActivity,
    disclosure: ChatToolDisclosure,
  ) {
    if (openResults == 0 || disclosure.openResults.isNotEmpty() || chatTimelineItemKey(group) != state.readingItemKey) return
    val visible = group.tools.take(disclosure.limit).filter { completedToolKind(it.activity.name) != CompletedToolKind.Progress }
    if (openResults != visible.size || visible.any { !completedToolResultPresentation(it.activity).expandable }) return
    for (entry in visible) disclosure.toggle(group.resultKey(entry))
  }

  companion object {
    fun read(registry: SaveableStateRegistry): PreviousChatReader? {
      val values = registry.performSave().values.flatten()
      if (values.none { it is List<*> && it.size == 5 && it.first() == "Chat" && it.all { field -> field is String } }) return null
      val snapshot =
        values
          .filterIsInstance<State<*>>()
          .mapNotNull { it.value as? List<*> }
          .singleOrNull { fields ->
            fields.size == 13 && fields[0] == true && fields[2] == true && fields[3] == "" &&
              fields[4] is Boolean && fields[5] is Boolean && fields[7] is Boolean && fields[9] is Boolean &&
              fields[1] is String && fields[6] is String && fields[8] is String && fields[10] is String &&
              (fields[11] as? String)?.isNotEmpty() == true && fields[12] is Int
          }?.requireNoNulls() ?: return null
      val state = createChatReaderStateSaver().restore(snapshot) ?: return null
      val row = state.readingItemKey ?: return null
      val flags =
        if (row.startsWith("tools:")) {
          values
            .filterIsInstance<Map<*, *>>()
            .mapNotNull { it[row] as? Map<*, *> }
            .singleOrNull()
            ?.values
            .orEmpty()
        } else {
          emptyList()
        }
      val choices = flags.filterIsInstance<List<*>>().map { list -> list.map { (it as? State<*>)?.value as? Boolean } }
      val group = choices.singleOrNull { it.size == 2 }
      if (group?.get(0) != true || group[1] == null) return PreviousChatReader(state, 0)
      val limit = if (group[1] == true) Int.MAX_VALUE else COMPLETED_TOOL_DETAIL_LIMIT
      val results = choices.filter { it.size == 1 }
      return PreviousChatReader(state.copy(readingToolLimit = limit), if (results.all { it.single() == true }) results.size else 0)
    }
  }
}
