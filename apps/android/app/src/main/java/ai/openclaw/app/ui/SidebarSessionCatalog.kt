package ai.openclaw.app.ui

import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.R
import ai.openclaw.app.SessionCatalog
import ai.openclaw.app.SessionCatalogEntry
import ai.openclaw.app.SessionCatalogState
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawRowValue
import androidx.annotation.DrawableRes
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource

internal data class SidebarCatalogWorkspace(
  val stableId: String,
  val label: String,
  val path: String?,
  val sessions: List<SessionCatalogEntry>,
)

internal data class SidebarCatalogHost(
  val stableId: String,
  val label: String,
  val connected: Boolean,
  val errorText: String?,
  val workspaces: List<SidebarCatalogWorkspace>,
  val canLoadMore: Boolean,
)

internal data class SidebarCatalogSection(
  val catalog: SessionCatalog,
  val expanded: Boolean,
)

internal fun sidebarCatalogSections(
  catalogs: List<SessionCatalog>,
  expandedCatalogIds: Collection<String>,
): List<SidebarCatalogSection> =
  catalogs
    .filter { catalog ->
      catalog.canCreateSession ||
        catalog.errorText != null ||
        catalog.hosts.any { host ->
          host.errorText != null || host.nextCursor != null || host.sessions.any { !it.archived }
        }
    }.map { catalog ->
      SidebarCatalogSection(
        catalog = catalog,
        expanded = catalog.id in expandedCatalogIds,
      )
    }

internal fun sidebarCatalogSessionCreationEnabled(
  catalog: SessionCatalog,
  canMutateSessions: Boolean,
): Boolean = catalog.canCreateSession && canMutateSessions

internal fun sidebarCatalogRefreshNeeded(
  catalogAgentId: String?,
  selectedAgentId: String?,
  anyCatalogExpanded: Boolean,
  catalogDiscoveryNeeded: Boolean,
): Boolean {
  val normalizedSelectedAgentId = selectedAgentId?.trim()?.takeIf(String::isNotEmpty)
  return catalogAgentId != normalizedSelectedAgentId ||
    anyCatalogExpanded ||
    catalogDiscoveryNeeded
}

internal fun sidebarCatalogHosts(catalogs: List<SessionCatalog>): List<SidebarCatalogHost> =
  catalogs.flatMap { catalog ->
    catalog.hosts.mapNotNull { host ->
      val workspaces =
        host.sessions
          .asSequence()
          .filterNot(SessionCatalogEntry::archived)
          .groupBy { it.cwd?.trim()?.takeIf(String::isNotEmpty) }
          .map { (cwd, sessions) ->
            val normalizedPath = cwd?.replace('\\', '/')?.trimEnd('/')
            val label =
              normalizedPath
                ?.substringAfterLast('/')
                ?.takeIf(String::isNotEmpty)
                ?: nativeString("Other work")
            SidebarCatalogWorkspace(
              stableId = listOf(catalog.id, host.hostId, cwd.orEmpty()).joinToString("::"),
              label = label,
              path = cwd,
              sessions =
                sessions.sortedWith(
                  compareByDescending<SessionCatalogEntry> { it.recencyAt ?: Double.NEGATIVE_INFINITY }
                    .thenBy { it.name ?: it.threadId },
                ),
            )
          }.sortedWith(
            compareBy<SidebarCatalogWorkspace> { it.path == null }
              .thenBy(String.CASE_INSENSITIVE_ORDER, SidebarCatalogWorkspace::label),
          )
      // Android has no archived catalog view; hide a fully filtered host only after pagination is exhausted.
      if (
        workspaces.isEmpty() &&
        host.sessions.isNotEmpty() &&
        host.nextCursor == null &&
        host.errorText.isNullOrBlank()
      ) {
        return@mapNotNull null
      }
      SidebarCatalogHost(
        stableId = listOf(catalog.id, host.hostId).joinToString("::"),
        label = host.label,
        connected = host.connected,
        errorText = host.errorText,
        workspaces = workspaces,
        canLoadMore = host.nextCursor != null,
      )
    }
  }

internal fun sidebarVisibleCatalogSessionKeys(catalogs: List<SessionCatalog>): Set<String> =
  sidebarCatalogHosts(catalogs)
    .asSequence()
    .flatMap { it.workspaces.asSequence() }
    .flatMap { it.sessions.asSequence() }
    .mapNotNull(SessionCatalogEntry::sessionKey)
    .toSet()

@Composable
internal fun SidebarSessionCatalog(
  requests: SessionRequests,
  state: SessionCatalogState,
  catalog: SessionCatalog,
  activeSessionKey: String,
  liveSessionsByKey: Map<String, ChatSessionEntry>,
  collapsedHostIds: Set<String>,
  collapsedWorkspaceIds: Set<String>,
  onToggleHost: (String) -> Unit,
  onToggleWorkspace: (String) -> Unit,
  onSelectSession: (SessionCatalogEntry) -> Unit,
  onLoadMore: (String) -> Unit,
  canMutateSessions: Boolean,
  pinAccess: PersonalSessionPinAccess,
  nowMs: Long,
  onPinSession: (String, String?, Boolean) -> Unit,
  onDragActiveChange: (Boolean) -> Unit,
) {
  val hosts = sidebarCatalogHosts(listOf(catalog))
  if (hosts.isEmpty()) {
    SidebarStatus(catalog.errorText ?: nativeString("No sessions"))
    return
  }
  catalog.errorText?.let { SidebarStatus(it) }
  hosts.forEach { host ->
    val hostExpanded = host.stableId !in collapsedHostIds
    val hostKeys = host.workspaces.flatMap { it.sessions }.mapNotNull { it.sessionKey }
    SidebarCatalogHeader(
      title = host.label,
      icon = R.drawable.ic_symbol_computer,
      value = if (host.connected) host.workspaces.sumOf { it.sessions.size }.toString() else nativeString("Offline"),
      failed = !host.errorText.isNullOrBlank(),
      expanded = hostExpanded,
      request = if (hostExpanded) null else requests.of(hostKeys),
      depth = 0,
      onClick = { onToggleHost(host.stableId) },
    )
    if (!hostExpanded) return@forEach
    host.errorText?.let { SidebarStatus(it) }
    if (host.workspaces.isEmpty() && host.errorText == null) SidebarStatus(nativeString("No sessions"))
    host.workspaces.forEach { workspace ->
      val expanded = workspace.stableId !in collapsedWorkspaceIds
      SidebarCatalogHeader(
        title = workspace.label,
        detail = workspace.path?.takeIf { it != workspace.label },
        icon = R.drawable.ic_symbol_folder,
        value = workspace.sessions.size.toString(),
        expanded = expanded,
        request = if (expanded) null else requests.of(workspace.sessions.mapNotNull { it.sessionKey }),
        depth = 1,
        onClick = { onToggleWorkspace(workspace.stableId) },
      )
      if (!expanded) return@forEach
      workspace.sessions.forEach { session ->
        val liveSession = session.sessionKey?.let(liveSessionsByKey::get)
        SidebarCatalogSessionRow(
          session = session,
          request = session.sessionKey?.let { requests.of(listOf(sidebarAttentionSessionKey(it, session.agentId ?: state.agentId))) },
          liveSession = liveSession,
          selected = session.sessionKey == activeSessionKey,
          continuing = state.continuingEntryId == session.locatorId,
          selectionEnabled = state.continuingEntryId == null,
          onClick = { onSelectSession(session) },
          canMutateSessions = canMutateSessions,
          nextPinned = liveSession?.let { pinAccess.nextSessionPin(it, nowMs) },
          onPinSession = onPinSession,
          onDragActiveChange = onDragActiveChange,
        )
      }
    }
  }
  if (hosts.any(SidebarCatalogHost::canLoadMore)) {
    if (catalog.id in state.loadingMoreCatalogIds) {
      SidebarStatus(nativeString("Loading more sessions"), progress = true)
    } else {
      SidebarActionRow(nativeString("Load more"), onClick = { onLoadMore(catalog.id) })
    }
  }
}

@Composable
private fun SidebarCatalogHeader(
  title: String,
  @DrawableRes icon: Int,
  value: String,
  expanded: Boolean,
  request: SidebarAttention?,
  depth: Int,
  onClick: () -> Unit,
  detail: String? = null,
  failed: Boolean = false,
) {
  val state =
    listOfNotNull(
      nativeString(if (expanded) "Expanded" else "Collapsed"),
      nativeString("Host error").takeIf { failed },
      request?.status,
    ).joinToString(", ")
  SidebarRow(selected = null, onClick = onClick, state = state, depth = depth) {
    ClawRowIcon(ImageVector.vectorResource(icon))
    SidebarRowTitle(title, selected = false, detail = detail)
    when {
      request != null -> SessionSignalMark(SessionSignal.Decision, request)
      failed -> SessionSignalMark(SessionSignal.Failed)
      else -> ClawRowValue(value)
    }
    SidebarDisclosureIcon(expanded)
  }
}

internal fun sidebarCatalogSessionSelectionEnabled(
  session: SessionCatalogEntry,
  canMutateSessions: Boolean,
): Boolean = session.sessionKey != null || (session.canContinue && canMutateSessions)

@Composable
private fun SidebarCatalogSessionRow(
  session: SessionCatalogEntry,
  request: SidebarAttention?,
  liveSession: ChatSessionEntry?,
  selected: Boolean,
  continuing: Boolean,
  selectionEnabled: Boolean,
  onClick: () -> Unit,
  canMutateSessions: Boolean,
  nextPinned: Boolean?,
  onPinSession: (String, String?, Boolean) -> Unit,
  onDragActiveChange: (Boolean) -> Unit,
) {
  val enabled = sidebarCatalogSessionSelectionEnabled(session, canMutateSessions)
  val nativeTitle = session.name?.takeIf(String::isNotBlank) ?: session.threadId
  val draggableSession = liveSession?.takeIf { nextPinned != null }
  val catalogStatus =
    session.status
      .trim()
      .lowercase()
      .let { if (it == "active") "running" else it }
  val signal =
    sessionSignal(
      status = if (liveSession != null) liveSession.status else catalogStatus,
      lastRunError = liveSession?.lastRunError,
      hasActiveRun = liveSession?.hasActiveRun,
      unread = liveSession?.unread == true,
      continuing = continuing,
      needsDecision = request != null,
    )
  SidebarRow(
    selected = selected,
    onClick = onClick,
    state = request?.status ?: signal?.let(::sessionSignalLabel),
    enabled = enabled && selectionEnabled,
    dragKey = session.locatorId.takeIf { draggableSession != null },
    onDragCommit =
      draggableSession?.let { live ->
        { direction: Int ->
          sidebarSessionPinnedAfterDrag(SidebarSessionDragSource.Catalog, direction, currentlyPinned = nextPinned == false)?.let { requested ->
            onPinSession(live.key, live.ownerAgentId, requested)
          }
        }
      },
    onDragActiveChange = onDragActiveChange,
    depth = 2,
  ) {
    SidebarRowTitle(
      title = liveSession?.let { sessionPresentationTitle(it) { nativeTitle } } ?: nativeTitle,
      selected = selected,
      strong = signal == SessionSignal.Unread,
      enabled = enabled,
      detail = listOfNotNull(nativeString("Pinned").takeIf { liveSession?.pinned == true }, session.gitBranch).joinToString(" \u00b7 "),
    )
    signal?.let { SessionSignalMark(it, request) }
  }
}
