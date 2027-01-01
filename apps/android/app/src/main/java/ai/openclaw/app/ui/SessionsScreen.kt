package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.chat.SIDEBAR_SESSION_ROSTER_LIMIT
import ai.openclaw.app.chat.SessionSnooze
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPageTitle
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import android.text.format.DateFormat
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val sessionListTop = 76.dp
private val sessionListBottom = 108.dp

@Composable
internal fun SessionsScreen(
  viewModel: MainViewModel,
  filter: SessionFilter,
  onFilterChange: (SessionFilter) -> Unit,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onOpenChat: () -> Unit,
  onNewChat: () -> Unit,
  onOpenSearch: () -> Unit,
  onOpenAutomations: () -> Unit,
) {
  val sessions by viewModel.chatSessions.collectAsState()
  val chatSessionKey by viewModel.chatSessionKey.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val isConnected = connection.isConnected
  val sessionCreating by viewModel.chatSessionCreating.collectAsState()
  val coroutineScope = rememberCoroutineScope()
  var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
  var expandedSessionKeys by
    rememberSaveable(activeGatewayStableId, stateSaver = SessionKeysSaver) {
      mutableStateOf<Set<String>>(emptySet())
    }
  var collapsedDecisionKeys by
    rememberSaveable(activeGatewayStableId, stateSaver = SessionKeysSaver) {
      mutableStateOf<Set<String>>(emptySet())
    }
  var filterMenuExpanded by remember { mutableStateOf(false) }
  var renameSessionTarget by
    rememberSaveable(stateSaver = SessionActionTargetSaver) { mutableStateOf<SessionActionTarget?>(null) }
  var groupSessionTarget by
    rememberSaveable(stateSaver = SessionActionTargetSaver) { mutableStateOf<SessionActionTarget?>(null) }
  var deleteSessionTarget by
    rememberSaveable(stateSaver = SessionActionTargetSaver) { mutableStateOf<SessionActionTarget?>(null) }
  var renameGroupTarget by key("rename-group-owner") {
    rememberSaveable(stateSaver = SessionGroupActionTargetSaver) { mutableStateOf<SessionGroupActionTarget?>(null) }
  }
  var deleteGroupTarget by key("delete-group-owner") {
    rememberSaveable(stateSaver = SessionGroupActionTargetSaver) { mutableStateOf<SessionGroupActionTarget?>(null) }
  }
  var newGroupDialogVisible by rememberSaveable { mutableStateOf(false) }
  val questions by viewModel.chatQuestions.collectAsState()
  val approvalInbox by viewModel.execApprovalInbox.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val ownerAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val requests =
    remember(questions, approvalInbox, defaultAgentId, ownerAgentId, activeGatewayStableId) {
      SessionRequests(
        sidebarAttentionRequests(questions, approvalInbox.approvals, defaultAgentId),
        ownerAgentId ?: defaultAgentId,
        activeGatewayStableId,
      )
    }
  val browser = rememberSessionBrowserSearchState(viewModel, sessions, query = "", archived = filter == SessionFilter.Archived)
  val entries = if (filter == SessionFilter.Activity) browser.entries + requests.missingFrom(browser.entries) else browser.entries
  val pinAccess by viewModel.personalSessionPinAccess.collectAsState()
  val personalPins = pinAccess != PersonalSessionPinAccess.Unsupported
  val needsDecision: (ChatSessionEntry) -> Boolean = { requests.of(it) != null || it.declaresAttention(nowMs) }
  val visibleSessions =
    resolveSessionBrowserEntries(
      entries = entries,
      currentSessionKey = chatSessionKey,
      filter = filter,
      nowMs = nowMs,
      personalPins = personalPins,
      needsDecision = needsDecision,
    )
  val windowWake by viewModel.sessionWindowWake.collectAsState()
  val nextWake = SessionSnooze.nextWake(browser.entries, nowMs, windowWake)
  val nextStatusChange = listOfNotNull(nextSessionStatusExpiry(browser.entries, nowMs), nextWake?.localMs).minOrNull()
  val storedGroups by viewModel.sessionCustomGroups.collectAsState()
  val decisionKeys = visibleSessions.filter(needsDecision).mapTo(mutableSetOf()) { it.key }
  val parentByKey = remember(visibleSessions) { sessionParentLinks(visibleSessions) }
  val decisionParents =
    decisionKeys.flatMapTo(mutableSetOf()) { key -> generateSequence(parentByKey[key]) { parentByKey[it] } }
  val expandedKeys = expandedSessionKeys + (decisionParents - collapsedDecisionKeys)
  val sections =
    if (filter == SessionFilter.Recent) {
      buildSessionTreeSections(
        entries = visibleSessions,
        knownGroups = storedGroups,
        collapsedSessionKeys = visibleSessions.mapTo(mutableSetOf()) { it.key } - expandedKeys,
        currentSessionKey = chatSessionKey,
        nowMs = nowMs,
        decisionKeys = decisionKeys,
      )
    } else {
      listOf(SessionTreeSection(title = null, entries = visibleSessions.map { SessionTreeEntry(it, depth = 0, hasChildren = false) }))
    }
  // Stored group names stay offered as move targets even while they have no members.
  val categories =
    ((sessions + browser.entries).mapNotNull { it.category?.trim()?.takeIf(String::isNotEmpty) } + storedGroups)
      .distinctBy { it.lowercase() }
      .sortedWith(String.CASE_INSENSITIVE_ORDER)
  val use24Hour = DateFormat.is24HourFormat(LocalContext.current)
  val listState = rememberSaveable(filter, activeGatewayStableId, saver = LazyListState.Saver) { LazyListState() }

  LaunchedEffect(activeGatewayStableId) {
    renameSessionTarget = renameSessionTarget?.takeIf { it.matchesGateway(activeGatewayStableId) }
    groupSessionTarget = groupSessionTarget?.takeIf { it.matchesGateway(activeGatewayStableId) }
    deleteSessionTarget = deleteSessionTarget?.takeIf { it.matchesGateway(activeGatewayStableId) }
    renameGroupTarget = renameGroupTarget?.takeIf { it.gatewayStableId == activeGatewayStableId }
    deleteGroupTarget = deleteGroupTarget?.takeIf { it.gatewayStableId == activeGatewayStableId }
  }

  LaunchedEffect(isConnected, activeGatewayStableId) {
    if (!isConnected) return@LaunchedEffect
    if (sessions.size < SIDEBAR_SESSION_ROSTER_LIMIT) {
      viewModel.refreshChatSessions(limit = SIDEBAR_SESSION_ROSTER_LIMIT)
    } else {
      viewModel.refreshCurrentChatSessionWindow()
    }
  }

  LaunchedEffect(sessions) { nowMs = System.currentTimeMillis() }

  val lifecycle = LocalLifecycleOwner.current.lifecycle
  LaunchedEffect(nextStatusChange, nextWake, personalPins, activeGatewayStableId, filter, lifecycle) {
    val change = nextStatusChange ?: return@LaunchedEffect
    lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      nowMs = awaitSessionStatusExpiry(change)
      if (personalPins && nextWake != null && nextWake.localMs <= nowMs) viewModel.refreshChatSessionsAfterWake(nextWake)
    }
  }

  Box(Modifier.fillMaxSize().background(ClawTheme.colors.canvas).windowInsetsPadding(WindowInsets.safeDrawing)) {
    LazyColumn(
      modifier =
        Modifier
          .align(Alignment.TopCenter)
          .widthIn(max = 720.dp)
          .fillMaxSize()
          .testTag("sessions-list"),
      state = listState,
      contentPadding = PaddingValues(top = sessionListTop, bottom = sessionListBottom),
    ) {
      if (!isConnected) item(key = "connection") { SessionsConnectionStrip(connection, viewModel::refreshGatewayConnection) }
      if (visibleSessions.isEmpty()) {
        item(key = "empty") {
          Box(Modifier.fillParentMaxHeight(0.7f).fillMaxWidth(), contentAlignment = Alignment.Center) {
            when {
              browser.loading -> {
                ClawLoadingState(title = nativeString("Loading sessions"))
              }

              browser.unavailable || (!isConnected && sessions.isEmpty()) -> {
                ClawEmptyState(
                  title = nativeString("Couldn’t load sessions"),
                  icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
                  status = ClawStatus.Danger,
                  action = { ClawSecondaryButton(text = nativeString("Try again"), onClick = viewModel::refreshCurrentChatSessionWindow) },
                )
              }

              else -> {
                ClawEmptyState(title = emptySessionTitle(filter))
              }
            }
          }
        }
      }
      sections.forEachIndexed { index, section ->
        val category = section.title?.takeIf { section.isCategory }
        val afterCategory = sections.getOrNull(index - 1)?.isCategory == true
        if (category != null) {
          item(key = "section:$category") {
            SessionGroupHeader(
              title = category,
              onRename = { renameGroupTarget = SessionGroupActionTarget(activeGatewayStableId, category) },
              onNewGroup = { newGroupDialogVisible = true },
              onDelete = { deleteGroupTarget = SessionGroupActionTarget(activeGatewayStableId, category) },
            )
          }
        } else if (afterCategory) {
          item(key = "section-recent") {
            ClawSectionLabel(nativeString("Recent"), Modifier.padding(start = 20.dp, top = 14.dp, end = 20.dp, bottom = 4.dp))
          }
        }
        items(section.entries, key = { it.session.key }) { treeEntry ->
          val session = treeEntry.session
          SessionRow(
            entry = treeEntry,
            request = requests.of(session),
            needsDecision = needsDecision(session),
            snoozed = filter == SessionFilter.Snoozed,
            nowMs = nowMs,
            use24Hour = use24Hour,
            pinAccess = if (isConnected) pinAccess else PersonalSessionPinAccess.ReadOnly,
            categories = categories,
            expanded = session.key in expandedKeys,
            onToggleExpanded = {
              if (session.key in expandedKeys) {
                expandedSessionKeys = expandedSessionKeys - session.key
                collapsedDecisionKeys = collapsedDecisionKeys + session.key
              } else {
                expandedSessionKeys = expandedSessionKeys + session.key
                collapsedDecisionKeys = collapsedDecisionKeys - session.key
              }
            },
            viewModel = viewModel,
            coroutineScope = coroutineScope,
            onOpenChat = onOpenChat,
            onRename = { renameSessionTarget = session.toActionTarget(activeGatewayStableId) },
            onNewGroup = { groupSessionTarget = session.toActionTarget(activeGatewayStableId) },
            onDelete = { deleteSessionTarget = session.toActionTarget(activeGatewayStableId) },
          )
        }
      }
      if (filter != SessionFilter.Archived) item(key = "more") { SessionsNextPage(viewModel, isConnected) }
    }

    SessionsTopBar(
      title = filter.title(),
      showSidebarButton = showSidebarButton,
      onOpenSidebar = onOpenSidebar,
      onOpenFilters = { filterMenuExpanded = true },
    ) {
      SessionFilterMenu(
        expanded = filterMenuExpanded,
        filter = filter,
        onDismiss = { filterMenuExpanded = false },
        onFilterChange = onFilterChange,
        onOpenAutomations = onOpenAutomations,
      )
    }
    SessionsBottomBar(
      creating = sessionCreating,
      onOpenSearch = onOpenSearch,
      onNewChat = onNewChat,
      modifier = Modifier.align(Alignment.BottomCenter),
    )
  }

  renameSessionTarget?.let { session ->
    SessionTextDialog(
      title = nativeString("Rename chat"),
      stateKey = session.stateKey,
      initialValue = session.label ?: session.displayName.orEmpty(),
      confirmLabel = nativeString("Rename"),
      allowEmpty = true,
      onDismiss = { renameSessionTarget = null },
      onConfirm = { value ->
        renameSessionTarget = null
        if (!session.matchesGateway(activeGatewayStableId)) return@SessionTextDialog
        val label = value.trim()
        coroutineScope.launch {
          viewModel.patchChatSession(
            ChatSessionPatch(
              key = session.key,
              ownerAgentId = session.ownerAgentId,
              label = label.takeIf(String::isNotEmpty),
              clearLabel = label.isEmpty(),
            ),
          )
        }
      },
    )
  }

  groupSessionTarget?.let { session ->
    SessionTextDialog(
      title = nativeString("New group"),
      stateKey = session.stateKey,
      initialValue = "",
      confirmLabel = nativeString("Create"),
      allowEmpty = false,
      onDismiss = { groupSessionTarget = null },
      onConfirm = { value ->
        groupSessionTarget = null
        if (!session.matchesGateway(activeGatewayStableId)) return@SessionTextDialog
        // Remember the name so the group survives locally even if the patch later empties it.
        viewModel.addChatSessionGroup(value)
        coroutineScope.launch {
          viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, category = value.trim()))
        }
      },
    )
  }

  renameGroupTarget?.let { target ->
    SessionTextDialog(
      title = nativeString("Rename group"),
      stateKey = "group-rename:${target.gatewayStableId}:${target.name}",
      initialValue = target.name,
      confirmLabel = nativeString("Rename"),
      allowEmpty = false,
      onDismiss = { renameGroupTarget = null },
      onConfirm = { value ->
        renameGroupTarget = null
        if (target.gatewayStableId != viewModel.activeGatewayStableId.value) return@SessionTextDialog
        val next = value.trim()
        if (next.isNotEmpty() && next != target.name) {
          coroutineScope.launch {
            viewModel.renameChatSessionGroup(from = target.name, to = next, expectedGatewayStableId = target.gatewayStableId)
          }
        }
      },
    )
  }

  if (newGroupDialogVisible) {
    SessionTextDialog(
      title = nativeString("New group"),
      stateKey = "group-new",
      initialValue = "",
      confirmLabel = nativeString("Create"),
      allowEmpty = false,
      onDismiss = { newGroupDialogVisible = false },
      onConfirm = { value ->
        newGroupDialogVisible = false
        viewModel.addChatSessionGroup(value)
      },
    )
  }

  deleteGroupTarget?.let { target ->
    val group = target.name
    SessionDeleteDialog(
      title = nativeString("Delete group?"),
      text = nativeString("Sessions in \"\$group\" are kept and move back to Recent.", group),
      onDismiss = { deleteGroupTarget = null },
      onConfirm = {
        deleteGroupTarget = null
        if (target.gatewayStableId != viewModel.activeGatewayStableId.value) return@SessionDeleteDialog
        coroutineScope.launch {
          viewModel.deleteChatSessionGroup(group, expectedGatewayStableId = target.gatewayStableId)
        }
      },
    )
  }

  deleteSessionTarget?.let { session ->
    SessionDeleteDialog(
      title = nativeString("Delete chat?"),
      text = nativeString("A copy of this chat is kept."),
      onDismiss = { deleteSessionTarget = null },
      onConfirm = {
        deleteSessionTarget = null
        if (session.matchesGateway(activeGatewayStableId)) {
          coroutineScope.launch { viewModel.deleteChatSession(session.key, session.ownerAgentId) }
        }
      },
    )
  }
}

@Composable
private fun SessionsConnectionStrip(
  connection: GatewayConnectionDisplay,
  onRetry: () -> Unit,
) {
  val modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
  if (connection.statusText.contains("connecting", ignoreCase = true)) {
    ClawStatusStrip(nativeString("Reconnecting"), modifier)
  } else {
    ClawStatusStrip(
      text = nativeString("Offline"),
      modifier = modifier,
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
      actionLabel = nativeString("Retry"),
      onAction = onRetry,
    )
  }
}

@Composable
private fun SessionsNextPage(
  viewModel: MainViewModel,
  isConnected: Boolean,
) {
  val hasMore by viewModel.sessionRosterHasMore.collectAsState()
  val failed by viewModel.sessionRosterLoadFailed.collectAsState()
  val loading by viewModel.sessionRosterLoadingMore.collectAsState()
  val scope = rememberCoroutineScope()
  if (!hasMore || !isConnected) return
  if (failed && !loading) {
    ClawStatusStrip(
      text = nativeString("Couldn’t load more sessions"),
      modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
      status = ClawStatus.Danger,
      actionLabel = nativeString("Try again"),
      onAction = { scope.launch { viewModel.loadMoreChatSessions() } },
    )
  } else {
    LaunchedEffect(loading) { if (!loading) viewModel.loadMoreChatSessions() }
    Box(Modifier.fillMaxWidth().padding(vertical = 14.dp), contentAlignment = Alignment.Center) {
      ClawSpinner(contentDescription = nativeString("Loading more sessions"))
    }
  }
}

@Composable
private fun SessionsTopBar(
  title: String,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onOpenFilters: () -> Unit,
  menu: @Composable () -> Unit,
) {
  val canvas = ClawTheme.colors.canvas
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .drawBehind {
          val height = size.height + 26.dp.toPx()
          drawRect(Brush.verticalGradient(0f to canvas, 0.3f to canvas, 1f to canvas.copy(alpha = 0f), endY = height), size = size.copy(height = height))
        }.padding(horizontal = 12.dp, vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    if (showSidebarButton) {
      FloatingIconButton(R.drawable.ic_symbol_menu, nativeString("Show Sidebar"), onOpenSidebar, Modifier.testTag("sidebar-open-sessions"))
    } else {
      Spacer(Modifier.size(ClawTheme.spacing.touchTarget))
    }
    ClawPageTitle(
      title = title,
      style = ClawTheme.type.display.copy(fontWeight = FontWeight.Bold, letterSpacing = (-0.55).sp, textAlign = TextAlign.Center),
      modifier = Modifier.weight(1f).padding(horizontal = 6.dp),
    )
    Box {
      FloatingIconButton(R.drawable.ic_symbol_filter_list, nativeString("Filter sessions"), onOpenFilters)
      menu()
    }
  }
}

@Composable
private fun SessionFilterMenu(
  expanded: Boolean,
  filter: SessionFilter,
  onDismiss: () -> Unit,
  onFilterChange: (SessionFilter) -> Unit,
  onOpenAutomations: () -> Unit,
) {
  AppDropdownMenu(
    expanded = expanded,
    onDismissRequest = onDismiss,
    modifier = Modifier.width(258.dp),
    containerColor = ClawTheme.colors.surfaceRaised,
  ) {
    SessionFilter.entries.forEach { option ->
      val label = if (option == SessionFilter.Recent) nativeString("Active") else option.title()
      SessionFilterRow(label, selected = option == filter, icon = R.drawable.ic_symbol_check.takeIf { option == filter }) {
        onDismiss()
        onFilterChange(option)
      }
    }
    SessionFilterRow(nativeString("Automations"), selected = false, icon = R.drawable.ic_symbol_arrow_forward) {
      onDismiss()
      onOpenAutomations()
    }
  }
}

@Composable
private fun SessionFilterRow(
  label: String,
  selected: Boolean,
  @DrawableRes icon: Int?,
  onClick: () -> Unit,
) {
  Row(
    modifier =
      Modifier
        .padding(horizontal = 6.dp)
        .fillMaxWidth()
        .heightIn(min = ClawTheme.spacing.touchTarget)
        .clip(RoundedCornerShape(ClawTheme.radii.card))
        .selectable(selected = selected, role = Role.RadioButton, onClick = onClick)
        .padding(horizontal = 12.dp, vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(16.dp),
  ) {
    Text(label, Modifier.weight(1f), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp), color = ClawTheme.colors.text)
    icon?.let { Icon(ImageVector.vectorResource(it), contentDescription = null, modifier = Modifier.size(20.dp), tint = ClawTheme.colors.textMuted) }
  }
}

@Composable
private fun SessionsBottomBar(
  creating: Boolean,
  onOpenSearch: () -> Unit,
  onNewChat: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val canvas = ClawTheme.colors.canvas
  Row(
    modifier =
      modifier
        .fillMaxWidth()
        .background(
          Brush.verticalGradient(
            0f to canvas.copy(alpha = 0f),
            0.2f to canvas.copy(alpha = 0.57f),
            0.4f to canvas.copy(alpha = 0.91f),
            0.53f to canvas,
          ),
        ).padding(start = 16.dp, top = 27.dp, end = 16.dp, bottom = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.SpaceBetween,
  ) {
    FloatingIconButton(R.drawable.ic_symbol_search, nativeString("Search"), onOpenSearch)
    NewChatButton(creating = creating, onClick = onNewChat, floating = true)
  }
}

@Composable
private fun SessionDeleteDialog(
  title: String,
  text: String,
  onDismiss: () -> Unit,
  onConfirm: () -> Unit,
) {
  AppAlertDialog(
    onDismissRequest = onDismiss,
    containerColor = ClawTheme.colors.surfaceRaised,
    title = { Text(title, style = ClawTheme.type.section, color = ClawTheme.colors.text) },
    text = { Text(text, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted) },
    confirmButton = {
      TextButton(onClick = onConfirm) {
        Text(nativeString("Delete"), color = ClawTheme.colors.danger)
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) { Text(nativeString("Cancel")) }
    },
  )
}

@Composable
private fun SessionTextDialog(
  title: String,
  stateKey: String,
  initialValue: String,
  confirmLabel: String,
  allowEmpty: Boolean,
  onDismiss: () -> Unit,
  onConfirm: (String) -> Unit,
) {
  var value by rememberSaveable(stateKey) { mutableStateOf(initialValue) }
  val canConfirm = allowEmpty || value.isNotBlank()
  AppAlertDialog(
    onDismissRequest = onDismiss,
    containerColor = ClawTheme.colors.surfaceRaised,
    title = { Text(title, style = ClawTheme.type.section, color = ClawTheme.colors.text) },
    text = {
      OutlinedTextField(
        value = value,
        onValueChange = { value = it },
        singleLine = true,
        label = { Text(if (allowEmpty) nativeString("Name") else nativeString("Group name")) },
      )
    },
    confirmButton = {
      TextButton(onClick = { onConfirm(value) }, enabled = canConfirm) {
        Text(confirmLabel)
      }
    },
    dismissButton = {
      TextButton(onClick = onDismiss) {
        Text(nativeString("Cancel"))
      }
    },
  )
}

internal enum class SessionFilter {
  Recent,
  Unread,
  Activity,
  Snoozed,
  Archived,
}

internal fun SessionFilter.title(): String =
  when (this) {
    SessionFilter.Recent -> nativeString("Sessions")
    SessionFilter.Unread -> nativeString("Unread")
    SessionFilter.Activity -> nativeString("Activity")
    SessionFilter.Snoozed -> nativeString("Snoozed")
    SessionFilter.Archived -> nativeString("Archived")
  }

internal data class SessionBrowserSearchState(
  val query: String,
  val entries: List<ChatSessionEntry>,
  val loading: Boolean,
  /** No Gateway read has succeeded for this query, so an empty list is not an answer. */
  val unavailable: Boolean = false,
)

@Composable
internal fun rememberSessionBrowserSearchState(
  viewModel: MainViewModel,
  sessions: List<ChatSessionEntry>,
  query: String,
  archived: Boolean,
): SessionBrowserSearchState {
  val normalizedQuery = query.trim()
  if (normalizedQuery.isEmpty() && !archived) return SessionBrowserSearchState(normalizedQuery, sessions, false)
  val gatewayId by viewModel.activeGatewayStableId.collectAsState()
  val ownerAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  val revision by viewModel.sessionBrowserRevision.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  // Each authenticated operator hello has its own epoch, even at the same Gateway URL.
  val requesterConnection by viewModel.gatewayCatalogRevision.collectAsState()
  return key(gatewayId, requesterConnection, ownerAgentId ?: defaultAgentId, connected, normalizedQuery, archived) {
    var searchResults by remember { mutableStateOf<List<ChatSessionEntry>?>(null) }
    var searchLoading by remember(revision) { mutableStateOf(true) }
    LaunchedEffect(revision) {
      try {
        if (normalizedQuery.isNotEmpty() && searchResults == null) delay(250)
        viewModel.fetchChatSessionList(search = normalizedQuery, archived = archived)?.let { searchResults = it }
      } finally {
        searchLoading = false
      }
    }
    SessionBrowserSearchState(normalizedQuery, searchResults.orEmpty(), searchLoading, unavailable = !searchLoading && searchResults == null)
  }
}

private val SessionKeysSaver =
  Saver<Set<String>, ArrayList<String>>(
    save = { keys -> ArrayList(keys.sorted()) },
    restore = { keys -> keys.toSet() },
  )

/** Immutable row identity retained while a destructive or mutating dialog is open. */
internal data class SessionActionTarget(
  val gatewayStableId: String?,
  val key: String,
  val ownerAgentId: String?,
  val label: String?,
  val displayName: String?,
) {
  val stateKey: String = "${gatewayStableId.orEmpty()}:${ownerAgentId.orEmpty()}:$key"

  fun matchesGateway(activeGatewayStableId: String?): Boolean = gatewayStableId == activeGatewayStableId
}

private data class SessionGroupActionTarget(
  val gatewayStableId: String?,
  val name: String,
)

private val SessionGroupActionTargetSaver =
  Saver<SessionGroupActionTarget?, ArrayList<String>>(
    save = { target -> target?.let { arrayListOf(it.gatewayStableId.orEmpty(), it.name) } ?: arrayListOf() },
    restore = { values ->
      if (values.size == 2) SessionGroupActionTarget(values[0].ifEmpty { null }, values[1]) else null
    },
  )

private const val SESSION_ACTION_TARGET_STATE_FIELDS = 9

private val SessionActionTargetSaver =
  Saver<SessionActionTarget?, ArrayList<String>>(
    save = { target -> target?.toSavedState() ?: arrayListOf() },
    restore = ::sessionActionTargetFromSavedState,
  )

internal fun SessionActionTarget.toSavedState(): ArrayList<String> =
  arrayListOf(
    if (gatewayStableId == null) "0" else "1",
    gatewayStableId.orEmpty(),
    key,
    if (ownerAgentId == null) "0" else "1",
    ownerAgentId.orEmpty(),
    if (label == null) "0" else "1",
    label.orEmpty(),
    if (displayName == null) "0" else "1",
    displayName.orEmpty(),
  )

internal fun sessionActionTargetFromSavedState(values: List<String>): SessionActionTarget? {
  if (values.size != SESSION_ACTION_TARGET_STATE_FIELDS || values[2].isEmpty()) return null
  return SessionActionTarget(
    gatewayStableId = values[1].takeIf { values[0] == "1" },
    key = values[2],
    ownerAgentId = values[4].takeIf { values[3] == "1" },
    label = values[6].takeIf { values[5] == "1" },
    displayName = values[8].takeIf { values[7] == "1" },
  )
}

internal fun ChatSessionEntry.toActionTarget(gatewayStableId: String?): SessionActionTarget =
  SessionActionTarget(
    gatewayStableId = gatewayStableId,
    key = key,
    ownerAgentId = ownerAgentId,
    label = label,
    displayName = displayName,
  )

private fun emptySessionTitle(filter: SessionFilter): String =
  when (filter) {
    SessionFilter.Recent -> nativeString("No sessions yet")
    SessionFilter.Unread, SessionFilter.Activity -> nativeString("You’re all caught up")
    SessionFilter.Snoozed -> nativeString("No snoozed sessions")
    SessionFilter.Archived -> nativeString("No archived sessions")
  }
