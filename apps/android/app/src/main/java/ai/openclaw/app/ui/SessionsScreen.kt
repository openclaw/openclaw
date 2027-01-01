package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.chat.SessionBrowserPage
import ai.openclaw.app.chat.SessionSnooze
import ai.openclaw.app.chat.isSessionRunActive
import ai.openclaw.app.chat.mergeSessionRosterPages
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.sessionColor
import ai.openclaw.app.ui.design.sessionColorNames
import ai.openclaw.app.ui.design.sessionColorStripe
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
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
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.StarBorder
import androidx.compose.material.icons.filled.Storage
import androidx.compose.material.icons.outlined.AccessTime
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.MicNone
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.DropdownMenuItem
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
import androidx.compose.runtime.mutableIntStateOf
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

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
  val emptyMode =
    sessionEmptyMode(
      query = searchState.query,
      loading = searchState.loading,
      unavailable = searchState.unavailable,
      incomplete = searchState.continuation?.partial == true,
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
        if (searchState.continuation?.partial == true) {
          Text(text = nativeString("Sorting loaded threads only"), style = ClawTheme.type.caption, color = ClawTheme.colors.textSubtle)
        }
      }

      if (visibleSessions.isEmpty() && emptyMode != SessionEmptyMode.Incomplete) {
        item {
          Box(
            modifier = Modifier.fillParentMaxHeight(0.56f).fillMaxWidth(),
            contentAlignment = Alignment.Center,
          ) {
            when (emptyMode) {
              SessionEmptyMode.Incomplete -> {}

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
      } else if (visibleSessions.isNotEmpty()) {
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

      searchState.continuation?.let { continuation ->
        item(key = "session-continuation") { SessionContinuationFooter(continuation) }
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

@Composable
private fun SessionRow(
  entry: SessionTreeEntry,
  currentSessionKey: String,
  filter: SessionFilter,
  nowMs: Long,
  compact: Boolean,
  pinAccess: PersonalSessionPinAccess,
  categories: List<String>,
  expanded: Boolean,
  onToggleExpanded: () -> Unit,
  viewModel: MainViewModel,
  coroutineScope: CoroutineScope,
  onOpenChat: () -> Unit,
  onRename: () -> Unit,
  onNewGroup: () -> Unit,
  onDelete: () -> Unit,
) {
  val session = entry.session
  val active = session.key == currentSessionKey
  val hasChildren = entry.hasChildren
  val collapsedDescendantState = entry.descendantState.takeIf { !expanded && (hasChildren || it.hasActionableState) }
  val showWakeTime = filter == SessionFilter.Snoozed
  val subtitle =
    collapsedDescendantState?.presentationLabel()
      ?: sessionListSubtitle(
        session,
        fallback = if (active) nativeString("Current thread") else nativeString("OpenClaw thread"),
        nowMs = nowMs,
      )
  val metadata =
    if (showWakeTime && session.isSnoozed(nowMs)) {
      nativeString("Wakes \$wakeLabel", SessionSnooze.wakeLabel(requireNotNull(session.localSnoozeWakeMs), nowMs))
    } else {
      (session.lastActivityAt ?: session.updatedAtMs)?.let { relativeSessionTime(it, nowMs) } ?: nativeString("now")
    }
  var menuExpanded by remember { mutableStateOf(false) }
  var submenu by remember { mutableStateOf<SessionRowSubmenu?>(null) }
  val selectedColor = session.color.takeIf { it in sessionColorNames }
  val canChangeArchived = !session.sessionId.isNullOrBlank()
  val snoozePresets = remember(menuExpanded, submenu) { SessionSnooze.presets(System.currentTimeMillis()) }

  fun dismissMenu() {
    menuExpanded = false
    submenu = null
  }

  fun setSnooze(wakeAtMs: Long?) {
    coroutineScope.launch {
      viewModel.patchChatSession(
        ChatSessionPatch(
          key = session.key,
          ownerAgentId = session.ownerAgentId,
          snoozedUntil = wakeAtMs,
          clearSnooze = wakeAtMs == null,
          expectedSessionId = session.sessionId,
        ),
      )
    }
  }

  fun setArchived(archived: Boolean) {
    coroutineScope.launch {
      viewModel.patchChatSession(
        ChatSessionPatch(
          key = session.key,
          ownerAgentId = session.ownerAgentId,
          expectedSessionId = session.sessionId,
          archived = archived,
        ),
      )
    }
  }

  Surface(color = Color.Transparent, contentColor = ClawTheme.colors.text) {
    Box {
      Column {
        Row(
          modifier =
            Modifier
              .fillMaxWidth()
              .semantics {
                if (session.unread == true) stateDescription = nativeString("Unread")
              }.combinedClickable(
                onClick = {
                  viewModel.switchChatSession(session.key, session.ownerAgentId)
                  onOpenChat()
                },
                onLongClick = {
                  submenu = null
                  menuExpanded = true
                },
              ).heightIn(min = 58.dp)
              .padding(start = (entry.depth.coerceAtMost(3) * 18).dp)
              .sessionColorStripe(ClawTheme.colors.sessionColor(session.color))
              .padding(vertical = 5.dp),
          verticalAlignment = Alignment.CenterVertically,
          horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
        ) {
          Box(modifier = Modifier.size(ClawTheme.spacing.touchTarget), contentAlignment = Alignment.Center) {
            if (hasChildren) {
              IconButton(onClick = onToggleExpanded) {
                Icon(
                  imageVector =
                    if (expanded) {
                      Icons.Default.KeyboardArrowDown
                    } else {
                      Icons.AutoMirrored.Filled.KeyboardArrowRight
                    },
                  contentDescription =
                    if (expanded) {
                      nativeString("Collapse child sessions")
                    } else {
                      nativeString("Expand child sessions")
                    },
                  modifier = Modifier.size(18.dp),
                  tint = ClawTheme.colors.textMuted,
                )
              }
            }
          }

          Surface(
            modifier = Modifier.size(32.dp),
            shape = RoundedCornerShape(ClawTheme.radii.control),
            color = Color.Transparent,
            border = BorderStroke(1.dp, ClawTheme.colors.borderStrong),
          ) {
            Box(contentAlignment = Alignment.Center) {
              Icon(
                imageVector = if (active) Icons.Default.StarBorder else Icons.Outlined.ChatBubbleOutline,
                contentDescription = null,
                modifier = Modifier.size(16.dp),
                tint = ClawTheme.colors.text,
              )
            }
          }

          Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxxs)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
              Text(
                text = sessionPresentationTitle(session) { nativeString("Main thread") },
                style = ClawTheme.type.body,
                color = ClawTheme.colors.text,
                modifier = Modifier.weight(1f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
              )
              if (active || session.unread == true || session.pinned == true) {
                Row(
                  modifier = Modifier.size(width = 40.dp, height = 16.dp),
                  verticalAlignment = Alignment.CenterVertically,
                  horizontalArrangement = Arrangement.spacedBy(4.dp, Alignment.End),
                ) {
                  if (active) {
                    Box(modifier = Modifier.size(4.dp).clip(CircleShape).background(ClawTheme.colors.success))
                  }
                  if (session.unread == true) {
                    Box(modifier = Modifier.size(6.dp).clip(CircleShape).background(ClawTheme.colors.primary))
                  }
                  if (session.pinned == true) {
                    Icon(imageVector = Icons.Default.PushPin, contentDescription = nativeString("Pinned"), modifier = Modifier.size(13.dp), tint = ClawTheme.colors.textMuted)
                  }
                }
              }
              SessionDescendantSignals(collapsedDescendantState, visible = compact)
            }
            if (showWakeTime) {
              Text(text = metadata, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 2)
            }
            if (!compact) {
              Text(text = subtitle, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 1)
              Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                SessionMiniTag(text = nativeString("Workspace"))
                SessionMiniTag(text = if (active) nativeString("Current") else nativeString("OpenClaw"))
              }
            }
          }

          Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxxs)) {
            Icon(imageVector = Icons.Outlined.ChatBubbleOutline, contentDescription = null, modifier = Modifier.size(13.dp), tint = ClawTheme.colors.textMuted)
            if (!showWakeTime) {
              Text(text = metadata, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted, maxLines = 1)
            }
          }
        }
        HorizontalDivider(color = ClawTheme.colors.border, thickness = 1.dp)
      }
      AppDropdownMenu(
        expanded = menuExpanded,
        onDismissRequest = ::dismissMenu,
      ) {
        if (submenu == null) {
          SessionMenuItem(nativeString("Color")) { submenu = SessionRowSubmenu.Color }
        }
        if (submenu == SessionRowSubmenu.Color) {
          SessionMenuItem(nativeString("← Back")) { submenu = null }
          (listOf(null) + sessionColorNames).forEach { name ->
            DropdownMenuItem(
              text = { Text(sessionColorLabel(name), style = ClawTheme.type.body) },
              leadingIcon = {
                ClawTheme.colors.sessionColor(name)?.let { color ->
                  Box(modifier = Modifier.size(16.dp).background(color, CircleShape))
                }
              },
              trailingIcon = {
                if (selectedColor == name) Icon(Icons.Default.Check, contentDescription = nativeString("Selected"))
              },
              onClick = {
                dismissMenu()
                coroutineScope.launch {
                  viewModel.patchChatSession(
                    ChatSessionPatch(
                      key = session.key,
                      ownerAgentId = session.ownerAgentId,
                      color = name,
                      clearColor = name == null,
                    ),
                  )
                }
              },
            )
          }
        } else if (submenu == SessionRowSubmenu.Snooze) {
          SessionMenuItem(nativeString("← Back")) { submenu = null }
          snoozePresets.forEach { preset ->
            val time = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).format(Instant.ofEpochMilli(preset.wakeAtMs).atZone(ZoneId.systemDefault()))
            SessionMenuItem(nativeString("\$title · \$time", preset.title, time)) {
              dismissMenu()
              setSnooze(preset.wakeAtMs)
            }
          }
        } else if (session.archived == true) {
          if (canChangeArchived) {
            SessionMenuItem(nativeString("Unarchive")) {
              menuExpanded = false
              setArchived(false)
            }
          }
          SessionMenuItem(nativeString("Delete…")) {
            menuExpanded = false
            onDelete()
          }
        } else if (submenu == SessionRowSubmenu.Group) {
          SessionMenuItem(nativeString("← Back")) { submenu = null }
          categories.forEach { category ->
            SessionMenuItem(category) {
              dismissMenu()
              coroutineScope.launch {
                viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, category = category))
              }
            }
          }
          SessionMenuItem(nativeString("New group…")) {
            dismissMenu()
            onNewGroup()
          }
          if (!session.category.isNullOrBlank()) {
            SessionMenuItem(nativeString("Remove from group")) {
              dismissMenu()
              coroutineScope.launch {
                viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, clearCategory = true))
              }
            }
          }
        } else {
          val nextPinned = pinAccess.nextSessionPin(session, nowMs)
          val pinLabel =
            when {
              pinAccess == PersonalSessionPinAccess.Unsupported -> nativeString("Update the Gateway to change personal session pins.")
              !pinAccess.canEdit(session.sharingRole) -> nativeString("Personal pins are read-only here.")
              nextPinned == false -> nativeString("Unpin")
              else -> nativeString("Pin")
            }
          SessionMenuItem(pinLabel, enabled = nextPinned != null) {
            if (nextPinned == null) return@SessionMenuItem
            menuExpanded = false
            coroutineScope.launch {
              viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, pinned = nextPinned))
            }
          }
          if (canSnoozeSession(session)) {
            if (session.isSnoozed(nowMs)) {
              SessionMenuItem(nativeString("Wake session · \$wakeLabel", SessionSnooze.wakeLabel(requireNotNull(session.localSnoozeWakeMs), nowMs))) {
                menuExpanded = false
                setSnooze(null)
              }
            } else {
              SessionMenuItem(nativeString("Snooze")) { submenu = SessionRowSubmenu.Snooze }
            }
          }
          SessionMenuItem(if (session.unread == true) nativeString("Mark as read") else nativeString("Mark as unread")) {
            menuExpanded = false
            coroutineScope.launch {
              viewModel.patchChatSession(ChatSessionPatch(key = session.key, ownerAgentId = session.ownerAgentId, unread = session.unread != true))
            }
          }
          SessionMenuItem(nativeString("Rename…")) {
            menuExpanded = false
            onRename()
          }
          if (session.modelSelectionLocked != true) {
            SessionMenuItem(
              nativeString(
                if (session.hasActiveRun == true) "Fork from last completed message" else "Fork",
              ),
            ) {
              menuExpanded = false
              coroutineScope.launch {
                val newKey =
                  viewModel.forkChatSession(
                    session.key,
                    session.ownerAgentId,
                    fromLastCompleted = session.hasActiveRun == true,
                  )
                if (newKey != null) {
                  viewModel.switchChatSession(newKey, session.ownerAgentId)
                  onOpenChat()
                }
              }
            }
          }
          SessionMenuItem(nativeString("Move to group")) { submenu = SessionRowSubmenu.Group }
          if (canChangeArchived) {
            SessionMenuItem(nativeString("Archive")) {
              menuExpanded = false
              setArchived(true)
            }
          }
          // Delete is archive-gated: the bounded operator session lacks
          // operator.admin, and the gateway only grants write-scope deletes
          // for archived sessions. Archived rows keep the Delete item.
        }
      }
    }
  }
}

private enum class SessionRowSubmenu { Color, Group, Snooze }

private fun sessionColorLabel(name: String?): String =
  when (name) {
    "red" -> nativeString("Red")
    "blue" -> nativeString("Blue")
    "green" -> nativeString("Green")
    "yellow" -> nativeString("Yellow")
    "purple" -> nativeString("Purple")
    "orange" -> nativeString("Orange")
    "pink" -> nativeString("Pink")
    "cyan" -> nativeString("Cyan")
    else -> nativeString("Default")
  }

@Composable
private fun SessionGroupHeader(
  title: String,
  onRename: () -> Unit,
  onNewGroup: () -> Unit,
  onDelete: () -> Unit,
) {
  var menuExpanded by remember { mutableStateOf(false) }
  Box(modifier = Modifier.padding(top = 6.dp)) {
    Text(
      text = title,
      style = ClawTheme.type.label,
      color = ClawTheme.colors.textMuted,
      modifier =
        Modifier.combinedClickable(
          onClick = {},
          onLongClick = { menuExpanded = true },
        ),
    )
    AppDropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
      listOf(
        nativeString("Rename group…") to onRename,
        nativeString("New group…") to onNewGroup,
        nativeString("Delete group…") to onDelete,
      ).forEach { (label, action) ->
        SessionMenuItem(label) {
          menuExpanded = false
          action()
        }
      }
    }
  }
}

@Composable
private fun SessionMenuItem(
  text: String,
  enabled: Boolean = true,
  onClick: () -> Unit,
) {
  DropdownMenuItem(
    text = { Text(text, style = ClawTheme.type.body) },
    enabled = enabled,
    onClick = onClick,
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

@Composable
private fun SessionMiniTag(text: String) {
  Surface(
    shape = RoundedCornerShape(5.dp),
    color = Color.Transparent,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
    contentColor = ClawTheme.colors.textMuted,
  ) {
    Text(text = text, modifier = Modifier.padding(horizontal = 4.dp, vertical = 0.5.dp), style = ClawTheme.type.caption, maxLines = 1)
  }
}

internal enum class SessionFilter {
  Recent,
  Current,
  Snoozed,
  Archived,
  Automations,
}

@Composable
private fun SessionContinuationFooter(continuation: SessionBrowserContinuation) {
  Column(
    modifier = Modifier.fillMaxWidth(),
    horizontalAlignment = Alignment.CenterHorizontally,
    verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
  ) {
    val error =
      when (continuation.status) {
        SessionContinuationStatus.Ready, SessionContinuationStatus.Loading -> null
        SessionContinuationStatus.LoadFailed -> nativeString("Could not load more sessions. Try again.")
        SessionContinuationStatus.RefreshFailed -> nativeString("Check the Gateway connection and try again.")
        SessionContinuationStatus.Incomplete -> nativeString("The Gateway returned an incomplete list. Try again.")
      }
    error?.let { Text(text = it, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted) }
    ClawSecondaryButton(
      text =
        when (continuation.status) {
          SessionContinuationStatus.Ready -> nativeString("Load more sessions")
          SessionContinuationStatus.Loading -> nativeString("Loading")
          SessionContinuationStatus.LoadFailed, SessionContinuationStatus.RefreshFailed, SessionContinuationStatus.Incomplete -> nativeString("Retry")
        },
      onClick = continuation.onLoad,
      enabled = continuation.status != SessionContinuationStatus.Loading,
    )
  }
}

internal enum class SessionContinuationStatus {
  Ready,
  Loading,
  LoadFailed,
  RefreshFailed,
  Incomplete,
}

private enum class SessionBrowserFailure {
  Unreachable,
  Incomplete,
}

internal data class SessionBrowserContinuation(
  val status: SessionContinuationStatus,
  val partial: Boolean,
  val onLoad: () -> Unit,
)

private class SessionBrowserRequest(
  val offset: Int?,
  val userStarted: Boolean,
)

internal data class SessionBrowserSearchState(
  val query: String,
  val entries: List<ChatSessionEntry>,
  val loading: Boolean,
  /** The latest Gateway read failed with no rows to retain, so an empty list is not an answer. */
  val unavailable: Boolean = false,
  val continuation: SessionBrowserContinuation? = null,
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
    var accepted by remember { mutableStateOf<SessionBrowserPage?>(null) }
    var loadedEnd by remember { mutableIntStateOf(0) }
    var request by remember(revision) { mutableStateOf(SessionBrowserRequest(offset = null, userStarted = false)) }
    var loading by remember(revision) { mutableStateOf(true) }
    var failure by remember(revision) { mutableStateOf<SessionBrowserFailure?>(null) }

    fun load(offset: Int?) {
      if (loading) return
      loading = true
      failure = null
      request = SessionBrowserRequest(offset, userStarted = true)
    }
    LaunchedEffect(request) {
      try {
        if (normalizedQuery.isNotEmpty() && accepted == null) delay(250)
        val retained = accepted?.entries.orEmpty()
        var offset = request.offset
        var entries = if (offset == null) emptyList() else retained
        while (true) {
          val pageStart = offset ?: 0
          val page = viewModel.fetchChatSessionPage(search = normalizedQuery, archived = archived, offset = offset)
          ensureActive()
          if (page == null) {
            failure = SessionBrowserFailure.Unreachable
            return@LaunchedEffect
          }
          if (page.isTruncated && page.nextOffset == null && retained.isNotEmpty()) {
            failure = SessionBrowserFailure.Incomplete
            return@LaunchedEffect
          }
          entries = mergeSessionRosterPages(entries, page.entries, navigationOnlyKey = null)
          offset = page.nextOffset
          if (offset == null || offset >= loadedEnd) {
            accepted = page.copy(entries = entries)
            loadedEnd = offset ?: (pageStart + page.entries.size)
            break
          }
        }
      } finally {
        if (isActive) loading = false
      }
    }

    val window = accepted
    val unavailable =
      !loading && (window == null || (window.entries.isEmpty() && failure == SessionBrowserFailure.Unreachable))
    val continuation =
      if (archived && window != null && !unavailable && (window.isTruncated || failure != null || (loading && request.userStarted))) {
        SessionBrowserContinuation(
          status =
            when {
              loading -> SessionContinuationStatus.Loading
              failure == SessionBrowserFailure.Unreachable && request.offset == null -> SessionContinuationStatus.RefreshFailed
              failure == SessionBrowserFailure.Unreachable -> SessionContinuationStatus.LoadFailed
              failure == SessionBrowserFailure.Incomplete || window.nextOffset == null -> SessionContinuationStatus.Incomplete
              else -> SessionContinuationStatus.Ready
            },
          partial = window.isTruncated,
          onLoad = { load(if (failure != null) request.offset else window.nextOffset) },
        )
      } else {
        null
      }
    SessionBrowserSearchState(normalizedQuery, window?.entries.orEmpty(), loading, unavailable, continuation)
  }
}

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

/** Snooze hides a saved pin from the roster rank; it does not remove the preference. */
internal fun PersonalSessionPinAccess.nextSessionPin(
  session: ChatSessionEntry,
  nowMs: Long,
): Boolean? =
  when {
    this !is PersonalSessionPinAccess.Verified || !canEdit(session.sharingRole) -> null
    !session.isSnoozed(nowMs) -> session.pinned != true
    session.key in savedKeys -> false
    else -> null
  }

internal fun canSnoozeSession(session: ChatSessionEntry): Boolean {
  val key = session.key.trim().lowercase()
  val agentKey = key.split(':', limit = 3).takeIf { it.size == 3 && it[0] == "agent" }
  val agentRest = agentKey?.get(2)
  return !session.sessionId.isNullOrBlank() &&
    session.archived != true &&
    session.isMain != true &&
    key !in setOf("main", "global", "unknown") &&
    agentRest != "main"
}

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

internal fun sessionListSubtitle(
  session: ChatSessionEntry,
  fallback: String,
  nowMs: Long = System.currentTimeMillis(),
  activeRunLabel: String? = null,
): String {
  val agentStatus =
    session.agentStatus?.takeIf { status ->
      status.expiresAt > nowMs && status.note.isNotBlank()
    }
  val declaredAttention = agentStatus?.takeIf { it.attention != null }?.note
  val runStatus = session.status?.trim()?.lowercase()
  val failureAt = session.endedAt ?: session.updatedAtMs ?: 0L
  val failedAttention =
    session.lastRunError
      ?.trim()
      ?.takeIf { it.isNotEmpty() && (runStatus == "failed" || runStatus == "timeout") && (session.lastReadAt ?: 0L) < failureAt }
  val digest = session.observerDigest
  val running = isSessionRunActive(session.hasActiveRun, runStatus)
  val digestMatchesActiveRun =
    digest
      ?.runId
      ?.trim()
      ?.takeIf(String::isNotEmpty)
      ?.let { runId -> session.activeRunIds.orEmpty().any { it.trim() == runId } } == true
  val finalDigestUnread =
    digest != null &&
      (digest.health == "done" || digest.health == "failed") &&
      (session.lastReadAt ?: 0L) < digest.updatedAt
  val observer = digest?.headline?.takeIf { (running && digestMatchesActiveRun) || (!running && finalDigestUnread) }
  // Stored queued status can outlive its reservation; this copy describes current waiting.
  val queued = nativeString("Waiting for a concurrency slot").takeIf { running && runStatus == "queued" }
  return declaredAttention ?: failedAttention ?: agentStatus?.note ?: queued ?: observer ?: activeRunLabel?.takeIf { running } ?: fallback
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

@Composable
internal fun SessionDescendantSignals(
  state: SessionDescendantState?,
  visible: Boolean,
) {
  if (!visible) return
  state?.presentationSignals()?.let { signals ->
    Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
      signals.forEach { signal ->
        Icon(
          imageVector = signal.icon,
          contentDescription = signal.label,
          modifier = Modifier.size(13.dp),
          tint = signal.color,
        )
      }
    }
  }
}

internal data class SessionTreeSection(
  val title: String?,
  val entries: List<SessionTreeEntry>,
  val isCategory: Boolean = false,
)

private val CollapsedSessionKeysSaver =
  Saver<Set<String>, ArrayList<String>>(
    save = { keys -> ArrayList(keys.sorted()) },
    restore = { keys -> keys.toSet() },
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
          entry.parentSessionKey?.trim()?.takeIf(String::isNotEmpty)
            ?: entry.spawnedBy?.trim()?.takeIf(String::isNotEmpty)
        // Ordinary New chats can retain a settings-inheritance parent without being child sessions.
        if (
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

internal enum class SessionEmptyMode {
  Filter,
  Loading,
  SearchLoading,
  Unavailable,
  Incomplete,
  SearchNoMatches,
}

internal fun sessionEmptyMode(
  query: String,
  loading: Boolean,
  unavailable: Boolean = false,
  incomplete: Boolean = false,
): SessionEmptyMode =
  when {
    loading -> if (query.isBlank()) SessionEmptyMode.Loading else SessionEmptyMode.SearchLoading
    unavailable -> SessionEmptyMode.Unavailable
    incomplete -> SessionEmptyMode.Incomplete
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

internal fun relativeSessionTime(
  updatedAtMs: Long,
  nowMs: Long = System.currentTimeMillis(),
): String {
  val deltaMs = (nowMs - updatedAtMs).coerceAtLeast(0L)
  val minutes = deltaMs / 60_000L
  if (minutes < 1) return nativeString("now")
  if (minutes < 60) return nativeString("\${minutes}m", minutes)
  val hours = minutes / 60
  if (hours < 24) return nativeString("\${hours}h", hours)
  val days = hours / 24
  return nativeString("\${days}d", days)
}
