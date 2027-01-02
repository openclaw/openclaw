package ai.openclaw.app.ui

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
internal fun AgentsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val agents by viewModel.gatewayAgents.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val ownerAgentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gateways by viewModel.pairedGateways.collectAsState()
  val activeGatewayId by viewModel.activeGatewayStableId.collectAsState()
  val gatewayName = gateways.firstOrNull { it.stableId == activeGatewayId }?.displayName ?: nativeString("Gateway")
  val state = agentPickerState(agents, ownerAgentId ?: defaultAgentId)

  SettingsRefreshOnConnect(connection.isConnected) { viewModel.refreshAgents() }

  Column(Modifier.fillMaxSize().background(ClawTheme.colors.canvas).windowInsetsPadding(WindowInsets.safeDrawing)) {
    ClawTopBar(nativeString("Agents"), onNavigate = onBack)
    Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(start = 8.dp, end = 8.dp, bottom = 12.dp)) {
      if (!connection.isConnected) GatewayConnectionStrip(connection, viewModel::refreshGatewayConnection, viewModel::openGatewaySettings)
      when {
        state.agents.isEmpty() && connection.isConnected -> {
          ClawEmptyState(
            title = nativeString("No agents available"),
            action = { ClawSecondaryButton(nativeString("Refresh"), onClick = viewModel::refreshAgents) },
          )
        }

        state.agents.size == 1 -> {
          AgentRow(state.agents.single(), detail = nativeString("Default agent on \$gateway", gatewayName))
        }

        state.agents.size > 1 -> {
          Text(
            text = nativeString("\$count available on \$gateway", state.agents.size, gatewayName),
            modifier = Modifier.padding(start = 12.dp, top = 10.dp, end = 12.dp, bottom = 4.dp),
            style = ClawTheme.type.caption.copy(fontSize = 14.sp, lineHeight = 20.3.sp),
            color = ClawTheme.colors.textMuted,
          )
          state.agents.forEach { agent ->
            val current = agent.id == state.selectedAgentId
            AgentRow(
              agent = agent,
              detail = nativeString(if (agent.id == defaultAgentId) "Default agent" else "Ready"),
              current = current,
              onClick = { viewModel.openAgentHome(agent.id) }.takeUnless { current },
            )
          }
        }
      }
    }
  }
}

@Composable
private fun AgentRow(
  agent: GatewayAgentSummary,
  detail: String,
  current: Boolean = false,
  onClick: (() -> Unit)? = null,
) {
  ClawRow(
    title = agentPickerName(agent),
    modifier = Modifier.semantics { selected = current },
    detail = detail,
    emphasized = true,
    spacing = 12.dp,
    detailSpacing = 2.dp,
    leading = { AgentPickerAvatar(agent, size = 44) },
    trailing =
      if (current) {
        {
          Icon(
            ImageVector.vectorResource(R.drawable.ic_symbol_check),
            contentDescription = nativeString("Selected agent"),
            modifier = Modifier.size(22.dp),
            tint = ClawTheme.colors.accent,
          )
        }
      } else {
        null
      },
    onClick = onClick,
  )
}

internal fun defaultAgentName(
  agents: List<GatewayAgentSummary>,
  defaultAgentId: String?,
): String {
  val defaultId = defaultAgentId?.trim().orEmpty()
  val agent = agents.firstOrNull { it.id == defaultId } ?: agents.firstOrNull()
  return agent?.name?.takeIf { it.isNotBlank() } ?: agent?.id ?: nativeString("None")
}
