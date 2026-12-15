package ai.openclaw.wear

import ai.openclaw.wear.shared.WearRealtimeTalkSnapshot
import android.content.Intent
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(application = WearApplication::class, sdk = [35])
class WearBackgroundTalkTest {
  private val app: WearApplication
    get() = RuntimeEnvironment.getApplication() as WearApplication
  private val serviceName = WearTalkForegroundService::class.java.name

  @Test
  fun talkOutlivesAStoppedActivityOnlyWhenOptedInRunningAndHoldingTheMicrophoneService() {
    assertTrue(retainBackgroundTalk(enabled = true, talkRunning = true, microphoneServiceReady = true))
    assertFalse(retainBackgroundTalk(enabled = false, talkRunning = true, microphoneServiceReady = true))
    assertFalse(retainBackgroundTalk(enabled = true, talkRunning = false, microphoneServiceReady = true))
    assertFalse(retainBackgroundTalk(enabled = true, talkRunning = true, microphoneServiceReady = false))
  }

  @OptIn(ExperimentalCoroutinesApi::class)
  @Test
  fun microphoneServiceFollowsTheTalkAttemptAndEndsWithItsOwner() =
    runTest {
      Dispatchers.setMain(StandardTestDispatcher(testScheduler))
      WearSettingsStore(app).writeBackgroundTalk(true)
      val owner = WearViewModelTestOwner(app)
      val viewModel = owner.viewModel
      try {
        (viewModel.talkTestField("loadJob") as? Job)?.cancel()
        testScheduler.runCurrent()
        assertNull("no service without a Talk attempt", shadowOf(app).peekNextStartedService())
        @Suppress("UNCHECKED_CAST")
        val state = viewModel.talkTestField("mutableState") as MutableStateFlow<WearUiState>
        val live = WearUiState(loading = false, connected = true, phoneNodeId = "phone-a", realtimeTalk = WearRealtimeTalkSnapshot(attemptId = "attempt-1", active = true))
        state.value = live
        testScheduler.runCurrent()
        assertEquals(serviceName, shadowOf(app).nextStartedService?.component?.className)

        state.value = live.copy(realtimeTalk = WearRealtimeTalkSnapshot())
        testScheduler.runCurrent()
        assertEquals("a call that ends for any reason releases the service", serviceName, shadowOf(app).nextStoppedService?.component?.className)

        state.value = live
        testScheduler.runCurrent()
        assertEquals(serviceName, shadowOf(app).nextStartedService?.component?.className)
        owner.viewModelStore.clear()
        assertEquals("a cleared Talk owner releases the service", serviceName, shadowOf(app).nextStoppedService?.component?.className)
      } finally {
        owner.viewModelStore.clear()
        Dispatchers.resetMain()
      }
    }

  @Test
  fun staleEndLiveNeverLeavesAServiceBehind() {
    assertStaleEndLiveStopsTheService()

    val owner = WearViewModelTestOwner(app)
    try {
      owner.viewModel
      assertStaleEndLiveStopsTheService()
    } finally {
      owner.viewModelStore.clear()
    }
  }

  private fun assertStaleEndLiveStopsTheService() {
    val service =
      Robolectric
        .buildService(WearTalkForegroundService::class.java)
        .create()
        .get()

    service.onStartCommand(
      Intent(app, WearTalkForegroundService::class.java).setAction(WearTalkForegroundService.ACTION_END_TALK),
      0,
      1,
    )

    assertTrue(shadowOf(service).isStoppedBySelf)
    assertNull("a stale End Live never takes the microphone", shadowOf(service).lastForegroundNotification)
  }
}
