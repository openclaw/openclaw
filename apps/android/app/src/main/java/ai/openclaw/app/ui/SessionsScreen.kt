package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.chat.SessionSnooze
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material.icons.outlined.AccessTime
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.MicNone
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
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
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@Composable
internal fun SessionsScreen(
  viewModel: MainViewModel,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onOpenChat: () -> Unit,
) {
  val sessions by viewModel.chatSessions.collectAsState()
  val chatSessionKey by viewModel.chatSessionKey.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val coroutineScope = rememberCoroutineScope()
  val searchFocusRequester = remember { FocusRequester() }
  val keyboardController = LocalSoftwareKeyboardController.current
  var filter by rememberSaveable { mutableStateOf(SessionFilter.Recent) }
  var compactLayout by rememberSaveable { mutableStateOf(false) }
  val layoutDescription = if (compactLayout) nativeString("Layout: Compact") else nativeString("Layout: Detailed")
  var recentFirst by rememberSaveable { mutableStateOf(true) }
  var sessionStatusNowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
  var collapsedSessionKeys by
    rememberSaveable(activeGatewayStableId, stateSaver = CollapsedSessionKeysSaver) {
      mutableStateOf<Set<String>>(emptySet())
    }
  var sortMenuExpanded by remember { mutableStateOf(false) }
  var renameSessionTarget by
    rememberSaveable(stateSaver = SessionActionTargetSaver) { mutableStateOf<SessionActionTarget?>(null) }
  var groupSessionTarget by
    rememberSaveable(stateSaver = SessionActionTargetSaver) { mutableStateOf<SessionActionTarget?>(null) }
  var deleteSessionTarget by
    rememberSaveable(stateSaver = SessionActionTargetSaver) { mutableStateOf<SessionActionTarget?>(null) }
  var searchText by rememberSaveable { mutableStateOf("") }
  var renameGroupTarget by key("rename-group-owner") {
    rememberSaveable(stateSaver = SessionGroupActionTargetSaver) { mutableStateOf<SessionGroupActionTarget?>(null) }
  }
  var deleteGroupTarget by key("delete-group-owner") {
    rememberSaveable(stateSaver = SessionGroupActionTargetSaver) { mutableStateOf<SessionGroupActionTarget?>(null) }
  }
  var newGroupDialogVisible by rememberSaveable { mutableStateOf(false) }
  val searchState =
    rememberSessionBrowserSearchState(
      viewModel = viewModel,
      sessions = sessions,
      query = searchText,
      archived = filter == SessionFilter.Archived,
    )
  val pinAccess by viewModel.personalSessionPinAccess.collectAsState()
  val personalPins = pinAccess != PersonalSessionPinAccess.Unsupported
  val visibleSessions =
    resolveSessionBrowserEntries(
      entries = searchState.entries,
      currentSessionKey = chatSessionKey,
      filter = filter,
      recentFirst = recentFirst,
      nowMs = sessionStatusNowMs,
      personalPins = personalPins,
      searchQuery = searchState.query,
    )
  val windowWake by viewModel.sessionWindowWake.collectAsState()
  val nextWake = SessionSnooze.nextWake(searchState.entries, sessionStatusNowMs, windowWake)
  val nextAttentionExpiry = listOfNotNull(nextSessionStatusExpiry(searchState.entries, sessionStatusNowMs), nextWake?.localMs).minOrNull()
  val storedGroups by viewModel.sessionCustomGroups.collectAsState()
  val sections =
    buildSessionTreeSections(
      entries = visibleSessions,
      knownGroups = storedGroups,
      collapsedSessionKeys = collapsedSessionKeys,
      currentSessionKey = chatSessionKey,
      nowMs = sessionStatusNowMs,
    )
  // Stored group names stay offered as move targets even while they have no members.
  val categories =
    ((sessions + searchState.entries).mapNotNull { it.category?.trim()?.takeIf(String::isNotEmpty) } + storedGroups)
      .distinctBy { it.lowercase() }
      .sortedWith(String.CASE_INSENSITIVE_ORDER)

  LaunchedEffect(activeGatewayStableId) {
    renameSessionTarget = renameSessionTarget?.takeIf { it.matchesGateway(activeGatewayStableId) }
    groupSessionTarget = groupSessionTarget?.takeIf { it.matchesGateway(activeGatewayStableId) }
    deleteSessionTarget = deleteSessionTarget?.takeIf { it.matchesGateway(activeGatewayStableId) }
    renameGroupTarget = renameGroupTarget?.takeIf { it.gatewayStableId == activeGatewayStableId }
    deleteGroupTarget = deleteGroupTarget?.takeIf { it.gatewayStableId == activeGatewayStableId }
  }

  LaunchedEffect(isConnected, activeGatewayStableId) {
    if (isConnected) {
      // Keep the paged roster active for the Drawer. Archived is a separate scoped list below.
      viewModel.refreshChatSessions(limit = 200)
    }
  }

  val lifecycle = LocalLifecycleOwner.current.lifecycle
  LaunchedEffect(nextAttentionExpiry, nextWake, personalPins, activeGatewayStableId, filter, lifecycle) {
    val expiry = nextAttentionExpiry ?: return@LaunchedEffect
    lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
      sessionStatusNowMs = awaitSessionStatusExpiry(expiry)
      if (personalPins && nextWake != null && nextWake.localMs <= sessionStatusNowMs) viewModel.refreshChatSessionsAfterWake(nextWake)
    }
  }

  ClawScaffold(
    contentPadding =
      PaddingValues(
        start = ClawTheme.spacing.sm,
        top = ClawTheme.spacing.xxs,
        end = ClawTheme.spacing.sm,
        bottom = ClawTheme.spacing.xxxs,
      ),
    contentWindowInsets = WindowInsets.safeDrawing,
  ) {
    LazyColumn(
      modifier = Modifier.fillMaxSize(),
      verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
      contentPadding = PaddingValues(bottom = ClawTheme.spacing.xxxs),
    ) {
      item {
        Row(
          modifier = Modifier.fillMaxWidth(),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
        ) {
          if (showSidebarButton) {
            ClawPlainIconButton(
              icon = Icons.Default.Menu,
              contentDescription = nativeString("Show Sidebar"),
              onClick = onOpenSidebar,
              modifier = Modifier.testTag("sidebar-open-sessions"),
            )
          }
          Text(text = nativeString("Threads"), style = ClawTheme.type.display, color = ClawTheme.colors.text, modifier = Modifier.weight(1f))
          ClawPlainIconButton(
            icon = Icons.Default.Search,
            contentDescription = nativeString("Focus thread search"),
            onClick = {
              searchFocusRequester.requestFocus()
              keyboardController?.show()
            },
          )
        }
      }

      item {
        FlowRow(
          horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxxs),
          verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxxs),
        ) {
          FilterPill(text = nativeString("Recent"), icon = Icons.Outlined.AccessTime, active = filter == SessionFilter.Recent, onClick = { filter = SessionFilter.Recent })
          FilterPill(text = nativeString("Current"), icon = Icons.Outlined.MicNone, active = filter == SessionFilter.Current, showDot = sessions.any { it.key == chatSessionKey }, onClick = { filter = SessionFilter.Current })
          FilterPill(text = nativeString("Snoozed"), icon = Icons.Outlined.AccessTime, active = filter == SessionFilter.Snoozed, onClick = { filter = SessionFilter.Snoozed })
          FilterPill(text = nativeString("Archived"), icon = Icons.Outlined.Archive, active = filter == SessionFilter.Archived, onClick = { filter = SessionFilter.Archived })
          FilterPill(text = nativeString("Automations"), icon = Icons.Outlined.Schedule, active = filter == SessionFilter.Automations, onClick = { filter = SessionFilter.Automations })
        }
      }

      item {
        OutlinedTextField(
          value = searchText,
          onValueChange = { searchText = it },
          modifier = Modifier.fillMaxWidth().focusRequester(searchFocusRequester),
          placeholder = { Text(text = nativeString("Search threads"), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted) },
          singleLine = true,
          trailingIcon = {
            if (searchText.isNotEmpty()) {
              IconButton(onClick = { searchText = "" }) {
                Icon(imageVector = Icons.Default.Close, contentDescription = nativeString("Clear thread search"))
              }
            }
          },
        )
      }

      item {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.Top) {
          Surface(
            modifier = Modifier.widthIn(min = 140.dp, max = 180.dp).heightIn(min = 36.dp),
            shape = RoundedCornerShape(ClawTheme.radii.row),
            color = Color.Transparent,
            contentColor = ClawTheme.colors.textMuted,
            border = BorderStroke(1.dp, ClawTheme.colors.border),
          ) {
            Column {
              Surface(
                onClick = { sortMenuExpanded = !sortMenuExpanded },
                color = Color.Transparent,
                contentColor = ClawTheme.colors.textMuted,
              ) {
                Row(
                  modifier = Modifier.padding(horizontal = 9.dp, vertical = 6.dp),
                  verticalAlignment = Alignment.CenterVertically,
                  horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxxs),
                ) {
                  val sortOrder =
                    if (recentFirst) {
                      nativeString("Newest first")
                    } else {
                      nativeString("Oldest first")
                    }
                  Text(
                    text = nativeString("Sort: \$sortOrder", sortOrder),
                    style = ClawTheme.type.body,
                    color = ClawTheme.colors.textMuted,
                  )
                  Icon(
                    imageVector = if (sortMenuExpanded) Icons.Default.KeyboardArrowUp else Icons.Default.KeyboardArrowDown,
                    contentDescription = null,
                    modifier = Modifier.size(13.dp),
                    tint = ClawTheme.colors.textMuted,
                  )
                }
              }
              if (sortMenuExpanded) {
                HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
                listOf(true to nativeString("Newest first"), false to nativeString("Oldest first")).forEach { (value, label) ->
                  Surface(
                    onClick = {
                      recentFirst = value
                      sortMenuExpanded = false
                    },
                    modifier = Modifier.fillMaxWidth(),
                    color = Color.Transparent,
                    contentColor = if (recentFirst == value) ClawTheme.colors.text else ClawTheme.colors.textMuted,
                  ) {
                    Text(
                      text = label,
                      modifier = Modifier.padding(horizontal = 9.dp, vertical = 8.dp),
                      style = ClawTheme.type.body,
                      color = if (recentFirst == value) ClawTheme.colors.text else ClawTheme.colors.textMuted,
                    )
                  }
                }
              }
            }
          }
          Surface(
            onClick = { compactLayout = !compactLayout },
            modifier = Modifier.size(ClawTheme.spacing.touchTarget).semantics { stateDescription = layoutDescription },
            shape = RoundedCornerShape(7.dp),
            color = Color.Transparent,
            contentColor = ClawTheme.colors.text,
            border = BorderStroke(1.dp, ClawTheme.colors.borderStrong),
          ) {
            Box(contentAlignment = Alignment.Center) {
              Icon(imageVector = Icons.Default.Storage, contentDescription = nativeString("Toggle thread layout"), modifier = Modifier.size(14.dp))
            }
          }
        }
      }

      item {
        Text(text = layoutDescription, style = ClawTheme.type.caption, color = ClawTheme.colors.textSubtle)
      }

      if (visibleSessions.isEmpty()) {
        item {
          Box(
            modifier = Modifier.fillParentMaxHeight(0.56f).fillMaxWidth(),
            contentAlignment = Alignment.Center,
          ) {
            when (sessionEmptyMode(searchState.query, searchState.loading, searchState.unavailable)) {
              SessionEmptyMode.Loading -> {
                ClawLoadingState(title = nativeString("Loading threads…"))
              }

              SessionEmptyMode.SearchLoading -> {
                ClawLoadingState(title = nativeString("Searching threads"))
              }

              SessionEmptyMode.Unavailable -> {
                ClawEmptyState(
                  title = nativeString("Threads unavailable"),
                  body = nativeString("Check the Gateway connection and try again."),
                  // A window refresh advances the browser revision, which reruns this query.
                  action = { ClawPrimaryButton(text = nativeString("Retry"), onClick = viewModel::refreshCurrentChatSessionWindow) },
                )
              }

              SessionEmptyMode.SearchNoMatches -> {
                ClawEmptyState(
                  title = nativeString("No matching threads"),
                  body = nativeString("Try a different search or clear the current query."),
                  action = { ClawPrimaryButton(text = nativeString("Clear Search"), onClick = { searchText = "" }) },
                )
              }

              SessionEmptyMode.Filter -> {
                ClawEmptyState(
                  title = emptySessionTitle(filter),
                  body = emptySessionBody(filter),
                  action = { ClawPrimaryButton(text = nativeString("Start Chat"), onClick = onOpenChat) },
                )
              }
            }
          }
        }
      } else {
        sections.forEachIndexed { index, section ->
          section.title?.let { title ->
            item(key = "section:$index:$title") {
              if (section.isCategory) {
                SessionGroupHeader(
                  title = title,
                  onRename = { renameGroupTarget = SessionGroupActionTarget(activeGatewayStableId, title) },
                  onNewGroup = { newGroupDialogVisible = true },
                  onDelete = { deleteGroupTarget = SessionGroupActionTarget(activeGatewayStableId, title) },
                )
              } else {
                Text(
                  text = title,
                  style = ClawTheme.type.label,
                  color = ClawTheme.colors.textMuted,
                  modifier = Modifier.padding(top = 6.dp),
                )
              }
            }
          }
          items(section.entries, key = { it.session.key }) { treeEntry ->
            val session = treeEntry.session
            SessionRow(
              entry = treeEntry,
              currentSessionKey = chatSessionKey,
              filter = filter,
              nowMs = sessionStatusNowMs,
              compact = compactLayout,
              pinAccess = if (isConnected) pinAccess else PersonalSessionPinAccess.ReadOnly,
              categories = categories,
              expanded = session.key !in collapsedSessionKeys,
              onToggleExpanded = {
                collapsedSessionKeys =
                  if (session.key in collapsedSessionKeys) {
                    collapsedSessionKeys - session.key
                  } else {
                    collapsedSessionKeys + session.key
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
      }
    }
  }

  renameSessionTarget?.let { session ->
    SessionTextDialog(
      title = nativeString("Rename thread"),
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
          viewModel.patchChatSession(session.groupPatch(value.trim()))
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
      text = nativeString("Threads in \"\$group\" are kept and move back to Ungrouped.", group),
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
private fun FilterPill(
  text: String,
  icon: ImageVector,
  active: Boolean,
  showDot: Boolean = false,
  onClick: () -> Unit,
) {
  Surface(
    onClick = onClick,
    modifier = Modifier.semantics { selected = active },
    shape = RoundedCornerShape(7.dp),
    color = if (active) ClawTheme.colors.surfaceRaised else Color.Transparent,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, if (active) ClawTheme.colors.borderStrong else ClawTheme.colors.border),
  ) {
    Row(
      modifier = Modifier.padding(horizontal = 6.dp, vertical = 3.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
      Icon(imageVector = icon, contentDescription = null, modifier = Modifier.size(12.dp), tint = ClawTheme.colors.text)
      Text(text = text, style = ClawTheme.type.label, color = ClawTheme.colors.text, maxLines = 1)
      if (showDot) {
        Box(modifier = Modifier.size(4.dp).clip(CircleShape).background(ClawTheme.colors.success))
      }
    }
  }
}

/** The Gateway's limit for thread and group names, which it also applies after trimming. */
private const val SESSION_NAME_MAX_LENGTH = 512

internal fun sessionNameTooLong(name: String): Boolean = name.trim().length > SESSION_NAME_MAX_LENGTH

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
  val tooLong = sessionNameTooLong(value)
  val canConfirm = (allowEmpty || value.isNotBlank()) && !tooLong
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
        isError = tooLong,
        supportingText = if (tooLong) ({ Text(nativeString("Use 512 characters or fewer.")) }) else null,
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
  Current,
  Snoozed,
  Archived,
  Automations,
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

private val CollapsedSessionKeysSaver =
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
  val placedParentKey: String? = null,
  val placedSessionId: String? = null,
  val placedCategory: String? = null,
  val placedHiddenAt: Long? = null,
) {
  val stateKey: String = "${gatewayStableId.orEmpty()}:${ownerAgentId.orEmpty()}:$key"

  fun matchesGateway(activeGatewayStableId: String?): Boolean = gatewayStableId == activeGatewayStableId

  /** Asks only for the group so the Gateway can keep the saved parent; the controller promotes the chat if it must. */
  fun groupPatch(category: String?) =
    ChatSessionPatch(
      key = key,
      ownerAgentId = ownerAgentId,
      category = category,
      clearCategory = category == null,
      expectedSessionId = placedSessionId,
      expectedSidebarParentKey = placedParentKey,
      expectedSidebarParentHiddenAt = placedHiddenAt,
      expectedCategory = placedCategory,
    )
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
  ).apply {
    if (placedParentKey != null || placedSessionId != null) {
      addAll(listOf(placedParentKey.orEmpty(), placedSessionId.orEmpty(), placedCategory.orEmpty(), placedHiddenAt?.toString().orEmpty()))
    }
  }

internal fun sessionActionTargetFromSavedState(values: List<String>): SessionActionTarget? {
  if (values.size < SESSION_ACTION_TARGET_STATE_FIELDS || values[2].isEmpty()) return null
  return SessionActionTarget(
    gatewayStableId = values[1].takeIf { values[0] == "1" },
    key = values[2],
    ownerAgentId = values[4].takeIf { values[3] == "1" },
    label = values[6].takeIf { values[5] == "1" },
    displayName = values[8].takeIf { values[7] == "1" },
    placedParentKey = values.getOrNull(SESSION_ACTION_TARGET_STATE_FIELDS)?.ifEmpty { null },
    placedSessionId = values.getOrNull(SESSION_ACTION_TARGET_STATE_FIELDS + 1)?.ifEmpty { null },
    placedCategory = values.getOrNull(SESSION_ACTION_TARGET_STATE_FIELDS + 2)?.ifEmpty { null },
    placedHiddenAt = values.getOrNull(SESSION_ACTION_TARGET_STATE_FIELDS + 3)?.toLongOrNull(),
  )
}

internal fun ChatSessionEntry.toActionTarget(gatewayStableId: String?): SessionActionTarget {
  val placed = sidebarParentKey != null || sidebarParentHidden == true
  val group = category?.takeIf { placed && it.isNotBlank() }
  return SessionActionTarget(
    gatewayStableId = gatewayStableId,
    key = key,
    ownerAgentId = ownerAgentId,
    label = label,
    displayName = displayName,
    placedParentKey = sidebarParentKey,
    placedSessionId = sessionId.takeIf { placed },
    placedCategory = group,
    // Changes with every message, so only the move out of the hidden thread depends on it, as in the web.
    placedHiddenAt = updatedAtMs.takeIf { sidebarParentHidden == true && group == null },
  )
}

internal enum class SessionEmptyMode {
  Filter,
  Loading,
  SearchLoading,
  Unavailable,
  SearchNoMatches,
}

internal fun sessionEmptyMode(
  query: String,
  loading: Boolean,
  unavailable: Boolean = false,
): SessionEmptyMode =
  when {
    loading -> if (query.isBlank()) SessionEmptyMode.Loading else SessionEmptyMode.SearchLoading
    unavailable -> SessionEmptyMode.Unavailable
    query.isBlank() -> SessionEmptyMode.Filter
    else -> SessionEmptyMode.SearchNoMatches
  }

private fun emptySessionTitle(filter: SessionFilter): String =
  when (filter) {
    SessionFilter.Recent -> nativeString("No threads yet")
    SessionFilter.Current -> nativeString("No current thread")
    SessionFilter.Snoozed -> nativeString("No snoozed threads")
    SessionFilter.Archived -> nativeString("No archived threads")
    SessionFilter.Automations -> nativeString("No automation threads")
  }

private fun emptySessionBody(filter: SessionFilter): String =
  when (filter) {
    SessionFilter.Recent -> nativeString("Start a new conversation and it will show up here.")
    SessionFilter.Current -> nativeString("Open Chat to start or resume the current thread.")
    SessionFilter.Snoozed -> nativeString("Snoozed threads will show up here.")
    SessionFilter.Archived -> nativeString("Archived threads will show up here.")
    SessionFilter.Automations -> nativeString("Automation and system conversations will show up here.")
  }
