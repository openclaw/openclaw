package ai.openclaw.app.ui

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.VoiceCaptureMode
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.voice.AudioInputDeviceOption
import ai.openclaw.app.voice.audioInputDeviceOptionFromKey
import android.media.AudioDeviceInfo
import android.os.Build
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp

private data class AudioInputLabel(
  val name: String,
  val connection: String,
)

private val audioInputOrder =
  listOf(
    AudioDeviceInfo.TYPE_BUILTIN_MIC,
    AudioDeviceInfo.TYPE_BLE_HEADSET,
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
    AudioDeviceInfo.TYPE_WIRED_HEADSET,
  )

@Composable
internal fun AudioInputScreen(
  viewModel: MainViewModel,
  devices: List<AudioInputDeviceOption>,
  onBack: () -> Unit,
) {
  val preferredKey by viewModel.preferredAudioInputDevice.collectAsState()
  val captureMode by viewModel.voiceCaptureMode.collectAsState()
  val preferredAvailable = devices.any { it.key == preferredKey }
  val unavailable = preferredKey?.takeUnless { preferredAvailable }?.let(::audioInputDeviceOptionFromKey)
  VoicePage(
    title = nativeString("Audio input"),
    onBack = onBack,
    footer = { VoiceFooter { ClawPrimaryButton(nativeString("Done"), onBack, it) } },
  ) {
    unavailable?.let { device ->
      val name = audioInputLabel(device).name
      VoiceNotice(
        text =
          if (captureMode == VoiceCaptureMode.Off) {
            nativeString("\$name unavailable. The next session will use automatic input.", name)
          } else {
            nativeString("\$name unavailable. This session is using automatic input.", name)
          },
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_mic_off),
        modifier = Modifier.padding(start = 8.dp, top = 4.dp, end = 8.dp).fillMaxWidth(),
      )
    }
    Text(
      text = nativeString("Choose a microphone for the next session."),
      modifier = Modifier.padding(12.dp),
      style = ClawTheme.type.body,
      color = ClawTheme.colors.textMuted,
    )
    Column(Modifier.selectableGroup()) {
      AudioInputRow(
        label = AudioInputLabel(nativeString("Automatic"), nativeString("Prefer Bluetooth microphones")),
        selected = !preferredAvailable,
        onSelect = { viewModel.setPreferredAudioInputDevice(null) },
      )
      devices.sortedBy { audioInputOrder.indexOf(it.type).takeIf { rank -> rank >= 0 } ?: audioInputOrder.size }.forEach { device ->
        AudioInputRow(
          label = audioInputLabel(device),
          selected = device.key == preferredKey,
          onSelect = { viewModel.setPreferredAudioInputDevice(device.key) },
        )
      }
    }
    unavailable?.let { device ->
      ClawRow(
        title = audioInputLabel(device).name,
        detail = nativeString("Unavailable"),
        icon = ImageVector.vectorResource(audioInputIcon(device.type)),
      )
    }
  }
}

@Composable
private fun AudioInputRow(
  label: AudioInputLabel,
  selected: Boolean,
  onSelect: () -> Unit,
) {
  ClawRow(
    title = label.name,
    detail = label.connection,
    modifier =
      Modifier
        .clip(RoundedCornerShape(ClawTheme.radii.card))
        .selectable(selected = selected, role = Role.RadioButton, onClick = onSelect),
    leading = {
      ClawRowIcon(
        icon = ImageVector.vectorResource(if (selected) R.drawable.ic_symbol_radio_button_checked else R.drawable.ic_symbol_radio_button_unchecked),
        tint = if (selected) ClawTheme.colors.selectedAccent else ClawTheme.colors.textMuted,
      )
    },
  )
}

/** The name of the input that the next session will use. */
internal fun audioInputName(
  devices: List<AudioInputDeviceOption>,
  preferredKey: String?,
): String = devices.firstOrNull { it.key == preferredKey }?.let { audioInputLabel(it).name } ?: nativeString("Automatic")

private fun audioInputLabel(device: AudioInputDeviceOption): AudioInputLabel {
  // Android reports the phone model as the product name of inputs that have no name of their own.
  val ownName = device.productName.trim().takeUnless { it.isEmpty() || it == Build.MODEL }
  return when (device.type) {
    AudioDeviceInfo.TYPE_BUILTIN_MIC -> AudioInputLabel(nativeString("Built-in microphone"), nativeString("This phone"))

    AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> AudioInputLabel(ownName ?: nativeString("Headset"), nativeString("Bluetooth"))

    AudioDeviceInfo.TYPE_BLE_HEADSET -> AudioInputLabel(ownName ?: nativeString("Headset"), nativeString("Bluetooth LE"))

    AudioDeviceInfo.TYPE_WIRED_HEADSET -> AudioInputLabel(ownName ?: nativeString("Wired headset"), nativeString("3.5 mm"))

    AudioDeviceInfo.TYPE_USB_DEVICE,
    AudioDeviceInfo.TYPE_USB_ACCESSORY,
    AudioDeviceInfo.TYPE_USB_HEADSET,
    -> AudioInputLabel(ownName ?: nativeString("USB microphone"), nativeString("USB"))

    else -> AudioInputLabel(ownName ?: nativeString("External microphone"), nativeString("External"))
  }
}

private fun audioInputIcon(type: Int): Int =
  when (type) {
    AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET -> R.drawable.ic_symbol_bluetooth
    AudioDeviceInfo.TYPE_USB_DEVICE, AudioDeviceInfo.TYPE_USB_ACCESSORY, AudioDeviceInfo.TYPE_USB_HEADSET -> R.drawable.ic_symbol_usb
    else -> R.drawable.ic_symbol_mic_none
  }
