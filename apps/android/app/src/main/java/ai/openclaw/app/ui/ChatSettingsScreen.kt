package ai.openclaw.app.ui

import ai.openclaw.app.ChatDisplayPreference
import ai.openclaw.app.ChatVerbosity
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource

@Composable
internal fun ChatSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val display by viewModel.chatDisplayOptions.collectAsState()
  val wrapCode by viewModel.chatWrapCodeLines.collectAsState()
  val taskProgress by viewModel.chatTaskProgress.enabled.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  val gateways by viewModel.pairedGateways.collectAsState()
  SettingsRefreshOnConnect(connected, viewModel::refreshChatVerbosity)

  SettingsPage(title = SettingsRoute.Chat.title.resolveNativeTextResource(), onBack = onBack) {
    SettingsGroup(nativeString("Display")) {
      SettingsSwitchRow(nativeString("Tool calls"), display.showToolCalls, { viewModel.setChatDisplayPreference(ChatDisplayPreference.ToolCalls, it) })
      SettingsSwitchRow(nativeString("Keep commentary"), display.keepCommentary, { viewModel.setChatDisplayPreference(ChatDisplayPreference.Commentary, it) })
      SettingsSwitchRow(nativeString("Wrap code lines"), wrapCode, viewModel::setChatWrapCodeLines)
      SettingsSwitchRow(nativeString("Task progress"), taskProgress, viewModel::setChatTaskProgressVisible)
    }
    if (connected || gateways.isNotEmpty()) {
      SettingsGroup(nativeString("Messages")) { VerbosityRow(viewModel, connected, onOpenRoute) }
    }
  }
}

@Composable
private fun VerbosityRow(
  viewModel: MainViewModel,
  connected: Boolean,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val state by viewModel.chatVerbosity.collectAsState()
  val name = settingsGatewayName(viewModel)
  val value = state.value
  when {
    !connected -> {
      GatewayOfflineStatus(viewModel) { onOpenRoute(SettingsRoute.Gateway) }
    }

    value != null -> {
      SettingsRow(SettingsRoute.Verbosity.title.resolveNativeTextResource(), detail = name, value = verbosityLabel(value), onClick = { onOpenRoute(SettingsRoute.Verbosity) })
    }

    state.failed -> {
      SettingsStatus {
        ClawStatusStrip(
          text = nativeString("Couldn’t load verbosity"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
          status = ClawStatus.Danger,
          actionLabel = nativeString("Retry"),
          onAction = viewModel::refreshChatVerbosity,
        )
      }
    }

    else -> {
      SettingsStatus { ClawStatusStrip(nativeString("Checking \$gatewayName", name)) }
    }
  }
}

internal fun verbosityLabel(value: ChatVerbosity): String =
  when (value) {
    ChatVerbosity.Off -> nativeString("Off")
    ChatVerbosity.On -> nativeString("On")
    ChatVerbosity.Full -> nativeString("Full")
  }
