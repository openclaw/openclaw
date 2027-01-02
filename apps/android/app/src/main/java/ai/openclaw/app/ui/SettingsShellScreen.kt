package ai.openclaw.app.ui

import ai.openclaw.app.BuildConfig
import ai.openclaw.app.GatewayChannelsSummary
import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewayConnectionProblem
import ai.openclaw.app.GatewayNodesDevicesSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.gatewayConnectionStatusForDisplay
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBarNavigation
import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

@Composable
internal fun SettingsShellScreen(
  viewModel: MainViewModel,
  route: SettingsRoute,
  showSidebarButton: Boolean,
  onOpenSidebar: () -> Unit,
  onRouteChange: (SettingsRoute) -> Unit,
  onOpenTab: (Tab) -> Unit,
  onBack: () -> Unit,
  onOpenCommand: () -> Unit,
) {
  val homeScrollState = rememberScrollState()
  // Detail destinations own their own refreshes; opening an operational page must
  // not start all of the Settings Home subscriptions and requests.
  if (route != SettingsRoute.Home) {
    SettingsDetailScreen(
      viewModel = viewModel,
      route = route,
      onBack = onBack,
      onOpenRoute = onRouteChange,
      onOpenTab = onOpenTab,
      onOpenChat = { onOpenTab(Tab.Chat) },
      onOpenSidebar = onOpenSidebar.takeIf { showSidebarButton },
    )
    return
  }
  val displayName by viewModel.displayName.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gateways by viewModel.pairedGateways.collectAsState()
  val themeMode by viewModel.appearanceThemeMode.collectAsState()
  val gatewayName = settingsGatewayName(viewModel)
  val gatewayState = gatewaySummary(connection)

  SettingsRefreshOnConnect(connection.isConnected) {
    viewModel.refreshNodesDevices()
    viewModel.refreshExecApprovals()
  }

  @Composable
  fun Page(
    page: SettingsRoute,
    @DrawableRes icon: Int,
    detail: String? = null,
    value: String? = null,
  ) = SettingsRow(page.title.resolveNativeTextResource(), icon = ImageVector.vectorResource(icon), detail = detail, value = value, onClick = { onRouteChange(page) })

  SettingsPage(
    title = nativeString("Settings"),
    onBack = onOpenSidebar,
    navigation = if (showSidebarButton) ClawTopBarNavigation.Menu else null,
    navigationModifier = Modifier.testTag("sidebar-open-settings"),
    actions = { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_search), nativeString("Search settings"), onOpenCommand) },
    maxWidth = 940.dp,
    scrollState = homeScrollState,
  ) {
    SettingsGroup {
      SettingsRow(
        title = displayName.ifBlank { "OpenClaw" },
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_account_circle),
        detail = nativeString("Device profile"),
        onClick = { onRouteChange(SettingsRoute.Profile) },
      )
    }
    SettingsColumns {
      SettingsGroup(nativeString("This phone")) {
        Page(SettingsRoute.Appearance, R.drawable.ic_symbol_palette, value = appearanceThemeSummary(themeMode))
        Page(SettingsRoute.Chat, R.drawable.ic_symbol_chat_bubble)
        Page(SettingsRoute.Notifications, R.drawable.ic_symbol_notifications)
        Page(SettingsRoute.Voice, R.drawable.ic_symbol_graphic_eq)
        Page(SettingsRoute.PhoneCapabilities, R.drawable.ic_symbol_verified_user)
        Page(SettingsRoute.General, R.drawable.ic_symbol_tune, detail = nativeString("Language and screen"))
      }
      SettingsGroup(nativeString("OpenClaw")) {
        Page(
          SettingsRoute.Gateway,
          R.drawable.ic_symbol_dns,
          value =
            when {
              connection.isConnected && gatewayState == nativeString("Online and ready") -> gatewayName
              !connection.isConnected && gateways.isEmpty() -> nativeString("Add Gateway")
              !connection.isConnected && connection.statusText.contains("connecting", ignoreCase = true) -> nativeString("Reconnecting")
              gatewayState == nativeString("Not connected") -> nativeString("Offline")
              else -> gatewayState
            },
        )
        Page(
          SettingsRoute.Security,
          R.drawable.ic_symbol_shield,
          detail = nativeString("Commands and device pairing"),
          value = pendingRequestsLabel(securityRequests(viewModel).total),
        )
        SettingsRow(
          title = SettingsRoute.SystemAgent.title.resolveNativeTextResource(),
          detail = nativeString("Check status or fix a connection"),
          leading = { Icon(ImageVector.vectorResource(R.drawable.ic_claw_mark), contentDescription = null, modifier = Modifier.size(24.dp), tint = ClawTheme.colors.text) },
          onClick = { onRouteChange(SettingsRoute.SystemAgent) },
        )
      }
      SettingsGroup(nativeString("Tools")) {
        Page(SettingsRoute.Skills, R.drawable.ic_symbol_bolt)
        Page(SettingsRoute.Plugins, R.drawable.ic_symbol_extension)
      }
      SettingsGroup(nativeString("Configuration")) {
        Page(SettingsRoute.ProvidersModels, R.drawable.ic_symbol_view_in_ar)
        Page(SettingsRoute.Advanced, R.drawable.ic_symbol_settings, detail = nativeString("Channels, diagnostics and workspace"))
      }
      SettingsGroup {
        SettingsRow(
          title = nativeString("Sign out"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_logout),
          detail = nativeString("Return to setup"),
          onClick = { onRouteChange(SettingsRoute.SignOut) },
        )
      }
      SettingsGroup {
        Page(SettingsRoute.About, R.drawable.ic_symbol_info)
      }
    }
    SettingsClosingLine(nativeString("OpenClaw \${BuildConfig.VERSION_NAME} (\${BuildConfig.VERSION_CODE})", BuildConfig.VERSION_NAME, BuildConfig.VERSION_CODE))
  }
}

/** The name people gave the active Gateway, for labels of settings that live there. */
@Composable
internal fun settingsGatewayName(viewModel: MainViewModel): String = namedGateway(viewModel) ?: nativeString("Gateway")

@Composable
internal fun namedGateway(viewModel: MainViewModel): String? {
  val activeId by viewModel.activeGatewayStableId.collectAsState()
  val gateways by viewModel.pairedGateways.collectAsState()
  val serverName by viewModel.serverName.collectAsState()
  return gateways.firstOrNull { it.stableId == activeId }?.displayName?.takeIf(String::isNotBlank)
    ?: serverName?.takeIf(String::isNotBlank)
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
