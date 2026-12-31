package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.TalkLaunchRoute
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSwitch
import ai.openclaw.app.voice.TalkChime
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue

@Composable
internal fun TalkChimesScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val readiness by viewModel.talkSetupReadiness.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val agentId by viewModel.chatSessionOwnerAgentId.collectAsState()
  val agentName = agents.firstOrNull { it.id == agentId }?.name?.takeIf(String::isNotBlank) ?: nativeString("OpenClaw")
  VoicePage(title = nativeString("Status chimes"), onBack = onBack) {
    TalkChime.entries.forEach { cue ->
      val checked by viewModel.talkChimeEnabled(cue).collectAsState()
      if (cue == TalkChime.ReadyForReply && readiness.talkLaunchRoute == TalkLaunchRoute.Realtime) {
        VoiceUnavailableRow(
          title = nativeString("Ready for reply"),
          detail = nativeString("Unavailable in Realtime Talk"),
          control = { ClawSwitch(checked = false, onCheckedChange = null, enabled = false) },
        )
      } else {
        VoiceSwitchRow(
          title =
            when (cue) {
              TalkChime.Listening -> nativeString("Listening")
              TalkChime.CallEnd -> nativeString("Call end")
              TalkChime.ReadyForReply -> nativeString("Your turn")
            },
          detail =
            when (cue) {
              TalkChime.Listening -> nativeString("When Talk starts listening or hears a wake command")
              TalkChime.CallEnd -> null
              TalkChime.ReadyForReply -> nativeString("When \$agentName finishes speaking", agentName)
            },
          checked = checked,
          onCheckedChange = { viewModel.setTalkChimeEnabled(cue, it) },
        )
      }
    }
  }
}
