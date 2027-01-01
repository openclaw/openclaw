package ai.openclaw.app.ui

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawAgentAvatar
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawListPanel
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusPill
import ai.openclaw.app.ui.design.ClawTextBadge
import ai.openclaw.app.ui.design.agentAvatarSource
import ai.openclaw.app.ui.design.badgeInitials
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.unit.dp

@Composable
internal fun AgentsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val agents by viewModel.gatewayAgents.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()

  SettingsRefreshOnConnect(isConnected) { viewModel.refreshAgents() }

  SettingsDetailFrame(subtitle = nativeString("Choose and inspect the assistants available on this gateway."), route = SettingsRoute.Agents, onBack = onBack) {
    SettingsMetricPanel(
      rows =
        listOf(
          SettingsMetric(nativeString("Available"), agents.size.toString()),
          SettingsMetric(nativeString("Default"), defaultAgentName(agents, defaultAgentId)),
        ),
    )
    when {
      !isConnected -> {
        SettingsMessagePanel(text = nativeString("Connect the gateway to load agents."))
      }

      agents.isEmpty() -> {
        SettingsMessagePanel(text = nativeString("No agents loaded yet."))
      }

      else -> {
        ClawListPanel(items = agents) { agent ->
          AgentListRow(agent = agent, isDefault = agent.id == defaultAgentId)
        }
      }
    }
  }
}

@Composable
private fun AgentListRow(
  agent: GatewayAgentSummary,
  isDefault: Boolean,
) {
  ClawListItem(
    title = agent.name?.takeIf { it.isNotBlank() } ?: agent.id,
    subtitle = if (isDefault) nativeString("Default assistant") else nativeString("Ready"),
    leading = {
      ClawAgentAvatar(source = agentAvatarSource(agent), size = 30.dp) {
        ClawTextBadge(text = agentBadge(agent))
      }
    },
    trailing = { ClawStatusPill(text = if (isDefault) nativeString("Default") else nativeString("Ready"), status = ClawStatus.Success) },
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

private fun agentBadge(agent: GatewayAgentSummary): String =
  agent.emoji?.trim()?.takeIf { it.isNotEmpty() }
    ?: badgeInitials(agent.name?.takeIf { it.isNotBlank() } ?: agent.id, fallback = "A")
