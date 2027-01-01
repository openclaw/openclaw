package ai.openclaw.app.ui

import ai.openclaw.app.BuildConfig
import ai.openclaw.app.GatewayChannelsSummary
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewayConnectionProblem
import ai.openclaw.app.GatewayNodesDevicesSummary
import ai.openclaw.app.GatewaySummaryState
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.currentAppLanguage
import ai.openclaw.app.gatewayConnectionStatusForDisplay
import ai.openclaw.app.i18n.NativeText
import ai.openclaw.app.i18n.joinedNativeText
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.i18n.verbatimText
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ExitToApp
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun SettingsShellScreen(
  viewModel: MainViewModel,
  route: SettingsRoute,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onRouteChange: (SettingsRoute) -> Unit,
  onBack: () -> Unit,
  onOpenCommand: () -> Unit,
) {
  // Detail destinations own their own refreshes; opening an operational page must
  // not start all of the Settings Home subscriptions and requests.
  if (route != SettingsRoute.Home) {
    SettingsDetailScreen(viewModel = viewModel, route = route, onBack = onBack)
    return
  }
  val displayName by viewModel.displayName.collectAsState()
  val gatewayConnectionDisplay by viewModel.gatewayConnectionDisplay.collectAsState()
  val isConnected = gatewayConnectionDisplay.isConnected
  val models by viewModel.providerModelCatalog.collectAsState()
  val providers by viewModel.modelAuthProviders.collectAsState()
  val notificationForwardingEnabled by viewModel.notificationForwardingEnabled.collectAsState()
  val speakerEnabled by viewModel.speakerEnabled.collectAsState()
  val approvalInbox by viewModel.execApprovalInbox.collectAsState()
  val pendingToolCalls by viewModel.chatPendingToolCalls.collectAsState()
  val nodesDevicesSummary by viewModel.nodesDevicesSummary.collectAsState()
  val channelsState by viewModel.channelsState.collectAsState()
  val appearanceThemeMode by viewModel.appearanceThemeMode.collectAsState()
  val providerRows = providerRows(providers = providers, models = models)
  val readyProviderCount = providerRows.count { it.ready }
  val unknownProviderCount = providerRows.count { it.availability == ProviderAvailability.Unknown }
  val pendingApprovalsCount = approvalInbox.approvals.size + pendingToolCalls.size
  val appLanguage = currentAppLanguage()

  SettingsRefreshOnConnect(isConnected) {
    viewModel.refreshModelCatalog()
    viewModel.refreshProviderModels()
    viewModel.refreshNodesDevices()
    viewModel.refreshChannels()
    viewModel.refreshExecApprovals()
  }

  val settingsRows =
    listOf(
      SettingsRow(
        SettingsRoute.Appearance,
        joinedNativeText(
          separator = " · ",
          parts = listOf(verbatimText(appearanceThemeSummary(appearanceThemeMode)), verbatimText(appLanguage.displayName)),
        ),
      ),
      SettingsRow(SettingsRoute.Voice, if (speakerEnabled) nativeText("Speaker on") else nativeText("Speaker muted")),
      SettingsRow(SettingsRoute.Notifications, if (notificationForwardingEnabled) nativeText("Smart delivery") else nativeText("Off")),
      SettingsRow(SettingsRoute.PhoneCapabilities, nativeText("Permissions and shared capabilities")),
      SettingsRow(SettingsRoute.Gateway, verbatimText(gatewaySummary(gatewayConnectionDisplay)), needsAttention = !isConnected),
      SettingsRow(
        SettingsRoute.NodesDevices,
        if (isConnected) verbatimText(nodesDevicesSummaryText(nodesDevicesSummary)) else nativeText("Connect to manage devices"),
        needsAttention = isConnected && (nodesDevicesSummary.pendingDevices.isNotEmpty() || nodesDevicesSummary.hasNodeCapabilityApprovalPending()),
      ),
      SettingsRow(
        SettingsRoute.Channels,
        if (isConnected) channelsState.summaryText(::channelsSummaryText) else nativeText("Connect to manage channels"),
        needsAttention = isConnected && (channelsState.errorText != null || channelsState.summary?.channels?.any { it.error != null } == true),
      ),
      SettingsRow(
        SettingsRoute.ProvidersModels,
        when {
          !isConnected -> nativeText("Connect to manage providers")
          readyProviderCount > 0 -> nativeText("\$readyProviderCount ready", readyProviderCount)
          unknownProviderCount > 0 -> nativeText("Availability unknown")
          else -> nativeText("Review readiness")
        },
        needsAttention = isConnected && readyProviderCount == 0 && unknownProviderCount == 0,
      ),
      SettingsRow(
        SettingsRoute.Approvals,
        if (isConnected) verbatimText(approvalsSummary(pendingApprovalsCount)) else nativeText("Connect to review approvals"),
        needsAttention = isConnected && pendingApprovalsCount > 0,
      ),
      SettingsRow(SettingsRoute.Health, nativeText("Diagnostics and logs")),
      SettingsRow(SettingsRoute.About, nativeText("Version and update")),
    )

  ClawScaffold(
    contentPadding = PaddingValues(horizontal = ClawTheme.spacing.sm, vertical = ClawTheme.spacing.xxs),
    contentWindowInsets = WindowInsets.safeDrawing,
  ) {
    LazyColumn(
      modifier = Modifier.fillMaxSize(),
      contentPadding = PaddingValues(bottom = ClawTheme.spacing.lg),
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
              modifier = Modifier.testTag("sidebar-open-settings"),
            )
          }
          Text(text = nativeString("Settings"), style = ClawTheme.type.display, color = ClawTheme.colors.text, modifier = Modifier.weight(1f))
          ClawPlainIconButton(icon = Icons.Default.Search, contentDescription = nativeString("Search settings"), onClick = onOpenCommand)
        }
      }
      item {
        SettingsListRow(
          title = verbatimText(displayName.ifBlank { "OpenClaw" }),
          value = nativeText("Device name and identity"),
          icon = SettingsRoute.Profile.icon,
          actionDescription = nativeString("Open profile"),
          onClick = { onRouteChange(SettingsRoute.Profile) },
        )
      }
      item {
        ClawPanel(contentPadding = PaddingValues(horizontal = ClawTheme.spacing.xs)) {
          SettingsListRow(
            title = SettingsRoute.SystemAgent.title,
            value = nativeText("Setup, status, and repair"),
            icon = SettingsRoute.SystemAgent.icon,
            iconTint = ClawTheme.colors.accent,
            onClick = { onRouteChange(SettingsRoute.SystemAgent) },
          )
        }
      }
      settingsSections(settingsRows).forEach { section ->
        item { SettingsSectionTitle(section.title) }
        items(section.rows, key = { it.route }) { row ->
          SettingsListRow(
            title = row.route.title,
            value = row.value,
            icon = row.route.icon,
            needsAttention = row.needsAttention,
            onClick = { onRouteChange(row.route) },
          )
        }
      }
      item { SettingsSectionTitle(nativeText("Account")) }
      item {
        SettingsListRow(
          title = nativeText("Sign Out"),
          value = nativeText("Return to setup"),
          icon = Icons.AutoMirrored.Filled.ExitToApp,
          opensRoute = false,
          onClick = viewModel::returnToGatewaySetup,
        )
      }
      item { SettingsSectionTitle(nativeText("Licenses")) }
      item {
        SettingsListRow(
          title = SettingsRoute.Licenses.title,
          value = verbatimText(""),
          icon = SettingsRoute.Licenses.icon,
          onClick = { onRouteChange(SettingsRoute.Licenses) },
        )
      }
      item {
        Text(
          modifier = Modifier.fillMaxWidth().padding(top = ClawTheme.spacing.lg),
          text = nativeString("OpenClaw \${BuildConfig.VERSION_NAME} (\${BuildConfig.VERSION_CODE})", BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE),
          style = ClawTheme.type.caption,
          color = ClawTheme.colors.textMuted,
          textAlign = TextAlign.Center,
        )
      }
    }
  }
}

internal fun approvalsSummary(count: Int): String =
  when (count) {
    0 -> nativeString("No pending approvals")
    1 -> nativeString("1 pending")
    else -> nativeString("\$count pending", count)
  }

internal fun cronJobsSummary(count: Int): String =
  when (count) {
    0 -> nativeString("No scheduled jobs")
    1 -> nativeString("1 scheduled")
    else -> nativeString("\$count scheduled", count)
  }

private fun <T> GatewaySummaryState<T>.summaryText(format: (T) -> String): NativeText =
  errorText ?: summary?.let { verbatimText(format(it)) }
    ?: if (refreshing) nativeText("Refreshing") else nativeText("Load from gateway")

internal fun nodesDevicesSummaryText(summary: GatewayNodesDevicesSummary): String {
  val online = summary.nodes.count { it.connected }
  val devices = summary.pairedDevices.size
  return when {
    summary.pendingDevices.isNotEmpty() -> nativeString("\${summary.pendingDevices.size} pending", summary.pendingDevices.size)
    summary.hasNodeCapabilityApprovalPending() -> nativeString("Node approval pending")
    summary.nodes.isNotEmpty() -> nativeString("\$online/\${summary.nodes.size} online", online, summary.nodes.size)
    devices > 0 -> nativeString("\$devices paired", devices)
    else -> nativeString("No devices")
  }
}

internal fun GatewayNodesDevicesSummary.hasNodeCapabilityApprovalPending(): Boolean = nodes.any { node -> nodeCapabilityApprovalNeedsUserAction(node.approvalState) }

internal fun channelsSummaryText(summary: GatewayChannelsSummary): String {
  val connected = summary.channels.count { it.connected }
  val issueCount = summary.channels.count { it.error != null }
  return when {
    issueCount == 1 -> nativeString("1 issue")
    issueCount > 1 -> nativeString("\$issueCount issues", issueCount)
    summary.channels.isNotEmpty() -> nativeString("\$connected/\${summary.channels.size} connected", connected, summary.channels.size)
    else -> nativeString("No channels")
  }
}

internal data class SettingsRow(
  val route: SettingsRoute,
  val value: NativeText,
  val needsAttention: Boolean = false,
)

internal data class SettingsSection(
  val title: NativeText,
  val rows: List<SettingsRow>,
)

internal fun settingsSections(rows: List<SettingsRow>): List<SettingsSection> =
  SettingsCategory.entries.filter { it != SettingsCategory.Workspace }.mapNotNull { category ->
    val sectionRows = rows.filter { row -> row.route.category == category }
    if (sectionRows.isEmpty()) null else SettingsSection(title = category.title, rows = sectionRows)
  }

@Composable
private fun SettingsSectionTitle(title: NativeText) {
  Text(
    text = title.resolveNativeTextResource(),
    modifier = Modifier.padding(top = ClawTheme.spacing.lg, bottom = ClawTheme.spacing.xxs, start = 4.dp),
    style = ClawTheme.type.label,
    color = ClawTheme.colors.textMuted,
  )
}

@Composable
private fun SettingsListRow(
  title: NativeText,
  value: NativeText,
  icon: ImageVector,
  needsAttention: Boolean = false,
  opensRoute: Boolean = true,
  iconTint: Color = ClawTheme.colors.textMuted,
  actionDescription: String? = null,
  onClick: () -> Unit,
) {
  val localizedTitle = title.resolveNativeTextResource()
  val subtitle = value.resolveNativeTextResource().takeIf { it.isNotBlank() }
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .heightIn(min = if (subtitle == null) 56.dp else 72.dp)
        .clip(RoundedCornerShape(ClawTheme.radii.row))
        .clickable(role = Role.Button, onClick = onClick)
        .padding(horizontal = 4.dp, vertical = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.sm),
  ) {
    Icon(imageVector = icon, contentDescription = null, modifier = Modifier.size(24.dp), tint = iconTint)
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
      Text(text = localizedTitle, style = ClawTheme.type.body.copy(fontSize = 16.sp, lineHeight = 22.sp), color = ClawTheme.colors.text)
      if (subtitle != null) {
        Text(
          text = subtitle,
          style = ClawTheme.type.caption.copy(fontSize = 13.sp, lineHeight = 18.sp),
          color = if (needsAttention) ClawTheme.colors.warning else ClawTheme.colors.textMuted,
        )
      }
    }
    Icon(
      imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight,
      contentDescription = actionDescription ?: settingsRowDisclosureDescription(localizedTitle, opensRoute = opensRoute),
      modifier = Modifier.size(18.dp),
      tint = ClawTheme.colors.textSubtle,
    )
  }
}

internal fun settingsRowDisclosureDescription(
  localizedTitle: String,
  opensRoute: Boolean,
): String = if (opensRoute) nativeString("Open \${row.title}", localizedTitle) else localizedTitle

internal fun gatewaySummary(
  statusText: String,
  isConnected: Boolean,
  gatewayConnectionProblem: GatewayConnectionProblem? = null,
): String {
  if (isConnected) return if (statusText == "Connected (node offline)") gatewayConnectionStatusForDisplay(statusText) else nativeString("Online and ready")
  val status = statusText.trim().lowercase()
  return when {
    status.contains("connecting") -> nativeString("Connecting...")
    status.contains("pairing") -> nativeString("Waiting for pairing")
    status.contains("auth") || status.contains("device identity") -> gatewayAuthRecoveryLabel(gatewayConnectionProblem) ?: nativeString("Authentication needed")
    status.contains("fingerprint verification timed out") -> nativeString("TLS timed out")
    status.contains("no tls endpoint") -> nativeString("No TLS endpoint")
    status.contains("certificate") || status.contains("tls") -> nativeString("Certificate review needed")
    else -> nativeString("Not connected")
  }
}

internal fun gatewaySummary(display: GatewayConnectionDisplay): String = gatewaySummary(display.statusText, display.isConnected, display.problem)
