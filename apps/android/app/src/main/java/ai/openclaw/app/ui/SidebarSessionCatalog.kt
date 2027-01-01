package ai.openclaw.app.ui

import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.SessionCatalog
import ai.openclaw.app.SessionCatalogEntry
import ai.openclaw.app.SessionCatalogState
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.outlined.DesktopWindows
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.flow.map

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
  attentionFor: (Collection<String>) -> SidebarAttention?,
  state: SessionCatalogState,
  catalog: SessionCatalog,
  activeSessionKey: String,
  liveSessionsByKey: Map<String, ChatSessionEntry>,
  collapsedHostIds: Set<String>,
  collapsedWorkspaceIds: Set<String>,
  palette: SidebarPalette,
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
  when {
    hosts.isEmpty() -> {
      SidebarCatalogStatus(catalog.errorText ?: nativeString("No sessions"), palette)
    }

    else -> {
      catalog.errorText?.let { error ->
        SidebarCatalogStatus(error, palette)
      }
      hosts.forEach { host ->
        val hostExpanded = host.stableId !in collapsedHostIds
        Row(
          modifier =
            Modifier
              .fillMaxWidth()
              .clickable(role = Role.Button) { onToggleHost(host.stableId) }
              .padding(start = 20.dp, end = 12.dp, top = 8.dp, bottom = 6.dp)
              .semantics {
                stateDescription = if (hostExpanded) nativeString("Expanded") else nativeString("Collapsed")
              },
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
          SidebarDisclosureIcon(hostExpanded, palette)
          Icon(
            imageVector = Icons.Outlined.DesktopWindows,
            contentDescription = null,
            tint = palette.muted,
            modifier = Modifier.size(16.dp),
          )
          Text(
            text = host.label,
            style = ClawTheme.type.caption,
            color = palette.muted,
            modifier = Modifier.weight(1f),
            maxLines = 1,
          )
          if (!host.errorText.isNullOrBlank()) {
            Icon(
              imageVector = Icons.Outlined.ErrorOutline,
              contentDescription = nativeString("Host error"),
              tint = ClawTheme.colors.danger,
              modifier = Modifier.size(16.dp),
            )
          } else {
            Text(
              text = if (host.connected) host.workspaces.sumOf { it.sessions.size }.toString() else nativeString("Offline"),
              style = ClawTheme.type.caption,
              color = palette.muted,
              maxLines = 1,
            )
          }
          if (!hostExpanded) attentionFor(host.workspaces.flatMap { it.sessions }.mapNotNull { it.sessionKey })?.let { SidebarAttentionIndicator(it, palette) }
        }
        if (hostExpanded) {
          host.errorText?.let { SidebarCatalogStatus(it, palette) }
          if (host.workspaces.isEmpty() && host.errorText == null) {
            SidebarCatalogStatus(nativeString("No sessions"), palette)
          }
          host.workspaces.forEach { workspace ->
            val expanded = workspace.stableId !in collapsedWorkspaceIds
            Row(
              modifier =
                Modifier
                  .fillMaxWidth()
                  .clickable(role = Role.Button) { onToggleWorkspace(workspace.stableId) }
                  .padding(start = 24.dp, end = 12.dp, top = 7.dp, bottom = 7.dp)
                  .semantics {
                    stateDescription = if (expanded) nativeString("Expanded") else nativeString("Collapsed")
                  },
              verticalAlignment = Alignment.CenterVertically,
              horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
              SidebarDisclosureIcon(expanded, palette)
              Icon(
                imageVector = Icons.Outlined.Folder,
                contentDescription = null,
                tint = palette.muted,
                modifier = Modifier.size(16.dp),
              )
              Column(modifier = Modifier.weight(1f)) {
                Text(
                  text = workspace.label,
                  style = ClawTheme.type.body,
                  color = palette.text,
                  maxLines = 1,
                )
                workspace.path?.takeIf { it != workspace.label }?.let { path ->
                  Text(
                    text = path,
                    style = ClawTheme.type.caption,
                    color = palette.muted,
                    maxLines = 1,
                  )
                }
              }
              Text(
                text = workspace.sessions.size.toString(),
                style = ClawTheme.type.caption,
                color = palette.muted,
                maxLines = 1,
              )
              if (!expanded) attentionFor(workspace.sessions.mapNotNull { it.sessionKey })?.let { SidebarAttentionIndicator(it, palette) }
            }
            if (expanded) {
              workspace.sessions.forEach { session ->
                val liveSession = session.sessionKey?.let(liveSessionsByKey::get)
                SidebarCatalogSessionRow(
                  session = session,
                  attention = session.sessionKey?.let { attentionFor(listOf(sidebarAttentionSessionKey(it, session.agentId ?: state.agentId))) },
                  liveSession = liveSession,
                  selected = session.sessionKey == activeSessionKey,
                  continuing = state.continuingEntryId == session.locatorId,
                  selectionEnabled = state.continuingEntryId == null,
                  palette = palette,
                  onClick = { onSelectSession(session) },
                  canMutateSessions = canMutateSessions,
                  nextPinned = liveSession?.let { pinAccess.nextSessionPin(it, nowMs) },
                  onPinSession = onPinSession,
                  onDragActiveChange = onDragActiveChange,
                )
              }
            }
          }
        }
      }
      if (hosts.any(SidebarCatalogHost::canLoadMore)) {
        if (catalog.id in state.loadingMoreCatalogIds) {
          SidebarCatalogStatus(nativeString("Loading more sessions"), palette, progress = true)
        } else {
          SidebarActionRow(
            label = nativeString("Load more"),
            icon = Icons.Default.KeyboardArrowDown,
            palette = palette,
            onClick = { onLoadMore(catalog.id) },
          )
        }
      }
    }
  }
}

internal fun sidebarCatalogSessionSelectionEnabled(
  session: SessionCatalogEntry,
  canMutateSessions: Boolean,
): Boolean = session.sessionKey != null || (session.canContinue && canMutateSessions)

@Composable
private fun SidebarCatalogSessionRow(
  session: SessionCatalogEntry,
  attention: SidebarAttention?,
  liveSession: ChatSessionEntry?,
  selected: Boolean,
  continuing: Boolean,
  selectionEnabled: Boolean,
  palette: SidebarPalette,
  onClick: () -> Unit,
  canMutateSessions: Boolean,
  nextPinned: Boolean?,
  onPinSession: (String, String?, Boolean) -> Unit,
  onDragActiveChange: (Boolean) -> Unit,
) {
  val enabled = sidebarCatalogSessionSelectionEnabled(session, canMutateSessions)
  val nativeTitle = session.name?.takeIf(String::isNotBlank) ?: session.threadId
  val pinned = liveSession?.pinned == true
  val draggableSession = liveSession?.takeIf { nextPinned != null }
  val activity =
    sidebarSessionActivity(
      // Adopted rows use Gateway state; unadopted catalogs also call their running state "active".
      status =
        if (liveSession != null) {
          liveSession.status
        } else {
          session.status
            .trim()
            .lowercase()
            .let { if (it == "active") "running" else it }
        },
      lastRunError = liveSession?.lastRunError,
      hasActiveRun = liveSession?.hasActiveRun,
      unread = liveSession?.unread == true,
      continuing = continuing,
    )
  SidebarRowSurface(
    selected = selected,
    stateDescription = attention?.status,
    palette = palette,
    enabled = enabled && selectionEnabled,
    onClick = onClick,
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
    contentPadding = PaddingValues(start = 48.dp, end = 12.dp, top = 8.dp, bottom = 8.dp),
  ) {
    Column(modifier = Modifier.weight(1f)) {
      Text(
        text = liveSession?.let { sessionPresentationTitle(it) { nativeTitle } } ?: nativeTitle,
        style = ClawTheme.type.body,
        color = if (enabled) palette.text else palette.muted,
        maxLines = 1,
      )
      val detail =
        listOfNotNull(
          nativeString("Pinned").takeIf { pinned },
          session.gitBranch,
        ).joinToString(" \u00b7 ")
      if (detail.isNotEmpty()) {
        Text(text = detail, style = ClawTheme.type.caption, color = palette.muted, maxLines = 1)
      }
    }
    if (attention != null) {
      SidebarAttentionIndicator(attention, palette)
    } else {
      activity?.let { SidebarSessionActivityIndicator(activity = it, palette = palette) }
    }
  }
}

@Composable
internal fun SidebarCatalogStatus(
  text: String,
  palette: SidebarPalette,
  progress: Boolean = false,
) {
  Row(
    modifier = Modifier.fillMaxWidth().padding(horizontal = 40.dp, vertical = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    if (progress) {
      CircularProgressIndicator(
        modifier = Modifier.size(14.dp),
        color = palette.text,
        strokeWidth = 2.dp,
      )
    }
    Text(text = text, style = ClawTheme.type.caption, color = palette.muted)
  }
}
