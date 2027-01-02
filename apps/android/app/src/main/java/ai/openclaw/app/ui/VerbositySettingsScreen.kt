package ai.openclaw.app.ui

import ai.openclaw.app.ChatVerbosity
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import kotlinx.coroutines.launch

@Composable
internal fun VerbositySettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val state by viewModel.chatVerbosity.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  val gatewayId by viewModel.activeGatewayStableId.collectAsState()
  val current = state.value
  // A choice belongs to the Gateway and value it was made against.
  var draft by rememberSaveable(gatewayId, current) { mutableStateOf(current) }
  var saving by remember(gatewayId) { mutableStateOf(false) }
  val scope = rememberCoroutineScope()
  val notice = remember { SettingsNotice() }
  val saved = nativeString("Verbosity saved")
  val failed = nativeString("Couldn’t save verbosity. Review the current choice.")
  SettingsRefreshOnConnect(connected, viewModel::refreshChatVerbosity)

  SettingsPage(
    title = SettingsRoute.Verbosity.title.resolveNativeTextResource(),
    onBack = onBack,
    actions = { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_refresh), nativeString("Refresh"), viewModel::refreshChatVerbosity, enabled = connected) },
    footer =
      if (connected && current != null) {
        {
          ClawSecondaryButton(
            text = nativeString("Save"),
            enabled = state.canEdit && draft != current && !saving,
            loading = saving,
            onClick = {
              val choice = draft ?: return@ClawSecondaryButton
              saving = true
              scope.launch {
                notice.show(if (viewModel.saveChatVerbosity(choice)) saved else failed)
                saving = false
              }
            },
          )
        }
      } else {
        null
      },
    notice = notice,
  ) {
    when {
      !connected -> {
        GatewayOfflineStatus(viewModel) { onOpenRoute(SettingsRoute.Gateway) }
      }

      current != null -> {
        SettingsGroup(settingsGatewayName(viewModel), exclusive = true) {
          ChatVerbosity.entries.forEach { option ->
            SettingsRadioRow(
              title = verbosityLabel(option),
              detail =
                when (option) {
                  ChatVerbosity.Off -> nativeString("Summarize tool failures only.")
                  ChatVerbosity.On -> nativeString("Also show when each tool starts.")
                  ChatVerbosity.Full -> nativeString("Include tool output and error details.")
                },
              selected = option == draft,
              enabled = state.canEdit && !saving,
              onClick = { draft = option },
            )
          }
        }
        if (!state.canEdit) SettingsNote(nativeString("Full access is required to change this setting."))
      }

      state.failed -> {
        ClawEmptyState(
          title = nativeString("Couldn’t load verbosity"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
          status = ClawStatus.Danger,
          action = { ClawSecondaryButton(nativeString("Try again"), viewModel::refreshChatVerbosity) },
        )
      }

      else -> {
        ClawLoadingState(nativeString("Loading verbosity"))
      }
    }
  }
}
