package ai.openclaw.wear

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Looper
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WearAudioFocusControllerTest {
  private val manager =
    RuntimeEnvironment.getApplication().getSystemService(Context.AUDIO_SERVICE) as AudioManager
  private var lostCount = 0
  private var gainChanges = 0
  private val controller = WearAudioFocusController(RuntimeEnvironment.getApplication(), onFocusLost = { lostCount += 1 })

  private val talkFocus =
    WearAudioFocusController(
      RuntimeEnvironment.getApplication(),
      onFocusLost = { lostCount += 1 },
      onPlaybackGainChanged = { gainChanges += 1 },
    )

  @After
  fun cleanup() {
    talkFocus.abandon()
    manager.mode = AudioManager.MODE_NORMAL
    shadowOf(manager).setActivePlaybackConfigurationsFor(emptyList(), false)
    shadowOf(manager).setActiveRecordingConfigurations(emptyList(), false)
    shadowOf(Looper.getMainLooper()).idle()
  }

  @Test
  fun transientLossStillAbandonsTheInterruptedRequest() {
    assertTrue(controller.request())
    val request = shadowOf(manager).lastAudioFocusRequest

    request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
    controller.abandon()

    assertEquals(1, lostCount)
    assertSame(
      "the interrupted request must leave the system focus stack",
      request.audioFocusRequest,
      shadowOf(manager).lastAbandonedAudioFocusRequest,
    )
  }

  @Test
  fun deniedRetryStillAbandonsTheInterruptedRequest() {
    assertTrue(controller.request())
    shadowOf(manager).lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
    shadowOf(manager).setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)

    assertFalse(controller.request())
    controller.abandon()

    assertNotNull(shadowOf(manager).lastAbandonedAudioFocusRequest)
  }

  @Test
  fun focusIsRequestedAgainAfterALoss() {
    assertTrue(controller.request())
    val first = shadowOf(manager).lastAudioFocusRequest
    first.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
    shadowOf(manager).setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)

    assertFalse("a lost request must not be reported as held", controller.request())
    controller.abandon()
  }

  @Test
  fun abandonWithoutAGrantedRequestDoesNothing() {
    controller.abandon()
    shadowOf(manager).setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
    assertFalse(controller.request())
    controller.abandon()

    assertNull(shadowOf(manager).lastAbandonedAudioFocusRequest)
  }

  @Test
  fun transientLossOutsideACallLowersTalkPlaybackWithoutLosingFocus() {
    assertTrue(talkFocus.request())
    val request = shadowOf(manager).lastAudioFocusRequest
    for ((change, gain) in listOf(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK to 0.2f, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT to 0f)) {
      request.listener.onAudioFocusChange(change)
      shadowOf(Looper.getMainLooper()).idle()
      assertEquals(gain, talkFocus.playbackGain, 0f)
      assertTrue("an interrupted request must not be requested again", talkFocus.request())
      assertSame(request, shadowOf(manager).lastAudioFocusRequest)

      request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
      assertEquals(1f, talkFocus.playbackGain, 0f)
    }
    assertEquals(0, lostCount)
    assertEquals(4, gainChanges)
    assertNull(shadowOf(manager).lastAbandonedAudioFocusRequest)
  }

  @Test
  fun abandonedListenerCannotChangeTheNextReply() {
    assertTrue(talkFocus.request())
    val first = shadowOf(manager).lastAudioFocusRequest
    talkFocus.abandon()
    assertSame(first.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)
    assertTrue(talkFocus.request())
    val second = shadowOf(manager).lastAudioFocusRequest
    first.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
    first.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
    second.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
    first.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
    first.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)

    assertEquals(0, lostCount)
    assertEquals(1, gainChanges)
    assertEquals(0f, talkFocus.playbackGain, 0f)
    second.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
    assertEquals(1f, talkFocus.playbackGain, 0f)
    talkFocus.abandon()
    assertSame(second.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)
  }

  @Test
  fun permanentLossEndsTalkFocusOnce() {
    assertTrue(talkFocus.request())
    val listener = shadowOf(manager).lastAudioFocusRequest.listener

    listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
    listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)

    assertEquals(1, lostCount)
    assertEquals(0, gainChanges)
  }

  @Test
  fun callModeBeforeTheFocusLossEndsTalkFocus() {
    assertTrue(talkFocus.request())
    manager.mode = AudioManager.MODE_IN_CALL
    shadowOf(Looper.getMainLooper()).idle()
    assertEquals(0, lostCount)

    shadowOf(manager).lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)

    assertEquals(1, lostCount)
  }

  @Test
  fun callSignalsAfterTheFocusLossEndTalkFocusOnce() {
    for (signal in listOf("mode", "ringtone", "capture")) {
      lostCount = 0
      assertTrue(talkFocus.request())
      val audio = shadowOf(manager)
      audio.setActiveRecordingConfigurations(
        listOf(audio.createActiveRecordingConfiguration(7, MediaRecorder.AudioSource.VOICE_RECOGNITION, "self")),
        true,
      )
      audio.lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
      shadowOf(Looper.getMainLooper()).idle()
      assertEquals(0, lostCount)

      when (signal) {
        "mode" -> {
          manager.mode = AudioManager.MODE_RINGTONE
        }

        "ringtone" -> {
          audio.setActivePlaybackConfigurationsFor(
            listOf(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build()),
            true,
          )
        }

        "capture" -> {
          audio.setActiveRecordingConfigurations(
            listOf(audio.createActiveRecordingConfiguration(9, MediaRecorder.AudioSource.VOICE_COMMUNICATION, "voip")),
            true,
          )
        }
      }
      shadowOf(Looper.getMainLooper()).idle()
      assertEquals("call $signal must end Talk focus", 1, lostCount)

      manager.mode = AudioManager.MODE_IN_CALL
      audio.lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
      shadowOf(Looper.getMainLooper()).idle()
      assertEquals("call $signal must end Talk focus once", 1, lostCount)

      talkFocus.abandon()
      manager.mode = AudioManager.MODE_NORMAL
      audio.setActivePlaybackConfigurationsFor(emptyList(), false)
      audio.setActiveRecordingConfigurations(emptyList(), false)
      shadowOf(Looper.getMainLooper()).idle()
    }
  }

  @Test
  fun abandonedTalkFocusIgnoresLaterInterruptionsAndCalls() {
    assertTrue(talkFocus.request())
    val request = shadowOf(manager).lastAudioFocusRequest
    request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
    talkFocus.abandon()
    assertSame(request.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)
    assertEquals("the next reply starts at full volume", 1f, talkFocus.playbackGain, 0f)

    request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
    manager.mode = AudioManager.MODE_IN_CALL
    shadowOf(Looper.getMainLooper()).idle()

    assertEquals(0, lostCount)
    assertEquals(1, gainChanges)
    assertEquals(1f, talkFocus.playbackGain, 0f)
  }

  @Test
  fun replySpeechFocusStillEndsOnADuckableLoss() {
    assertTrue(controller.request())

    shadowOf(manager).lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)

    assertEquals(1, lostCount)
  }
}
