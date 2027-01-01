package ai.openclaw.app.ui

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.GatewayChannelsSummary
import ai.openclaw.app.GatewayNodesDevicesSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.chat.isSessionRunActive
import ai.openclaw.app.firstGraphemeOrNull
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowValue
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import android.text.format.DateFormat
import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale

private const val OVERVIEW_SESSION_LIMIT = 3

@Composable
internal fun OverviewScreen(
  viewModel: MainViewModel,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onOpenTab: (Tab) -> Unit,
  onOpenSessions: (SessionFilter) -> Unit,
  onOpenSession: (ChatSessionEntry) -> Unit,
  onOpenSettingsRoute: (SettingsRoute) -> Unit,
  onOpenCommand: () -> Unit,
) {
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val connected = connection.isConnected
  val gateways by viewModel.pairedGateways.collectAsState()
  val activeGatewayId by viewModel.activeGatewayStableId.collectAsState()
  val creating by viewModel.chatSessionCreating.collectAsState()
  val configured = connected || gateways.isNotEmpty()
  val gatewayName = gateways.firstOrNull { it.stableId == activeGatewayId }?.displayName ?: nativeString("Gateway")

  SettingsRefreshOnConnect(connected) {
    viewModel.refreshChatSessions(limit = 20)
    viewModel.refreshAgents()
    viewModel.refreshModelCatalog()
    viewModel.refreshProviderModels()
    viewModel.refreshCronJobs()
    viewModel.refreshNodesDevices()
    viewModel.refreshChannels()
    viewModel.refreshExecApprovals()
  }

  Box(Modifier.fillMaxSize().background(ClawTheme.colors.canvas).windowInsetsPadding(WindowInsets.safeDrawing)) {
    Column(Modifier.fillMaxSize()) {
      ClawTopBar(
        title = nativeString("Overview"),
        navigation = ClawTopBarNavigation.Menu.takeIf { showSidebarButton },
        onNavigate = onOpenSidebar,
        navigationModifier = Modifier.testTag("sidebar-open-overview"),
      ) {
        if (configured) {
          ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_search), nativeString("Search"), onOpenCommand)
          ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_settings), nativeString("Settings"), { onOpenSettingsRoute(SettingsRoute.Home) })
        }
      }
      BoxWithConstraints(
        Modifier
          .weight(1f)
          .fillMaxWidth()
          .verticalScroll(rememberScrollState())
          .padding(start = 8.dp, end = 8.dp, bottom = if (configured) 106.dp else 12.dp),
        contentAlignment = Alignment.TopCenter,
      ) {
        val twoColumns = maxWidth >= 600.dp
        Column(Modifier.widthIn(max = 780.dp).fillMaxWidth()) {
          when {
            !configured -> {
              ClawEmptyState(
                title = nativeString("No Gateway"),
                modifier = Modifier.heightIn(min = 350.dp),
                icon = ImageVector.vectorResource(R.drawable.ic_symbol_dns),
                action = { ClawSecondaryButton(nativeString("Add Gateway"), onClick = { onOpenSettingsRoute(SettingsRoute.Gateway) }) },
              )
            }

            !connected -> {
              GatewayConnectionStrip(connection, viewModel::refreshGatewayConnection) { onOpenSettingsRoute(SettingsRoute.Gateway) }
              ClawRow(
                title = gatewayName,
                detail = nativeString("Gateway settings"),
                icon = ImageVector.vectorResource(R.drawable.ic_symbol_dns),
                emphasized = true,
                spacing = 12.dp,
                onClick = { onOpenSettingsRoute(SettingsRoute.Gateway) },
              )
              OverviewSessions(viewModel, nativeString("Saved sessions"), onOpenSession) { onOpenSessions(SessionFilter.Recent) }
            }

            else -> {
              OverviewAgentCard(viewModel, onOpenTab, onOpenActivity = { onOpenSessions(SessionFilter.Activity) }, onOpenSettingsRoute)
              val activity: @Composable ColumnScope.() -> Unit = {
                OverviewSessions(viewModel, nativeString("Recent sessions"), onOpenSession) { onOpenSessions(SessionFilter.Recent) }
                OverviewWorkspace(viewModel, onOpenTab, onOpenSettingsRoute)
              }
              val gateway: @Composable ColumnScope.() -> Unit = { OverviewGateway(viewModel, gatewayName, onOpenSettingsRoute) }
              if (twoColumns) {
                Row(horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                  Column(Modifier.weight(1f), content = activity)
                  Column(Modifier.weight(1f), content = gateway)
                }
              } else {
                activity()
                gateway()
              }
            }
          }
        }
      }
    }
    if (configured) {
      Box(
        Modifier
          .align(Alignment.BottomCenter)
          .fillMaxWidth()
          .background(Brush.verticalGradient(listOf(ClawTheme.colors.canvas.copy(alpha = 0f), ClawTheme.colors.canvas)))
          .padding(start = 16.dp, top = 14.dp, end = 16.dp, bottom = 16.dp),
        contentAlignment = Alignment.CenterEnd,
      ) {
        NewChatButton(
          creating = creating,
          onClick = {
            viewModel.startNewChat(worktree = false)
            onOpenTab(Tab.Chat)
          },
          modifier = Modifier.floatingShadow(RoundedCornerShape(ClawTheme.radii.card)).background(ClawTheme.colors.canvas, RoundedCornerShape(ClawTheme.radii.card)),
          horizontalPadding = 18.dp,
          minHeight = 56.dp,
        )
      }
    }
  }
}

@Composable
private fun OverviewAgentCard(
  viewModel: MainViewModel,
  onOpenTab: (Tab) -> Unit,
  onOpenActivity: () -> Unit,
  onOpenSettingsRoute: (SettingsRoute) -> Unit,
) {
  val agents by viewModel.gatewayAgents.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val ownerAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val sessions by viewModel.chatSessions.collectAsState()
  val state = agentPickerState(agents, ownerAgentId ?: defaultAgentId)
  val agent = state.selected ?: GatewayAgentSummary(id = state.selectedAgentId ?: "main", name = null, emoji = null)
  val name = agentPickerName(agent)
  val runs = sessions.count { isSessionRunActive(it.hasActiveRun, it.status) }
  val openMain = {
    viewModel.openAgentHome(agent.id)
    onOpenTab(Tab.Chat)
  }
  Row(
    modifier =
      Modifier
        .padding(start = 6.dp, top = 6.dp, end = 6.dp, bottom = 12.dp)
        .fillMaxWidth()
        .clip(RoundedCornerShape(ClawTheme.radii.panel))
        .background(ClawTheme.colors.surface)
        .padding(start = 4.dp, top = 4.dp, end = 10.dp, bottom = 4.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    ClawRow(
      title = name,
      modifier = Modifier.weight(1f),
      detail =
        when (runs) {
          0 -> nativeString("Ready")
          1 -> nativeString("1 active run")
          else -> nativeString("\$count active runs", runs)
        },
      emphasized = true,
      spacing = 12.dp,
      detailSpacing = 2.dp,
      leading = { AgentPickerAvatar(agent, size = 44) },
      onClick = { if (runs > 0) onOpenActivity() else onOpenSettingsRoute(SettingsRoute.Agents) },
    )
    ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_chat_bubble_outline), nativeString("Open \$agent’s main chat", name), openMain)
  }
}

@Composable
private fun OverviewSessions(
  viewModel: MainViewModel,
  title: String,
  onOpenSession: (ChatSessionEntry) -> Unit,
  onViewAll: () -> Unit,
) {
  val sessions by viewModel.chatSessions.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val rosterRead by viewModel.sessionRosterRead.collectAsState()
  val questions by viewModel.chatQuestions.collectAsState()
  val approvals by viewModel.execApprovalInbox.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val ownerAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val gatewayId by viewModel.activeGatewayStableId.collectAsState()
  val requests =
    remember(questions, approvals, defaultAgentId, ownerAgentId, gatewayId) {
      SessionRequests(sidebarAttentionRequests(questions, approvals.approvals, defaultAgentId), ownerAgentId ?: defaultAgentId, gatewayId)
    }
  var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
  LaunchedEffect(sessions) { nowMs = System.currentTimeMillis() }
  val use24Hour = DateFormat.is24HourFormat(LocalContext.current)
  val recent = overviewRecentSessions(sessions, nowMs)

  ClawSectionLabel(
    title = title,
    modifier = Modifier.heightIn(min = 52.dp).padding(start = 12.dp, top = 4.dp),
    action =
      if (recent.isNotEmpty()) {
        { ClawTextButton(nativeString("View all"), onClick = onViewAll) }
      } else {
        null
      },
  )
  when {
    recent.isNotEmpty() -> {
      recent.forEach { session ->
        val request = requests.of(session)
        val signal = session.signal(request != null || session.declaresAttention(nowMs))
        ClawRow(
          title = sessionPresentationTitle(session) { nativeString("Main chat") },
          detail = request?.status ?: signal?.let(::sessionSignalLabel) ?: sessionDetail(session, request = null, nowMs = nowMs).takeIf(String::isNotEmpty),
          value = session.activityAtMs?.let { sessionTimeLabel(it, nowMs, use24Hour) },
          emphasized = true,
          spacing = 12.dp,
          detailSpacing = 2.dp,
          onClick = { onOpenSession(session) },
        )
      }
    }

    connection.isConnected && sessions.isEmpty() && rosterRead == null -> {
      ClawLoadingState(nativeString("Loading sessions"))
    }

    connection.isConnected && sessions.isEmpty() && rosterRead == false -> {
      ClawEmptyState(
        title = nativeString("Couldn’t load sessions"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
        action = { ClawSecondaryButton(nativeString("Try again"), onClick = viewModel::refreshCurrentChatSessionWindow) },
      )
    }

    else -> {
      Text(
        text = nativeString("No sessions yet"),
        modifier = Modifier.padding(12.dp),
        style = ClawTheme.type.caption.copy(fontSize = 14.sp, lineHeight = 20.3.sp),
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

@Composable
private fun OverviewWorkspace(
  viewModel: MainViewModel,
  onOpenTab: (Tab) -> Unit,
  onOpenSettingsRoute: (SettingsRoute) -> Unit,
) {
  val cron by viewModel.cronStatus.collectAsState()
  OverviewSectionLabel(nativeString("Workspace"))
  OverviewLink(nativeString("Automations"), R.drawable.ic_symbol_schedule, cron.jobs.toString()) { onOpenSettingsRoute(SettingsRoute.CronJobs) }
  OverviewLink(nativeString("Files"), R.drawable.ic_symbol_folder) { onOpenTab(Tab.Files) }
  OverviewLink(nativeString("Talk settings"), R.drawable.ic_symbol_tune) { onOpenSettingsRoute(SettingsRoute.Voice) }
}

@Composable
private fun OverviewGateway(
  viewModel: MainViewModel,
  gatewayName: String,
  onOpenSettingsRoute: (SettingsRoute) -> Unit,
) {
  val nodes by viewModel.nodesDevicesSummary.collectAsState()
  val approvals by viewModel.execApprovalInbox.collectAsState()
  val toolCalls by viewModel.chatPendingToolCalls.collectAsState()
  val channels by viewModel.channelsState.collectAsState()
  val models by viewModel.providerModelCatalog.collectAsState()
  val providers by viewModel.modelAuthProviders.collectAsState()
  val providerRows = providerRows(providers = providers, models = models)
  OverviewSectionLabel(nativeString("Gateway"))
  OverviewLink(gatewayName, R.drawable.ic_symbol_dns, nativeString("Online"), ClawStatus.Success) { onOpenSettingsRoute(SettingsRoute.Gateway) }
  overviewGatewayLinks(
    nodes = nodes,
    pendingApprovals = approvals.approvals.size + toolCalls.size,
    channels = channels.summary,
    providersMissing = providerRows.none { it.ready || it.availability == ProviderAvailability.Unknown },
  ).forEach { link -> OverviewLink(link.title, link.icon, link.value, link.status) { onOpenSettingsRoute(link.route) } }
}

@Composable
private fun OverviewSectionLabel(title: String) = ClawSectionLabel(title, Modifier.padding(start = 12.dp, top = 20.dp, end = 12.dp, bottom = 6.dp))

@Composable
private fun OverviewLink(
  title: String,
  @DrawableRes icon: Int,
  value: String? = null,
  status: ClawStatus = ClawStatus.Neutral,
  onClick: () -> Unit,
) {
  ClawRow(
    title = title,
    icon = ImageVector.vectorResource(icon),
    emphasized = true,
    spacing = 12.dp,
    trailing =
      value?.let {
        {
          ClawRowValue(
            it,
            color =
              when (status) {
                ClawStatus.Success -> ClawTheme.colors.success
                ClawStatus.Warning -> ClawTheme.colors.warning
                else -> ClawTheme.colors.textMuted
              },
          )
        }
      },
    onClick = onClick,
  )
}

internal data class OverviewGatewayLink(
  val title: String,
  @param:DrawableRes val icon: Int,
  val value: String?,
  val status: ClawStatus,
  val route: SettingsRoute,
)

internal fun overviewGatewayLinks(
  nodes: GatewayNodesDevicesSummary,
  pendingApprovals: Int,
  channels: GatewayChannelsSummary?,
  providersMissing: Boolean,
): List<OverviewGatewayLink> {
  val online = nodes.nodes.count { it.connected }
  val reviewNodes = nodes.pendingDevices.isNotEmpty() || nodes.hasNodeCapabilityApprovalPending()
  val channelFailed = channels?.channels?.any { it.error != null } == true

  fun status(attention: Boolean) = if (attention) ClawStatus.Warning else ClawStatus.Neutral
  return listOf(
    OverviewGatewayLink(
      title = nativeString("Nodes"),
      icon = R.drawable.ic_symbol_devices,
      value =
        when {
          reviewNodes -> nativeString("Needs review")
          online == nodes.nodes.size -> nativeString("\$online online", online)
          else -> nativeString("\$online of \$count online", online, nodes.nodes.size)
        },
      status = status(reviewNodes),
      route = SettingsRoute.NodesDevices,
    ),
    OverviewGatewayLink(
      title = nativeString("Approvals"),
      icon = R.drawable.ic_symbol_approval,
      value = if (pendingApprovals > 0) nativeString("\$count pending", pendingApprovals) else "0",
      status = ClawStatus.Neutral,
      route = SettingsRoute.Approvals,
    ),
    OverviewGatewayLink(
      title = nativeString("Channels"),
      icon = R.drawable.ic_symbol_forum,
      value = nativeString("Needs attention").takeIf { channelFailed },
      status = status(channelFailed),
      route = SettingsRoute.Channels,
    ),
    OverviewGatewayLink(
      title = nativeString("Providers and models"),
      icon = R.drawable.ic_symbol_deployed_code,
      value = nativeString("None ready").takeIf { providersMissing },
      status = status(providersMissing),
      route = SettingsRoute.ProvidersModels,
    ),
  )
}

internal fun overviewRecentSessions(
  sessions: List<ChatSessionEntry>,
  nowMs: Long = System.currentTimeMillis(),
): List<ChatSessionEntry> {
  val visibleSessions = sessions.filter { isSessionVisibleInNavigation(it, currentSessionKey = "", nowMs) && !isHomeSession(it.key, it) }
  val parentByKey = navigationParentLinks(visibleSessions)
  val threadActivity = mutableMapOf<String, Long>()
  visibleSessions.forEach { session ->
    val activity = session.lastActivityAt ?: session.updatedAtMs ?: Long.MIN_VALUE
    var root = session.key
    while (true) root = parentByKey[root] ?: break
    threadActivity[root] = maxOf(threadActivity[root] ?: Long.MIN_VALUE, activity)
  }
  return visibleSessions
    .filter { it.key !in parentByKey }
    .sortedWith(
      compareByDescending<ChatSessionEntry> { threadActivity[it.key] ?: Long.MIN_VALUE }
        .thenByDescending { it.lastActivityAt ?: it.updatedAtMs ?: Long.MIN_VALUE }
        .thenBy { it.key },
    ).distinctBy(ChatSessionEntry::key)
    .take(OVERVIEW_SESSION_LIMIT)
}

internal fun localizedUppercase(
  value: String,
  languageTag: String?,
  fallbackLocale: Locale = Locale.getDefault(),
): String = value.uppercase(languageTag?.let(Locale::forLanguageTag) ?: fallbackLocale)

internal fun localizedInitial(
  value: String,
  languageTag: String?,
  fallbackLocale: Locale = Locale.getDefault(),
): String? = value.firstGraphemeOrNull()?.let { localizedUppercase(it, languageTag, fallbackLocale) }

private val sessionSourceLabels =
  mapOf(
    "cron" to "Cron",
    "discord" to "Discord",
    "guildchat" to "Guildchat",
    "imessage" to "iMessage",
    "matrix" to "Matrix",
    "slack" to "Slack",
    "telegram" to "Telegram",
    "whatsapp" to "WhatsApp",
    "workspace" to "Workspace",
  )

internal fun sessionSourceLabel(
  sessionKey: String,
  channelsSummary: GatewayChannelsSummary? = null,
): String {
  val normalized = sessionKey.trim()
  val scopedKey =
    if (normalized.startsWith("agent:", ignoreCase = true)) {
      normalized.substringAfter(':', missingDelimiterValue = "").substringAfter(':', missingDelimiterValue = "")
    } else {
      normalized
    }
  if (!scopedKey.contains(':') && !scopedKey.contains('#')) return nativeString("OpenClaw")
  val source = scopedKey.substringBefore(':').substringBefore('#').lowercase()
  val channelLabel =
    channelsSummary
      ?.channels
      ?.firstOrNull { channel ->
        channel.id.equals(source, ignoreCase = true)
      }?.label
      ?.takeIf { it.isNotBlank() }
  if (channelLabel != null) return channelLabel
  return nativeString(sessionSourceLabels[source] ?: "OpenClaw")
}
