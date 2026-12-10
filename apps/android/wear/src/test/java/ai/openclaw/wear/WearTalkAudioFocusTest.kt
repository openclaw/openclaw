package ai.openclaw.wear

import ai.openclaw.wear.shared.WearProtocol
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import android.content.Context
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestCoroutineScheduler
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(application = WearApplication::class, sdk = [35], shadows = [FailingRestartAudioRecord::class])
class WearTalkAudioFocusTest {
  private val manager =
    RuntimeEnvironment.getApplication().getSystemService(Context.AUDIO_SERVICE) as AudioManager

  @Before
  fun resetRecorder() = FailingRestartAudioRecord.reset()

  @After
  fun cleanup() {
    FailingRestartAudioRecord.reset()
    manager.mode = AudioManager.MODE_NORMAL
    shadowOf(Looper.getMainLooper()).idle()
  }

  @Test
  fun replyKeepsPlayingLoweredWhileAnotherAppHoldsTransientFocus() =
    withPlayingReply { vm, fixture, audioScheduler ->
      val client = fixture.client
      val request = shadowOf(manager).lastAudioFocusRequest
      for ((change, gain) in listOf(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK to 0.2f, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT to 0f)) {
        request.listener.onAudioFocusChange(change)
        audioScheduler.runCurrent()
        assertEquals(gain, client.trackVolume(), 0f)
        // More reply audio neither restarts the reply nor takes focus back from the other app.
        client.callTalkTestMethod("writeOutput", fixture.attempt, replyFrame())
        assertSame(request, shadowOf(manager).lastAudioFocusRequest)
        assertNull(shadowOf(manager).lastAbandonedAudioFocusRequest)
        assertTrue(client.isPlaying.value)
        assertFalse("the microphone stays paused for the whole reply", client.isCapturing.value)

        request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        audioScheduler.runCurrent()
        assertEquals(1f, client.trackVolume(), 0f)
      }
      testScheduler.runCurrent()
      assertFalse(client.channelFailed.value)
      assertFalse(vm.state.value.realtimePlaybackFailed)
      assertEquals(0, fixture.channelCloses.get())
    }

  @Test
  fun replyAfterAnInterruptedOneStartsAtFullVolume() =
    withPlayingReply { _, fixture, audioScheduler ->
      val client = fixture.client
      val interrupted = shadowOf(manager).lastAudioFocusRequest
      interrupted.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
      audioScheduler.runCurrent()
      FailingRestartAudioRecord.failStart = false
      client.callTalkTestMethod("clearOutput", fixture.attempt)
      assertSame(interrupted.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)
      assertTrue(client.isCapturing.value)

      client.callTalkTestMethod("writeOutput", fixture.attempt, replyFrame())

      assertEquals(1f, client.trackVolume(), 0f)
    }

  @Test
  fun permanentFocusLossEndsTalkWithTheVisibleAudioError() =
    withPlayingReply { vm, fixture, audioScheduler ->
      val request = shadowOf(manager).lastAudioFocusRequest

      request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)

      assertTalkFailed(vm, fixture, audioScheduler)
      assertSame(request.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)
    }

  @Test
  fun aCallTakingFocusEndsTalkWithTheVisibleAudioError() =
    withPlayingReply { vm, fixture, audioScheduler ->
      val request = shadowOf(manager).lastAudioFocusRequest
      request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
      audioScheduler.runCurrent()
      assertFalse(fixture.client.channelFailed.value)

      manager.mode = AudioManager.MODE_RINGTONE
      shadowOf(Looper.getMainLooper()).idle()

      assertTalkFailed(vm, fixture, audioScheduler)
      assertSame(request.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)
    }

  private fun TestScope.assertTalkFailed(
    vm: WearViewModel,
    fixture: WearTalkTestFixture,
    audioScheduler: TestCoroutineScheduler,
  ) {
    audioScheduler.runCurrent()
    testScheduler.runCurrent()
    assertTrue(fixture.client.channelFailed.value)
    assertFalse(fixture.client.isPlaying.value)
    assertFalse(fixture.client.isCapturing.value)
    assertTrue("Voice renders realtimePlaybackFailed", vm.state.value.realtimePlaybackFailed)
    assertEquals(WearConversationFailure.INTERNAL_ERROR, vm.state.value.failure)
    assertEquals(1, fixture.channelCloses.get())
    assertTrue("a lost reply must stop its phone attempt", fixture.rpcEntered.isCompleted)
  }

  private fun replyFrame() = ByteArray(WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ * 2 * WearProtocol.REALTIME_AUDIO_FRAME_MILLIS / 1_000)

  private fun WearRealtimeTalkClient.trackVolume(): Float {
    val track = checkNotNull(talkTestField("audioTrack")) as AudioTrack
    // AudioTrack has no volume getter; PlayerBase keeps the value handed to setVolume.
    return Class
      .forName("android.media.PlayerBase")
      .getDeclaredField("mLeftVolume")
      .apply { isAccessible = true }
      .getFloat(track)
  }

  private fun withPlayingReply(test: TestScope.(WearViewModel, WearTalkTestFixture, TestCoroutineScheduler) -> Unit) =
    runTest {
      Dispatchers.setMain(StandardTestDispatcher(testScheduler))
      val app = RuntimeEnvironment.getApplication() as WearApplication
      val owner = WearViewModelTestOwner(app)
      val vm = owner.viewModel
      val client = vm.talkTestField("realtimeTalkClient") as WearRealtimeTalkClient
      val fixture = WearTalkTestFixture(app, client) { id -> WearRealtimeTalkSnapshot(attemptId = id, active = true) }
      fixture.rpcReply.complete(Unit)
      (vm.talkTestField("loadJob") as? Job)?.cancel()
      (client.talkTestField("scope") as CoroutineScope).cancel()
      // Keep the client's audio work separate from the ViewModel startup path.
      val audioDispatcher = StandardTestDispatcher(TestCoroutineScheduler())
      client.setTalkTestField("scope", CoroutineScope(SupervisorJob() + audioDispatcher))
      try {
        testScheduler.runCurrent()
        fixture.activate()
        vm.setTalkTestField("talkAttemptId", "attempt-1")
        client.callTalkTestMethod("startCapture", fixture.attempt)
        client.callTalkTestMethod("writeOutput", fixture.attempt, replyFrame())
        assertTrue(client.isPlaying.value)
        assertFalse(client.isCapturing.value)
        // An interrupted reply must not reopen the microphone; a restart fails instead of going unnoticed.
        FailingRestartAudioRecord.failStart = true
        test(vm, fixture, audioDispatcher.scheduler)
      } finally {
        owner.viewModelStore.clear()
        client.shutdown()
        Dispatchers.resetMain()
      }
    }
}
