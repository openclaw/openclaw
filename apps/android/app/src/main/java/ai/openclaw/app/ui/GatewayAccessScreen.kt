package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.gateway.GatewayRegistryEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSecondaryButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource

/** The current connection in one or two words. Failures keep the specific label the person can act on. */
internal fun currentGatewayState(
  display: GatewayConnectionDisplay,
  operatorAdminScopeAvailable: Boolean,
): String {
  val status = display.statusText.trim().lowercase()
  return when {
    display.isConnected && !operatorAdminScopeAvailable -> nativeString("Limited access")
    display.isConnected && !status.contains("offline") -> nativeString("Connected")
    !display.isConnected && gatewayIsConnecting(display) -> nativeString("Connecting")
    display.problem == null && (status.isEmpty() || status == "offline") -> nativeString("Disconnected")
    else -> gatewayStatusLabel(display)
  }
}

internal fun gatewayIsConnecting(display: GatewayConnectionDisplay): Boolean = !display.isConnected && display.statusText.contains("connecting", ignoreCase = true)

internal fun gatewayAccessLabel(
  isConnected: Boolean,
  operatorAdminScopeAvailable: Boolean,
): String =
  when {
    !isConnected -> nativeString("Unavailable")
    operatorAdminScopeAvailable -> nativeString("Full")
    else -> nativeString("Limited")
  }

/** Pairing again only helps when the person's role allows admin access; older Gateways do not report the role. */
internal fun gatewayLimitedAccessText(roleAllowsAdmin: Boolean?): String =
  when (roleAllowsAdmin) {
    false -> nativeString("Your role on this Gateway does not include admin access. Ask a Gateway admin to change it.")
    true -> nativeString("This phone was paired with limited access. On a secure connection, create a full-access setup code in the web app or with openclaw qr, then enter it here.")
    null -> nativeString("This phone may have been paired with limited access. On a secure connection, create a full-access setup code in the web app or with openclaw qr, then enter it here. If your role is limited, ask a Gateway admin.")
  }

@Composable
internal fun GatewayAccessScreen(
  viewModel: MainViewModel,
  gatewayName: String,
  onReviewPairing: () -> Unit,
  onEnterSetupCode: () -> Unit,
  onDiagnostics: () -> Unit,
  onOpenGateway: () -> Unit,
  onBack: () -> Unit,
) {
  val display by viewModel.gatewayConnectionDisplay.collectAsState()
  val nodeConnected by viewModel.isNodeConnected.collectAsState()
  val adminAvailable by viewModel.operatorAdminScopeAvailable.collectAsState()
  val roleAllowsAdmin by viewModel.operatorRoleAllowsAdmin.collectAsState()
  SettingsPage(
    title = nativeString("Gateway access"),
    onBack = onBack,
    footer = { ClawSecondaryButton(text = nativeString("Open Gateway"), onClick = onOpenGateway) },
  ) {
    SettingsGroup(title = gatewayName) {
      SettingsRow(
        title = nativeString("Operator access"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock),
        value = gatewayAccessLabel(display.isConnected, adminAvailable),
      )
      SettingsRow(
        title = nativeString("Node"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_smartphone),
        value = if (nodeConnected) nativeString("Online") else nativeString("Offline"),
      )
    }
    if (display.isConnected && !adminAvailable) {
      SettingsCopy(gatewayLimitedAccessText(roleAllowsAdmin))
      if (roleAllowsAdmin != false) {
        SettingsRow(title = nativeString("Enter setup code"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_keyboard), onClick = onEnterSetupCode)
      }
    }
    SettingsRow(title = nativeString("Review pairing"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_devices), onClick = onReviewPairing)
    SettingsRow(title = nativeString("Diagnostics"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_troubleshoot), onClick = onDiagnostics)
  }
}

@Composable
internal fun GatewayDetailsScreen(
  viewModel: MainViewModel,
  entry: GatewayRegistryEntry,
  active: Boolean,
  state: String,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val display by viewModel.gatewayConnectionDisplay.collectAsState()
  val nodeConnected by viewModel.isNodeConnected.collectAsState()
  val adminAvailable by viewModel.operatorAdminScopeAvailable.collectAsState()
  val remoteAddress by viewModel.remoteAddress.collectAsState()
  val discoveredGateways by viewModel.gateways.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val instanceId by viewModel.instanceId.collectAsState()
  // Live values describe the current Gateway only; another entry must never borrow them.
  val connected = active && display.isConnected
  SettingsPage(
    title = nativeString("Connection details"),
    onBack = onBack,
    footer = {
      ClawSecondaryButton(
        text = nativeString("Diagnose"),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_troubleshoot),
        onClick = {
          copyGatewayDiagnosticsReport(
            context = context,
            screen = "gateway settings",
            gatewayAddress = remoteAddress?.trim()?.takeIf { active && it.isNotEmpty() } ?: entry.address,
            statusText = if (active) gatewayStatusLabel(display) else state,
          )
        },
      )
    },
  ) {
    SettingsGroup(title = entry.displayName) {
      SettingsRow(title = nativeString("Connection"), value = state)
      SettingsRow(
        title = nativeString("Node"),
        value =
          when {
            !active -> nativeString("Unavailable")
            nodeConnected -> nativeString("Online")
            else -> nativeString("Offline")
          },
      )
      SettingsRow(title = nativeString("Access"), value = gatewayAccessLabel(connected, adminAvailable))
      SettingsRow(title = nativeString("Address"), detail = savedGatewayAddress(entry))
      SettingsRow(title = nativeString("Gateways found"), value = discoveredGateways.size.toString())
    }
    if (connected) {
      SettingsGroup(title = nativeString("Agents")) {
        SettingsRow(title = nativeString("Default agent"), value = defaultAgentName(agents, defaultAgentId))
        SettingsRow(title = nativeString("Agents"), value = agents.size.toString())
      }
    }
    SettingsGroup {
      SettingsRow(
        title = nativeString("Phone instance ID"),
        detail = instanceId,
        onClick = { context.copyTextWithConfirmation("OpenClaw instance ID", instanceId, nativeString("Phone instance ID copied")) },
      )
    }
  }
}
