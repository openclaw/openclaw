package ai.openclaw.app.ui.chat

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatArtifact
import ai.openclaw.app.chat.ChatPullRequest
import ai.openclaw.app.chat.ChatSessionDevice
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.operatorScopesAllowAdmin
import ai.openclaw.app.operatorScopesAllowWrite
import ai.openclaw.app.ui.SessionActions
import ai.openclaw.app.ui.design.ClawAgentAvatar
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import ai.openclaw.app.ui.design.agentAvatarSource
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

/** What Chat info may show about the workspace; a chat without a repository shows nothing. */
internal sealed interface ChatInfoChanges {
  data object None : ChatInfoChanges

  data object Failed : ChatInfoChanges

  data class Files(
    val count: Int,
  ) : ChatInfoChanges
}

internal data class ChatInfoState(
  val title: String,
  val agentName: String,
  val agent: GatewayAgentSummary? = null,
  val folder: String? = null,
  val main: Boolean = false,
  val archived: Boolean = false,
  val canManage: Boolean = false,
  val canReset: Boolean = false,
  val canExport: Boolean = false,
  val contextUsage: ChatContextUsage? = null,
  val device: ChatSessionDevice? = null,
  val deviceName: String? = null,
  val connected: Boolean = false,
  /** Zero on a Gateway that only one person uses. */
  val people: Int = 0,
  val changes: ChatInfoChanges = ChatInfoChanges.None,
  val pullRequests: List<ChatPullRequest> = emptyList(),
)

internal class ChatInfoActions(
  val onBack: () -> Unit,
  val onRename: () -> Unit,
  val onOpenContext: () -> Unit,
  val onOpenPeople: () -> Unit,
  val onOpenDevice: () -> Unit,
  val onOpenDashboard: () -> Unit,
  val onOpenChanges: () -> Unit,
  val onOpenPullRequest: (ChatPullRequest) -> Unit,
  val onRetryChanges: () -> Unit,
  val onMove: () -> Unit,
  val onSetArchived: (Boolean) -> Unit,
  val onReset: () -> Unit,
  val onExport: () -> Unit,
)

/** Details of the open chat. The chat stays composed below, so its draft and reading position survive. */
@Composable
internal fun ChatInfoScreen(
  viewModel: MainViewModel,
  sessionActions: SessionActions,
  onBack: () -> Unit,
  onOpenDashboard: (String) -> Unit,
  onOpenAutomation: (String) -> Unit,
) {
  val sessionKey by viewModel.chatSessionKey.collectAsState()
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val sessions by viewModel.chatSessions.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val scopes by viewModel.operatorScopes.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val catalogRevision by viewModel.gatewayCatalogRevision.collectAsState()
  val diffAvailable by viewModel.sessionDiffAvailable.collectAsState()
  val selectionGeneration by viewModel.chatSelectionGeneration.collectAsState()
  val owner = remember(sessionKey, selectionGeneration, connection.isConnected) { viewModel.captureChatShareOwner() }
  val session = sessions.firstOrNull { isActiveSessionChoice(it.key, sessionKey, mainSessionKey) }
  val agent = agents.firstOrNull { it.id == owner.agentId }
  val agentName = owner.agentDisplayName(agents) ?: nativeString("Agent")

  var changesRefresh by remember { mutableIntStateOf(0) }
  var changes by remember(owner) { mutableStateOf<ChatInfoChanges>(ChatInfoChanges.None) }
  LaunchedEffect(owner, diffAvailable, connection.isConnected, catalogRevision, changesRefresh) {
    val gateway = owner.gatewayStableId
    if (!diffAvailable || !connection.isConnected || gateway == null) return@LaunchedEffect
    changes =
      try {
        val snapshot = viewModel.loadSessionDiff(sessionKey, owner.agentId, gateway)
        if (snapshot.files.isEmpty()) ChatInfoChanges.None else ChatInfoChanges.Files(snapshot.files.size)
      } catch (failure: Exception) {
        currentCoroutineContext().ensureActive()
        // A replaced connection restarts this effect with its own snapshot.
        if (failure is CancellationException) return@LaunchedEffect
        ChatInfoChanges.Failed
      }
  }

  val people by viewModel.chatPeople.collectAsState()
  var peopleOpen by remember(owner) { mutableStateOf(false) }
  val messages by viewModel.chatMessages.collectAsState()
  val historyPaging by viewModel.chatHistoryPaging.collectAsState()
  var filesAttempt by remember(owner) { mutableIntStateOf(0) }
  val files = rememberChatInfoFiles(viewModel, owner, connection.isConnected, filesAttempt)
  var filesOpen by rememberSaveable(sessionKey) { mutableStateOf(false) }
  var openArtifact by remember(owner) { mutableStateOf<ChatArtifact?>(null) }
  var exportOpen by remember(owner) { mutableStateOf(false) }
  val title = chatInfoTitle(session, main = isMainChat(session, sessionKey, mainSessionKey), agentName = agentName)
  var resetSessionId by remember(owner) { mutableStateOf<String?>(null) }
  var resetting by remember(owner) { mutableStateOf(false) }
  var resetFailed by remember(owner) { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  val canResetChat =
    remember(owner, catalogRevision, scopes, connection.isConnected) {
      operatorScopesAllowAdmin(scopes) && viewModel.chatRequestLease(owner)?.supportsMethod("sessions.reset") == true
    }
  var deviceOpen by remember(owner) { mutableStateOf(false) }
  val deviceName = rememberChatDeviceName(viewModel, owner, session?.device, connection.isConnected)
  val pendingRuns by viewModel.pendingRunCount.collectAsState()
  var changesOpen by remember(owner) { mutableStateOf(false) }
  val pullRequests by viewModel.chatPullRequests.collectAsState()
  val hiddenPullRequests by viewModel.hiddenChatPullRequests.collectAsState()
  var openPullRequest by remember(owner) { mutableStateOf<ChatPullRequest?>(null) }
  var contextOpen by remember(owner) { mutableStateOf(false) }

  ChatInfoContent(
    modifier = if (filesOpen) Modifier.clearAndSetSemantics {} else Modifier,
    state =
      ChatInfoState(
        title = title,
        agentName = agentName,
        agent = agent,
        folder = session?.category?.trim()?.takeIf(String::isNotEmpty),
        main = isMainChat(session, sessionKey, mainSessionKey),
        archived = session?.archived == true,
        canManage = session != null && canManageChat(session, scopes),
        canReset = session?.sessionId != null && canManageChat(session, scopes) && canResetChat,
        canExport = messages.isNotEmpty(),
        contextUsage = resolveChatContextUsage(sessionKey, mainSessionKey, sessions),
        device = session?.device,
        deviceName = deviceName,
        connected = connection.isConnected,
        people = people.people.size,
        changes = changes,
        pullRequests = pullRequests,
      ),
    actions =
      ChatInfoActions(
        onBack = onBack,
        onRename = { session?.let(sessionActions::rename) },
        onOpenContext = { contextOpen = true },
        onOpenPeople = { peopleOpen = true },
        onOpenDevice = { deviceOpen = true },
        onOpenDashboard = { onOpenDashboard(sessionKey) },
        onOpenChanges = { changesOpen = true },
        onOpenPullRequest = { openPullRequest = it },
        onRetryChanges = { changesRefresh++ },
        onMove = { session?.let(sessionActions::move) },
        onExport = { exportOpen = true },
        onReset = {
          resetFailed = false
          resetSessionId = session?.sessionId
        },
        onSetArchived = { archived -> session?.let { sessionActions.setArchived(it, archived) } },
      ),
    files = {
      ChatInfoRecentFiles(
        files = files,
        loadImage = viewModel::loadChatImageArtifact,
        onOpen = { openArtifact = it },
        onSeeAll = { filesOpen = true },
        onRetry = { filesAttempt++ },
        connected = connection.isConnected,
      )
    },
    automations = { ChatInfoAutomations(viewModel, owner, connection.isConnected, onOpenAutomation) },
  )

  if (filesOpen) {
    ChatInfoFilesScreen(
      files = files,
      messages = messages,
      connected = connection.isConnected,
      loadImage = viewModel::loadChatImageArtifact,
      onOpen = { openArtifact = it },
      onRetry = { filesAttempt++ },
      onBack = { filesOpen = false },
    )
  }
  openArtifact?.let { item ->
    ChatArtifactViewer(item, viewModel, connection.isConnected, onDismiss = { openArtifact = null })
  }
  if (exportOpen) {
    ChatExportSheet(title, agentName, messages, hasOlderMessages = historyPaging.hasOlder, onDismiss = { exportOpen = false })
  }

  if (contextOpen) ChatInfoContextSheet(viewModel, resolveChatContextUsage(sessionKey, mainSessionKey, sessions)) { contextOpen = false }
  resetSessionId?.let { expectedSessionId ->
    ChatResetSheet(
      resetting = resetting,
      failed = resetFailed,
      onReset = {
        if (!resetting) {
          resetting = true
          resetFailed = false
          scope.launch {
            val reset = viewModel.resetChatHistory(owner, selectionGeneration, expectedSessionId)
            resetting = false
            resetFailed = !reset
            if (reset) {
              resetSessionId = null
              onBack()
            }
          }
        }
      },
      onDismiss = { if (!resetting) resetSessionId = null },
    )
  }
  if (deviceOpen) {
    SessionDeviceSheet(
      viewModel = viewModel,
      owner = owner,
      device = session?.device,
      name = deviceName,
      connected = connection.isConnected,
      canStop = session != null && canManageChat(session, scopes),
      replying = pendingRuns > 0 || session?.hasActiveRun == true,
      onDismiss = { deviceOpen = false },
    )
  }
  if (peopleOpen) ChatSharingSheet(viewModel, ChatSharingPage.People, onDismiss = { peopleOpen = false })
  val context = LocalContext.current
  val quoteReference: (String) -> Unit = { reference ->
    if (viewModel.addChatReference(owner, reference)) {
      Toast.makeText(context, nativeString("Reference added to chat"), Toast.LENGTH_SHORT).show()
      onBack()
    }
  }
  if (changesOpen) {
    SessionDiffSheet(
      viewModel = viewModel,
      owner = owner,
      onDismiss = {
        changesOpen = false
        changesRefresh++
      },
      onReference = quoteReference,
    )
  }
  openPullRequest?.let { opened ->
    val current = pullRequests.firstOrNull { it.reference == opened.reference } ?: opened
    val id = hiddenPullRequestId(owner, current)
    ChatPullRequestSheet(
      viewModel = viewModel,
      owner = owner,
      pullRequest = current,
      hidden = id in hiddenPullRequests,
      onSetHidden = { viewModel.setChatPullRequestHidden(id, it) },
      onReference = quoteReference,
      onDismiss = { openPullRequest = null },
    )
  }
}

internal fun isMainChat(
  session: ChatSessionEntry?,
  sessionKey: String,
  mainSessionKey: String,
): Boolean = session?.isMain ?: isActiveSessionChoice(mainSessionKey.trim().ifEmpty { "main" }, sessionKey, mainSessionKey)

private fun chatInfoTitle(
  session: ChatSessionEntry?,
  main: Boolean,
  agentName: String,
): String = if (main) agentName else chatHeaderSessionTitle(session) { nativeString("New chat") }

/** Renaming, filing and archiving belong to whoever owns the chat. Older Gateways do not send a role. */
internal fun canManageChat(
  session: ChatSessionEntry,
  scopes: Collection<String>,
): Boolean = operatorScopesAllowWrite(scopes) && (session.sharingRole == null || session.sharingRole == "owner" || session.sharingRole == "admin")

@Composable
internal fun ChatInfoContent(
  state: ChatInfoState,
  actions: ChatInfoActions,
  modifier: Modifier = Modifier,
  files: @Composable () -> Unit = {},
  automations: @Composable () -> Unit = {},
) {
  ClawScaffold(contentPadding = PaddingValues(0.dp)) {
    Column(modifier.fillMaxSize()) {
      ClawTopBar(title = nativeString("Chat info"), onNavigate = actions.onBack) {
        if (state.canManage && !state.main && !state.archived) {
          ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_edit), nativeString("Rename chat"), actions.onRename)
        }
      }
      BoxWithConstraints(Modifier.weight(1f)) {
        val gutter = if (maxWidth >= 600.dp) 24.dp else 8.dp
        Column(
          Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(start = gutter, end = gutter, bottom = 12.dp),
        ) {
          ChatInfoIdentity(state)
          ChatInfoControls(state, actions)
          ChatInfoCode(state, actions)
          files()
          automations()
          ChatInfoManagement(state, actions)
        }
      }
    }
  }
}

@Composable
private fun ChatInfoIdentity(state: ChatInfoState) {
  Column(
    Modifier.fillMaxWidth().padding(start = 12.dp, top = 10.dp, end = 12.dp, bottom = 16.dp),
    horizontalAlignment = Alignment.CenterHorizontally,
  ) {
    ClawAgentAvatar(source = state.agent?.let(::agentAvatarSource), size = 60.dp) {
      val emoji =
        state.agent
          ?.emoji
          ?.trim()
          .orEmpty()
      Box(
        Modifier
          .size(60.dp)
          .clip(CircleShape)
          .background(ClawTheme.colors.userMessageSurface)
          .clearAndSetSemantics {},
        contentAlignment = Alignment.Center,
      ) {
        val mark = with(LocalDensity.current) { 28.dp.toSp() }
        Text(
          emoji.ifEmpty { state.agentName.take(1).uppercase() },
          style = ClawTheme.type.title.copy(fontSize = mark, lineHeight = mark * 1.5f, fontWeight = FontWeight.Bold),
          color = ClawTheme.colors.text,
        )
      }
    }
    Text(
      state.title,
      Modifier.padding(top = 11.dp).semantics { heading() },
      style = ClawTheme.type.title,
      color = ClawTheme.colors.text,
      textAlign = TextAlign.Center,
    )
    Text(
      listOfNotNull(
        if (state.main) nativeString("Main chat") else state.agentName,
        state.folder,
        nativeString("Archived").takeIf { state.archived },
      ).joinToString(" · "),
      Modifier.padding(top = 5.dp),
      style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
      color = ClawTheme.colors.textMuted,
      textAlign = TextAlign.Center,
    )
  }
}

@Composable
private fun ChatInfoControls(
  state: ChatInfoState,
  actions: ChatInfoActions,
) {
  ClawRow(
    icon = ImageVector.vectorResource(R.drawable.ic_symbol_speed),
    title = nativeString("Context"),
    detail = chatInfoContextDetail(state.contextUsage),
    value = chatInfoContextPercent(state.contextUsage),
    onClick = actions.onOpenContext,
  )
  if (!state.main && state.people > 0) {
    ClawRow(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_people),
      title = nativeString("People"),
      value = state.people.toString(),
      onClick = actions.onOpenPeople,
    )
  }
  state.device?.let { device ->
    ClawRow(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_computer),
      title = nativeString("Session device"),
      detail = state.deviceName,
      value = chatDeviceStatus(device, state.connected),
      onClick = actions.onOpenDevice,
    )
  }
  ClawRow(icon = ImageVector.vectorResource(R.drawable.ic_symbol_dashboard), title = nativeString("Dashboard"), onClick = actions.onOpenDashboard)
}

@Composable
private fun ChatInfoCode(
  state: ChatInfoState,
  actions: ChatInfoActions,
) {
  if (state.changes == ChatInfoChanges.None && state.pullRequests.isEmpty()) return
  ClawSectionLabel(nativeString("Code"), Modifier.padding(start = 12.dp, top = 20.dp, end = 12.dp, bottom = 6.dp))
  when (val changes = state.changes) {
    ChatInfoChanges.None -> {}

    ChatInfoChanges.Failed -> {
      ClawStatusStrip(
        text = nativeString("Couldn’t load changes"),
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        actionLabel = nativeString("Retry"),
        onAction = actions.onRetryChanges,
      )
    }

    is ChatInfoChanges.Files -> {
      ClawRow(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_difference),
        title = nativeString("Uncommitted changes"),
        detail = if (changes.count == 1) nativeString("1 file") else nativeString("\${count} files", changes.count),
        onClick = actions.onOpenChanges,
      )
    }
  }
  state.pullRequests.forEach { pullRequest -> ChatPullRequestRow(pullRequest) { actions.onOpenPullRequest(pullRequest) } }
}

@Composable
private fun ChatInfoManagement(
  state: ChatInfoState,
  actions: ChatInfoActions,
) {
  val files = state.canManage && !state.main
  val resets = state.canReset && !state.archived
  if (!files && !resets && !state.canExport) return
  HorizontalDivider(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), color = ClawTheme.colors.border)
  if (state.canExport) {
    ClawRow(icon = ImageVector.vectorResource(R.drawable.ic_symbol_ios_share), title = nativeString("Export chat"), onClick = actions.onExport)
  }
  if (files && !state.archived) {
    ClawRow(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_drive_file_move),
      title = nativeString("Move to folder"),
      value = state.folder ?: nativeString("No folder"),
      onClick = actions.onMove,
    )
  }
  if (files) {
    ClawRow(
      icon = ImageVector.vectorResource(if (state.archived) R.drawable.ic_symbol_unarchive else R.drawable.ic_symbol_archive),
      title = if (state.archived) nativeString("Restore chat") else nativeString("Archive"),
      onClick = { actions.onSetArchived(!state.archived) },
    )
  }
  if (resets) {
    ClawRow(icon = ImageVector.vectorResource(R.drawable.ic_symbol_restart_alt), title = nativeString("Reset chat"), onClick = actions.onReset)
  }
}

internal fun chatInfoContextDetail(usage: ChatContextUsage?): String? {
  val used = usage?.totalTokens?.takeIf { it >= 0 } ?: return null
  val approximate = if (usage.totalTokensFresh == false) "~" else ""
  val total = approximate + formatCompactTokenCount(used).uppercase()
  val limit = usage.contextTokens?.takeIf { it > 0 } ?: return nativeString("\${tokens} tokens", total)
  return nativeString("\${used} of \${limit} tokens", total, formatCompactTokenCount(limit).uppercase())
}

/** Usage can pass the limit, so the number is not capped. Without a limit there is no percentage to show. */
internal fun chatInfoContextPercent(usage: ChatContextUsage?): String? {
  val used = usage?.totalTokens?.takeIf { it >= 0 } ?: return null
  val limit = usage.contextTokens?.takeIf { it > 0 } ?: return null
  val approximate = if (usage.totalTokensFresh == false) "~" else ""
  return approximate + (used * 100.0 / limit).roundToInt() + "%"
}

@Composable
private fun ChatInfoContextSheet(
  viewModel: MainViewModel,
  usage: ChatContextUsage,
  onDismiss: () -> Unit,
) {
  val messages by viewModel.chatMessages.collectAsState()
  ClawSheet(title = nativeString("Context"), onDismissRequest = onDismiss) {
    Box(Modifier.heightIn(max = 480.dp)) { ChatContextPopoverContent(usage, messages) }
  }
}
