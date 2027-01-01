package ai.openclaw.app.ui

import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.SIDEBAR_SESSION_PAGE_SIZE
import ai.openclaw.app.chat.SIDEBAR_SESSION_SEE_LESS_THRESHOLD
import ai.openclaw.app.i18n.nativeString
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.key
import kotlinx.coroutines.flow.map

internal data class SidebarSessionGroupSection(
  val name: String,
  val entries: List<ChatSessionEntry>,
)

internal data class SidebarSessionPresentation(
  val pinned: List<ChatSessionEntry>,
  val groups: List<SidebarSessionGroupSection>,
  /** Uncategorized channel group chats (gateway kind "group"), not catalog folders. */
  val chatGroups: List<ChatSessionEntry>,
  val recent: List<ChatSessionEntry>,
  /** Child-to-parent links for rows shown under a listed parent rather than in a section. */
  val parentByKey: Map<String, String> = emptyMap(),
  /** Nested children by parent key, in the same recency order as the sections. */
  val childrenByParent: Map<String, List<ChatSessionEntry>> = emptyMap(),
)

private val agentMainSessionKey = Regex("^agent:[^:]+:main$")

internal fun isHomeSession(
  key: String,
  entry: ChatSessionEntry?,
): Boolean = entry?.isMain == true || key == "main" || agentMainSessionKey.matches(key)

/**
 * Parent links for the sidebar and Overview. Home is a page rather than a listed row, so its
 * children are top-level conversations, as on the web.
 */
internal fun navigationParentLinks(entries: List<ChatSessionEntry>): Map<String, String> {
  val entriesByKey = entries.associateBy { it.key }
  return sessionParentLinks(entries).filterValues { parent -> !isHomeSession(parent, entriesByKey[parent]) }
}

/** The top-level row that contains [key], so a nested active session keeps its parent on screen. */
internal fun SidebarSessionPresentation.rootKeyOf(key: String): String {
  var current = key
  val seen = mutableSetOf(current)
  while (true) {
    val parent = parentByKey[current] ?: return current
    if (!seen.add(parent)) return current
    current = parent
  }
}

/** [entries] plus their nested descendants, so a collapsed section still reports hidden attention. */
internal fun SidebarSessionPresentation.withDescendants(entries: List<ChatSessionEntry>): List<ChatSessionEntry> = entries.flatMap { entry -> listOf(entry) + descendantsOf(entry.key) }

/** Rows whose questions and approvals a session row reports; a collapsed parent carries its hidden children. */
internal fun SidebarSessionPresentation.attentionRows(
  session: ChatSessionEntry,
  childrenExpanded: Boolean,
): List<ChatSessionEntry> = if (childrenExpanded) listOf(session) else withDescendants(listOf(session))

/** Whether the open session is nested under one of [roots], so their section should reveal it. */
internal fun SidebarSessionPresentation.holdsNestedSession(
  roots: List<ChatSessionEntry>,
  activeSessionKey: String,
): Boolean = activeSessionKey in parentByKey && roots.any { it.key == rootKeyOf(activeSessionKey) }

/** Every nested descendant of [key], depth first. */
internal fun SidebarSessionPresentation.descendantsOf(key: String): List<ChatSessionEntry> = childrenByParent[key].orEmpty().flatMap { child -> listOf(child) + descendantsOf(child.key) }

/**
 * A collapsed parent shows work hidden in its children. Failures stay on the child row, matching
 * the web sidebar, so a finished failure does not keep flagging the parent.
 */
internal fun SidebarSessionPresentation.collapsedChildActivity(key: String): SidebarSessionActivity? = hiddenChildActivity(descendantsOf(key))

/** Child work hidden by a collapsed section, which no longer shows those children elsewhere. */
internal fun SidebarSessionPresentation.collapsedSectionChildActivity(roots: List<ChatSessionEntry>): SidebarSessionActivity? {
  val hidden = roots.flatMap { descendantsOf(it.key) }
  return hiddenChildActivity(hidden)
}

private fun hiddenChildActivity(descendants: List<ChatSessionEntry>): SidebarSessionActivity? {
  // Classify each child as its own row would; a failed child keeps its failure on that row.
  val activities =
    descendants.mapNotNullTo(mutableSetOf()) {
      sidebarSessionActivity(status = it.status, lastRunError = it.lastRunError, hasActiveRun = it.hasActiveRun, unread = it.unread == true)
    }
  return listOf(SidebarSessionActivity.Running, SidebarSessionActivity.Queued, SidebarSessionActivity.Unread).firstOrNull { it in activities }
}

/**
 * Parents start collapsed. One that contains the open session starts expanded so the selection
 * stays visible, unless the user collapsed it.
 */
internal fun SidebarSessionPresentation.childrenExpanded(
  key: String,
  activeSessionKey: String,
  expandedKeys: Collection<String>,
  collapsedKeys: Collection<String>,
): Boolean =
  key in expandedKeys ||
    (key !in collapsedKeys && descendantsOf(key).any { it.key == activeSessionKey })

internal fun sidebarRecentSessions(
  sessions: List<ChatSessionEntry>,
  currentSessionKey: String = "",
  nowMs: Long = System.currentTimeMillis(),
  personalPins: Boolean = false,
): List<ChatSessionEntry> =
  sessions
    .filter { isSessionVisibleInNavigation(it, currentSessionKey, nowMs) }
    .sortedForSessionSections(
      personalPins,
      compareByDescending<ChatSessionEntry> { it.pinned == true }
        .thenByDescending { it.lastActivityAt ?: it.updatedAtMs ?: 0L }
        .thenBy { it.key },
    )

/**
 * Category folders follow the gateway catalog order, then unknown categories.
 * Empty catalog folders stay. Pinned rows stay in Pinned. kind=="group" rows
 * without a category form the Groups zone. Recent is everything else, so the
 * Recent cap does not hide folder members or channel groups.
 */
internal fun sidebarSessionGroupSections(
  sessions: List<ChatSessionEntry>,
  knownGroups: List<String>,
): List<SidebarSessionGroupSection> {
  val byCategory = linkedMapOf<String, MutableList<ChatSessionEntry>>()
  val known =
    knownGroups.mapNotNull { name ->
      val trimmed = name.trim()
      if (trimmed.isEmpty() || byCategory.containsKey(trimmed)) {
        null
      } else {
        byCategory[trimmed] = mutableListOf()
        trimmed
      }
    }
  for (session in sessions) {
    val category = session.category?.trim()?.takeIf { it.isNotEmpty() } ?: continue
    byCategory.getOrPut(category) { mutableListOf() }.add(session)
  }
  val extras = byCategory.keys.filter { it !in known }.sortedWith(String.CASE_INSENSITIVE_ORDER)
  return (known + extras).map { name -> SidebarSessionGroupSection(name, byCategory[name].orEmpty()) }
}

internal fun sidebarSessionPresentation(
  sessions: List<ChatSessionEntry>,
  knownGroups: List<String>,
  excludedSessionKeys: Set<String> = emptySet(),
  currentSessionKey: String = "",
  nowMs: Long = System.currentTimeMillis(),
  personalPins: Boolean = false,
): SidebarSessionPresentation {
  val activeSessions = sidebarRecentSessions(sessions, currentSessionKey, nowMs, personalPins)
  // Catalog sections own their rows, so those rows neither nest here nor hold children here.
  val listed = activeSessions.filter { it.pinned == true || it.key !in excludedSessionKeys }
  val parentByKey = navigationParentLinks(listed)
  val childrenByParent = listed.filter { it.key in parentByKey }.groupBy { parentByKey.getValue(it.key) }
  val latestActivity = mutableMapOf<String, Long>()

  fun threadActivity(session: ChatSessionEntry): Long =
    latestActivity.getOrPut(session.key) {
      childrenByParent[session.key].orEmpty().fold(session.lastActivityAt ?: session.updatedAtMs ?: 0L) { latest, child ->
        maxOf(latest, threadActivity(child))
      }
    }
  // A parent ranks by its newest child, so a child's new work keeps the thread on the first page.
  val roots =
    listed
      .filter { it.key !in parentByKey }
      .sortedForSessionSections(
        personalPins,
        compareByDescending<ChatSessionEntry> { it.pinned == true }
          .thenByDescending(::threadActivity)
          .thenBy { it.key },
      )
  val pinned = roots.filter { it.pinned == true }
  val navigable = roots.filter { it.pinned != true }
  val grouped = navigable.filter { !it.category.isNullOrBlank() }
  val ungrouped = navigable.filter { it.category.isNullOrBlank() }
  // An explicit category wins, matching web/Mac. Groups is only kind=="group".
  val chatGroups = ungrouped.filter { it.kind == "group" }
  val recent = ungrouped.filter { it.kind != "group" }

  return SidebarSessionPresentation(
    pinned = pinned,
    groups = sidebarSessionGroupSections(grouped, knownGroups),
    chatGroups = chatGroups,
    recent = recent,
    parentByKey = parentByKey,
    childrenByParent = childrenByParent,
  )
}

internal fun sessionPresentationTitle(
  session: ChatSessionEntry,
  unnamedTitle: () -> String,
): String =
  session.label?.trim()?.takeIf(String::isNotEmpty)
    ?: session.displayName?.trim()?.takeIf(String::isNotEmpty)
    ?: session.autoLabel?.trim()?.takeIf(String::isNotEmpty)
    ?: session.localFallbackTitle?.trim()?.takeIf(String::isNotEmpty)
    ?: nativeString("New chat").takeIf { session.isDashboardSession() }
    ?: unnamedTitle()

private fun ChatSessionEntry.isDashboardSession(): Boolean {
  if (classification == "dashboard") return true
  val parts = key.split(':', limit = 4)
  return parts.size == 4 && parts[0] == "agent" && parts[2] == "dashboard"
}

internal data class SidebarSectionWindow(
  val rows: List<ChatSessionEntry>,
  val canShowMore: Boolean,
  val canShowLess: Boolean,
)

/** The active session stays visible even outside the locally revealed page. */
internal fun sidebarSectionWindow(
  entries: List<ChatSessionEntry>,
  visibleLimit: Int,
  activeSessionKey: String,
): SidebarSectionWindow {
  val limit = visibleLimit.coerceAtLeast(0)
  val total = entries.size
  val canShowLess = limit > SIDEBAR_SESSION_PAGE_SIZE && total > SIDEBAR_SESSION_SEE_LESS_THRESHOLD
  if (limit >= total) {
    return SidebarSectionWindow(
      rows = entries,
      canShowMore = false,
      canShowLess = canShowLess,
    )
  }
  val page = entries.take(limit).toMutableList()
  val shown = page.mapTo(HashSet()) { it.key }
  val active = entries.firstOrNull { it.key == activeSessionKey && it.key !in shown }
  if (active != null) page.add(active)
  return SidebarSectionWindow(
    rows = page,
    canShowMore = true,
    canShowLess = canShowLess && page.size > SIDEBAR_SESSION_SEE_LESS_THRESHOLD,
  )
}
