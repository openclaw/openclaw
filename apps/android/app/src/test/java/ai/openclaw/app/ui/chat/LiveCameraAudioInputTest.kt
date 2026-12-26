package ai.openclaw.app.ui.chat

import ai.openclaw.app.SecurePrefs
import ai.openclaw.app.voice.AndroidAudioInputSession
import ai.openclaw.app.voice.AudioInputDeviceOption
import ai.openclaw.app.voice.audioInputDeviceKey
import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.AudioDeviceInfoBuilder

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class LiveCameraAudioInputTest {
  private val context = RuntimeEnvironment.getApplication()
  private val audioManager = shadowOf(context.getSystemService(Context.AUDIO_SERVICE) as AudioManager)

  @After
  fun tearDown() {
    audioManager.setInputDevices(emptyList())
    context
      .getSharedPreferences("openclaw.node", Context.MODE_PRIVATE)
      .edit()
      .clear()
      .commit()
  }

  @Test
  fun persistedAvailablePreferenceResolvesThroughTheDeviceOwner() {
    val device = AudioDeviceInfoBuilder.newBuilder().setType(AudioDeviceInfo.TYPE_USB_HEADSET).build()
    assertEquals(AudioDeviceInfo.TYPE_USB_HEADSET, device.type)
    audioManager.setInputDevices(listOf(device))
    val prefs = SecurePrefs(context, context.getSharedPreferences("live-camera-audio", Context.MODE_PRIVATE))
    prefs.setPreferredAudioInputDevice(audioInputDeviceKey(device))
    val reopened = SecurePrefs(context, context.getSharedPreferences("live-camera-audio-reopened", Context.MODE_PRIVATE))
    val available = AndroidAudioInputSession.listAvailableDevices(context)
    assertEquals(audioInputDeviceKey(device), reopened.preferredAudioInputDevice.value)
    assertEquals(listOf(audioInputDeviceKey(device)), available.map { it.key })
    assertEquals(listOf("USB audio"), preferredWebRtcAudioInputLabels(reopened.preferredAudioInputDevice.value, available, available))
  }

  @Test
  fun automaticAndUnavailablePreferencesLeaveBrowserRoutingAutomatic() {
    val available = listOf(AudioInputDeviceOption("usb", "Desk Mic", AudioDeviceInfo.TYPE_USB_DEVICE))
    assertEquals(emptyList<String>(), preferredWebRtcAudioInputLabels(null, available, emptyList()))
    assertEquals(emptyList<String>(), preferredWebRtcAudioInputLabels("disconnected", available, emptyList()))
  }

  @Test
  fun unmatchedExternalRouteKeepsOnlyTheUniqueProductLabel() {
    val available = listOf(AudioInputDeviceOption("usb", "Desk Mic", AudioDeviceInfo.TYPE_USB_DEVICE))
    assertEquals(listOf("Desk Mic"), preferredWebRtcAudioInputLabels("usb", available, emptyList()))
  }

  @Test
  fun duplicateDevicesNeverProduceAmbiguousLabelHints() {
    val available =
      listOf(
        AudioInputDeviceOption("usb1", "Desk Mic", AudioDeviceInfo.TYPE_USB_DEVICE),
        AudioInputDeviceOption("usb2", "desk mic", AudioDeviceInfo.TYPE_USB_HEADSET),
      )
    assertEquals(emptyList<String>(), preferredWebRtcAudioInputLabels("usb1", available, emptyList()))
    val distinctName = available.map { if (it.key == "usb2") it.copy(productName = "Other Mic") else it }
    assertEquals(listOf("Desk Mic"), preferredWebRtcAudioInputLabels("usb1", distinctName, emptyList()))
  }

  @Test
  fun frameworkModelNameUsesOnlyTheBuiltInMicrophoneLabel() {
    val available = listOf(AudioInputDeviceOption("built-in", Build.MODEL, AudioDeviceInfo.TYPE_BUILTIN_MIC))
    assertEquals(listOf("Internal microphone"), preferredWebRtcAudioInputLabels("built-in", available, emptyList()))
  }

  @Test
  fun unmatchedOutputOnlyUsbRouteDoesNotSelectAnUnrelatedMicrophone() {
    val input = AudioInputDeviceOption(audioInputDeviceKey(AudioDeviceInfo.TYPE_USB_DEVICE, "mic", Build.MODEL), Build.MODEL, AudioDeviceInfo.TYPE_USB_DEVICE)
    val output = AudioInputDeviceOption(audioInputDeviceKey(AudioDeviceInfo.TYPE_USB_DEVICE, "output-only", Build.MODEL), Build.MODEL, AudioDeviceInfo.TYPE_USB_DEVICE)
    assertEquals(emptyList<String>(), preferredWebRtcAudioInputLabels(input.key, listOf(input), listOf(output)))
  }

  @Test
  fun matchingCommunicationRouteSuppliesTheGenericLabelAfterTheProductName() {
    val input = AudioInputDeviceOption(audioInputDeviceKey(AudioDeviceInfo.TYPE_USB_DEVICE, "usb:1", "Desk Mic"), "Desk Mic", AudioDeviceInfo.TYPE_USB_DEVICE)
    assertEquals(listOf("Desk Mic", "USB audio"), preferredWebRtcAudioInputLabels(input.key, listOf(input), listOf(input)))
  }

  @Test
  fun multipleCommunicationRoutesDoNotProduceAGenericHint() {
    val first = AudioInputDeviceOption(audioInputDeviceKey(AudioDeviceInfo.TYPE_USB_DEVICE, "usb:1", Build.MODEL), Build.MODEL, AudioDeviceInfo.TYPE_USB_DEVICE)
    val second = AudioInputDeviceOption(audioInputDeviceKey(AudioDeviceInfo.TYPE_USB_HEADSET, "usb:2", Build.MODEL), Build.MODEL, AudioDeviceInfo.TYPE_USB_HEADSET)
    assertEquals(emptyList<String>(), preferredWebRtcAudioInputLabels(first.key, listOf(first), listOf(first, second)))
  }

  @Test
  fun builtInMicrophoneNeverHintsTheSpeakerphoneOutputRoute() {
    val routes =
      listOf(
        AudioInputDeviceOption("speaker", "Speakerphone", AudioDeviceInfo.TYPE_BUILTIN_SPEAKER),
        AudioInputDeviceOption("headset", "Headset", AudioDeviceInfo.TYPE_BLUETOOTH_SCO),
      )
    for (productName in listOf(Build.MODEL, "Speakerphone")) {
      val input = AudioInputDeviceOption("builtin", productName, AudioDeviceInfo.TYPE_BUILTIN_MIC)
      assertEquals(listOf("Internal microphone"), preferredWebRtcAudioInputLabels(input.key, listOf(input), routes))
    }
    val namedInput = AudioInputDeviceOption("builtin", "Phone Mic", AudioDeviceInfo.TYPE_BUILTIN_MIC)
    assertEquals(listOf("Phone Mic"), preferredWebRtcAudioInputLabels(namedInput.key, listOf(namedInput), routes))
  }

  @Test
  fun mixedBluetoothRoutesCannotSupplyAnAmbiguousCommunicationLabel() {
    val input = AudioInputDeviceOption(audioInputDeviceKey(AudioDeviceInfo.TYPE_BLUETOOTH_SCO, "headset", Build.MODEL), Build.MODEL, AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
    for (otherType in listOf(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLE_SPEAKER, AudioDeviceInfo.TYPE_BLE_HEADSET)) {
      val other = AudioInputDeviceOption(audioInputDeviceKey(otherType, "other", Build.MODEL), Build.MODEL, otherType)
      assertEquals(emptyList<String>(), preferredWebRtcAudioInputLabels(input.key, listOf(input), listOf(input, other)))
    }
  }
}
