package ai.openclaw.app.ui

import ai.openclaw.app.ChatDisplayPreference
import ai.openclaw.app.ChatVerbosity
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatEndPullDestination
import ai.openclaw.app.chat.availableFrom
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import ai.openclaw.app.ui.chat.ChatEndPullTarget
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

@Composable
internal fun ChatSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenRoute: (SettingsRoute) -> Unit,
) {
  val display by viewModel.chatDisplayOptions.collectAsState()
  val wrapCode by viewModel.chatWrapCodeLines.collectAsState()
  val taskProgress by viewModel.chatTaskProgress.enabled.collectAsState()
  val followUpMode by viewModel.chatFollowUpMode.collectAsState()
  val connected by viewModel.isConnected.collectAsState()
  val endPull by viewModel.chatEndPullEnabled.collectAsState()
  val destination by viewModel.chatEndPullDestination.collectAsState()
  val gateways by viewModel.pairedGateways.collectAsState()
  SettingsRefreshOnConnect(connected, viewModel::refreshChatVerbosity)

  SettingsPage(title = SettingsRoute.Chat.title.resolveNativeTextResource(), onBack = onBack) {
    SettingsGroup(nativeString("Display")) {
      SettingsSwitchRow(nativeString("Tool calls"), display.showToolCalls, { viewModel.setChatDisplayPreference(ChatDisplayPreference.ToolCalls, it) })
      SettingsSwitchRow(nativeString("Keep commentary"), display.keepCommentary, { viewModel.setChatDisplayPreference(ChatDisplayPreference.Commentary, it) })
      SettingsSwitchRow(nativeString("Wrap code lines"), wrapCode, viewModel::setChatWrapCodeLines)
      SettingsSwitchRow(nativeString("Task progress"), taskProgress, viewModel::setChatTaskProgressVisible)
    }
    SettingsGroup(nativeString("Messages")) {
      SettingsRow(SettingsRoute.FollowUps.title.resolveNativeTextResource(), value = chatFollowUpModeLabel(followUpMode), onClick = { onOpenRoute(SettingsRoute.FollowUps) })
      if (connected || gateways.isNotEmpty()) VerbosityRow(viewModel, connected, onOpenRoute)
    }
    SettingsGroup {
      SettingsSwitchRow(
        title = SettingsRoute.EndPullShortcut.title.resolveNativeTextResource(),
        detail =
          if (endPull) {
            nativeString("Swipe up past the last message.")
          } else {
            nativeString("Destination: \$destination", endPullLabel(destination))
          },
        checked = endPull,
        onCheckedChange = viewModel::setChatEndPullEnabled,
      )
      if (endPull) SettingsRow(nativeString("Open"), value = endPullLabel(destination), onClick = { onOpenRoute(SettingsRoute.EndPullShortcut) })
    }
  }
}

@Composable
internal fun EndPullShortcutSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val selected by viewModel.chatEndPullDestination.collectAsState()
  SettingsPage(title = SettingsRoute.EndPullShortcut.title.resolveNativeTextResource(), onBack = onBack) {
    SettingsGroup(nativeString("Open after the last message"), exclusive = true) {
      ChatEndPullDestination.entries.forEach { destination ->
        SettingsRadioRow(
          title = endPullLabel(destination),
          icon =
            ImageVector.vectorResource(
              when (destination) {
                ChatEndPullDestination.Sessions -> R.drawable.ic_symbol_forum
                ChatEndPullDestination.NewChat -> R.drawable.ic_symbol_edit
                ChatEndPullDestination.MainChat -> R.drawable.ic_symbol_home
                ChatEndPullDestination.ChatInfo -> R.drawable.ic_symbol_info
              },
            ),
          selected = destination == selected,
          onClick = { viewModel.setChatEndPullDestination(destination) },
        )
      }
    }
  }
}

/** What pulling past the last message opens from the current conversation, or null while the shortcut is off. */
@Composable
internal fun chatEndPullTarget(
  viewModel: MainViewModel,
  onOpenSessions: () -> Unit,
  onOpenChatInfo: () -> Unit,
): ChatEndPullTarget? {
  val enabled by viewModel.chatEndPullEnabled.collectAsState()
  if (!enabled) return null
  val choice by viewModel.chatEndPullDestination.collectAsState()
  val sessionKey by viewModel.chatSessionKey.collectAsState()
  val hasMessages by remember(viewModel) { viewModel.chatMessages.map { it.isNotEmpty() }.distinctUntilChanged() }.collectAsState(initial = false)
  val connected by viewModel.isConnected.collectAsState()
  val homeKey = viewModel.homeSessionKey()
  val destination = choice.availableFrom(isMainChat = homeKey == null || sessionKey == homeKey, hasMessages = hasMessages && connected, hasInfo = hasMessages)
  val openSessions by rememberUpdatedState(onOpenSessions)
  val openChatInfo by rememberUpdatedState(onOpenChatInfo)
  return remember(viewModel, destination, homeKey) {
    ChatEndPullTarget(endPullLabel(destination)) {
      when (destination) {
        ChatEndPullDestination.NewChat -> viewModel.startNewChat(worktree = false)
        ChatEndPullDestination.MainChat -> homeKey?.let { viewModel.switchChatSession(it, viewModel.chatSessionOwnerAgentId.value) }
        ChatEndPullDestination.ChatInfo -> openChatInfo()
        ChatEndPullDestination.Sessions -> openSessions()
      }
    }
  }
}

internal fun endPullLabel(destination: ChatEndPullDestination): String =
  when (destination) {
    ChatEndPullDestination.Sessions -> nativeString("Sessions")
    ChatEndPullDestination.NewChat -> nativeString("New chat")
    ChatEndPullDestination.MainChat -> nativeString("Main chat")
    ChatEndPullDestination.ChatInfo -> nativeString("Chat info")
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
