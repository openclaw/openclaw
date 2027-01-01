package ai.openclaw.app.ui

import ai.openclaw.app.GatewayTalkSetupState
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.TalkLaunchRoute
import ai.openclaw.app.VoiceCaptureMode
import ai.openclaw.app.gatewayTalkSetupDescription
import ai.openclaw.app.gatewayTalkSetupStatusText
import ai.openclaw.app.hasPermission
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.isReady
import ai.openclaw.app.ui.chat.isOnDeviceDictationAvailable
import ai.openclaw.app.ui.design.ClawIconBadge
import ai.openclaw.app.ui.design.ClawListItem
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.TalkWaveform
import ai.openclaw.app.ui.design.TalkWaveformPhase
import ai.openclaw.app.voice.AudioInputDeviceOption
import ai.openclaw.app.voice.TalkChime
import ai.openclaw.app.voice.VoiceWakePreferences
import ai.openclaw.app.voice.audioInputDeviceOptionFromKey
import android.Manifest
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Handler
import android.os.Looper
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.GraphicEq
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

@Composable
internal fun VoiceSettingsScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val dictationAvailable = remember(context) { isOnDeviceDictationAvailable(context) }
  val speakerEnabled by viewModel.speakerEnabled.collectAsState()
  val preferredAudioInputDevice by viewModel.preferredAudioInputDevice.collectAsState()
  val voiceCaptureMode by viewModel.voiceCaptureMode.collectAsState()
  val activeAudioInputDevicePreference by viewModel.activeAudioInputDevicePreference.collectAsState()
  val isConnected by viewModel.isConnected.collectAsState()
  val talkSetupReadiness by viewModel.talkSetupReadiness.collectAsState()
  val voiceWakeEnabled by viewModel.voiceWakeEnabled.collectAsState()
  val voiceWakeAvailable by viewModel.voiceWakeAvailable.collectAsState()
  val voiceWakeIsListening by viewModel.voiceWakeIsListening.collectAsState()
  val voiceWakeStatusText by viewModel.voiceWakeStatusText.collectAsState()
  val voiceWakeWords by viewModel.voiceWakeWords.collectAsState()
  val voiceWakeLastCommand by viewModel.voiceWakeLastTriggeredCommand.collectAsState()
  val voiceWakeWordsSaving by viewModel.voiceWakeWordsSaving.collectAsState()
  val voiceWakeWordsNoticeText by viewModel.voiceWakeWordsNoticeText.collectAsState()
  val activeGatewayStableId by viewModel.activeGatewayStableId.collectAsState()
  var wakeWordDrafts by remember(activeGatewayStableId, voiceWakeWords) {
    mutableStateOf(voiceWakeWords)
  }
  var audioInputDevices by remember { mutableStateOf<List<AudioInputDeviceOption>>(emptyList()) }
  val audioInputDevicePending =
    voiceCaptureMode != VoiceCaptureMode.Off && preferredAudioInputDevice != activeAudioInputDevicePreference

  val microphonePermissionLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      viewModel.refreshVoiceWakePermission()
      if (granted) viewModel.setVoiceWakeEnabled(true)
    }

  fun setVoiceWake(checked: Boolean) {
    if (!checked) {
      viewModel.setVoiceWakeEnabled(false)
    } else if (context.hasPermission(Manifest.permission.RECORD_AUDIO)) {
      viewModel.refreshVoiceWakePermission()
      viewModel.setVoiceWakeEnabled(true)
    } else {
      microphonePermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
    }
  }

  SettingsRefreshOnConnect(isConnected) { viewModel.refreshTalkSetupReadiness() }

  DisposableEffect(viewModel) {
    val observer = viewModel.observeAudioInputDevices { devices -> audioInputDevices = devices }
    onDispose { observer.close() }
  }

  SettingsDetailFrame(subtitle = nativeString("Configure wake words, talk, and playback."), route = SettingsRoute.Voice, onBack = onBack) {
    Column(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
      Text(text = nativeString("Voice Wake"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      SettingsTogglePanel(
        rows =
          listOf(
            SettingsToggleRow(
              title = nativeString("Listen for wake words"),
              subtitle =
                if (voiceWakeAvailable) {
                  nativeString("Runs on-device, including in the background while the node service has microphone access.")
                } else {
                  nativeString("On-device speech recognition is unavailable.")
                },
              icon = Icons.Default.Mic,
              checked = voiceWakeEnabled,
              onCheckedChange = ::setVoiceWake,
              enabled = voiceWakeAvailable || voiceWakeEnabled,
            ),
          ),
      )
      VoiceSetupActionRow(
        title = nativeString("Wake listener"),
        subtitle =
          voiceWakeLastCommand?.let { command -> nativeString("Last command: \$command", command) }
            ?: nativeString("Pauses during other voice activity."),
        icon = Icons.Default.GraphicEq,
        statusText = voiceWakeStatusText,
        ready = voiceWakeIsListening,
      )
      ClawPanel(verticalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
        Text(text = nativeString("Wake words"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
        Text(
          text = nativeString("Add one wake word or phrase per field. Then say one before your command."),
          style = ClawTheme.type.body,
          color = ClawTheme.colors.textMuted,
        )
        wakeWordDrafts.forEachIndexed { index, value ->
          Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
          ) {
            ClawTextField(
              value = value,
              onValueChange = { updated ->
                wakeWordDrafts = wakeWordDrafts.toMutableList().also { it[index] = updated }
              },
              placeholder = nativeString("Wake word or phrase"),
              enabled = voiceWakeAvailable && !voiceWakeWordsSaving,
              modifier = Modifier.weight(1f),
            )
            if (voiceWakeAvailable && !voiceWakeWordsSaving && wakeWordDrafts.size > 1) {
              ClawPlainIconButton(
                icon = Icons.Default.Delete,
                contentDescription = nativeString("Remove wake phrase"),
                onClick = {
                  wakeWordDrafts = wakeWordDrafts.filterIndexed { draftIndex, _ -> draftIndex != index }
                },
              )
            }
          }
        }
        ClawSecondaryButton(
          text = nativeString("Add wake phrase"),
          onClick = { wakeWordDrafts = wakeWordDrafts + "" },
          enabled = voiceWakeAvailable && !voiceWakeWordsSaving && wakeWordDrafts.size < VoiceWakePreferences.maxWords,
          icon = Icons.Default.Add,
          modifier = Modifier.fillMaxWidth(),
        )
        ClawSecondaryButton(
          text = if (voiceWakeWordsSaving) nativeString("Saving…") else nativeString("Save wake words"),
          onClick = { viewModel.setVoiceWakeWords(wakeWordDrafts) },
          enabled = voiceWakeAvailable && isConnected && !voiceWakeWordsSaving && wakeWordDrafts.any(String::isNotBlank),
          modifier = Modifier.fillMaxWidth(),
        )
        (voiceWakeWordsNoticeText ?: if (!isConnected) nativeString("Connect to a Gateway to save wake words") else null)?.let { notice ->
          Text(text = notice, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
        }
      }
      Text(text = nativeString("Talk Provider Setup"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      VoiceSetupReadinessRow(title = nativeString("Realtime Talk"), state = talkSetupReadiness.realtimeTalk, icon = Icons.Default.GraphicEq)
      Text(text = nativeString("Status chimes"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      SettingsTogglePanel(
        rows =
          TalkChime.entries.map { cue ->
            val checked by viewModel.talkChimeEnabled(cue).collectAsState()
            val (title, subtitle) =
              when (cue) {
                TalkChime.Listening -> nativeString("Listening") to nativeString("When Talk starts listening or you say a wake word and a command.")
                TalkChime.CallEnd -> nativeString("Call end") to nativeString("When a call ends normally.")
                TalkChime.ReadyForReply -> nativeString("Ready for reply") to nativeString("After a spoken reply in turn-based Talk. Realtime Talk is always listening.")
              }
            SettingsToggleRow(
              title = title,
              subtitle = subtitle,
              icon = Icons.AutoMirrored.Filled.VolumeUp,
              checked = checked,
              onCheckedChange = { viewModel.setTalkChimeEnabled(cue, it) },
              enabled = cue != TalkChime.ReadyForReply || talkSetupReadiness.talkLaunchRoute != TalkLaunchRoute.Realtime,
            )
          },
      )
      Text(text = nativeString("Microphone"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      VoiceSetupActionRow(
        title = nativeString("Dictation"),
        subtitle =
          if (dictationAvailable) {
            nativeString("On-device speech recognition is available.")
          } else {
            nativeString("On-device speech recognition is unavailable.")
          },
        icon = Icons.Default.Mic,
        statusText = if (dictationAvailable) nativeString("Available") else nativeString("Unavailable"),
        ready = dictationAvailable,
      )
      AudioInputDevicePanel(
        devices = audioInputDevices,
        preferredDeviceKey = preferredAudioInputDevice,
        preferencePending = audioInputDevicePending,
        onSelect = viewModel::setPreferredAudioInputDevice,
      )
      Text(text = nativeString("Audio Test"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
      Text(text = nativeString("Check that OpenClaw can speak clearly on this phone."), style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
      SettingsWaveformPanel(active = speakerEnabled, onClick = ::playVoiceSetupTone)
      VoiceSetupActionRow(
        title = if (speakerEnabled) nativeString("Mute speaker") else nativeString("Enable speaker"),
        subtitle = if (speakerEnabled) nativeString("Replies play aloud") else nativeString("Assistant speech muted"),
        icon = Icons.AutoMirrored.Filled.VolumeUp,
        statusText = if (speakerEnabled) nativeString("On") else nativeString("Muted"),
        ready = speakerEnabled,
        onClick = { viewModel.setSpeakerEnabled(!speakerEnabled) },
      )
      ClawPrimaryButton(text = nativeString("Done"), onClick = onBack, modifier = Modifier.fillMaxWidth(), icon = Icons.Default.GraphicEq)
    }
  }
}

@Composable
private fun AudioInputDevicePanel(
  devices: List<AudioInputDeviceOption>,
  preferredDeviceKey: String?,
  preferencePending: Boolean,
  onSelect: (String?) -> Unit,
) {
  val preferredAvailable = devices.any { it.key == preferredDeviceKey }
  val unavailablePreferredDevice =
    preferredDeviceKey?.takeUnless { preferredAvailable }?.let(::audioInputDeviceOptionFromKey)
  ClawPanel(
    modifier = Modifier.selectableGroup(),
    verticalArrangement = Arrangement.spacedBy(4.dp),
  ) {
    AudioInputDeviceRow(
      title = nativeString("Automatic"),
      subtitle =
        if (preferredDeviceKey != null && !preferredAvailable) {
          nativeString("Preferred microphone unavailable; using automatic routing.")
        } else {
          nativeString("Prioritizes connected Bluetooth microphones.")
        },
      selected = preferredDeviceKey == null || !preferredAvailable,
      pending = preferencePending && preferredDeviceKey == null,
      onClick = { onSelect(null) },
    )
    unavailablePreferredDevice?.let { device ->
      HorizontalDivider(color = ClawTheme.colors.border)
      AudioInputDeviceRow(
        title = device.productName.ifBlank { nativeString("Preferred microphone") },
        subtitle = nativeString("Unavailable"),
        selected = false,
        pending = preferencePending,
        onClick = null,
      )
    }
    devices.forEach { device ->
      HorizontalDivider(color = ClawTheme.colors.border)
      val typeLabel = audioInputDeviceTypeLabel(device.type)
      AudioInputDeviceRow(
        title = device.productName.ifBlank { typeLabel },
        subtitle = typeLabel,
        selected = device.key == preferredDeviceKey,
        pending = preferencePending && device.key == preferredDeviceKey,
        onClick = { onSelect(device.key) },
      )
    }
  }
}

@Composable
private fun AudioInputDeviceRow(
  title: String,
  subtitle: String,
  selected: Boolean,
  pending: Boolean,
  onClick: (() -> Unit)?,
) {
  ClawListItem(
    title = title,
    subtitle = subtitle,
    metadata = nativeString("Next session").takeIf { pending },
    modifier =
      Modifier.selectable(
        selected = selected,
        enabled = onClick != null,
        role = Role.RadioButton,
        onClick = onClick ?: {},
      ),
    leading = { ClawIconBadge(Icons.Default.Mic) },
    trailing = if (selected) ({ Box(Modifier.clearAndSetSemantics {}) { SettingsSelectionCheck() } }) else null,
  )
}

@Composable
private fun audioInputDeviceTypeLabel(type: Int): String =
  when (type) {
    AudioDeviceInfo.TYPE_BUILTIN_MIC -> nativeString("Built-in microphone")

    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> nativeString("Bluetooth microphone")

    AudioDeviceInfo.TYPE_BLE_HEADSET -> nativeString("Bluetooth LE microphone")

    AudioDeviceInfo.TYPE_WIRED_HEADSET -> nativeString("Wired headset microphone")

    AudioDeviceInfo.TYPE_USB_DEVICE,
    AudioDeviceInfo.TYPE_USB_ACCESSORY,
    AudioDeviceInfo.TYPE_USB_HEADSET,
    -> nativeString("USB microphone")

    else -> nativeString("External microphone")
  }

@Composable
private fun VoiceSetupReadinessRow(
  title: String,
  state: GatewayTalkSetupState,
  icon: ImageVector,
) {
  VoiceSetupActionRow(
    title = title,
    subtitle = gatewayTalkSetupDescription(state),
    icon = icon,
    statusText = gatewayTalkSetupStatusText(state),
    ready = state.isReady,
  )
}

@Composable
private fun VoiceSetupActionRow(
  title: String,
  subtitle: String,
  icon: ImageVector,
  statusText: String,
  ready: Boolean,
  onClick: (() -> Unit)? = null,
) {
  val rowModifier = Modifier.fillMaxWidth().heightIn(min = 60.dp)
  Surface(
    onClick = onClick ?: {},
    enabled = onClick != null,
    modifier = rowModifier,
    shape = RoundedCornerShape(ClawTheme.radii.panel),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    ClawListItem(
      title = title,
      subtitle = subtitle,
      modifier = Modifier.padding(horizontal = ClawTheme.spacing.xs),
      leading = {
        ClawIconBadge(
          icon = icon,
          size = ClawTheme.spacing.iconSlot,
          iconSize = ClawTheme.spacing.icon,
          color = ClawTheme.colors.canvas,
          borderColor = ClawTheme.colors.borderStrong,
        )
      },
      trailing = {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs)) {
          Box(
            modifier =
              Modifier
                .size(6.dp)
                .background(if (ready) ClawTheme.colors.success else ClawTheme.colors.textSubtle, CircleShape),
          )
          Text(text = statusText, style = ClawTheme.type.body, color = ClawTheme.colors.textMuted)
          if (onClick != null) {
            Icon(imageVector = Icons.AutoMirrored.Filled.KeyboardArrowRight, contentDescription = null, modifier = Modifier.size(16.dp), tint = ClawTheme.colors.textMuted)
          }
        }
      },
    )
  }
}

@Composable
private fun SettingsWaveformPanel(
  active: Boolean,
  onClick: () -> Unit,
) {
  Surface(
    onClick = onClick,
    modifier = Modifier.fillMaxWidth().height(64.dp),
    shape = RoundedCornerShape(ClawTheme.radii.panel),
    color = ClawTheme.colors.surface,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Row(
      modifier = Modifier.fillMaxWidth().padding(horizontal = ClawTheme.spacing.sm),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(ClawTheme.spacing.xxs),
    ) {
      Icon(imageVector = Icons.Default.PlayArrow, contentDescription = nativeString("Play audio"), modifier = Modifier.size(ClawTheme.spacing.icon), tint = ClawTheme.colors.text)
      // Thinking is the preview phase: no capture runs on this screen, so the
      // synthetic swell demonstrates the animation without touching the mic.
      TalkWaveform(
        phase = if (active) TalkWaveformPhase.Thinking else TalkWaveformPhase.Idle,
        modifier = Modifier.weight(1f).height(40.dp),
      )
    }
  }
}

private fun playVoiceSetupTone() {
  val tone = ToneGenerator(AudioManager.STREAM_MUSIC, 80)
  tone.startTone(ToneGenerator.TONE_PROP_BEEP, 250)
  Handler(Looper.getMainLooper()).postDelayed({ tone.release() }, 300L)
}
