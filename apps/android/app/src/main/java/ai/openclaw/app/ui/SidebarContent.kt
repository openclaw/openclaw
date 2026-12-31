package ai.openclaw.app.ui

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.R
import ai.openclaw.app.SessionCatalogEntry
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.chat.SIDEBAR_SESSION_PAGE_SIZE
import ai.openclaw.app.chat.SessionSnooze
import ai.openclaw.app.chat.normalizeSidebarSectionOrder
import ai.openclaw.app.defaultSidebarPageOrder
import ai.openclaw.app.defaultSidebarVisiblePages
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.operatorScopesAllowWrite
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.OpenClawMascot
import ai.openclaw.app.ui.design.ProviderBrandIcon
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch

internal enum class SidebarSessionDragSource {
  Catalog,
  Pinned,
  Recent,
}

internal fun sidebarSessionPinnedAfterDrag(
  source: SidebarSessionDragSource,
  direction: Int,
  currentlyPinned: Boolean = false,
): Boolean? =
  when {
    source == SidebarSessionDragSource.Catalog && direction < 0 && !currentlyPinned -> true
    source == SidebarSessionDragSource.Catalog && direction > 0 && currentlyPinned -> false
    source == SidebarSessionDragSource.Pinned && direction > 0 -> false
    source == SidebarSessionDragSource.Recent && direction < 0 -> true
    else -> null
  }

internal fun toggleSidebarExpansion(
  ids: List<String>,
  id: String,
): List<String> = if (id in ids) ids - id else ids + id

@Composable
internal fun OpenClawSidebar(
  viewModel: MainViewModel,
  agents: List<GatewayAgentSummary>,
  selectedAgentId: String?,
  sessions: List<ChatSessionEntry>,
  activeSessionKey: String,
  activeDestination: SidebarDestination?,
  connection: GatewayConnectionDisplay,
  visible: Boolean,
  modal: Boolean,
  onClose: () -> Unit,
  onDragActiveChange: (Boolean) -> Unit,
  onNewSession: () -> Unit,
  onOpenSearch: () -> Unit,
  onSelectAgent: (String) -> Unit,
  onSelectSession: (ChatSessionEntry) -> Unit,
  onSelectCatalogSession: (SessionCatalogEntry) -> Unit,
  onCreateCatalogSession: (String) -> Unit,
  onSelectDestination: (SidebarDestination) -> Unit,
) {
  var sessionNowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
  val scope = rememberCoroutineScope()
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  val scrollState = rememberScrollState()
  val agentPicker = agentPickerState(agents, selectedAgentId)
  val localGroups by viewModel.sessionCustomGroups.collectAsState()
  val groupCatalog by viewModel.sessionGroupCatalog.collectAsState()
  val rosterHasMore by viewModel.sessionRosterHasMore.collectAsState()
  val rosterLoadingMore by viewModel.sessionRosterLoadingMore.collectAsState()
  val rosterLoadFailed by viewModel.sessionRosterLoadFailed.collectAsState()
  val storedGroups = (groupCatalog.names + localGroups).distinct()
  val questions by viewModel.chatQuestions.collectAsState()
  val approvalInbox by viewModel.execApprovalInbox.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val gatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  val attentionRequests = remember(questions, approvalInbox, defaultAgentId) { sidebarAttentionRequests(questions, approvalInbox.approvals, defaultAgentId) }
  val requests = remember(attentionRequests, selectedAgentId, defaultAgentId, gatewayStableId) { SessionRequests(attentionRequests, selectedAgentId ?: defaultAgentId, gatewayStableId) }
  val catalogState by viewModel.sessionCatalogState.collectAsState()
  val sessionCreating by viewModel.chatSessionCreating.collectAsState()
  val catalogAvailable by viewModel.sessionCatalogAvailable.collectAsState()
  val operatorScopes by viewModel.operatorScopes.collectAsState()
  val canMutateSessions = operatorScopesAllowWrite(operatorScopes)
  val liveSessionsByKey = remember(sessions) { sessions.associateBy(ChatSessionEntry::key) }
  val pageOrder by viewModel.sidebarPageOrder.collectAsState()
  val visiblePageIds by viewModel.sidebarVisiblePages.collectAsState()
  var pagesMenuMode by rememberSaveable { mutableStateOf(SidebarPagesMenuMode.Closed) }
  val visibleLimits = remember(gatewayStableId, selectedAgentId) { mutableStateMapOf<String, Int>() }
  var collapsedGroups by rememberSaveable(gatewayStableId, selectedAgentId) { mutableStateOf(emptyList<String>()) }
  var expandedParentKeys by rememberSaveable(gatewayStableId, selectedAgentId) { mutableStateOf(emptyList<String>()) }
  var collapsedParentKeys by rememberSaveable(gatewayStableId, selectedAgentId) { mutableStateOf(emptyList<String>()) }
  var chatGroupsExpanded by rememberSaveable(gatewayStableId, selectedAgentId) { mutableStateOf(true) }
  var expandedCatalogIds by rememberSaveable { mutableStateOf(emptyList<String>()) }
  var collapsedCatalogHostIds by rememberSaveable { mutableStateOf(emptyList<String>()) }
  var collapsedCatalogWorkspaceIds by rememberSaveable { mutableStateOf(emptyList<String>()) }
  val catalogSections = sidebarCatalogSections(catalogState.catalogs, expandedCatalogIds)
  val anyCatalogExpanded = catalogSections.any(SidebarCatalogSection::expanded)
  val catalogDiscoveryNeeded = catalogSections.isEmpty()
  val catalogRefreshNeeded =
    sidebarCatalogRefreshNeeded(
      catalogAgentId = catalogState.agentId,
      selectedAgentId = selectedAgentId,
      anyCatalogExpanded = anyCatalogExpanded,
      catalogDiscoveryNeeded = catalogDiscoveryNeeded,
    )
  val catalogErrorText = catalogState.errorText
  val catalogSessionKeys = sidebarVisibleCatalogSessionKeys(catalogState.catalogs)
  val gatewayPinAccess by viewModel.personalSessionPinAccess.collectAsState()
  val personalPins = gatewayPinAccess != PersonalSessionPinAccess.Unsupported
  val pinAccess = if (connection.isConnected) gatewayPinAccess else PersonalSessionPinAccess.ReadOnly
  val recentPresentation =
    sidebarSessionPresentation(
      sessions = sessions,
      knownGroups = storedGroups,
      excludedSessionKeys = catalogSessionKeys,
      currentSessionKey = activeSessionKey,
      nowMs = sessionNowMs,
      personalPins = personalPins,
    )
  val pinnedSessions = recentPresentation.pinned
  val recentRows = recentPresentation.recent
  val groupsByName = recentPresentation.groups.associateBy { it.name }
  val sectionOrder =
    normalizeSidebarSectionOrder(
      groupCatalog.sectionOrder,
      recentPresentation.groups.map { it.name },
      if (catalogAvailable) catalogSections.map { it.catalog.id } else emptyList(),
    ).sortedBy { it.startsWith("catalog:") }
  val desktopObserveAvailable by viewModel.desktopObserveAvailable.collectAsState()
  val orderedPages = orderedSidebarDestinations(pageOrder).filter { it.settingsRoute?.isAvailable(desktopObserveAvailable) != false }
  val visiblePageIdSet = visiblePageIds.toSet()
  val visiblePages = orderedPages.filter { it.stableId in visiblePageIdSet }

  fun movePage(
    destination: SidebarDestination,
    direction: Int,
    visibleOnly: Boolean,
  ): Boolean {
    // Drag and accessibility both recheck authoritative preferences, including back-to-back actions.
    val current = viewModel.sidebarPageOrder.value
    val next =
      moveSidebarDestination(
        pageIds = current,
        destinationId = destination.stableId,
        direction = direction,
        visiblePageIds =
          orderedPages.map(SidebarDestination::stableId).toSet().let { available ->
            if (visibleOnly) available.intersect(viewModel.sidebarVisiblePages.value.toSet()) else available
          },
      )
    if (next == current) return false
    viewModel.setSidebarPageOrder(next)
    return true
  }
  val setSessionPinned: (String, String?, Boolean) -> Unit = { key, ownerAgentId, pinned ->
    scope.launch {
      viewModel.patchChatSession(ChatSessionPatch(key = key, ownerAgentId = ownerAgentId, pinned = pinned))
    }
  }

  @Composable
  fun SessionNode(
    session: ChatSessionEntry,
    depth: Int,
    dragSource: SidebarSessionDragSource?,
  ) {
    val children = recentPresentation.childrenByParent[session.key].orEmpty()
    val expanded =
      children.isNotEmpty() &&
        (
          recentPresentation.childrenExpanded(session.key, activeSessionKey, expandedParentKeys, collapsedParentKeys) ||
            (session.key !in collapsedParentKeys && requests.ofAll(recentPresentation.descendantsOf(session.key)) != null)
        )
    val request = requests.ofAll(recentPresentation.attentionRows(session, expanded))
    SidebarSessionRow(
      session = session,
      request = request,
      needsDecision = request != null || session.declaresAttention(sessionNowMs),
      selected = session.key == activeSessionKey,
      onClick = { onSelectSession(session) },
      onDragCommit =
        if (dragSource != null && pinAccess.nextSessionPin(session, sessionNowMs) != null) {
          { direction ->
            sidebarSessionPinnedAfterDrag(dragSource, direction)?.takeIf { it == pinAccess.nextSessionPin(session, sessionNowMs) }?.let { pinned ->
              setSessionPinned(session.key, session.ownerAgentId, pinned)
            }
          }
        } else {
          null
        },
      onDragActiveChange = if (dragSource == null) ({}) else onDragActiveChange,
      depth = depth,
      children =
        SidebarSessionChildren(
          expanded = expanded,
          hiddenSignal = recentPresentation.hiddenChildSignal(session.key),
          onToggle = {
            if (expanded) {
              expandedParentKeys = expandedParentKeys - session.key
              collapsedParentKeys = collapsedParentKeys + session.key
            } else {
              collapsedParentKeys = collapsedParentKeys - session.key
              expandedParentKeys = expandedParentKeys + session.key
            }
          },
        ).takeIf { children.isNotEmpty() },
    )
    // Child rows are reached through their parent; pinning by drag stays a top-level gesture.
    if (expanded) children.forEach { child -> SessionNode(child, depth + 1, dragSource = null) }
  }

  @Composable
  fun SessionRows(
    entries: List<ChatSessionEntry>,
    dragSource: SidebarSessionDragSource,
  ) {
    entries.forEach { session -> SessionNode(session, depth = 0, dragSource = dragSource) }
  }
  LaunchedEffect(connection.isConnected, gatewayStableId, selectedAgentId, visible) {
    if (connection.isConnected && visible) {
      viewModel.refreshSessionGroups()
      viewModel.refreshCurrentChatSessionWindow()
    }
  }
  val sectionRows: @Composable (String, List<ChatSessionEntry>) -> Unit = { token, entries ->
    val window = sidebarSectionWindow(entries, visibleLimits[token] ?: SIDEBAR_SESSION_PAGE_SIZE, recentPresentation.rootKeyOf(activeSessionKey))
    SessionRows(window.rows, SidebarSessionDragSource.Recent)
    if (window.canShowMore) {
      SidebarActionRow(nativeString("Show more"), onClick = {
        visibleLimits[token] = (visibleLimits[token] ?: SIDEBAR_SESSION_PAGE_SIZE) + SIDEBAR_SESSION_PAGE_SIZE
      })
    }
    if (window.canShowLess) {
      SidebarActionRow(nativeString("Show less"), onClick = {
        visibleLimits[token] = SIDEBAR_SESSION_PAGE_SIZE
      })
    }
  }
  LaunchedEffect(
    connection.isConnected,
    selectedAgentId,
    anyCatalogExpanded,
    catalogRefreshNeeded,
    catalogDiscoveryNeeded,
    visible,
    lifecycle,
    catalogAvailable,
  ) {
    if (
      !connection.isConnected ||
      !catalogAvailable ||
      !visible
    ) {
      return@LaunchedEffect
    }
    if (!catalogRefreshNeeded) return@LaunchedEffect
    lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      viewModel.refreshSessionCatalog(selectedAgentId)
      viewModel.sessionCatalogState
        .map { state ->
          state.errorText != null ||
            state.catalogs.any { catalog ->
              catalog.errorText != null || catalog.hosts.any { it.errorText != null }
            }
        }.distinctUntilChanged()
        .collectLatest { failed ->
          while (true) {
            delay(if (failed) 30_000L else 120_000L)
            viewModel.refreshSessionCatalog(selectedAgentId)
          }
        }
    }
  }
  val windowWake by viewModel.sessionWindowWake.collectAsState()
  val nextWake = SessionSnooze.nextWake(sessions, sessionNowMs, windowWake)
  val nextStatusChange = listOfNotNull(nextSessionStatusExpiry(sessions, sessionNowMs), nextWake?.localMs).minOrNull()
  LaunchedEffect(nextStatusChange, nextWake, personalPins, gatewayStableId, visible, lifecycle) {
    val change = nextStatusChange ?: return@LaunchedEffect
    if (!visible) return@LaunchedEffect
    lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      sessionNowMs = awaitSessionStatusExpiry(change)
      if (personalPins && nextWake != null && nextWake.localMs <= sessionNowMs) viewModel.refreshChatSessionsAfterWake(nextWake)
    }
  }
  Column(
    modifier =
      Modifier
        .fillMaxSize()
        .windowInsetsPadding(WindowInsets.safeDrawing)
        .padding(horizontal = 12.dp)
        .testTag("sidebar-content"),
  ) {
    Row(
      modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      if (agentPicker.selected != null) {
        AgentPicker(state = agentPicker, onSelectAgent = onSelectAgent, modifier = Modifier.weight(1f))
      } else {
        Row(
          modifier = Modifier.weight(1f).padding(horizontal = 8.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
          OpenClawMascot(modifier = Modifier.size(34.dp))
          Text("OpenClaw", style = ClawTheme.type.body.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.text, maxLines = 1)
        }
      }
      SidebarGatewayControl(viewModel, connection) {
        viewModel.openGatewaySettings()
        onClose()
      }
    }

    // Cancel gesture-bearing rows when changing hosts; keep navigation and scroll above it.
    key(modal) {
      Column(
        modifier =
          Modifier
            .weight(1f)
            .fillMaxWidth()
            .verticalScroll(scrollState)
            .padding(bottom = 12.dp),
      ) {
        visiblePages.forEachIndexed { index, destination ->
          key(destination.stableId) {
            SidebarNavigationRow(
              destination = destination,
              selected = destination == activeDestination,
              onClick = { onSelectDestination(destination) },
              canMoveUp = index > 0,
              canMoveDown = index < visiblePages.lastIndex,
              onMove = { direction -> movePage(destination, direction, visibleOnly = true) },
              onDragActiveChange = onDragActiveChange,
            )
          }
        }
        SidebarMorePages(
          menuMode = pagesMenuMode,
          destinations = orderedPages,
          visiblePageIds = visiblePageIdSet,
          activeDestination = activeDestination,
          onMenuModeChange = { pagesMenuMode = it },
          onSelectDestination = onSelectDestination,
          onVisibilityChange = { destination, visible ->
            viewModel.setSidebarVisiblePages(updateSidebarDestinationVisibility(visiblePageIds, destination, visible))
          },
          onMove = { destination, direction -> movePage(destination, direction, visibleOnly = false) },
          onReset = {
            viewModel.setSidebarPageOrder(defaultSidebarPageOrder)
            viewModel.setSidebarVisiblePages(defaultSidebarVisiblePages)
          },
          onDragActiveChange = onDragActiveChange,
        )

        if (pinnedSessions.isNotEmpty()) {
          SidebarSectionLabel(nativeString("Pinned"))
          SessionRows(pinnedSessions, SidebarSessionDragSource.Pinned)
        }

        for (token in sectionOrder) {
          when {
            token.startsWith("category:") -> {
              val group = groupsByName[token.removePrefix("category:")] ?: continue
              val expanded = group.name !in collapsedGroups
              SidebarCollapsibleHeader(
                label = group.name,
                request = if (expanded) null else requests.ofAll(recentPresentation.withDescendants(group.entries)),
                expanded = expanded,
                hiddenSignal = if (expanded) null else recentPresentation.hiddenSectionSignal(group.entries),
                onClick = { collapsedGroups = toggleSidebarExpansion(collapsedGroups, group.name) },
              )
              if (expanded) sectionRows(token, group.entries)
            }

            token == "groups" && recentPresentation.chatGroups.isNotEmpty() -> {
              SidebarCollapsibleHeader(
                label = nativeString("Groups"),
                request = if (chatGroupsExpanded) null else requests.ofAll(recentPresentation.withDescendants(recentPresentation.chatGroups)),
                expanded = chatGroupsExpanded,
                hiddenSignal = if (chatGroupsExpanded) null else recentPresentation.hiddenSectionSignal(recentPresentation.chatGroups),
                onClick = { chatGroupsExpanded = !chatGroupsExpanded },
              )
              if (chatGroupsExpanded) sectionRows(token, recentPresentation.chatGroups)
            }

            token == "ungrouped" && recentRows.isNotEmpty() -> {
              SidebarSectionLabel(nativeString("Recent"))
              sectionRows(token, recentRows)
            }

            token.startsWith("catalog:") -> {
              val section = catalogSections.firstOrNull { it.catalog.id == token.removePrefix("catalog:") } ?: continue
              val catalog = section.catalog
              key("catalog:${catalog.id}") {
                SidebarCollapsibleHeader(
                  label = catalog.label,
                  request = if (section.expanded) null else requests.of(sidebarVisibleCatalogSessionKeys(listOf(catalog))),
                  expanded = section.expanded,
                  leading = { ProviderBrandIcon(provider = catalog.id, size = 18.dp) },
                  trailing =
                    if (sidebarCatalogSessionCreationEnabled(catalog, canMutateSessions) && catalogState.continuingEntryId == null) {
                      {
                        ClawPlainIconButton(
                          icon = ImageVector.vectorResource(R.drawable.ic_symbol_add),
                          contentDescription = nativeString("New session"),
                          onClick = { onCreateCatalogSession(catalog.id) },
                          enabled = !sessionCreating,
                          iconSize = 20.dp,
                        )
                      }
                    } else {
                      null
                    },
                  onClick = { expandedCatalogIds = toggleSidebarExpansion(expandedCatalogIds, catalog.id) },
                )
                if (section.expanded) {
                  SidebarSessionCatalog(
                    requests = requests,
                    state = catalogState,
                    catalog = catalog,
                    activeSessionKey = activeSessionKey,
                    liveSessionsByKey = liveSessionsByKey,
                    collapsedHostIds = collapsedCatalogHostIds.toSet(),
                    collapsedWorkspaceIds = collapsedCatalogWorkspaceIds.toSet(),
                    onToggleHost = { collapsedCatalogHostIds = toggleSidebarExpansion(collapsedCatalogHostIds, it) },
                    onToggleWorkspace = { collapsedCatalogWorkspaceIds = toggleSidebarExpansion(collapsedCatalogWorkspaceIds, it) },
                    onSelectSession = onSelectCatalogSession,
                    onLoadMore = viewModel::loadMoreSessionCatalog,
                    canMutateSessions = canMutateSessions,
                    pinAccess = pinAccess,
                    nowMs = sessionNowMs,
                    onPinSession = setSessionPinned,
                    onDragActiveChange = onDragActiveChange,
                  )
                }
              }
            }
          }
        }
        if (catalogAvailable) {
          if (catalogState.loading) SidebarStatus(nativeString("Loading"), progress = true)
          catalogErrorText?.let { SidebarStatus(it) }
        }
        if (rosterHasMore) {
          if (rosterLoadFailed) SidebarStatus(nativeString("Could not load more sessions. Try again."))
          SidebarActionRow(
            label = nativeString(if (rosterLoadingMore) "Loading" else "Load more sessions"),
            onClick = { if (!rosterLoadingMore) scope.launch { viewModel.loadMoreChatSessions() } },
          )
        }
      }
    }
    Row(
      modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_settings),
        contentDescription = nativeString("Settings"),
        onClick = { onSelectDestination(SidebarDestination.Settings) },
      )
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_search),
        contentDescription = nativeString("Search"),
        onClick = onOpenSearch,
        modifier = Modifier.testTag("sidebar-search"),
      )
      Spacer(Modifier.weight(1f))
      NewChatButton(creating = sessionCreating, onClick = onNewSession, modifier = Modifier.testTag("sidebar-new-chat"))
    }
  }
}
