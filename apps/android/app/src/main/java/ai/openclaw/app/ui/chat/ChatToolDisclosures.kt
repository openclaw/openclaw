package ai.openclaw.app.ui.chat

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onSizeChanged

internal val LocalExpandedTools = staticCompositionLocalOf<ChatToolDisclosures> { error("Missing chat reader") }

internal class ChatToolDisclosure(
  val version: String?,
  val canonical: String?,
  shown: Int,
  results: Set<String> = emptySet(),
) {
  var limit by mutableIntStateOf(shown)
  var openResults by mutableStateOf(results)
    private set
  private val extents = mutableMapOf<String, Int>()

  fun toggle(key: String) {
    openResults = if (key in openResults) openResults - key else openResults + key
  }

  fun measure(
    key: String,
    spacing: Int,
  ): Modifier = Modifier.onSizeChanged { extents[key] = it.height + spacing }

  fun heightAfter(
    group: ChatTimelineItem.ToolActivity,
    boundary: String,
  ): Int {
    if (limit != Int.MAX_VALUE) return 0
    val index = group.tools.indexOfLast { it.key == boundary }
    if (index < 0) return 0
    var height = 0
    for (i in index + 1 until group.tools.size) height += extents[group.tools[i].key] ?: return 0
    return height
  }

  fun matches(group: ChatTimelineItem.ToolActivity): Boolean =
    if (canonical != null && group.sources.any { it.entryId != null }) {
      group.containsSourceVersion(canonical, canonical = true)
    } else {
      version != null && group.containsSourceVersion(version, canonical = false)
    }
}

internal class ChatToolDisclosures {
  private val groups = mutableStateMapOf<String, ChatToolDisclosure>()

  operator fun get(group: ChatTimelineItem.ToolActivity): ChatToolDisclosure? = groups[group.disclosureKey] ?: groups.values.singleOrNull { it.matches(group) }

  operator fun set(
    group: ChatTimelineItem.ToolActivity,
    limit: Int,
  ) {
    val current = get(group)
    if (current == null) {
      groups[group.disclosureKey] = ChatToolDisclosure(chatTimelineItemVersion(group), chatTimelineItemCanonicalVersion(group), limit)
    } else {
      current.limit = limit
    }
  }

  fun close(group: ChatTimelineItem.ToolActivity) {
    val open = get(group) ?: return
    val key = groups.entries.firstOrNull { it.value === open }?.key ?: return
    groups.remove(key)
  }

  companion object {
    fun saver(owner: String) =
      listSaver<ChatToolDisclosures, Any>(
        save = { state ->
          buildList {
            add(owner)
            state.groups.forEach { (key, group) ->
              add(key)
              add(group.limit)
              add(group.version.orEmpty())
              add(group.canonical.orEmpty())
              add(ArrayList(group.openResults))
            }
          }
        },
        restore = { saved ->
          ChatToolDisclosures().apply {
            if (saved.firstOrNull() == owner) {
              for (i in 1..saved.size - 5 step 5) {
                val key = saved[i] as? String ?: continue
                val limit = saved[i + 1] as? Int ?: continue
                val version = (saved[i + 2] as? String)?.takeIf(String::isNotEmpty)
                val canonical = (saved[i + 3] as? String)?.takeIf(String::isNotEmpty)
                val results = (saved[i + 4] as? List<*>)?.filterIsInstance<String>().orEmpty()
                if (limit > 0) groups[key] = ChatToolDisclosure(version, canonical, limit, results.toSet())
              }
            }
          }
        },
      )
  }
}

@Composable
internal fun rememberExpandedTools(sessionKey: String): ChatToolDisclosures = rememberSaveable(sessionKey, saver = ChatToolDisclosures.saver(sessionKey)) { ChatToolDisclosures() }
