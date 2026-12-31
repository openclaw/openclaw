package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource

/** Requests on the connected Gateway that wait for a person, kept apart by the page that resolves them. */
internal data class SecurityRequests(
  val commands: Int = 0,
  val pairings: Int = 0,
) {
  val total: Int get() = commands + pairings
}

/** Counts nothing while disconnected, because the last known requests may already be resolved. */
@Composable
internal fun securityRequests(viewModel: MainViewModel): SecurityRequests {
  val connected by viewModel.isConnected.collectAsState()
  val inbox by viewModel.execApprovalInbox.collectAsState()
  val devices by viewModel.nodesDevicesSummary.collectAsState()
  if (!connected) return SecurityRequests()
  val nodeAccess = devices.nodes.count { nodeCapabilityApprovalNeedsUserAction(it.approvalState) }
  return SecurityRequests(commands = inbox.approvals.size, pairings = devices.pendingDevices.size + nodeAccess)
}

internal fun pendingRequestsLabel(count: Int): String? =
  when (count) {
    0 -> null
    1 -> nativeString("1 pending")
    else -> nativeString("\$count pending", count)
  }

@Composable
internal fun SecuritySettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val connected by viewModel.isConnected.collectAsState()
  val requests = securityRequests(viewModel)
  SettingsRefreshOnConnect(connected) {
    viewModel.refreshExecApprovals()
    viewModel.refreshNodesDevices()
  }
  SettingsPage(title = SettingsRoute.Security.title.resolveNativeTextResource(), onBack = onBack) {
    SettingsGroup(settingsGatewayName(viewModel)) {
      SettingsRow(
        title = SettingsRoute.Approvals.title.resolveNativeTextResource(),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_fact_check),
        value = pendingRequestsLabel(requests.commands),
        onClick = { onOpenRoute(SettingsRoute.Approvals) },
      )
      SettingsRow(
        title = SettingsRoute.NodesDevices.title.resolveNativeTextResource(),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_devices),
        detail = nativeString("Pairing"),
        value = pendingRequestsLabel(requests.pairings),
        onClick = { onOpenRoute(SettingsRoute.NodesDevices) },
      )
    }
  }
}
