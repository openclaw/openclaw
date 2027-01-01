package ai.openclaw.app.ui

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.PersonalSessionPinAccess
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
import ai.openclaw.app.ui.design.ClawColors
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.OpenClawMascot
import ai.openclaw.app.ui.design.ProviderBrandIcon
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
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

internal data class SidebarPalette(
  val background: Color,
  val elevated: Color,
  val selection: Color,
  val text: Color,
  val muted: Color,
  val hairline: Color,
)

internal fun sidebarPalette(colors: ClawColors): SidebarPalette =
  SidebarPalette(
    background = colors.canvas,
    elevated = colors.surfaceRaised,
    selection = colors.accentSoft,
    text = colors.text,
    muted = colors.textMuted,
    hairline = colors.border,
  )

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
  showCloseButton: Boolean,
  onClose: () -> Unit,
  onDragActiveChange: (Boolean) -> Unit,
  onNewSession: () -> Unit,
  onSelectAgent: (String) -> Unit,
  onSelectSession: (ChatSessionEntry) -> Unit,
  onSelectCatalogSession: (SessionCatalogEntry) -> Unit,
  onCreateCatalogSession: (String) -> Unit,
  onSelectDestination: (SidebarDestination) -> Unit,
) {
  val palette = sidebarPalette(ClawTheme.colors)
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

  fun attentionFor(keys: Collection<String>): SidebarAttention? {
    val canonical = keys.mapTo(mutableSetOf()) { sidebarAttentionSessionKey(it, selectedAgentId ?: defaultAgentId) }
    return summarizeSidebarAttention(attentionRequests.filter { it.sessionKey in canonical }, gatewayStableId)
  }
  val catalogState by viewModel.sessionCatalogState.collectAsState()
  val sessionCreating by viewModel.chatSessionCreating.collectAsState()
  val catalogAvailable by viewModel.sessionCatalogAvailable.collectAsState()
  val operatorScopes by viewModel.operatorScopes.collectAsState()
  val canMutateSessions = operatorScopesAllowWrite(operatorScopes)
  val liveSessionsByKey = remember(sessions) { sessions.associateBy(ChatSessionEntry::key) }
  val pageOrder by viewModel.sidebarPageOrder.collectAsState()
  val visiblePageIds by viewModel.sidebarVisiblePages.collectAsState()
  var query by rememberSaveable { mutableStateOf("") }
  var searchVisible by rememberSaveable { mutableStateOf(false) }
  val searchFocus = remember { FocusRequester() }
  var searchFocused by remember { mutableStateOf(false) }
  val restoreSearchFocus = searchVisible && searchFocused && !showCloseButton
  LaunchedEffect(showCloseButton) {
    // Only the previously focused field may reclaim focus after moving out of the modal host.
    if (restoreSearchFocus) searchFocus.requestFocus()
  }
  var pagesExpanded by rememberSaveable { mutableStateOf(true) }
  var pagesMenuMode by rememberSaveable { mutableStateOf(SidebarPagesMenuMode.Closed) }
  val visibleLimits = remember(gatewayStableId, selectedAgentId) { mutableStateMapOf<String, Int>() }
  var collapsedGroups by rememberSaveable(gatewayStableId, selectedAgentId) { mutableStateOf(emptyList<String>()) }
  var expandedParentKeys by rememberSaveable(gatewayStableId, selectedAgentId) { mutableStateOf(emptyList<String>()) }
  var collapsedParentKeys by rememberSaveable(gatewayStableId, selectedAgentId) { mutableStateOf(emptyList<String>()) }
  var chatGroupsExpanded by rememberSaveable(gatewayStableId, selectedAgentId) { mutableStateOf(true) }
  var expandedCatalogIds by rememberSaveable { mutableStateOf(emptyList<String>()) }
  // Null until the user toggles Pinned; until then it opens only to reveal an open nested child.
  var pinnedExpandedChoice by rememberSaveable { mutableStateOf<Boolean?>(null) }
  var recentExpanded by rememberSaveable { mutableStateOf(false) }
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
  val pinnedExpanded = pinnedExpandedChoice ?: recentPresentation.holdsNestedSession(pinnedSessions, activeSessionKey)
  val recentRows = recentPresentation.recent
  val groupsByName = recentPresentation.groups.associateBy { it.name }
  val sectionOrder =
    normalizeSidebarSectionOrder(
      groupCatalog.sectionOrder,
      recentPresentation.groups.map { it.name },
      if (catalogAvailable) catalogSections.map { it.catalog.id } else emptyList(),
    )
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
    nested: Boolean,
  ) {
    val children = if (nested) recentPresentation.childrenByParent[session.key].orEmpty() else emptyList()
    val expanded =
      children.isNotEmpty() &&
        recentPresentation.childrenExpanded(session.key, activeSessionKey, expandedParentKeys, collapsedParentKeys)
    // Flat search rows stand alone; only a disclosure may carry hidden children's requests.
    val attentionRows = if (nested) recentPresentation.attentionRows(session, expanded) else listOf(session)
    SidebarSessionRow(
      session = session,
      attention = attentionFor(attentionRows.map { sidebarAttentionSessionKey(it.key, it.ownerAgentId ?: selectedAgentId ?: defaultAgentId) }),
      selected = session.key == activeSessionKey,
      palette = palette,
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
        children.takeIf { it.isNotEmpty() }?.let {
          SidebarSessionChildren(
            count = it.size,
            expanded = expanded,
            collapsedActivity = recentPresentation.collapsedChildActivity(session.key),
            onToggle = {
              if (expanded) {
                expandedParentKeys = expandedParentKeys - session.key
                collapsedParentKeys = collapsedParentKeys + session.key
              } else {
                collapsedParentKeys = collapsedParentKeys - session.key
                expandedParentKeys = expandedParentKeys + session.key
              }
            },
          )
        },
    )
    // Child rows are reached through their parent; pinning by drag stays a top-level gesture.
    if (expanded) children.forEach { child -> SessionNode(child, depth + 1, dragSource = null, nested = true) }
  }

  @Composable
  fun SessionRows(
    entries: List<ChatSessionEntry>,
    dragSource: SidebarSessionDragSource?,
    nested: Boolean = true,
  ) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
      entries.forEach { session -> SessionNode(session, depth = 0, dragSource = dragSource, nested = nested) }
    }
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
      SidebarActionRow(nativeString("Show more"), Icons.Default.KeyboardArrowDown, palette, onClick = {
        visibleLimits[token] = (visibleLimits[token] ?: SIDEBAR_SESSION_PAGE_SIZE) + SIDEBAR_SESSION_PAGE_SIZE
      })
    }
    if (window.canShowLess) {
      SidebarActionRow(nativeString("Show less"), Icons.Default.KeyboardArrowUp, palette, onClick = {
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
  // Canonical debounced gateway search shared with the Sessions browser; the
  // controller falls back to filtering cached rows when the gateway is offline.
  val searchState =
    rememberSessionBrowserSearchState(
      viewModel = viewModel,
      sessions = sessions,
      query = query,
      archived = false,
    )
  val windowWake by viewModel.sessionWindowWake.collectAsState()
  val nextWake =
    listOfNotNull(
      SessionSnooze.nextWake(sessions, sessionNowMs, windowWake),
      SessionSnooze.nextWake(searchState.entries, sessionNowMs, windowWake),
    ).minByOrNull { it.localMs }
  LaunchedEffect(nextWake, personalPins, gatewayStableId, visible, lifecycle) {
    val wake = nextWake ?: return@LaunchedEffect
    if (!visible) return@LaunchedEffect
    lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      sessionNowMs = awaitSessionStatusExpiry(wake.localMs)
      if (personalPins) viewModel.refreshChatSessionsAfterWake(wake)
    }
  }
  val searchResults =
    resolveSessionBrowserEntries(
      entries = searchState.entries,
      currentSessionKey = activeSessionKey,
      filter = SessionFilter.Recent,
      recentFirst = true,
      nowMs = sessionNowMs,
      personalPins = personalPins,
      searchQuery = searchState.query,
    )

  Column(
    modifier =
      Modifier
        .fillMaxSize()
        .background(palette.background)
        .windowInsetsPadding(WindowInsets.safeDrawing)
        .padding(horizontal = 14.dp, vertical = 10.dp),
  ) {
    // The compact search field is opt-in from the header, matching the web sidebar.
    Row(
      modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      if (agentPicker.selected != null) {
        AgentPicker(
          state = agentPicker,
          onSelectAgent = onSelectAgent,
          modifier = Modifier.weight(1f),
        )
      } else {
        OpenClawMascot(modifier = Modifier.size(28.dp))
        Text(
          text = "OpenClaw",
          modifier = Modifier.weight(1f),
          style = ClawTheme.type.title,
          color = palette.text,
          maxLines = 1,
        )
      }
      IconButton(
        onClick = {
          if (searchVisible) query = ""
          searchVisible = !searchVisible
        },
        modifier = Modifier.size(48.dp).testTag("sidebar-search-toggle"),
      ) {
        Icon(
          imageVector = Icons.Default.Search,
          contentDescription = nativeString(if (searchVisible) "Hide search" else "Search sessions"),
          tint = palette.text,
          modifier = Modifier.size(20.dp),
        )
      }
      IconButton(
        onClick = onNewSession,
        enabled = !sessionCreating,
        modifier =
          Modifier.size(48.dp).semantics {
            contentDescription = nativeString("New session")
            if (sessionCreating) stateDescription = nativeString("Loading")
          },
      ) {
        if (sessionCreating) {
          CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp, color = palette.text)
        } else {
          Icon(
            imageVector = Icons.Default.Add,
            contentDescription = null,
            tint = palette.text,
            modifier = Modifier.size(22.dp),
          )
        }
      }
      if (showCloseButton) {
        IconButton(onClick = onClose, modifier = Modifier.size(48.dp).testTag("sidebar-close")) {
          Icon(
            imageVector = Icons.Default.Close,
            contentDescription = nativeString("Hide Sidebar"),
            tint = palette.text,
            modifier = Modifier.size(20.dp),
          )
        }
      }
    }
    if (searchVisible) {
      SidebarSearchField(
        query = query,
        onQueryChange = { query = it },
        palette = palette,
        modifier =
          Modifier
            .padding(top = 4.dp, bottom = 10.dp)
            .focusRequester(searchFocus)
            .onFocusChanged { searchFocused = it.isFocused },
      )
    }

    // Cancel gesture-bearing rows when changing hosts; keep navigation, search and scroll above it.
    key(showCloseButton) {
      Column(
        modifier =
          Modifier
            .weight(1f)
            .fillMaxWidth()
            .verticalScroll(scrollState),
      ) {
        if (searchState.query.isNotEmpty()) {
          SidebarSectionTitle(nativeString("Threads"), palette)
          if (searchResults.isEmpty()) {
            Text(
              text = if (searchState.loading) nativeString("Searching threads") else nativeString("No matching threads"),
              style = ClawTheme.type.caption,
              color = palette.muted,
              modifier = Modifier.padding(horizontal = 12.dp, vertical = 12.dp),
            )
          } else {
            // Search lists each match once, without pulling in children that did not match.
            SessionRows(searchResults, dragSource = null, nested = false)
          }
        } else {
          SidebarPagesHeader(
            expanded = pagesExpanded,
            menuMode = pagesMenuMode,
            destinations = orderedPages,
            visiblePageIds = visiblePageIdSet,
            activeDestination = activeDestination,
            palette = palette,
            onToggleExpanded = { pagesExpanded = !pagesExpanded },
            onMenuModeChange = { pagesMenuMode = it },
            onSelectDestination = onSelectDestination,
            onVisibilityChange = { destination, visible ->
              viewModel.setSidebarVisiblePages(
                updateSidebarDestinationVisibility(
                  visibleIds = visiblePageIds,
                  destination = destination,
                  visible = visible,
                ),
              )
            },
            onMove = { destination, direction -> movePage(destination, direction, visibleOnly = false) },
            onReset = {
              viewModel.setSidebarPageOrder(defaultSidebarPageOrder)
              viewModel.setSidebarVisiblePages(defaultSidebarVisiblePages)
            },
            onDragActiveChange = onDragActiveChange,
          )
          if (pagesExpanded) {
            visiblePages.forEachIndexed { index, destination ->
              key(destination.stableId) {
                SidebarNavigationRow(
                  destination = destination,
                  selected = destination == activeDestination,
                  palette = palette,
                  onClick = { onSelectDestination(destination) },
                  canMoveUp = index > 0,
                  canMoveDown = index < visiblePages.lastIndex,
                  onMove = { direction -> movePage(destination, direction, visibleOnly = true) },
                  onDragActiveChange = onDragActiveChange,
                )
              }
            }
          }
          SidebarCollapsibleHeader(
            label = nativeString("Pinned"),
            attention = if (pinnedExpanded) null else attentionFor(recentPresentation.withDescendants(pinnedSessions).map { sidebarAttentionSessionKey(it.key, it.ownerAgentId ?: selectedAgentId ?: defaultAgentId) }),
            expanded = pinnedExpanded,
            palette = palette,
            hiddenActivity = if (pinnedExpanded) null else recentPresentation.collapsedSectionChildActivity(pinnedSessions),
            onClick = { pinnedExpandedChoice = !pinnedExpanded },
            modifier = Modifier.padding(top = 10.dp),
          )
          if (pinnedExpanded) {
            if (connection.isConnected && !personalPins) {
              SidebarCatalogStatus(nativeString("Update the Gateway to change personal session pins."), palette)
            } else if (connection.isConnected && pinAccess == PersonalSessionPinAccess.ReadOnly) {
              SidebarCatalogStatus(nativeString("Personal pins are read-only here."), palette)
            }
            if (pinnedSessions.isEmpty()) {
              Text(
                text = nativeString("No pinned sessions"),
                style = ClawTheme.type.caption,
                color = palette.muted,
                modifier = Modifier.padding(horizontal = 40.dp, vertical = 10.dp),
              )
            } else {
              SessionRows(pinnedSessions, SidebarSessionDragSource.Pinned)
            }
          }

          for (token in sectionOrder) {
            when {
              token.startsWith("catalog:") -> {
                val section = catalogSections.firstOrNull { it.catalog.id == token.removePrefix("catalog:") }
                if (section != null) {
                  val catalog = section.catalog
                  key("catalog:${catalog.id}") {
                    SidebarCollapsibleHeader(
                      label = catalog.label,
                      attention = if (section.expanded) null else attentionFor(sidebarVisibleCatalogSessionKeys(listOf(catalog))),
                      expanded = section.expanded,
                      palette = palette,
                      iconContent = {
                        ProviderBrandIcon(provider = catalog.id, size = 18.dp)
                      },
                      trailingContent =
                        if (
                          sidebarCatalogSessionCreationEnabled(catalog, canMutateSessions) &&
                          catalogState.continuingEntryId == null
                        ) {
                          {
                            IconButton(
                              onClick = { onCreateCatalogSession(catalog.id) },
                              enabled = !sessionCreating,
                              modifier = Modifier.size(40.dp),
                            ) {
                              Icon(
                                imageVector = Icons.Default.Add,
                                contentDescription = nativeString("New session"),
                                tint = palette.text,
                                modifier = Modifier.size(18.dp),
                              )
                            }
                          }
                        } else {
                          null
                        },
                      onClick = {
                        expandedCatalogIds = toggleSidebarExpansion(expandedCatalogIds, catalog.id)
                      },
                    )
                    if (section.expanded) {
                      SidebarSessionCatalog(
                        attentionFor = ::attentionFor,
                        state = catalogState,
                        catalog = catalog,
                        activeSessionKey = activeSessionKey,
                        liveSessionsByKey = liveSessionsByKey,
                        collapsedHostIds = collapsedCatalogHostIds.toSet(),
                        collapsedWorkspaceIds = collapsedCatalogWorkspaceIds.toSet(),
                        palette = palette,
                        onToggleHost = { stableId ->
                          collapsedCatalogHostIds = toggleSidebarExpansion(collapsedCatalogHostIds, stableId)
                        },
                        onToggleWorkspace = { stableId ->
                          collapsedCatalogWorkspaceIds = toggleSidebarExpansion(collapsedCatalogWorkspaceIds, stableId)
                        },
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

              token.startsWith("category:") -> {
                val group = groupsByName[token.removePrefix("category:")] ?: continue
                val expanded = group.name !in collapsedGroups
                SidebarCollapsibleHeader(
                  label = group.name,
                  attention = if (expanded) null else attentionFor(recentPresentation.withDescendants(group.entries).map { it.key }),
                  expanded = expanded,
                  palette = palette,
                  iconContent = { Icon(Icons.Outlined.Folder, contentDescription = null, modifier = Modifier.size(18.dp)) },
                  hiddenActivity = if (expanded) null else recentPresentation.collapsedSectionChildActivity(group.entries),
                  onClick = { collapsedGroups = toggleSidebarExpansion(collapsedGroups, group.name) },
                )
                if (expanded) sectionRows(token, group.entries)
              }

              token == "groups" && recentPresentation.chatGroups.isNotEmpty() -> {
                SidebarCollapsibleHeader(
                  label = nativeString("Groups"),
                  attention = if (chatGroupsExpanded) null else attentionFor(recentPresentation.withDescendants(recentPresentation.chatGroups).map { it.key }),
                  expanded = chatGroupsExpanded,
                  palette = palette,
                  hiddenActivity = if (chatGroupsExpanded) null else recentPresentation.collapsedSectionChildActivity(recentPresentation.chatGroups),
                  onClick = { chatGroupsExpanded = !chatGroupsExpanded },
                )
                if (chatGroupsExpanded) sectionRows(token, recentPresentation.chatGroups)
              }

              token == "ungrouped" -> {
                SidebarCollapsibleHeader(
                  label = nativeString("Recent"),
                  attention = if (recentExpanded) null else attentionFor(recentPresentation.withDescendants(recentRows).map { it.key }),
                  expanded = recentExpanded,
                  palette = palette,
                  hiddenActivity = if (recentExpanded) null else recentPresentation.collapsedSectionChildActivity(recentRows),
                  onClick = { recentExpanded = !recentExpanded },
                )
                if (recentExpanded) {
                  if (recentRows.isEmpty()) {
                    Text(
                      nativeString("No recent sessions"),
                      style = ClawTheme.type.caption,
                      color = palette.muted,
                      modifier = Modifier.padding(horizontal = 40.dp, vertical = 10.dp),
                    )
                  } else {
                    sectionRows(token, recentRows)
                  }
                }
              }
            }
          }
          if (catalogAvailable) {
            if (catalogState.loading) SidebarCatalogStatus(nativeString("Loading"), palette, progress = true)
            catalogErrorText?.let { SidebarCatalogStatus(it, palette) }
          }
          if (rosterHasMore) {
            if (rosterLoadFailed) {
              SidebarCatalogStatus(nativeString("Could not load more sessions. Try again."), palette)
            }
            SidebarActionRow(
              label = nativeString(if (rosterLoadingMore) "Loading" else "Load more sessions"),
              icon = Icons.Default.KeyboardArrowDown,
              palette = palette,
              onClick = { if (!rosterLoadingMore) scope.launch { viewModel.loadMoreChatSessions() } },
            )
          }
        }
      }
    }
    HorizontalDivider(color = palette.hairline)
    Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Box(Modifier.weight(1f)) {
        SidebarGatewayControl(viewModel, connection, palette) {
          viewModel.openGatewaySettings()
          onClose()
        }
      }
      IconButton(
        onClick = { onSelectDestination(SidebarDestination.Settings) },
        modifier = Modifier.size(48.dp),
      ) {
        Icon(
          imageVector = SettingsRoute.Home.icon,
          contentDescription = nativeString("Settings"),
          tint = palette.text,
          modifier = Modifier.size(20.dp),
        )
      }
    }
  }
}
