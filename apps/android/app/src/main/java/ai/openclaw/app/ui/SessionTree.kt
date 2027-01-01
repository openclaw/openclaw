package ai.openclaw.app.ui

import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.SessionSnooze
import ai.openclaw.app.chat.isSessionRunActive
import ai.openclaw.app.i18n.nativeString
import androidx.compose.runtime.key
import kotlinx.coroutines.delay

/** A capable Gateway has already ranked the visible pins in the requester's saved order. */
internal fun List<ChatSessionEntry>.sortedForSessionSections(
  personalPins: Boolean,
  comparator: Comparator<ChatSessionEntry>,
): List<ChatSessionEntry> {
  if (!personalPins) return sortedWith(comparator)
  val (pins, others) = partition { it.pinned == true }
  return pins + others.sortedWith(comparator)
}

internal fun resolveSessionBrowserEntries(
  entries: List<ChatSessionEntry>,
  currentSessionKey: String,
  filter: SessionFilter,
  nowMs: Long = System.currentTimeMillis(),
  personalPins: Boolean = false,
  needsDecision: (ChatSessionEntry) -> Boolean = { false },
): List<ChatSessionEntry> {
  val filtered =
    when (filter) {
      SessionFilter.Recent -> {
        entries.filter { isSessionVisibleInNavigation(it, currentSessionKey, nowMs) && !isHomeSession(it.key, it) }
      }

      SessionFilter.Unread -> {
        entries.filter { isSessionVisibleInNavigation(it, currentSessionKey, nowMs) && it.unread == true }
      }

      SessionFilter.Activity -> {
        entries.filter {
          isSessionVisibleInNavigation(it, currentSessionKey, nowMs) && (needsDecision(it) || isSessionRunActive(it.hasActiveRun, it.status))
        }
      }

      SessionFilter.Snoozed -> {
        entries.filter { it.archived != true && it.isSnoozed(nowMs) }
      }

      // Gate on the entry's own archived flag so a pre-toggle active list can
      // never render with archived-only actions while a refetch is in flight.
      SessionFilter.Archived -> {
        entries.filter { it.archived == true }
      }
    }
  return filtered
    .sortedForSessionSections(personalPins, compareByDescending { it.activityAtMs ?: 0L })
    .sortedByDescending { it.pinned == true }
    .sortedByDescending(needsDecision)
}

private val cronSessionDisplayKey = Regex("^(?:cron:|agent::*[^:]+:+cron:+[^:])")
private val activeMemorySessionDisplayKey = Regex("^agent:[^:]+:(?:.+:)?active-memory:[a-f0-9]{12}$")

internal fun isActiveMemorySessionKey(key: String): Boolean {
  val normalized = key.trim()
  return normalized.getOrNull(normalized.length - 13) == ':' &&
    activeMemorySessionDisplayKey.matches(normalized.lowercase())
}

// Keep the native adapter aligned with src/shared/session-list-visibility.ts and
// the selected-session exception in ui/src/lib/sessions/navigation.ts.
internal fun isSessionVisibleInNavigation(
  session: ChatSessionEntry,
  currentSessionKey: String,
  nowMs: Long = System.currentTimeMillis(),
): Boolean = !session.isSnoozed(nowMs) && (session.key == currentSessionKey || (session.archived != true && !isAutomationSession(session)))

private fun isAutomationSession(session: ChatSessionEntry): Boolean {
  if (session.isMain == true) return false
  val key = session.key.trim().lowercase()
  if (
    cronSessionDisplayKey.containsMatchIn(key) ||
    isActiveMemorySessionKey(key) ||
    session.createdActorType == "system"
  ) {
    return true
  }
  return (session.createdVia == "run" || session.createdVia == "internal") &&
    session.createdActorType != "human" &&
    session.label.isNullOrBlank() &&
    session.displayName.isNullOrBlank() &&
    session.subject.isNullOrBlank()
}

internal data class SessionSection(
  val title: String?,
  val entries: List<ChatSessionEntry>,
  // Only custom category sections expose group actions; "Pinned"/"Ungrouped" are structural.
  val isCategory: Boolean = false,
)

internal data class SessionTreeEntry(
  val session: ChatSessionEntry,
  val depth: Int,
  val hasChildren: Boolean,
  val descendantState: SessionDescendantState = SessionDescendantState(),
)

internal data class SessionDescendantState(
  val containsCurrent: Boolean = false,
  val hasRunning: Boolean = false,
  val hasUnread: Boolean = false,
  val hasFailure: Boolean = false,
  val hasAttention: Boolean = false,
) {
  val signal: SessionSignal?
    get() =
      when {
        hasAttention -> SessionSignal.Decision
        hasRunning -> SessionSignal.Working
        hasUnread -> SessionSignal.Unread
        else -> null
      }

  fun merge(other: SessionDescendantState): SessionDescendantState =
    SessionDescendantState(
      containsCurrent = containsCurrent || other.containsCurrent,
      hasRunning = hasRunning || other.hasRunning,
      hasUnread = hasUnread || other.hasUnread,
      hasFailure = hasFailure || other.hasFailure,
      hasAttention = hasAttention || other.hasAttention,
    )
}

internal fun nextSessionStatusExpiry(
  entries: List<ChatSessionEntry>,
  nowMs: Long,
): Long? =
  listOfNotNull(
    entries.mapNotNull { it.agentStatus?.expiresAt }.filter { it > nowMs }.minOrNull(),
    SessionSnooze.nextWakeMs(entries, nowMs),
  ).minOrNull()

internal suspend fun awaitSessionStatusExpiry(
  expiry: Long,
  nowMs: () -> Long = System::currentTimeMillis,
  wait: suspend (Long) -> Unit = { delay(it) },
): Long {
  while (true) {
    val currentTimeMs = nowMs()
    val remainingMs = expiry - currentTimeMs
    if (remainingMs <= 0L) return currentTimeMs
    wait(remainingMs)
  }
}

internal data class SessionTreeSection(
  val title: String?,
  val entries: List<SessionTreeEntry>,
  val isCategory: Boolean = false,
)

/**
 * Child-to-parent links among [entries], shared by Threads and the sidebar so both nest the same
 * sessions. A parent outside [entries] or a link cycle leaves the row at the top level.
 */
internal fun sessionParentLinks(entries: List<ChatSessionEntry>): Map<String, String> {
  val entriesByKey = entries.associateBy { it.key }
  val candidateParents =
    buildMap {
      entries.forEach { entry ->
        // Pinned and filed rows, and rows the Gateway marks as sidebar roots, keep their own place.
        if (entry.pinned == true || !entry.category.isNullOrBlank()) return@forEach
        if (entry.sidebarRoot == true && entry.classification != "subagent" && ":subagent:" !in entry.key) return@forEach
        val parentKey =
          entry.sidebarParentKey
            ?: entry.parentSessionKey?.trim()?.takeIf(String::isNotEmpty)
            ?: entry.spawnedBy?.trim()?.takeIf(String::isNotEmpty)
        // Ordinary New chats can retain a settings-inheritance parent without being child sessions.
        if (
          entry.sidebarParentKey == null &&
          entry.createdVia == "operator" && entry.spawnDepth == 0 &&
          entry.spawnedBy.isNullOrBlank() && entry.worktreeId == null &&
          entry.forkedFromParent != true && entry.classification != "subagent"
        ) {
          return@forEach
        }
        if (parentKey != null && parentKey != entry.key && parentKey in entriesByKey) {
          put(entry.key, parentKey)
        }
      }
    }

  fun hasParentCycle(startKey: String): Boolean {
    val seen = mutableSetOf<String>()
    var key: String? = startKey
    while (key != null) {
      if (!seen.add(key)) return true
      key = candidateParents[key]
    }
    return false
  }

  return candidateParents.filterKeys { key -> !hasParentCycle(key) }
}

internal fun buildSessionTreeSections(
  entries: List<ChatSessionEntry>,
  knownGroups: List<String> = emptyList(),
  collapsedSessionKeys: Set<String> = emptySet(),
  currentSessionKey: String = "",
  nowMs: Long = System.currentTimeMillis(),
  decisionKeys: Set<String> = emptySet(),
): List<SessionTreeSection> {
  if (entries.isEmpty()) return emptyList()
  val parentByKey = sessionParentLinks(entries)
  val childrenByParent = entries.filter { it.key in parentByKey }.groupBy { parentByKey.getValue(it.key) }
  val roots = entries.filter { it.key !in parentByKey }
  val visited = mutableSetOf<String>()
  val descendantStateByKey = mutableMapOf<String, SessionDescendantState>()

  fun ownState(session: ChatSessionEntry): SessionDescendantState {
    val status = session.status?.trim()?.lowercase()
    val attention = session.agentStatus?.let { it.expiresAt > nowMs && it.attention != null } == true
    return SessionDescendantState(
      containsCurrent = session.key == currentSessionKey,
      hasRunning = isSessionRunActive(session.hasActiveRun, status),
      hasUnread = session.unread == true,
      hasFailure = status == "failed" || status == "timeout" || status == "timed_out",
      hasAttention = attention,
    )
  }

  fun descendantState(session: ChatSessionEntry): SessionDescendantState =
    descendantStateByKey.getOrPut(session.key) {
      childrenByParent[session.key]
        .orEmpty()
        .fold(
          SessionDescendantState(hasRunning = session.hasActiveSubagentRun == true),
        ) { state, child -> state.merge(ownState(child)).merge(descendantState(child)) }
    }

  fun flatten(
    session: ChatSessionEntry,
    depth: Int,
  ): List<SessionTreeEntry> {
    if (!visited.add(session.key)) return emptyList()
    val children = childrenByParent[session.key].orEmpty()
    return buildList {
      add(
        SessionTreeEntry(
          session = session,
          depth = depth,
          hasChildren = children.isNotEmpty(),
          descendantState = descendantState(session),
        ),
      )
      if (session.key !in collapsedSessionKeys) {
        children.forEach { child -> addAll(flatten(child, depth + 1)) }
      }
    }
  }

  fun holdsDecision(session: ChatSessionEntry): Boolean = session.key in decisionKeys || childrenByParent[session.key].orEmpty().any(::holdsDecision)

  val (decisions, others) = roots.partition(::holdsDecision)
  val first = listOf(SessionSection(title = null, entries = decisions)).filter { decisions.isNotEmpty() }
  return (first + groupSessionEntries(others, knownGroups = knownGroups)).map { section ->
    SessionTreeSection(
      title = section.title,
      entries = section.entries.flatMap { root -> flatten(root, depth = 0) },
      isCategory = section.isCategory,
    )
  }
}

internal fun groupSessionEntries(
  entries: List<ChatSessionEntry>,
  knownGroups: List<String> = emptyList(),
): List<SessionSection> {
  if (entries.isEmpty()) return emptyList()
  val (pinned, remaining) = entries.partition { it.pinned == true }
  val (ungrouped, grouped) = remaining.partition { it.category.isNullOrBlank() }
  val populated = grouped.groupBy { it.category.orEmpty().trim() }
  // Stored-but-empty groups still render so they stay visible as move targets.
  val emptyKnown =
    knownGroups
      .mapNotNull { it.trim().takeIf(String::isNotEmpty) }
      .distinctBy { it.lowercase() }
      .filterNot { name -> populated.keys.any { it.equals(name, ignoreCase = true) } }
  val categories =
    (populated.toList() + emptyKnown.map { it to emptyList<ChatSessionEntry>() })
      .sortedBy { it.first.lowercase() }
  return buildList {
    if (pinned.isNotEmpty()) add(SessionSection(title = nativeString("Pinned"), entries = pinned))
    categories.forEach { (category, sessions) -> add(SessionSection(title = category, entries = sessions, isCategory = true)) }
    if (ungrouped.isNotEmpty()) {
      add(SessionSection(title = nativeString("Ungrouped").takeIf { pinned.isNotEmpty() || categories.isNotEmpty() }, entries = ungrouped))
    }
  }
}
