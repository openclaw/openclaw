package ai.openclaw.app.ui.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onSizeChanged

internal val LocalExpandedTools = staticCompositionLocalOf<ChatToolDisclosures> { error("Missing chat reader") }

internal fun ChatTimelineItem.ToolActivity.resultKey(entry: ChatTimelineTool): Pair<String, String?> {
  val id = entry.activity.toolCallId
  return id?.takeIf { tools.count { tool -> tool.activity.toolCallId == id } == 1 }?.let { it to it }
    ?: liveTools[entry.identity]?.presentationId?.let { it to id } ?: entry.identity
}

private fun ChatTimelineItem.ToolActivity.boundaryIndex(boundary: String?): Int {
  if (boundary == null) return -1
  val exact = tools.indexOfFirst { it.key == boundary }
  if (exact >= 0 || !boundary.startsWith(':') || boundary.startsWith(":anonymous:")) return exact
  val id = boundary.drop(1).takeIf(String::isNotBlank) ?: return -1
  return tools.indices.singleOrNull { tools[it].activity.toolCallId == id } ?: -1
}

internal fun ChatTimelineItem.ToolActivity.restoredToolLimit(
  limit: Int,
  boundary: String?,
  growing: Boolean = false,
): Int {
  if (limit == Int.MAX_VALUE || boundary == null) return limit
  val index = boundaryIndex(boundary)
  if (index < 0) return limit
  return if (growing) maxOf(limit, index + 1) else index + 1
}

internal class ChatToolDetails(
  results: Set<Pair<String, String?>> = emptySet(),
) {
  var openResults by mutableStateOf(results)
  val extents = mutableMapOf<String, Int>()
  var showAllHeight: Int? = null
}

internal data class ChatToolDisclosure(
  val version: String?,
  val canonical: String?,
  val limit: Int,
  val boundary: String?,
  private val details: ChatToolDetails = ChatToolDetails(),
  val growing: Boolean = false,
) {
  val openResults get() = details.openResults

  fun withVisibleEnd(group: ChatTimelineItem.ToolActivity): ChatToolDisclosure {
    val end = group.restoredToolLimit(limit, boundary, growing)
    val canGrow = end == COMPLETED_TOOL_DETAIL_LIMIT && group.tools.size < end
    val last = if (canGrow) group.tools.lastOrNull() else group.tools.getOrNull(end - 1)
    return copy(boundary = last?.key, growing = canGrow)
  }

  fun toggle(key: Pair<String, String?>) {
    details.openResults = if (key in openResults) openResults - key else openResults + key
  }

  fun Modifier.measureToolHeight(
    key: String,
    spacing: Int = 0,
  ): Modifier = onSizeChanged { details.extents[key] = it.height + spacing }

  fun Modifier.measureShowAllHeight(spacing: Int = 0): Modifier = onSizeChanged { details.showAllHeight = it.height + spacing }

  fun showAllHeight(count: Int): Int? = if (count > limit) details.showAllHeight else 0

  fun offsetChange(
    group: ChatTimelineItem.ToolActivity,
    boundary: String,
    savedHeight: Int?,
  ): Int {
    val index = group.boundaryIndex(boundary)
    val button = showAllHeight(group.tools.size)
    val delta = if (button != null && savedHeight != null) button - savedHeight else 0
    if (index < 0) return delta
    var height = delta
    for (i in index + 1 until minOf(limit, group.tools.size)) height += details.extents[group.tools[i].key] ?: return delta
    return height
  }
}

internal class ChatToolDisclosures(
  private val timeline: () -> ChatTimeline,
) {
  private val groups = mutableStateMapOf<String, ChatToolDisclosure>()
  private val aliases by derivedStateOf {
    if (groups.isEmpty()) return@derivedStateOf emptyMap<String, String?>()
    val current = timeline()
    val keys = current.toolHistory.mapTo(mutableSetOf()) { it.disclosureKey }
    current.items.forEach { if (it is ChatTimelineItem.ToolActivity) keys.add(it.disclosureKey) }
    if (groups.keys.all { it in keys }) return@derivedStateOf emptyMap<String, String?>()
    val destinations = mutableMapOf<String, String?>()
    val canonicalDestinations = mutableMapOf<String, String?>()
    val canonicalKeys = mutableSetOf<String>()
    for (row in current.toolHistory) {
      val key = row.disclosureKey
      for (source in row.sources) {
        source.toolSourceVersion(canonical = false)?.let { destinations.recordUnique(it, key) }
        source.toolSourceVersion(canonical = true)?.let {
          canonicalKeys.add(key)
          canonicalDestinations.recordUnique(it, key)
        }
      }
    }
    val matches = mutableMapOf<String, String?>()
    for ((key, saved) in groups) {
      if (key in keys) continue
      val target =
        saved.canonical?.let(canonicalDestinations::get)
          ?: saved.version?.let(destinations::get)?.takeIf { saved.canonical == null || it !in canonicalKeys }
      if (target != null) matches.recordUnique(target, key)
    }
    matches
  }

  private fun MutableMap<String, String?>.recordUnique(
    version: String,
    key: String,
  ) {
    this[version] = if (version in this && this[version] != key) null else key
  }

  private fun savedKey(group: ChatTimelineItem.ToolActivity): String {
    val key = group.disclosureKey
    return if (key in groups) key else aliases[key] ?: key
  }

  operator fun get(group: ChatTimelineItem.ToolActivity): ChatToolDisclosure? {
    val saved = groups[savedKey(group)] ?: return null
    val limit = group.restoredToolLimit(saved.limit, saved.boundary, saved.growing)
    return if (limit == saved.limit) saved else saved.copy(limit = limit)
  }

  operator fun set(
    group: ChatTimelineItem.ToolActivity,
    limit: Int,
  ) {
    val key = savedKey(group)
    val disclosure =
      groups[key]?.copy(limit = limit, boundary = null, growing = false)
        ?: ChatToolDisclosure(chatTimelineItemVersion(group), chatTimelineItemCanonicalVersion(group), limit, null)
    groups[key] = disclosure.withVisibleEnd(group)
  }

  fun reconcile() {
    if (groups.isEmpty()) return
    val previous = aliases
    for (group in timeline().items) {
      if (group !is ChatTimelineItem.ToolActivity) continue
      val key = group.disclosureKey
      val oldKey = if (key in groups) key else previous[key] ?: continue
      val saved = groups[oldKey] ?: continue
      val version = chatTimelineItemVersion(group)
      val canonical = chatTimelineItemCanonicalVersion(group) ?: saved.canonical.takeIf { version == saved.version }
      val observed = if (saved.growing && group.boundaryIndex(saved.boundary) >= 0) saved.withVisibleEnd(group) else saved
      if (version == null && canonical == null) {
        if (observed != saved) groups[oldKey] = observed
        continue
      }
      if (oldKey != key) groups.remove(oldKey)
      groups[key] = observed.copy(version = version, canonical = canonical)
    }
  }

  fun close(group: ChatTimelineItem.ToolActivity) {
    groups.remove(savedKey(group))
  }

  companion object {
    fun saver(
      owner: String,
      timeline: () -> ChatTimeline,
    ) = listSaver<ChatToolDisclosures, Any>(
      save = { state ->
        buildList {
          add(owner)
          state.groups.forEach { (key, group) ->
            add(key)
            add(group.limit)
            add(group.version.orEmpty())
            add(group.canonical.orEmpty())
            add(ArrayList(group.openResults))
            add(group.boundary.orEmpty())
          }
          val growing = state.groups.filterValues { it.growing }.keys
          if (growing.isNotEmpty()) add(ArrayList(growing))
        }
      },
      restore = { saved ->
        ChatToolDisclosures(timeline).apply {
          if (saved.firstOrNull() == owner) {
            val growing = (saved.lastOrNull() as? List<*>)?.toSet().orEmpty()
            for (i in 1..saved.size - 6 step 6) {
              val key = saved[i] as? String ?: continue
              val limit = saved[i + 1] as? Int ?: continue
              val version = (saved[i + 2] as? String)?.takeIf(String::isNotEmpty)
              val canonical = (saved[i + 3] as? String)?.takeIf(String::isNotEmpty)
              val results = (saved[i + 4] as? List<*>)?.filterIsInstance<Pair<String, String?>>().orEmpty()
              val boundary = (saved[i + 5] as? String)?.takeIf(String::isNotEmpty)
              if (limit > 0) groups[key] = ChatToolDisclosure(version, canonical, limit, boundary, ChatToolDetails(results.toSet()), growing = key in growing)
            }
          }
        }
      },
    )
  }
}

@Composable
internal fun rememberExpandedTools(
  sessionKey: String,
  timeline: () -> ChatTimeline,
): ChatToolDisclosures = rememberSaveable(sessionKey, saver = ChatToolDisclosures.saver(sessionKey, timeline)) { ChatToolDisclosures(timeline) }
