package ai.openclaw.wear

import android.content.Context
import android.media.AudioManager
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
  private val controller = WearAudioFocusController(RuntimeEnvironment.getApplication()) { lostCount += 1 }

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
    controller.abandon()
    shadowOf(manager).setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)

    assertFalse("a lost request must not be reported as held", controller.request())
  }

  @Test
  fun abandonWithoutAGrantedRequestDoesNothing() {
    controller.abandon()
    shadowOf(manager).setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
    assertFalse(controller.request())
    controller.abandon()

    assertNull(shadowOf(manager).lastAbandonedAudioFocusRequest)
  }
}
