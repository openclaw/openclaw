package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.PersonalSessionPinAccess
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.ChatSessionPatch
import ai.openclaw.app.chat.SessionSnooze
import ai.openclaw.app.chat.isPinnable
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.operatorScopesAllowWrite
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowValue
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.sessionColor
import ai.openclaw.app.ui.design.sessionColorNames
import android.text.format.DateFormat
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DatePicker
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.SelectableDates
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TimePicker
import androidx.compose.material3.rememberDatePickerState
import androidx.compose.material3.rememberTimePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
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
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalAccessibilityManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

internal enum class SessionSheet { Menu, More, Color, Rename, Folder, NewFolder, Snooze, SnoozeCustom, Delete }

internal data class SessionActionTarget(
  val gatewayStableId: String?,
  val key: String,
  val ownerAgentId: String?,
  val placement: SessionPlacement? = null,
)

/** Where a filed chat was shown, so that a move is refused once someone else has moved it. */
internal data class SessionPlacement(
  val sessionId: String?,
  val parentKey: String?,
  val category: String?,
  val hiddenParentAt: Long?,
)

internal class SessionArchiveUndo(
  val gatewayStableId: String?,
  val restore: ChatSessionPatch,
)

@Stable
internal class SessionActions(
  private val scope: CoroutineScope,
  private val gatewayStableId: () -> String?,
  private val patch: suspend (ChatSessionPatch) -> Boolean,
  sheet: SessionSheet? = null,
  target: SessionActionTarget? = null,
) {
  var sheet by mutableStateOf(sheet)
    private set
  var target by mutableStateOf(target)
    private set
  var captured by mutableStateOf<ChatSessionEntry?>(null)
    private set
  var undo by mutableStateOf<SessionArchiveUndo?>(null)
    private set
  private var trail by mutableStateOf(emptyList<SessionSheet>())
  val canGoBack: Boolean get() = trail.isNotEmpty()
  val ownsGateway: Boolean get() = target?.let { it.gatewayStableId == gatewayStableId() } == true

  fun openMenu(session: ChatSessionEntry) = open(SessionSheet.Menu, session)

  fun rename(session: ChatSessionEntry) = open(SessionSheet.Rename, session)

  fun move(session: ChatSessionEntry) = open(SessionSheet.Folder, session)

  fun setArchived(
    session: ChatSessionEntry,
    archived: Boolean,
  ) {
    val gateway = gatewayStableId()
    scope.launch {
      if (gateway != gatewayStableId()) return@launch
      val change = session.patch().copy(expectedSessionId = session.sessionId, archived = archived)
      undo = null
      if (patch(change) && archived && gateway == gatewayStableId()) undo = SessionArchiveUndo(gateway, change.copy(archived = false))
    }
  }

  fun setPinned(
    session: ChatSessionEntry,
    pinned: Boolean?,
  ) {
    if (pinned != null) send(session.patch().copy(pinned = pinned))
  }

  fun wake(session: ChatSessionEntry) = send(session.patch().copy(expectedSessionId = session.sessionId, clearSnooze = true))

  fun restoreArchived(pending: SessionArchiveUndo) {
    dismissUndo(pending)
    if (pending.gatewayStableId == gatewayStableId()) send(pending.restore)
  }

  fun dismissUndo(pending: SessionArchiveUndo) {
    if (undo === pending) undo = null
  }

  private fun send(change: ChatSessionPatch) {
    scope.launch { patch(change) }
  }

  fun show(next: SessionSheet) {
    sheet?.let { trail = trail + it }
    sheet = next
  }

  /** Naming a folder takes a while, so the move stays tied to the place shown before. */
  fun showNewFolder(session: ChatSessionEntry) {
    target = target?.copy(placement = session.placement())
    show(SessionSheet.NewFolder)
  }

  fun back() {
    sheet = trail.lastOrNull()
    trail = trail.dropLast(1)
  }

  fun dismiss() {
    sheet = null
    target = null
    captured = null
    trail = emptyList()
  }

  fun commit(change: ChatSessionPatch) {
    val owned = ownsGateway
    dismiss()
    if (owned) send(change)
  }

  private fun open(
    next: SessionSheet,
    session: ChatSessionEntry,
  ) {
    trail = emptyList()
    captured = session
    target = SessionActionTarget(gatewayStableId(), session.key, session.ownerAgentId)
    sheet = next
  }
}

internal fun ChatSessionEntry.patch(): ChatSessionPatch = ChatSessionPatch(key = key, ownerAgentId = ownerAgentId)

internal fun ChatSessionEntry.placement(): SessionPlacement? {
  if (sidebarParentKey == null && sidebarParentHidden != true) return null
  val folder = category?.takeIf(String::isNotBlank)
  return SessionPlacement(
    sessionId = sessionId,
    parentKey = sidebarParentKey,
    category = folder,
    // Changes with every message, so only the move out of the hidden parent depends on it, as in the web.
    hiddenParentAt = updatedAtMs.takeIf { sidebarParentHidden == true && folder == null },
  )
}

internal fun ChatSessionEntry.folderPatch(
  folder: String?,
  placement: SessionPlacement?,
): ChatSessionPatch =
  patch().copy(
    category = folder,
    clearCategory = folder == null,
    expectedSessionId = placement?.sessionId,
    expectedSidebarParentKey = placement?.parentKey,
    expectedSidebarParentHiddenAt = placement?.hiddenParentAt,
    expectedCategory = placement?.category,
  )

internal fun SessionActionTarget.toSavedState(): List<String> =
  listOf(gatewayStableId.orEmpty(), key, ownerAgentId.orEmpty()) +
    placement?.let { listOf(it.sessionId.orEmpty(), it.parentKey.orEmpty(), it.category.orEmpty(), it.hiddenParentAt?.toString().orEmpty()) }.orEmpty()

internal fun sessionActionTargetFromSavedState(saved: List<String>): SessionActionTarget {
  fun text(index: Int) = saved[index].ifEmpty { null }
  return SessionActionTarget(
    gatewayStableId = text(0),
    key = saved[1],
    ownerAgentId = text(2),
    placement = if (saved.size > 3) SessionPlacement(text(3), text(4), text(5), saved[6].toLongOrNull()) else null,
  )
}

@Composable
internal fun rememberSessionActions(viewModel: MainViewModel): SessionActions {
  val scope = rememberCoroutineScope()
  val gateway = { viewModel.activeGatewayStableId.value }
  val patch: suspend (ChatSessionPatch) -> Boolean = viewModel::patchChatSession
  val saver =
    Saver<SessionActions, ArrayList<String>>(
      save = { actions ->
        val target = actions.target
        val sheet = actions.sheet
        if (target == null || sheet == null) arrayListOf() else ArrayList(listOf(sheet.name) + target.toSavedState())
      },
      restore = { saved ->
        if (saved.isEmpty()) {
          SessionActions(scope, gateway, patch)
        } else {
          SessionActions(scope, gateway, patch, SessionSheet.valueOf(saved[0]), sessionActionTargetFromSavedState(saved.drop(1)))
        }
      },
    )
  return rememberSaveable(saver = saver) { SessionActions(scope, gateway, patch) }
}

@Composable
internal fun sessionMenuItems(
  actions: SessionActions,
  viewModel: MainViewModel,
  session: ChatSessionEntry,
): List<FoldAwareMenuItem> {
  val scopes by viewModel.operatorScopes.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  val pinAccess by viewModel.personalSessionPinAccess.collectAsState()
  val nextPinned = pinAccess.nextSessionPin(session, remember(session) { System.currentTimeMillis() })
  val pinIcon = ImageVector.vectorResource(R.drawable.ic_symbol_push_pin)
  val renameIcon = ImageVector.vectorResource(R.drawable.ic_symbol_edit)
  val moveIcon = ImageVector.vectorResource(R.drawable.ic_symbol_drive_file_move)
  val archiveIcon = ImageVector.vectorResource(R.drawable.ic_symbol_archive)
  if (isHomeSession(session.key, session) || (connected && !operatorScopesAllowWrite(scopes))) return emptyList()
  return listOfNotNull(
    FoldAwareMenuItem(
      id = "pin",
      label = nativeString(if (nextPinned == false) "Unpin" else "Pin"),
      onClick = { actions.setPinned(session, nextPinned) },
      icon = pinIcon,
      enabled = connected && nextPinned != null,
      startsGroup = true,
    ),
    FoldAwareMenuItem("rename", nativeString("Rename"), { actions.rename(session) }, renameIcon, enabled = connected),
    FoldAwareMenuItem("move", nativeString("Move to folder"), { actions.move(session) }, moveIcon, enabled = connected),
    if (session.archived == true || session.sessionId.isNullOrBlank()) {
      null
    } else {
      FoldAwareMenuItem("archive", nativeString("Archive"), { actions.setArchived(session, true) }, archiveIcon, enabled = connected)
    },
  )
}

@Composable
internal fun SessionActionsHost(
  actions: SessionActions,
  viewModel: MainViewModel,
  onOpenChat: () -> Unit,
) {
  actions.undo?.let { SessionArchivedNotice(it, actions) }
  val sheet = actions.sheet ?: return
  val target = actions.target ?: return
  val sessions by viewModel.chatSessions.collectAsState()
  val gatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  val session = sessions.firstOrNull { it.key == target.key && it.ownerAgentId == target.ownerAgentId } ?: actions.captured
  if (session == null || target.gatewayStableId != gatewayStableId) {
    LaunchedEffect(target) { actions.dismiss() }
    return
  }
  val sessionTitle = sessionPresentationTitle(session) { nativeString("Main chat") }
  val naming = sheet == SessionSheet.Rename || sheet == SessionSheet.NewFolder
  val initialName = if (sheet == SessionSheet.Rename) session.label ?: sessionTitle else ""
  var name by rememberSaveable(sheet, stateSaver = TextFieldValue.Saver) { mutableStateOf(TextFieldValue(initialName, TextRange(0, initialName.length))) }
  val trimmedName = name.text.trim()
  val nameValid =
    !sessionNameTooLong(name.text) &&
      (trimmedName.isNotEmpty() || (sheet == SessionSheet.Rename && !session.label.isNullOrBlank()))
  var wakeAt by rememberSaveable(sheet) { mutableStateOf("") }
  val chosenWakeMs =
    wakeAt.takeIf(String::isNotEmpty)?.let {
      LocalDateTime
        .parse(it)
        .atZone(ZoneId.systemDefault())
        .toInstant()
        .toEpochMilli()
    }
  val saveName = {
    if (sheet == SessionSheet.Rename) {
      actions.commit(session.patch().copy(label = trimmedName.takeIf(String::isNotEmpty), clearLabel = trimmedName.isEmpty()))
    } else {
      if (actions.ownsGateway) viewModel.addChatSessionGroup(trimmedName)
      actions.commit(session.folderPatch(trimmedName, target.placement))
    }
  }
  ClawSheet(
    title =
      when (sheet) {
        SessionSheet.Menu, SessionSheet.More -> sessionTitle
        SessionSheet.Color -> nativeString("Color")
        SessionSheet.Rename -> nativeString("Rename chat")
        SessionSheet.Folder -> nativeString("Move to folder")
        SessionSheet.NewFolder -> nativeString("New folder")
        SessionSheet.Snooze, SessionSheet.SnoozeCustom -> nativeString("Snooze until")
        SessionSheet.Delete -> nativeString("Delete chat?")
      },
    onDismissRequest = actions::dismiss,
    onBack = (actions::back).takeIf { actions.canGoBack },
    footer =
      if (naming || sheet == SessionSheet.Delete) {
        {
          ClawTextButton(nativeString("Cancel"), onClick = actions::dismiss)
          if (naming) {
            ClawPrimaryButton(nativeString("Save"), onClick = saveName, enabled = nameValid)
          } else {
            ClawPrimaryButton(
              nativeString("Delete"),
              destructive = true,
              onClick = {
                val owned = actions.ownsGateway
                actions.dismiss()
                if (owned) viewModel.viewModelScope.launch { viewModel.deleteChatSession(session.key, session.ownerAgentId) }
              },
            )
          }
        }
      } else if (sheet == SessionSheet.SnoozeCustom) {
        {
          ClawPrimaryButton(
            nativeString("Snooze"),
            enabled = chosenWakeMs != null && chosenWakeMs > System.currentTimeMillis(),
            onClick = {
              if (chosenWakeMs != null && chosenWakeMs > System.currentTimeMillis()) {
                actions.commit(session.patch().copy(expectedSessionId = session.sessionId, snoozedUntil = chosenWakeMs))
              }
            },
          )
        }
      } else {
        null
      },
  ) {
    when (sheet) {
      SessionSheet.Menu -> {
        SessionMenuRows(actions, viewModel, session)
      }

      SessionSheet.More -> {
        SessionMoreRows(actions, viewModel, session, onOpenChat)
      }

      SessionSheet.Color -> {
        SessionColorRows(actions, session)
      }

      SessionSheet.Rename -> {
        SessionNameField(nativeString("Chat name"), name, { name = it }) { if (nameValid) saveName() }
      }

      SessionSheet.Folder -> {
        SessionFolderRows(actions, viewModel, session)
      }

      SessionSheet.NewFolder -> {
        SessionNameField(nativeString("Folder name"), name, { name = it }) { if (nameValid) saveName() }
      }

      SessionSheet.Snooze -> {
        SessionSnoozeRows(actions, session, sessionTitle)
      }

      SessionSheet.SnoozeCustom -> {
        SessionWakeField(wakeAt.takeIf(String::isNotEmpty)?.let(LocalDateTime::parse)) { wakeAt = it.toString() }
      }

      SessionSheet.Delete -> {
        Text(
          nativeString("A copy of this chat is kept."),
          Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
          style = ClawTheme.type.body,
          color = ClawTheme.colors.textMuted,
        )
      }
    }
  }
}

@Composable
private fun ActionRow(
  label: String,
  @DrawableRes icon: Int?,
  value: String? = null,
  detail: String? = null,
  checked: Boolean = false,
  enabled: Boolean = true,
  onClick: () -> Unit,
) {
  ClawRow(
    title = label,
    modifier = Modifier.semantics { if (checked) selected = true },
    detail = detail,
    icon = icon?.let { ImageVector.vectorResource(it) },
    value = value,
    enabled = enabled,
    horizontalPadding = 16.dp,
    trailing =
      if (checked) {
        { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), nativeString("Selected"), Modifier.size(20.dp), tint = ClawTheme.colors.textMuted) }
      } else {
        value?.let { { ClawRowValue(it) } }
      },
    onClick = onClick,
  )
}

@Composable
private fun SessionMenuRows(
  actions: SessionActions,
  viewModel: MainViewModel,
  session: ChatSessionEntry,
) {
  val scopes by viewModel.operatorScopes.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  val savedPinAccess by viewModel.personalSessionPinAccess.collectAsState()
  val nowMs = remember { System.currentTimeMillis() }
  val home = isHomeSession(session.key, session)
  val writable = !connected || operatorScopesAllowWrite(scopes)
  val archivable = writable && !home && !session.sessionId.isNullOrBlank()
  if (session.archived == true) {
    if (archivable) ActionRow(nativeString("Restore chat"), R.drawable.ic_symbol_unarchive, enabled = connected) { actions.commit(session.patch().copy(expectedSessionId = session.sessionId, archived = false)) }
    if (writable) ActionRow(nativeString("Delete"), R.drawable.ic_symbol_delete, enabled = connected) { actions.show(SessionSheet.Delete) }
    return
  }
  val pinAccess = if (connected) savedPinAccess else PersonalSessionPinAccess.ReadOnly
  val nextPinned = pinAccess.nextSessionPin(session, nowMs)
  val pinNote =
    when {
      nextPinned != null -> null
      savedPinAccess == PersonalSessionPinAccess.Unsupported -> nativeString("Update the Gateway to change personal session pins.")
      session.sidebarParentHidden == true -> nativeString("This chat can't be pinned while its parent is hidden.")
      !session.isPinnable() -> nativeString("Pin the parent chat instead.")
      else -> nativeString("Personal pins are read-only here.")
    }
  ActionRow(
    label = nativeString(if (nextPinned == false) "Unpin" else "Pin"),
    icon = R.drawable.ic_symbol_push_pin,
    detail = pinNote,
    enabled = nextPinned != null,
  ) { actions.commit(session.patch().copy(pinned = nextPinned)) }
  ActionRow(nativeString(if (session.unread == true) "Mark read" else "Mark unread"), R.drawable.ic_symbol_mark_chat_unread, enabled = connected && writable) {
    actions.commit(session.patch().copy(unread = session.unread != true))
  }
  if (writable && canSnoozeSession(session)) {
    if (session.isSnoozed(nowMs)) {
      ActionRow(nativeString("Wake"), R.drawable.ic_symbol_snooze, value = SessionSnooze.wakeLabel(requireNotNull(session.localSnoozeWakeMs), nowMs), enabled = connected) {
        actions.commit(session.patch().copy(expectedSessionId = session.sessionId, clearSnooze = true))
      }
    } else {
      ActionRow(nativeString("Snooze"), R.drawable.ic_symbol_snooze, enabled = connected) { actions.show(SessionSheet.Snooze) }
    }
  }
  if (writable && !home) {
    ActionRow(nativeString("Rename"), R.drawable.ic_symbol_edit, enabled = connected) { actions.show(SessionSheet.Rename) }
    ActionRow(nativeString("Move to folder"), R.drawable.ic_symbol_drive_file_move, value = session.category?.trim()?.takeIf(String::isNotEmpty), enabled = connected) { actions.show(SessionSheet.Folder) }
  }
  if (archivable) {
    ActionRow(nativeString("Archive"), R.drawable.ic_symbol_archive, enabled = connected) {
      val owned = actions.ownsGateway
      actions.dismiss()
      if (owned) actions.setArchived(session, true)
    }
  }
  if (writable) ActionRow(nativeString("More"), R.drawable.ic_symbol_more_horiz, enabled = connected) { actions.show(SessionSheet.More) }
}

@Composable
private fun SessionMoreRows(
  actions: SessionActions,
  viewModel: MainViewModel,
  session: ChatSessionEntry,
  onOpenChat: () -> Unit,
) {
  val scope = rememberCoroutineScope()
  var forking by remember { mutableStateOf(false) }
  if (session.modelSelectionLocked != true) {
    val running = session.hasActiveRun == true
    ActionRow(nativeString(if (running) "Fork from last completed message" else "Fork"), R.drawable.ic_symbol_fork_right, enabled = !forking) {
      forking = true
      scope.launch {
        val forked = viewModel.forkChatSession(session.key, session.ownerAgentId, fromLastCompleted = running)
        actions.dismiss()
        if (forked != null) {
          viewModel.switchChatSession(forked, session.ownerAgentId)
          onOpenChat()
        }
      }
    }
  }
  ActionRow(nativeString("Color"), R.drawable.ic_symbol_palette, value = sessionColorLabel(session.color)) { actions.show(SessionSheet.Color) }
}

@Composable
private fun SessionColorRows(
  actions: SessionActions,
  session: ChatSessionEntry,
) {
  val current = session.color.takeIf { it in sessionColorNames }
  (listOf(null) + sessionColorNames).forEach { name ->
    ClawRow(
      title = sessionColorLabel(name),
      horizontalPadding = 16.dp,
      leading = {
        Box(Modifier.width(24.dp), contentAlignment = Alignment.Center) {
          Box(Modifier.size(16.dp).background(ClawTheme.colors.sessionColor(name) ?: ClawTheme.colors.surfacePressed, CircleShape))
        }
      },
      trailing =
        if (current == name) {
          { Icon(ImageVector.vectorResource(R.drawable.ic_symbol_check), nativeString("Selected"), Modifier.size(20.dp), tint = ClawTheme.colors.textMuted) }
        } else {
          null
        },
      onClick = { actions.commit(session.patch().copy(color = name, clearColor = name == null)) },
    )
  }
}

@Composable
private fun SessionNameField(
  label: String,
  value: TextFieldValue,
  onValueChange: (TextFieldValue) -> Unit,
  onDone: () -> Unit,
) {
  val focus = remember { FocusRequester() }
  val shape = RoundedCornerShape(14.dp)
  val problem = nativeString("Use 512 characters or fewer.").takeIf { sessionNameTooLong(value.text) }
  LaunchedEffect(Unit) { focus.requestFocus() }
  Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
    Text(label, style = ClawTheme.type.label, color = ClawTheme.colors.textMuted)
    BasicTextField(
      value = value,
      onValueChange = onValueChange,
      modifier =
        Modifier
          .fillMaxWidth()
          .focusRequester(focus)
          .border(1.dp, if (problem == null) ClawTheme.colors.border else ClawTheme.colors.danger, shape)
          .padding(horizontal = 16.dp, vertical = 12.dp)
          .semantics {
            contentDescription = label
            if (problem != null) error(problem)
          },
      textStyle = ClawTheme.type.body.copy(color = ClawTheme.colors.text),
      singleLine = true,
      cursorBrush = SolidColor(ClawTheme.colors.accent),
      keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences, imeAction = ImeAction.Done),
      keyboardActions = KeyboardActions(onDone = { onDone() }),
    )
    if (problem != null) Text(problem, style = ClawTheme.type.label, color = ClawTheme.colors.danger)
  }
}

@Composable
private fun SessionFolderRows(
  actions: SessionActions,
  viewModel: MainViewModel,
  session: ChatSessionEntry,
) {
  val sessions by viewModel.chatSessions.collectAsState()
  val catalog by viewModel.sessionGroupCatalog.collectAsState()
  val stored by viewModel.sessionCustomGroups.collectAsState()
  val current = session.category?.trim()?.takeIf(String::isNotEmpty)
  val folders =
    (catalog.names + stored + sessions.mapNotNull { it.category } + listOfNotNull(current))
      .map(String::trim)
      .filter(String::isNotEmpty)
      .distinctBy(String::lowercase)
  folders.forEach { folder ->
    val checked = folder.equals(current, ignoreCase = true)
    ActionRow(folder, R.drawable.ic_symbol_folder, checked = checked) {
      if (checked) actions.dismiss() else actions.commit(session.folderPatch(folder, session.placement()))
    }
  }
  ActionRow(nativeString("No folder"), R.drawable.ic_symbol_folder_off, checked = current == null) {
    if (current == null) actions.dismiss() else actions.commit(session.folderPatch(null, session.placement()))
  }
  ActionRow(nativeString("New folder"), R.drawable.ic_symbol_add) { actions.showNewFolder(session) }
}

@Composable
private fun SessionSnoozeRows(
  actions: SessionActions,
  session: ChatSessionEntry,
  title: String,
) {
  val presets = remember { SessionSnooze.presets(System.currentTimeMillis()) }
  ClawRow(title, horizontalPadding = 16.dp)
  presets.forEach { preset ->
    val time = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).format(Instant.ofEpochMilli(preset.wakeAtMs).atZone(ZoneId.systemDefault()))
    ActionRow(preset.title, if (preset.id == "tomorrow") R.drawable.ic_symbol_wb_sunny else R.drawable.ic_symbol_schedule, detail = time) {
      actions.commit(session.patch().copy(expectedSessionId = session.sessionId, snoozedUntil = preset.wakeAtMs))
    }
  }
  ActionRow(nativeString("Choose date and time"), R.drawable.ic_symbol_calendar_month) { actions.show(SessionSheet.SnoozeCustom) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SessionWakeField(
  value: LocalDateTime?,
  onValueChange: (LocalDateTime) -> Unit,
) {
  val today = remember { LocalDate.now() }
  var pickingDate by rememberSaveable { mutableStateOf(false) }
  var pickedDay by rememberSaveable { mutableStateOf<Long?>(null) }
  val label = nativeString("Date and time")
  val shape = RoundedCornerShape(14.dp)
  Text(
    text = value?.let { DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT).format(it) } ?: label,
    modifier =
      Modifier
        .padding(horizontal = 16.dp, vertical = 8.dp)
        .fillMaxWidth()
        .clip(shape)
        .border(1.dp, ClawTheme.colors.border, shape)
        .clickable(role = Role.Button, onClickLabel = label) { pickingDate = true }
        .padding(horizontal = 16.dp, vertical = 12.dp),
    style = ClawTheme.type.body,
    color = if (value == null) ClawTheme.colors.textMuted else ClawTheme.colors.text,
  )
  if (pickingDate) {
    val state =
      rememberDatePickerState(
        initialSelectedDateMillis = (value?.toLocalDate() ?: today).toEpochDay() * DAY_MS,
        selectableDates =
          object : SelectableDates {
            override fun isSelectableDate(utcTimeMillis: Long): Boolean = utcTimeMillis / DAY_MS >= today.toEpochDay()

            override fun isSelectableYear(year: Int): Boolean = year >= today.year
          },
      )
    DatePickerDialog(
      onDismissRequest = { pickingDate = false },
      confirmButton = {
        ClawTextButton(nativeString("Next"), enabled = state.selectedDateMillis != null, onClick = {
          pickedDay = state.selectedDateMillis?.div(DAY_MS)
          pickingDate = false
        })
      },
      dismissButton = { ClawTextButton(nativeString("Cancel"), onClick = { pickingDate = false }) },
    ) { DatePicker(state) }
  }
  pickedDay?.let { day ->
    val initial = value?.toLocalTime() ?: LocalTime.of(9, 0)
    val state = rememberTimePickerState(initial.hour, initial.minute, DateFormat.is24HourFormat(LocalContext.current))
    AppAlertDialog(
      onDismissRequest = { pickedDay = null },
      text = { TimePicker(state) },
      confirmButton = {
        ClawTextButton(nativeString("Done"), onClick = {
          onValueChange(LocalDate.ofEpochDay(day).atTime(state.hour, state.minute))
          pickedDay = null
        })
      },
      dismissButton = { ClawTextButton(nativeString("Cancel"), onClick = { pickedDay = null }) },
    )
  }
}

private const val DAY_MS = 86_400_000L

@Composable
private fun SessionArchivedNotice(
  pending: SessionArchiveUndo,
  actions: SessionActions,
) {
  val accessibility = LocalAccessibilityManager.current
  LaunchedEffect(pending) {
    delay(accessibility?.calculateRecommendedTimeoutMillis(6_000L, containsIcons = false, containsText = true, containsControls = true) ?: 6_000L)
    actions.dismissUndo(pending)
  }
  Box(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing).padding(start = 16.dp, end = 16.dp, bottom = 80.dp), contentAlignment = Alignment.BottomCenter) {
    Surface(
      modifier = Modifier.widthIn(max = 600.dp).fillMaxWidth().semantics { liveRegion = LiveRegionMode.Polite },
      shape = RoundedCornerShape(ClawTheme.radii.card),
      color = ClawTheme.colors.text,
      contentColor = ClawTheme.colors.canvas,
      shadowElevation = 4.dp,
    ) {
      Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(nativeString("Session archived"), Modifier.weight(1f), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium))
        TextButton(onClick = { actions.restoreArchived(pending) }, modifier = Modifier.heightIn(min = ClawTheme.spacing.touchTarget)) {
          Text(nativeString("Undo"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold), color = ClawTheme.colors.canvas)
        }
      }
    }
  }
}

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
