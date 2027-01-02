package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.chat.ChatFollowUpMode
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeTextResource
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue

@Composable
internal fun FollowUpsSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val selected by viewModel.chatFollowUpMode.collectAsState()
  SettingsPage(title = SettingsRoute.FollowUps.title.resolveNativeTextResource(), onBack = onBack) {
    SettingsGroup(nativeString("While a reply is in progress"), exclusive = true) {
      ChatFollowUpMode.entries.forEach { mode ->
        SettingsRadioRow(
          title = chatFollowUpModeLabel(mode),
          selected = mode == selected,
          onClick = { viewModel.setChatFollowUpMode(mode) },
          detail =
            when (mode) {
              ChatFollowUpMode.Automatic -> nativeString("Use the chat’s default behavior.")
              ChatFollowUpMode.WaitForReply -> nativeString("Queue until this reply ends.")
              ChatFollowUpMode.SendNow -> nativeString("Guide the reply in progress.")
            },
        )
      }
    }
  }
}

@Composable
internal fun chatFollowUpModeLabel(mode: ChatFollowUpMode): String =
  when (mode) {
    ChatFollowUpMode.Automatic -> nativeString("Automatic")
    ChatFollowUpMode.WaitForReply -> nativeString("Wait for reply")
    ChatFollowUpMode.SendNow -> nativeString("Send now")
  }
