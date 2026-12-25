package ai.openclaw.app.ui

import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.SessionProjectIdentity
import ai.openclaw.app.i18n.nativeString

/**
 * Presentation-only sections for "Group by Project": attention, running and pinned families first,
 * then projects. Rows without project data fall through to the existing groups and Ungrouped.
 */
internal fun groupSessionEntriesByProject(
  roots: List<ChatSessionEntry>,
  knownGroups: List<String>,
  needsAttention: (ChatSessionEntry) -> Boolean,
  isWorking: (ChatSessionEntry) -> Boolean,
): List<SessionSection> {
  val attention = mutableListOf<ChatSessionEntry>()
  val working = mutableListOf<ChatSessionEntry>()
  val pinned = mutableListOf<ChatSessionEntry>()
  val projects = mutableMapOf<SessionProjectIdentity, MutableList<ChatSessionEntry>>()
  val remaining = mutableListOf<ChatSessionEntry>()
  for (root in roots) {
    val project = root.projectSource.identity
    when {
      needsAttention(root) -> attention.add(root)
      isWorking(root) -> working.add(root)
      root.pinned == true -> pinned.add(root)
      project != null -> projects.getOrPut(project) { mutableListOf() }.add(root)
      else -> remaining.add(root)
    }
  }
  val titles = sessionProjectTitles(projects.keys)
  val leading =
    buildList {
      if (attention.isNotEmpty()) add(SessionSection(title = nativeString("Needs attention"), entries = attention))
      if (working.isNotEmpty()) add(SessionSection(title = nativeString("Working"), entries = working))
      if (pinned.isNotEmpty()) add(SessionSection(title = nativeString("Pinned"), entries = pinned))
      projects.keys.sortedWith(projectOrder).forEach { project ->
        add(SessionSection(title = titles.getValue(project), entries = projects.getValue(project)))
      }
    }
  return leading + groupSessionEntries(remaining, knownGroups, followsSections = leading.isNotEmpty())
}

private val projectOrder =
  compareBy<SessionProjectIdentity, String>(String.CASE_INSENSITIVE_ORDER) { it.name }
    .thenBy { it.path }
    .thenBy { it.deviceId.orEmpty() }

/** Adds only as much path, then device, as same-named projects need to tell them apart. */
internal fun sessionProjectTitles(projects: Collection<SessionProjectIdentity>): Map<SessionProjectIdentity, String> =
  projects.associateWith { project ->
    val sameName = projects.filter { it.name.equals(project.name, ignoreCase = true) }
    if (sameName.size == 1) return@associateWith project.name
    val short = project.shortPath()
    val title = if (sameName.count { it.shortPath().equals(short, ignoreCase = true) } == 1) short else project.path
    val samePath = sameName.filter { it.path == project.path }
    if (samePath.size == 1 || project.deviceId == null) title else "$title · ${shortDeviceId(project.deviceId, samePath)}"
  }

private fun SessionProjectIdentity.shortPath(): String = pathParts.takeLast(2).joinToString("/")

private fun shortDeviceId(
  deviceId: String,
  projects: List<SessionProjectIdentity>,
): String {
  val prefix = deviceId.take(8)
  return if (prefix == deviceId || projects.count { it.deviceId?.startsWith(prefix) == true } > 1) deviceId else "$prefix…"
}
