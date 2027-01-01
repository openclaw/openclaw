package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.GatewayTalkSetupIssue
import ai.openclaw.app.GatewayTalkSetupState
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.gatewayTalkSetupDescription
import ai.openclaw.app.hasPermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.chat.isOnDeviceDictationAvailable
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.VoiceWaveBars
import ai.openclaw.app.voice.AudioInputDeviceOption
import ai.openclaw.app.voice.VoiceWakeWordsSave
import android.Manifest
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.launch

private enum class VoiceSettingsPage { Overview, Wake, WakePermission, AudioInput, Chimes }

@Composable
internal fun VoiceSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onOpenPhoneCapabilities: () -> Unit = {},
) {
  val context = LocalContext.current
  val scope = rememberCoroutineScope()
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val connected = connection.isConnected
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  val pairedGateways by viewModel.pairedGateways.collectAsState()
  val gatewayName = pairedGateways.firstOrNull { it.stableId == activeGatewayStableId }?.displayName ?: nativeString("Gateway")
  val savedWakeWords by viewModel.voiceWakeWords.collectAsState()
  val wakeWordsSave by viewModel.voiceWakeWordsSave.collectAsState()
  var page by rememberSaveable { mutableStateOf(VoiceSettingsPage.Overview) }
  var wakeWordEdits by rememberSaveable(activeGatewayStableId) { mutableStateOf<Map<Int, String?>>(emptyMap()) }
  var audioInputDevices by remember { mutableStateOf<List<AudioInputDeviceOption>>(emptyList()) }
  var microphoneAllowed by remember { mutableStateOf(context.hasPermission(Manifest.permission.RECORD_AUDIO)) }

  val microphonePermission =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
      val granted = result[Manifest.permission.RECORD_AUDIO] ?: return@rememberLauncherForActivityResult
      microphoneAllowed = granted
      viewModel.refreshVoiceWakePermission()
      if (granted) viewModel.setVoiceWakeEnabled(true) else scope.launch { viewModel.showSettingsForPermanentDenials(result) }
      page = VoiceSettingsPage.Wake
    }

  SettingsRefreshOnConnect(connected) { viewModel.refreshTalkSetupReadiness() }
  RefreshOnResume(LocalLifecycleOwner.current) {
    microphoneAllowed = context.hasPermission(Manifest.permission.RECORD_AUDIO)
  }
  DisposableEffect(viewModel) {
    val observer = viewModel.observeAudioInputDevices { devices -> audioInputDevices = devices }
    onDispose { observer.close() }
  }
  LaunchedEffect(wakeWordsSave) {
    if (wakeWordsSave == VoiceWakeWordsSave.Saved) {
      wakeWordEdits = emptyMap()
      viewModel.acknowledgeVoiceWakeWordsSave()
      Toast.makeText(context, nativeString("Wake words saved"), Toast.LENGTH_SHORT).show()
    }
  }

  val closePage = { page = if (page == VoiceSettingsPage.WakePermission) VoiceSettingsPage.Wake else VoiceSettingsPage.Overview }
  BackHandler(enabled = page != VoiceSettingsPage.Overview, onBack = closePage)
  when (page) {
    VoiceSettingsPage.Overview -> {
      VoiceOverview(
        viewModel = viewModel,
        gatewayName = gatewayName,
        connection = connection,
        audioInputDevices = audioInputDevices,
        microphoneAllowed = microphoneAllowed,
        onOpenPage = { page = it },
        onOpenPhoneCapabilities = onOpenPhoneCapabilities,
        onBack = onBack,
      )
    }

    VoiceSettingsPage.Wake -> {
      VoiceWakeScreen(
        viewModel = viewModel,
        gatewayName = gatewayName,
        savedWords = savedWakeWords,
        edits = wakeWordEdits,
        onEdit = { slot, word ->
          wakeWordEdits = if (word == savedWakeWords.getOrNull(slot)) wakeWordEdits - slot else wakeWordEdits + (slot to word)
        },
        onEnabledChange = { enabled ->
          if (enabled && !context.hasPermission(Manifest.permission.RECORD_AUDIO)) {
            page = VoiceSettingsPage.WakePermission
          } else {
            viewModel.refreshVoiceWakePermission()
            viewModel.setVoiceWakeEnabled(enabled)
          }
        },
        onBack = closePage,
      )
    }

    VoiceSettingsPage.WakePermission -> {
      VoiceWakePermissionScreen(
        exampleWord = savedWakeWords.lastOrNull(),
        onAllow = { microphonePermission.launch(arrayOf(Manifest.permission.RECORD_AUDIO)) },
        onBack = closePage,
      )
    }

    VoiceSettingsPage.AudioInput -> {
      AudioInputScreen(viewModel, audioInputDevices, closePage)
    }

    VoiceSettingsPage.Chimes -> {
      TalkChimesScreen(viewModel, closePage)
    }
  }
}

@Composable
private fun VoiceOverview(
  viewModel: MainViewModel,
  gatewayName: String,
  connection: GatewayConnectionDisplay,
  audioInputDevices: List<AudioInputDeviceOption>,
  microphoneAllowed: Boolean,
  onOpenPage: (VoiceSettingsPage) -> Unit,
  onOpenPhoneCapabilities: () -> Unit,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val dictationAvailable = remember(context) { isOnDeviceDictationAvailable(context) }
  val readiness by viewModel.talkSetupReadiness.collectAsState()
  val speakerEnabled by viewModel.speakerEnabled.collectAsState()
  val preferredAudioInput by viewModel.preferredAudioInputDevice.collectAsState()
  val wakeAvailable by viewModel.voiceWakeAvailable.collectAsState()
  val wakeEnabled by viewModel.voiceWakeEnabled.collectAsState()
  val wakeListening by viewModel.voiceWakeIsListening.collectAsState()
  val wakeStatus by viewModel.voiceWakeStatusText.collectAsState()
  val recognitionUnavailable = nativeString("On-device recognition unavailable")
  VoicePage(
    title = nativeString("Voice"),
    onBack = onBack,
    actions = { ClawTextButton(nativeString("Done"), onBack) },
  ) {
    VoiceSectionLabel(nativeString("Talk"))
    TalkReadiness(
      state = readiness.realtimeTalk,
      gatewayName = gatewayName,
      connection = connection,
      onRefresh = viewModel::refreshTalkSetupReadiness,
      onReconnect = viewModel::refreshGatewayConnection,
    )
    ClawRow(
      title = nativeString("Status chimes"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_music_note),
      onClick = { onOpenPage(VoiceSettingsPage.Chimes) },
    )
    if (wakeAvailable) {
      ClawRow(
        title = nativeString("Voice Wake"),
        detail =
          when {
            !wakeEnabled -> nativeString("Off")
            wakeListening -> nativeString("Listening for wake words")
            else -> wakeStatus
          },
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_hearing),
        onClick = { onOpenPage(VoiceSettingsPage.Wake) },
      )
    } else {
      VoiceUnavailableRow(
        title = nativeString("Voice Wake"),
        detail = recognitionUnavailable,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_hearing),
      )
    }

    VoiceSectionLabel(nativeString("Microphone"))
    ClawRow(
      title = nativeString("Audio input"),
      detail = audioInputName(audioInputDevices, preferredAudioInput),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_mic_none),
      onClick = { onOpenPage(VoiceSettingsPage.AudioInput) },
    )
    ClawRow(
      title = nativeString("Dictation"),
      modifier = readAsOneItem,
      detail = if (dictationAvailable) nativeString("On-device recognition available") else recognitionUnavailable,
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_keyboard_voice),
    )
    ClawRow(
      title = nativeString("Microphone access"),
      detail = if (microphoneAllowed) nativeString("Allowed") else nativeString("Not allowed"),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_verified_user),
      onClick = onOpenPhoneCapabilities,
    )

    VoiceSectionLabel(nativeString("Playback"))
    VoiceSwitchRow(
      title = nativeString("Speak replies"),
      checked = speakerEnabled,
      onCheckedChange = viewModel::setSpeakerEnabled,
      icon = ImageVector.vectorResource(if (speakerEnabled) R.drawable.ic_symbol_volume_up else R.drawable.ic_symbol_volume_off),
    )
    TestToneButton(onClick = ::playVoiceSetupTone)
  }
}

/** TalkBack announces a status row without an action as one item. */
private val readAsOneItem = Modifier.semantics(mergeDescendants = true) {}

/** Talk readiness comes from the Gateway; every other row on this page works without it. */
@Composable
private fun TalkReadiness(
  state: GatewayTalkSetupState,
  gatewayName: String,
  connection: GatewayConnectionDisplay,
  onRefresh: () -> Unit,
  onReconnect: () -> Unit,
) {
  val stripModifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
  val issue = (state as? GatewayTalkSetupState.Unverified)?.issue
  val title = nativeString("Realtime Talk")
  val icon = ImageVector.vectorResource(R.drawable.ic_symbol_graphic_eq)
  when {
    connection.statusText == "Connecting…" || connection.statusText == "Reconnecting…" -> {
      ClawStatusStrip(text = nativeString("Reconnecting to \$gatewayName", gatewayName), modifier = stripModifier)
    }

    !connection.isConnected -> {
      ClawStatusStrip(
        text = nativeString("\$gatewayName is offline", gatewayName),
        modifier = stripModifier,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
        actionLabel = nativeString("Retry"),
        onAction = onReconnect,
        actionPadding = 8.dp,
      )
    }

    issue == GatewayTalkSetupIssue.CatalogLoadFailed -> {
      ClawStatusStrip(
        text = nativeString("Couldn’t check Talk setup"),
        modifier = stripModifier,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
        actionLabel = nativeString("Retry"),
        onAction = onRefresh,
        actionPadding = 8.dp,
      )
    }

    issue == GatewayTalkSetupIssue.CatalogNotLoaded -> {
      ClawRow(
        title = title,
        modifier = readAsOneItem,
        detail = nativeString("Checking \$gatewayName", gatewayName),
        icon = icon,
        trailing = { ClawSpinner(nativeString("Checking setup")) },
      )
    }

    state is GatewayTalkSetupState.NeedsSetup -> {
      ClawRow(title = title, modifier = readAsOneItem, detail = nativeString("Set up a provider on \$gatewayName", gatewayName), icon = icon)
    }

    else -> {
      ClawRow(
        title = title,
        modifier = readAsOneItem,
        detail = gatewayTalkSetupDescription(state),
        icon = icon,
        value = nativeString("Ready").takeIf { state is GatewayTalkSetupState.Ready },
      )
    }
  }
}

@Composable
private fun TestToneButton(onClick: () -> Unit) {
  val description = nativeString("Play test tone")
  Surface(
    onClick = onClick,
    modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp).fillMaxWidth().semantics { contentDescription = description },
    shape = RoundedCornerShape(20.dp),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
  ) {
    Row(
      modifier = Modifier.heightIn(min = 64.dp).padding(horizontal = 16.dp, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      Icon(ImageVector.vectorResource(R.drawable.ic_symbol_play_arrow), contentDescription = null, modifier = Modifier.size(24.dp))
      Text(nativeString("Test tone"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp))
      VoiceWaveBars(Modifier.weight(1f).height(48.dp))
    }
  }
}

private fun playVoiceSetupTone() {
  val tone = ToneGenerator(AudioManager.STREAM_MUSIC, 80)
  tone.startTone(ToneGenerator.TONE_PROP_BEEP, 250)
  Handler(Looper.getMainLooper()).postDelayed({ tone.release() }, 300L)
}
