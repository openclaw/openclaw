package ai.openclaw.wear

import ai.openclaw.wear.shared.WearEventType
import ai.openclaw.wear.shared.WearRealtimeTalkCodec
import ai.openclaw.wear.shared.WearRealtimeTalkEntry
import ai.openclaw.wear.shared.WearRealtimeTalkRole
import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import ai.openclaw.wear.shared.WearRealtimeTalkStatus
import android.media.AudioRecord
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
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
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.RealObject
import java.util.concurrent.atomic.AtomicInteger

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(application = WearApplication::class, sdk = [35], shadows = [FailingRestartAudioRecord::class])
class WearAudioFailureTest {
  @Before
  fun resetRecorder() = FailingRestartAudioRecord.reset()

  @After
  fun clearRecorder() = FailingRestartAudioRecord.reset()

  @Test
  fun resetIsolatesLateRecorderActivityFromTheNextTest() {
    val previous = FailingRestartAudioRecord()
    FailingRestartAudioRecord.reset()
    val current = FailingRestartAudioRecord()
    current.startRecording()
    current.release()
    var currentRead = false
    FailingRestartAudioRecord.onRead = { currentRead = true }

    previous.startRecording()
    previous.read(ByteArray(1), 0, 1)
    previous.release()

    assertEquals(1, FailingRestartAudioRecord.starts)
    assertEquals(0, FailingRestartAudioRecord.reads)
    assertEquals(1, FailingRestartAudioRecord.releases)
    assertFalse(currentRead)
  }

  @Test
  fun failedRecorderRestartReachesTheViewModelErrorAndClosesAttempt() = checkFailedRestart(throws = true)

  @Test
  fun stoppedRecorderRestartReachesTheViewModelErrorAndClosesAttempt() = checkFailedRestart(throws = false)

  private fun checkFailedRestart(throws: Boolean) =
    withViewModel { vm, fixture, audioScheduler ->
      val client = fixture.client
      fixture.activate()
      vm.setTalkTestField("talkAttemptId", "attempt-1")
      client.callTalkTestMethod("startCapture", fixture.attempt)
      assertTrue(client.isCapturing.value)
      client.callTalkTestMethod("pauseCaptureLocked")
      FailingRestartAudioRecord.failStart = throws
      FailingRestartAudioRecord.stayStopped = !throws
      client.callTalkTestMethod("clearOutput", fixture.attempt)
      // Check before running queued audio: a failed start must never publish capture.
      assertFalse("failed restart must not report Listening", client.isCapturing.value)
      audioScheduler.runCurrent()
      testScheduler.runCurrent()
      assertEquals(WearTalkAudioFailure.AUDIO, client.channelFailure.value)
      assertEquals(WearTalkAudioFailure.AUDIO, vm.state.value.realtimePlaybackFailure)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, vm.state.value.failure)
      assertEquals(2, FailingRestartAudioRecord.releases)
      assertEquals(0, FailingRestartAudioRecord.reads)
      assertClosed(fixture)
    }

  @Test
  fun delayedChannelFailureDoesNotEraseTheRelayErrorTranscript() =
    withViewModel { vm, fixture, audioScheduler ->
      val id = fixture.attempt.attemptId
      fixture.activate()
      vm.setTalkTestField("talkAttemptId", id)
      (vm.talkTestField("eventSourceTracker") as WearEventSourceTracker).adopt("phone-a")
      (vm.talkTestField("eventSequenceTracker") as WearEventSequenceTracker).adoptSnapshot(null, 0L)
      fixture.client.callTalkTestMethod("startReader", fixture.attempt)
      fixture.input.released.countDown()
      audioScheduler.runCurrent()
      assertClosed(fixture)
      assertEquals(WearTalkAudioFailure.AUDIO, fixture.client.channelFailure.value)
      assertNull(vm.state.value.realtimePlaybackFailure)

      val earlier = listOf(WearRealtimeTalkEntry("earlier", WearRealtimeTalkRole.ASSISTANT, "Earlier reply"))
      val error = WearRealtimeTalkSnapshot(attemptId = id, status = WearRealtimeTalkStatus.ERROR, statusText = "", conversation = earlier)
      vm.callTalkTestMethod("handleEvent", WearInboundEvent(sourceNodeId = "phone-a", sequence = 1L, event = WearEventType.Talk, payload = WearRealtimeTalkCodec.encode(error)))
      assertEquals(error, vm.state.value.realtimeTalk)
      testScheduler.runCurrent()
      assertEquals(WearTalkAudioFailure.AUDIO, vm.state.value.realtimePlaybackFailure)
      assertEquals(error, vm.state.value.realtimeTalk)
      assertFalse(vm.state.value.talkStartFailed)
    }

  @Test
  fun stoppedInitialRecorderStartFailsThroughTheViewModelAndClosesAttempt() =
    withViewModel { vm, fixture, _ ->
      @Suppress("UNCHECKED_CAST")
      val state = vm.talkTestField("mutableState") as MutableStateFlow<WearUiState>
      val earlier = listOf(WearRealtimeTalkEntry("earlier", WearRealtimeTalkRole.ASSISTANT, "Earlier reply"))
      state.value =
        WearUiState(
          loading = false,
          connected = true,
          phoneNodeId = "phone-a",
          selectedSession = WearSession("agent:main:proof", "Proof", null, false, "phone-a"),
          realtimeTalk = WearRealtimeTalkSnapshot(conversation = earlier),
        )
      FailingRestartAudioRecord.stayStopped = true
      vm.startRealtimeTalk()
      // Completed Play services Tasks post callbacks to the Android main looper.
      repeat(4) {
        testScheduler.runCurrent()
        shadowOf(Looper.getMainLooper()).idle()
      }
      testScheduler.runCurrent()
      assertFalse(fixture.client.isCapturing.value)
      assertFalse(state.value.realtimeTalk.active)
      assertFalse(state.value.talkBusy)
      assertEquals(earlier, state.value.realtimeTalk.conversation)
      assertEquals(WearRealtimeTalkStatus.ERROR, state.value.realtimeTalk.status)
      assertEquals(WearTalkAudioFailure.AUDIO, fixture.client.channelFailure.value)
      assertEquals(WearTalkAudioFailure.AUDIO, state.value.realtimePlaybackFailure)
      assertEquals(WearConversationFailure.INTERNAL_ERROR, state.value.failure)
      assertEquals(1, FailingRestartAudioRecord.releases)
      assertEquals(0, FailingRestartAudioRecord.reads)
      assertClosed(fixture)
    }

  @Test
  fun zeroReadsWhileRecordingKeepCaptureAlive() =
    runTest {
      val fixture = WearTalkTestFixture(RuntimeEnvironment.getApplication())
      val client = fixture.client
      (client.talkTestField("scope") as CoroutineScope).cancel()
      client.setTalkTestField("scope", CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)))
      fixture.activate()
      try {
        client.callTalkTestMethod("startCapture", fixture.attempt)
        // yield after each zero read lets this check stop the otherwise continuous loop.
        val capture = client.talkTestField("captureJob") as Job
        FailingRestartAudioRecord.onRead = {
          if (FailingRestartAudioRecord.reads == 3) {
            assertTrue(client.isCapturing.value)
            assertNull(client.channelFailure.value)
            assertEquals(0, fixture.channelCloses.get())
            capture.cancel()
          }
        }
        testScheduler.runCurrent()
        assertEquals(3, FailingRestartAudioRecord.reads)
        assertNull(client.channelFailure.value)
        assertFalse(fixture.rpcEntered.isCompleted)
      } finally {
        client.shutdown()
      }
    }

  @Test
  fun staleRestartCannotCaptureOrFailTheReplacementAttempt() =
    runTest {
      val fixture = WearTalkTestFixture(RuntimeEnvironment.getApplication())
      val client = fixture.client
      (client.talkTestField("scope") as CoroutineScope).cancel()
      client.setTalkTestField("scope", CoroutineScope(SupervisorJob() + StandardTestDispatcher(testScheduler)))
      fixture.activate()
      client.disconnectLocal()
      val replacement = fixture.attempt.copy(attemptId = "replacement")
      client.callTalkTestMethod("activate", replacement)
      FailingRestartAudioRecord.stayStopped = true
      try {
        client.callTalkTestMethod("clearOutput", fixture.attempt)
        assertNull(client.channelFailure.value)
        assertFalse(client.isCapturing.value)
        assertEquals(0, FailingRestartAudioRecord.starts)
        assertEquals(replacement, client.talkTestField("activeAttempt"))
      } finally {
        client.shutdown()
      }
    }

  private fun assertClosed(fixture: WearTalkTestFixture) {
    assertEquals(1, fixture.input.closes.get())
    assertEquals(1, fixture.output.closes.get())
    assertEquals(1, fixture.channelCloses.get())
    assertTrue("failed capture must stop its phone attempt", fixture.rpcEntered.isCompleted)
  }

  private fun withViewModel(test: TestScope.(WearViewModel, WearTalkTestFixture, TestCoroutineScheduler) -> Unit) =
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
      // Keep the blocking channel reader separate from the ViewModel startup path.
      val audioDispatcher = StandardTestDispatcher(TestCoroutineScheduler())
      client.setTalkTestField("scope", CoroutineScope(SupervisorJob() + audioDispatcher))
      try {
        testScheduler.runCurrent()
        test(vm, fixture, audioDispatcher.scheduler)
      } finally {
        owner.viewModelStore.clear()
        client.shutdown()
        Dispatchers.resetMain()
      }
    }
}

@Implements(AudioRecord::class)
class FailingRestartAudioRecord {
  private val testState = currentState.also { it.instances += this }
  private var recording = false

  // Keep this test's native instances alive until reset. Their later finalizers
  // must not count as release calls made by the next test's owner.
  @RealObject private lateinit var realRecorder: AudioRecord

  @Implementation
  fun getState(): Int = AudioRecord.STATE_INITIALIZED

  @Implementation
  fun getRecordingState(): Int = if (recording) AudioRecord.RECORDSTATE_RECORDING else AudioRecord.RECORDSTATE_STOPPED

  @Implementation
  fun startRecording() {
    testState.starts.incrementAndGet()
    if (testState.failStart) throw IllegalStateException("controlled recorder restart denial")
    recording = !testState.stayStopped
  }

  @Implementation
  fun read(
    buffer: ByteArray,
    offset: Int,
    size: Int,
  ): Int {
    check(offset >= 0 && size <= buffer.size - offset)
    testState.reads.incrementAndGet()
    testState.onRead?.invoke()
    return 0
  }

  @Implementation
  fun stop() {
    recording = false
  }

  @Implementation
  fun release() {
    testState.releases.incrementAndGet()
  }

  private class RecorderTestState {
    val instances = mutableListOf<FailingRestartAudioRecord>()
    var failStart = false
    var stayStopped = false
    val starts = AtomicInteger()
    val reads = AtomicInteger()
    val releases = AtomicInteger()
    var onRead: (() -> Unit)? = null
  }

  companion object {
    private var currentState = RecorderTestState()

    @JvmStatic
    @Implementation
    fun getMinBufferSize(
      sampleRate: Int,
      channelConfig: Int,
      audioFormat: Int,
    ): Int = if (sampleRate > 0 && channelConfig > 0 && audioFormat > 0) 4096 else -1

    var failStart: Boolean
      get() = currentState.failStart
      set(value) {
        currentState.failStart = value
      }
    var stayStopped: Boolean
      get() = currentState.stayStopped
      set(value) {
        currentState.stayStopped = value
      }
    val starts: Int get() = currentState.starts.get()
    val reads: Int get() = currentState.reads.get()
    val releases: Int get() = currentState.releases.get()
    var onRead: (() -> Unit)?
      get() = currentState.onRead
      set(value) {
        currentState.onRead = value
      }

    fun reset() {
      currentState = RecorderTestState()
    }
  }
}
