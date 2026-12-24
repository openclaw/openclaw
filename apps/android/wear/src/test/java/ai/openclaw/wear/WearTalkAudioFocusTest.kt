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
import org.robolectric.shadows.ShadowAudioTrack
import org.robolectric.shadows.ShadowSystemClock
import java.time.Duration
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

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
      assertNull(client.channelFailure.value)
      assertNull(vm.state.value.realtimePlaybackFailure)
      assertEquals(0, fixture.channelCloses.get())
    }

  @Test
  fun duckableFocusAppliesBeforeABlockedWriteReturns() = assertGainDuringWrite(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK, 0.2f)

  @Test
  fun transientFocusMutesBeforeABlockedWriteReturns() = assertGainDuringWrite(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, 0f)

  private fun assertGainDuringWrite(
    change: Int,
    gain: Float,
  ) = withPlayingReply { _, fixture, _ ->
    val client = fixture.client
    val request = shadowOf(manager).lastAudioFocusRequest
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val listener =
      ShadowAudioTrack.OnAudioDataWrittenListener { track, _, _ ->
        if (track === client.talkTestField("audioTrack")) {
          entered.countDown()
          check(release.await(5, TimeUnit.SECONDS))
        }
      }
    val write = FutureTask { client.callTalkTestMethod("writeOutput", fixture.attempt, ByteArray(WearProtocol.MAX_REALTIME_AUDIO_FRAME_BYTES)) }
    ShadowAudioTrack.addAudioDataListener(listener)
    try {
      Thread(write).start()
      assertTrue(entered.await(5, TimeUnit.SECONDS))
      request.listener.onAudioFocusChange(change)
      assertEquals(gain, client.trackVolume(), 0f)
      request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
      assertEquals(1f, client.trackVolume(), 0f)
      assertFalse(write.isDone)
    } finally {
      release.countDown()
      ShadowAudioTrack.removeAudioDataListener(listener)
      write.get(5, TimeUnit.SECONDS)
    }
  }

  @Test
  fun lateReplyFrameStaysDuckedAcrossAnIdleGap() = assertLateFrameGain(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK, 0.2f)

  @Test
  fun lateReplyFrameStaysSilentAcrossAnIdleGap() = assertLateFrameGain(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, 0f)

  private fun assertLateFrameGain(
    change: Int,
    gain: Float,
  ) = withPlayingReply { _, fixture, audio ->
    val client = fixture.client
    val request = shadowOf(manager).lastAudioFocusRequest
    val track = client.talkTestField("audioTrack")
    request.listener.onAudioFocusChange(change)
    audio.drainReply(client)
    client.callTalkTestMethod("writeOutput", fixture.attempt, replyFrame())

    assertSame("late audio must not take focus back", request, shadowOf(manager).lastAudioFocusRequest)
    assertNull(shadowOf(manager).lastAbandonedAudioFocusRequest)
    assertSame(track, client.talkTestField("audioTrack"))
    assertEquals(gain, client.trackVolume(), 0f)
    assertTrue(client.isPlaying.value)
    assertFalse(client.isCapturing.value)
    assertEquals(1, FailingRestartAudioRecord.starts)

    request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
    audio.runCurrent()
    assertEquals(1f, client.trackVolume(), 0f)
    assertNull(shadowOf(manager).lastAbandonedAudioFocusRequest)
    audio.drainReply(client)
    assertSame(request.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)
    assertFalse(client.isPlaying.value)
    assertTrue(client.isCapturing.value)
    assertEquals(2, FailingRestartAudioRecord.starts)
  }

  @Test
  fun focusReturnReleasesAnAlreadyDrainedReplyImmediately() =
    withPlayingReply { _, fixture, audio ->
      val client = fixture.client
      val request = shadowOf(manager).lastAudioFocusRequest
      request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
      audio.drainReply(client)
      assertNull(shadowOf(manager).lastAbandonedAudioFocusRequest)
      assertFalse(client.isCapturing.value)
      assertEquals(1, FailingRestartAudioRecord.starts)

      request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
      audio.runCurrent()
      assertSame(request.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)
      assertNull(client.talkTestField("audioTrack"))
      assertFalse(client.isPlaying.value)
      assertTrue(client.isCapturing.value)
      assertEquals(2, FailingRestartAudioRecord.starts)
      assertNull(client.channelFailure.value)
    }

  @Test
  fun permanentLossWhileDrainedEndsTalkWithoutRestartingCapture() =
    withPlayingReply { vm, fixture, audio ->
      val request = shadowOf(manager).lastAudioFocusRequest
      request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
      audio.drainReply(fixture.client)
      request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
      request.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
      assertTalkFailed(vm, fixture, audio)
      assertSame(request.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)
      assertEquals(1, FailingRestartAudioRecord.starts)
    }

  private fun TestCoroutineScheduler.drainReply(client: WearRealtimeTalkClient) {
    FailingRestartAudioRecord.failStart = false
    FailingRestartAudioRecord.onRead = { (client.talkTestField("captureJob") as Job).cancel() }
    runCurrent()
    ShadowSystemClock.advanceBy(Duration.ofMillis(500))
    advanceTimeBy(500)
    runCurrent()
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
      assertNull(fixture.client.channelFailure.value)

      manager.mode = AudioManager.MODE_RINGTONE
      shadowOf(Looper.getMainLooper()).idle()

      assertTalkFailed(vm, fixture, audioScheduler)
      assertSame(request.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)
    }

  @Test
  fun permanentLossBlocksAudioBeforeCleanupRuns() = assertInterruptedBeforeCleanup(AudioManager.AUDIOFOCUS_LOSS)

  @Test
  fun callBlocksAudioBeforeCleanupRuns() = assertInterruptedBeforeCleanup(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)

  private fun assertInterruptedBeforeCleanup(change: Int) =
    withPlayingReply { vm, fixture, audioScheduler ->
      val client = fixture.client
      val request = shadowOf(manager).lastAudioFocusRequest
      FailingRestartAudioRecord.failStart = false
      if (change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT) manager.mode = AudioManager.MODE_IN_CALL
      request.listener.onAudioFocusChange(change)
      client.callTalkTestMethod("clearOutput", fixture.attempt)
      assertEquals("a late clear must not restart recording", 1, FailingRestartAudioRecord.starts)
      assertFalse(client.isCapturing.value)
      client.callTalkTestMethod("writeOutput", fixture.attempt, replyFrame())
      assertSame(request, shadowOf(manager).lastAudioFocusRequest)
      assertTalkFailed(vm, fixture, audioScheduler)
      assertEquals(1, fixture.events.count { it.endsWith(" rpc-enter") })
      assertSame(request.audioFocusRequest, shadowOf(manager).lastAbandonedAudioFocusRequest)

      manager.mode = AudioManager.MODE_NORMAL
      val retry = WearTalkTestFixture(RuntimeEnvironment.getApplication(), client)
      retry.activate()
      client.callTalkTestMethod("startCapture", retry.attempt)
      assertTrue(client.isCapturing.value)
      assertEquals(2, FailingRestartAudioRecord.starts)
      assertNull(client.channelFailure.value)
    }

  private fun TestScope.assertTalkFailed(
    vm: WearViewModel,
    fixture: WearTalkTestFixture,
    audioScheduler: TestCoroutineScheduler,
  ) {
    audioScheduler.runCurrent()
    testScheduler.runCurrent()
    assertEquals(WearTalkAudioFailure.INTERRUPTED, fixture.client.channelFailure.value)
    assertFalse(fixture.client.isPlaying.value)
    assertFalse(fixture.client.isCapturing.value)
    assertEquals(WearTalkAudioFailure.INTERRUPTED, vm.state.value.realtimePlaybackFailure)
    assertEquals(WearConversationFailure.INTERNAL_ERROR, vm.state.value.failure)
    assertEquals(1, fixture.channelCloses.get())
    assertTrue("a lost reply must stop its phone attempt", fixture.rpcEntered.isCompleted)
  }

  private fun replyFrame() = ByteArray(WearProtocol.REALTIME_AUDIO_SAMPLE_RATE_HZ * 2 * WearProtocol.REALTIME_AUDIO_FRAME_MILLIS / 1_000)

  private fun WearRealtimeTalkClient.trackVolume(): Float {
    val track = checkNotNull(talkTestField("audioTrack")) as AudioTrack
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
        FailingRestartAudioRecord.failStart = true
        test(vm, fixture, audioDispatcher.scheduler)
      } finally {
        owner.viewModelStore.clear()
        client.shutdown()
        Dispatchers.resetMain()
      }
    }
}
