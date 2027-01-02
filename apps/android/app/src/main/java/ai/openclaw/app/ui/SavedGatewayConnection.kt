package ai.openclaw.app.ui

import ai.openclaw.app.HomeDestination
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource

/** The saved connection on one page. Losing it never closes the chats already on this phone. */
@Composable
internal fun SavedGatewayConnectionScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val gateways by viewModel.pairedGateways.collectAsState()
  val activeStableId by viewModel.activeGatewayStableId.collectAsState()
  val display by viewModel.gatewayConnectionDisplay.collectAsState()
  val nodeConnected by viewModel.isNodeConnected.collectAsState()
  var showSettings by rememberSaveable { mutableStateOf(false) }
  if (showSettings) {
    GatewaySettingsScreen(viewModel = viewModel, onBack = { showSettings = false })
    return
  }
  val entry = gateways.firstOrNull { it.stableId == activeStableId }
  if (entry == null) {
    ConnectPage(
      title = nativeString("Gateway"),
      onBack = onBack,
      primary = {
        ClawPrimaryButton(text = nativeString("Add Gateway"), onClick = { viewModel.openGatewayAddition() }, modifier = it, icon = ImageVector.vectorResource(R.drawable.ic_symbol_add))
      },
    ) {
      ConnectHeading(ImageVector.vectorResource(R.drawable.ic_symbol_computer), nativeString("No Gateway connected"))
    }
    return
  }

  // Status from an attempt at another Gateway says nothing about this one.
  val ownStatus = display.targetStableId == null || display.targetStableId == entry.stableId
  val connected = ownStatus && display.isConnected
  val connecting = ownStatus && gatewayIsConnecting(display)
  val name = entry.displayName
  val problem = display.problem.takeIf { ownStatus }
  // Offline is only the whole story when nothing more specific stopped the connection.
  val cause = gatewayIssueCause(problem).takeIf { it != GatewayIssueCause.Unknown && it != GatewayIssueCause.Unreachable }
  val needsUpdate = cause == GatewayIssueCause.UpdateGateway || cause == GatewayIssueCause.UpdateApp || cause == GatewayIssueCause.UpdateBoth
  ConnectPage(
    title = nativeString("Connection"),
    onBack = onBack,
    secondary =
      if (connected || connecting) {
        null
      } else {
        { ClawTextButton(text = if (needsUpdate) nativeString("Retry after update") else nativeString("Reconnect"), onClick = viewModel::refreshGatewayConnection, modifier = it) }
      },
    primary = { ClawPrimaryButton(text = nativeString("Open chat"), onClick = { viewModel.requestHomeDestination(HomeDestination.Chat) }, modifier = it) },
  ) {
    when {
      connected -> ConnectHeading(ImageVector.vectorResource(R.drawable.ic_symbol_check_circle), nativeString("Connected to \$gatewayName", name))
      connecting -> ConnectHeading(null, nativeString("Reconnecting to \$gatewayName", name), nativeString("You can still read saved chats."))
      cause != null -> ConnectHeading(ImageVector.vectorResource(gatewayIssueIcon(cause)), gatewayIssueTitle(cause, name), gatewayIssueBody(cause, name, problem))
      else -> ConnectHeading(ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off), nativeString("\$gatewayName is offline", name), nativeString("You can still read saved chats."))
    }
    if (!connected) {
      if (!connecting && cause != null) ConnectNote(nativeString("You can still read saved chats."))
      ClawRow(nativeString("Gateway settings"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_settings), onClick = { showSettings = true })
      val status = if (ownStatus) gatewayStatusLabel(display) else nativeString("Disconnected")
      ConnectDetails(
        summary = "${savedGatewayAddress(entry)} · $status",
        report = gatewayRecoveryDiagnosticText(status, name, operatorConnected = false, nodeConnected = nodeConnected, gatewayPairingCanContinue = false, gatewayConnectionProblem = problem),
      )
    }
  }
}
