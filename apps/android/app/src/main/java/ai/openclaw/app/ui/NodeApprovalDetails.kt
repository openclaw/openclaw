package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/** Node capabilities are approved on the computer that runs the Gateway, so this page only guides. */
@Composable
internal fun NodeApprovalDetails(
  viewModel: MainViewModel,
  nodeId: String,
  onBack: () -> Unit,
) {
  val summary by viewModel.nodesDevicesSummary.collectAsState()
  val errorText by viewModel.nodesDevicesErrorText.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val gatewayName = rememberActiveGatewayName(viewModel)
  val node = summary.nodes.firstOrNull { it.id == nodeId }
  val command = node?.let { gatewayNodeApprovalCommand(it.approvalState) }

  SettingsPage(
    title = nativeString("Node approval"),
    onBack = onBack,
    actions = { NodesDevicesRefresh(viewModel) },
  ) {
    errorText?.let { NodesDevicesError(it, onRetry = viewModel::refreshNodesDevices) }
    when {
      !isConnected -> {
        GatewayOfflineStrip(gatewayName, onRetry = viewModel::refreshGatewayConnection)
      }

      node == null || command == null -> {
        ClawEmptyState(title = nativeString("No pending node requests"))
      }

      else -> {
        SettingsGroup {
          SettingsRow(
            title = pairingDeviceName(node.displayName, node.id),
            icon = ImageVector.vectorResource(deviceIcon(node.displayName, node.deviceFamily, null)),
            detail = listOfNotNull(nativeString("Node"), nodeApprovalLabel(node)).joinToString(" · "),
          )
        }
        SettingsCopy(nativeString("Run this on the computer hosting \$gatewayName:", gatewayName))
        NodeApprovalCommand(command)
        SettingsNote(nativeString("Check the pending node request before approving it on the host."))
      }
    }
  }
}

@Composable
private fun NodeApprovalCommand(command: String) {
  val context = LocalContext.current
  val shape = RoundedCornerShape(ClawTheme.radii.card)
  Row(
    modifier =
      Modifier
        .padding(horizontal = 12.dp, vertical = 8.dp)
        .fillMaxWidth()
        .heightIn(min = 56.dp)
        .background(ClawTheme.colors.codeBg, shape)
        .border(1.dp, ClawTheme.colors.codeBorder, shape)
        .padding(start = 16.dp, top = 4.dp, end = 4.dp, bottom = 4.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    SelectionContainer(Modifier.weight(1f)) {
      Text(command, style = ClawTheme.type.mono.copy(lineHeight = 21.sp), color = ClawTheme.colors.codeText)
    }
    ClawPlainIconButton(
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_copy),
      contentDescription = nativeString("Copy command"),
      onClick = { context.copyTextWithConfirmation("OpenClaw command", command, nativeString("Command copied")) },
      iconSize = 20.dp,
      tint = ClawTheme.colors.textMuted,
    )
  }
}
