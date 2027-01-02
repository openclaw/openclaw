package ai.openclaw.app.ui

import ai.openclaw.app.GatewayAgentSummary
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatSessionEntry
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawTextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import java.util.Locale

internal data class NotificationDestination(
  val sessionKey: String?,
  val title: String,
  val agentName: String?,
)

/**
 * The main session first, then every other conversation. A saved conversation that is no longer listed stays
 * visible by its key, so the current choice is never hidden.
 */
internal fun notificationDestinations(
  sessions: List<ChatSessionEntry>,
  agents: List<GatewayAgentSummary>,
  defaultAgentId: String?,
  selectedKey: String?,
): List<NotificationDestination> {
  val main = NotificationDestination(sessionKey = null, title = nativeString("Main session"), agentName = null)
  val listed =
    sessions
      .filterNot { session ->
        val agentId = resolveAgentIdFromMainSessionKey(session.key)
        session.key != selectedKey && isHomeSession(session.key, session) && (agentId == null || agentId == (defaultAgentId ?: "main"))
      }.map { session ->
        val agentId = resolveAgentIdFromMainSessionKey(session.key)
        NotificationDestination(
          sessionKey = session.key,
          title =
            sessionPresentationTitle(session) {
              if (isHomeSession(session.key, session)) main.title else subagentTitle(session.key) ?: session.key
            },
          agentName = agents.firstOrNull { it.id == agentId }?.let(::agentPickerName) ?: agentId,
        )
      }
  val missing = selectedKey?.takeIf { key -> listed.none { it.sessionKey == key } }?.let { NotificationDestination(sessionKey = it, title = it, agentName = null) }
  return listOf(main) + listOfNotNull(missing) + listed
}

private fun subagentTitle(key: String): String? {
  val token = key.substringAfterLast(':')
  if (":subagent:" !in key || !uuidPattern.matches(token)) return null
  val shortId = token.take(8).uppercase(Locale.ROOT)
  return nativeString("Subagent · \$shortId", shortId)
}

private val uuidPattern = Regex("[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")

@Composable
private fun rememberNotificationDestinations(
  viewModel: MainViewModel,
  selectedKey: String?,
): List<NotificationDestination> {
  val sessions by viewModel.chatSessions.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val defaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  return remember(sessions, agents, defaultAgentId, selectedKey) { notificationDestinations(sessions, agents, defaultAgentId, selectedKey) }
}

@Composable
internal fun NotificationDestinationRow(
  viewModel: MainViewModel,
  onClick: () -> Unit,
) {
  val gatewayName = rememberActiveGatewayName(viewModel)
  val gatewayId by viewModel.activeGatewayStableId.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val savedKey = remember(gatewayId) { viewModel.notificationForwardingSessionKey() }
  val destinations = rememberNotificationDestinations(viewModel, savedKey)
  if (!isConnected) {
    GatewayOfflineStrip(gatewayName, onRetry = viewModel::refreshGatewayConnection, inGroup = true)
  }
  if (isConnected || savedKey != null) {
    SettingsRow(
      title = nativeString("Send alerts to"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_chat),
      detail = gatewayName,
      value = destinations.first { it.sessionKey == savedKey }.title,
      onClick = onClick,
    )
  }
}

/** Nothing is saved until Done, and a choice made for one Gateway is discarded if the active Gateway changes. */
@Composable
internal fun NotificationDestinationPage(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val gatewayId by viewModel.activeGatewayStableId.collectAsState()
  key(gatewayId) {
    val gatewayName = rememberActiveGatewayName(viewModel)
    val isConnected by viewModel.isConnected.collectAsState()
    val savedKey = remember { viewModel.notificationForwardingSessionKey() }
    var selectedKey by rememberSaveable(gatewayId, isConnected) { mutableStateOf(savedKey) }
    val destinations = rememberNotificationDestinations(viewModel, savedKey)
    SettingsPage(
      title = nativeString("Send alerts to"),
      onBack = onBack,
      actions = {
        ClawPlainIconButton(
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
          contentDescription = nativeString("Refresh"),
          onClick = { viewModel.refreshChatSessions() },
          enabled = isConnected,
        )
        if (isConnected || savedKey != null) {
          ClawTextButton(
            text = nativeString("Done"),
            onClick = {
              if (viewModel.activeGatewayStableId.value == gatewayId) viewModel.setNotificationForwardingSessionKey(selectedKey)
              onBack()
            },
          )
        }
      },
    ) {
      if (!isConnected) GatewayOfflineStrip(gatewayName, onRetry = viewModel::refreshGatewayConnection)
      when {
        destinations.size == 1 -> {
          ClawEmptyState(title = nativeString("No chats available"))
        }

        else -> {
          SettingsGroup(gatewayName, exclusive = true) {
            destinations.forEach { destination ->
              if (!isConnected && destination.sessionKey != null && destination.sessionKey != savedKey) return@forEach
              key(destination.sessionKey) {
                SettingsRadioRow(
                  title = destination.title,
                  selected = destination.sessionKey == selectedKey,
                  onClick = { selectedKey = destination.sessionKey },
                  detail = destination.agentName,
                )
              }
            }
          }
        }
      }
    }
  }
}
