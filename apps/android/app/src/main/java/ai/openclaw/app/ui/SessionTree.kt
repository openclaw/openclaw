package ai.openclaw.app.ui

import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.SessionSnooze
import ai.openclaw.app.chat.isSessionRunActive
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.StarBorder
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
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
  recentFirst: Boolean,
  nowMs: Long = System.currentTimeMillis(),
  personalPins: Boolean = false,
  searchQuery: String = "",
): List<ChatSessionEntry> {
  val searching = searchQuery.isNotBlank()
  val filtered =
    when (filter) {
      SessionFilter.Recent -> {
        entries.filter { session ->
          isSessionVisibleInNavigation(session, currentSessionKey, nowMs) ||
            (searching && session.archived != true && !session.isSnoozed(nowMs) && isActiveMemorySessionKey(session.key))
        }
      }

      SessionFilter.Current -> {
        entries.filter { it.key == currentSessionKey && !it.isSnoozed(nowMs) }
      }

      SessionFilter.Snoozed -> {
        entries.filter { it.archived != true && it.isSnoozed(nowMs) }
      }

      SessionFilter.Automations -> {
        entries.filter { it.archived != true && isAutomationSession(it) }
      }

      // Gate on the entry's own archived flag so a pre-toggle active list can
      // never render with archived-only actions while a refetch is in flight.
      SessionFilter.Archived -> {
        entries.filter { it.archived == true }
      }
    }
  val byActivity = compareBy<ChatSessionEntry> { it.lastActivityAt ?: it.updatedAtMs ?: 0L }
  return filtered.sortedForSessionSections(personalPins, if (recentFirst) byActivity.reversed() else byActivity)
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
  val hasActionableState: Boolean
    get() = containsCurrent || hasRunning || hasUnread || hasFailure || hasAttention

  fun merge(other: SessionDescendantState): SessionDescendantState =
    SessionDescendantState(
      containsCurrent = containsCurrent || other.containsCurrent,
      hasRunning = hasRunning || other.hasRunning,
      hasUnread = hasUnread || other.hasUnread,
      hasFailure = hasFailure || other.hasFailure,
      hasAttention = hasAttention || other.hasAttention,
    )

  fun presentationLabel(): String? = presentationLabels().takeIf { it.isNotEmpty() }?.joinToString(" · ")

  @Composable
  fun presentationSignals(): List<SessionDescendantSignal> =
    buildList {
      if (hasAttention) {
        add(SessionDescendantSignal(nativeString("Needs attention"), Icons.Default.ErrorOutline, ClawTheme.colors.warning))
      }
      if (hasFailure) add(SessionDescendantSignal(nativeString("Thread failed"), Icons.Default.Close, ClawTheme.colors.danger))
      if (containsCurrent) {
        add(SessionDescendantSignal(nativeString("Current thread"), Icons.Default.StarBorder, ClawTheme.colors.success))
      }
      if (hasRunning) add(SessionDescendantSignal(nativeString("Running"), Icons.Default.PlayArrow, ClawTheme.colors.success))
      if (hasUnread) {
        add(SessionDescendantSignal(nativeString("Unread"), Icons.Outlined.ChatBubbleOutline, ClawTheme.colors.primary))
      }
    }

  private fun presentationLabels(): List<String> =
    buildList {
      if (hasAttention) add(nativeString("Needs attention"))
      if (hasFailure) add(nativeString("Thread failed"))
      if (containsCurrent) add(nativeString("Current thread"))
      if (hasRunning) add(nativeString("Running"))
      if (hasUnread) add(nativeString("Unread"))
    }
}

internal data class SessionDescendantSignal(
  val label: String,
  val icon: ImageVector,
  val color: Color,
)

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

  return groupSessionEntries(roots, knownGroups = knownGroups).map { section ->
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
