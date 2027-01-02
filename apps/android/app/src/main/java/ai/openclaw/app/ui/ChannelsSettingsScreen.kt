package ai.openclaw.app.ui

import ai.openclaw.app.GatewayChannelAccountSummary
import ai.openclaw.app.GatewayChannelSummary
import ai.openclaw.app.GatewayChannelsSummary
import ai.openclaw.app.GatewaySummaryState
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource

@Composable
internal fun ChannelsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val state by viewModel.channelsState.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  ChannelsSettingsScreen(
    state = state,
    isConnected = isConnected,
    gatewayName = rememberActiveGatewayName(viewModel),
    onRefresh = viewModel::refreshChannels,
    onReconnect = viewModel::refreshGatewayConnection,
    onBack = onBack,
  )
}

/** Shows every account of every channel with its own status. */
@Composable
internal fun ChannelsSettingsScreen(
  state: GatewaySummaryState<GatewayChannelsSummary>,
  isConnected: Boolean,
  gatewayName: String,
  onRefresh: () -> Unit,
  onReconnect: () -> Unit,
  onBack: () -> Unit,
) {
  SettingsRefreshOnConnect(isConnected, onRefresh)
  val summary = state.summary

  SettingsPage(
    title = nativeString("Channels"),
    onBack = onBack,
    actions = {
      ClawPlainIconButton(
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
        contentDescription = nativeString("Refresh"),
        onClick = onRefresh,
        enabled = isConnected && !state.refreshing,
      )
    },
  ) {
    when {
      !isConnected -> {
        GatewayOfflineStrip(gatewayName, onRetry = onReconnect)
      }

      summary == null && state.errorText != null -> {
        ClawEmptyState(
          title = state.errorText.resolveNativeTextResource(),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
          status = ClawStatus.Danger,
          action = { ClawSecondaryButton(text = nativeString("Try again"), onClick = onRefresh) },
        )
      }

      summary == null -> {
        ClawLoadingState(nativeString("Loading channels"))
      }

      else -> {
        // An incomplete check still returns useful accounts; keep them beside the warning.
        if (state.errorText != null || summary.partial || summary.warnings.isNotEmpty()) {
          ClawStatusStrip(
            text = nativeString("Some accounts couldn’t be checked."),
            modifier = Modifier.settingsPageStrip(),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
            status = ClawStatus.Danger,
            actionLabel = nativeString("Retry"),
            onAction = onRefresh,
          )
          summary.warnings.firstOrNull { it.isNotBlank() }?.let { SettingsNote(it) }
        }
        if (summary.channels.isEmpty()) {
          ClawEmptyState(title = nativeString("No channels found"))
        } else {
          // Counts from an incomplete check would read as totals.
          if (!summary.partial) {
            SettingsMetrics(
              listOf(
                nativeString("Channels") to summary.channels.size.toString(),
                nativeString("Connected") to summary.channels.count { it.connected }.toString(),
                nativeString("Configured") to summary.channels.count { it.configured }.toString(),
                nativeString("Issues") to summary.channels.count { it.error != null }.toString(),
              ),
            )
          }
          summary.channels.forEach { channel -> key(channel.id) { ChannelAccounts(channel) } }
        }
      }
    }
  }
}

@Composable
private fun ChannelAccounts(channel: GatewayChannelSummary) {
  SettingsGroup(channel.label) {
    if (channel.accounts.isEmpty()) {
      SettingsRow(
        title = nativeString("No accounts"),
        detail = channel.error,
        value = channelStatus(channel.error, channel.connected, channel.running, channel.linked || channel.configured, channel.enabled),
      )
    }
    channel.accounts.forEach { account ->
      key(account.id) {
        SettingsRow(
          title = account.name ?: if (account.id == "default") nativeString("Default account") else account.id,
          detail = accountDetail(account),
          value = channelStatus(account.error, account.connected, account.running, account.linked || account.configured, account.enabled),
        )
      }
    }
  }
}

private fun channelStatus(
  error: String?,
  connected: Boolean,
  running: Boolean,
  ready: Boolean,
  enabled: Boolean,
): String =
  when {
    error != null -> nativeString("Issue")
    connected -> nativeString("Connected")
    running -> nativeString("Running")
    ready -> nativeString("Ready")
    enabled -> nativeString("Setup")
    else -> nativeString("Off")
  }

private fun accountDetail(account: GatewayChannelAccountSummary): String? =
  account.error
    ?: listOfNotNull(
      nativeString("Linked").takeIf { account.linked },
      nativeString("Running").takeIf { account.running && account.connected },
    ).joinToString(" · ").ifEmpty { null }
